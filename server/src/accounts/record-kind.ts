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

export function kindOfRecord(record: { family: AccountFamily; api?: { kind: string } }): AccountKind {
  if (record.family !== ACCOUNT_KIND_FAMILY.api || !record.api) return record.family;
  // CodeBuddy 主账号使用 Claude 的 API 映射，来源账号仍由 CodeBuddy 管理。
  return record.api.kind === 'kiro' ? 'kiro' : 'api';
}
