import type { AccountKey, AccountMutationResult, AccountSnapshot, AccountUsage } from '@cosyee/shared';
import { validatePurgeRequest } from './accounts/account-purge.js';
import { accountKey, fields, requireAccount, snapshotRead, writeGroup } from './accounts/manageMutations.js';
import type { HttpDeps } from './http.js';
import { HttpError } from './workspaces.js';

export { accountKey, requireAccount, snapshotRead };

export interface AccountSnapshots {
  snapshot(): AccountSnapshot;
  accountUsage?(key: AccountKey): Omit<AccountUsage, 'boundSessions'> | undefined;
  refresh(key: AccountKey): Promise<boolean>;
  purge(raw: unknown): Promise<void>;
  result(since: number): AccountMutationResult;
  revision(): number;
}

export async function mutateAccount(deps: HttpDeps, service: AccountSnapshots, path: string, raw: Buffer): Promise<boolean | void> {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, '请求体应为对象');
  const db = snapshotRead(() => deps.store.accountDb);
  if (path === '/api/accounts/refresh') {
    fields(body, 'family', 'id');
    const key = accountKey(body);
    requireAccount(db, key);
    try {
      return await service.refresh(key);
    } catch {
      throw new HttpError(503, '账号刷新失败');
    }
  } else if (path === '/api/accounts/purge') {
    let request;
    try {
      request = validatePurgeRequest(body);
    } catch {
      throw new HttpError(400, '清理账号需要明确确认');
    }
    const row = snapshotRead(() => db.get(request));
    if (!row || row.removedAt === null) throw new HttpError(409, '只能清理已移除的账号');
    try {
      // 清理服务持有占用后还须复核代次、运行状态和目录归属。
      await service.purge(request);
    } catch {
      throw new HttpError(409, '账号暂不可清理');
    }
  } else if (path === '/api/accounts/display-group') {
    writeGroup(db, body);
  } else {
    throw new HttpError(404, '未找到');
  }
}
