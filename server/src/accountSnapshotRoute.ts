import { randomUUID } from 'node:crypto';
import {
  isAccountFamily, type AccountDisplayGroupRequest, type AccountKey, type AccountMutationResult, type AccountSnapshot, type AccountUsage,
} from '@cosyee/shared';
import { text } from './accounts/account-migration.js';
import { validatePurgeRequest } from './accounts/account-purge.js';
import type { AccountDatabase } from './accounts/database.js';
import type { HttpDeps } from './http.js';
import { ACCOUNT_ID_RE, HttpError } from './workspaces.js';

export interface AccountSnapshots {
  snapshot(): AccountSnapshot;
  accountUsage?(key: AccountKey): Omit<AccountUsage, 'boundSessions'> | undefined;
  refresh(key: AccountKey): Promise<boolean>;
  purge(raw: unknown): Promise<void>;
  result(since: number): AccountMutationResult;
  revision(): number;
}

type Body = Record<string, unknown>;

function fields(body: Body, ...allowed: string[]) {
  if (Object.keys(body).length !== allowed.length || !allowed.every(k => Object.hasOwn(body, k))) {
    throw new HttpError(400, '账号请求字段不合法');
  }
}

export function accountKey({ family, id }: Body): AccountKey {
  if (!isAccountFamily(family)) throw new HttpError(400, 'family 不合法');
  if (typeof id !== 'string' || !ACCOUNT_ID_RE.test(id)) throw new HttpError(400, 'id 不合法');
  return { family, id };
}

export function requireAccount(db: AccountDatabase, key: AccountKey) {
  const row = snapshotRead(() => db.get(key));
  if (!row || row.removedAt !== null || row.hiddenIdentity !== undefined) throw new HttpError(404, '账号不存在');
  return row;
}

function groupText(input: unknown): string {
  try {
    return text(input, 64);
  } catch {
    throw new HttpError(400, '展示组参数不合法');
  }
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

function parseGroup(body: Body): AccountDisplayGroupRequest {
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

// 不把数据库、目录或服务商错误原文交给客户端。
export function snapshotRead<T>(read: () => T): T {
  try {
    return read();
  } catch {
    throw new HttpError(503, '账号快照暂不可用');
  }
}

export async function mutateAccount(deps: HttpDeps, service: AccountSnapshots, path: string, raw: Buffer): Promise<boolean | void> {
  let body: Body;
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
    const request = parseGroup(body);
    try {
      updateGroup(db, request);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(409, '展示组更新失败，请刷新后重试');
    }
  } else {
    throw new HttpError(404, '未找到');
  }
}
