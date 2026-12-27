import type { AccountLoginState, AccountQuota, AccountRow } from '../../../shared/src/accountSnapshot.js';
import type {
  AgyQuota, CodeBuddyCredits, CodeBuddyQuotaObserved, CodexQuota, CodexQuotaWindow,
  DshQuota, UsageLimit,
} from '../../../shared/src/protocol.js';

type AccountFamily = AccountRow['family'];
type QuotaValue = NonNullable<AccountRow['quota']['value']>;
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
  quota?: AccountRow['quota']['value'];
  credits?: CodeBuddyCredits | null;
  quotaFailed?: boolean;
  /** 事件或推送只带部分窗口，不推进完整采集时间。 */
  partialQuota?: boolean;
  walletCredential?: string | null;
  creditsFailed?: boolean;
  lastTest?: LastTest;
  resetProbe?: Probe;
}

export interface AccountObservation extends Profile {
  login: AccountLoginState;
  quota: AccountRow['quota'];
  // 仅供管理器核验，不放入对外的 quota。
  walletCredential?: string;
  fullFailureAt?: number;
  credits?: AccountQuota<CodeBuddyCredits>;
  authMode?: AuthMode;
  lastTest?: LastTest;
  resetProbe?: Probe;
  // 各来源只报自己知道的字段，不能用一次积分刷新挡住迟到的登录资料。
  profileAt?: Partial<Record<keyof Profile, number>>;
  resetProbeAt?: number;
}

export const OBSERVATION_TTL_MS = 15 * 60_000;
export const QUOTA_RETRY_MS = 30_000;

export function freshFullQuota(at: number | null | undefined, now: number): boolean {
  return at != null && now >= at && now - at < 60_000;
}

function initial(family: AccountFamily): AccountObservation {
  const empty = { status: 'unknown', value: null, checkedAt: null, fetchedAt: null } as const;
  const state: AccountObservation = {
    login: { status: 'unknown', checkedAt: null, lastLoginAt: null, expiresAt: null },
    quota: family === 'pi' ? { status: 'unavailable', value: null, checkedAt: null, fetchedAt: null } : empty,
  };
  if (family === 'codebuddy') state.credits = { status: 'unknown', value: null, checkedAt: null, fetchedAt: null };
  return state;
}

// 只拒绝当前分支。原始响应、异常和校验失败的内容都不进快照。
const invalid = Symbol('invalid');
function check(ok: unknown): asserts ok {
  if (!ok) throw invalid;
}
function read<T>(parse: () => T): T | undefined {
  try { return parse(); } catch (error) {
    if (error !== invalid) throw error;
    return undefined;
  }
}
function record(value: unknown) {
  check(value !== null && typeof value === 'object' && !Array.isArray(value));
}
function time(value: number): number {
  check(Number.isSafeInteger(value) && value >= 0);
  return value;
}
function amount(value: number): number {
  check(Number.isFinite(value));
  return value;
}
function percent(value: number): number {
  check(Number.isFinite(value) && value >= 0 && value <= 100);
  return value;
}
function bool(value: boolean): boolean {
  check(typeof value === 'boolean');
  return value;
}
function nullable<T>(value: T | null, parse: (v: T) => T): T | null {
  return value === null ? null : parse(value);
}
function choice<T extends string>(value: unknown, options: readonly T[]): T {
  check(typeof value === 'string' && options.includes(value as T));
  return value as T;
}
function list<T, R>(values: T[], parse: (item: T) => R, min = 1, max = 128): R[] {
  check(Array.isArray(values) && values.length >= min && values.length <= max);
  const result: R[] = [];
  for (const value of values) {
    record(value);
    result.push(parse(value));
  }
  return result;
}

function text(value: string): string {
  check(typeof value === 'string' && value.length <= 256 && value.trim().length);
  check(/^[\p{L}\p{M}\p{N} ._@+*()（）·#%&,-]+$/u.test(value) && !value.includes('..'));
  check(!/(?:bearer|token|password|secret|credential|authorization|api[_ -]?key|sk-|gh[pousr]_|github_pat_|eyJ[\w-]+\.|[a-z0-9_-]{40}|\b(?:error|exception|failed)\b)/i.test(value));
  return value;
}
function origin(value: string): string {
  check(typeof value === 'string' && value.length <= 256 && /^https?:\/\/[a-z0-9.-]+(?::\d{1,5})?\/?$/i.test(value));
  let url: URL;
  try { url = new URL(value); } catch { throw invalid; }
  text(url.hostname);
  return url.origin;
}
function severity(value: UsageLimit['severity']) {
  return choice(value, ['normal', 'warning', 'critical'] as const);
}
function usage(item: UsageLimit): UsageLimit {
  const result: UsageLimit = {
    kind: choice(item.kind, ['session', 'weekly', 'scoped']),
    ...(item.rejected === true && { rejected: true }),
    severity: severity(item.severity), percent: percent(item.percent), resetsAt: nullable(item.resetsAt, time),
  };
  if (item.model !== undefined) result.model = text(item.model);
  if (item.allowance !== undefined) result.allowance = nullable(item.allowance, percent);
  if (item.shares !== undefined) {
    result.shares = list(item.shares, s => ({ model: text(s.model), percent: percent(s.percent) }), 0);
  }
  return result;
}
function codexWindow(value: CodexQuotaWindow): CodexQuotaWindow {
  record(value);
  return {
    usedPercent: percent(value.usedPercent), windowMins: nullable(value.windowMins, time),
    resetsAt: nullable(value.resetsAt, time),
  };
}
function codexQuota(value: CodexQuota): CodexQuota {
  const groups = list(value.groups, g => {
    const primary = nullable(g.primary, codexWindow);
    const secondary = nullable(g.secondary, codexWindow);
    check(primary || secondary);
    const group: CodexQuota['groups'][number] = { limitId: text(g.limitId), primary, secondary };
    if (g.limitName !== undefined) group.limitName = nullable(g.limitName, text);
    return group;
  });
  const result: CodexQuota = { groups, fetchedAt: time(value.fetchedAt) };
  if (value.planType !== undefined) result.planType = nullable(value.planType, text);
  return result;
}
function agyQuota(value: AgyQuota): AgyQuota {
  return {
    at: time(value.at),
    groups: list(value.groups, g => ({
      name: text(g.name),
      buckets: list(g.buckets, b => ({
        window: text(b.window), percent: percent(b.percent), severity: severity(b.severity),
        resetsAt: nullable(b.resetsAt, time),
      }), 1, 32),
    })),
  };
}
function dshQuota(value: DshQuota): DshQuota {
  return {
    fetchedAt: time(value.fetchedAt), available: nullable(value.available, bool),
    wallets: list(value.wallets, w => ({
      currency: text(w.currency), total: amount(w.total),
      granted: nullable(w.granted, amount), toppedUp: nullable(w.toppedUp, amount),
    })),
  };
}
function credits(value: CodeBuddyCredits): CodeBuddyCredits {
  record(value);
  const result: CodeBuddyCredits = {
    at: time(value.at), credits: amount(value.credits),
    groups: list(value.groups, g => {
      const group: CodeBuddyCredits['groups'][number] = {
        kind: text(g.kind), name: text(g.name), total: amount(g.total), used: amount(g.used), remain: amount(g.remain),
      };
      if (g.resetsAt !== undefined) group.resetsAt = time(g.resetsAt);
      if (g.expiresAt !== undefined) group.expiresAt = time(g.expiresAt);
      if (g.expiringCredits !== undefined) group.expiringCredits = amount(g.expiringCredits);
      return group;
    }, 0),
  };
  if (value.planName !== undefined) result.planName = text(value.planName);
  for (const key of ['total', 'used', 'today', 'yesterday'] as const) {
    if (value[key] !== undefined) result[key] = amount(value[key]);
  }
  return result;
}

// 被动上报可能只带一个计费模型。各模型按自己的 at 更新，不能借另一个模型的时间回滚。
function observedModels(old: CodeBuddyQuotaObserved[], items: CodeBuddyQuotaObserved[]): CodeBuddyQuotaObserved[] {
  const models = new Map(old.map(item => [item.model, item]));
  let changed = false;
  for (const item of items) {
    if (item.at <= (models.get(item.model)?.at ?? -1)) continue;
    models.set(item.model, item);
    changed = true;
  }
  check(models.size <= 128);
  return changed ? Array.from(models.values()) : old;
}

function quota(family: AccountFamily, value: QuotaValue, old: QuotaValue | null): QuotaValue {
  if (family === 'codebuddy') {
    check(Array.isArray(value));
    const items = list(value, item => ({
      model: text(item.model), percent: percent(item.percent), resetAt: nullable(item.resetAt, time), at: time(item.at),
    }));
    return observedModels(Array.isArray(old) ? old : [], items);
  }
  record(value);
  if (family === 'claude' && 'kind' in value) {
    record(value.info);
    if (value.kind === 'claude') {
      return { kind: 'claude', info: { at: time(value.info.at), limits: list(value.info.limits, usage) } };
    }
    if (value.kind === 'kiro') {
      const info = value.info;
      return { kind: 'kiro', info: {
        subscription: nullable(info.subscription, text), used: amount(info.used), limit: amount(info.limit),
        resetsAt: nullable(info.resetsAt, time),
      } };
    }
  }
  if (family === 'codex' && 'groups' in value && 'fetchedAt' in value) return codexQuota(value);
  if (family === 'agy' && 'groups' in value && 'at' in value) return agyQuota(value);
  if (family === 'dsh' && 'wallets' in value) return dshQuota(value);
  throw invalid;
}

function fetched(value: QuotaValue | CodeBuddyCredits, at: number): number {
  if (Array.isArray(value)) return Math.max(...value.map(v => v.at));
  if ('kind' in value) return value.kind === 'kiro' ? at : value.info.at;
  return 'at' in value ? value.at : value.fetchedAt;
}

// 同一通道同刻先到者保留。新检查带回的旧缓存也不能刷新观测时间或消除失败。
function update<T extends QuotaValue | CodeBuddyCredits>(
  old: AccountQuota<T>, at: number, parse: () => T | undefined,
): AccountQuota<T> {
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

function authMode(family: AccountFamily, value: string): AuthMode {
  if (family === 'codex') return choice(value, ['chatgpt', 'apiKey']);
  check(family === 'dsh');
  return choice(value, ['account', 'apiKey']);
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
  const next = copy(old);
  if (sample.login !== undefined && at > (old.login.checkedAt ?? -1)) {
    next.login = read(() => login(old.login, sample.login!, at)) ?? old.login;
  }
  for (const key of profileKeys) {
    const value = sample[key];
    if (value === undefined || at <= (old.profileAt?.[key] ?? -1)) continue;
    if (key === 'authMode') {
      const mode = read(() => authMode(family, value!));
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
  if (sample.resetProbe !== undefined && ['claude', 'codex', 'agy'].includes(family) && at > (old.resetProbeAt ?? -1)) {
    const status = read(() => probe(sample.resetProbe!));
    if (status) {
      next.resetProbe = status;
      next.resetProbeAt = at;
    }
  }
  if (family !== 'pi' && (sample.quota !== undefined || sample.quotaFailed === true)) {
    next.quota = update<QuotaValue>(old.quota, at, () =>
      sample.quotaFailed || sample.quota == null ? undefined : quota(family, sample.quota, old.quota.value),
    ) as AccountRow['quota'];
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
  if (family === 'codebuddy' && old.credits && (sample.credits !== undefined || sample.creditsFailed === true)) {
    next.credits = update(old.credits, at, () =>
      sample.creditsFailed || sample.credits == null ? undefined : credits(sample.credits),
    );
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

function view<T extends QuotaValue | CodeBuddyCredits>(q: AccountQuota<T>, now: number): AccountQuota<T> {
  if (q.fetchedAt === null || q.status === 'failed') return q;
  const expired = now - q.fetchedAt >= OBSERVATION_TTL_MS
    || ('credits' in q.value && q.value.groups.some(g => g.expiresAt !== undefined && g.expiresAt <= now));
  const status = expired ? 'expired' : resetDue(q.value, now) ? 'resetPending' : 'ok';
  return status === q.status ? q : { ...q, status };
}

/** 判断时效用的样本。CodeBuddy 的模型观测不能代替积分采集，事件和推送也不算完整采集。 */
export function fullSample({ quota, credits }: { quota: AccountRow['quota']; credits?: AccountQuota<CodeBuddyCredits> }) {
  return credits ? { sample: credits, at: credits.fetchedAt } : { sample: quota, at: quota.fullAt ?? null };
}

/** 时效只影响额度展示，短期令牌过期不能替代登录检查。 */
export function observationView(
  family: AccountFamily, previous: AccountObservation | undefined, now: number,
): AccountObservation {
  const old = previous ?? initial(family);
  const quota = view<QuotaValue>(old.quota, now) as AccountRow['quota'];
  const credits = old.credits && view(old.credits, now);
  if (quota === old.quota && credits === old.credits) return old;
  const next = copy(old);
  next.quota = quota;
  if (credits) next.credits = credits;
  return next;
}
