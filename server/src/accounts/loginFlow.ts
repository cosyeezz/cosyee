import { randomUUID } from 'node:crypto';
import type { AccountKey, AccountRef } from '@cosyee/shared';
import { EngineFault, fault } from '../engine/contract.js';
import type { VmLease, VmLifecycle } from '../vm/lifecycle.js';
import { isInstallRequiredError } from '../vm/vm.js';
import type { AccountDatabase } from './database.js';
import {
  allocateStagingDir,
  clearStagingMarker,
  discardStagingDir,
} from './loginStaging.js';
import type { AccountPlace, Route } from './route.js';
import {
  ACCOUNT_KIND_ENGINE,
  type AccountAdapter,
  type AccountKind,
  type AdapterLoginHandle,
  type AdapterLoginOutcome,
  type LoginDuplicateInfo,
  type LoginFlowEvent,
  type LoginFlowStatus,
  type LoginFlowView,
  type LoginWaitingPayload,
  type StartLoginInput,
} from './types.js';
import type { NetworkRouteCheckResult } from './facade.js';

const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60_000;
const FINISHED_FLOW_LIMIT = 64;

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const URL_RE = /https?:\/\/[^\s"'<>]+/gi;
const SECRET_KV_RE = /\b(api[_-]?key|token|secret|code|authorization)\s*[:=]\s*[^\s,;]+/gi;

/** 脱敏错误消息，确保日志和广播事件绝不泄露邮箱、网址、密钥或授权码 */
export function sanitizeLoginMessage(raw: unknown, fallback = '登录失败'): string {
  const text = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : '';
  const trimmed = text.trim();
  if (!trimmed) return fallback;
  const cleaned = trimmed
    .replace(URL_RE, '[url]')
    .replace(EMAIL_RE, '[email]')
    .replace(SECRET_KV_RE, '$1=[redacted]');
  return cleaned.slice(0, 240);
}

export interface DuplicateMatch {
  existingAccountId: string;
  existingFamily: AccountKey['family'];
  existingPlace: AccountPlace;
  emailHint?: string | null;
}

export interface LoginFlowManagerDeps {
  db: AccountDatabase;
  getAdapter: (kind: AccountKind) => AccountAdapter;
  hostOnlyEngines: ReadonlySet<string>;
  vmLifecycle?: VmLifecycle;
  checkRoute?: (route: Route, signal: AbortSignal) => Promise<NetworkRouteCheckResult> | NetworkRouteCheckResult;
  setNetworkBinding?: (ref: AccountRef, route: Route) => Promise<void> | void;
  /** 查重回调：检查另一处是否已有同类型同身份的活跃账号 */
  findDuplicate?: (kind: AccountKind, place: AccountPlace, identityHash: string) => DuplicateMatch | null;
  /** 替换重复账号或换位置提交前的占用检查；若在用必须抛出带原因的错误 */
  assertCanReplace?: (key: AccountKey) => void;
  /** 提交新账号（可选替换旧账号）；实现者在单事务中完成写库 */
  commitOutcome: (params: {
    kind: AccountKind;
    accountId: string;
    dir: string;
    place: AccountPlace;
    label: string;
    outcome: AdapterLoginOutcome;
    replaceFrom?: AccountKey;
  }) => void;
  onEvent?: (event: LoginFlowEvent) => void;
  machineId: string;
  timeoutMs?: number;
  log?: (message: string) => void;
}

interface InternalFlow {
  flowId: string;
  kind: AccountKind;
  adapter: AccountAdapter;
  mode: 'add' | 'relogin' | 'relocate';
  route: Route;
  input: StartLoginInput;
  targetAccountId: string | null;
  accountId: string | null;
  status: LoginFlowStatus;
  waiting?: LoginWaitingPayload;
  duplicate?: LoginDuplicateInfo;
  duplicateMatch?: DuplicateMatch;
  pendingOutcome?: AdapterLoginOutcome;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  /** 本次新建的暂存目录（仅 add/relocate 有值；提交成功后清空，避免误删） */
  stagedDir: string | null;
  stagedRoot: string | null;
  stagedAccountId: string | null;
  /** 本流程持有的虚拟机占用 */
  vmLease: VmLease | null;
  /** 当前正在执行的登录协议句柄 */
  handle: AdapterLoginHandle | null;
  /** 当前尝试的取消控制器 */
  attemptAbort: AbortController | null;
  timeoutHandle: ReturnType<typeof setTimeout> | null;
  runToken: number;
  disposed: boolean;
}

function isTerminal(status: LoginFlowStatus): boolean {
  return status === 'done' || status === 'failed';
}

function defaultCheckRoute(route: Route): NetworkRouteCheckResult {
  if (route.place === 'host') return { ok: true };
  if (route.via === 'unset') {
    return { ok: false, code: 'unset', reason: '尚未选择虚拟机网络出口，请选择节点或显式改用直连' };
  }
  return { ok: true };
}

export class LoginFlowManager {
  private readonly flows = new Map<string, InternalFlow>();
  private readonly finishedOrder: string[] = [];
  private readonly timeoutMs: number;

  constructor(private readonly deps: LoginFlowManagerDeps) {
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
  }

  /** 启动登录（add / relogin / relocate） */
  start(
    input: StartLoginInput,
    opts?: {
      mode?: 'add' | 'relogin' | 'relocate';
      targetAccountId?: string | null;
      existingDir?: string | null;
    },
  ): LoginFlowView {
    const adapter = this.deps.getAdapter(input.kind);
    const caps = adapter.capabilities(this.deps.hostOnlyEngines);
    if (!caps.places.includes(input.route.place)) {
      throw fault('UNSUPPORTED', caps.vmUnavailableReason ?? `该账号类型不支持在 ${input.route.place} 运行`);
    }

    const mode = opts?.mode ?? (input.accountId ? 'relogin' : 'add');
    const targetAccountId = opts?.targetAccountId ?? input.accountId ?? null;
    const now = Date.now();
    const flowId = `login_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

    const flow: InternalFlow = {
      flowId,
      kind: input.kind,
      adapter,
      mode,
      route: { ...input.route },
      input: { ...input },
      targetAccountId,
      accountId: null,
      status: 'preparing',
      error: null,
      createdAt: now,
      updatedAt: now,
      stagedDir: null,
      stagedRoot: null,
      stagedAccountId: null,
      vmLease: null,
      handle: null,
      attemptAbort: null,
      timeoutHandle: null,
      runToken: 0,
      disposed: false,
    };

    this.flows.set(flowId, flow);
    this.emit(flow);
    this.deps.log?.(`[login-flow] start flow=${flowId} kind=${flow.kind} mode=${flow.mode} place=${flow.route.place}`);
    void this.runAttempt(flow, opts?.existingDir ?? null);
    return this.toView(flow);
  }

  list(): LoginFlowView[] {
    const out: LoginFlowView[] = [];
    for (const flow of this.flows.values()) {
      if (!isTerminal(flow.status)) {
        out.push(this.toView(flow));
      }
    }
    return out;
  }

  get(flowId: string): LoginFlowView | null {
    const flow = this.flows.get(flowId);
    return flow ? this.toView(flow) : null;
  }

  /** 返回当前处于活跃登录中的暂存目录集合（供启动清理避让） */
  activeStagingDirs(): Set<string> {
    const out = new Set<string>();
    for (const flow of this.flows.values()) {
      if (!isTerminal(flow.status) && flow.stagedDir) {
        out.add(flow.stagedDir);
      }
    }
    return out;
  }

  async submitCode(flowId: string, code: string): Promise<LoginFlowView> {
    const flow = this.requireFlow(flowId);
    if (flow.status !== 'waiting' || !flow.handle?.submitCode) {
      throw fault('CONFLICT', '当前登录流程不在等待授权码状态');
    }
    await flow.handle.submitCode(code);
    return this.toView(flow);
  }

  async submitAnswer(flowId: string, value: unknown): Promise<LoginFlowView> {
    const flow = this.requireFlow(flowId);
    if (flow.status !== 'waiting' || !flow.handle?.submitAnswer) {
      throw fault('CONFLICT', '当前登录流程不在等待输入状态');
    }
    await flow.handle.submitAnswer(value);
    return this.toView(flow);
  }

  async confirmInstallVm(flowId: string): Promise<LoginFlowView> {
    const flow = this.requireFlow(flowId);
    if (flow.status !== 'need-vm' && flow.status !== 'install-failed') {
      throw fault('CONFLICT', '当前登录流程不在等待安装虚拟机状态');
    }
    const vm = this.deps.vmLifecycle;
    if (!vm) {
      throw fault('ENGINE_UNAVAILABLE', '虚拟机服务未配置');
    }
    const token = ++flow.runToken;
    this.transition(flow, 'installing', { error: null, waiting: undefined });
    void this.runInstallAndResume(flow, token);
    return this.toView(flow);
  }

  async retry(flowId: string): Promise<LoginFlowView> {
    const flow = this.requireFlow(flowId);
    if (flow.status !== 'node-down' && flow.status !== 'install-failed') {
      throw fault('CONFLICT', '当前登录状态不支持直接重试');
    }
    this.transition(flow, 'preparing', { error: null, waiting: undefined });
    void this.runAttempt(flow, null);
    return this.toView(flow);
  }

  async updateRoute(flowId: string, nextRoute: Route): Promise<LoginFlowView> {
    const flow = this.requireFlow(flowId);
    if (flow.status !== 'node-down') {
      throw fault('CONFLICT', '只有在节点不可用时才能切换登录网络出口');
    }
    const caps = flow.adapter.capabilities(this.deps.hostOnlyEngines);
    if (!caps.places.includes(nextRoute.place)) {
      throw fault('UNSUPPORTED', caps.vmUnavailableReason ?? `不支持切换到位置 ${nextRoute.place}`);
    }
    // 如果切换了本机/虚拟机位置，清理之前可能已释放或不同的暂存目录
    if (nextRoute.place !== flow.route.place) {
      await this.discardStaged(flow);
      this.releaseVmLease(flow);
    }
    flow.route = { ...nextRoute };
    this.transition(flow, 'preparing', { error: null, waiting: undefined });
    void this.runAttempt(flow, null);
    return this.toView(flow);
  }

  async resolveDuplicate(flowId: string, choice: 'use-new' | 'discard'): Promise<LoginFlowView> {
    const flow = this.requireFlow(flowId);
    if (flow.status !== 'duplicate' || !flow.pendingOutcome || !flow.duplicateMatch) {
      throw fault('CONFLICT', '当前登录流程不在重复账号确认状态');
    }

    if (choice === 'discard') {
      await this.failFlow(flow, '已放弃本次新登录，保留原有账号');
      return this.toView(flow);
    }

    const match = flow.duplicateMatch;
    const outcome = flow.pendingOutcome;
    const replaceKey: AccountKey = { family: match.existingFamily, id: match.existingAccountId };

    // 先做移除同款占用检查；在用时拒绝且保持 duplicate 状态，用户可稍后重试或放弃
    this.deps.assertCanReplace?.(replaceKey);

    try {
      await this.finalizeCommit(flow, outcome, replaceKey);
      return this.toView(flow);
    } catch (err) {
      const msg = sanitizeLoginMessage(err, '替换已有账号失败');
      await this.failFlow(flow, msg);
      throw err;
    }
  }

  async cancel(flowId: string, reason = '用户已取消登录'): Promise<LoginFlowView> {
    const flow = this.requireFlow(flowId);
    if (isTerminal(flow.status)) {
      return this.toView(flow);
    }
    await this.failFlow(flow, sanitizeLoginMessage(reason, '用户已取消登录'));
    return this.toView(flow);
  }

  async dispose(): Promise<void> {
    const active = [...this.flows.values()].filter(f => !isTerminal(f.status));
    await Promise.allSettled(active.map(f => this.failFlow(f, '服务正在关闭，登录已中止')));
  }

  private requireFlow(flowId: string): InternalFlow {
    const flow = this.flows.get(flowId);
    if (!flow) {
      throw fault('ACCOUNT_NOT_FOUND', `登录流程不存在: ${flowId}`);
    }
    return flow;
  }

  private async runInstallAndResume(flow: InternalFlow, token: number): Promise<void> {
    const vm = this.deps.vmLifecycle!;
    try {
      await vm.start();
    } catch (err) {
      if (flow.disposed || flow.runToken !== token) return;
      const st = vm.status();
      if (st.needs === 'restart') {
        this.transition(flow, 'restart', { error: '虚拟机环境已安装，请重启电脑后再继续登录' });
        return;
      }
      this.transition(flow, 'install-failed', { error: sanitizeLoginMessage(err, '安装虚拟机失败') });
      return;
    }
    if (flow.disposed || flow.runToken !== token) return;
    const st = vm.status();
    if (st.needs === 'restart') {
      this.transition(flow, 'restart', { error: '虚拟机环境已安装，请重启电脑后再继续登录' });
      return;
    }
    this.transition(flow, 'preparing', { error: null });
    await this.runAttempt(flow, null);
  }

  private async runAttempt(flow: InternalFlow, existingDir: string | null): Promise<void> {
    const token = ++flow.runToken;
    const abort = new AbortController();
    flow.attemptAbort = abort;

    try {
      // 1. 虚拟机位置先通过 VmLifecycle 申请 login 占用
      if (flow.route.place === 'vm') {
        const vm = this.deps.vmLifecycle;
        if (!vm) {
          await this.failFlow(flow, '虚拟机服务未配置，无法在虚拟机中登录');
          return;
        }
        if (!flow.vmLease) {
          try {
            flow.vmLease = await vm.acquire({ kind: 'login', id: flow.flowId }, { start: true, signal: abort.signal });
          } catch (err) {
            if (flow.disposed || flow.runToken !== token || abort.signal.aborted) return;
            if (isInstallRequiredError(err)) {
              this.transition(flow, 'need-vm', { error: '需要先安装虚拟机环境才能在虚拟机中登录' });
              return;
            }
            const st = vm.status();
            if (st.needs === 'restart') {
              this.transition(flow, 'restart', { error: '需要先重启电脑完成虚拟机安装' });
              return;
            }
            await this.failFlow(flow, sanitizeLoginMessage(err, '启动虚拟机失败'));
            return;
          }
        }
        if (flow.disposed || flow.runToken !== token || abort.signal.aborted) {
          this.releaseVmLease(flow);
          return;
        }

        // 2. 校验虚拟机网络出口（节点不通停在 node-down，绝不自动改直连）
        const check = this.deps.checkRoute
          ? await this.deps.checkRoute(flow.route, abort.signal)
          : defaultCheckRoute(flow.route);
        if (flow.disposed || flow.runToken !== token || abort.signal.aborted) return;
        if (!check.ok) {
          this.transition(flow, 'node-down', {
            error: sanitizeLoginMessage(check.reason, '所选节点不可用，请重试、更换节点或显式改用直连'),
            waiting: undefined,
          });
          return;
        }
      }

      // 3. 准备账号目录：新账号/换位置分配带暂存标记的最终目录，不写账号表；同处重登沿用原目录
      let dir: string;
      let accountId: string;
      if (flow.mode === 'relogin') {
        if (!flow.targetAccountId || !existingDir) {
          await this.failFlow(flow, '重登缺少原账号目录信息');
          return;
        }
        dir = existingDir;
        accountId = flow.targetAccountId;
      } else {
        if (!flow.stagedDir || !flow.stagedAccountId) {
          const root = flow.adapter.rootDir(flow.route.place);
          const allocated = allocateStagingDir({
            root,
            family: flow.adapter.family,
            db: this.deps.db,
            mark: true,
            flowId: flow.flowId,
          });
          flow.stagedDir = allocated.dir;
          flow.stagedRoot = root;
          flow.stagedAccountId = allocated.id;
        }
        dir = flow.stagedDir;
        accountId = flow.stagedAccountId;
      }

      // 4. 启动登录超时计时器
      this.armTimeout(flow, token);

      // 5. 启动适配器登录协议
      const handle = await flow.adapter.beginLogin({
        flowId: flow.flowId,
        kind: flow.kind,
        route: { ...flow.route },
        mode: flow.mode,
        dir,
        accountId,
        label: flow.input.label,
        method: flow.input.method,
        apiKey: flow.input.apiKey,
        baseUrl: flow.input.baseUrl,
        provider: flow.input.provider,
        extra: flow.input.extra,
        signal: abort.signal,
        onWaiting: payload => {
          if (flow.disposed || flow.runToken !== token || isTerminal(flow.status)) return;
          this.transition(flow, 'waiting', { waiting: { ...payload }, error: null });
        },
      });

      handle.done.catch(() => {
        /* 取消或失败时防止未捕获拒绝 */
      });

      if (flow.disposed || flow.runToken !== token || abort.signal.aborted) {
        await this.cleanupHandle(handle, '登录已取消');
        return;
      }

      flow.handle = handle;
      if (flow.status === 'preparing') {
        this.transition(flow, 'waiting', { error: null });
      }

      const outcome = await handle.done;
      if (flow.disposed || flow.runToken !== token || abort.signal.aborted) {
        await this.cleanupHandle(handle, '登录已取消');
        return;
      }

      // 协议完成后即可清理登录子进程与端口转发
      this.clearTimeoutTimer(flow);
      await this.cleanupHandle(handle);
      flow.handle = null;

      // 6. 查重与提交
      if (flow.mode === 'add' && outcome.identityHash && this.deps.findDuplicate) {
        const dup = this.deps.findDuplicate(flow.kind, flow.route.place, outcome.identityHash);
        if (dup) {
          flow.pendingOutcome = outcome;
          flow.duplicateMatch = dup;
          this.transition(flow, 'duplicate', {
            waiting: undefined,
            error: null,
            duplicate: {
              existingAccountId: dup.existingAccountId,
              existingPlace: dup.existingPlace,
              emailHint: outcome.emailHint ?? dup.emailHint ?? null,
              message: `另一位置已存在同一账号，是否改用本次新登录？`,
            },
          });
          // 保留暂存目录，先释放 VM 占用，等用户确认
          this.releaseVmLease(flow);
          return;
        }
      }

      const replaceFrom: AccountKey | undefined =
        flow.mode === 'relocate' && flow.targetAccountId
          ? { family: flow.adapter.family, id: flow.targetAccountId }
          : undefined;

      if (replaceFrom) {
        this.deps.assertCanReplace?.(replaceFrom);
      }

      await this.finalizeCommit(flow, outcome, replaceFrom);
    } catch (err) {
      if (flow.disposed || flow.runToken !== token) return;
      const msg = err instanceof EngineFault
        ? sanitizeLoginMessage(err.message, '登录失败')
        : sanitizeLoginMessage(err, '登录失败');
      await this.failFlow(flow, msg);
    }
  }

  private async finalizeCommit(
    flow: InternalFlow,
    outcome: AdapterLoginOutcome,
    replaceFrom?: AccountKey,
  ): Promise<void> {
    const accountId = flow.mode === 'relogin' ? flow.targetAccountId! : flow.stagedAccountId!;
    const dir = outcome.dir;
    const label = (flow.input.label?.trim() || outcome.label?.trim() || accountId).slice(0, 64);

    // 1. 写入账号表（若是替换/换位置，在同一事务中完成旧行软移除与属性迁移）
    this.deps.commitOutcome({
      kind: flow.kind,
      accountId,
      dir,
      place: flow.route.place,
      label,
      outcome,
      replaceFrom,
    });

    // 2. 写库成功后再清除暂存标记，并清空 stagedDir 防止被当作未提交暂存目录误删
    if (flow.stagedDir) {
      clearStagingMarker(flow.stagedDir);
      flow.stagedDir = null;
      flow.stagedRoot = null;
    }

    // 3. 如为虚拟机账号，持久化网络出口绑定
    if (flow.route.place === 'vm' && this.deps.setNetworkBinding) {
      const ref: AccountRef = {
        machine: this.deps.machineId,
        type: ACCOUNT_KIND_ENGINE[flow.kind] as AccountRef['type'],
        accountId,
      };
      await this.deps.setNetworkBinding(ref, flow.route);
    }

    // 4. 释放资源并进入 done
    this.clearTimeoutTimer(flow);
    this.releaseVmLease(flow);
    flow.pendingOutcome = undefined;
    flow.duplicateMatch = undefined;
    flow.accountId = accountId;
    this.transition(flow, 'done', { waiting: undefined, duplicate: undefined, error: null });
    this.recordFinished(flow.flowId);
  }

  private async failFlow(flow: InternalFlow, reason: string): Promise<void> {
    if (flow.disposed && isTerminal(flow.status)) return;
    flow.disposed = true;
    flow.runToken += 1;
    this.clearTimeoutTimer(flow);

    const abort = flow.attemptAbort;
    flow.attemptAbort = null;
    if (abort && !abort.signal.aborted) {
      abort.abort();
    }

    const handle = flow.handle;
    flow.handle = null;
    if (handle) {
      await this.cleanupHandle(handle, reason);
    }

    this.releaseVmLease(flow);
    await this.discardStaged(flow);

    flow.pendingOutcome = undefined;
    flow.duplicateMatch = undefined;
    this.transition(flow, 'failed', {
      waiting: undefined,
      duplicate: undefined,
      error: reason,
    });
    this.recordFinished(flow.flowId);
  }

  private async cleanupHandle(handle: AdapterLoginHandle, cancelReason?: string): Promise<void> {
    if (cancelReason !== undefined) {
      try {
        await handle.cancel(cancelReason);
      } catch {
        /* 取消清理容错 */
      }
    }
    try {
      await handle.cleanup?.();
    } catch {
      /* 清理容错 */
    }
  }

  private async discardStaged(flow: InternalFlow): Promise<void> {
    const dir = flow.stagedDir;
    const root = flow.stagedRoot;
    flow.stagedDir = null;
    flow.stagedRoot = null;
    flow.stagedAccountId = null;
    if (!dir || !root) return;
    try {
      await discardStagingDir({
        dir,
        root,
        family: flow.adapter.family,
        db: this.deps.db,
      });
    } catch {
      this.deps.log?.(`[login-flow] discard-staging-failed flow=${flow.flowId}`);
    }
  }

  private releaseVmLease(flow: InternalFlow): void {
    if (!flow.vmLease) return;
    try {
      flow.vmLease.release();
    } catch {
      /* release 幂等 */
    }
    flow.vmLease = null;
  }

  private armTimeout(flow: InternalFlow, token: number): void {
    this.clearTimeoutTimer(flow);
    flow.timeoutHandle = setTimeout(() => {
      if (flow.disposed || flow.runToken !== token || isTerminal(flow.status)) return;
      void this.failFlow(flow, '登录超时，已自动取消');
    }, this.timeoutMs);
  }

  private clearTimeoutTimer(flow: InternalFlow): void {
    if (flow.timeoutHandle !== null) {
      clearTimeout(flow.timeoutHandle);
      flow.timeoutHandle = null;
    }
  }

  private transition(
    flow: InternalFlow,
    status: LoginFlowStatus,
    patch: {
      waiting?: LoginWaitingPayload | undefined;
      duplicate?: LoginDuplicateInfo | undefined;
      error?: string | null;
    } = {},
  ): void {
    flow.status = status;
    if ('waiting' in patch) flow.waiting = patch.waiting;
    if ('duplicate' in patch) flow.duplicate = patch.duplicate;
    if ('error' in patch) flow.error = patch.error ?? null;
    flow.updatedAt = Date.now();
    this.deps.log?.(`[login-flow] state flow=${flow.flowId} kind=${flow.kind} status=${flow.status}`);
    this.emit(flow);
  }

  private emit(flow: InternalFlow): void {
    if (!this.deps.onEvent) return;
    const event: LoginFlowEvent = {
      flowId: flow.flowId,
      kind: flow.kind,
      family: flow.adapter.family,
      route: { ...flow.route },
      mode: flow.mode,
      accountId: flow.accountId,
      status: flow.status,
      hasWaitingPrompt: Boolean(flow.waiting),
      hasDuplicate: Boolean(flow.duplicate),
      error: flow.error,
      updatedAt: flow.updatedAt,
    };
    try {
      this.deps.onEvent(event);
    } catch {
      /* 推送订阅异常不影响主流程 */
    }
  }

  private toView(flow: InternalFlow): LoginFlowView {
    return {
      flowId: flow.flowId,
      kind: flow.kind,
      family: flow.adapter.family,
      route: { ...flow.route },
      mode: flow.mode,
      targetAccountId: flow.targetAccountId,
      accountId: flow.accountId,
      status: flow.status,
      ...(flow.waiting ? { waiting: { ...flow.waiting } } : {}),
      ...(flow.duplicate ? { duplicate: { ...flow.duplicate } } : {}),
      error: flow.error,
      createdAt: flow.createdAt,
      updatedAt: flow.updatedAt,
    };
  }

  private recordFinished(flowId: string): void {
    this.finishedOrder.push(flowId);
    while (this.finishedOrder.length > FINISHED_FLOW_LIMIT) {
      const oldest = this.finishedOrder.shift();
      if (oldest) this.flows.delete(oldest);
    }
  }
}
