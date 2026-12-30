// 主会话动态压缩顾问（纯逻辑，不做 IO）：
// 跟踪上下文用量，按阶梯阈值生成提醒文案。

import {
  advisorStepTokens,
  firstAdvisorThreshold,
  handoffThreshold,
  isPositiveTokenCount,
  type MainCompressionMode,
} from '../engine/shared/mainCompactPolicy.js';

export interface CompactLimits {
  autoAt: number | null;
  window: number;
}

export class CompactAdvisor {
  private readonly limits: () => CompactLimits | null;

  private readonly mode?: () => MainCompressionMode;
  private handoffDue = false;
  private _used = 0;
  private observedWindow = 0;
  /** 已提醒过的最高档位（-1 表示自上次压缩以来尚未提醒） */
  private maxReminded = -1;

  constructor(o: { limits: () => CompactLimits | null; mode?: () => MainCompressionMode }) {
    this.limits = o.limits;
    this.mode = o.mode;
  }

  /** 引擎报告的真实用量与窗口 */
  observeContext(used: number, window: number): void {
    if (!isPositiveTokenCount(used) || !isPositiveTokenCount(window)) return;
    this.observedWindow = window;
    this.recordUsed(used);
  }

  /** 记录主线程一条 assistant 消息的 usage */
  observeAssistant(usage: Record<string, any>, options?: { isReplay?: boolean }): void {
    if (!usage || typeof usage !== 'object' || options?.isReplay || usage.isReplay === true || usage.replay === true) return;
    const input = toNum(usage.input_tokens);
    const cacheRead = toNum(usage.cache_read_input_tokens);
    const cacheCreate = toNum(usage.cache_creation_input_tokens);
    const output = toNum(usage.output_tokens);
    const total = input + cacheRead + cacheCreate + output;
    if (!isPositiveTokenCount(total)) return;
    this.recordUsed(total);
  }

  private recordUsed(used: number): void {
    this._used = used;
    if (this.mode?.() !== 'handoff' || this.handoffDue) return;
    const lim = this.currentLimits();
    if (!lim) return;
    const threshold = handoffThreshold(lim.window, { hostManaged: true, compactAt: lim.autoAt });
    this.handoffDue = threshold > 0 && used >= threshold;
  }

  isHandoffDue(): boolean {
    return this.handoffDue && this.mode?.() === 'handoff';
  }

  resetHandoffDue(): void {
    this.handoffDue = false;
  }

  /** 新段尚未上报窗口时只采用配置，不沿用旧段的实测窗口。 */
  observeCompact(): void {
    this._used = 0;
    this.observedWindow = 0;
    this.maxReminded = -1;
    this.resetHandoffDue();
  }

  /**
   * 检查是否跨过新的提醒档位（首档封顶 15 万，后续步长封顶 2.5 万）。
   * 若无法取得窗口上限、或未跨过新档位，返回 null。
   */
  reminder(): string | null {
    if (this.mode?.() === 'handoff') return null;
    const lim = this.currentLimits();
    if (!lim) return null;
    const base = lim.autoAt ?? lim.window;
    const first = firstAdvisorThreshold(base);
    const step = advisorStepTokens(base);
    if (step <= 0 || this._used < first) return null;

    // 直接定位跨过的最高档，再按原乘加顺序校正浮点边界。
    let highest = Math.floor((this._used - first) / step);
    if (this._used < first + step * highest) highest--;
    else if (this._used >= first + step * (highest + 1)) highest++;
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
    if (lim && isPositiveTokenCount(lim.window) && isPositiveTokenCount(lim.autoAt)) return lim;
    if (this.observedWindow) return { window: this.observedWindow, autoAt: null };
    if (!lim || !isPositiveTokenCount(lim.window) || lim.autoAt !== null) return null;
    return lim;
  }

  get used(): number {
    return this._used;
  }

}

function toNum(v: unknown): number {
  // 缺项或零不计；有损数值使整帧失效，不能仅凭剩余分量锁存交接。
  if (v == null || v === 0) return 0;
  return isPositiveTokenCount(v) ? v : NaN;
}
