// 主会话动态压缩顾问（纯逻辑，不做 IO）：
// 跟踪上下文用量与缓存 TTL，按阶梯阈值生成提醒文案，管理模型的压缩请求标记，并判断发送前是否应先压缩。

const TTL_5M_MS = 5 * 60 * 1000;
const TTL_1H_MS = 60 * 60 * 1000;
const FIRST_THRESHOLD_PCT = 65;
/** 首档上限：大窗口（如 1M）按比例算会到几十万才提醒，封顶到 15 万 */
const FIRST_THRESHOLD_MAX = 150_000;
const STEP_THRESHOLD_PCT = 13;

/** 首档阈值：min(基准的 65%, 15 万) */
export function firstThreshold(base: number): number {
  return Math.min((FIRST_THRESHOLD_PCT / 100) * base, FIRST_THRESHOLD_MAX);
}

export interface CompactLimits {
  autoAt: number | null;
  window: number;
}

export class CompactAdvisor {
  private readonly limits: () => CompactLimits | null;
  private readonly now: () => number;

  private _used = 0;
  private observedWindow = 0;
  private lastAt = 0;
  private _ttlMs = TTL_5M_MS;
  /** 已提醒过的最高档位（-1 表示自上次压缩以来尚未提醒） */
  private maxReminded = -1;
  private pendingFocus: string | null = null;

  constructor(o: { limits: () => CompactLimits | null; now?: () => number }) {
    this.limits = o.limits;
    this.now = o.now ?? (() => Date.now());
  }

  /** 非 CC 引擎只报告真实用量。未知 TTL 不能推断缓存已过期。 */
  observeContext(used: number, window: number, ttlMs = 0): void {
    if (!Number.isFinite(used) || used <= 0 || !Number.isFinite(window) || window <= 0) return;
    this.observedWindow = window;
    this._used = used;
    this.lastAt = this.now();
    this._ttlMs = ttlMs;
  }

  /** 记录主线程一条 assistant 消息的 usage */
  observeAssistant(usage: Record<string, any>): void {
    if (!usage || typeof usage !== 'object') return;
    const input = toNum(usage.input_tokens);
    const cacheRead = toNum(usage.cache_read_input_tokens);
    const cacheCreate = toNum(usage.cache_creation_input_tokens);
    const output = toNum(usage.output_tokens);
    const total = input + cacheRead + cacheCreate + output;
    if (total <= 0) return;

    this._used = total;
    this.lastAt = this.now();
    this._ttlMs = this.resolveTtl(usage);
  }

  /** 收到压缩边界后重置计数、已提醒档位与待执行的压缩请求 */
  observeCompact(): void {
    this._used = 0;
    this.maxReminded = -1;
    this.pendingFocus = null;
  }

  /**
   * 检查是否跨过新的提醒档位（k=0,1,2... 对应 min(0.65 × base, 15 万) + 0.13k × base）。
   * 若已有待执行的压缩请求、或无法取得窗口上限、或未跨过新档位，返回 null。
   */
  reminder(): string | null {
    if (this.pendingFocus !== null) return null;
    const lim = this.currentLimits();
    if (!lim) return null;
    const base = lim.autoAt ?? lim.window;
    if (base <= 0) return null;

    let highest = -1;
    for (let k = 0; ; k++) {
      const threshold = firstThreshold(base) + (STEP_THRESHOLD_PCT / 100) * base * k;
      if (this._used >= threshold) highest = k;
      else break;
    }
    if (highest <= this.maxReminded) return null;

    const isFirst = this.maxReminded < 0;
    this.maxReminded = highest;

    const usedK = Math.round(this._used / 1000);
    const totalK = Math.round(lim.window / 1000);

    if (isFirst) {
      if (lim.autoAt !== null) {
        const autoAtK = Math.round(lim.autoAt / 1000);
        return (
          `Context: ${usedK}k of ${totalK}k tokens used. You can compact now with request_compaction. ` +
          `Good time: a phase of the work just finished and substantial work remains. ` +
          `Not a good time: mid-edit, mid-debugging, or the task is nearly done; then just keep working, ` +
          `since automatic compaction happens at ${autoAtK}k.`
        );
      }
      return (
        `Context: ${usedK}k of ${totalK}k tokens used. You can compact now with request_compaction. ` +
        `Good time: a phase of the work just finished and substantial work remains. ` +
        `Not a good time: mid-edit, mid-debugging, or the task is nearly done; then just keep working.`
      );
    }

    return `Context: ${usedK}k of ${totalK}k tokens used. request_compaction remains available.`;
  }

  /** 模型调用 request_compaction 时记下摘要焦点 */
  request(focus: string): void {
    this.pendingFocus = focus;
  }

  /** 取出并清空待执行的压缩请求 */
  takeRequest(): string | null {
    const focus = this.pendingFocus;
    this.pendingFocus = null;
    return focus;
  }

  /** 取消待执行的压缩请求（如中断 / 回退时） */
  cancelRequest(): void {
    this.pendingFocus = null;
  }

  get requested(): boolean {
    return this.pendingFocus !== null;
  }

  /** 用户发下一条消息前，判断是否应先压缩（已过首档且缓存已过期或存在待重建） */
  shouldPreCompact(resetPending: boolean): boolean {
    const lim = this.currentLimits();
    if (!lim) return false;
    const base = lim.autoAt ?? lim.window;
    if (base <= 0) return false;
    return this._used >= firstThreshold(base) && this.lastAt > 0 && (this.cacheExpired || resetPending);
  }

  /** 最近一次 assistant 响应距今是否已超过缓存 TTL */
  get cacheExpired(): boolean {
    return this._ttlMs > 0 && this.lastAt > 0 && this.now() - this.lastAt > this._ttlMs;
  }

  /** 当前上下文窗口与自动压缩线（可能为 null） */
  currentLimits(): CompactLimits | null {
    const lim = this.limits();
    if (lim && lim.autoAt !== null) return lim;
    return this.observedWindow ? { window: this.observedWindow, autoAt: null } : lim;
  }

  get used(): number {
    return this._used;
  }

  /** 最近一次 assistant 消息的时间（毫秒，0 = 尚无） */
  get lastAssistantAt(): number {
    return this.lastAt;
  }

  get ttlMs(): number {
    return this._ttlMs;
  }

  /** 根据 usage.cache_creation 推断缓存 TTL；未命中明确字段时沿用上一次值 */
  private resolveTtl(usage: Record<string, any>): number {
    const cc = usage.cache_creation;
    if (cc && typeof cc === 'object') {
      if (toNum(cc.ephemeral_1h_input_tokens) > 0) return TTL_1H_MS;
      if (toNum(cc.ephemeral_5m_input_tokens) > 0) return TTL_5M_MS;
    }
    return this._ttlMs;
  }
}

function toNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}
