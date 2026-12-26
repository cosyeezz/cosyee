import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  ACCOUNT_KIND_ENGINE,
  type AccountFamily,
  type AccountKey,
  type AccountKind,
  type AccountPlace,
  type AccountRef,
  type LoginDuplicateInfo,
  type LoginFlowEvent,
  type LoginFlowStatus,
  type LoginFlowSummary,
  type LoginFlowView,
  type LoginInProgressInfo,
  type LoginWaitingPayload,
  type Route,
  type StartLoginInput,
} from '@cosyee/shared';
import { EngineFault, fault } from '../engine/contract.js';
import { pathKey } from '../paths.js';
import type { VmLease, VmLifecycle } from '../vm/lifecycle.js';
import { isInstallRequiredError } from '../vm/vm.js';
import type { AccountDatabase } from './database.js';
import {
  allocateStagingDir,
  clearStagingMarker,
  discardStagingDir,
} from './loginStaging.js';
import type { RouteResolver } from './route.js';
import type {
  AccountAdapter,
  AdapterLoginHandle,
  AdapterLoginOutcome,
} from './types.js';
import type { NetworkRouteCheckResult } from './facade.js';

const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;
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

/** 同一账号已有进行中的登录/换位置流程时抛出的结构化冲突错误 */
export class LoginInProgressFault extends EngineFault {
  readonly loginInProgress: LoginInProgressInfo;
  constructor(flowId: string, message: string) {
    super({ code: 'CONFLICT', message, retryable: false });
    this.loginInProgress = { code: 'login-in-progress', flowId, message };
  }
}

export function getLoginInProgressInfo(err: unknown): LoginInProgressInfo | null {
  if (err instanceof LoginInProgressFault) return err.loginInProgress;
  return null;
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
  routeResolver: RouteResolver;
  vmLifecycle: VmLifecycle;
  checkRoute: (route: Route, signal: AbortSignal) => Promise<NetworkRouteCheckResult> | NetworkRouteCheckResult;
  setNetworkBinding: (ref: AccountRef, route: Route) => Promise<void> | void;
  clearNetworkBinding: (ref: AccountRef) => Promise<void> | void;
  /** 查重回调：检查另一处是否已有同类型同身份的活跃账号 */
  findDuplicate?: (kind: AccountKind, place: AccountPlace, identityHash: string) => DuplicateMatch | null;
  /** 换位置登录成功后查目标处是否已并发出现同类型同身份的活跃账号 */
  findDuplicateAtTarget?: (
    kind: AccountKind,
    place: AccountPlace,
    identityHash: string,
    excludeAccountId?: string,
  ) => DuplicateMatch | null;
  /** 替换重复账号或换位置提交前的占用检查；若在用必须抛出带原因的错误 */
  assertCanReplace?: (key: AccountKey, opts?: { excludeFlowId?: string }) => void;
  /** 提交新账号（可选在同一事务替换多个旧账号）；原账号排第一，可返回实际写入的账号 ID */
  commitOutcome: (params: {
    kind: AccountKind;
    accountId: string;
    dir: string;
    place: AccountPlace;
    label: string;
    outcome: AdapterLoginOutcome;
    replaces: AccountKey[];
  }) => string | void;
  onEvent?: (event: LoginFlowEvent) => void;
  machineId: string;
  timeoutMs?: number;
  cleanupTimeoutMs?: number;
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
  /** 重登时原账号目录，跨重试与换出口全程保留 */
  existingDir: string | null;
  /** 换位置时原账号的身份哈希，用于校验新登录是否同一账号 */
  expectedIdentityHash: string | null;
  accountId: string | null;
  status: LoginFlowStatus;
  waiting?: LoginWaitingPayload;
  duplicate?: LoginDuplicateInfo;
  duplicateMatch?: DuplicateMatch;
  pendingOutcome?: AdapterLoginOutcome;
  error: string | null;
  warning: string | null;
  pendingWarning: string | null;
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
  /** beginLogin 尚未返回时的进行中 Promise，用于取消时等待并清理 */
  beginPromise: Promise<AdapterLoginHandle | null> | null;
  /** 当前尝试的取消控制器 */
  attemptAbort: AbortController | null;
  timeoutHandle: ReturnType<typeof setTimeout> | null;
  runToken: number;
  disposed: boolean;
  /** 提交锁：进入后取消/超时不再破坏已提交状态，并发确认复用同一 Promise */
  committing: boolean;
  commitPromise: Promise<void> | null;
  failPromise: Promise<void> | null;
  terminalRecorded: boolean;
}

function isTerminal(status: LoginFlowStatus): boolean {
  return status === 'done' || status === 'failed';
}

async function waitWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ settled: true; value: T } | { settled: false }> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise.then(value => ({ settled: true as const, value })),
      new Promise<{ settled: false }>(resolve => {
        timer = setTimeout(() => resolve({ settled: false }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export class LoginFlowManager {
  private readonly flows = new Map<string, InternalFlow>();
  private readonly finishedOrder: string[] = [];
  private readonly timeoutMs: number;
  private readonly cleanupTimeoutMs: number;

  constructor(private readonly deps: LoginFlowManagerDeps) {
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    this.cleanupTimeoutMs = deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  }

  /** 启动登录（add / relogin / relocate） */
  start(
    input: StartLoginInput,
    opts?: {
      mode?: 'add' | 'relogin' | 'relocate';
      targetAccountId?: string | null;
      existingDir?: string | null;
      expectedIdentityHash?: string | null;
    },
  ): LoginFlowView {
    const adapter = this.deps.getAdapter(input.kind);
    const caps = adapter.capabilities(this.deps.hostOnlyEngines);
    if (!caps.places.includes(input.route.place)) {
      throw fault('UNSUPPORTED', caps.vmUnavailableReason ?? `该账号类型不支持在 ${input.route.place} 运行`);
    }

    const mode = opts?.mode ?? (input.accountId ? 'relogin' : 'add');
    const targetAccountId = opts?.targetAccountId ?? input.accountId ?? null;
    if ((mode === 'relogin' || mode === 'relocate') && targetAccountId) {
      const existing = this.activeFlowForAccount(adapter.family, targetAccountId);
      if (existing) {
        throw new LoginInProgressFault(
          existing.flowId,
          `该账号已有进行中的登录流程（${existing.flowId}），请先接回或取消原流程`,
        );
      }
    }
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
      existingDir: opts?.existingDir ?? null,
      expectedIdentityHash: opts?.expectedIdentityHash ?? null,
      accountId: null,
      status: 'preparing',
      error: null,
      warning: null,
      pendingWarning: null,
      createdAt: now,
      updatedAt: now,
      stagedDir: null,
      stagedRoot: null,
      stagedAccountId: null,
      vmLease: null,
      handle: null,
      beginPromise: null,
      attemptAbort: null,
      timeoutHandle: null,
      runToken: 0,
      disposed: false,
      committing: false,
      commitPromise: null,
      failPromise: null,
      terminalRecorded: false,
    };

    this.flows.set(flowId, flow);
    this.emit(flow);
    this.deps.log?.(`[login-flow] start flow=${flowId} kind=${flow.kind} mode=${flow.mode} place=${flow.route.place}`);
    void this.runAttempt(flow);
    return this.toView(flow);
  }

  /** 列表仅返回脱敏摘要（不含 url、userCode、prompt、emailHint） */
  list(): LoginFlowSummary[] {
    const out: LoginFlowSummary[] = [];
    for (const flow of this.flows.values()) {
      if (!isTerminal(flow.status)) {
        out.push(this.toSummary(flow));
      }
    }
    return out;
  }

  /** 单个流程查询返回完整视图（含 waiting / duplicate 提示字段） */
  get(flowId: string): LoginFlowView | null {
    const flow = this.flows.get(flowId);
    return flow ? this.toView(flow) : null;
  }

  /** 查询某账号当前是否有进行中的重登或换位置流程 */
  activeFlowIdForAccount(family: AccountFamily, accountId: string, excludeFlowId?: string): string | null {
    return this.activeFlowForAccount(family, accountId, excludeFlowId)?.flowId ?? null;
  }

  private activeFlowForAccount(
    family: AccountFamily,
    accountId: string,
    excludeFlowId?: string,
  ): InternalFlow | null {
    for (const flow of this.flows.values()) {
      if (isTerminal(flow.status)) continue;
      if (flow.flowId === excludeFlowId) continue;
      if (flow.mode !== 'relogin' && flow.mode !== 'relocate') continue;
      if (flow.adapter.family === family && flow.targetAccountId === accountId) {
        return flow;
      }
    }
    return null;
  }

  /** 返回当前处于活跃登录中的暂存目录集合（按 pathKey 规范化，供启动清理避让） */
  activeStagingDirs(): Set<string> {
    const out = new Set<string>();
    for (const flow of this.flows.values()) {
      if (!isTerminal(flow.status) && flow.stagedDir) {
        out.add(pathKey(path.resolve(flow.stagedDir)));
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
    void this.runAttempt(flow);
    return this.toView(flow);
  }

  async updateRoute(flowId: string, nextRoute: Route): Promise<LoginFlowView> {
    const flow = this.requireFlow(flowId);
    if (flow.status !== 'node-down') {
      throw fault('CONFLICT', '只有在节点不可用时才能切换登录网络出口');
    }
    if (flow.mode === 'relogin' && nextRoute.place !== flow.route.place) {
      throw fault('CONFLICT', '重登只能在同一位置切换网络出口，跨位置请使用换位置接口');
    }
    if (flow.mode === 'relocate' && flow.targetAccountId) {
      const originPlaceRaw = this.deps.db.placeOf({ family: flow.adapter.family, id: flow.targetAccountId });
      if (originPlaceRaw === undefined) {
        throw fault('CONFLICT', '原账号已不存在或已被移除，无法继续换位置');
      }
      const originPlace: AccountPlace = originPlaceRaw ?? 'host';
      if (nextRoute.place === originPlace) {
        throw fault('CONFLICT', '换位置不能改回原账号所在位置，如需留在原位置请直接取消换位置');
      }
    }
    const caps = flow.adapter.capabilities(this.deps.hostOnlyEngines);
    if (!caps.places.includes(nextRoute.place)) {
      throw fault('UNSUPPORTED', caps.vmUnavailableReason ?? `不支持切换到位置 ${nextRoute.place}`);
    }
    // 在任何 await 之前同步切换状态并推进 runToken，拒绝并发二次 updateRoute
    const prevPlace = flow.route.place;
    const token = ++flow.runToken;
    flow.route = { ...nextRoute };
    this.transition(flow, 'preparing', { error: null, waiting: undefined });
    if (nextRoute.place !== prevPlace) {
      this.releaseVmLease(flow);
      await this.discardStaged(flow);
    }
    if (flow.disposed || flow.failPromise !== null || flow.runToken !== token || isTerminal(flow.status)) {
      return this.toView(flow);
    }
    void this.runAttempt(flow);
    return this.toView(flow);
  }

  async resolveDuplicate(flowId: string, choice: 'use-new' | 'discard'): Promise<LoginFlowView> {
    const flow = this.requireFlow(flowId);
    // 若并发已有一次提交正在进行，复用同一 Promise，避免重复写库或误报状态冲突
    if (flow.commitPromise) {
      await flow.commitPromise;
      return this.toView(flow);
    }
    // 若流程已在失败收尾或已释放，等待收尾完成并返回最终状态，绝不进入提交
    if (flow.failPromise) {
      await flow.failPromise;
      return this.toView(flow);
    }
    if (flow.disposed || isTerminal(flow.status)) {
      throw fault('CONFLICT', '登录流程已取消或结束');
    }
    if (flow.status !== 'duplicate' || !flow.pendingOutcome || !flow.duplicateMatch) {
      throw fault('CONFLICT', '当前登录流程不在重复账号确认状态');
    }

    if (choice === 'discard') {
      await this.failFlow(flow, '已放弃本次新登录，保留原有账号');
      return this.toView(flow);
    }

    const match = flow.duplicateMatch;
    const outcome = flow.pendingOutcome;
    const dupKey: AccountKey = { family: match.existingFamily, id: match.existingAccountId };
    // 换位置遇目标处重复账号时，原账号排第一、目标处重复账号排第二，同一事务全部迁到新账号
    const replaces: AccountKey[] = [];
    if (flow.mode === 'relocate' && flow.targetAccountId) {
      const originKey: AccountKey = { family: flow.adapter.family, id: flow.targetAccountId };
      replaces.push(originKey);
      if (originKey.family !== dupKey.family || originKey.id !== dupKey.id) {
        replaces.push(dupKey);
      }
    } else {
      replaces.push(dupKey);
    }

    // 先对所有待替换账号做移除同款占用检查（原账号排除本流程编号）；任一不通过则保持 duplicate 状态
    this.assertCanReplaceAll(flow, replaces);

    if (flow.failPromise) {
      await flow.failPromise;
      return this.toView(flow);
    }
    if (flow.disposed || isTerminal(flow.status)) {
      throw fault('CONFLICT', '登录流程已取消或结束');
    }

    try {
      await this.finalizeCommit(flow, outcome, replaces);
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
    // 已经进入提交临界区时不再中断，等待提交完成后返回最终状态
    if (flow.committing && flow.commitPromise) {
      await flow.commitPromise.catch(() => {});
      return this.toView(flow);
    }
    await this.failFlow(flow, sanitizeLoginMessage(reason, '用户已取消登录'));
    return this.toView(flow);
  }

  async dispose(): Promise<void> {
    const active = [...this.flows.values()].filter(f => !isTerminal(f.status));
    await Promise.allSettled(
      active.map(async f => {
        if (f.committing && f.commitPromise) {
          // 等待正在提交的流程受 cleanupTimeoutMs 上限保护；超时只记日志返回，不删目录也不干扰提交
          const res = await waitWithTimeout(f.commitPromise.catch(() => {}), this.cleanupTimeoutMs);
          if (!res.settled) {
            this.deps.log?.(`[login-flow] dispose-commit-timeout flow=${f.flowId}`);
            return;
          }
          if (isTerminal(f.status)) return;
        }
        await this.failFlow(f, '服务正在关闭，登录已中止');
      }),
    );
  }

  private isAttemptAborted(flow: InternalFlow, token: number, abort: AbortController): boolean {
    return flow.disposed || flow.failPromise !== null || flow.runToken !== token || abort.signal.aborted || isTerminal(flow.status);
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
      this.releaseVmLease(flow);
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
      this.releaseVmLease(flow);
      this.transition(flow, 'restart', { error: '虚拟机环境已安装，请重启电脑后再继续登录' });
      return;
    }
    this.transition(flow, 'preparing', { error: null });
    await this.runAttempt(flow);
  }

  private async runAttempt(flow: InternalFlow): Promise<void> {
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
          let acquired: VmLease;
          try {
            acquired = await vm.acquire({ kind: 'login', id: flow.flowId }, { start: true, signal: abort.signal });
          } catch (err) {
            if (this.isAttemptAborted(flow, token, abort)) return;
            this.releaseVmLease(flow);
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
          // 拿到占用后若本次尝试已过期/取消，只释放自己刚拿到的局部变量，绝不覆写或释放新尝试的 vmLease
          if (this.isAttemptAborted(flow, token, abort)) {
            try { acquired.release(); } catch { /* 幂等 */ }
            return;
          }
          flow.vmLease = acquired;
        }
        if (this.isAttemptAborted(flow, token, abort)) {
          return;
        }

        // 2. 校验虚拟机网络出口（节点不通停在 node-down，释放占用，绝不自动改直连）
        const check = await this.deps.checkRoute(flow.route, abort.signal);
        if (this.isAttemptAborted(flow, token, abort)) return;
        if (!check.ok) {
          this.releaseVmLease(flow);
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
        if (!flow.targetAccountId || !flow.existingDir) {
          await this.failFlow(flow, '重登缺少原账号目录信息');
          return;
        }
        dir = flow.existingDir;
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

      // 5. 启动适配器登录协议（记录 beginPromise 以便取消时等待其落定）
      const rawBegin = flow.adapter.beginLogin({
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
          if (flow.disposed || flow.runToken !== token || isTerminal(flow.status) || flow.committing) return;
          this.transition(flow, 'waiting', { waiting: { ...payload }, error: null });
        },
      });
      const trackedBegin: Promise<AdapterLoginHandle | null> = rawBegin.catch(() => null);
      flow.beginPromise = trackedBegin;

      let handle: AdapterLoginHandle;
      try {
        handle = await rawBegin;
      } finally {
        if (flow.beginPromise === trackedBegin) {
          flow.beginPromise = null;
        }
      }

      handle.done.catch(() => {
        /* 取消或失败时防止未捕获拒绝 */
      });

      if (this.isAttemptAborted(flow, token, abort)) {
        await this.cleanupHandleBounded(handle, '登录已取消');
        return;
      }

      flow.handle = handle;
      if (flow.status === 'preparing') {
        this.transition(flow, 'waiting', { error: null });
      }

      const outcome = await handle.done;
      if (this.isAttemptAborted(flow, token, abort)) {
        await this.cleanupHandleBounded(handle, '登录已取消');
        return;
      }

      // 协议完成后即可清理登录子进程与端口转发（受 cleanupTimeoutMs 限制；超时或异常记 warning 后照常提交）
      this.clearTimeoutTimer(flow);
      flow.handle = null;
      const cleanRes = await this.cleanupHandleBounded(handle);
      if (this.isAttemptAborted(flow, token, abort)) {
        return;
      }
      if (!cleanRes.ok) {
        this.deps.log?.(`[login-flow] post-login-cleanup-incomplete flow=${flow.flowId} timedOut=${cleanRes.timedOut}`);
        flow.pendingWarning = cleanRes.timedOut
          ? '登录已完成，但清理登录进程超时'
          : '登录已完成，但清理登录进程出现异常';
      }

      // 6. 换位置身份核对（原账号与新登录都有身份且不同，拒绝替换并清理本次目录）
      if (
        flow.mode === 'relocate'
        && flow.expectedIdentityHash
        && outcome.identityHash
        && flow.expectedIdentityHash !== outcome.identityHash
      ) {
        await this.failFlow(flow, '登录的不是同一个账号');
        return;
      }

      // 7. 查重与提交
      if (flow.mode === 'add' && outcome.identityHash && this.deps.findDuplicate) {
        const dup = this.deps.findDuplicate(flow.kind, flow.route.place, outcome.identityHash);
        if (dup) {
          flow.pendingOutcome = outcome;
          flow.duplicateMatch = dup;
          // 保留暂存目录，立即释放 VM 占用，等用户确认
          this.releaseVmLease(flow);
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
          return;
        }
      }

      if (flow.mode === 'relocate' && outcome.identityHash && this.deps.findDuplicateAtTarget) {
        const targetDup = this.deps.findDuplicateAtTarget(
          flow.kind,
          flow.route.place,
          outcome.identityHash,
          flow.targetAccountId ?? undefined,
        );
        if (targetDup) {
          flow.pendingOutcome = outcome;
          flow.duplicateMatch = targetDup;
          this.releaseVmLease(flow);
          this.transition(flow, 'duplicate', {
            waiting: undefined,
            error: null,
            duplicate: {
              existingAccountId: targetDup.existingAccountId,
              existingPlace: targetDup.existingPlace,
              emailHint: outcome.emailHint ?? targetDup.emailHint ?? null,
              message: `目标位置已存在同一账号，是否改用本次新登录？`,
            },
          });
          return;
        }
      }

      const replaces: AccountKey[] =
        flow.mode === 'relocate' && flow.targetAccountId
          ? [{ family: flow.adapter.family, id: flow.targetAccountId }]
          : [];

      if (replaces.length > 0) {
        this.assertCanReplaceAll(flow, replaces);
      }

      if (this.isAttemptAborted(flow, token, abort)) {
        return;
      }

      await this.finalizeCommit(flow, outcome, replaces);
    } catch (err) {
      if (this.isAttemptAborted(flow, token, abort)) return;
      const msg = err instanceof EngineFault
        ? sanitizeLoginMessage(err.message, '登录失败')
        : sanitizeLoginMessage(err, '登录失败');
      await this.failFlow(flow, msg);
    }
  }

  private assertCanReplaceAll(flow: InternalFlow, replaces: readonly AccountKey[]): void {
    for (const key of replaces) {
      const isOrigin =
        flow.mode === 'relocate'
        && flow.targetAccountId !== null
        && key.family === flow.adapter.family
        && key.id === flow.targetAccountId;
      this.deps.assertCanReplace?.(key, isOrigin ? { excludeFlowId: flow.flowId } : undefined);
    }
  }

  private finalizeCommit(
    flow: InternalFlow,
    outcome: AdapterLoginOutcome,
    replaces: AccountKey[],
  ): Promise<void> {
    if (flow.commitPromise) return flow.commitPromise;
    if (flow.disposed || flow.failPromise !== null || isTerminal(flow.status)) {
      return Promise.reject(fault('CONFLICT', '登录流程已取消或结束，拒绝提交'));
    }

    flow.committing = true;
    this.clearTimeoutTimer(flow);

    const task = (async () => {
      const requestedId = flow.mode === 'relogin' ? flow.targetAccountId! : flow.stagedAccountId!;
      const dir = outcome.dir;
      const label = (flow.input.label?.trim() || outcome.label?.trim() || requestedId).slice(0, 64);

      let vmRef: AccountRef | null = null;
      let prevVmRoute: Route | null = null;
      let bindingWritten = false;

      try {
        // 1. 如为虚拟机账号，先持久化网络出口绑定，再写账号库；写库失败时回滚本次网络绑定
        if (flow.route.place === 'vm') {
          vmRef = {
            machine: this.deps.machineId,
            type: ACCOUNT_KIND_ENGINE[flow.kind] as AccountRef['type'],
            accountId: requestedId,
          };
          if (flow.mode === 'relogin') {
            try {
              prevVmRoute = this.deps.routeResolver.routeOf(vmRef);
            } catch {
              prevVmRoute = null;
            }
          }
          await this.deps.setNetworkBinding(vmRef, flow.route);
          bindingWritten = true;
        }

        // 1.5 异步等待网络绑定之后、写库之前，再重查一次所有待替换账号（不通过时自动回滚绑定）
        if (replaces.length > 0) {
          this.assertCanReplaceAll(flow, replaces);
        }

        // 2. 写入账号表（若是替换/换位置，在同一事务中完成所有旧行软移除/隐藏与属性迁移）
        const returnedId = this.deps.commitOutcome({
          kind: flow.kind,
          accountId: requestedId,
          dir,
          place: flow.route.place,
          label,
          outcome,
          replaces,
        });
        const finalAccountId =
          typeof returnedId === 'string' && returnedId.trim() ? returnedId.trim() : requestedId;

        // 3. 写库成功后再清除暂存标记；若删标记失败绝不回退为 failed，仅记 warning 并进入 done
        const warnings: string[] = [];
        if (flow.pendingWarning) {
          warnings.push(flow.pendingWarning);
          flow.pendingWarning = null;
        }
        if (flow.stagedDir) {
          const stagedDir = flow.stagedDir;
          flow.stagedDir = null;
          flow.stagedRoot = null;
          try {
            clearStagingMarker(stagedDir);
          } catch (err) {
            warnings.push(`账号已保存，但清理暂存标记失败：${sanitizeLoginMessage(err, '未知错误')}`);
            this.deps.log?.(`[login-flow] clear-staging-marker-failed flow=${flow.flowId}`);
          }
        }
        const warning = warnings.length > 0 ? warnings.join('；') : null;

        // 4. 释放资源并进入唯一终态 done
        this.releaseVmLease(flow);
        flow.pendingOutcome = undefined;
        flow.duplicateMatch = undefined;
        flow.accountId = finalAccountId;
        this.transition(flow, 'done', {
          waiting: undefined,
          duplicate: undefined,
          error: null,
          warning,
        });
        this.recordFinished(flow);
      } catch (err) {
        if (bindingWritten && vmRef) {
          try {
            if (flow.mode === 'relogin' && prevVmRoute && prevVmRoute.place === 'vm' && prevVmRoute.via !== 'unset') {
              await this.deps.setNetworkBinding(vmRef, prevVmRoute);
            } else {
              await this.deps.clearNetworkBinding(vmRef);
            }
          } catch {
            this.deps.log?.(`[login-flow] rollback-network-binding-failed flow=${flow.flowId}`);
          }
        }
        flow.committing = false;
        flow.commitPromise = null;
        throw err;
      }
    })();

    flow.commitPromise = task;
    return task;
  }

  private failFlow(flow: InternalFlow, reason: string): Promise<void> {
    if (isTerminal(flow.status)) return Promise.resolve();
    if (flow.failPromise) return flow.failPromise;

    const task = (async () => {
      if (flow.committing && flow.commitPromise) {
        await flow.commitPromise.catch(() => {});
        if (isTerminal(flow.status)) return;
      }

      flow.disposed = true;
      flow.runToken += 1;
      this.clearTimeoutTimer(flow);

      const abort = flow.attemptAbort;
      flow.attemptAbort = null;
      if (abort && !abort.signal.aborted) {
        abort.abort();
      }

      let processSettled = true;
      let handleToClean = flow.handle;
      flow.handle = null;

      // 若 beginLogin 尚未返回，等待其有上限地落定再决定是否清理目录
      const pendingBegin = flow.beginPromise;
      if (pendingBegin) {
        const res = await waitWithTimeout(pendingBegin, this.cleanupTimeoutMs);
        if (!res.settled) {
          processSettled = false;
        } else if (res.value && !handleToClean) {
          handleToClean = res.value;
        }
      }

      if (handleToClean) {
        const cleanRes = await this.cleanupHandleBounded(handleToClean, reason);
        if (!cleanRes.ok) {
          processSettled = false;
        }
      }

      // 无论清理是否超时，始终释放虚拟机占用，避免泄漏
      this.releaseVmLease(flow);

      if (processSettled) {
        await this.discardStaged(flow);
      } else if (flow.stagedDir) {
        // 确认不了子进程已退出（超时或取消/清理抛错）时，保留带标记目录留待下次启动清理，但退出活跃列表
        this.deps.log?.(`[login-flow] retain-staging-dir-on-incomplete-cleanup flow=${flow.flowId}`);
        flow.stagedDir = null;
        flow.stagedRoot = null;
        flow.stagedAccountId = null;
      }

      flow.pendingOutcome = undefined;
      flow.duplicateMatch = undefined;
      flow.pendingWarning = null;
      if (!isTerminal(flow.status)) {
        this.transition(flow, 'failed', {
          waiting: undefined,
          duplicate: undefined,
          error: reason,
        });
        this.recordFinished(flow);
      }
    })();

    flow.failPromise = task;
    return task;
  }

  /**
   * 清理登录协议句柄：
   * - cancel 与 cleanup 各自受 cleanupTimeoutMs 限制
   * - cancel 抛错或超时后仍尝试调用 cleanup
   * - 任一步骤抛错或超时都返回 ok: false，调用方不得误认为进程已安全退出
   */
  private async cleanupHandleBounded(
    handle: AdapterLoginHandle,
    cancelReason?: string,
  ): Promise<{ ok: boolean; timedOut: boolean }> {
    let ok = true;
    let timedOut = false;

    if (cancelReason !== undefined) {
      const cancelRes = await waitWithTimeout(
        Promise.resolve().then(() => handle.cancel(cancelReason)).then(() => true, () => false),
        this.cleanupTimeoutMs,
      );
      if (!cancelRes.settled) {
        ok = false;
        timedOut = true;
      } else if (!cancelRes.value) {
        ok = false;
      }
    }

    if (handle.cleanup) {
      const cleanupRes = await waitWithTimeout(
        Promise.resolve().then(() => handle.cleanup!()).then(() => true, () => false),
        this.cleanupTimeoutMs,
      );
      if (!cleanupRes.settled) {
        ok = false;
        timedOut = true;
      } else if (!cleanupRes.value) {
        ok = false;
      }
    }

    return { ok, timedOut };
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
      if (flow.disposed || flow.runToken !== token || isTerminal(flow.status) || flow.committing) return;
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
      warning?: string | null;
    } = {},
  ): void {
    flow.status = status;
    if ('waiting' in patch) flow.waiting = patch.waiting;
    if ('duplicate' in patch) flow.duplicate = patch.duplicate;
    if ('error' in patch) flow.error = patch.error ?? null;
    if ('warning' in patch) flow.warning = patch.warning ?? null;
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
      warning: flow.warning,
      updatedAt: flow.updatedAt,
    };
    try {
      this.deps.onEvent(event);
    } catch {
      /* 推送订阅异常不影响主流程 */
    }
  }

  private toSummary(flow: InternalFlow): LoginFlowSummary {
    return {
      flowId: flow.flowId,
      kind: flow.kind,
      family: flow.adapter.family,
      route: { ...flow.route },
      mode: flow.mode,
      targetAccountId: flow.targetAccountId,
      accountId: flow.accountId,
      status: flow.status,
      hasWaitingPrompt: Boolean(flow.waiting),
      hasDuplicate: Boolean(flow.duplicate),
      error: flow.error,
      warning: flow.warning,
      createdAt: flow.createdAt,
      updatedAt: flow.updatedAt,
    };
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
      warning: flow.warning,
      createdAt: flow.createdAt,
      updatedAt: flow.updatedAt,
    };
  }

  private recordFinished(flow: InternalFlow): void {
    if (flow.terminalRecorded) return;
    flow.terminalRecorded = true;
    this.finishedOrder.push(flow.flowId);
    while (this.finishedOrder.length > FINISHED_FLOW_LIMIT) {
      const oldest = this.finishedOrder.shift();
      if (oldest) this.flows.delete(oldest);
    }
  }
}
