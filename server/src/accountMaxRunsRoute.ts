import { accountKey, writeMaxRuns } from './accounts/manageMutations.js';
import { accountLimiterKey, delegateLimiter } from './delegate/limiter.js';
import type { HttpDeps } from './http.js';

export function setAccountMaxRuns(deps: HttpDeps, body: Record<string, unknown>): void {
  writeMaxRuns(deps.store.accountDb, accountKey(body), body.maxRuns,
    (key, limit) => delegateLimiter.updateLimit(accountLimiterKey(key.family, key.id), limit),
    family => deps.onDelegateDefaultChanged ? deps.onDelegateDefaultChanged(family) : deps.manager.notifySubagents());
}
