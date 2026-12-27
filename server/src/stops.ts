// 会话因错误停止的记录与错误分类。
// 数据存在 state.json 的 stops 里，按 sessionId 索引；服务重启时把 retrying 状态的记录改回 waiting。
import { DEFAULT_MAIN_ENGINE, storedMainEffort, isMainEngineId, parseSetupIssue, type CompactTarget, type QuotaCompactSnapshot, type StopInfo, type StopKind, type StopState } from '@cosyee/shared';
import type { StateStore } from './workspaces.js';

/** 额度用尽时在 resetsAt 之后额外等待的缓冲时间（毫秒） */
export const RATE_LIMIT_BUFFER_MS = 60_000;
/** 额度用尽但没有 resetsAt 时的兜底等待时间（毫秒） */
export const RATE_LIMIT_FALLBACK_MS = 5 * 60_000;
/** 临时错误的退避序列：第 1 / 2 / 3 次自动重试前分别等待 1 / 5 / 15 分钟 */
export const TRANSIENT_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
/** 服务重启恢复 retrying 状态时的等待时间（毫秒） */
export const RECOVER_RETRY_DELAY_MS = 60_000;
/** 累计自动重试上限（达到后再次失败则转为 gave_up） */
export const MAX_AUTO_RETRIES = 3;

// 额度类：订阅用量上限、429 / 限流，以及 API 账号的额度 / 余额报错（credit balance、402、insufficient balance、exceeded quota）
const RATE_LIMIT_RE =
  /hit your .*limit|usage limit|rate[_ ]?limit|\b429\b|too many requests|quota (?:has been )?(?:exceeded|exhausted|reached)|exceeded your (?:current )?quota|insufficient[_ ]quota|credit balance is too low|insufficient (?:account )?(?:balance|credits?|funds)|\b402 payment required\b|^(?:http\s*|api error:?\s*)?402\b|额度.{0,8}已用(?:完|尽)|额度不足|余额不足/i;
const FATAL_RE = /safeguards|\baup\b|usage policy|not logged in|\b401\b|authentication|invalid api key|prompt is too long/i;
const TRANSIENT_RE =
  /overloaded|\b529\b|\b5\d\d\b|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|network|timed? ?out/i;

export interface RateLimitHint {
  status?: string;
  /** 额度重置时间（epoch 秒，来自 CLI rate_limit_event） */
  resetsAt?: number;
}

export interface ClassifyOptions {
  /** 是否来自进程异常退出（exited + error）：不命中 rate_limit / fatal 时按 transient 处理 */
  processExit?: boolean;
  /** 已自动重试次数（用于计算 transient 退避，默认 0） */
  attempts?: number;
}

export interface StopClassification {
  kind: StopKind;
  state: Extract<StopState, 'waiting' | 'stopped'>;
  retryAt?: number;
}

/** 计算 transient 错误第 attempts 次自动重试前的退避时长（毫秒） */
export function transientRetryDelay(attempts: number): number {
  const idx = Math.max(0, Math.min(Math.floor(attempts), TRANSIENT_BACKOFF_MS.length - 1));
  return TRANSIENT_BACKOFF_MS[idx]!;
}

/**
 * 将一次会话错误归类为 rate_limit / transient / fatal，并计算初始状态与 retryAt。
 * - rate_limit：本轮收到 rate_limit_event 且 status !== 'allowed'，或文本命中额度限制关键字；
 *   有 resetsAt 时 retryAt = resetsAt * 1000 + 60s，否则 now + 5min。
 * - transient：过载 / 5xx / 网络 / 超时 / 进程异常退出；按 1 / 5 / 15 分钟退避。
 * - fatal：安全拦截、未登录、认证失败、上下文过长以及其它无法自动恢复的错误；state = 'stopped'，无 retryAt。
 */
export function classifyStop(
  text: string,
  rateLimit?: RateLimitHint | null,
  now: number = Date.now(),
  opts: ClassifyOptions = {},
): StopClassification {
  const msg = typeof text === 'string' ? text : '';
  const hasRejectedEvent = !!rateLimit && typeof rateLimit.status === 'string' && rateLimit.status !== '' && rateLimit.status !== 'allowed';
  if (hasRejectedEvent || RATE_LIMIT_RE.test(msg)) {
    const resetsAt = rateLimit?.resetsAt;
    const hasReset = typeof resetsAt === 'number' && Number.isFinite(resetsAt) && resetsAt > 0;
    const retryAt = hasReset ? resetsAt * 1000 + RATE_LIMIT_BUFFER_MS : now + RATE_LIMIT_FALLBACK_MS;
    return { kind: 'rate_limit', state: 'waiting', retryAt };
  }
  if (FATAL_RE.test(msg)) {
    return { kind: 'fatal', state: 'stopped' };
  }
  if (TRANSIENT_RE.test(msg) || opts.processExit) {
    return { kind: 'transient', state: 'waiting', retryAt: now + transientRetryDelay(opts.attempts ?? 0) };
  }
  return { kind: 'fatal', state: 'stopped' };
}

export type StopChangeListener = (sessionId: string, info: StopInfo | null) => void;

export interface StopStoreOptions {
  now?: () => number;
  /** 记录变化时调用（新增、更新、清除） */
  onChange?: StopChangeListener;
}

export interface StopEntry {
  sessionId: string;
  info: StopInfo;
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

export function isCompactTarget(value: unknown): value is CompactTarget {
  const target = value as Partial<CompactTarget> | null;
  return nonempty(target?.account) && nonempty(target.model);
}

function cloneTarget({ account, model }: CompactTarget): CompactTarget {
  return { account, model };
}

// 读档和运行时复制使用同一白名单，避免快照携带额外字段或与正在变更的绑定共享引用。
function cloneQuotaCompact(value: QuotaCompactSnapshot): QuotaCompactSnapshot | undefined {
  const { phase, target, originalAccount, originalBinding: b, originalConfig: c } = value;
  if (phase !== 'switching-out' && phase !== 'compacting' && phase !== 'switching-back') return;
  if (!isCompactTarget(target) || !nonempty(originalAccount) || originalAccount === target.account) return;
  const effortEngine = c?.engine ?? (b?.kind === 'engine' && b.binding ? b.binding.engine : undefined);
  const effort = storedMainEffort(isMainEngineId(effortEngine) ? effortEngine : DEFAULT_MAIN_ENGINE, c?.effort);
  if (!nonempty(c?.model) || !effort) return;
  let originalBinding: QuotaCompactSnapshot['originalBinding'];
  if (b?.kind === 'claude' && (b.boundAccount === null || nonempty(b.boundAccount))) {
    if (c.engine !== undefined && c.engine !== 'claude') return;
    originalBinding = { kind: 'claude', boundAccount: b.boundAccount };
  } else if (b?.kind === 'engine' && b.binding) {
    const { engine, accountId, nativeId } = b.binding;
    if (!isMainEngineId(engine) || engine === 'claude' || (c.engine !== undefined && c.engine !== engine)) return;
    if (accountId !== undefined && accountId !== originalAccount) return;
    if (nativeId !== undefined && !nonempty(nativeId)) return;
    originalBinding = { kind: 'engine', binding: { engine, ...(accountId && { accountId }), ...(nativeId && { nativeId }) } };
  } else return;
  return {
    phase, target: cloneTarget(target), originalAccount, originalBinding,
    originalConfig: {
      model: c.model, effort,
      ...(c.engine && { engine: c.engine }),
      ...(typeof c.ultracode === 'boolean' && { ultracode: c.ultracode }),
      ...((c.permissionMode === 'auto' || c.permissionMode === 'plan') && { permissionMode: c.permissionMode }),
    },
  };
}

export function cloneStop(info: StopInfo): StopInfo {
  const out: StopInfo = {
    kind: info.kind,
    reason: info.reason,
    attempts: info.attempts,
    state: info.state,
    at: info.at,
  };
  if (typeof info.retryAt === 'number' && Number.isFinite(info.retryAt)) out.retryAt = info.retryAt;
  if (typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt) && info.resetsAt > 0) out.resetsAt = info.resetsAt;
  if (typeof info.cwd === 'string' && info.cwd.length > 0) out.cwd = info.cwd;
  if (typeof info.account === 'string' && info.account.length > 0) out.account = info.account;
  if (info.suggest && typeof info.suggest.account === 'string' && info.suggest.account.length > 0 && typeof info.suggest.remainPct === 'number' && Number.isFinite(info.suggest.remainPct)) {
    out.suggest = { account: info.suggest.account, remainPct: info.suggest.remainPct };
  }
  if (info.onReset === 'retry' || info.onReset === 'handoff' || info.onReset === 'switch') out.onReset = info.onReset;
  if (info.onReset === 'compact' && info.kind === 'rate_limit') {
    out.onReset = 'compact';
    if (isCompactTarget(info.onResetCompact)) out.onResetCompact = cloneTarget(info.onResetCompact);
  }
  if (nonempty(info.error)) out.error = info.error;
  if (nonempty(info.undelivered)) out.undelivered = info.undelivered;
  const setup = parseSetupIssue(info.setup);
  if (setup) out.setup = setup;
  if (info.quotaCompact && info.kind === 'rate_limit') {
    const snapshot = cloneQuotaCompact(info.quotaCompact);
    if (snapshot) out.quotaCompact = snapshot;
  }
  return out;
}

export class StopStore {
  private readonly now: () => number;
  private readonly listeners = new Set<StopChangeListener>();

  constructor(private readonly store: StateStore, opts: StopStoreOptions = {}) {
    this.now = opts.now ?? Date.now;
    if (opts.onChange) this.listeners.add(opts.onChange);
    this.recoverRetrying();
  }

  /**
   * 服务重启时，上一次进程已不在：把残留的 retrying 记录改回 waiting。
   * 优先沿用原 retryAt / resetsAt 排期（已过期则保持原值以便尽快重试），都没有原值时兜底 now + 60s。
   */
  private recoverRetrying(): void {
    const stops = this.store.state.stops;
    let changed = false;
    const fallbackRetryAt = this.now() + RECOVER_RETRY_DELAY_MS;
    for (const [id, info] of Object.entries(stops)) {
      if (info.state === 'retrying' && !info.quotaCompact) {
        const hasRetryAt = typeof info.retryAt === 'number' && Number.isFinite(info.retryAt);
        const hasReset = typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt) && info.resetsAt > 0;
        const resetRetryAt = hasReset ? info.resetsAt! * 1000 + RATE_LIMIT_BUFFER_MS : undefined;
        let retryAt: number;
        if (hasRetryAt && resetRetryAt !== undefined) {
          retryAt = Math.max(info.retryAt!, resetRetryAt);
        } else if (hasRetryAt) {
          retryAt = info.retryAt!;
        } else if (resetRetryAt !== undefined) {
          retryAt = resetRetryAt;
        } else {
          retryAt = fallbackRetryAt;
        }
        stops[id] = { ...cloneStop(info), state: 'waiting', retryAt };
        changed = true;
      }
    }
    if (changed) this.store.save();
  }

  /** 换号前先等恢复快照落盘，原生引擎绑定是独立文件。 */
  async idle(): Promise<void> {
    await this.store.idle();
  }

  /** 注册变化回调；返回取消订阅函数 */
  onChange(fn: StopChangeListener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private notify(sessionId: string, info: StopInfo | null): void {
    for (const fn of this.listeners) {
      try {
        fn(sessionId, info ? cloneStop(info) : null);
      } catch { /* 回调异常不影响存储 */ }
    }
  }

  // 对外仍只给副本。即使内容相同，清除再写也不是发起重试时的那条记录。
  private readonly originals = new WeakMap<StopInfo, StopInfo>();

  private snapshot(info: StopInfo): StopInfo {
    const copy = cloneStop(info);
    this.originals.set(copy, info);
    return copy;
  }

  isCurrent(sessionId: string, snapshot: StopInfo | null): boolean {
    const current = this.store.state.stops[sessionId];
    return snapshot === null ? !current : !!current && this.originals.get(snapshot) === current;
  }

  /** 快照本身作为不透明操作号，不暴露存储中的可变对象。 */
  operation(sessionId: string, held: StopInfo): StopInfo | null {
    return this.isCurrent(sessionId, held) ? held : null;
  }

  /** 监听器可能同步改期。只有写后仍属于调用方，才允许继续收尾或通知。 */
  replaceIfCurrent(sessionId: string, held: StopInfo | null, next: StopInfo): StopInfo | undefined;
  replaceIfCurrent(sessionId: string, held: StopInfo | null, next: null): boolean;
  replaceIfCurrent(sessionId: string, held: StopInfo | null, next: StopInfo | null) {
    if (!this.isCurrent(sessionId, held)) return next ? undefined : false;
    if (!next) {
      this.clear(sessionId);
      return this.isCurrent(sessionId, null);
    }
    const written = this.writeSnapshot(sessionId, next);
    return this.isCurrent(sessionId, written) ? written : undefined;
  }

  get(sessionId: string): StopInfo | null {
    const info = this.store.state.stops[sessionId];
    return info ? this.snapshot(info) : null;
  }

  set(sessionId: string, info: StopInfo): void {
    this.writeSnapshot(sessionId, info);
  }

  /** 先捕获写入对象，再通知；监听器同步重排时返回的副本会立即失效。 */
  writeSnapshot(sessionId: string, info: StopInfo): StopInfo {
    const next = cloneStop(info);
    this.store.state.stops[sessionId] = next;
    this.store.save();
    this.notify(sessionId, next);
    return this.snapshot(next);
  }

  clear(sessionId: string): boolean {
    if (!this.store.state.stops[sessionId]) return false;
    delete this.store.state.stops[sessionId];
    this.store.save();
    this.notify(sessionId, null);
    return true;
  }

  /** 轮询多数时候没有到期项，仅为候选记录制作带身份的副本。 */
  matching(matches: (info: Readonly<StopInfo>) => boolean): StopEntry[] {
    const entries: StopEntry[] = [];
    for (const [sessionId, info] of Object.entries(this.store.state.stops)) {
      if (matches(info)) entries.push({ sessionId, info: this.snapshot(info) });
    }
    return entries;
  }

  list(): StopEntry[] {
    return Object.entries(this.store.state.stops).map(([sessionId, info]) => ({
      sessionId,
      info: this.snapshot(info),
    }));
  }
}
