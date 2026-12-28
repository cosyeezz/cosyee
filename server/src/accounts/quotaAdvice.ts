import { MAIN_ENGINES, quotaDecision, type AccountKey, type MainEngineId, type UnifiedQuotaWindow } from '@cosyee/shared';

type Candidate = {
  id: string;
  canRun: boolean;
  querySucceeded: boolean;
  windows: readonly UnifiedQuotaWindow[];
};

export function suggestSessionAccount(
  exclude: string, engine: MainEngineId, model: string | undefined,
  accounts: readonly { backend: MainEngineId; id: string }[],
  available: (key: AccountKey) => { provider?: string } | undefined,
  peek: (key: AccountKey) => Pick<Candidate, 'windows' | 'querySucceeded'>,
) {
  const family = MAIN_ENGINES[engine].family;
  const candidates: Candidate[] = [];
  for (const { backend, id } of accounts) {
    if (backend !== engine || id === exclude) continue;
    const key = { family, id };
    const row = available(key);
    if (!row) continue;
    // Pi 模型用 provider/model 标识，缺少提供方时不能猜。
    if ('provider' in row && (!row.provider || !model?.startsWith(row.provider + '/'))) continue;
    const { windows, querySucceeded } = peek(key);
    candidates.push({ id, canRun: true, windows, querySucceeded });
  }
  return suggestAccountByQuota(exclude, candidates, Date.now());
}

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
