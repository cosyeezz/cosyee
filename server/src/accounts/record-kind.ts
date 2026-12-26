import { ACCOUNT_KIND_FAMILY, type AccountFamily, type AccountKind } from '@cosyee/shared';

export function kindOfRecord(record: { family: AccountFamily; api?: { kind: string } }): AccountKind {
  if (record.family !== ACCOUNT_KIND_FAMILY.api || !record.api) return record.family;
  // CodeBuddy 主账号使用 Claude 的 API 映射，来源账号仍由 CodeBuddy 管理。
  return record.api.kind === 'kiro' ? 'kiro' : 'api';
}
