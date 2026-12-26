import { randomUUID } from 'node:crypto';
import {
  DEFAULT_DELEGATE_MAX_RUNS, DELEGATE_MAX_RUNS_LIMIT, isAccountFamily,
  type AccountDisplayGroupRequest, type AccountFamily, type AccountKey,
} from '@cosyee/shared';
import { ACCOUNT_ID_RE, HttpError } from '../workspaces.js';
import { text } from './account-migration.js';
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

function groupText(input: unknown): string {
  try { return text(input, 64); }
  catch { throw new HttpError(400, '展示组参数不合法'); }
}

function groupName(input: unknown): string {
  const name = groupText(input).trim();
  if (!name) throw new HttpError(400, '展示组名不能为空');
  return name;
}

function groupId(input: unknown): string {
  const id = groupText(input);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new HttpError(400, '展示组 id 不合法');
  return id;
}

export function parseGroup(body: Body): AccountDisplayGroupRequest {
  const { op, family } = body;
  if (!isAccountFamily(family)) throw new HttpError(400, 'family 不合法');
  switch (op) {
    case 'create':
      fields(body, 'op', 'family', 'name');
      return { op, family, name: groupName(body.name) };
    case 'rename':
      fields(body, 'op', 'family', 'groupId', 'name');
      return { op, family, groupId: groupId(body.groupId), name: groupName(body.name) };
    case 'delete':
      fields(body, 'op', 'family', 'groupId');
      return { op, family, groupId: groupId(body.groupId) };
    case 'set':
      fields(body, 'op', 'family', 'id', 'groupId');
      return { op, ...accountKey(body), groupId: body.groupId === null ? null : groupId(body.groupId) };
    default:
      throw new HttpError(400, '展示组操作不合法');
  }
}

export function writeGroup(db: AccountDatabase, body: Body) {
  const request = parseGroup(body);
  try { updateGroup(db, request); }
  catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(409, '展示组更新失败，请刷新后重试');
  }
}

function updateGroup(db: AccountDatabase, request: AccountDisplayGroupRequest) {
  // 按族、按键预检，提交时复核版本，防止 rename 的 upsert 重建已删除的组。
  const revision = db.revision;
  const { family } = request;
  if (request.op === 'create') {
    const id = randomUUID();
    if (db.displayGroup(family, id)) throw new HttpError(409, '展示组已存在');
    db.write([{ op: 'displayGroup', value: { family, id, name: request.name, position: revision } }], revision);
    return;
  }
  const group = request.groupId === null ? undefined : db.displayGroup(family, request.groupId);
  if (request.op === 'set') {
    const key = { family, id: request.id };
    requireAccount(db, key);
    if (request.groupId !== null && !group) throw new HttpError(404, '展示组不存在');
    db.write([{ op: 'patch', key, patch: { displayGroup: request.groupId } }], revision);
    return;
  }
  if (!group) throw new HttpError(404, '展示组不存在');
  db.write([request.op === 'rename'
    ? { op: 'displayGroup', value: { ...group, name: request.name } }
    : { op: 'deleteGroup', family, id: group.id }], revision);
}
