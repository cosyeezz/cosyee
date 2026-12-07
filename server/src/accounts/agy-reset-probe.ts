// Antigravity（agy）连通性测试的模型选择与额度窗口重置探测调度器。
// - 模型选择：从 availableModels 里筛出 Gemini 组非 orchestrator 模型，按价格表 input + output 最低选基础模型，
//   强度取最低档（如 low）；都查不到价格时退回 gemini-4-hydrogen-low，再不行用 currentModelId。
// - 重置探测：目标窗口 = Gemini 组有 5h 桶时用 5h，否则用 weekly；发送后的检测里只要 5h 桶出现就切回 5h。
//   窗口只有发出真实模型请求后才开始计时（resetsAt 固定），否则 resetsAt 会随读取时刻漂移。
//   开启后按目标窗口是否固定决定立即发一次还是等到 resetsAt + 10s；发送后每 1 分钟复查一次，
//   连续 3 次未固定或测试失败则进入告警状态并停止调度（开关保持开启，用户再点测试或重新开关恢复）。
import {
  BUILTIN_PRICES,
  DELEGATE_EFFORTS,
  findPrice,
  type AgyQuota,
  type AgyQuotaBucket,
  type AgyResetProbeState,
  type AgyResetProbeStatus,
  type AgyResetProbeWindow,
  type AgyTestResult,
  type DelegateEffort,
  type PriceTable,
} from '@cosyee/shared';
import { splitModelId, type AvailableModel } from '../delegate/models.js';

export const AGY_TEST_FALLBACK_MODEL = 'gemini-4-hydrogen-low';
export const AGY_TEST_PROMPT = 'Hi! Please reply with just "OK".';

export const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
export const SINGLE_READ_MARGIN_MS = 2 * 60 * 1000;
export const TWO_READ_MIN_GAP_MS = 50_000;
export const FIXED_DRIFT_MAX_MS = 30_000;
export const AFTER_RESET_DELAY_MS = 10_000;
export const CHECK_INTERVAL_MS = 60_000;
export const MAX_UNFIXED_CHECKS = 3;

export function windowLabel(win: AgyResetProbeWindow): string {
  return win === 'weekly' ? '周窗口' : '5h 窗口';
}

export function unfixedWarning(win: AgyResetProbeWindow): string {
  return `${windowLabel(win)}未固定：连续 ${MAX_UNFIXED_CHECKS} 次检测重置时间未固定`;
}

export const UNFIXED_WARNING = unfixedWarning('5h');

/** setTimeout 最大安全延迟（避免 32 位有符号整数溢出） */
const MAX_TIMER_MS = 2_000_000_000;

function effortRank(e: DelegateEffort | null): number {
  if (e === null) return -1;
  const idx = DELEGATE_EFFORTS.indexOf(e);
  return idx >= 0 ? idx : DELEGATE_EFFORTS.length;
}

/**
 * 从 availableModels 里为 agy 连通性测试挑最便宜的 Gemini 组模型（非 orchestrator），强度取最低档。
 * 都查不到价格时退回 gemini-4-hydrogen-low，再不行用 currentModelId。
 */
export function pickAgyTestModel(
  available: readonly AvailableModel[],
  currentModelId?: string | null,
  priceTable: PriceTable = BUILTIN_PRICES,
): string | null {
  const geminiCandidates = available.filter((m) => {
    const lower = m.id.toLowerCase();
    return lower.startsWith('gemini-') && !lower.includes('orchestrator');
  });

  // 按基础模型分组，保留首次出现顺序
  const groups = new Map<string, { id: string; effort: DelegateEffort | null }[]>();
  for (const m of geminiCandidates) {
    const { model, effort } = splitModelId(m.id);
    let arr = groups.get(model);
    if (!arr) {
      arr = [];
      groups.set(model, arr);
    }
    arr.push({ id: m.id, effort });
  }

  let bestModel: string | null = null;
  let bestCost = Infinity;
  for (const [base] of groups) {
    const price = findPrice(priceTable, base);
    if (!price) continue;
    const cost = price.input + price.output;
    if (cost < bestCost) {
      bestCost = cost;
      bestModel = base;
    }
  }

  const pickLowestEffort = (variants: { id: string; effort: DelegateEffort | null }[]): string => {
    let best = variants[0]!;
    let bestRank = effortRank(best.effort);
    for (let i = 1; i < variants.length; i++) {
      const r = effortRank(variants[i]!.effort);
      if (r < bestRank) {
        best = variants[i]!;
        bestRank = r;
      }
    }
    return best.id;
  };

  if (bestModel) {
    return pickLowestEffort(groups.get(bestModel)!);
  }

  // 都查不到价格：列表为空或列表里包含 fallback 时退回 gemini-4-hydrogen-low
  if (available.length === 0) return AGY_TEST_FALLBACK_MODEL;
  const fallbackHit = available.find((m) => m.id.toLowerCase() === AGY_TEST_FALLBACK_MODEL);
  if (fallbackHit) return fallbackHit.id;

  // 再不行用 currentModelId
  const cur = typeof currentModelId === 'string' && currentModelId.trim() ? currentModelId.trim() : null;
  if (cur) return cur;

  // 都没有时，退回第一个 Gemini 候选或列表首项
  if (geminiCandidates.length > 0) {
    const firstGroup = groups.values().next().value;
    if (firstGroup) return pickLowestEffort(firstGroup);
  }
  return available[0]?.id ?? AGY_TEST_FALLBACK_MODEL;
}

export interface GeminiBuckets {
  b5h: AgyQuotaBucket | null;
  bWeekly: AgyQuotaBucket | null;
}

/** 从 AgyQuota 里提取 Gemini 组的 5h 桶与 weekly 桶 */
export function findGeminiBuckets(quota: AgyQuota | null | undefined): GeminiBuckets {
  const group = quota?.groups.find((g) => /^gemini\b/i.test(g.name));
  if (!group) return { b5h: null, bWeekly: null };
  return {
    b5h: group.buckets.find((b) => b.window === '5h') ?? null,
    bWeekly: group.buckets.find((b) => b.window === 'weekly') ?? null,
  };
}

/** 选出目标窗口：Gemini 组有 5h 桶时用 5h，否则用 weekly */
export function resolveTargetBucket(quota: AgyQuota | null | undefined): {
  window: AgyResetProbeWindow;
  bucket: AgyQuotaBucket | null;
  bWeekly: AgyQuotaBucket | null;
} {
  const { b5h, bWeekly } = findGeminiBuckets(quota);
  if (b5h) return { window: '5h', bucket: b5h, bWeekly };
  if (bWeekly) return { window: 'weekly', bucket: bWeekly, bWeekly };
  return { window: '5h', bucket: null, bWeekly: null };
}

export interface ResetReading {
  window: AgyResetProbeWindow;
  resetsAt: number;
  at: number;
}

/** 首次开启只有一次读数：5h 按 readAt + 5h − 2min，weekly 按 readAt + 7d − 2min 判已固定 */
export function isWindowFixedSingle(window: AgyResetProbeWindow, resetsAt: number, readAt: number): boolean {
  const span = window === 'weekly' ? SEVEN_DAYS_MS : FIVE_HOURS_MS;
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

export interface ResetProbeSchedulerDeps {
  testAccount: (id: string) => Promise<AgyTestResult>;
  readQuota: (id: string) => Promise<AgyQuota | null>;
  getCachedQuota?: (id: string) => AgyQuota | null;
  onChanged?: () => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface AccountProbeEntry {
  enabled: boolean;
  state: AgyResetProbeState;
  window: AgyResetProbeWindow;
  nextAt?: number;
  checks?: number;
  warning?: string;
  lastTest?: AgyResetProbeStatus['lastTest'];
  lastRun?: AgyResetProbeStatus['lastRun'];
  timer: unknown | null;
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

export class AgyResetProbeScheduler {
  private readonly entries = new Map<string, AccountProbeEntry>();
  private disposed = false;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly deps: ResetProbeSchedulerDeps) {
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? defaultSetTimer;
    this.clearTimer = deps.clearTimer ?? defaultClearTimer;
  }

  private getOrCreate(id: string): AccountProbeEntry {
    let e = this.entries.get(id);
    if (!e) {
      const initialWin = resolveTargetBucket(this.deps.getCachedQuota?.(id)).window;
      e = { enabled: false, state: 'idle', window: initialWin, timer: null, runId: 0 };
      this.entries.set(id, e);
    }
    return e;
  }

  private cancelTimer(e: AccountProbeEntry): void {
    if (e.timer !== null) {
      this.clearTimer(e.timer);
      e.timer = null;
    }
  }

  private isRunAlive(e: AccountProbeEntry, runId: number, manual: boolean): boolean {
    if (this.disposed || e.runId !== runId) return false;
    return manual || e.enabled;
  }

  /** 按目标绝对时间戳定时（超出 32 位上限时分段接续） */
  private scheduleAt(
    id: string,
    e: AccountProbeEntry,
    runId: number,
    targetAt: number,
    fn: () => void,
    manual = false,
  ): void {
    this.cancelTimer(e);
    const delay = Math.max(0, Math.round(targetAt - this.now()));
    if (delay > MAX_TIMER_MS) {
      e.timer = this.setTimer(() => {
        e.timer = null;
        if (!this.isRunAlive(e, runId, manual)) return;
        this.scheduleAt(id, e, runId, targetAt, fn, manual);
      }, MAX_TIMER_MS);
      return;
    }
    e.timer = this.setTimer(() => {
      e.timer = null;
      if (!this.isRunAlive(e, runId, manual)) return;
      fn();
    }, delay);
  }

  /** 读取账号的重置探测状态；未开启时也返回 idle 与当前解析出的目标窗口 */
  statusOf(id: string): AgyResetProbeStatus {
    const e = this.entries.get(id);
    if (!e) {
      return {
        enabled: false,
        state: 'idle',
        window: resolveTargetBucket(this.deps.getCachedQuota?.(id)).window,
      };
    }
    const win =
      e.state === 'idle'
        ? resolveTargetBucket(this.deps.getCachedQuota?.(id)).window
        : e.window;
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

  /** 开关某账号的重置探测（重启恢复时也调 setEnabled(id, true)） */
  setEnabled(id: string, enabled: boolean): void {
    if (this.disposed) return;
    const e = this.getOrCreate(id);
    // 手动探测正在 sending/checking 时，开关变化不打断本轮检测；结束后按最新的 e.enabled 决定去向
    if (e.manualActive && (e.state === 'sending' || e.state === 'checking')) {
      e.enabled = enabled;
      if (enabled) e.warning = undefined;
      this.deps.onChanged?.();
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
      this.deps.onChanged?.();
      return;
    }
    e.window = resolveTargetBucket(this.deps.getCachedQuota?.(id)).window;
    e.state = 'waiting';
    this.deps.onChanged?.();
    void this.evaluate(id, e, runId);
  }

  /** 手动立即执行一轮完整的重置探测（不依赖开关状态）；已在 sending/checking 时直接返回当前状态 */
  runNow(id: string): AgyResetProbeStatus {
    const e = this.getOrCreate(id);
    if (this.disposed || e.state === 'sending' || e.state === 'checking') {
      return this.statusOf(id);
    }
    this.cancelTimer(e);
    e.runId++;
    const runId = e.runId;
    e.manualActive = true;
    e.window = resolveTargetBucket(this.deps.getCachedQuota?.(id)).window;
    e.state = 'sending';
    e.nextAt = undefined;
    e.checks = undefined;
    e.warning = undefined;
    this.deps.onChanged?.();
    void this.sendAndCheck(id, e, runId, true);
    return this.statusOf(id);
  }

  /** 手动执行测试后同步结果；若该账号开启了重置探测且处于告警状态则自动恢复 */
  noteManualTest(id: string, res: AgyTestResult): void {
    if (this.disposed) return;
    const e = this.getOrCreate(id);
    const now = this.now();
    const target = resolveTargetBucket(res.quota);
    if (target.bucket) e.window = target.window;
    e.lastTest = {
      ok: res.ok,
      ms: res.ms,
      model: res.model,
      at: now,
      ...(res.error ? { error: res.error } : {}),
    };
    if (e.enabled && e.state === 'warn') {
      this.cancelTimer(e);
      e.runId++;
      const runId = e.runId;
      if (res.ok) {
        const baseline: ResetReading | null =
          target.bucket && target.bucket.resetsAt !== null
            ? { window: target.window, resetsAt: target.bucket.resetsAt, at: res.quota?.at ?? now }
            : null;
        this.beginChecking(id, e, runId, baseline);
        return;
      }
      e.warning = res.error || '测试请求失败';
    }
    this.deps.onChanged?.();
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
    if (this.disposed || !e.enabled || e.runId !== runId) return;

    let quota = this.deps.getCachedQuota?.(id) ?? null;
    if (!quota) {
      try {
        quota = await this.deps.readQuota(id);
      } catch {
        quota = null;
      }
    }
    if (this.disposed || !e.enabled || e.runId !== runId) return;

    const now = this.now();
    const { window: targetWin, bucket: targetBucket, bWeekly } = resolveTargetBucket(quota);
    e.window = targetWin;

    // Gemini weekly 用尽：不发请求，等到 weekly resetsAt 再重新评估
    if (bWeekly && bWeekly.percent >= 100) {
      const target = bWeekly.resetsAt !== null && bWeekly.resetsAt > now ? bWeekly.resetsAt : now + CHECK_INTERVAL_MS;
      e.state = 'waiting';
      e.nextAt = target;
      e.checks = undefined;
      e.warning = undefined;
      this.deps.onChanged?.();
      this.scheduleAt(id, e, runId, target, () => void this.evaluate(id, e, runId));
      return;
    }

    // 有目标窗口桶且 resetsAt 在未来，首次开启按单次读数规则判断是否已固定
    if (targetBucket && targetBucket.resetsAt !== null && targetBucket.resetsAt > now) {
      const readAt = quota?.at ?? now;
      if (isWindowFixedSingle(targetWin, targetBucket.resetsAt, readAt)) {
        const target = targetBucket.resetsAt + AFTER_RESET_DELAY_MS;
        e.state = 'waiting';
        e.nextAt = target;
        e.checks = undefined;
        e.warning = undefined;
        this.deps.onChanged?.();
        this.scheduleAt(id, e, runId, target, () => void this.sendAndCheck(id, e, runId));
        return;
      }
    }

    // 没有目标桶 / 未固定 / 已过期 → 立即发一次
    await this.sendAndCheck(id, e, runId);
  }

  private async sendAndCheck(id: string, e: AccountProbeEntry, runId: number, manual = false): Promise<void> {
    if (!this.isRunAlive(e, runId, manual)) return;

    if (!manual) {
      // 计划到点前再次检查缓存里的 weekly 额度：已用尽就不发，等到 weekly resetsAt
      const cached = this.deps.getCachedQuota?.(id) ?? null;
      const { bWeekly: cachedWeekly } = findGeminiBuckets(cached);
      const nowBefore = this.now();
      if (cachedWeekly && cachedWeekly.percent >= 100) {
        const target =
          cachedWeekly.resetsAt !== null && cachedWeekly.resetsAt > nowBefore
            ? cachedWeekly.resetsAt
            : nowBefore + CHECK_INTERVAL_MS;
        e.state = 'waiting';
        e.nextAt = target;
        e.checks = undefined;
        e.warning = undefined;
        this.deps.onChanged?.();
        this.scheduleAt(id, e, runId, target, () => void this.evaluate(id, e, runId));
        return;
      }

      e.state = 'sending';
      e.nextAt = undefined;
      e.checks = undefined;
      e.warning = undefined;
      this.deps.onChanged?.();
    }

    let res: AgyTestResult;
    try {
      res = await this.deps.testAccount(id);
    } catch (err) {
      res = {
        ok: false,
        model: '',
        ms: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (!this.isRunAlive(e, runId, manual)) return;

    const nowAfter = this.now();
    e.lastTest = {
      ok: res.ok,
      ms: res.ms,
      model: res.model,
      at: nowAfter,
      ...(res.error ? { error: res.error } : {}),
    };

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
      this.deps.onChanged?.();
      return;
    }

    const target = resolveTargetBucket(res.quota);
    if (target.bucket) e.window = target.window;
    const baseline: ResetReading | null =
      target.bucket && target.bucket.resetsAt !== null
        ? { window: target.window, resetsAt: target.bucket.resetsAt, at: res.quota?.at ?? nowAfter }
        : null;
    this.beginChecking(id, e, runId, baseline, manual);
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
    this.deps.onChanged?.();
    this.scheduleAt(id, e, runId, nextCheckAt, () => void this.runCheck(id, e, runId, 1, baseline, manual), manual);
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

    let quota: AgyQuota | null = null;
    try {
      quota = await this.deps.readQuota(id);
    } catch {
      quota = null;
    }
    if (!this.isRunAlive(e, runId, manual)) return;

    const now = this.now();
    const readAt = quota?.at ?? now;
    const { window: targetWin, bucket: targetBucket, bWeekly } = resolveTargetBucket(quota);
    // 只要 5h 桶出现，立刻切换为 5h 作目标；否则沿用本次解析出的目标窗口（无桶时保留原窗口）
    if (targetBucket) e.window = targetWin;
    const activeWin = e.window;

    if (targetBucket && targetBucket.resetsAt !== null && targetBucket.resetsAt > now) {
      const curr: ResetReading = { window: targetWin, resetsAt: targetBucket.resetsAt, at: readAt };
      if (prev && isWindowFixedPair(prev, curr)) {
        e.lastRun = { at: now, ok: true, window: targetWin, resetsAt: targetBucket.resetsAt };
        e.manualActive = false;
        if (!e.enabled) {
          e.state = 'idle';
          e.nextAt = undefined;
          e.checks = undefined;
          e.warning = undefined;
          this.deps.onChanged?.();
          return;
        }
        // 已固定：weekly 用尽则等 weekly resetsAt，否则按新 resetsAt + 10s 排下一轮
        if (bWeekly && bWeekly.percent >= 100 && bWeekly.resetsAt !== null && bWeekly.resetsAt > now) {
          e.state = 'waiting';
          e.nextAt = bWeekly.resetsAt;
          e.checks = undefined;
          e.warning = undefined;
          this.deps.onChanged?.();
          this.scheduleAt(id, e, runId, bWeekly.resetsAt, () => void this.evaluate(id, e, runId));
          return;
        }
        const target = targetBucket.resetsAt + AFTER_RESET_DELAY_MS;
        e.state = 'waiting';
        e.nextAt = target;
        e.checks = undefined;
        e.warning = undefined;
        this.deps.onChanged?.();
        this.scheduleAt(id, e, runId, target, () => void this.sendAndCheck(id, e, runId));
        return;
      }
    }

    const nextPrev: ResetReading | null =
      targetBucket && targetBucket.resetsAt !== null
        ? { window: targetWin, resetsAt: targetBucket.resetsAt, at: readAt }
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
      this.deps.onChanged?.();
      return;
    }

    const nextCheckAt = now + CHECK_INTERVAL_MS;
    e.state = 'checking';
    e.checks = checkNum;
    e.nextAt = nextCheckAt;
    e.warning = undefined;
    this.deps.onChanged?.();
    this.scheduleAt(
      id,
      e,
      runId,
      nextCheckAt,
      () => void this.runCheck(id, e, runId, checkNum + 1, nextPrev, manual),
      manual,
    );
  }
}
