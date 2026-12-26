import type { AccountKind } from '@cosyee/shared';
import { createManagerAdapterDeps } from './adapters/managers.js';
import type { AccountDatabase, AccountKey } from './database.js';

// 每个协议用真实管理器，其他类型不启动；任何误调都会因缺少依赖立即失败。
type Sources = Parameters<typeof createManagerAdapterDeps>[0];
export function loginDeps<K extends Exclude<AccountKind, 'api'>>(kind: K, manager: Sources[K extends 'claude' ? 'accounts' : K], accountDb: AccountDatabase) {
  return createManagerAdapterDeps({ [kind === 'claude' ? 'accounts' : kind]: manager, accountDb } as unknown as Sources)[kind];
}

/** 模拟迁移遗留的重复账号，使身份一致性检查无法替代查重。 */
export function occupyIdentity(db: AccountDatabase, key: AccountKey) {
  const row = db.get(key)!;
  const id = 'occupied1';
  db.write([{ op: 'add', family: key.family, place: 'vm', api: row.api, account: {
    id, dir: row.dir + '-occupied', label: 'other', createdAt: 1, identityHash: row.identityHash,
    ...(row.provider && { provider: row.provider, authType: row.authType }),
  } }]);
  return () => db.write([{ op: 'remove', at: 2, key: { family: key.family, id } }]);
}
