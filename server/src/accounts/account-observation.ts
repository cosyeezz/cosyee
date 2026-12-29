import type { AccountLoginState, AccountQuota, AccountRow } from '../../../shared/src/accountSnapshot.js';
import { QUOTA_SAMPLE_TTL_MS, type CodeBuddyCredits } from '@cosyee/shared';
import { accountSource } from './sources/index.js';
import { bool, check, choice, nullable, origin, read, record, text, time } from './sources/validation.js';

type AccountFamily = AccountRow['family'];
import type { QuotaValue, Sample } from './sources/types.js';
type LastTest = NonNullable<AccountRow['lastTest']>;
type Probe = NonNullable<Extract<AccountRow, { family: 'claude' }>['resetProbe']>;
type AuthMode = NonNullable<Extract<AccountRow, { family: 'codex' | 'dsh' }>['authMode']>;

interface Profile {
  email?: string | null;
  name?: string | null;
  plan?: string | null;
  nickname?: string | null;
  authMode?: string;
  planType?: string | null;
  origin?: string | null;
}

export interface ObservationSample extends Profile {
  at: number;
  login?: Pick<AccountLoginState, 'status'> & Partial<Pick<AccountLoginState, 'lastLoginAt' | 'expiresAt'>>;
  quota?: QuotaValue | null;
  credits?: CodeBuddyCredits | null;
  quotaFailed?: boolean;
  /** 事件或推送只带部分窗口，不推进完整采集时间。 */
  partialQuota?: boolean;
  quotaBinding?: string | null;
  walletCredential?: string | null;
  creditsFailed?: boolean;
  lastTest?: LastTest;
  resetProbe?: Probe;
}

export interface AccountObservation extends Profile {
  login: AccountLoginState;
  quota: Sample;
  // 仅供管理器核验，不放入对外的 quota。
  quotaBinding?: string;
  walletCredential?: string;
  fullFailureAt?: number;
  credits?: Sample<CodeBuddyCredits>;
  authMode?: AuthMode;
  lastTest?: LastTest;
  resetProbe?: Probe;
  // 各来源只报自己知道的字段，不能用一次积分刷新挡住迟到的登录资料。
  profileAt?: Partial<Record<keyof Profile, number>>;
  resetProbeAt?: number;
}

export const OBSERVATION_TTL_MS = QUOTA_SAMPLE_TTL_MS;
export const QUOTA_RETRY_MS = 30_000;

export function freshFullQuota(at: number | null | undefined, now: number): boolean {
  return at != null && now >= at && now - at < 60_000;
}

function initial(family: AccountFamily): AccountObservation {
  const source = accountSource(family);
  const empty = { status: 'unknown', value: null, checkedAt: null, fetchedAt: null } as const;
  const state: AccountObservation = {
    login: { status: 'unknown', checkedAt: null, lastLoginAt: null, expiresAt: null },
    quota: source.parseQuota ? empty : { ...empty, status: 'unavailable' },
  };
  if (source.parseCredits) state.credits = { status: 'unknown', value: null, checkedAt: null, fetchedAt: null };
  return state;
}

function fetched(value: QuotaValue | CodeBuddyCredits, at: number): number {
  if (Array.isArray(value)) return Math.max(...value.map(v => v.at));
  if ('kind' in value) return value.kind === 'kiro' ? at : value.info.at;
  return 'at' in value ? value.at : value.fetchedAt;
}

// 同一通道同刻先到者保留。新检查带回的旧缓存也不能刷新观测时间或消除失败。
function update<T extends QuotaValue | CodeBuddyCredits>(
  old: Sample<T>, at: number, parse: () => T | undefined,
): Sample<T> {
  if (old.checkedAt !== null && at <= old.checkedAt) return old;
  const value = read(parse);
  const fetchedAt = value && fetched(value, at);
  if (!value || fetchedAt === undefined || fetchedAt > at) {
    return old.fetchedAt === null
      ? { status: 'failed', checkedAt: at, value: null, fetchedAt: null }
      : { status: 'failed', checkedAt: at, value: old.value, fetchedAt: old.fetchedAt };
  }
  if (Array.isArray(value) ? old.value === value : old.fetchedAt !== null && fetchedAt <= old.fetchedAt) return old;
  return { status: 'ok', checkedAt: at, fetchedAt, value };
}

function lastTest(value: LastTest): LastTest {
  record(value);
  return {
    at: time(value.at), ok: bool(value.ok), ms: time(value.ms),
    model: value.model === '' ? '' : text(value.model),
  };
}
function probe(value: Probe): Probe {
  record(value);
  const result: Probe = {
    enabled: bool(value.enabled), window: choice(value.window, ['5h', 'weekly']),
    state: choice(value.state, ['idle', 'waiting', 'sending', 'checking', 'warn']),
  };
  if (value.nextAt !== undefined) result.nextAt = time(value.nextAt);
  if (value.checks !== undefined) result.checks = time(value.checks);
  if (value.lastTest !== undefined) result.lastTest = lastTest(value.lastTest);
  if (value.lastRun !== undefined) {
    const run = value.lastRun;
    record(run);
    result.lastRun = { at: time(run.at), ok: bool(run.ok), window: choice(run.window, ['5h', 'weekly']) };
    if (run.resetsAt !== undefined) result.lastRun.resetsAt = time(run.resetsAt);
  }
  return result;
}

function login(old: AccountLoginState, value: NonNullable<ObservationSample['login']>, at: number): AccountLoginState {
  record(value);
  const status = choice(value.status, ['unknown', 'invalid', 'loggedIn', 'loggedOut'] as const);
  const last = value.lastLoginAt == null ? null : time(value.lastLoginAt);
  check(last === null || last <= at);
  return {
    status, checkedAt: at,
    lastLoginAt: last === null || (old.lastLoginAt !== null && old.lastLoginAt > last) ? old.lastLoginAt : last,
    expiresAt: value.expiresAt === undefined ? old.expiresAt : nullable(value.expiresAt, time),
  };
}

const profileKeys = ['email', 'name', 'nickname', 'plan', 'planType', 'origin', 'authMode'] as const;

// previous 是本模块已校验的观测。复用未变分支，只复制契约字段，不携带行上的其他数据。
function copy(old: AccountObservation): AccountObservation {
  const next: AccountObservation = { login: old.login, quota: old.quota };
  for (const key of profileKeys) {
    if (key === 'authMode') {
      if (old.authMode !== undefined) next.authMode = old.authMode;
    } else if (old[key] !== undefined) next[key] = old[key];
  }
  if (old.walletCredential) next.walletCredential = old.walletCredential;
  if (old.quotaBinding) next.quotaBinding = old.quotaBinding;
  if (old.fullFailureAt !== undefined) next.fullFailureAt = old.fullFailureAt;
  if (old.profileAt) next.profileAt = old.profileAt;
  if (old.credits) next.credits = old.credits;
  if (old.lastTest) next.lastTest = old.lastTest;
  if (old.resetProbe) next.resetProbe = old.resetProbe;
  if (old.resetProbeAt !== undefined) next.resetProbeAt = old.resetProbeAt;
  return next;
}

export function mergeObservation(
  family: AccountFamily, previous: AccountObservation | undefined, sample: ObservationSample,
): AccountObservation {
  const old = previous ?? initial(family);
  if (!sample || !Number.isSafeInteger(sample.at) || sample.at < 0) return old;
  const { at } = sample;
  const { parseQuota, parseCredits, authModes, resetProbe } = accountSource(family);
  const next = copy(old);
  if (sample.login !== undefined && at > (old.login.checkedAt ?? -1)) {
    next.login = read(() => login(old.login, sample.login!, at)) ?? old.login;
  }
  for (const key of profileKeys) {
    const value = sample[key];
    if (value === undefined || at <= (old.profileAt?.[key] ?? -1)) continue;
    if (key === 'authMode') {
      const mode = authModes && read(() => choice(value, authModes));
      if (mode === undefined || mode === old.authMode) continue;
      next.authMode = mode;
    } else {
      const clean = read(() => nullable(value, key === 'origin' ? origin : text));
      if (clean === undefined || clean === old[key]) continue;
      next[key] = clean;
    }
    if (!next.profileAt || next.profileAt === old.profileAt) {
      next.profileAt = {};
      for (const field of profileKeys) {
        const clock = old.profileAt?.[field];
        if (clock !== undefined) next.profileAt[field] = clock;
      }
    }
    next.profileAt[key] = at;
  }
  if (sample.lastTest !== undefined) {
    const test = read(() => lastTest(sample.lastTest!));
    if (test && test.at > (old.lastTest?.at ?? -1)) next.lastTest = test;
  }
  if (sample.resetProbe !== undefined && resetProbe && at > (old.resetProbeAt ?? -1)) {
    const status = read(() => probe(sample.resetProbe!));
    if (status) {
      next.resetProbe = status;
      next.resetProbeAt = at;
    }
  }
  if (parseQuota && (sample.quota !== undefined || sample.quotaFailed === true)) {
    next.quota = update<QuotaValue>(old.quota, at, () =>
      sample.quotaFailed || sample.quota == null ? undefined : parseQuota(sample.quota, old.quota.value),
    );
    if (next.quota !== old.quota) {
      if (!sample.partialQuota) {
        if (next.quota.status === 'failed') next.fullFailureAt = at;
        else delete next.fullFailureAt;
      }
      if (next.quota.status === 'ok' && 'wallets' in next.quota.value) {
        if (typeof sample.walletCredential === 'string' && /^[a-f0-9]{64}$/.test(sample.walletCredential))
          next.walletCredential = sample.walletCredential;
        else delete next.walletCredential;
      }
      if (sample.partialQuota || next.quota.status === 'failed') {
        if (old.quota.fullAt !== undefined) next.quota.fullAt = old.quota.fullAt;
      } else next.quota.fullAt = next.quota.fetchedAt;
    }
  }
  if (parseCredits && old.credits && (sample.credits !== undefined || sample.creditsFailed === true)) {
    next.credits = update(old.credits, at, () =>
      sample.creditsFailed || sample.credits == null ? undefined : parseCredits(sample.credits),
    );
  }
  const channel = next.credits ? 'credits' : 'quota';
  const latest = next[channel]!;
  if (latest !== old[channel] && latest.status === 'ok' && (next.credits || !sample.partialQuota)) {
    if (sample.quotaBinding) next.quotaBinding = sample.quotaBinding;
    else delete next.quotaBinding;
  } else if (sample.quotaBinding === null || old[channel]?.bindingLost) {
    if (next.credits) {
      if (!next.credits.bindingLost) next.credits = { ...next.credits, bindingLost: true };
    } else if (!next.quota.bindingLost) next.quota = { ...next.quota, bindingLost: true };
  }
  // 调用方已复核当前凭据及代次，明确异身份的撤销不能被回拨前的时间戳挡住。
  if (sample.walletCredential === null) delete next.walletCredential;
  return next.walletCredential === old.walletCredential && next.login === old.login && next.profileAt === old.profileAt && next.lastTest === old.lastTest
    && next.resetProbe === old.resetProbe && next.quota === old.quota && next.credits === old.credits ? old : next;
}

function resetDue(value: QuotaValue | CodeBuddyCredits, now: number): boolean {
  const due = (at: number | null | undefined) => at != null && at <= now;
  if (Array.isArray(value)) return value.some(item => due(item.resetAt));
  if ('kind' in value) return value.kind === 'kiro'
    ? due(value.info.resetsAt) : value.info.limits.some(item => due(item.resetsAt));
  if ('credits' in value) return value.groups.some(g => due(g.resetsAt));
  if ('wallets' in value) return false;
  if ('fetchedAt' in value) return value.groups.some(g => due(g.primary?.resetsAt) || due(g.secondary?.resetsAt));
  return value.groups.some(g => g.buckets.some(b => due(b.resetsAt)));
}

function view<T extends QuotaValue | CodeBuddyCredits>(q: Sample<T>, now: number): Sample<T> {
  if (q.fetchedAt === null || q.status === 'failed') return q;
  const expired = now - q.fetchedAt >= OBSERVATION_TTL_MS
    || ('credits' in q.value && q.value.groups.some(g => g.expiresAt !== undefined && g.expiresAt <= now));
  const status = expired ? 'expired' : resetDue(q.value, now) ? 'resetPending' : 'ok';
  return status === q.status ? q : { ...q, status };
}

/** 判断时效用的样本。CodeBuddy 的模型观测不能代替积分采集，事件和推送也不算完整采集。 */
export function fullSample({ quota, credits }: { quota: AccountQuota; credits?: AccountQuota }) {
  return credits ? { sample: credits, at: credits.fetchedAt } : { sample: quota, at: quota.fullAt ?? null };
}

/** 时效只影响额度展示，短期令牌过期不能替代登录检查。 */
export function observationView(
  family: AccountFamily, previous: AccountObservation | undefined, now: number,
): AccountObservation {
  const old = previous ?? initial(family);
  const quota = view<QuotaValue>(old.quota, now);
  const credits = old.credits && view(old.credits, now);
  if (quota === old.quota && credits === old.credits) return old;
  const next = copy(old);
  next.quota = quota;
  if (credits) next.credits = credits;
  return next;
}
