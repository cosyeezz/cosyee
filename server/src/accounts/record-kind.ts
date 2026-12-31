import { ACCOUNT_KIND_FAMILY, type AccountFamily, type AccountKind, type AuthClass } from '@cosyee/shared';
import type { AccountRecord } from './database.js';

export function loginAuthClass(kind: AccountKind, method?: string | null): AuthClass {
  if (kind === 'api') return 'api';
  if (kind === ACCOUNT_KIND_FAMILY.pi && method === 'custom') return 'api';
  if (method === 'apiKey' && (kind === 'kiro' || kind === ACCOUNT_KIND_FAMILY.codex ||
    kind === ACCOUNT_KIND_FAMILY.pi || kind === ACCOUNT_KIND_FAMILY.dsh)) return 'api';
  return 'oauth';
}

export function recordAuthClass(kind: AccountKind, row: AccountRecord): AuthClass {
  return loginAuthClass(kind, kind === ACCOUNT_KIND_FAMILY.pi ? row.authType : kind === 'kiro' ? row.api?.kiroMethod : row.observation?.authMode);
}

/** 目录与客体引用是两种互斥的执行来源；空目录本身不代表默认账号。 */
export function hasExecutionSource(row: Pick<AccountRecord, 'family' | 'api' | 'id' | 'dir' | 'place' | 'guest' | 'vmId'>) {
  const { guest } = row;
  if (!guest) {
    if (row.place === 'vm' && row.family !== 'codebuddy') return false;
    return row.id === 'default' || !!row.dir;
  }
  // 仓库按账号类型命名，API 与订阅共用 claude；Kiro 是 kiro，不是运行名 kirocli。
  const kind = kindOfRecord(row);
  return row.place === 'vm' && row.dir == null && !!row.vmId && guest.vmId === row.vmId
    && guest.accountId === row.id && guest.engine === (kind === 'api' ? 'claude' : kind)
    && Number.isSafeInteger(guest.generation) && guest.generation > 0;
}

export function kindOfRecord(record: { family: AccountFamily; api?: { kind: string } }): AccountKind {
  if (record.family !== ACCOUNT_KIND_FAMILY.api || !record.api) return record.family;
  // CodeBuddy 主账号使用 Claude 的 API 映射，来源账号仍由 CodeBuddy 管理。
  return record.api.kind === 'kiro' ? 'kiro' : 'api';
}
