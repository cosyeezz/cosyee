// WorkBuddy 每日签到服务：持久化状态 + 单账号锁 + 状态节流刷新 + 手动签到 + 自动调度。
import fs from 'node:fs';
import path from 'node:path';
import { cosyeeHome } from '../paths.js';
import { scheduler } from '../scheduler/index.js';
import { writeJsonAtomicSync } from '../state.js';
import { HttpError } from '../workspaces.js';
import {
  CheckinApiError,
  type WorkbuddyClaimResult,
  type WorkbuddyStatusData,
  fetchWorkbuddyBalance,
  fetchWorkbuddyClaim,
  fetchWorkbuddyPackages,
  type WorkbuddyPackage,
  fetchWorkbuddyStatus,
  normalizeWeekProgress,
  readCheckinCredential,
  type CheckinCredentialOk,
} from './client.js';
import { type EnrichedCreditGroup, enrichCreditGroups } from './credits.js';
import {
  ACCOUNT_INTERVAL_MIN_MS,
  DAY_MS,
  beijingDateKey,
  beijingDayStartMs,
  beijingWeekStartKey,
  beijingWeekStartKeyFromDate,
  beijingWeekdayIndex,
  computeAccountIntervalMs,
  mergeWeekWithStreak,
  computeDayStartMs,
  computeLateStartMs,
  computePreClaimDelayMs,
  computeRefreshGapMs,
  shuffle,
} from './time.js';
import type {
  CheckinAccountEntry,
  CheckinAccountSource,
  CheckinAccountState,
  CheckinActivity,
  CheckinNextRun,
  CheckinOverview,
  CheckinServiceDeps,
} from './types.js';

const DEFAULT_STATUS_THROTTLE_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const EMPTY_WEEK: readonly boolean[] = [false, false, false, false, false, false, false];

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const BALANCE_DAYS_KEEP = 8;

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

/** 日期 d 的积分变化：有前一天记录用 last(d)-last(d-1)，否则 last(d)-first(d) */
function balanceChange(days: PersistedAccount['balanceDays'], d: string, prev: string): number | undefined {
  const cur = days?.[d];
  if (!cur) return undefined;
  const p = days?.[prev];
  return round2(p ? cur.last - p.last : cur.last - cur.first);
}

type PersistedState = 'checked' | 'unchecked' | 'failed' | 'expired' | 'unavailable';

interface PersistedAccount {
  auto: boolean;
  date?: string;
  state?: PersistedState;
  streakDays?: number;
  todayCredit?: number;
  totalCredits?: number;
  weekProgress?: boolean[];
  error?: string;
  checkedAt?: number;
  /** 当天自动流程失败的日期（北京时间 YYYY-MM-DD）；当天自动流程绝不再碰该账号 */
  autoFailedDate?: string;
  balanceGeneration?: number;
  balance?: number;
  balanceAt?: number;
  planName?: string;
  /** 按北京时间日期记录的当天首次/最后一次余额快照，仅保留最近 8 天 */
  balanceDays?: Record<string, { first: number; last: number }>;
  /** 最近一次查到的按积分类别额度 */
  creditGroups?: CreditGroup[];
  /** 最近一次查到的有效积分包（精简字段）；用于推算重置 / 过期时间与当天切片额度 */
  packages?: WorkbuddyPackage[];
}

export interface CreditGroup {
  kind: string;
  name: string;
  total: number;
  used: number;
  remain: number;
}

/** 账号余额快照（给账号列表用） */
export interface BalanceSnapshot {
  credits: number;
  /** 各积分类别 total>0 之和；无分组数据时缺省 */
  total?: number;
  used?: number;
  at: number;
  planName?: string;
  today?: number;
  yesterday?: number;
  groups: EnrichedCreditGroup[];
}

const BALANCE_REFRESH_MIN_MS = 5 * 60_000;

interface CheckinStoreData {
  version: 1;
  lastAutoAt: number | null;
  dayKey: string | null;
  dayStartAt: number | null;
  activity: CheckinActivity | null;
  refreshedAt: number | null;
  accounts: Record<string, PersistedAccount>;
}

class SleepAbortedError extends Error {
  constructor() {
    super('aborted');
    this.name = 'SleepAbortedError';
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(new SleepAbortedError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(new SleepAbortedError());
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.min(ms, MAX_TIMEOUT_MS));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function emptyStore(): CheckinStoreData {
  return {
    version: 1,
    lastAutoAt: null,
    dayKey: null,
    dayStartAt: null,
    activity: null,
    refreshedAt: null,
    accounts: {},
  };
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function finiteNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function finiteNonNeg(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback;
}

const VALID_PERSISTED_STATES: ReadonlySet<string> = new Set([
  'checked',
  'unchecked',
  'failed',
  'expired',
  'unavailable',
]);

function sanitizeActivity(raw: unknown): CheckinActivity | null {
  if (!isPlainObj(raw)) return null;
  return {
    active: Boolean(raw.active),
    themeName: typeof raw.themeName === 'string' ? raw.themeName.slice(0, 100) : '',
    season: finiteNonNeg(raw.season, 0),
    endTime: typeof raw.endTime === 'string' ? raw.endTime.slice(0, 64) : '',
    dailyCredit: finiteNonNeg(raw.dailyCredit, 0),
  };
}

function isBalanceGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function sanitizePersistedAccount(raw: unknown): PersistedAccount | null {
  if (!isPlainObj(raw)) return null;
  const out: PersistedAccount = {
    auto: typeof raw.auto === 'boolean' ? raw.auto : true,
  };
  if (typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.date)) out.date = raw.date;
  if (typeof raw.state === 'string' && VALID_PERSISTED_STATES.has(raw.state)) {
    out.state = raw.state as PersistedState;
  }
  const streak = finiteNumber(raw.streakDays);
  if (streak !== null && streak >= 0) out.streakDays = streak;
  const todayCredit = finiteNumber(raw.todayCredit);
  if (todayCredit !== null && todayCredit >= 0) out.todayCredit = todayCredit;
  const totalCredits = finiteNumber(raw.totalCredits);
  if (totalCredits !== null && totalCredits >= 0) out.totalCredits = totalCredits;
  if (Array.isArray(raw.weekProgress)) out.weekProgress = normalizeWeekProgress(raw.weekProgress);
  if (typeof raw.error === 'string' && raw.error.trim()) out.error = raw.error.slice(0, 200);
  const checkedAt = finiteNumber(raw.checkedAt);
  if (checkedAt !== null && checkedAt > 0) out.checkedAt = checkedAt;
  if (typeof raw.autoFailedDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.autoFailedDate)) {
    out.autoFailedDate = raw.autoFailedDate;
  }
  if (isBalanceGeneration(raw.balanceGeneration)) out.balanceGeneration = raw.balanceGeneration;
  const balance = finiteNumber(raw.balance);
  if (balance !== null && balance >= 0) out.balance = balance;
  const balanceAt = finiteNumber(raw.balanceAt);
  if (balanceAt !== null && balanceAt > 0) out.balanceAt = balanceAt;
  if (typeof raw.planName === 'string' && raw.planName.trim()) out.planName = raw.planName.slice(0, 40);
  if (isPlainObj(raw.balanceDays)) {
    const keys = Object.keys(raw.balanceDays)
      .filter((k) => DATE_KEY_RE.test(k))
      .sort()
      .slice(-BALANCE_DAYS_KEEP);
    const days: Record<string, { first: number; last: number }> = {};
    for (const k of keys) {
      const v = raw.balanceDays[k];
      if (!isPlainObj(v)) continue;
      const first = finiteNumber(v.first);
      const last = finiteNumber(v.last);
      if (first === null || last === null || first < 0 || last < 0) continue;
      days[k] = { first, last };
    }
    if (Object.keys(days).length > 0) out.balanceDays = days;
  }
  if (Array.isArray(raw.creditGroups)) {
    const groups: CreditGroup[] = [];
    for (const g of raw.creditGroups.slice(0, 20)) {
      if (!isPlainObj(g)) continue;
      const total = finiteNumber(g.total);
      const used = finiteNumber(g.used);
      const remain = finiteNumber(g.remain);
      if (total === null || used === null || remain === null || total < 0 || used < 0 || remain < 0) continue;
      const kind = typeof g.kind === 'string' ? g.kind.slice(0, 40) : '';
      const name = typeof g.name === 'string' ? g.name.slice(0, 40) : '';
      if (!kind && !name) continue;
      groups.push({ kind, name: name || kind, total, used, remain });
    }
    if (groups.length > 0) out.creditGroups = groups;
  }
  if (Array.isArray(raw.packages)) {
    const pkgs = raw.packages.slice(0, 200).map(sanitizePackage).filter((p): p is WorkbuddyPackage => p !== null);
    if (pkgs.length > 0) out.packages = pkgs;
  }
  return out;
}

function sanitizePackage(raw: unknown): WorkbuddyPackage | null {
  if (!isPlainObj(raw)) return null;
  const code = typeof raw.code === 'string' ? raw.code.slice(0, 60) : '';
  const total = finiteNumber(raw.total);
  const remain = finiteNumber(raw.remain);
  const used = finiteNumber(raw.used);
  const capacityType = finiteNumber(raw.capacityType);
  const status = finiteNumber(raw.status);
  if (!code || total === null || remain === null || used === null || capacityType === null || status === null) return null;
  const time = (v: unknown) => {
    const n = finiteNumber(v);
    return n !== null && n > 0 ? n : null;
  };
  const pkg: WorkbuddyPackage = {
    src: raw.src === 'free' ? 'free' : 'paid',
    code,
    name: typeof raw.name === 'string' ? raw.name.slice(0, 40) : code,
    capacityType,
    status,
    cycleStart: time(raw.cycleStart),
    cycleEnd: time(raw.cycleEnd),
    deductionEnd: time(raw.deductionEnd),
    total,
    remain,
    used,
  };
  if (isPlainObj(raw.slice) && typeof raw.slice.day === 'string' && DATE_KEY_RE.test(raw.slice.day)) {
    const st = finiteNumber(raw.slice.total);
    const sr = finiteNumber(raw.slice.remain);
    if (st !== null && sr !== null && st > 0 && sr >= 0) pkg.slice = { day: raw.slice.day, total: st, remain: sr };
  }
  return pkg;
}

function loadStore(file: string): CheckinStoreData {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!isPlainObj(raw)) return emptyStore();
    const out = emptyStore();
    const lastAutoAt = finiteNumber(raw.lastAutoAt);
    if (lastAutoAt !== null && lastAutoAt > 0) out.lastAutoAt = lastAutoAt;
    if (typeof raw.dayKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.dayKey)) out.dayKey = raw.dayKey;
    const dayStartAt = finiteNumber(raw.dayStartAt);
    if (dayStartAt !== null && dayStartAt > 0) out.dayStartAt = dayStartAt;
    out.activity = sanitizeActivity(raw.activity);
    const refreshedAt = finiteNumber(raw.refreshedAt);
    if (refreshedAt !== null && refreshedAt > 0) out.refreshedAt = refreshedAt;
    if (isPlainObj(raw.accounts)) {
      for (const [id, v] of Object.entries(raw.accounts)) {
        if (!id || id.length > 80) continue;
        const clean = sanitizePersistedAccount(v);
        if (clean) out.accounts[id] = clean;
      }
    }
    return out;
  } catch {
    return emptyStore();
  }
}

let checkinScheduleSequence = 0;

export class CheckinService {
  private readonly file: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly requestTimeoutMs: number;
  private readonly statusThrottleMs: number;

  private readonly data: CheckinStoreData;
  private tmpSeq = 0;

  /** 同账号并发锁（串行化同一账号的状态查询、手动签到、自动签到） */
  private readonly locks = new Map<string, Promise<void>>();
  /** 正在执行签到的账号 id */
  private readonly signingIds = new Set<string>();
  /** 节流记录：每账号最近一次成功/发起状态查询的时刻与北京日期（仅放内存） */
  private readonly lastStatusAt = new Map<string, number>();
  private readonly lastStatusDate = new Map<string, string>();
  /** 只节流同一账号、同一代次最近一次发起的余额刷新 */
  private readonly lastBalanceTry = new Map<string, { at: number; generation: number | undefined }>();

  // ── 自动调度状态 ──
  private started = false;
  private disposed = false;
  private autoRunning = false;
  private readonly scheduleId = `account.checkin:${++checkinScheduleSequence}`;
  private nextAutoAt: number | null = null;
  private sleepAbort: AbortController | null = null;
  private queueDate: string | null = null;
  private queue: string[] = [];
  private scheduledRun: CheckinNextRun | null = null;

  constructor(private readonly deps: CheckinServiceDeps) {
    this.file = deps.file ?? path.join(cosyeeHome(), 'checkin.json');
    this.fetchFn = deps.fetch ?? globalThis.fetch;
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.sleep = deps.sleep ?? defaultSleep;
    this.requestTimeoutMs = deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.statusThrottleMs = deps.statusThrottleMs ?? DEFAULT_STATUS_THROTTLE_MS;
    this.data = loadStore(this.file);
  }

  private save(): void {
    try {
      writeJsonAtomicSync(this.file, this.data, String(++this.tmpSeq));
    } catch (e) {
      console.warn('[checkin] 写入 checkin.json 失败:', e instanceof Error ? e.message : e);
    }
  }

  private ensureRecord(id: string): PersistedAccount {
    let rec = this.data.accounts[id];
    if (!rec) {
      rec = { auto: true };
      this.data.accounts[id] = rec;
    }
    return rec;
  }

  private listSources(): CheckinAccountSource[] {
    try {
      return this.deps.listAccounts();
    } catch {
      return [];
    }
  }

  private offVm(acc: CheckinAccountSource): boolean {
    return acc.place === 'vm' && (!this.deps.vmRunning?.() || !this.deps.vmFetch);
  }

  // 单独换位置不一定换代。旧式来源未声明位置，保持原有本机行为。
  private moved(acc: CheckinAccountSource): boolean {
    if (!acc.place) return false;
    try {
      const place = this.deps.placeOf ? this.deps.placeOf(acc.id) : this.findSource(acc.id)?.place;
      return place !== acc.place;
    } catch { return true; }
  }

  private staleCheckin(acc: CheckinAccountSource, expected: number | undefined | null): boolean {
    return this.moved(acc) || (acc.place === 'vm' && this.generationChanged(acc.id, expected));
  }

  private generationChanged(id: string, expected: number | undefined | null): boolean {
    return expected === null || this.balanceGeneration(id) !== expected;
  }

  private blocked(acc: CheckinAccountSource) {
    if (acc.place !== 'vm') return this.deps.hostBlocked?.(acc.id);
    return this.offVm(acc) ? '虚拟机未运行或签到服务不可用' : undefined;
  }

  private fetchFor(acc: CheckinAccountSource): typeof fetch {
    if (acc.place !== 'vm') return this.fetchFn;
    return async (url, init) => {
      if (typeof url !== 'string' || this.offVm(acc)) throw new Error('虚拟机签到不可用');
      return this.deps.vmFetch!(acc.id, url, init);
    };
  }

  private findSource(id: string): CheckinAccountSource | undefined {
    return this.listSources().find((a) => a.id === id);
  }

  /** 单账号串行锁：防止同一账号发生并发网络请求 */
  private withAccountLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => {
        if (this.locks.get(id) === tail) this.locks.delete(id);
      },
      () => {
        if (this.locks.get(id) === tail) this.locks.delete(id);
      },
    );
    this.locks.set(id, tail);
    return run;
  }

  /** undefined 仅表示未注入的独立模式；已接入但无法确认代次时一律拒绝复用和写入。 */
  private balanceGeneration(id: string): number | undefined | null {
    if (!this.deps.balanceGeneration) return undefined;
    try {
      const generation = this.deps.balanceGeneration(id);
      return isBalanceGeneration(generation) ? generation : null;
    } catch {
      return null;
    }
  }

  private currentBalance(id: string, generation = this.balanceGeneration(id)): PersistedAccount | undefined {
    const rec = this.data.accounts[id];
    if (generation === undefined) return rec;
    if (generation === null || rec?.balanceGeneration !== generation) return undefined;
    return rec.balance !== undefined && rec.balanceAt !== undefined ? rec : undefined;
  }

  /** 当前账号在给定时刻的展示条目（自动处理北京时间跨日重置与实时凭据状态） */
  private buildEntry(acc: CheckinAccountSource, ts: number): CheckinAccountEntry {
    const today = beijingDateKey(ts);
    const rec = this.data.accounts[acc.id];
    const auto = rec?.auto ?? true;
    const isToday = rec?.date === today;

    // 只读检测凭据状态与昵称，token 随局部对象丢弃，绝不留存
    const cred = readCheckinCredential(acc.dir, ts);
    const nickname = acc.label || cred.nickname || acc.nickname || acc.id;

    let state: CheckinAccountState;
    let error: string | undefined;
    if (cred.kind === 'unavailable') {
      state = 'unavailable';
    } else if (cred.kind === 'expired') {
      state = 'expired';
      error = '登录已过期';
    } else if (this.signingIds.has(acc.id)) {
      state = 'signing';
    } else if (isToday && rec?.state) {
      state = rec.state;
      if (state === 'failed' || state === 'expired') {
        error = rec.error || (state === 'expired' ? '登录已过期' : undefined);
      }
    } else {
      state = 'unchecked';
    }

    // 本周进度：跨自然周时自动清零
    let weekProgress: boolean[] = [...EMPTY_WEEK];
    if (rec?.weekProgress) {
      const sameWeek =
        isToday ||
        (rec.date !== undefined && beijingWeekStartKeyFromDate(rec.date) === beijingWeekStartKey(ts));
      if (sameWeek) weekProgress = normalizeWeekProgress(rec.weekProgress);
    }

    const streakDays = rec?.streakDays ?? 0;
    const totalCredits = rec?.totalCredits ?? 0;
    const todayCredit = state === 'checked' && isToday ? (rec?.todayCredit ?? 0) : 0;
    const checkedAt = state === 'checked' && isToday ? rec?.checkedAt : undefined;

    const current = this.currentBalance(acc.id);
    const balanceToday = balanceChange(current?.balanceDays, today, beijingDateKey(ts - DAY_MS));
    const balanceYesterday = balanceChange(
      current?.balanceDays,
      beijingDateKey(ts - DAY_MS),
      beijingDateKey(ts - 2 * DAY_MS),
    );

    return {
      id: acc.id,
      nickname,
      auto,
      state,
      streakDays,
      todayCredit,
      totalCredits,
      weekProgress,
      ...(error ? { error } : {}),
      ...(checkedAt !== undefined ? { checkedAt } : {}),
      ...(current?.balance !== undefined ? { balance: round2(current.balance) } : {}),
      ...(current?.balance !== undefined && current.balanceAt !== undefined ? { balanceAt: current.balanceAt } : {}),
      ...(current?.planName ? { planName: current.planName } : {}),
      ...(balanceToday !== undefined ? { balanceToday } : {}),
      ...(balanceYesterday !== undefined ? { balanceYesterday } : {}),
    };
  }

  /** 在账号锁内查询剩余积分并写入缓存；任何失败都只吞掉，不影响账号状态 */
  private async refreshBalance(
    acc: CheckinAccountSource,
    cred: CheckinCredentialOk,
    expected: number | undefined | null,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const { id } = acc;
    if (this.disposed || this.offVm(acc) || expected === null || this.balanceGeneration(id) !== expected) return false;
    try {
      const reqOpts = { fetch: this.fetchFor(acc), timeoutMs: this.requestTimeoutMs, signal };
      const [r, pk] = await Promise.all([
        fetchWorkbuddyBalance(cred, reqOpts),
        // 包列表失败不影响余额：两个接口各自失败时保留对应旧数据
        fetchWorkbuddyPackages(cred, { ...reqOpts, now: this.now() }).catch(() => null),
      ]);
      const ts = this.now();
      if (this.disposed || this.moved(acc) || this.balanceGeneration(id) !== expected) return false;
      const rec = this.ensureRecord(id);
      // 仅在新余额成功时切换来源，不混入旧代的日期基线或失败一侧的积分包。
      if (!this.currentBalance(id, expected)) {
        delete rec.balanceDays;
        delete rec.packages;
      }
      rec.balanceGeneration = expected;
      if (pk && (pk.paid || pk.free)) {
        const old = rec.packages ?? [];
        const merged = [
          ...(pk.paid ?? old.filter((p) => p.src === 'paid')),
          ...(pk.free ?? old.filter((p) => p.src === 'free')),
        ];
        if (merged.length > 0) rec.packages = merged;
        else delete rec.packages;
      }
      rec.balance = r.balance;
      rec.balanceAt = ts;
      if (r.planName) rec.planName = r.planName;
      else delete rec.planName;
      if (r.groups.length > 0) rec.creditGroups = r.groups;
      else delete rec.creditGroups;
      const days = rec.balanceDays ?? {};
      const key = beijingDateKey(ts);
      const cur = days[key];
      days[key] = cur ? { first: cur.first, last: r.balance } : { first: r.balance, last: r.balance };
      const keep = Object.keys(days).sort().slice(-BALANCE_DAYS_KEEP);
      rec.balanceDays = Object.fromEntries(keep.map((k) => [k, days[k]]));
      return true;
    } catch (e) {
      if (this.offVm(acc)) return false;
      const why = e instanceof CheckinApiError ? e.message : '未知错误';
      console.warn(`[checkin] 查询额度失败（${id}）：${why}`);
      return false;
    }
  }

  /** 只读：账号余额快照；从未查到余额返回 null */
  getBalanceSnapshot(id: string): BalanceSnapshot | null {
    const rec = this.currentBalance(id);
    if (!rec || rec.balance === undefined || rec.balanceAt === undefined) return null;
    const ts = this.now();
    const today = balanceChange(rec.balanceDays, beijingDateKey(ts), beijingDateKey(ts - DAY_MS));
    const yesterday = balanceChange(
      rec.balanceDays,
      beijingDateKey(ts - DAY_MS),
      beijingDateKey(ts - 2 * DAY_MS),
    );
    const base = (rec.creditGroups ?? []).map((g) => ({ ...g }));
    const real = base.filter((g) => g.total > 0);
    const groups = enrichCreditGroups(base, rec.packages, ts);
    return {
      credits: round2(rec.balance),
      ...(real.length > 0
        ? {
            total: round2(real.reduce((s, g) => s + g.total, 0)),
            used: round2(real.reduce((s, g) => s + g.used, 0)),
          }
        : {}),
      at: rec.balanceAt,
      ...(rec.planName ? { planName: rec.planName } : {}),
      ...(today !== undefined ? { today } : {}),
      ...(yesterday !== undefined ? { yesterday } : {}),
      groups,
    };
  }

  /**
   * 节流刷新单账号余额（账号列表请求时调用）：同一账号 5 分钟内不重复查，走账号锁；
   * 失败只吞掉，不改签到状态、不触发签到。有更新时返回 true。
   */
  async refreshBalanceThrottled(id: string): Promise<boolean> {
    if (this.disposed) return false;
    const acc = this.findSource(id);
    if (!acc || this.blocked(acc)) return false;
    const expected = this.balanceGeneration(id);
    if (expected === null) return false;
    const ts = this.now();
    const last = this.lastBalanceTry.get(id);
    if (last && last.generation === expected && ts >= last.at && ts - last.at < BALANCE_REFRESH_MIN_MS) return false;
    const fresh = (now: number) => {
      const at = this.currentBalance(id, expected)?.balanceAt;
      return at !== undefined && now >= at && now - at < BALANCE_REFRESH_MIN_MS;
    };
    if (fresh(ts)) return false;
    this.lastBalanceTry.set(id, { at: ts, generation: expected });
    return this.withAccountLock(id, async () => {
      try {
        // 排队期间签到可能已刷新同代余额。
        if (this.disposed || fresh(this.now()) || this.offVm(acc) || this.moved(acc) || this.balanceGeneration(id) !== expected) return false;
        const cred = readCheckinCredential(acc.dir, this.now());
        if (cred.kind !== 'ok') return false;
        if (!(await this.refreshBalance(acc, cred, expected))) return false;
        if (this.disposed || this.balanceGeneration(id) !== expected) return false;
        this.save();
        return true;
      } catch {
        return false;
      }
    });
  }

  /** 把状态接口返回写入当天缓存 */
  private applyStatusToCache(
    id: string,
    status: WorkbuddyStatusData,
    ts: number,
    opts: { preserveTodayFailed?: boolean } = {},
  ): void {
    const today = beijingDateKey(ts);
    const rec = this.ensureRecord(id);
    const wasToday = rec.date === today;
    const keepFailed =
      opts.preserveTodayFailed && wasToday && rec.state === 'failed' && rec.autoFailedDate === today;

    rec.date = today;
    rec.streakDays = status.streak_days;
    rec.totalCredits = status.total_credits;
    rec.weekProgress = mergeWeekWithStreak(normalizeWeekProgress(status.week_progress), status.streak_days, status.today_checked_in, ts);

    if (status.today_checked_in) {
      rec.state = 'checked';
      rec.todayCredit = status.today_credit || status.daily_credit;
      rec.checkedAt = wasToday && rec.checkedAt ? rec.checkedAt : ts;
      delete rec.error;
      delete rec.autoFailedDate;
    } else if (keepFailed) {
      rec.todayCredit = 0;
      delete rec.checkedAt;
    } else {
      rec.state = 'unchecked';
      rec.todayCredit = 0;
      delete rec.checkedAt;
      delete rec.error;
    }

    this.data.activity = {
      active: status.active,
      themeName: status.theme_name,
      season: status.season,
      endTime: status.end_time,
      dailyCredit: status.daily_credit,
    };
    this.data.refreshedAt = ts;
    this.lastStatusAt.set(id, ts);
    this.lastStatusDate.set(id, today);
  }

  /** 把签到结果（含 1001 视为已签）结合前置状态写入当天缓存 */
  private applyClaimToCache(
    id: string,
    preStatus: WorkbuddyStatusData,
    claim: WorkbuddyClaimResult,
    ts: number,
  ): void {
    const today = beijingDateKey(ts);
    const rec = this.ensureRecord(id);
    const week = normalizeWeekProgress(preStatus.week_progress);
    week[beijingWeekdayIndex(ts)] = true;

    rec.date = today;
    rec.state = 'checked';
    rec.weekProgress = week;
    rec.checkedAt = ts;
    delete rec.error;
    delete rec.autoFailedDate;

    if (claim.alreadyChecked) {
      const earned = preStatus.today_credit || preStatus.daily_credit;
      rec.todayCredit = earned;
      rec.streakDays = Math.max(preStatus.streak_days, 1);
      rec.totalCredits = preStatus.total_credits;
    } else {
      const earned = claim.credit > 0 ? claim.credit : preStatus.today_credit || preStatus.daily_credit;
      rec.todayCredit = earned;
      rec.streakDays = claim.streak_days > 0 ? claim.streak_days : preStatus.streak_days + 1;
      rec.totalCredits = preStatus.total_credits + earned;
    }
    rec.weekProgress = mergeWeekWithStreak(week, rec.streakDays ?? 0, true, ts);

    this.data.refreshedAt = ts;
    this.lastStatusAt.set(id, ts);
    this.lastStatusDate.set(id, today);
  }

  private markFailed(id: string, message: string, ts: number, fromAuto: boolean): void {
    const today = beijingDateKey(ts);
    const rec = this.ensureRecord(id);
    rec.date = today;
    rec.state = 'failed';
    rec.error = message;
    if (fromAuto) rec.autoFailedDate = today;
  }

  private markExpired(id: string, ts: number): void {
    const today = beijingDateKey(ts);
    const rec = this.ensureRecord(id);
    rec.date = today;
    rec.state = 'expired';
    rec.error = '登录已过期';
  }

  private markUnavailable(id: string, ts: number): void {
    const today = beijingDateKey(ts);
    const rec = this.ensureRecord(id);
    rec.date = today;
    rec.state = 'unavailable';
    delete rec.error;
  }

  private isCheckedToday(id: string, ts: number): boolean {
    const rec = this.data.accounts[id];
    return !!rec && rec.date === beijingDateKey(ts) && rec.state === 'checked';
  }

  private isStatusThrottled(id: string, ts: number): boolean {
    const last = this.lastStatusAt.get(id);
    if (last === undefined) return false;
    if (this.lastStatusDate.get(id) !== beijingDateKey(ts)) return false;
    return ts - last < this.statusThrottleMs;
  }

  /** GET /api/checkin[?refresh=1] */
  async overview(opts: { refresh?: boolean } = {}): Promise<CheckinOverview> {
    if (opts.refresh) {
      const list = this.listSources();
      let didFetch = false;
      for (const acc of list) {
        if (this.disposed) break;
        const ts = this.now();
        if (this.offVm(acc)) continue;
        const preCred = readCheckinCredential(acc.dir, ts);
        if (preCred.kind === 'unavailable') {
          this.markUnavailable(acc.id, ts);
          continue;
        }
        if (preCred.kind === 'expired') {
          this.markExpired(acc.id, ts);
          continue;
        }
        if (this.isStatusThrottled(acc.id, ts)) continue;

        if (didFetch) {
          try {
            await this.sleep(computeRefreshGapMs(this.random), this.sleepAbort?.signal);
          } catch {
            break;
          }
        }
        const fetched = await this.refreshAccountLocked(acc.id);
        if (fetched) didFetch = true;
      }
      this.save();
      this.reconcileSchedule();
    } else if (this.started && !this.disposed) {
      // 跨日后即使定时器还没触发，也立即修正队列与 nextRun
      this.reconcileSchedule();
    }

    const nowTs = this.now();
    const sources = this.listSources();
    const accounts = sources.map((acc) => this.buildEntry(acc, nowTs));
    let todayCredit = 0;
    let totalCredits = 0;
    let balance: number | null = null;
    let balanceToday: number | null = null;
    let balanceYesterday: number | null = null;
    for (const a of accounts) {
      todayCredit += a.todayCredit;
      totalCredits += a.totalCredits;
      if (a.balance !== undefined) balance = (balance ?? 0) + a.balance;
      if (a.balanceToday !== undefined) balanceToday = (balanceToday ?? 0) + a.balanceToday;
      if (a.balanceYesterday !== undefined) balanceYesterday = (balanceYesterday ?? 0) + a.balanceYesterday;
    }

    return {
      activity: this.data.activity ? { ...this.data.activity } : null,
      accounts,
      nextRun: this.currentNextRun(nowTs, sources),
      todayCredit,
      totalCredits,
      refreshedAt: this.data.refreshedAt,
      balance: balance === null ? null : round2(balance),
      balanceToday: balanceToday === null ? null : round2(balanceToday),
      balanceYesterday: balanceYesterday === null ? null : round2(balanceYesterday),
    };
  }

  /** 在单账号锁内执行一次状态查询；返回是否真实发出了 HTTP 请求 */
  private refreshAccountLocked(id: string): Promise<boolean> {
    const expected = this.balanceGeneration(id);
    return this.withAccountLock(id, async () => {
      if (this.disposed) return false;
      const acc = this.findSource(id);
      if (!acc || this.blocked(acc)) return false;
      const ts = this.now();
      if (this.isStatusThrottled(id, ts)) return false;

      const cred = readCheckinCredential(acc.dir, ts);
      if (cred.kind === 'unavailable') {
        this.markUnavailable(id, ts);
        return false;
      }
      if (cred.kind === 'expired') {
        this.markExpired(id, ts);
        return false;
      }

      try {
        const status = await fetchWorkbuddyStatus(cred, {
          fetch: this.fetchFor(acc),
          timeoutMs: this.requestTimeoutMs,
          signal: this.sleepAbort?.signal,
        });
        if (this.staleCheckin(acc, expected)) return true;
        this.applyStatusToCache(id, status, this.now(), { preserveTodayFailed: true });
        await this.refreshBalance(acc, cred, expected, this.sleepAbort?.signal);
      } catch (e) {
        if (this.offVm(acc) || this.staleCheckin(acc, expected)) return false;
        const errTs = this.now();
        this.lastStatusAt.set(id, errTs);
        this.lastStatusDate.set(id, beijingDateKey(errTs));
        if (e instanceof CheckinApiError && e.kind === 'expired') {
          this.markExpired(id, errTs);
        } else {
          const msg = e instanceof CheckinApiError ? e.message : '查询签到状态失败';
          this.markFailed(id, msg, errTs, false);
        }
      }
      return true;
    });
  }

  /**
   * POST /api/checkin/claim：手动签到（不受 10–15 分钟间隔约束、不等待 2–5 秒）。
   * 已签返回 409「今日已签到」；失败返回 502 带中文原因。
   */
  async claim(id: string): Promise<CheckinAccountEntry> {
    const source = this.findSource(id);
    if (!source) throw new HttpError(404, '账号不存在');
    const blocked = this.blocked(source);
    if (blocked) throw new HttpError(409, blocked);
    const expected = this.balanceGeneration(id);

    return this.withAccountLock(id, async () => {
      const acc = this.findSource(id);
      if (!acc) throw new HttpError(404, '账号不存在');
      const ts = this.now();

      const checkSource = () => {
        if (this.offVm(acc)) throw new HttpError(409, '虚拟机签到不可用');
        if (this.staleCheckin(acc, expected)) throw new HttpError(409, '账号已变化，请重新查询签到状态');
      };
      if (source.place !== acc.place) throw new HttpError(409, '账号已变化，请重新查询签到状态');
      checkSource();
      // 当天已签直接返回 409，绝不再发请求
      if (this.isCheckedToday(id, ts)) {
        throw new HttpError(409, '今日已签到');
      }

      const cred = readCheckinCredential(acc.dir, ts);
      if (cred.kind === 'unavailable') {
        this.markUnavailable(id, ts);
        this.save();
        this.reconcileSchedule();
        throw new HttpError(502, '该账号未登录或凭据不可用');
      }
      if (cred.kind === 'expired') {
        this.markExpired(id, ts);
        this.save();
        this.reconcileSchedule();
        throw new HttpError(502, '登录已过期');
      }

      this.signingIds.add(id);
      try {
        // 每次签到前必须先查状态
        let status: WorkbuddyStatusData;
        try {
          status = await fetchWorkbuddyStatus(cred, {
            fetch: this.fetchFor(acc),
            timeoutMs: this.requestTimeoutMs,
          });
        } catch (e) {
          checkSource();
          const errTs = this.now();
          if (e instanceof CheckinApiError && e.kind === 'expired') {
            this.markExpired(id, errTs);
            this.save();
            this.reconcileSchedule();
            throw new HttpError(502, '登录已过期');
          }
          const msg = e instanceof CheckinApiError ? e.message : '查询签到状态失败';
          this.markFailed(id, msg, errTs, false);
          this.save();
          this.reconcileSchedule();
          throw new HttpError(502, msg);
        }

        checkSource();
        this.applyStatusToCache(id, status, this.now());

        if (status.today_checked_in) {
          this.save();
          this.reconcileSchedule();
          throw new HttpError(409, '今日已签到');
        }
        if (!status.active) {
          this.markFailed(id, '签到活动已结束', this.now(), false);
          this.save();
          this.reconcileSchedule();
          throw new HttpError(502, '签到活动已结束');
        }

        // 未签 → 立即签到（手动不等待）
        let result: WorkbuddyClaimResult;
        try {
          result = await fetchWorkbuddyClaim(cred, {
            fetch: this.fetchFor(acc),
            timeoutMs: this.requestTimeoutMs,
          });
        } catch (e) {
          checkSource();
          const errTs = this.now();
          if (e instanceof CheckinApiError && e.kind === 'expired') {
            this.markExpired(id, errTs);
            this.save();
            this.reconcileSchedule();
            throw new HttpError(502, '登录已过期');
          }
          if (e instanceof CheckinApiError && e.code === 1003 && this.data.activity) {
            this.data.activity = { ...this.data.activity, active: false };
          }
          const msg = e instanceof CheckinApiError ? e.message : '签到失败';
          this.markFailed(id, msg, errTs, false);
          this.save();
          this.reconcileSchedule();
          throw new HttpError(502, msg);
        }

        checkSource();
        const doneTs = this.now();
        this.applyClaimToCache(id, status, result, doneTs);
        await this.refreshBalance(acc, cred, expected);
        this.save();
        this.reconcileSchedule();
        this.signingIds.delete(id);
        return this.buildEntry(acc, doneTs);
      } finally {
        this.signingIds.delete(id);
      }
    });
  }

  /** POST /api/checkin/auto：切换单账号自动签到开关 */
  setAuto(id: string, auto: boolean): void {
    if (!this.findSource(id)) throw new HttpError(404, '账号不存在');
    const rec = this.ensureRecord(id);
    rec.auto = auto;
    this.save();
    this.reconcileSchedule();
  }

  /** 上游 CodeBuddy 账号增删 / 重登变化通知 */
  onAccountsChanged(): void {
    this.reconcileSchedule();
  }

  /** 对外暴露下一次自动签到的账号与时间 */
  nextRun(): CheckinNextRun | null {
    return this.currentNextRun(this.now(), this.listSources());
  }

  private currentNextRun(ts: number, sources: CheckinAccountSource[]): CheckinNextRun | null {
    if (!this.started || this.disposed || !this.scheduledRun) return null;
    if (beijingDateKey(ts) !== this.queueDate) return null;
    if (!sources.some((a) => a.id === this.scheduledRun!.accountId)) return null;
    return { ...this.scheduledRun };
  }

  // ───────────── 自动调度 ─────────────

  /** 启动每日自动签到调度器 */
  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    this.sleepAbort = new AbortController();
    scheduler.register({
      id: this.scheduleId,
      owner: 'account:checkin',
      title: '每日自动签到',
      group: 'account',
      lane: 'network',
      cost: 'low',
      schedule: { kind: 'nextAt', nextAt: () => this.nextAutoAt },
      run: () => this.onTimerFire(),
    });
    this.offVmChange = this.deps.onVmChange?.(() => this.reconcileSchedule());
    this.planSchedule('start');
  }

  private offVmChange?: () => void;

  /** 停止自动调度器（取消定时器与进行中的等待） */
  stop(): void {
    this.disposed = true;
    this.started = false;
    this.offVmChange?.();
    this.offVmChange = undefined;
    this.scheduledRun = null;
    this.queue = [];
    scheduler.unregister(this.scheduleId);
    this.nextAutoAt = null;
    this.sleepAbort?.abort();
    this.sleepAbort = null;
  }

  private armTimer(delayMs: number): void {
    const wait = Math.max(1, Math.min(Math.round(delayMs), MAX_TIMEOUT_MS));
    this.nextAutoAt = Date.now() + wait;
    scheduler.wake(this.scheduleId);
  }

  /** 账号是否满足今天自动签到的条件 */
  private isEligibleForAuto(acc: CheckinAccountSource, ts: number): boolean {
    if (this.blocked(acc)) return false;
    const today = beijingDateKey(ts);
    const rec = this.data.accounts[acc.id];
    const auto = rec?.auto ?? true;
    if (!auto) return false;
    if (rec?.autoFailedDate === today) return false;
    if (rec?.date === today && (rec.state === 'checked' || rec.state === 'failed' || rec.state === 'expired')) {
      return false;
    }
    const cred = readCheckinCredential(acc.dir, ts);
    return cred.kind === 'ok';
  }

  private reconcileSchedule(): void {
    if (!this.started || this.disposed || this.autoRunning) return;
    this.planSchedule('reconcile');
  }

  private planSchedule(reason: 'start' | 'after-run' | 'reconcile' | 'midnight'): void {
    if (!this.started || this.disposed || this.autoRunning) return;
    const ts = this.now();
    const today = beijingDateKey(ts);
    const dayStart = beijingDayStartMs(ts);
    const nextDayStart = dayStart + DAY_MS;

    // 新的一天：重置队列与当天的 08:00–10:00 随机开始时间
    if (this.queueDate !== today) {
      this.queueDate = today;
      this.queue = [];
      this.scheduledRun = null;
      if (this.data.dayKey !== today || this.data.dayStartAt === null || beijingDateKey(this.data.dayStartAt) !== today) {
        this.data.dayKey = today;
        this.data.dayStartAt = computeDayStartMs(dayStart, this.random);
        this.save();
      }
    } else if (this.data.dayKey !== today || this.data.dayStartAt === null) {
      this.data.dayKey = today;
      this.data.dayStartAt = computeDayStartMs(dayStart, this.random);
      this.save();
    }

    const sources = this.listSources();
    const eligibleIds = sources.filter((a) => this.isEligibleForAuto(a, ts)).map((a) => a.id);
    const eligibleSet = new Set(eligibleIds);

    // 保留已有随机顺序中仍满足条件的账号；新加入的账号随机顺序追加到队尾
    const kept = this.queue.filter((id) => eligibleSet.has(id));
    const keptSet = new Set(kept);
    const added = eligibleIds.filter((id) => !keptSet.has(id));
    this.queue = added.length > 0 ? [...kept, ...shuffle(added, this.random)] : kept;

    if (this.queue.length === 0) {
      this.scheduledRun = null;
      // 睡到北京时间次日 00:00:01 自动唤醒规划次日签到
      this.armTimer(nextDayStart + 1_000 - ts);
      return;
    }

    const nextAccountId = this.queue[0]!;
    const minByRestart =
      this.data.lastAutoAt !== null
        ? Math.min(this.data.lastAutoAt, ts) + ACCOUNT_INTERVAL_MIN_MS
        : null;

    let targetAt: number;
    if (
      reason === 'reconcile' &&
      this.scheduledRun !== null &&
      this.scheduledRun.at >= ts &&
      beijingDateKey(this.scheduledRun.at) === today
    ) {
      targetAt = this.scheduledRun.at;
      if (minByRestart !== null && targetAt < minByRestart) targetAt = minByRestart;
    } else if (reason === 'after-run') {
      targetAt = ts + computeAccountIntervalMs(this.random);
      if (minByRestart !== null && targetAt < minByRestart) targetAt = minByRestart;
    } else {
      const dayStartAt = this.data.dayStartAt!;
      const candidate = ts < dayStartAt ? dayStartAt : computeLateStartMs(ts, this.random);
      targetAt = minByRestart !== null ? Math.max(candidate, minByRestart) : candidate;
    }

    // 若因重启间隔被推过北京时间午夜，交由次日 00:00:01 重新规划
    if (targetAt >= nextDayStart) {
      this.scheduledRun = null;
      this.armTimer(nextDayStart + 1_000 - ts);
      return;
    }

    this.scheduledRun = { accountId: nextAccountId, at: targetAt };
    this.armTimer(targetAt - ts);
  }

  private async onTimerFire(): Promise<void> {
    if (!this.started || this.disposed || this.autoRunning) return;
    this.nextAutoAt = null;

    const ts = this.now();
    const today = beijingDateKey(ts);
    if (this.queueDate !== today) {
      this.planSchedule('midnight');
      return;
    }
    if (!this.scheduledRun) {
      this.planSchedule('reconcile');
      return;
    }
    // 定时器若因精度提前触发，继续等到目标时刻
    if (ts < this.scheduledRun.at) {
      this.armTimer(this.scheduledRun.at - ts);
      return;
    }

    const targetId = this.scheduledRun.accountId;
    this.scheduledRun = null;
    this.queue = this.queue.filter((id) => id !== targetId);

    const acc = this.findSource(targetId);
    if (!acc || !this.isEligibleForAuto(acc, ts)) {
      this.planSchedule('reconcile');
      return;
    }

    this.autoRunning = true;
    let madeHttpRequest = false;
    try {
      madeHttpRequest = await this.runAutoAccount(targetId);
    } catch {
      // 绝不让后台调度抛未捕获异常
    } finally {
      this.autoRunning = false;
      if (this.started && !this.disposed) {
        this.planSchedule(madeHttpRequest ? 'after-run' : 'reconcile');
      }
    }
  }

  /** 自动签到单个账号：查状态 → 未签则随机等 2–5 秒 → 签到；失败绝不重试 */
  private runAutoAccount(id: string): Promise<boolean> {
    const expected = this.balanceGeneration(id);
    return this.withAccountLock(id, async () => {
      if (!this.started || this.disposed) return false;
      const acc = this.findSource(id);
      const ts = this.now();
      if (!acc || !this.isEligibleForAuto(acc, ts)) return false;

      const cred = readCheckinCredential(acc.dir, ts);
      if (cred.kind === 'unavailable') {
        this.markUnavailable(id, ts);
        this.save();
        return false;
      }
      if (cred.kind === 'expired') {
        this.markExpired(id, ts);
        this.save();
        return false;
      }

      this.signingIds.add(id);
      try {
        // 发请求前先持久化全局 lastAutoAt，确保进程崩溃或重启也能守住 10 分钟间隔
        this.data.lastAutoAt = this.now();
        this.save();

        const stale = () => this.disposed || this.offVm(acc) || this.moved(acc) || this.generationChanged(id, expected);
        // 1) 每次签到前必须先查状态
        let status: WorkbuddyStatusData;
        try {
          status = await fetchWorkbuddyStatus(cred, {
            fetch: this.fetchFor(acc),
            timeoutMs: this.requestTimeoutMs,
            signal: this.sleepAbort?.signal,
          });
        } catch (e) {
          if (stale()) return true;
          const errTs = this.now();
          if (e instanceof CheckinApiError && e.kind === 'expired') {
            this.markExpired(id, errTs);
          } else {
            const msg = e instanceof CheckinApiError ? e.message : '查询签到状态失败';
            this.markFailed(id, msg, errTs, true);
          }
          this.save();
          return true;
        }

        if (stale()) return true;
        this.applyStatusToCache(id, status, this.now());

        if (status.today_checked_in) {
          await this.refreshBalance(acc, cred, expected, this.sleepAbort?.signal);
          this.save();
          return true;
        }
        if (!status.active) {
          this.markFailed(id, '签到活动已结束', this.now(), true);
          this.save();
          return true;
        }

        // 2) 未签 → 随机等 2–5 秒
        try {
          await this.sleep(computePreClaimDelayMs(this.random), this.sleepAbort?.signal);
        } catch {
          return true;
        }
        if (!this.started || stale()) return true;

        // 3) 执行签到（绝不自动重试）
        this.data.lastAutoAt = this.now();
        let result: WorkbuddyClaimResult;
        try {
          result = await fetchWorkbuddyClaim(cred, {
            fetch: this.fetchFor(acc),
            timeoutMs: this.requestTimeoutMs,
            signal: this.sleepAbort?.signal,
          });
        } catch (e) {
          if (stale()) return true;
          const errTs = this.now();
          if (e instanceof CheckinApiError && e.kind === 'expired') {
            this.markExpired(id, errTs);
          } else {
            if (e instanceof CheckinApiError && e.code === 1003 && this.data.activity) {
              this.data.activity = { ...this.data.activity, active: false };
            }
            const msg = e instanceof CheckinApiError ? e.message : '自动签到失败';
            this.markFailed(id, msg, errTs, true);
          }
          this.save();
          return true;
        }

        if (stale()) return true;
        this.applyClaimToCache(id, status, result, this.now());
        await this.refreshBalance(acc, cred, expected, this.sleepAbort?.signal);
        this.save();
        return true;
      } finally {
        this.signingIds.delete(id);
      }
    });
  }
}
