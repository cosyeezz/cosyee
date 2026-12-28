import { quotaDecision, type UnifiedQuotaWindow } from '@cosyee/shared';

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
    const { recommend: remainPct } = quotaDecision(candidate.windows, now);
    if (remainPct !== null && (!best || remainPct > best.remainPct)) best = { account: candidate.id, remainPct };
  }
  return best;
}
