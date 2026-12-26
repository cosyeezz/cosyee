import { clampQuotaPercent, dropExpiredQuotaWindows, type UnifiedQuotaWindow } from '@cosyee/shared';

type Candidate = {
  id: string;
  canRun: boolean;
  querySucceeded: boolean;
  windows: readonly UnifiedQuotaWindow[];
};

export function suggestAccountByQuota(
  exclude: string,
  candidates: readonly Candidate[],
  now: number,
): { account: string; remainPct: number } | null {
  let best: { account: string; remainPct: number } | null = null;
  for (const candidate of candidates) {
    if (candidate.id === exclude || !candidate.canRun || !candidate.querySucceeded) continue;
    let maxUsed: number | null = null;
    for (const window of dropExpiredQuotaWindows(candidate.windows, now)) {
      if (window.unavailableReason) continue;
      const used = window.usedPercent;
      if (window.rejected || used === null || !Number.isFinite(used) || used < 0 || used > 100) {
        maxUsed = null;
        break;
      }
      maxUsed = Math.max(maxUsed ?? 0, used);
    }
    if (maxUsed === null) continue;
    const remainPct = clampQuotaPercent(100 - maxUsed);
    if (remainPct > 0 && (!best || remainPct > best.remainPct)) best = { account: candidate.id, remainPct };
  }
  return best;
}
