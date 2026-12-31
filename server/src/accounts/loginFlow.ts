import path from 'node:path';
import { verifyDirectoryPlace, type DirectoryPlace } from './isolated.js';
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
import { loginProfileId } from '../egress/loginProfile.js';
import { pathKey } from '../paths.js';
import type { VmLease, VmLifecycle } from '../vm/lifecycle.js';
import { isInstallRequiredError } from '../vm/vm.js';
import { selectedVmId, type CommitPermit, type LoginTargets } from './loginTargets.js';
import type { AccountDatabase } from './database.js';
import {
  allocateStagingDir,
  clearStagingMarker,
  discardStagingDir,
} from './loginStaging.js';
import type {
  AccountAdapter,
  AdapterLoginHandle,
  AdapterLoginOutcome,
} from './types.js';
import type { NetworkRouteCheckResult } from './facade.js';
import { AccountBusyFault } from './types.js';
import { cleanLabel } from './label.js';

export const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;
const FINISHED_FLOW_LIMIT = 64;

import type { BindingWrite, RawNetworkBinding } from './loginTargets.js';
export type { RawNetworkBinding, VmBoundRoute } from './loginTargets.js';

export interface NetworkBindingOps {
  readNetworkBinding: (ref: AccountRef) => Promise<RawNetworkBinding> | RawNetworkBinding;
  setNetworkBinding: (ref: AccountRef, route: Route, write: BindingWrite) => Promise<void> | void;
  clearNetworkBinding: (ref: AccountRef, write: BindingWrite) => Promise<void> | void;
  log?: (message: string) => void;
}

const REDACTED_MARKER = '[已隐藏]';

/** 先截到这个长度再查起点：输出最多 240 字，也避免超长返回内容拖慢匹配 */
const SANITIZE_SCAN_LIMIT = 2048;

/**
 * 敏感起点列表：命中任意一条，就从最早的起点截到整条消息末尾。
 * 只判断“从哪里开始敏感”，不判断到哪里结束，所以值里有空格、引号、换行都不会漏；宁可多隐藏。
 */
const SENSITIVE_START_PATTERNS: readonly RegExp[] = [
  // 任意 协议://
  /[A-Za-z0-9+.-]*:\/\//,
  // 盘符路径（C:\... 或 C:/...）
  /(?<![A-Za-z0-9_])[A-Za-z]:[\\/]/,
  // 任何反斜杠：UNC / WSL 路径、转义过的 JSON（正常提示里不会出现）
  /\\/,
  // 正斜杠 UNC，以及不紧跟文字或数字的绝对路径（“登录/注册”“1/2”不算）
  /(?<![\p{L}\p{N}])\/(?=\S)/u,
  // 紧跟在中文后面的绝对路径：/home/…、/abc/…
  /(?<=\p{Script=Han})\/(?:(?:home|root|Users|mnt|tmp|var|etc|usr|opt|bin|sbin|dev|proc|sys|run|lib|srv|boot|Volumes|Applications|Library|System|private)\b|[A-Za-z0-9._-]+\/)/u,
  // ~/、~用户名/、$HOME/ 开头的路径
  /(?:~[A-Za-z0-9._-]*|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?)\//,
  // Bearer / Basic 认证头
  /\b(?:Bearer|Basic)\s+\S/i,
  // 名字像凭据的键及其后的值（含 JSON 带引号写法）
  /["']?(?<![A-Za-z0-9_])[A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_ -]?key|apikey|auth[_ -]?code|code|cookie|session|refresh|access|credential|private[_ -]?key|authorization)[A-Za-z0-9_.-]*["']?\s*[:=：]/i,
  /(?:密码|口令|令牌|密钥)["']?\s*[:=：]/,
  // 邮箱
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
  // 常见凭据前缀（sk-、ksk_、ghp_/gho_/ghu_/ghs_/ghr_、github_pat_、AIza、ya29.、xox*、AKIA、JWT eyJ...）
  /(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{4,}|ksk_[A-Za-z0-9_-]{4,}|gh[pousr]_[A-Za-z0-9_-]{4,}|github_pat_[A-Za-z0-9_-]{4,}|AIza[0-9A-Za-z_-]{8,}|ya29\.[0-9A-Za-z._-]{6,}|xox[baprs]-[A-Za-z0-9_-]{6,}|AKIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,})/,
];

function findEarliestSensitiveStart(text: string): number {
  let earliest = -1;
  for (const re of SENSITIVE_START_PATTERNS) {
    const m = re.exec(text);
    if (m && (earliest === -1 || m.index < earliest)) {
      earliest = m.index;
    }
  }
  return earliest;
}

/** 脱敏错误与提示消息：从最早的敏感起点截到整条消息末尾换成“[已隐藏]”，没有可读文字时用默认提示 */
export function sanitizeLoginMessage(raw: unknown, fallback = '登录失败'): string {
  const text = raw instanceof Error ? raw.message : raw;
  if (typeof text !== 'string') return fallback;
  const scanned = text.trim().slice(0, SANITIZE_SCAN_LIMIT);
  if (!scanned) return fallback;
  const idx = findEarliestSensitiveStart(scanned);
  if (idx === -1) return scanned.slice(0, 240);
  const prefix = scanned.slice(0, idx);
  if (!/[\p{L}\p{N}]/u.test(prefix.split(REDACTED_MARKER).join(''))) return fallback;
  return `${prefix}${REDACTED_MARKER}`.slice(0, 240);
}

function sanitizeWaitingPayload(payload: LoginWaitingPayload): LoginWaitingPayload {
  const next: LoginWaitingPayload = { ...payload };
  if (typeof next.progress === 'string') {
    next.progress = sanitizeLoginMessage(next.progress, '');
  }
  if (next.prompt && typeof next.prompt === 'object') {
    next.prompt = {
      ...next.prompt,
      ...(typeof next.prompt.message === 'string'
        ? { message: sanitizeLoginMessage(next.prompt.message, '') }
        : {}),
      ...(typeof next.prompt.placeholder === 'string'
        ? { placeholder: sanitizeLoginMessage(next.prompt.placeholder, '') }
        : {}),
    };
  }
  return next;
}

export function sanitizeErrorForThrow(err: unknown, fallback: string): EngineFault {
  const msg = sanitizeLoginMessage(err, fallback);
  if (err instanceof EngineFault && msg === err.message) return err;
  if (err instanceof LoginInProgressFault) {
    return new LoginInProgressFault(err.loginInProgress.flowId, msg);
  }
  if (err instanceof AccountBusyFault) return new AccountBusyFault(msg);
  if (err instanceof EngineFault) {
    return fault(err.code, msg, { retryable: err.error.retryable });
  }
  return fault('INTERNAL', msg);
}

/**
 * 统一的网络出口写入与失败回滚助手（登录提交与换位置/改出口共用这一处实现）：
 * 1. 先读原绑定；读取失败或不可读时直接拒绝，绝不覆盖也不清空
 * 2. 读完、写入之前调用 beforeWrite 再核对一次（关闭、账号变化），不通过就不碰绑定
 * 3. 写入新绑定；即使写入本身抛错也尝试恢复原绑定
 * 4. 执行后续提交/核对；失败时按原绑定恢复（原为 bound 还原原值，原为 none 才清空）
 * 5. 回滚失败时记日志并抛出明确提示“网络出口未能恢复，请检查”
 */
export async function withNetworkBindingRollback<T>(
  ops: NetworkBindingOps,
  ref: AccountRef | null,
  targetRoute: Route,
  beforeWrite: () => void,
  work: () => Promise<T> | T,
  permit?: CommitPermit,
): Promise<T> {
  if (!ref || targetRoute.place !== 'vm') {
    return await work();
  }

  let previous: RawNetworkBinding;
  try {
    previous = await ops.readNetworkBinding(ref);
  } catch (err) {
    throw fault('CONFLICT', `无法读取原有网络出口配置，已取消操作：${sanitizeLoginMessage(err, '读取失败')}`);
  }
  if (previous.status === 'unreadable') {
    throw fault('CONFLICT', `原有网络出口配置不可读，已取消操作：${sanitizeLoginMessage(previous.reason, '配置异常')}`);
  }

  beforeWrite();

  const rollback = async (): Promise<void> => {
    try {
      if (previous.status === 'bound') {
        await ops.setNetworkBinding(ref, previous.route, { expected: previous, permit, rollback: true });
      } else {
        await ops.clearNetworkBinding(ref, { expected: previous, permit, rollback: true });
      }
    } catch {
      (ops.log ?? console.error)('[network-binding] rollback-failed');
      throw fault('INTERNAL', '操作失败，且原网络出口未能恢复，请检查该账号的网络出口设置');
    }
  };

  try {
    await ops.setNetworkBinding(ref, targetRoute, { expected: previous, permit });
  } catch (writeErr) {
    await rollback();
    throw writeErr;
  }

  try {
    return await work();
  } catch (workErr) {
    await rollback();
    throw workErr;
  }
}

/** 同一账号已有进行中的登录/换位置流程：带上流程编号，供界面接回 */
export class LoginInProgressFault extends AccountBusyFault {
  readonly loginInProgress: LoginInProgressInfo;
  constructor(flowId: string, message: string) {
    super(message);
    this.loginInProgress = { code: 'login-in-progress', flowId, message };
  }
}

export function getLoginInProgressInfo(err: unknown): LoginInProgressInfo | null {
  if (err instanceof LoginInProgressFault) return err.loginInProgress;
  return null;
}

/** 确认重复账号失败时抛给调用方的错误：占用中可重试，其余照原错误脱敏 */
function toReplaceError(err: unknown): EngineFault {
  return sanitizeErrorForThrow(
    err,
    err instanceof AccountBusyFault ? '原账号正在使用，无法替换' : '替换已有账号失败',
  );
}

export interface DuplicateMatch {
  registeredIdentity: string | null;
  existingAccountId: string;
  existingFamily: AccountKey['family'];
  existingPlace: AccountPlace;
  existingVmId?: string;
  sameLocation: boolean;
  emailHint?: string | null;
}

export type ReplaceCheckResult =
  | { status: 'ok' }
  | { status: 'busy'; reason: string }
  | { status: 'changed'; reason: string };

/**
 * 统一的账号绑定/迁移占用助手（setRoute、使用已有账号、恢复旧登录、resolveDuplicate、finalizeCommit 共用）：
 * 一次原子获取全部涉及账号的占用，取不全则一个不占并立即可重试拒绝，不排队、不死锁。
 */
export class AccountLockPool {
  private readonly held = new Map<string, string>();

  private static keyOf(key: AccountKey): string {
    return `${key.family}:${key.id}`;
  }

  isLocked(key: AccountKey, excludeOwnerId?: string): boolean {
    const owner = this.held.get(AccountLockPool.keyOf(key));
    return owner !== undefined && owner !== excludeOwnerId;
  }

  tryAcquire(ownerId: string, keys: readonly AccountKey[]): boolean {
    const unique = new Set<string>();
    for (const key of keys) {
      const k = AccountLockPool.keyOf(key);
      const owner = this.held.get(k);
      if (owner !== undefined && owner !== ownerId) {
        return false;
      }
      unique.add(k);
    }
    for (const k of unique) {
      this.held.set(k, ownerId);
    }
    return true;
  }

  acquireOrThrow(ownerId: string, keys: readonly AccountKey[], message?: string): void {
    if (!this.tryAcquire(ownerId, keys)) {
      throw new AccountBusyFault(message ?? '相关账号正在换位置或切换网络出口，请稍后重试');
    }
  }

  release(ownerId: string): void {
    for (const [k, owner] of this.held) {
      if (owner === ownerId) {
        this.held.delete(k);
      }
    }
  }

  activeCount(): number {
    return this.held.size;
  }
}

export interface ReplaceCheckTarget {
  sameIdentity?: AdapterLoginOutcome['sameIdentity'];
  key: AccountKey;
  expectedPlace: AccountPlace;
  expectedVmId?: string;
  expectedIdentity?: string | null;
  allowUnsetIdentity?: boolean;
  expectedKind: AccountKind;
  excludeFlowId?: string;
  excludeLockOwner?: string;
}

export type LoginVm = Pick<LoginFlowManagerDeps, 'vmLifecycle' | 'loginTargets' | 'checkRoute' |
  'readNetworkBinding' | 'setNetworkBinding' | 'clearNetworkBinding'>;

export function loginVm(deps: LoginVm & { forVm?: (id: string) => LoginVm }, route: Route): LoginVm {
  const id = selectedVmId(route);
  if (deps.forVm) return deps.forVm(id);
  if (id !== 'legacy') throw fault('CONFLICT', '指定虚拟机不可用');
  return deps;
}

export interface LoginFlowManagerDeps extends NetworkBindingOps {
  forVm?: (id: string) => LoginVm;
  loginTargets: LoginTargets;
  db: AccountDatabase;
  getAdapter: (kind: AccountKind) => AccountAdapter;
  vmLifecycle: Pick<VmLifecycle, 'acquire' | 'start' | 'status'>;
  checkRoute: (route: Route, signal: AbortSignal) => Promise<NetworkRouteCheckResult> | NetworkRouteCheckResult;
  findDuplicate: (kind: AccountKind, outcome: AdapterLoginOutcome, route: Route, exclude?: readonly string[]) => DuplicateMatch | null;
  /** 统一核对待替换账号（存在/位置/身份/占用），区分 busy 与 changed */
  checkReplace: (target: ReplaceCheckTarget) => ReplaceCheckResult;
  /** 统一的账号绑定/迁移占用助手 */
  accountLocks: AccountLockPool;
  /** 提交新账号（可选在同一事务替换多个旧账号）；原账号排第一，可返回实际写入的账号 ID */
  commitOutcome: (params: {
    kind: AccountKind;
    accountId: string;
    dir: string;
    place: AccountPlace;
    vmId?: string;
    label: string;
    outcome: AdapterLoginOutcome;
    directoryPlace?: DirectoryPlace;
    replaces: AccountKey[];
    duplicateId?: string;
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
  /** 换位置时原账号的起始位置（用于全程核对原账号未被移走或改回原位置） */
  originPlace: AccountPlace | null;
  originVmId?: string;
  /** 重登时原账号目录，跨重试与换出口全程保留 */
  existingDir: string | null;
  /** 换位置时原账号的身份哈希，用于校验新登录是否同一账号 */
  expectedGeneration?: number;
  expectedIdentityHash: string | null;
  accountId: string | null;
  status: LoginFlowStatus;
  stopping: boolean;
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
  /** 登录子进程/句柄是否已确认结束（唯一收口状态；未确认结束前严禁删暂存目录） */
  processConfirmedEnded: boolean;
  /** 当前句柄正在执行的清理 Promise（避免重复调用 cleanup，且迟到完成可更新确认状态） */
  activeCleanupPromise: Promise<boolean> | null;
  activeCleanupAttemptToken: number;
  /** 当前尝试的取消控制器 */
  attemptAbort: AbortController | null;
  timeoutHandle: ReturnType<typeof setTimeout> | null;
  runToken: number;
  disposed: boolean;
  /** 关闭等待提交超时后置位：醒来的提交严禁写库 */
  commitTimedOutOnDispose: boolean;
  /** 提交锁：进入后取消/超时不再破坏已提交状态，并发确认复用同一 Promise */
  committing: boolean;
  directoryCheck?: { cancelled: boolean };
  commitPromise: Promise<void> | null;
  failPromise: Promise<void> | null;
  terminalRecorded: boolean;
}

function isTerminal(status: LoginFlowStatus): boolean {
  return status === 'done' || status === 'failed';
}

export async function waitWithTimeout<T>(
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
  private readonly disposeAbort = new AbortController();
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

  constructor(private readonly deps: LoginFlowManagerDeps) {
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    this.cleanupTimeoutMs = deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw fault('CONFLICT', '账号服务正在关闭，无法执行该操作');
    }
  }

  /** 启动登录（add / relogin / relocate） */
  start(
    input: StartLoginInput,
    opts?: {
      mode?: 'add' | 'relogin' | 'relocate';
      targetAccountId?: string | null;
      originPlace?: AccountPlace | null;
      originVmId?: string;
      existingDir?: string | null;
      expectedGeneration?: number;
      expectedIdentityHash?: string | null;
    },
  ): LoginFlowView {
    this.assertNotDisposed();
    const adapter = this.deps.getAdapter(input.kind);
    const caps = adapter.capabilities();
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
      originPlace: opts?.originPlace ?? null, originVmId: opts?.originVmId,
      existingDir: opts?.existingDir ?? null,
      expectedGeneration: opts?.expectedGeneration,
      expectedIdentityHash: opts?.expectedIdentityHash ?? null,
      accountId: null,
      status: 'preparing',
      stopping: false,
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
      processConfirmedEnded: true,
      activeCleanupPromise: null,
      activeCleanupAttemptToken: 0,
      attemptAbort: null,
      timeoutHandle: null,
      runToken: 0,
      disposed: false,
      commitTimedOutOnDispose: false,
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
  list(): Omit<LoginFlowSummary, 'mine'>[] {
    const out: Omit<LoginFlowSummary, 'mine'>[] = [];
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
    this.assertNotDisposed();
    const flow = this.requireFlow(flowId);
    if (flow.status !== 'waiting' || !flow.handle?.submitCode) {
      throw fault('CONFLICT', '当前登录流程不在等待授权码状态');
    }
    try {
      await flow.handle.submitCode(code);
    } catch (err) {
      throw sanitizeErrorForThrow(err, '提交授权码失败');
    }
    return this.toView(flow);
  }

  async submitAnswer(flowId: string, value: unknown): Promise<LoginFlowView> {
    this.assertNotDisposed();
    const flow = this.requireFlow(flowId);
    if (flow.status !== 'waiting' || !flow.handle?.submitAnswer) {
      throw fault('CONFLICT', '当前登录流程不在等待输入状态');
    }
    try {
      await flow.handle.submitAnswer(value);
    } catch (err) {
      throw sanitizeErrorForThrow(err, '提交输入失败');
    }
    return this.toView(flow);
  }

  async confirmInstallVm(flowId: string): Promise<LoginFlowView> {
    this.assertNotDisposed();
    const flow = this.requireFlow(flowId);
    if (flow.stopping || (flow.status !== 'need-vm' && flow.status !== 'install-failed')) {
      throw fault('CONFLICT', '当前登录流程不在等待安装虚拟机状态');
    }
    const vm = loginVm(this.deps, flow.route).vmLifecycle;
    if (!vm) {
      throw fault('ENGINE_UNAVAILABLE', '虚拟机服务未配置');
    }
    const token = ++flow.runToken;
    this.transition(flow, 'installing', { error: null, waiting: undefined });
    void this.runInstallAndResume(flow, token, vm);
    return this.toView(flow);
  }

  async retry(flowId: string): Promise<LoginFlowView> {
    this.assertNotDisposed();
    const flow = this.requireFlow(flowId);
    if (flow.stopping || (flow.status !== 'node-down' && flow.status !== 'install-failed')) {
      throw fault('CONFLICT', '当前登录状态不支持直接重试');
    }
    if (flow.stagedDir && !this.canDiscardStagedDir(flow).ok) {
      this.detachStagedForStartupCleanup(flow, 'retry-unconfirmed-process');
    }
    flow.stopping = false;
    this.transition(flow, 'preparing', { error: null, waiting: undefined });
    void this.runAttempt(flow);
    return this.toView(flow);
  }

  private reloginRow(flow: InternalFlow) {
    const row = this.deps.db.get({ family: flow.adapter.family, id: flow.targetAccountId! });
    if (!row || row.removedAt !== null || row.generation !== flow.expectedGeneration ||
      (row.id !== 'default' && row.dir !== flow.existingDir) || row.place !== flow.route.place ||
      (flow.route.place === 'vm' && row.vmId !== flow.route.vmId))
      throw fault('CONFLICT', '账号已变化，请重新登录');
    return row;
  }

  async updateRoute(flowId: string, nextRoute: Route): Promise<LoginFlowView> {
    this.assertNotDisposed();
    const flow = this.requireFlow(flowId);
    if (flow.stopping || flow.status !== 'node-down') {
      throw fault('CONFLICT', '只有在节点不可用时才能切换登录网络出口');
    }
    if (nextRoute.place === 'vm') loginVm(this.deps, nextRoute);
    if (flow.route.place === 'vm' && nextRoute.place === 'vm' && nextRoute.vmId !== flow.route.vmId)
      throw fault('CONFLICT', '切换虚拟机请取消后重新登录');
    if (flow.mode === 'relogin' && nextRoute.place !== flow.route.place) {
      throw fault('CONFLICT', '重登只能在同一位置切换网络出口，跨位置请使用换位置接口');
    }
    if (flow.mode === 'relocate' && flow.targetAccountId) {
      const originPlaceRaw = this.deps.db.selectedPlace({ family: flow.adapter.family, id: flow.targetAccountId });
      if (originPlaceRaw === undefined) {
        throw fault('CONFLICT', '原账号已不存在或已被移除，无法继续换位置');
      }
      if (!originPlaceRaw || (nextRoute.place === originPlaceRaw && (nextRoute.place === 'host' ||
        this.deps.db.vmIdOf({ family: flow.adapter.family, id: flow.targetAccountId }) === nextRoute.vmId))) {
        throw fault('CONFLICT', '换位置不能改回原账号所在位置，如需留在原位置请直接取消换位置');
      }
    }
    const caps = flow.adapter.capabilities();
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
    if (this.disposed || flow.disposed || flow.failPromise !== null || flow.runToken !== token || isTerminal(flow.status)) {
      return this.toView(flow);
    }
    void this.runAttempt(flow);
    return this.toView(flow);
  }

  async resolveDuplicate(flowId: string, choice: 'use-new' | 'discard'): Promise<LoginFlowView> {
    this.assertNotDisposed();
    const flow = this.requireFlow(flowId);
    // 若并发已有一次提交正在进行，复用同一 Promise，避免重复写库或误报状态冲突
    if (flow.commitPromise) {
      try {
        await flow.commitPromise;
      } catch (err) {
        throw toReplaceError(err);
      }
      return this.toView(flow);
    }
    if (flow.failPromise || flow.disposed || isTerminal(flow.status)) {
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
    const targets = this.buildReplaceTargets(flow, outcome, match);

    // 第一次核对：busy 时保持 duplicate 状态并抛可重试冲突；changed 时失败收尾
    const firstCheck = this.checkReplaceTargets(targets);
    if (firstCheck.status === 'busy') {
      throw toReplaceError(new AccountBusyFault(firstCheck.reason));
    }
    if (firstCheck.status === 'changed') {
      const msg = sanitizeLoginMessage(firstCheck.reason, '待替换账号状态已变化');
      await this.failFlow(flow, msg);
      throw fault('CONFLICT', msg, { retryable: false });
    }

    if (this.disposed) {
      throw fault('CONFLICT', '账号服务正在关闭，无法执行该操作');
    }
    if (flow.failPromise) {
      await flow.failPromise;
      return this.toView(flow);
    }
    if (flow.disposed || isTerminal(flow.status)) {
      throw fault('CONFLICT', '登录流程已取消或结束');
    }

    try {
      await this.finalizeCommit(flow, outcome, targets);
      return this.toView(flow);
    } catch (err) {
      if (err instanceof AccountBusyFault) {
        // 写绑定后再次核对发现账号正忙：绑定已回滚、提交锁已复位，保持 duplicate 状态允许稍后重试
        this.releaseVmLease(flow);
        throw toReplaceError(err);
      }
      const safeErr = toReplaceError(err);
      if (!this.disposed && !flow.commitTimedOutOnDispose) {
        await this.failFlow(flow, safeErr.message);
      }
      throw safeErr;
    }
  }

  async cancel(flowId: string, reason = '用户已取消登录'): Promise<LoginFlowView> {
    const flow = this.requireFlow(flowId);
    if (isTerminal(flow.status)) {
      return this.toView(flow);
    }
    // 等待目录结果时尚未写库，可取消并由提交路径回滚绑定；实际写入后以提交结果为准。
    if (flow.directoryCheck) flow.directoryCheck.cancelled = true;
    if (flow.committing && flow.commitPromise) {
      await flow.commitPromise.catch(() => {});
    }
    await this.failFlow(flow, sanitizeLoginMessage(reason, '用户已取消登录'));
    return this.toView(flow);
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    if (!this.disposeAbort.signal.aborted) {
      this.disposeAbort.abort();
    }
    this.disposePromise = (async () => {
      const active = [...this.flows.values()].filter(f => !isTerminal(f.status));
      await Promise.allSettled(
        active.map(async f => {
          if (f.committing && f.commitPromise) {
            // 等待正在提交的流程受 cleanupTimeoutMs 上限保护；超时那一刻立即置为唯一 failed 终态、释放 VM 占用、不删目录
            const res = await waitWithTimeout(f.commitPromise.catch(() => {}), this.cleanupTimeoutMs);
            if (!res.settled) {
              f.commitTimedOutOnDispose = true;
              f.disposed = true;
              this.clearTimeoutTimer(f);
              this.releaseVmLease(f);
              f.pendingOutcome = undefined;
              f.duplicateMatch = undefined;
              f.pendingWarning = null;
              await this.discardStaged(f);
              if (!isTerminal(f.status)) {
                this.transition(f, 'failed', {
                  waiting: undefined,
                  duplicate: undefined,
                  error: '服务正在关闭，提交超时已中止',
                });
                this.recordFinished(f);
              }
              this.deps.log?.(`[login-flow] dispose-commit-timeout flow=${f.flowId}`);
              return;
            }
            if (isTerminal(f.status)) return;
          }
          await this.failFlow(f, '服务正在关闭，登录已中止');
        }),
      );
    })();
    return this.disposePromise;
  }

  private isAttemptAborted(flow: InternalFlow, token: number, abort: AbortController): boolean {
    return (
      this.disposed
      || flow.disposed
      || flow.failPromise !== null
      || flow.runToken !== token
      || abort.signal.aborted
      || isTerminal(flow.status)
    );
  }

  private requireFlow(flowId: string): InternalFlow {
    const flow = this.flows.get(flowId);
    if (!flow) {
      throw fault('ACCOUNT_NOT_FOUND', `登录流程不存在: ${flowId}`);
    }
    return flow;
  }

  private async runInstallAndResume(flow: InternalFlow, token: number, vm: LoginVm['vmLifecycle']): Promise<void> {
    try {
      await vm.start();
    } catch (err) {
      if (this.disposed || flow.disposed || flow.runToken !== token) return;
      this.releaseVmLease(flow);
      const st = vm.status();
      if (st.needs === 'restart') {
        this.transition(flow, 'restart', { error: '虚拟机环境已安装，请重启电脑后再继续登录' });
        return;
      }
      this.transition(flow, 'install-failed', { error: sanitizeLoginMessage(err, '安装虚拟机失败') });
      return;
    }
    if (this.disposed || flow.disposed || flow.runToken !== token) return;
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
    const onDisposeAbort = () => abort.abort();
    if (this.disposeAbort.signal.aborted) {
      abort.abort();
    } else {
      this.disposeAbort.signal.addEventListener('abort', onDisposeAbort, { once: true });
    }

    let releaseTarget: (() => void) | undefined;
    try {
      // 在取得虚拟机占用和启动登录句柄前等原目录补验，等待期间可能取消或换代。
      if (flow.mode === 'relogin' && flow.targetAccountId) {
        const key = { family: flow.adapter.family, id: flow.targetAccountId };
        const pending = this.deps.db.directoryReady(key);
        if (pending) {
          await pending;
          if (this.isAttemptAborted(flow, token, abort)) return;
        }
        const row = this.reloginRow(flow);
        if (pending && row.directoryPlace) throw fault('CONFLICT', '账号目录暂时无法核验，请稍后重试');
      }
      // 先核验本次协议；不能把虚拟机网页登录交给本机浏览器或回环转发。
      const execution = flow.route.place === 'vm' ? flow.adapter.vmLogin(flow.input.method) : null;
      if (execution && (execution.browser === 'host' || execution.port !== null))
        throw fault('UNSUPPORTED', '虚拟机登录不能使用本机浏览器或本机回调');
      // 1. 虚拟机位置先通过 VmLifecycle 申请 login 占用
      const network = flow.route.place === 'vm' ? loginVm(this.deps, flow.route) : this.deps;
      if (flow.route.place === 'vm') {
        const vm = network.vmLifecycle;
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
        const check = await network.checkRoute(flow.route, abort.signal);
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

      // 重登可单独挂载暂存目录，正式目录只在提交时换入凭据。
      if ((flow.mode !== 'relogin' || execution?.stageRelogin) && !flow.stagedDir) {
        const root = flow.adapter.rootDir(flow.route.place);
        const allocated = allocateStagingDir({ root, family: flow.adapter.family, db: this.deps.db, mark: true, flowId: flow.flowId });
        flow.stagedDir = allocated.dir;
        flow.stagedRoot = root;
        flow.stagedAccountId = allocated.id;
      }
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
        dir = flow.stagedDir!;
        accountId = flow.stagedAccountId!;
      }

      const row = flow.mode === 'relogin' ? this.reloginRow(flow) : null;
      const loginDir = flow.stagedDir ?? dir;
      releaseTarget = network.loginTargets.register({
        execution,
        machine: this.deps.machineId, type: ACCOUNT_KIND_ENGINE[flow.kind], accountId, dir: loginDir,
        generation: row?.generation ?? 1, flowId: flow.flowId, attempt: token, route: flow.route, signal: abort.signal,
      });

      // 4. 启动登录超时计时器
      this.armTimeout(flow, token);

      // 5. 启动适配器登录协议（记录 beginPromise 与进程确认状态）
      flow.processConfirmedEnded = false;
      flow.activeCleanupPromise = null;
      flow.activeCleanupAttemptToken = token;

      const rawBegin = flow.adapter.beginLogin({
        flowId: flow.flowId,
        kind: flow.kind,
        route: { ...flow.route },
        mode: flow.mode,
        originAccountId: flow.mode === 'relocate' ? flow.targetAccountId ?? undefined : undefined,
        dir,
        ...(execution && { vmLogin: { dir: loginDir, browser: execution.browser } }),
        accountId,
        label: flow.input.label,
        method: flow.input.method,
        apiKey: flow.input.apiKey,
        baseUrl: flow.input.baseUrl,
        provider: flow.input.provider,
        extra: flow.input.extra,
        signal: abort.signal,
        onWaiting: payload => {
          if (this.disposed || flow.disposed || flow.runToken !== token || isTerminal(flow.status) || flow.committing) return;
          this.transition(flow, 'waiting', { waiting: sanitizeWaitingPayload({
            ...payload,
            input: payload.input ?? (payload.authCode === 'none' ? 'none' : 'code'),
            openIn: execution?.browser === 'vm' ? { profile: loginProfileId(ACCOUNT_KIND_ENGINE[flow.kind], accountId) } : null,
          }), error: null });
        },
      });
      const trackedBegin: Promise<AdapterLoginHandle | null> = rawBegin.catch(() => null);
      flow.beginPromise = trackedBegin;

      let handle: AdapterLoginHandle;
      try {
        handle = await rawBegin;
      } catch (err) {
        if (flow.activeCleanupAttemptToken === token) {
          flow.processConfirmedEnded = true;
        }
        throw err;
      } finally {
        if (flow.beginPromise === trackedBegin) {
          flow.beginPromise = null;
        }
      }

      handle.done.catch(() => {
        /* 取消或失败时防止未捕获拒绝 */
      });

      if (this.isAttemptAborted(flow, token, abort)) {
        await this.cleanupFlowHandle(flow, handle, token, '登录已取消');
        return;
      }

      flow.handle = handle;
      if (flow.status === 'preparing') {
        this.transition(flow, 'waiting', { error: null });
      }

      const outcome = await handle.done;
      releaseTarget();
      if (this.isAttemptAborted(flow, token, abort)) {
        await this.cleanupFlowHandle(flow, handle, token, '登录已取消');
        return;
      }

      // 协议完成后即可清理登录子进程与端口转发（受 cleanupTimeoutMs 限制；超时或异常记 warning 后照常提交）
      this.clearTimeoutTimer(flow);
      flow.handle = null;
      // 清理和提交可能耗时，期间不再展示已消费的提示。
      if (flow.waiting) this.transition(flow, flow.status, { waiting: undefined });
      const cleanRes = await this.cleanupFlowHandle(flow, handle, token);
      if (this.isAttemptAborted(flow, token, abort)) {
        return;
      }
      if (!cleanRes.ok) {
        this.deps.log?.(`[login-flow] post-login-cleanup-incomplete flow=${flow.flowId} timedOut=${cleanRes.timedOut}`);
        flow.pendingWarning = cleanRes.timedOut
          ? '登录已完成，但清理登录进程超时'
          : '登录已完成，但清理登录进程出现异常';
      }

      // 6. 换位置只核对两端都读得到的身份；重登时密钥轮换允许哈希变化，可比的登录读不到新身份也不能换入。
      const previous = flow.expectedIdentityHash ?? outcome.previousIdentityHash;
      if (
        previous
        && previous !== outcome.identityHash
        && (flow.mode === 'relocate' ? outcome.identityHash : flow.mode === 'relogin' && outcome.canCompareIdentity)
      ) {
        await this.failFlow(flow, outcome.identityHash ? '登录的不是同一个账号' : '无法确认登录的是不是同一个账号，请重试');
        return;
      }

      // 7. 查重与提交
      if (flow.mode === 'add' && outcome.identityHash) {
        const dup = this.deps.findDuplicate(flow.kind, outcome, flow.route);
        if (dup?.sameLocation) {
          await this.failFlow(flow, '这个账号已经添加过了');
          return;
        }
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

      if (flow.mode === 'relocate' && outcome.identityHash) {
        const targetDup = this.deps.findDuplicate(flow.kind, outcome, flow.route, [flow.targetAccountId!]);
        if (targetDup?.sameLocation) {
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

      const targets = this.buildReplaceTargets(flow, outcome);
      if (targets.length > 0) {
        const check = this.checkReplaceTargets(targets);
        if (check.status !== 'ok') {
          await this.failFlow(flow, sanitizeLoginMessage(check.reason, '原账号状态已变化，无法完成换位置'));
          return;
        }
      }

      if (this.isAttemptAborted(flow, token, abort)) {
        return;
      }

      await this.finalizeCommit(flow, outcome, targets);
    } catch (err) {
      if (this.isAttemptAborted(flow, token, abort)) return;
      const msg = sanitizeLoginMessage(err, '登录失败');
      await this.failFlow(flow, msg);
    } finally {
      releaseTarget?.();
      this.disposeAbort.signal.removeEventListener('abort', onDisposeAbort);
    }
  }

  private buildReplaceTargets(
    flow: InternalFlow,
    outcome: AdapterLoginOutcome,
    dupMatch?: DuplicateMatch,
  ): ReplaceCheckTarget[] {
    const targets: ReplaceCheckTarget[] = [];
    if (flow.mode === 'relocate' && flow.targetAccountId) {
      const originKey: AccountKey = { family: flow.adapter.family, id: flow.targetAccountId };
      const expectedIdentity = flow.expectedIdentityHash ?? outcome.identityHash ?? null;
      targets.push({
        key: originKey,
        expectedPlace: flow.originPlace ?? (flow.route.place === 'vm' ? 'host' : 'vm'), expectedVmId: flow.originVmId,
        expectedIdentity,
        allowUnsetIdentity: !flow.expectedIdentityHash,
        expectedKind: flow.kind,
        excludeFlowId: flow.flowId,
      });
    }
    if (dupMatch) {
      const dupKey: AccountKey = { family: dupMatch.existingFamily, id: dupMatch.existingAccountId };
      const alreadyIncluded = targets.some(
        t => t.key.family === dupKey.family && t.key.id === dupKey.id,
      );
      if (!alreadyIncluded) {
        targets.push({
          key: dupKey,
          expectedPlace: dupMatch.existingPlace, expectedVmId: dupMatch.existingVmId,
          expectedIdentity: dupMatch.registeredIdentity,
          sameIdentity: id => outcome.sameIdentity(id),
          expectedKind: flow.kind,
        });
      }
    }
    return targets;
  }

  private checkReplaceTargets(targets: readonly ReplaceCheckTarget[], excludeLockOwner?: string): ReplaceCheckResult {
    for (const target of targets) {
      const res = this.deps.checkReplace(
        excludeLockOwner ? { ...target, excludeLockOwner } : target,
      );
      if (res.status !== 'ok') return res;
      if (target.sameIdentity && !target.sameIdentity(target.key.id)) return { status: 'changed', reason: '账号身份已变更' };
    }
    return { status: 'ok' };
  }

  private finalizeCommit(
    flow: InternalFlow,
    outcome: AdapterLoginOutcome,
    targets: ReplaceCheckTarget[],
  ): Promise<void> {
    if (flow.commitPromise) return flow.commitPromise;
    if (this.disposed || flow.disposed || flow.commitTimedOutOnDispose || flow.failPromise !== null || isTerminal(flow.status)) {
      return Promise.reject(fault('CONFLICT', '登录流程已取消或结束，拒绝提交'));
    }

    const requestedId = flow.mode === 'relogin' ? flow.targetAccountId! : flow.stagedAccountId!;
    const lockOwnerId = `commit:${flow.flowId}`;
    const lockKeys: AccountKey[] = [
      { family: flow.adapter.family, id: requestedId },
      ...targets.map(t => t.key),
    ];
    if (!this.deps.accountLocks.tryAcquire(lockOwnerId, lockKeys)) {
      return Promise.reject(new AccountBusyFault('相关账号正在换位置或切换网络出口，请稍后重试'));
    }

    flow.committing = true;
    this.clearTimeoutTimer(flow);

    // 占用已取得：之后的每一步（包括读取登录结果）都在 try 里，任何抛错都会归还占用
    const task = (async () => {
      try {
        const dir = outcome.dir;
        const label = cleanLabel(flow.input.label) || cleanLabel(outcome.label) || requestedId;
        const vmRef: AccountRef | null = flow.route.place === 'vm'
          ? {
            machine: this.deps.machineId,
            type: ACCOUNT_KIND_ENGINE[flow.kind] as AccountRef['type'],
            accountId: requestedId,
          }
          : null;

        // 写绑定前和写库前各核对一次：先看是否关闭，再核对全部待替换账号
        const assertCommitAllowed = (): void => {
          if (this.disposed || flow.disposed || flow.commitTimedOutOnDispose) {
            throw fault('CONFLICT', '服务正在关闭，已取消写入账号库');
          }
          if (flow.mode === 'relogin') this.reloginRow(flow);
          const excluded = [requestedId, ...targets.map(t => t.key.id)];
          const conflict = this.deps.findDuplicate(flow.kind, outcome, flow.route, excluded);
          if (conflict && (flow.mode !== 'relocate' || conflict.sameLocation)) {
            throw fault('CONFLICT', '这个账号已经添加过了');
          }
          const check = this.checkReplaceTargets(targets, lockOwnerId);
          if (check.status === 'busy') {
            throw new AccountBusyFault(check.reason);
          }
          if (check.status === 'changed') {
            throw fault('CONFLICT', sanitizeLoginMessage(check.reason, '待替换账号状态已变化'), { retryable: false });
          }
        };

        const warnings: string[] = [];
        const network = vmRef ? loginVm(this.deps, flow.route) : this.deps;
        const save = (permit?: CommitPermit) => withNetworkBindingRollback(
          {
            readNetworkBinding: network.readNetworkBinding,
            setNetworkBinding: network.setNetworkBinding,
            clearNetworkBinding: network.clearNetworkBinding,
            log: this.deps.log,
          },
          vmRef,
          flow.route,
          assertCommitAllowed,
          async () => {
            // 绑定写入可能跨过关闭超时，先回滚，不能再等待一次目录 I/O。
            assertCommitAllowed();
            let directoryPlace: DirectoryPlace | undefined;
            if (flow.mode !== 'relogin') {
              const check = { cancelled: false };
              flow.directoryCheck = check;
              try { directoryPlace = await verifyDirectoryPlace(flow.kind, dir); }
              finally { flow.directoryCheck = undefined; }
              if (check.cancelled) throw fault('CONFLICT', '用户已取消登录');
            }
            const committed: { id: string | null } = { id: null };
            const commit = (): void => {
              if (committed.id !== null) throw fault('INTERNAL', '同一次登录不能重复写入账号库');
              // 核对与写库之间不得有 await
              assertCommitAllowed();
              const returnedId = this.deps.commitOutcome({
                kind: flow.kind,
                accountId: requestedId,
                dir, directoryPlace,
                place: flow.route.place,
                vmId: flow.route.place === 'vm' ? flow.route.vmId : undefined,
                label,
                outcome,
                replaces: targets.map(t => t.key),
                duplicateId: flow.duplicateMatch?.existingAccountId,
              });
              committed.id = typeof returnedId === 'string' && returnedId.trim() ? returnedId.trim() : requestedId;
            };
            if (outcome.swapCredentials) {
              try {
                await outcome.swapCredentials(commit);
              } catch (err) {
                // 已写库就以成功为准，换凭据的收尾失败只提示
                if (committed.id === null) throw err;
                warnings.push('账号已保存，但登录凭据的收尾清理失败');
              }
            } else {
              commit();
            }
            if (committed.id === null) throw fault('INTERNAL', '登录凭据已换入但没有写入账号库');
            return committed.id;
          },
          permit,
        );
        const finalAccountId = vmRef && flow.mode !== 'relogin'
          ? await network.loginTargets.committing(vmRef, save) : await save();

        // 写库成功后再清除暂存标记；若删标记失败绝不回退为 failed，仅记 warning 并进入 done
        try {
          if (flow.mode === 'relogin') this.deps.db.retryDirectory({ family: flow.adapter.family, id: finalAccountId });
          outcome.afterCommit?.();
        }
        catch { warnings.push('账号已保存，但刷新账号状态失败'); }
        if (flow.pendingWarning) {
          warnings.push(flow.pendingWarning);
          flow.pendingWarning = null;
        }
        if (flow.stagedDir && flow.mode === 'relogin') await this.discardStaged(flow);
        else if (flow.stagedDir) {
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
        const warning = warnings.length > 0 ? sanitizeLoginMessage(warnings.join('；'), '登录完成') : null;

        // 释放资源并进入唯一终态 done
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
        flow.committing = false;
        flow.commitPromise = null;
        throw err;
      } finally {
        this.deps.accountLocks.release(lockOwnerId);
      }
    })();

    // 同步就失败时 catch 已经复位，不要再把失败的提交挂回去
    if (flow.committing) flow.commitPromise = task;
    return task;
  }

  private failFlow(flow: InternalFlow, reason: string): Promise<void> {
    if (isTerminal(flow.status)) return Promise.resolve();
    if (flow.failPromise) return flow.failPromise;

    const safeReason = sanitizeLoginMessage(reason, '登录失败');
    // 撤提示事件可同步触发再次取消，先登记同一份收尾任务。
    let finish!: (task: Promise<void>) => void;
    flow.failPromise = new Promise<void>(resolve => { finish = resolve; });
    finish((async () => {
      if (flow.committing && flow.commitPromise) {
        await flow.commitPromise.catch(() => {});
        if (isTerminal(flow.status)) return;
      }

      flow.disposed = true;
      flow.stopping = true;
      flow.runToken += 1;
      this.clearTimeoutTimer(flow);
      // 立即撤掉交互提示，直到进程和凭据收尾完成才发布终态、释放账号。
      let handleToClean = flow.handle;
      flow.handle = null;
      this.transition(flow, flow.status, { waiting: undefined, duplicate: undefined });

      const abort = flow.attemptAbort;
      flow.attemptAbort = null;
      if (abort && !abort.signal.aborted) {
        abort.abort();
      }

      // 若 beginLogin 尚未返回，等待其有上限地落定再决定是否清理目录
      const pendingBegin = flow.beginPromise;
      if (pendingBegin) {
        const res = await waitWithTimeout(pendingBegin, this.cleanupTimeoutMs);
        if (res.settled && res.value && !handleToClean) {
          handleToClean = res.value;
        } else if (res.settled && !res.value && !flow.activeCleanupPromise) {
          flow.processConfirmedEnded = true;
        }
      }

      if (handleToClean) {
        await this.cleanupFlowHandle(flow, handleToClean, flow.activeCleanupAttemptToken, safeReason);
      } else if (!flow.processConfirmedEnded && flow.activeCleanupPromise) {
        // 登录结束后清理尚未完成：等待同一份进行中的清理（不重复调 cleanup）
        await waitWithTimeout(flow.activeCleanupPromise, this.cleanupTimeoutMs);
      }

      // 无论清理是否超时，始终释放虚拟机占用，避免泄漏
      this.releaseVmLease(flow);

      await this.discardStaged(flow);

      flow.pendingOutcome = undefined;
      flow.duplicateMatch = undefined;
      flow.pendingWarning = null;
      if (!isTerminal(flow.status)) {
        this.transition(flow, 'failed', {
          waiting: undefined,
          duplicate: undefined,
          error: safeReason,
        });
        this.recordFinished(flow);
      }
    })());
    return flow.failPromise;
  }

  /**
   * 统一清理登录协议句柄并维护唯一的 processConfirmedEnded 状态：
   * - 同一尝试若已有进行中的清理 Promise，直接复用不重复调用 cleanup
   * - cancel 与 cleanup 各自受 cleanupTimeoutMs 限制，cancel 抛错或超时后仍尝试调用 cleanup
   * - 只有全部步骤成功完成才把 processConfirmedEnded 置为 true（即使超时后迟到完成也可更新）
   */
  private async cleanupFlowHandle(
    flow: InternalFlow,
    handle: AdapterLoginHandle,
    attemptToken: number,
    cancelReason?: string,
  ): Promise<{ ok: boolean; timedOut: boolean }> {
    let cleanupTask = flow.activeCleanupAttemptToken === attemptToken ? flow.activeCleanupPromise : null;
    if (!cleanupTask) {
      cleanupTask = (async () => {
        let allOk = true;
        if (cancelReason !== undefined) {
          const cancelRes = await waitWithTimeout(
            Promise.resolve().then(() => handle.cancel(cancelReason)).then(() => true, () => false),
            this.cleanupTimeoutMs,
          );
          if (!cancelRes.settled || !cancelRes.value) {
            allOk = false;
          }
        }
        if (handle.cleanup) {
          try {
            await handle.cleanup();
          } catch {
            allOk = false;
          }
        }
        if (allOk && flow.activeCleanupAttemptToken === attemptToken) {
          flow.processConfirmedEnded = true;
        }
        return allOk;
      })();
      flow.activeCleanupPromise = cleanupTask;
      flow.activeCleanupAttemptToken = attemptToken;
    }

    const waitBudget = cancelReason !== undefined && handle.cleanup
      ? this.cleanupTimeoutMs * 2
      : this.cleanupTimeoutMs;
    const res = await waitWithTimeout(cleanupTask, waitBudget);
    if (!res.settled) {
      return { ok: false, timedOut: true };
    }
    return { ok: res.value, timedOut: false };
  }

  /** 唯一收口判断：当前是否允许删除本流程的暂存目录（所有丢弃入口只问这一处） */
  private canDiscardStagedDir(flow: InternalFlow): { ok: true } | { ok: false; reason: string } {
    if (!flow.stagedDir || !flow.stagedRoot) {
      return { ok: false, reason: 'no-staged-dir' };
    }
    if (flow.commitTimedOutOnDispose) {
      return { ok: false, reason: 'dispose-commit-timeout' };
    }
    if (!flow.processConfirmedEnded) {
      return { ok: false, reason: 'incomplete-cleanup' };
    }
    return { ok: true };
  }

  private detachStagedForStartupCleanup(flow: InternalFlow, reason: string): void {
    this.deps.log?.(`[login-flow] retain-staging-dir flow=${flow.flowId} reason=${reason}`);
    flow.stagedDir = null;
    flow.stagedRoot = null;
    flow.stagedAccountId = null;
  }

  private async discardStaged(flow: InternalFlow): Promise<void> {
    if (!flow.stagedDir || !flow.stagedRoot) return;
    const check = this.canDiscardStagedDir(flow);
    if (!check.ok) {
      this.detachStagedForStartupCleanup(flow, check.reason);
      return;
    }
    const dir = flow.stagedDir;
    const root = flow.stagedRoot;
    flow.stagedDir = null;
    flow.stagedRoot = null;
    flow.stagedAccountId = null;
    try {
      await discardStagingDir({
        dir,
        root,
        family: flow.adapter.family,
        db: this.deps.db,
        requireFlowId: flow.flowId,
        isProtected: id => flow.adapter.isDirProtected(id),
        onSkip: reason => {
          this.deps.log?.(`[login-flow] discard-staging-skipped flow=${flow.flowId} reason=${reason}`);
        },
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
      if (this.disposed || flow.disposed || flow.runToken !== token || isTerminal(flow.status) || flow.committing) return;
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
    if (isTerminal(status)) flow.stopping = false;
    if ('waiting' in patch) flow.waiting = patch.waiting;
    if ('duplicate' in patch) flow.duplicate = patch.duplicate;
    if ('error' in patch) flow.error = patch.error ? sanitizeLoginMessage(patch.error, '登录失败') : null;
    if ('warning' in patch) flow.warning = patch.warning ? sanitizeLoginMessage(patch.warning, '') : null;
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
      stopping: flow.stopping,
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

  private toSummary(flow: InternalFlow): Omit<LoginFlowSummary, 'mine'> {
    return {
      flowId: flow.flowId,
      kind: flow.kind,
      family: flow.adapter.family,
      route: { ...flow.route },
      mode: flow.mode,
      targetAccountId: flow.targetAccountId,
      accountId: flow.accountId,
      status: flow.status,
      stopping: flow.stopping,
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
      stopping: flow.stopping,
      ...(flow.status === 'installing' ? { install: { percent: null } } : {}),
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
