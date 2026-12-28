// Antigravity（agy）连通性测试的模型选择与额度窗口重置探测调度器（基于通用 ResetProbeScheduler）。
// - 模型选择：从 availableModels 里筛出 Gemini 组非 orchestrator 模型，按价格表 input + output 最低选基础模型，
//   强度取最低档（如 low）；都查不到价格时退回 gemini-4-hydrogen-low，再不行用 currentModelId。
// - 重置探测：目标窗口 = Gemini 组有 5h 桶时用 5h，否则用 weekly；发送后的检测里只要 5h 桶出现就切回 5h。
import {
  BUILTIN_PRICES,
  DELEGATE_EFFORTS,
  findPrice,
  type AgyQuota,
  type AgyQuotaBucket,
  type AgyResetProbeStatus,
  type AgyResetProbeWindow,
  type AccountTestResult,
  type DelegateEffort,
  type PriceTable,
} from '@cosyee/shared';
export interface AgyTestResult extends AccountTestResult { quota?: AgyQuota | null }

import { splitModelId, type AvailableModel } from '../delegate/models.js';
import {
  AFTER_RESET_DELAY_MS,
  CHECK_INTERVAL_MS,
  FIVE_HOURS_MS,
  FIXED_DRIFT_MAX_MS,
  MAX_UNFIXED_CHECKS,
  SEVEN_DAYS_MS,
  SINGLE_READ_MARGIN_MS,
  TEST_PROMPT,
  TWO_READ_MIN_GAP_MS,
  UNFIXED_WARNING,
  ResetProbeScheduler,
  isWindowFixedPair,
  isWindowFixedSingle,
  unfixedWarning,
  windowLabel,
  type ProbeWindowSnapshot,
  type ResetReading,
} from './reset-probe.js';

export {
  AFTER_RESET_DELAY_MS,
  CHECK_INTERVAL_MS,
  FIVE_HOURS_MS,
  FIXED_DRIFT_MAX_MS,
  MAX_UNFIXED_CHECKS,
  SEVEN_DAYS_MS,
  SINGLE_READ_MARGIN_MS,
  TWO_READ_MIN_GAP_MS,
  UNFIXED_WARNING,
  isWindowFixedPair,
  isWindowFixedSingle,
  unfixedWarning,
  windowLabel,
  type ResetReading,
};

export const AGY_TEST_FALLBACK_MODEL = 'gemini-4-hydrogen-low';
export const AGY_TEST_PROMPT = TEST_PROMPT;

function effortRank(e: DelegateEffort | null): number {
  if (e === null) return -1;
  const idx = DELEGATE_EFFORTS.indexOf(e);
  return idx >= 0 ? idx : DELEGATE_EFFORTS.length;
}

/**
 * 从 availableModels 里为 agy 连通性测试挑最便宜的 Gemini 组模型（非 orchestrator），强度取最低档。
 * 都查不到价格时退回 gemini-4-hydrogen-low，再不行用 currentModelId。
 */
export function pickAgyTestModel(
  available: readonly AvailableModel[],
  currentModelId?: string | null,
  priceTable: PriceTable = BUILTIN_PRICES,
): string | null {
  const geminiCandidates = available.filter((m) => {
    const lower = m.id.toLowerCase();
    return lower.startsWith('gemini-') && !lower.includes('orchestrator');
  });

  // 按基础模型分组，保留首次出现顺序
  const groups = new Map<string, { id: string; effort: DelegateEffort | null }[]>();
  for (const m of geminiCandidates) {
    const { model, effort } = splitModelId(m.id);
    let arr = groups.get(model);
    if (!arr) {
      arr = [];
      groups.set(model, arr);
    }
    arr.push({ id: m.id, effort });
  }

  let bestModel: string | null = null;
  let bestCost = Infinity;
  for (const [base] of groups) {
    const price = findPrice(priceTable, base);
    if (!price) continue;
    const cost = price.input + price.output;
    if (cost < bestCost) {
      bestCost = cost;
      bestModel = base;
    }
  }

  const pickLowestEffort = (variants: { id: string; effort: DelegateEffort | null }[]): string => {
    let best = variants[0]!;
    let bestRank = effortRank(best.effort);
    for (let i = 1; i < variants.length; i++) {
      const r = effortRank(variants[i]!.effort);
      if (r < bestRank) {
        best = variants[i]!;
        bestRank = r;
      }
    }
    return best.id;
  };

  if (bestModel) {
    return pickLowestEffort(groups.get(bestModel)!);
  }

  // 都查不到价格：列表为空或列表里包含 fallback 时退回 gemini-4-hydrogen-low
  if (available.length === 0) return AGY_TEST_FALLBACK_MODEL;
  const fallbackHit = available.find((m) => m.id.toLowerCase() === AGY_TEST_FALLBACK_MODEL);
  if (fallbackHit) return fallbackHit.id;

  // 再不行用 currentModelId
  const cur = typeof currentModelId === 'string' && currentModelId.trim() ? currentModelId.trim() : null;
  if (cur) return cur;

  // 都没有时，退回第一个 Gemini 候选或列表首项
  if (geminiCandidates.length > 0) {
    const firstGroup = groups.values().next().value;
    if (firstGroup) return pickLowestEffort(firstGroup);
  }
  return available[0]?.id ?? AGY_TEST_FALLBACK_MODEL;
}

export interface GeminiBuckets {
  b5h: AgyQuotaBucket | null;
  bWeekly: AgyQuotaBucket | null;
}

/** 从 AgyQuota 里提取 Gemini 组的 5h 桶与 weekly 桶 */
export function findGeminiBuckets(quota: AgyQuota | null | undefined): GeminiBuckets {
  const group = quota?.groups.find((g) => /^gemini\b/i.test(g.name));
  if (!group) return { b5h: null, bWeekly: null };
  return {
    b5h: group.buckets.find((b) => b.window === '5h') ?? null,
    bWeekly: group.buckets.find((b) => b.window === 'weekly') ?? null,
  };
}

/** 选出目标窗口：Gemini 组有 5h 桶时用 5h，否则用 weekly */
export function resolveTargetBucket(quota: AgyQuota | null | undefined): {
  window: AgyResetProbeWindow;
  bucket: AgyQuotaBucket | null;
  bWeekly: AgyQuotaBucket | null;
} {
  const { b5h, bWeekly } = findGeminiBuckets(quota);
  if (b5h) return { window: '5h', bucket: b5h, bWeekly };
  if (bWeekly) return { window: 'weekly', bucket: bWeekly, bWeekly };
  return { window: '5h', bucket: null, bWeekly: null };
}

/** 把 AgyQuota 适配为通用探测窗口快照 */
export function agyQuotaToSnapshot(quota: AgyQuota | null | undefined, now: number = Date.now()): ProbeWindowSnapshot | null {
  if (!quota) return null;
  const { window, bucket, bWeekly } = resolveTargetBucket(quota);
  const blocked = bWeekly && bWeekly.percent >= 100 ? { resetsAt: bWeekly.resetsAt } : undefined;
  return {
    window,
    hasBucket: bucket !== null,
    resetsAt: bucket?.resetsAt ?? null,
    windowMs: window === 'weekly' ? SEVEN_DAYS_MS : FIVE_HOURS_MS,
    at: quota.at ?? now,
    ...(blocked ? { blocked } : {}),
  };
}

export interface ResetProbeSchedulerDeps {
  testAccount: (id: string) => Promise<AgyTestResult>;
  readQuota: (id: string) => Promise<AgyQuota | null>;
  getCachedQuota?: (id: string) => AgyQuota | null;
  onChanged?: (id: string, generation?: number) => void;
  generationOf?: (id: string) => number | undefined;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export class AgyResetProbeScheduler {
  private readonly inner: ResetProbeScheduler<AgyTestResult>;

  constructor(deps: ResetProbeSchedulerDeps) {
    const now = deps.now ?? Date.now;
    this.inner = new ResetProbeScheduler<AgyTestResult>({
      testAccount: deps.testAccount,
      readWindow: async (id) => agyQuotaToSnapshot(await deps.readQuota(id), now()),
      getCachedWindow: deps.getCachedQuota
        ? (id) => agyQuotaToSnapshot(deps.getCachedQuota!(id), now())
        : undefined,
      extractWindow: (res, at) => agyQuotaToSnapshot(res.quota, at),
      backend: 'agy',
      defaultWindow: '5h',
      generationOf: deps.generationOf,
      onChanged: deps.onChanged,
      now,
      setTimer: deps.setTimer,
      clearTimer: deps.clearTimer,
    });
  }

  statusOf(id: string, persistedEnabled = false): AgyResetProbeStatus {
    return this.inner.statusOf(id, persistedEnabled);
  }

  setEnabled(id: string, enabled: boolean): void {
    this.inner.setEnabled(id, enabled);
  }

  runNow(id: string): AgyResetProbeStatus {
    return this.inner.runNow(id);
  }

  noteManualTest(id: string, res: AgyTestResult): void {
    this.inner.noteManualTest(id, res);
  }

  remove(id: string): void {
    this.inner.remove(id);
  }

  dispose(): void {
    this.inner.dispose();
  }
}
