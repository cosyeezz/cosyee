// 通用账号连通性测试辅助、模型选择、会话清理与额度窗口重置探测调度器。
// - 调度器（ResetProbeScheduler）：通过适配器注入读窗口与发测试请求，供 Antigravity / Claude 订阅 / Codex 订阅复用。
//   窗口只有发出真实模型请求后才开始计时（resetsAt 固定），否则 resetsAt 为 null 或随读取时刻漂移。
// - 固定判定：同窗口两次读取（间隔 ≥ 50s）resetsAt 差 ≤ 30s；单次读数 resetsAt ≤ readAt + 窗口长度 − 2min。
// - 会话清理：删除本次测试产生的会话文件前严格校验路径在账号目录内，拒绝符号链接与目录逃逸。
import fs from 'node:fs';
import path from 'node:path';
import {
  BUILTIN_PRICES,
  DELEGATE_EFFORTS,
  findPrice,
  type AccountLastTest,
  type AccountTestResult,
  type ApiModelMap,
  type CliModel,
  type CodexQuota,
  type DelegateEffort,
  type DelegateModelList,
  type PriceTable,
  type ResetProbeState,
  type ResetProbeStatus,
  type ResetProbeWindow,
  type UsageInfo,
} from '@cosyee/shared';
import { scheduler } from '../scheduler/index.js';
import { lstat } from './fs.js';
import { writeFileAtomic } from './subagent-space.js';

export const TEST_PROMPT = 'Hi! Please reply with just "OK".';
export const TEST_TIMEOUT_MS = 60_000;
export const TEST_REPLY_MAX = 200;
export const RESET_PROBE_FILE = 'cosyee-reset-probe.json';

export const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
export const SINGLE_READ_MARGIN_MS = 2 * 60 * 1000;
export const TWO_READ_MIN_GAP_MS = 50_000;
export const FIXED_DRIFT_MAX_MS = 30_000;
export const AFTER_RESET_DELAY_MS = 10_000;
export const CHECK_INTERVAL_MS = 60_000;
export const MAX_UNFIXED_CHECKS = 3;

/** setTimeout 最大安全延迟（避免 32 位有符号整数溢出） */
const MAX_TIMER_MS = 2_000_000_000;

export function windowLabel(win: ResetProbeWindow): string {
  return win === 'weekly' ? '周窗口' : '5h 窗口';
}

export function unfixedWarning(win: ResetProbeWindow): string {
  return `${windowLabel(win)}未固定：连续 ${MAX_UNFIXED_CHECKS} 次检测重置时间未固定`;
}

export const UNFIXED_WARNING = unfixedWarning('5h');

export function toLastTest(res: AccountTestResult, at: number): AccountLastTest {
  return {
    ok: res.ok,
    ms: res.ms,
    model: res.model,
    at,
    ...(res.error ? { error: res.error } : {}),
  };
}

// ───────────── 重置探测开关持久化 ─────────────

export function readResetProbeEnabled(dir: string): boolean {
  const file = path.join(dir, RESET_PROBE_FILE);
  try {
    const st = lstat(file);
    if (!st || st.isSymbolicLink() || !st.isFile()) return false;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { enabled?: unknown };
    return raw?.enabled === true;
  } catch {
    return false;
  }
}

export function writeResetProbeEnabled(dir: string, enabled: boolean): void {
  const file = path.join(dir, RESET_PROBE_FILE);
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.isSymbolicLink())) throw new Error();
    if (!enabled) {
      fs.rmSync(file, { force: true });
      return;
    }
    writeFileAtomic(file, JSON.stringify({ enabled: true }, null, 2) + '\n', 0o600);
  } catch { throw new Error('无法保存重置探测开关'); }
}

// ───────────── 窗口固定判定与通用调度器 ─────────────

export interface ResetReading {
  window: ResetProbeWindow;
  resetsAt: number;
  at: number;
}

/** 适配器返回的窗口读数快照 */
export interface ProbeWindowSnapshot {
  /** 目标窗口类型 */
  window: ResetProbeWindow;
  /** 是否有目标窗口桶（false 表示未读到目标桶，不覆盖原窗口类型） */
  hasBucket: boolean;
  /** 重置时间（毫秒）；未开始计时或无桶为 null */
  resetsAt: number | null;
  /** 窗口时长（毫秒）；未提供时 5h = 5h、weekly = 7d */
  windowMs?: number;
  /** 读数采集时刻（毫秒） */
  at: number;
  /** 外层长窗口（如周限额）已用尽（≥100%）时暂停发送，等到 resetsAt 再重算 */
  blocked?: { resetsAt: number | null };
}

/** 首次开启只有一次读数：resetsAt ≤ readAt + 窗口长度 − 2min 判已固定 */
export function isWindowFixedSingle(
  window: ResetProbeWindow,
  resetsAt: number,
  readAt: number,
  windowMs?: number,
): boolean {
  const span = windowMs && windowMs > 0 ? windowMs : window === 'weekly' ? SEVEN_DAYS_MS : FIVE_HOURS_MS;
  return resetsAt <= readAt + span - SINGLE_READ_MARGIN_MS;
}

/** 两次读取（同窗口且间隔 ≥ 50s）：resetsAt 差值 ≤ 30s 视为已固定 */
export function isWindowFixedPair(prev: ResetReading, curr: ResetReading): boolean {
  return (
    prev.window === curr.window &&
    curr.at - prev.at >= TWO_READ_MIN_GAP_MS &&
    Math.abs(curr.resetsAt - prev.resetsAt) <= FIXED_DRIFT_MAX_MS
  );
}

export interface ResetProbeSchedulerDeps<TResult extends AccountTestResult = AccountTestResult> {
  /** `manual` 表示用户点的，可以按需启动虚拟机；自动轮次不行。 */
  testAccount: (id: string, manual: boolean) => Promise<TResult>;
  readWindow: (id: string, alive: () => boolean) => Promise<ProbeWindowSnapshot | null>;
  /** 运行位置不可读时只延后，不记作检测或失败。 */
  paused?: (id: string) => boolean;
  getCachedWindow?: (id: string) => ProbeWindowSnapshot | null;
  /** 从 testAccount 返回值提取窗口快照（若 testAccount 顺带回读了额度） */
  extractWindow?: (res: TResult, now: number) => ProbeWindowSnapshot | null;
  defaultWindow?: ResetProbeWindow;
  backend?: 'claude' | 'codex' | 'agy';
  onChanged?: (id: string, generation?: number) => void;
  /** 已接入账号库时，undefined 表示该账号不可参与调度。 */
  generationOf?: (id: string) => number | undefined;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** 合并后完整样本没推进时，不论对方成败只再排一次；自己读过就不重试。 */
export async function readResetSample<T>(request: (started: () => void) => Promise<boolean>, current: () => boolean,
  sample: () => T | null | undefined): Promise<T | null> {
  let ran = false;
  const started = () => { ran = true; };
  const ok = await request(started);
  if (!current() || (ran && !ok)) return null;
  const value = sample();
  // undefined 表示时间未推进；推进后样本不可用（null）也不能重复请求。
  if (value !== undefined || ran) return value ?? null;
  return await request(started) && current() ? sample() ?? null : null;
}

interface AccountProbeEntry {
  readonly id: string;
  readonly generation?: number;
  enabled: boolean;
  state: ResetProbeState;
  window: ResetProbeWindow;
  nextAt?: number;
  checks?: number;
  warning?: string;
  lastTest?: AccountLastTest;
  lastRun?: ResetProbeStatus['lastRun'];
  cancelScheduled?: () => void;
  /** 每次开关 / 取消 / 恢复递增，早于当前代的异步回调自动丢弃 */
  runId: number;
  /** 本轮是否由 runNow() 手动触发（关闭开关时不打断进行中的手动检测） */
  manualActive?: boolean;
}

function defaultSetTimer(fn: () => void, ms: number): unknown {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return t;
}

function defaultClearTimer(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

export class ResetProbeScheduler<TResult extends AccountTestResult = AccountTestResult> {
  private readonly entries = new Map<string, AccountProbeEntry>();
  private disposed = false;
  private readonly now: () => number;
  private readonly defaultWindow: ResetProbeWindow;

  constructor(private readonly deps: ResetProbeSchedulerDeps<TResult>) {
    this.now = deps.now ?? Date.now;
    this.defaultWindow = deps.defaultWindow ?? '5h';
  }

  private resolveCachedWindow(id: string, cached?: ProbeWindowSnapshot | null): ResetProbeWindow {
    const snap = cached === undefined ? this.deps.getCachedWindow?.(id) : cached;
    return snap?.hasBucket ? snap.window : this.defaultWindow;
  }

  private getOrCreate(id: string): AccountProbeEntry | undefined {
    if (this.disposed) return;
    const generation = this.deps.generationOf?.(id);
    let e = this.entries.get(id);
    if (e && e.generation !== generation) {
      this.remove(id);
      e = undefined;
    }
    if (this.deps.generationOf && generation === undefined) return;
    if (!e) {
      e = { id, generation, enabled: false, state: 'idle', window: this.resolveCachedWindow(id), runId: 0 };
      this.entries.set(id, e);
    }
    return e;
  }

  private cancelTimer(e: AccountProbeEntry): void {
    e.cancelScheduled?.();
    e.cancelScheduled = undefined;
  }

  private isCurrent(e: AccountProbeEntry): boolean {
    return !this.disposed && this.entries.get(e.id) === e && this.deps.generationOf?.(e.id) === e.generation;
  }

  private changed(e: AccountProbeEntry): void {
    if (this.isCurrent(e)) this.deps.onChanged?.(e.id, e.generation);
  }

  private isRunAlive(e: AccountProbeEntry, runId: number, manual: boolean): boolean {
    if (e.runId !== runId || !this.isCurrent(e)) return false;
    return manual || e.enabled;
  }

  /** 按窗口目标时间安排下一步 */
  private scheduleAt(
    id: string,
    e: AccountProbeEntry,
    runId: number,
    targetAt: number,
    fn: () => Promise<void>,
    manual = false,
  ): void {
    if (!this.isRunAlive(e, runId, manual)) return;
    const delay = Math.max(0, Math.round(targetAt - this.now()));
    if (this.deps.setTimer || this.deps.clearTimer) {
      this.cancelTimer(e);
      const handle = (this.deps.setTimer ?? defaultSetTimer)(() => {
        if (!this.isRunAlive(e, runId, manual)) return;
        e.cancelScheduled = undefined;
        if (delay > MAX_TIMER_MS) {
          this.scheduleAt(id, e, runId, targetAt, fn, manual);
        } else {
          void fn();
        }
      }, Math.min(delay, MAX_TIMER_MS));
      e.cancelScheduled = () => (this.deps.clearTimer ?? defaultClearTimer)(handle);
      return;
    }
    const backend = this.deps.backend;
    const label = backend === 'claude' ? 'Claude ' : backend === 'codex' ? 'Codex ' : backend === 'agy' ? 'Antigravity ' : '';
    const jobId = scheduler.upsertKeyed({
      id: backend ? `account.${backend}.reset-probe` : 'account.reset-probe',
      owner: `account:${id}`,
      title: `${label}额度重置探测`,
      group: 'account',
      lane: 'process',
      cost: 'medium',
      schedule: { kind: 'once', at: Date.now() + Math.max(1, delay) },
      run: async () => {
        if (!this.isRunAlive(e, runId, manual)) return;
        try {
          await fn();
        } finally {
          if (!e.enabled && e.cancelScheduled === cancel && !e.manualActive) this.cancelTimer(e);
        }
      },
    }, id);
    const cancel = () => { scheduler.unregister(jobId); };
    e.cancelScheduled = cancel;
  }

  /** 读取账号的重置探测状态；未开启时也返回 idle 与当前解析出的目标窗口 */
  statusOf(id: string, persistedEnabled = false, view?: { snapshot: ProbeWindowSnapshot | null; generation?: number }): ResetProbeStatus {
    const e = this.entries.get(id);
    const cached = view?.snapshot;
    if (!e || (view ? this.disposed || view.generation !== e.generation : !this.isCurrent(e))) {
      return {
        enabled: persistedEnabled,
        state: 'idle',
        window: this.resolveCachedWindow(id, cached),
      };
    }
    const win = e.state === 'idle' ? this.resolveCachedWindow(id, cached) : e.window;
    return {
      enabled: e.enabled,
      state: e.state,
      window: win,
      ...(e.nextAt !== undefined ? { nextAt: e.nextAt } : {}),
      ...(e.checks !== undefined ? { checks: e.checks } : {}),
      ...(e.warning !== undefined ? { warning: e.warning } : {}),
      ...(e.lastTest !== undefined ? { lastTest: { ...e.lastTest } } : {}),
      ...(e.lastRun !== undefined ? { lastRun: { ...e.lastRun } } : {}),
    };
  }

  /** 单个账号恢复失败不阻断服务装配。重试仍受开关、代次和关停约束。 */
  restore(id: string, generation: number): void {
    if (this.disposed) return;
    try {
      if (this.deps.generationOf?.(id) === generation) this.setEnabled(id, true);
    } catch {
      console.warn('[reset-probe] 恢复探测失败', this.deps.backend, id);
      let e = this.entries.get(id);
      if (!e) {
        e = { id, generation, enabled: true, state: 'waiting', window: this.defaultWindow, runId: 0 };
        this.entries.set(id, e);
      }
      if (e.generation === generation && e.enabled) this.retryRestore(e, e.runId);
    }
  }

  private retryRestore(e: AccountProbeEntry, runId: number): void {
    try {
      this.scheduleAt(e.id, e, runId, this.now() + CHECK_INTERVAL_MS, async () => {
        if (e.generation !== undefined) this.restore(e.id, e.generation);
        else this.setEnabled(e.id, true);
      });
    } catch {
      console.warn('[reset-probe] 恢复重试排程失败', this.deps.backend, e.id);
      const handle = defaultSetTimer(() => {
        if (this.disposed || this.entries.get(e.id) !== e || e.runId !== runId || !e.enabled) return;
        e.cancelScheduled = undefined;
        if (e.generation !== undefined) this.restore(e.id, e.generation);
      }, CHECK_INTERVAL_MS);
      e.cancelScheduled = () => defaultClearTimer(handle);
    }
  }

  /** 开关某账号的重置探测（重启恢复时也调 setEnabled(id, true)） */
  setEnabled(id: string, enabled: boolean): void {
    const e = this.getOrCreate(id);
    if (!e) return;
    // 手动探测正在 sending/checking 时，开关变化不打断本轮检测；结束后按最新的 e.enabled 决定去向
    if (e.manualActive && (e.state === 'sending' || e.state === 'checking')) {
      e.enabled = enabled;
      if (enabled) e.warning = undefined;
      this.changed(e);
      return;
    }
    this.cancelTimer(e);
    e.runId++;
    const runId = e.runId;
    e.manualActive = false;
    e.enabled = enabled;
    e.warning = undefined;
    e.checks = undefined;
    e.nextAt = undefined;
    if (!enabled) {
      e.state = 'idle';
      this.changed(e);
      return;
    }
    e.window = this.resolveCachedWindow(id);
    e.state = 'waiting';
    this.changed(e);
    void this.evaluate(id, e, runId).catch(() => {
      if (!this.isRunAlive(e, runId, false)) return;
      console.warn('[reset-probe] 评估探测失败', this.deps.backend, id);
      this.retryRestore(e, runId);
    });
  }

  /** 手动立即执行一轮完整的重置探测（不依赖开关状态）；已在 sending/checking 时直接返回当前状态 */
  runNow(id: string): ResetProbeStatus {
    const e = this.getOrCreate(id);
    if (!e || e.state === 'sending' || e.state === 'checking') {
      return this.statusOf(id);
    }
    this.cancelTimer(e);
    e.runId++;
    const runId = e.runId;
    e.manualActive = true;
    e.window = this.resolveCachedWindow(id);
    e.state = 'sending';
    e.nextAt = undefined;
    e.checks = undefined;
    e.warning = undefined;
    this.changed(e);
    void this.sendAndCheck(id, e, runId, true);
    return this.statusOf(id);
  }

  /** 手动执行测试后同步结果；若该账号开启了重置探测且处于告警状态则自动恢复 */
  noteManualTest(id: string, res: TResult): void {
    const e = this.getOrCreate(id);
    if (!e) return;
    const now = this.now();
    const snap = this.deps.extractWindow?.(res, now) ?? null;
    if (snap?.hasBucket) e.window = snap.window;
    e.lastTest = toLastTest(res, now);
    if (e.enabled && e.state === 'warn') {
      this.cancelTimer(e);
      e.runId++;
      const runId = e.runId;
      if (res.ok) {
        const baseline: ResetReading | null =
          snap?.hasBucket && snap.resetsAt !== null
            ? { window: snap.window, resetsAt: snap.resetsAt, at: snap.at }
            : null;
        this.beginChecking(id, e, runId, baseline);
        return;
      }
      e.warning = res.error || '测试请求失败';
    }
    this.changed(e);
  }

  /** 移除账号时清理定时器与状态 */
  remove(id: string): void {
    const e = this.entries.get(id);
    if (!e) return;
    this.cancelTimer(e);
    e.runId++;
    this.entries.delete(id);
  }

  dispose(): void {
    this.disposed = true;
    for (const e of this.entries.values()) {
      this.cancelTimer(e);
      e.runId++;
    }
    this.entries.clear();
  }

  private async evaluate(id: string, e: AccountProbeEntry, runId: number): Promise<void> {
    if (!this.isRunAlive(e, runId, false)) return;

    if (this.deps.paused?.(id)) return this.scheduleAt(id, e, runId, this.now() + CHECK_INTERVAL_MS, () => this.evaluate(id, e, runId));
    let snap = this.deps.getCachedWindow?.(id) ?? null;
    if (!snap) {
      try {
        snap = await this.deps.readWindow(id, () => this.isRunAlive(e, runId, false));
      } catch {
        snap = null;
      }
    }
    if (!this.isRunAlive(e, runId, false)) return;

    const now = this.now();
    if (snap?.hasBucket) e.window = snap.window;

    // 外层长窗口（如 weekly）用尽：不发请求，等到 resetsAt 再重新评估
    if (snap?.blocked) {
      const target =
        snap.blocked.resetsAt !== null && snap.blocked.resetsAt > now
          ? snap.blocked.resetsAt
          : now + CHECK_INTERVAL_MS;
      e.state = 'waiting';
      e.nextAt = target;
      e.checks = undefined;
      e.warning = undefined;
      this.changed(e);
      this.scheduleAt(id, e, runId, target, () => this.evaluate(id, e, runId));
      return;
    }

    // 有目标窗口桶且 resetsAt 在未来，首次开启按单次读数规则判断是否已固定
    if (snap?.hasBucket && snap.resetsAt !== null && snap.resetsAt > now) {
      if (isWindowFixedSingle(snap.window, snap.resetsAt, snap.at, snap.windowMs)) {
        const target = snap.resetsAt + AFTER_RESET_DELAY_MS;
        e.state = 'waiting';
        e.nextAt = target;
        e.checks = undefined;
        e.warning = undefined;
        this.changed(e);
        this.scheduleAt(id, e, runId, target, () => this.sendAndCheck(id, e, runId));
        return;
      }
    }

    // 没有目标桶 / resetsAt 为 null（未开始计时） / 未固定 / 已过期 → 立即发一次
    await this.sendAndCheck(id, e, runId);
  }

  private async sendAndCheck(id: string, e: AccountProbeEntry, runId: number, manual = false): Promise<void> {
    if (!this.isRunAlive(e, runId, manual)) return;

    if (!manual) {
      if (this.deps.paused?.(id)) return this.scheduleAt(id, e, runId, this.now() + CHECK_INTERVAL_MS, () => this.sendAndCheck(id, e, runId));
      // 计划到点前再次检查缓存里的长窗口是否用尽
      const cached = this.deps.getCachedWindow?.(id) ?? null;
      const nowBefore = this.now();
      if (cached?.blocked) {
        const target =
          cached.blocked.resetsAt !== null && cached.blocked.resetsAt > nowBefore
            ? cached.blocked.resetsAt
            : nowBefore + CHECK_INTERVAL_MS;
        e.state = 'waiting';
        e.nextAt = target;
        e.checks = undefined;
        e.warning = undefined;
        this.changed(e);
        this.scheduleAt(id, e, runId, target, () => this.evaluate(id, e, runId));
        return;
      }

      e.state = 'sending';
      e.nextAt = undefined;
      e.checks = undefined;
      e.warning = undefined;
      this.changed(e);
    }

    if (!this.isRunAlive(e, runId, manual)) return;
    let res: TResult;
    try {
      res = await this.deps.testAccount(id, manual);
    } catch (err) {
      res = {
        ok: false,
        model: '',
        ms: 0,
        error: err instanceof Error ? err.message : String(err),
      } as TResult;
    }
    if (!this.isRunAlive(e, runId, manual)) return;
    // 发送途中停机不是账号的问题，不记失败。
    if (!manual && !res.ok && this.deps.paused?.(id)) return this.suspend(id, e, runId);

    const nowAfter = this.now();
    e.lastTest = toLastTest(res, nowAfter);

    if (!res.ok) {
      const errMsg = res.error || '测试请求失败';
      e.lastRun = { at: nowAfter, ok: false, window: e.window, error: errMsg };
      e.manualActive = false;
      if (e.enabled) {
        e.state = 'warn';
        e.warning = errMsg;
      } else {
        e.state = 'idle';
        e.warning = undefined;
      }
      e.nextAt = undefined;
      e.checks = undefined;
      this.changed(e);
      return;
    }

    const snap = this.deps.extractWindow?.(res, nowAfter) ?? null;
    if (snap?.hasBucket) e.window = snap.window;
    const baseline: ResetReading | null =
      snap?.hasBucket && snap.resetsAt !== null
        ? { window: snap.window, resetsAt: snap.resetsAt, at: snap.at }
        : null;
    this.beginChecking(id, e, runId, baseline, manual);
  }

  /** 中途停机：手动那轮就此结束，自动的等恢复后重新评估，不停在“检测中”。 */
  private suspend(id: string, e: AccountProbeEntry, runId: number): void {
    e.manualActive = false;
    e.checks = undefined;
    e.state = e.enabled ? 'waiting' : 'idle';
    e.nextAt = e.enabled ? this.now() + CHECK_INTERVAL_MS : undefined;
    this.changed(e);
    if (e.enabled) this.scheduleAt(id, e, runId, e.nextAt!, () => this.evaluate(id, e, runId));
  }

  private beginChecking(
    id: string,
    e: AccountProbeEntry,
    runId: number,
    baseline: ResetReading | null,
    manual = false,
  ): void {
    const nextCheckAt = this.now() + CHECK_INTERVAL_MS;
    e.state = 'checking';
    e.checks = 0;
    e.nextAt = nextCheckAt;
    e.warning = undefined;
    this.changed(e);
    this.scheduleAt(id, e, runId, nextCheckAt, () => this.runCheck(id, e, runId, 1, baseline, manual), manual);
  }

  private async runCheck(
    id: string,
    e: AccountProbeEntry,
    runId: number,
    checkNum: number,
    prev: ResetReading | null,
    manual = false,
  ): Promise<void> {
    if (!this.isRunAlive(e, runId, manual)) return;

    if (this.deps.paused?.(id)) return this.suspend(id, e, runId);
    let snap: ProbeWindowSnapshot | null = null;
    try {
      snap = await this.deps.readWindow(id, () => this.isRunAlive(e, runId, manual));
    } catch {
      snap = null;
    }
    if (!this.isRunAlive(e, runId, manual)) return;

    const now = this.now();
    if (snap?.hasBucket) e.window = snap.window;
    const activeWin = e.window;

    if (snap?.hasBucket && snap.resetsAt !== null && snap.resetsAt > now) {
      const curr: ResetReading = { window: snap.window, resetsAt: snap.resetsAt, at: snap.at };
      if (prev && isWindowFixedPair(prev, curr)) {
        e.lastRun = { at: now, ok: true, window: snap.window, resetsAt: snap.resetsAt };
        e.manualActive = false;
        if (!e.enabled) {
          e.state = 'idle';
          e.nextAt = undefined;
          e.checks = undefined;
          e.warning = undefined;
          this.changed(e);
          return;
        }
        // 已固定：长窗口用尽则等其 resetsAt，否则按新 resetsAt + 10s 排下一轮
        if (snap.blocked && snap.blocked.resetsAt !== null && snap.blocked.resetsAt > now) {
          e.state = 'waiting';
          e.nextAt = snap.blocked.resetsAt;
          e.checks = undefined;
          e.warning = undefined;
          this.changed(e);
          this.scheduleAt(id, e, runId, snap.blocked.resetsAt, () => this.evaluate(id, e, runId));
          return;
        }
        const target = snap.resetsAt + AFTER_RESET_DELAY_MS;
        e.state = 'waiting';
        e.nextAt = target;
        e.checks = undefined;
        e.warning = undefined;
        this.changed(e);
        this.scheduleAt(id, e, runId, target, () => this.sendAndCheck(id, e, runId));
        return;
      }
    }

    const nextPrev: ResetReading | null =
      snap?.hasBucket && snap.resetsAt !== null
        ? { window: snap.window, resetsAt: snap.resetsAt, at: snap.at }
        : null;

    if (checkNum >= MAX_UNFIXED_CHECKS) {
      const warnMsg = unfixedWarning(activeWin);
      e.lastRun = { at: now, ok: false, window: activeWin, error: warnMsg };
      e.manualActive = false;
      if (e.enabled) {
        e.state = 'warn';
        e.checks = checkNum;
        e.nextAt = undefined;
        e.warning = warnMsg;
      } else {
        e.state = 'idle';
        e.checks = undefined;
        e.nextAt = undefined;
        e.warning = undefined;
      }
      this.changed(e);
      return;
    }

    const nextCheckAt = now + CHECK_INTERVAL_MS;
    e.state = 'checking';
    e.checks = checkNum;
    e.nextAt = nextCheckAt;
    e.warning = undefined;
    this.changed(e);
    this.scheduleAt(
      id,
      e,
      runId,
      nextCheckAt,
      () => this.runCheck(id, e, runId, checkNum + 1, nextPrev, manual),
      manual,
    );
  }
}

// ───────────── Claude / Codex 窗口适配器 ─────────────

/** Claude 订阅额度 → 探测窗口快照（目标窗口：session 5h；resetsAt 为 null 视为未固定） */
export function claudeUsageToSnapshot(
  usage: UsageInfo | null | undefined,
  now: number = Date.now(),
): ProbeWindowSnapshot | null {
  if (!usage) return null;
  const session = usage.limits.find((l) => l.kind === 'session') ?? null;
  const weekly = usage.limits.find((l) => l.kind === 'weekly') ?? null;
  const blocked = weekly && weekly.percent !== null && Number.isFinite(weekly.percent) && weekly.percent >= 100 ? { resetsAt: weekly.resetsAt } : undefined;
  if (!blocked && session && !Number.isFinite(session.percent)) return null;
  return {
    window: '5h',
    hasBucket: session !== null,
    resetsAt: session?.resetsAt ?? null,
    windowMs: FIVE_HOURS_MS,
    at: usage.at || now,
    ...(blocked ? { blocked } : {}),
  };
}

/** Codex 订阅额度 → 探测窗口快照（目标窗口：primary(5h)，无 primary 用 secondary(weekly)；优先用 API 给的 windowMins） */
export function codexQuotaToSnapshot(
  quota: CodexQuota | null | undefined,
  now: number = Date.now(),
): ProbeWindowSnapshot | null {
  if (!quota || quota.groups.length === 0) return null;
  const group = quota.groups.find((g) => g.limitId === 'codex') ?? quota.groups[0]!;
  const primary = group.primary;
  const secondary = group.secondary;
  const blocked = secondary && secondary.usedPercent >= 100 ? { resetsAt: secondary.resetsAt } : undefined;
  const at = quota.fetchedAt || now;
  if (primary) {
    return {
      window: '5h',
      hasBucket: true,
      resetsAt: primary.resetsAt,
      windowMs: primary.windowMins && primary.windowMins > 0 ? primary.windowMins * 60_000 : FIVE_HOURS_MS,
      at,
      ...(blocked ? { blocked } : {}),
    };
  }
  if (secondary) {
    return {
      window: 'weekly',
      hasBucket: true,
      resetsAt: secondary.resetsAt,
      windowMs: secondary.windowMins && secondary.windowMins > 0 ? secondary.windowMins * 60_000 : SEVEN_DAYS_MS,
      at,
      ...(blocked ? { blocked } : {}),
    };
  }
  return { window: '5h', hasBucket: false, resetsAt: null, windowMs: FIVE_HOURS_MS, at };
}

// ───────────── 各后端最便宜模型选择 ─────────────

export function pickLowestEffort(efforts: readonly DelegateEffort[] | null | undefined): DelegateEffort | null {
  if (!efforts || efforts.length === 0) return null;
  let best = efforts[0]!;
  let bestIdx = DELEGATE_EFFORTS.indexOf(best);
  if (bestIdx < 0) bestIdx = DELEGATE_EFFORTS.length;
  for (let i = 1; i < efforts.length; i++) {
    const e = efforts[i]!;
    const idx = DELEGATE_EFFORTS.indexOf(e);
    const rank = idx >= 0 ? idx : DELEGATE_EFFORTS.length;
    if (rank < bestIdx) {
      best = e;
      bestIdx = rank;
    }
  }
  return best;
}

export function pickCheapestByPrice<T>(
  items: readonly T[],
  idOf: (item: T) => string,
  priceTable: PriceTable = BUILTIN_PRICES,
): T | null {
  let best: T | null = null;
  let bestCost = Infinity;
  for (const item of items) {
    const p = findPrice(priceTable, idOf(item));
    if (!p) continue;
    const cost = p.input + p.output;
    if (cost < bestCost) {
      bestCost = cost;
      best = item;
    }
  }
  return best;
}

const CLAUDE_ALIAS_ORDER = ['haiku', 'sonnet', 'opus', 'fable'] as const;

/**
 * 为 Claude 账号（订阅 / API Key / Kiro / CodeBuddy 主代理）选择最便宜测试模型。
 * - 有模型映射（API / Kiro / CodeBuddy 主代理）：按目标模型价格取 input+output 最小；都查不到价格时优先映射后的 haiku 别名，再退回其他映射别名/extra，再不行返回 null（用 CLI 当前默认）。
 * - 订阅或无映射：从 cliModels 按 input+output 最小挑（通常是 haiku）；查不到时订阅退回 'haiku'，无映射 API 返回 null（用默认）。
 */
export function pickClaudeTestModel(opts: {
  cliModels?: readonly CliModel[] | null;
  apiMap?: ApiModelMap | null;
  isSubscription: boolean;
  priceTable?: PriceTable;
}): string | null {
  const table = opts.priceTable ?? BUILTIN_PRICES;
  if (opts.apiMap) {
    const candidates: Array<{ value: string; targetId: string }> = [];
    for (const a of CLAUDE_ALIAS_ORDER) {
      const t = opts.apiMap.alias?.[a];
      if (t?.id) candidates.push({ value: a, targetId: t.id });
    }
    for (const e of opts.apiMap.extra ?? []) {
      if (e.id) candidates.push({ value: e.id, targetId: e.id });
    }
    const cheapest = pickCheapestByPrice(candidates, (c) => c.targetId, table);
    if (cheapest) return cheapest.value;
    if (opts.apiMap.alias?.haiku?.id) return 'haiku';
    for (const a of ['sonnet', 'opus', 'fable'] as const) {
      if (opts.apiMap.alias?.[a]?.id) return a;
    }
    return opts.apiMap.extra?.find((e) => e.id)?.id ?? null;
  }

  const list = opts.cliModels ?? [];
  const cheapest = pickCheapestByPrice(list, (m) => m.value, table);
  if (cheapest) return cheapest.value;
  const haikuHit = list.find((m) => /haiku/i.test(m.value) || /haiku/i.test(m.displayName));
  if (haikuHit) return haikuHit.value;
  return opts.isSubscription ? 'haiku' : null;
}

/** Codex 测试模型选择：按价格表 input+output 最小 + 最低 reasoning effort；查不到价格用 current 或首项 */
export function pickCodexTestModel(
  list: DelegateModelList | null | undefined,
  priceTable: PriceTable = BUILTIN_PRICES,
): { model: string | null; effort: DelegateEffort | null } {
  const models = list?.models ?? [];
  const cheapest = pickCheapestByPrice(models, (m) => m.value, priceTable);
  const chosen =
    cheapest ??
    (list?.current?.model ? models.find((m) => m.value === list.current!.model) : undefined) ??
    models[0];
  if (!chosen) {
    return { model: list?.current?.model ?? null, effort: 'low' };
  }
  return { model: chosen.value, effort: pickLowestEffort(chosen.efforts) ?? 'low' };
}

/** 解析 CodeBuddy 积分倍率文本（如 "x0.29 credits"、"0x"、"free"、"免费"） */
export function parseCodeBuddyCreditMultiplier(credits: string): number | null {
  const s = credits.trim().toLowerCase();
  if (!s) return null;
  if (/\bfree\b|免费/.test(s)) return 0;
  const m1 = /x\s*(\d+(?:\.\d+)?)/.exec(s);
  if (m1) return Number(m1[1]);
  const m2 = /(\d+(?:\.\d+)?)\s*x\b/.exec(s);
  if (m2) return Number(m2[1]);
  return null;
}

interface CodeBuddyModel {
  id: string;
  name: string;
  credits: string;
  efforts: DelegateEffort[];
  maxInputTokens: number | null;
}

/** CodeBuddy 测试模型选择：按 credits 倍率取最小（免费模型 0 优先），不走 findPrice；最低 effort */
export function pickCodeBuddyTestModel(
  models: readonly CodeBuddyModel[],
  currentModelId?: string | null,
): { model: string | null; effort: DelegateEffort | null } {
  let best: CodeBuddyModel | null = null;
  let bestMult = Infinity;
  for (const m of models) {
    const mult = parseCodeBuddyCreditMultiplier(m.credits);
    if (mult === null || !Number.isFinite(mult)) continue;
    if (mult < bestMult) {
      bestMult = mult;
      best = m;
    }
  }
  const chosen =
    best ??
    (currentModelId ? models.find((m) => m.id === currentModelId) : undefined) ??
    models[0];
  if (!chosen) return { model: currentModelId ?? null, effort: 'none' };
  return { model: chosen.id, effort: pickLowestEffort(chosen.efforts) ?? 'none' };
}

/** DeepSeek 测试模型选择：dshModelList + findPrice 最小（如 deepseek-flash），最低 effort */
export function pickDshTestModel(
  list: DelegateModelList | null | undefined,
  priceTable: PriceTable = BUILTIN_PRICES,
): { model: string | null; effort: DelegateEffort | null } {
  const models = list?.models ?? [];
  const cheapest = pickCheapestByPrice(models, (m) => m.value, priceTable);
  const chosen =
    cheapest ??
    (list?.current?.model ? models.find((m) => m.value === list.current!.model) : undefined) ??
    models[0];
  if (!chosen) return { model: list?.current?.model ?? null, effort: 'none' };
  return { model: chosen.value, effort: pickLowestEffort(chosen.efforts) ?? 'none' };
}

interface PiModelInfo {
  id: string;
  name: string;
  provider: string;
  levels: string[];
  contextWindow: number | null;
  defaultEffort?: string;
  effortDescriptions?: Record<string, string>;
  unsupportedEfforts?: string[];
}

/** Pi 测试模型选择：findPrice 最小；无价格时用 currentModelId，再不行用列表首项 */
export function pickPiTestModel(
  models: readonly PiModelInfo[],
  currentModelId?: string | null,
  priceTable: PriceTable = BUILTIN_PRICES,
): string | null {
  const cheapest = pickCheapestByPrice(models, (m) => m.id, priceTable);
  if (cheapest) return cheapest.id;
  if (currentModelId && currentModelId.trim()) return currentModelId.trim();
  return models[0]?.id ?? null;
}

// ───────────── 会话文件安全清理（严格校验在账号目录下） ─────────────

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** 校验 targetPath 是否严格位于 rootDir 内部（非 rootDir 本身、无 .. 逃逸、不跨越盘符） */
export function isPathInsideDir(targetPath: string, rootDir: string): boolean {
  if (!targetPath || !rootDir) return false;
  const root = path.resolve(rootDir);
  const target = path.resolve(targetPath);
  const rel = path.relative(root, target);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return true;
}

/** 安全删除账号目录下的单个文件或目录：校验路径在 accountDir 内、不跟随符号链接 */
export function safeDeleteInAccountDir(targetPath: string, accountDir: string): boolean {
  if (!isPathInsideDir(targetPath, accountDir)) return false;
  const st = lstat(targetPath);
  if (!st || st.isSymbolicLink()) return false;
  // 若账号目录与父目录均存在，额外用 realpath 防止中间目录符号链接逃逸
  try {
    const realRoot = fs.realpathSync(accountDir);
    const realParent = fs.realpathSync(path.dirname(targetPath));
    const realTarget = path.join(realParent, path.basename(targetPath));
    if (!isPathInsideDir(realTarget, realRoot)) return false;
  } catch {
    return false;
  }
  try {
    fs.rmSync(targetPath, { recursive: st.isDirectory(), force: true });
    return true;
  } catch {
    return false;
  }
}

function walkAndMatch(
  dir: string,
  accountDir: string,
  match: (name: string, full: string, isDir: boolean) => boolean,
  depth = 0,
): string[] {
  if (depth > 8 || !isPathInsideDir(dir, accountDir)) return [];
  const st = lstat(dir);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const hits: string[] = [];
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const full = path.join(dir, e.name);
    if (!isPathInsideDir(full, accountDir)) continue;
    if (match(e.name, full, e.isDirectory())) {
      hits.push(full);
    } else if (e.isDirectory()) {
      hits.push(...walkAndMatch(full, accountDir, match, depth + 1));
    }
  }
  return hits;
}

/** 清理 CodeBuddy 本次测试产生的 .codebuddy/projects/<proj>/<sid>.jsonl */
export function cleanupCodeBuddySessionFile(accountDir: string, sessionId: string): number {
  if (!accountDir || !sessionId || !SAFE_ID_RE.test(sessionId)) return 0;
  const projectsDir = path.join(accountDir, '.codebuddy', 'projects');
  const targetName = `${sessionId}.jsonl`;
  const hits = walkAndMatch(
    projectsDir,
    accountDir,
    (name, _full, isDir) => !isDir && name === targetName,
  );
  let removed = 0;
  for (const f of hits) {
    if (safeDeleteInAccountDir(f, accountDir)) removed++;
  }
  return removed;
}

/** 清理 DeepSeek Harness 本次测试产生的 $DSH_HOME/sessions/... 中对应 sessionId 的文件或目录 */
export function cleanupDshSessionFile(accountDir: string, sessionId: string): number {
  if (!accountDir || !sessionId || !SAFE_ID_RE.test(sessionId)) return 0;
  const sessionsDir = path.join(accountDir, 'sessions');
  const hits = walkAndMatch(
    sessionsDir,
    accountDir,
    (name) => name === sessionId || name === `${sessionId}.jsonl` || name === `${sessionId}.json` || name.startsWith(`${sessionId}.`),
  );
  let removed = 0;
  for (const f of hits) {
    if (safeDeleteInAccountDir(f, accountDir)) removed++;
  }
  return removed;
}

/**
 * 立即清理一次，再在 1s / 3s / 10s 后补清：Windows 上 CLI 进程是异步退出的，
 * 退出前仍占着会话文件，第一次删除会失败（safeDeleteInAccountDir 静默返回 false）。
 */
export function cleanupSessionSoon(run: () => number, delaysMs: readonly number[] = [1000, 3000, 10000]): void {
  try { run(); } catch { /* ignore */ }
  for (const ms of delaysMs) {
    const t = setTimeout(() => { try { run(); } catch { /* ignore */ } }, ms);
    t.unref?.();
  }
}

/**
 * 删掉 CodeBuddy 测试专用工作目录对应的整个会话目录 .codebuddy/projects/<由 cwd 转写的名字>。
 * 测试前拉模型列表也会新建会话，只删正式请求那一个不够；cwd 是一次性的 mkdtemp 目录，
 * 转写后的目录名以其 basename（小写比较）结尾。
 */
export function cleanupCodeBuddyProjectDir(accountDir: string, cwdBase: string): number {
  const tag = cwdBase.toLowerCase();
  if (!accountDir || !/^cosyee-cbtest-[a-z0-9]{4,}$/.test(tag)) return 0;
  const projectsDir = path.join(accountDir, '.codebuddy', 'projects');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const e of entries) {
    if (!e.isDirectory() || e.isSymbolicLink() || !e.name.toLowerCase().endsWith(tag)) continue;
    if (safeDeleteInAccountDir(path.join(projectsDir, e.name), accountDir)) removed++;
  }
  return removed;
}
