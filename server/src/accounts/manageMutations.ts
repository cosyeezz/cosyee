import {
  DEFAULT_DELEGATE_MAX_RUNS, DELEGATE_MAX_RUNS_LIMIT, isAccountFamily,
  type AccountFamily, type AccountKey,
} from '@cosyee/shared';
import { ACCOUNT_ID_RE, HttpError } from '../workspaces.js';
import type { AccountDatabase } from './database.js';

type Body = Record<string, unknown>;

export function fields(body: Body, ...allowed: string[]) {
  if (Object.keys(body).length !== allowed.length || !allowed.every(k => Object.hasOwn(body, k))) {
    throw new HttpError(400, '账号请求字段不合法');
  }
}

export function accountKey({ family, id }: Body): AccountKey {
  if (!isAccountFamily(family)) throw new HttpError(400, 'family 不合法');
  if (typeof id !== 'string' || !ACCOUNT_ID_RE.test(id)) throw new HttpError(400, 'id 不合法');
  return { family, id };
}

export function snapshotRead<T>(read: () => T): T {
  try { return read(); }
  catch { throw new HttpError(503, '账号快照暂不可用'); }
}

export function requireAccount(db: AccountDatabase, key: AccountKey) {
  const row = snapshotRead(() => db.get(key));
  if (!row || row.removedAt !== null || row.hiddenIdentity !== undefined) throw new HttpError(404, '账号不存在');
  return row;
}

type Notify = (family: AccountFamily) => void;
export type UpdateLimit = (key: AccountKey, limit: number) => void;

export function writeShown(db: AccountDatabase, key: AccountKey, shown: unknown, notify: Notify) {
  if (typeof shown !== 'boolean') throw new HttpError(400, 'shown 需为布尔值');
  requireAccount(db, key);
  db.write([{ op: 'shown', key, shown }]);
  try { notify(key.family); } catch { /* 显示偏好已提交 */ }
}

export function writeMaxRuns(db: AccountDatabase, key: AccountKey, maxRuns: unknown, update: UpdateLimit, notify: Notify) {
  if (maxRuns !== null && (typeof maxRuns !== 'number' || !Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > DELEGATE_MAX_RUNS_LIMIT)) {
    throw new HttpError(400, `maxRuns 需为 1..${DELEGATE_MAX_RUNS_LIMIT} 整数或 null`);
  }
  requireAccount(db, key);
  db.write([{ op: 'patch', key, patch: { maxRuns } }]);
  try { update(key, maxRuns ?? DEFAULT_DELEGATE_MAX_RUNS); } catch { /* 上限已提交，仍需通知订阅者 */ }
  try { notify(key.family); } catch { /* 上限已提交 */ }
}
