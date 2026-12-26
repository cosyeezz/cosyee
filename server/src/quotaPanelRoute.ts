import { accountKey, writeShown } from './accounts/manageMutations.js';
import type { HttpDeps } from './http.js';

export function setQuotaPanelAccount(deps: HttpDeps, body: Record<string, unknown>): void {
  writeShown(deps.store.accountDb, accountKey(body), body.shown,
    family => deps.onDelegateDefaultChanged ? deps.onDelegateDefaultChanged(family) : deps.manager.notifySubagents());
}
