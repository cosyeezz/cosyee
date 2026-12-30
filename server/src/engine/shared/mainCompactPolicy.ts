export type MainCompressionMode = 'auto' | 'handoff' | 'legacy';

export const MAIN_HANDOFF_CAP_TOKENS = 150_000;
export const MAIN_WINDOW_RESERVE_TOKENS = 24_576;
export const MAIN_MIN_CAP_TOKENS = 8_192;
export const MAIN_POST_COMPACT_REARM_DELTA = 8_192;
export const ADVISOR_FIRST_PCT = 65;
export const ADVISOR_FIRST_MAX_TOKENS = 150_000;
export const ADVISOR_STEP_PCT = 13;
export const ADVISOR_STEP_MAX_TOKENS = 25_000;

export function isPositiveTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function firstAdvisorThreshold(base: number): number {
  if (!isPositiveTokenCount(base)) return 0;
  return Math.min((ADVISOR_FIRST_PCT / 100) * base, ADVISOR_FIRST_MAX_TOKENS);
}

export function advisorStepTokens(base: number): number {
  if (!isPositiveTokenCount(base)) return 0;
  return Math.min((ADVISOR_STEP_PCT / 100) * base, ADVISOR_STEP_MAX_TOKENS);
}

export function legacyAutoThreshold(windowTokens: number, compactAt?: number | null): number {
  if (!isPositiveTokenCount(windowTokens)) return 0;
  const limit = windowTokens * 0.9;
  return isPositiveTokenCount(compactAt) ? Math.min(limit, compactAt * 0.95) : limit;
}

export function handoffThreshold(
  windowTokens: number,
  options?: { hostManaged?: boolean; compactAt?: number | null },
): number {
  if (!isPositiveTokenCount(windowTokens)) return 0;
  if (options?.hostManaged === false) return legacyAutoThreshold(windowTokens, options.compactAt);
  const cap = Math.min(MAIN_HANDOFF_CAP_TOKENS, windowTokens - MAIN_WINDOW_RESERVE_TOKENS);
  return cap < MAIN_MIN_CAP_TOKENS ? firstAdvisorThreshold(windowTokens) : cap;
}

export function resolveHostCompactView(input: {
  windowTokens: number;
  autoAt?: number | null;
  compressionMode?: MainCompressionMode;
  hostManaged?: boolean;
}) {
  const compressionMode = input.compressionMode ?? (input.hostManaged === false ? 'legacy' : 'auto');
  const hostCompactThreshold = handoffThreshold(input.windowTokens, {
    hostManaged: compressionMode !== 'legacy' && input.hostManaged !== false,
    compactAt: input.autoAt,
  });
  return { compressionMode, hostCompactThreshold };
}

/** 每个主会话独立持有。仅真实上下文帧可消耗压缩后的首次观测。 */
export class PostCompactRearmTracker {
  private waiting = false;
  private rearmAt: number | null = null;

  markCompacted(): void {
    this.waiting = true;
    this.rearmAt = null;
  }

  observe(input: {
    usedTokens: number;
    windowTokens: number;
    threshold: number;
    isReplay?: boolean;
    isCumulative?: boolean;
  }): boolean {
    const { usedTokens, windowTokens, threshold } = input;
    if (input.isReplay || input.isCumulative) return false;
    if (!isPositiveTokenCount(usedTokens) || !isPositiveTokenCount(windowTokens)) return false;
    // 比例线允许小数，原始水位和窗口只接受安全整数。
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold > Number.MAX_SAFE_INTEGER) return false;

    if (usedTokens < threshold) {
      this.waiting = false;
      this.rearmAt = null;
      return false;
    }
    if (this.waiting) {
      // 无法安全计算下一条线时，不消耗压后的首次观测。
      if (usedTokens > Number.MAX_SAFE_INTEGER - MAIN_POST_COMPACT_REARM_DELTA) return false;
      this.waiting = false;
      // 即使接近窗口上限也不提前再压，避免常驻上下文导致连续重压。
      this.rearmAt = usedTokens + MAIN_POST_COMPACT_REARM_DELTA;
      return false;
    }
    return usedTokens >= (this.rearmAt ?? threshold);
  }
}
