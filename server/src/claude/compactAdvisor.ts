// 主会话动态压缩顾问（纯逻辑，不做 IO）：
// 跟踪上下文用量，按阶梯阈值生成提醒文案。

const FIRST_THRESHOLD_PCT = 65;
/** 首档上限：大窗口（如 1M）按比例算会到几十万才提醒，封顶到 15 万 */
const FIRST_THRESHOLD_MAX = 150_000;
const STEP_THRESHOLD_PCT = 13;

/** 首档阈值：min(基准的 65%, 15 万) */
function firstThreshold(base: number): number {
  return Math.min((FIRST_THRESHOLD_PCT / 100) * base, FIRST_THRESHOLD_MAX);
}

export interface CompactLimits {
  autoAt: number | null;
  window: number;
}

export class CompactAdvisor {
  private readonly limits: () => CompactLimits | null;

  private _used = 0;
  private observedWindow = 0;
  /** 已提醒过的最高档位（-1 表示自上次压缩以来尚未提醒） */
  private maxReminded = -1;

  constructor(o: { limits: () => CompactLimits | null }) {
    this.limits = o.limits;
  }

  /** 引擎报告的真实用量与窗口 */
  observeContext(used: number, window: number): void {
    if (!Number.isFinite(used) || used <= 0 || !Number.isFinite(window) || window <= 0) return;
    this.observedWindow = window;
    this._used = used;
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
  }

  /** 收到压缩边界后重置计数与已提醒档位 */
  observeCompact(): void {
    this._used = 0;
    this.maxReminded = -1;
  }

  /**
   * 检查是否跨过新的提醒档位（k=0,1,2... 对应 min(0.65 × base, 15 万) + 0.13k × base）。
   * 若无法取得窗口上限、或未跨过新档位，返回 null。
   */
  reminder(): string | null {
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

  /** 当前上下文窗口与自动压缩线（可能为 null） */
  currentLimits(): CompactLimits | null {
    const lim = this.limits();
    if (lim && lim.autoAt !== null) return lim;
    return this.observedWindow ? { window: this.observedWindow, autoAt: null } : lim;
  }

  get used(): number {
    return this._used;
  }

}

function toNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}
