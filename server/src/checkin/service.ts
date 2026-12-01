// WorkBuddy 每日签到服务：持久化状态 + 单账号锁 + 状态节流刷新 + 手动签到 + 自动调度。
import fs from 'node:fs';
import path from 'node:path';
import { cosyeeHome } from '../paths.js';
import { writeJsonAtomicSync } from '../state.js';
import { HttpError } from '../workspaces.js';
import {
  CheckinApiError,
  type WorkbuddyClaimResult,
  type WorkbuddyStatusData,
  fetchWorkbuddyClaim,
  fetchWorkbuddyStatus,
  normalizeWeekProgress,
  readCheckinCredential,
} from './client.js';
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
}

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
  return out;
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

  // ── 自动调度状态 ──
  private started = false;
  private disposed = false;
  private autoRunning = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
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
    };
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
    for (const a of accounts) {
      todayCredit += a.todayCredit;
      totalCredits += a.totalCredits;
    }

    return {
      activity: this.data.activity ? { ...this.data.activity } : null,
      accounts,
      nextRun: this.currentNextRun(nowTs, sources),
      todayCredit,
      totalCredits,
      refreshedAt: this.data.refreshedAt,
    };
  }

  /** 在单账号锁内执行一次状态查询；返回是否真实发出了 HTTP 请求 */
  private refreshAccountLocked(id: string): Promise<boolean> {
    return this.withAccountLock(id, async () => {
      if (this.disposed) return false;
      const acc = this.findSource(id);
      if (!acc) return false;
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
          fetch: this.fetchFn,
          timeoutMs: this.requestTimeoutMs,
          signal: this.sleepAbort?.signal,
        });
        this.applyStatusToCache(id, status, this.now(), { preserveTodayFailed: true });
      } catch (e) {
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
    if (!this.findSource(id)) throw new HttpError(404, '账号不存在');

    return this.withAccountLock(id, async () => {
      const acc = this.findSource(id);
      if (!acc) throw new HttpError(404, '账号不存在');
      const ts = this.now();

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
            fetch: this.fetchFn,
            timeoutMs: this.requestTimeoutMs,
          });
        } catch (e) {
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
            fetch: this.fetchFn,
            timeoutMs: this.requestTimeoutMs,
          });
        } catch (e) {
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

        const doneTs = this.now();
        this.applyClaimToCache(id, status, result, doneTs);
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
    this.planSchedule('start');
  }

  /** 停止自动调度器（取消定时器与进行中的等待） */
  stop(): void {
    this.disposed = true;
    this.started = false;
    this.scheduledRun = null;
    this.queue = [];
    this.clearTimer();
    this.sleepAbort?.abort();
    this.sleepAbort = null;
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private armTimer(delayMs: number): void {
    this.clearTimer();
    const wait = Math.max(0, Math.min(Math.round(delayMs), MAX_TIMEOUT_MS));
    this.timer = setTimeout(() => {
      void this.onTimerFire();
    }, wait);
    this.timer.unref?.();
  }

  /** 账号是否满足今天自动签到的条件 */
  private isEligibleForAuto(acc: CheckinAccountSource, ts: number): boolean {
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
    this.timer = null;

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

        // 1) 每次签到前必须先查状态
        let status: WorkbuddyStatusData;
        try {
          status = await fetchWorkbuddyStatus(cred, {
            fetch: this.fetchFn,
            timeoutMs: this.requestTimeoutMs,
            signal: this.sleepAbort?.signal,
          });
        } catch (e) {
          if (this.disposed) return true;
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

        this.applyStatusToCache(id, status, this.now());

        if (status.today_checked_in) {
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
        if (this.disposed || !this.started) return true;

        // 3) 执行签到（绝不自动重试）
        this.data.lastAutoAt = this.now();
        let result: WorkbuddyClaimResult;
        try {
          result = await fetchWorkbuddyClaim(cred, {
            fetch: this.fetchFn,
            timeoutMs: this.requestTimeoutMs,
            signal: this.sleepAbort?.signal,
          });
        } catch (e) {
          if (this.disposed) return true;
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

        this.applyClaimToCache(id, status, result, this.now());
        this.save();
        return true;
      } finally {
        this.signingIds.delete(id);
      }
    });
  }
}
