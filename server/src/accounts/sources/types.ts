import type { AccountFamily, AccountQuota, AccountRow, AgyQuota, ApiModelMap, CodeBuddyCredits, CodeBuddyQuotaObserved, CodexQuota, DshQuota, KiroBalance, SubagentAccountOption, UsageInfo } from '@cosyee/shared';
import type { AccountObservation } from '../account-observation.js';
import type { AccountRecord } from '../database.js';
import type { KiroProjection } from '../subagent-accounts.js';

export type Row<F extends AccountFamily> = Extract<AccountRow, { family: F }>;
interface Values {
  claude: { kind: 'claude'; info: UsageInfo } | { kind: 'kiro'; info: KiroBalance };
  agy: AgyQuota;
  codex: CodexQuota;
  codebuddy: CodeBuddyQuotaObserved[];
  dsh: DshQuota;
  pi: never;
}
export type QuotaValue = Values[AccountFamily];
export type Sample<T = QuotaValue> =
  | (Extract<AccountQuota, { fetchedAt: number }> & { value: T })
  | (Extract<AccountQuota, { fetchedAt: null }> & { value: null });

/** 整帧与增量共用白名单，原始样本只留在观测中。 */
export function quotaStatus(q: AccountQuota): AccountQuota {
  const { status, checkedAt, fetchedAt, fullAt, fullFailureAt } = q;
  return { status, checkedAt, fetchedAt, ...(q.bindingLost && { bindingLost: true }), ...(fullAt !== undefined && { fullAt }),
    ...(fullFailureAt !== undefined && { fullFailureAt }) } as AccountQuota;
}
export const unavailableQuota = { status: 'unavailable', value: null, checkedAt: null, fetchedAt: null } as const;

type Common = Omit<Pick<AccountRow, keyof AccountRow>, 'family' | 'quota' | 'unifiedQuota'>;
interface Projection {
  common: Common;
  account: AccountRecord;
  observation: AccountObservation;
  now: number;
  models: ReadonlyMap<string, ApiModelMap>;
  linkedLogin(): AccountObservation | undefined;
  kiro(): KiroProjection;
  kiroDefault: boolean;
}

/** 账号库按族存储，不按管理动作的 kind 或运行引擎分表。来源只解释本族字段，不持有索引。 */
export interface AccountSource<F extends AccountFamily> {
  family: F;
  localDefault?: { hideable: boolean };
  perPlace?: boolean;
  unlogged?: 'exclude' | 'preferLogged';
  delegateRequiresLogin?: boolean;
  resetProbe?: boolean;
  parseQuota?(value: QuotaValue, old: QuotaValue | null): Values[F];
  parseCredits?(value: CodeBuddyCredits): CodeBuddyCredits;
  authModes?: readonly NonNullable<AccountObservation['authMode']>[];
  maskQuota?(o: AccountObservation): boolean;
  wallet?: { accepts(o: AccountObservation): boolean };
  project(input: Projection): Row<F>;
  delegate(row: Row<F>, fallback: string): SubagentAccountOption;
  ledgerName(row: Row<F>): string | null | undefined;
  patchSource?(value: unknown): string;
  patchAuthType?(value: unknown): string;
  patchOrigin?(value: unknown): string | null;
  checkReference?(record: AccountRecord, other: AccountRecord): void;
  localCopy?(record: AccountRecord): boolean;
  externalUnknown?(record: AccountRecord): boolean;
  linkedChanged?(old?: AccountRecord, next?: AccountRecord): boolean;
}
