// 主会话动态压缩顾问（纯逻辑，不做 IO）：
// 跟踪上下文用量和窗口，判断是否达到自动交接阈值。

import {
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
    this.resetHandoffDue();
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
