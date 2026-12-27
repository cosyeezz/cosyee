import type { AccountKey, AccountMutationResult, AccountSnapshot, AccountUsage } from '@cosyee/shared';
import { accountKey, fields, requireAccount, snapshotRead } from './accounts/manageMutations.js';
import type { HttpDeps } from './http.js';
import { HttpError } from './workspaces.js';

export { snapshotRead };

export interface AccountSnapshots {
  snapshot(): AccountSnapshot;
  accountUsage?(key: AccountKey): Omit<AccountUsage, 'boundSessions'> | undefined;
  refresh(key: AccountKey): Promise<boolean>;
  purge(raw: unknown): Promise<void>;
  result(since: number): AccountMutationResult;
  revision(): number;
}

export async function refreshAccount(deps: HttpDeps, service: AccountSnapshots, raw: Buffer): Promise<boolean> {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, '请求体应为对象');
  fields(body, 'family', 'id');
  const key = accountKey(body);
  requireAccount(snapshotRead(() => deps.store.accountDb), key);
  try {
    return await service.refresh(key);
  } catch {
    throw new HttpError(503, '账号刷新失败');
  }
}
