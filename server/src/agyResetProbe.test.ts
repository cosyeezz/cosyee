// Antigravity（agy）连通性测试与 5h 重置探测单元测试：
// - pickAgyTestModel 模型选择纯函数
// - AgyResetProbeScheduler 假时钟调度（到点发送、每分钟检测、首次固定排下一轮、3 次未固定告警、失败告警、weekly 用尽不发、手动测试恢复）
// - AgyAccounts.testAccount（假 ACP 进程：成功/截断/缓存更新/清理、disabled 允许、并发去重、上游报错、超时）
// - 重置探测开关持久化与重启恢复
// - HTTP 路由 POST /api/agy-accounts/test 与 POST /api/agy-accounts/reset-probe
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgyQuota, AgyTestResult, PriceTable } from '@cosyee/shared';
import { AgyAccounts } from './accounts/agy.js';
import {
  AFTER_RESET_DELAY_MS,
  AGY_TEST_FALLBACK_MODEL,
  AGY_TEST_PROMPT,
  AgyResetProbeScheduler,
  CHECK_INTERVAL_MS,
  FIVE_HOURS_MS,
  SEVEN_DAYS_MS,
  UNFIXED_WARNING,
  pickAgyTestModel,
  unfixedWarning,
} from './accounts/agy-reset-probe.js';
import type { AgyStatus } from './accounts/agy-status.js';
import { createHandler } from './http.js';
import { StateStore, Workspaces } from './workspaces.js';

function makeQuota(opts: {
  at: number;
  h5ResetsAt?: number | null;
  h5Percent?: number;
  weeklyResetsAt?: number | null;
  weeklyPercent?: number;
  include5h?: boolean;
}): AgyQuota {
  const buckets = [];
  if (opts.include5h !== false) {
    buckets.push({
      window: '5h',
      percent: opts.h5Percent ?? 0,
      severity: (opts.h5Percent ?? 0) >= 100 ? 'critical' as const : 'normal' as const,
      resetsAt: opts.h5ResetsAt ?? null,
    });
  }
  if (opts.weeklyPercent !== undefined || opts.weeklyResetsAt !== undefined) {
    const wp = opts.weeklyPercent ?? 0;
    buckets.push({
      window: 'weekly',
      percent: wp,
      severity: wp >= 100 ? 'critical' as const : 'normal' as const,
      resetsAt: opts.weeklyResetsAt ?? null,
    });
  }
  return { groups: [{ name: 'Gemini', buckets }], at: opts.at };
}

class FakeClock {
  nowMs: number;
  private nextId = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();

  constructor(startMs = 1_700_000_000_000) {
    this.nowMs = startMs;
  }

  now = () => this.nowMs;

  setTimer = (fn: () => void, ms: number): number => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.nowMs + Math.max(0, ms), fn });
    return id;
  };

  clearTimer = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };

  get pendingCount(): number {
    return this.timers.size;
  }

  async flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  }

  async advance(ms: number): Promise<void> {
    const target = this.nowMs + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Infinity;
      for (const [id, t] of this.timers) {
        if (t.at <= target && t.at < earliestAt) {
          earliestAt = t.at;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = this.timers.get(earliestId)!;
      this.timers.delete(earliestId);
      this.nowMs = entry.at;
      entry.fn();
      await this.flushMicrotasks();
    }
    this.nowMs = target;
    await this.flushMicrotasks();
  }
}

describe('pickAgyTestModel', () => {
  const fullModels = [
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    { id: 'gemini-pro-orchestrator-low', name: 'Gemini Pro Orchestrator (Low)' },
    { id: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
    { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
    { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
    { id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
    { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
  ];

  it('只考虑非 orchestrator 的 Gemini 模型，按 input+output 最低选基础模型，强度取最低档', () => {
    expect(pickAgyTestModel(fullModels, 'claude-opus-5-5')).toBe('gemini-4-hydrogen-low');
  });

  it('最便宜基础模型没有 low 档时，取可用最低强度', () => {
    const models = [
      { id: 'gemini-4-carbon-low', name: 'Carbon Low' },
      { id: 'gemini-4-neon-high', name: 'Neon High' },
      { id: 'gemini-4-neon-medium', name: 'Neon Medium' },
    ];
    expect(pickAgyTestModel(models, 'gemini-4-carbon-low')).toBe('gemini-4-neon-medium');
  });

  it('查不到价格时退回 gemini-4-hydrogen-low，再不行用 currentModelId', () => {
    const emptyPrices: PriceTable = { source: 'builtin', fetchedAt: null, models: [] };
    expect(pickAgyTestModel(fullModels, 'gemini-4-neon-high', emptyPrices)).toBe(AGY_TEST_FALLBACK_MODEL);

    const unknownOnly = [{ id: 'gemini-9-mystery-high', name: 'Mystery' }];
    expect(pickAgyTestModel(unknownOnly, 'gemini-9-mystery-high', emptyPrices)).toBe('gemini-9-mystery-high');
    expect(pickAgyTestModel([], 'gemini-4-neon-high', emptyPrices)).toBe(AGY_TEST_FALLBACK_MODEL);
  });
});

describe('AgyResetProbeScheduler', () => {
  it('已固定 5h 桶：到 resetsAt + 10s 发送，每分钟检测，首次固定即成功并排下一轮', async () => {
    const clock = new FakeClock(1_000_000_000);
    const fixedReset1 = clock.nowMs + FIVE_HOURS_MS - 10 * 60_000; // 距今 4h50m（单次读数判已固定）
    const newReset2 = fixedReset1 + AFTER_RESET_DELAY_MS + FIVE_HOURS_MS;

    let cachedQuota: AgyQuota | null = makeQuota({ at: clock.nowMs, h5ResetsAt: fixedReset1, h5Percent: 10 });
    const testAccount = vi.fn(async (): Promise<AgyTestResult> => {
      const q = makeQuota({ at: clock.nowMs, h5ResetsAt: newReset2, h5Percent: 1 });
      cachedQuota = q;
      return { ok: true, model: 'gemini-4-hydrogen-low', ms: 1200, reply: 'OK', quota: q };
    });
    const readQuota = vi.fn(async (): Promise<AgyQuota | null> => {
      // 1 分钟后复查：resetsAt 漂移仅 5s（≤ 30s），判定已固定
      return makeQuota({ at: clock.nowMs, h5ResetsAt: newReset2 + 5_000, h5Percent: 1 });
    });

    const scheduler = new AgyResetProbeScheduler({
      testAccount,
      readQuota,
      getCachedQuota: () => cachedQuota,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    scheduler.setEnabled('acc1', true);
    await clock.flushMicrotasks();

    expect(testAccount).not.toHaveBeenCalled();
    const st1 = scheduler.statusOf('acc1');
    expect(st1?.state).toBe('waiting');
    expect(st1?.nextAt).toBe(fixedReset1 + AFTER_RESET_DELAY_MS);

    // 推进到 resetsAt + 10s：自动发一次 testAccount
    await clock.advance(fixedReset1 + AFTER_RESET_DELAY_MS - clock.nowMs);
    expect(testAccount).toHaveBeenCalledTimes(1);
    expect(scheduler.statusOf('acc1')?.state).toBe('checking');
    expect(scheduler.statusOf('acc1')?.checks).toBe(0);

    // 推进 1 分钟：第 1 次检测即确认已固定 → 安排下一轮
    await clock.advance(CHECK_INTERVAL_MS);
    expect(readQuota).toHaveBeenCalledTimes(1);
    const st2 = scheduler.statusOf('acc1');
    expect(st2?.state).toBe('waiting');
    expect(st2?.nextAt).toBe(newReset2 + 5_000 + AFTER_RESET_DELAY_MS);
    scheduler.dispose();
  });

  it('未固定 5h 桶时立即发送，连续 3 次检测未固定进入告警并停止调度，手动测试成功可恢复', async () => {
    const clock = new FakeClock(2_000_000_000);
    // 初始 5h resetsAt = now + 5h（单读判未固定）→ 立即发送
    const cachedQuota = makeQuota({ at: clock.nowMs, h5ResetsAt: clock.nowMs + FIVE_HOURS_MS, weeklyPercent: 5, weeklyResetsAt: clock.nowMs + SEVEN_DAYS_MS });
    const testAccount = vi.fn(async (): Promise<AgyTestResult> => ({
      ok: true,
      model: 'gemini-4-hydrogen-low',
      ms: 800,
      reply: 'OK',
      quota: makeQuota({ at: clock.nowMs, h5ResetsAt: clock.nowMs + FIVE_HOURS_MS }),
    }));
    // 每次读取 resetsAt 都等于 读取时刻 + 5h（随时间漂移 60s > 30s）
    const readQuota = vi.fn(async (): Promise<AgyQuota | null> =>
      makeQuota({ at: clock.nowMs, h5ResetsAt: clock.nowMs + FIVE_HOURS_MS }),
    );

    const scheduler = new AgyResetProbeScheduler({
      testAccount,
      readQuota,
      getCachedQuota: () => cachedQuota,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    scheduler.setEnabled('acc1', true);
    await clock.flushMicrotasks();
    expect(testAccount).toHaveBeenCalledTimes(1);
    expect(scheduler.statusOf('acc1').state).toBe('checking');
    expect(scheduler.statusOf('acc1').window).toBe('5h');

    await clock.advance(CHECK_INTERVAL_MS);
    expect(scheduler.statusOf('acc1').state).toBe('checking');
    expect(scheduler.statusOf('acc1').checks).toBe(1);

    await clock.advance(CHECK_INTERVAL_MS);
    expect(scheduler.statusOf('acc1').state).toBe('checking');
    expect(scheduler.statusOf('acc1').checks).toBe(2);

    await clock.advance(CHECK_INTERVAL_MS);
    const warn = scheduler.statusOf('acc1');
    expect(warn.enabled).toBe(true);
    expect(warn.state).toBe('warn');
    expect(warn.window).toBe('5h');
    expect(warn.warning).toBe(UNFIXED_WARNING);
    expect(clock.pendingCount).toBe(0);

    // 手动测试成功后恢复检测流程
    const fixedReset = clock.nowMs + FIVE_HOURS_MS;
    readQuota.mockImplementationOnce(async () => makeQuota({ at: clock.nowMs, h5ResetsAt: fixedReset }));
    scheduler.noteManualTest('acc1', {
      ok: true,
      model: 'gemini-4-hydrogen-low',
      ms: 900,
      quota: makeQuota({ at: clock.nowMs, h5ResetsAt: fixedReset }),
    });
    expect(scheduler.statusOf('acc1').state).toBe('checking');
    await clock.advance(CHECK_INTERVAL_MS);
    expect(scheduler.statusOf('acc1').state).toBe('waiting');
    expect(scheduler.statusOf('acc1').nextAt).toBe(fixedReset + AFTER_RESET_DELAY_MS);
    scheduler.dispose();
  });

  it('无 5h 桶时以 weekly 为目标窗口：单读按 7d-2min 判定，未固定则立即发送并在检测确认固定后按 weekly.resetsAt+10s 排下一轮', async () => {
    const clock = new FakeClock(2_500_000_000);
    // 1) 单读判定：weekly resetsAt <= now + 7d - 2min → 已固定，直接等待 weekly.resetsAt + 10s
    const fixedWeekly = clock.nowMs + SEVEN_DAYS_MS - 10 * 60_000;
    const cachedFixed = makeQuota({ at: clock.nowMs, include5h: false, weeklyPercent: 0, weeklyResetsAt: fixedWeekly });
    const testAccount1 = vi.fn(async (): Promise<AgyTestResult> => ({
      ok: true,
      model: 'gemini-4-hydrogen-low',
      ms: 500,
      quota: cachedFixed,
    }));
    const s1 = new AgyResetProbeScheduler({
      testAccount: testAccount1,
      readQuota: async () => cachedFixed,
      getCachedQuota: () => cachedFixed,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    s1.setEnabled('starter1', true);
    await clock.flushMicrotasks();
    expect(testAccount1).not.toHaveBeenCalled();
    expect(s1.statusOf('starter1').window).toBe('weekly');
    expect(s1.statusOf('starter1').state).toBe('waiting');
    expect(s1.statusOf('starter1').nextAt).toBe(fixedWeekly + AFTER_RESET_DELAY_MS);
    s1.dispose();

    // 2) 未固定 weekly（resetsAt = now + 7d）→ 立即发送，1 分钟后确认 weekly 已固定
    const unfixedWeekly = clock.nowMs + SEVEN_DAYS_MS;
    const lockedWeekly = clock.nowMs + SEVEN_DAYS_MS - 3_000;
    const cachedUnfixed = makeQuota({ at: clock.nowMs, include5h: false, weeklyPercent: 0, weeklyResetsAt: unfixedWeekly });
    const testAccount2 = vi.fn(async (): Promise<AgyTestResult> => ({
      ok: true,
      model: 'gemini-4-hydrogen-low',
      ms: 600,
      reply: 'OK',
      quota: makeQuota({ at: clock.nowMs, include5h: false, weeklyPercent: 0, weeklyResetsAt: lockedWeekly }),
    }));
    const readQuota2 = vi.fn(async () =>
      makeQuota({ at: clock.nowMs, include5h: false, weeklyPercent: 0, weeklyResetsAt: lockedWeekly }),
    );
    const s2 = new AgyResetProbeScheduler({
      testAccount: testAccount2,
      readQuota: readQuota2,
      getCachedQuota: () => cachedUnfixed,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    s2.setEnabled('starter2', true);
    await clock.flushMicrotasks();
    expect(testAccount2).toHaveBeenCalledTimes(1);
    expect(s2.statusOf('starter2').window).toBe('weekly');
    expect(s2.statusOf('starter2').state).toBe('checking');

    await clock.advance(CHECK_INTERVAL_MS);
    expect(readQuota2).toHaveBeenCalledTimes(1);
    expect(s2.statusOf('starter2').window).toBe('weekly');
    expect(s2.statusOf('starter2').state).toBe('waiting');
    expect(s2.statusOf('starter2').nextAt).toBe(lockedWeekly + AFTER_RESET_DELAY_MS);
    s2.dispose();
  });

  it('无 5h 桶以 weekly 开始检测，检测中 5h 桶出现则立刻切换为 5h 目标并按 5h 固定排下一轮', async () => {
    const clock = new FakeClock(2_800_000_000);
    const cachedOnlyWeekly = makeQuota({
      at: clock.nowMs,
      include5h: false,
      weeklyPercent: 0,
      weeklyResetsAt: clock.nowMs + SEVEN_DAYS_MS,
    });
    const testAccount = vi.fn(async (): Promise<AgyTestResult> => ({
      ok: true,
      model: 'gemini-4-hydrogen-low',
      ms: 700,
      reply: 'OK',
      quota: cachedOnlyWeekly,
    }));
    const h5Reset = clock.nowMs + FIVE_HOURS_MS;
    const readQuota = vi.fn(async () =>
      // 发送后第 1 次和第 2 次检测：5h 桶已出现且 resetsAt 固定在 h5Reset
      makeQuota({ at: clock.nowMs, h5ResetsAt: h5Reset, h5Percent: 1, weeklyPercent: 0, weeklyResetsAt: clock.nowMs + SEVEN_DAYS_MS }),
    );
    const scheduler = new AgyResetProbeScheduler({
      testAccount,
      readQuota,
      getCachedQuota: () => cachedOnlyWeekly,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    scheduler.setEnabled('acc-switch', true);
    await clock.flushMicrotasks();
    expect(testAccount).toHaveBeenCalledTimes(1);
    expect(scheduler.statusOf('acc-switch').window).toBe('weekly');
    expect(scheduler.statusOf('acc-switch').state).toBe('checking');

    // 第 1 次检测：5h 桶出现 → 切换目标为 5h（与之前 weekly 基线不同窗，记新基线继续复查）
    await clock.advance(CHECK_INTERVAL_MS);
    expect(scheduler.statusOf('acc-switch').window).toBe('5h');
    expect(scheduler.statusOf('acc-switch').state).toBe('checking');
    expect(scheduler.statusOf('acc-switch').checks).toBe(1);

    // 第 2 次检测：5h 桶与第 1 次读数一致 → 确认已固定，按 5h resetsAt + 10s 排下一轮
    await clock.advance(CHECK_INTERVAL_MS);
    expect(scheduler.statusOf('acc-switch').window).toBe('5h');
    expect(scheduler.statusOf('acc-switch').state).toBe('waiting');
    expect(scheduler.statusOf('acc-switch').nextAt).toBe(h5Reset + AFTER_RESET_DELAY_MS);
    scheduler.dispose();
  });

  it('weekly 目标连续 3 次未固定时告警文案为「周窗口未固定」', async () => {
    const clock = new FakeClock(2_900_000_000);
    const cached = makeQuota({ at: clock.nowMs, include5h: false, weeklyPercent: 0, weeklyResetsAt: clock.nowMs + SEVEN_DAYS_MS });
    const scheduler = new AgyResetProbeScheduler({
      testAccount: async () => ({ ok: true, model: 'gemini-4-hydrogen-low', ms: 500, quota: cached }),
      readQuota: async () => makeQuota({ at: clock.nowMs, include5h: false, weeklyPercent: 0, weeklyResetsAt: clock.nowMs + SEVEN_DAYS_MS }),
      getCachedQuota: () => cached,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    scheduler.setEnabled('starter-warn', true);
    await clock.flushMicrotasks();
    await clock.advance(CHECK_INTERVAL_MS * 3);
    const st = scheduler.statusOf('starter-warn');
    expect(st.state).toBe('warn');
    expect(st.window).toBe('weekly');
    expect(st.warning).toBe(unfixedWarning('weekly'));
    scheduler.dispose();
  });

  it('testAccount 失败进入告警状态并停止调度', async () => {
    const clock = new FakeClock(3_000_000_000);
    const testAccount = vi.fn(async (): Promise<AgyTestResult> => ({
      ok: false,
      model: 'gemini-4-hydrogen-low',
      ms: 500,
      error: 'Antigravity 上游接口报错：INTERNAL (code 500)',
    }));
    const readQuota = vi.fn(async () => null);
    const scheduler = new AgyResetProbeScheduler({
      testAccount,
      readQuota,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    scheduler.setEnabled('acc1', true);
    await clock.flushMicrotasks();
    const st = scheduler.statusOf('acc1');
    expect(st?.enabled).toBe(true);
    expect(st?.state).toBe('warn');
    expect(st?.warning).toContain('INTERNAL');
    expect(st?.lastTest?.ok).toBe(false);
    expect(clock.pendingCount).toBe(0);
    scheduler.dispose();
  });

  it('Gemini weekly percent >= 100 时不发请求，等到 weekly resetsAt 再重新评估', async () => {
    const clock = new FakeClock(4_000_000_000);
    const weeklyReset = clock.nowMs + 2 * 60 * 60_000;
    let cachedQuota: AgyQuota | null = makeQuota({
      at: clock.nowMs,
      include5h: false,
      weeklyPercent: 100,
      weeklyResetsAt: weeklyReset,
    });
    const testAccount = vi.fn(async (): Promise<AgyTestResult> => ({
      ok: true,
      model: 'gemini-4-hydrogen-low',
      ms: 600,
      quota: makeQuota({ at: clock.nowMs, h5ResetsAt: clock.nowMs + FIVE_HOURS_MS }),
    }));
    const readQuota = vi.fn(async () => cachedQuota);
    const scheduler = new AgyResetProbeScheduler({
      testAccount,
      readQuota,
      getCachedQuota: () => cachedQuota,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    scheduler.setEnabled('acc1', true);
    await clock.flushMicrotasks();
    expect(testAccount).not.toHaveBeenCalled();
    expect(scheduler.statusOf('acc1')?.state).toBe('waiting');
    expect(scheduler.statusOf('acc1')?.nextAt).toBe(weeklyReset);

    // 推进到 weeklyReset 前 1 分钟：仍不发
    await clock.advance(2 * 60 * 60_000 - 60_000);
    expect(testAccount).not.toHaveBeenCalled();

    // 到达 weeklyReset 后 weekly 已重置为 0% → 触发发送
    cachedQuota = makeQuota({ at: weeklyReset, include5h: false, weeklyPercent: 0, weeklyResetsAt: weeklyReset + 7 * 86_400_000 });
    await clock.advance(60_000);
    expect(testAccount).toHaveBeenCalledTimes(1);
    scheduler.dispose();
  });

  it('runNow：开关关闭时完成一轮后回 idle 且保留 lastRun（固定成功与失败/未固定）', async () => {
    const clock = new FakeClock(4_500_000_000);
    const fixedReset = clock.nowMs + FIVE_HOURS_MS;
    const testAccount = vi.fn(async (): Promise<AgyTestResult> => ({
      ok: true,
      model: 'gemini-4-hydrogen-low',
      ms: 600,
      reply: 'OK',
      quota: makeQuota({ at: clock.nowMs, h5ResetsAt: fixedReset, h5Percent: 1 }),
    }));
    const readQuota = vi.fn(async (): Promise<AgyQuota | null> =>
      makeQuota({ at: clock.nowMs, h5ResetsAt: fixedReset + 3_000, h5Percent: 1 }),
    );
    const scheduler = new AgyResetProbeScheduler({
      testAccount,
      readQuota,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    const st0 = scheduler.runNow('manual-off');
    expect(st0.enabled).toBe(false);
    expect(st0.state).toBe('sending');

    await clock.flushMicrotasks();
    expect(testAccount).toHaveBeenCalledTimes(1);
    expect(scheduler.statusOf('manual-off').state).toBe('checking');
    expect(scheduler.statusOf('manual-off').checks).toBe(0);

    await clock.advance(CHECK_INTERVAL_MS);
    expect(readQuota).toHaveBeenCalledTimes(1);
    const stDone = scheduler.statusOf('manual-off');
    expect(stDone.enabled).toBe(false);
    expect(stDone.state).toBe('idle');
    expect(stDone.nextAt).toBeUndefined();
    expect(stDone.lastRun).toEqual({
      at: clock.nowMs,
      ok: true,
      window: '5h',
      resetsAt: fixedReset + 3_000,
    });
    expect(clock.pendingCount).toBe(0);

    // 3 次未固定：开关关闭时回 idle 且保留 lastRun 失败原因
    readQuota.mockImplementation(async () => makeQuota({ at: clock.nowMs, h5ResetsAt: clock.nowMs + FIVE_HOURS_MS }));
    scheduler.runNow('manual-off');
    await clock.flushMicrotasks();
    await clock.advance(CHECK_INTERVAL_MS * 3);
    const stUnfixed = scheduler.statusOf('manual-off');
    expect(stUnfixed.state).toBe('idle');
    expect(stUnfixed.warning).toBeUndefined();
    expect(stUnfixed.lastRun).toEqual({
      at: clock.nowMs,
      ok: false,
      window: '5h',
      error: UNFIXED_WARNING,
    });
    expect(clock.pendingCount).toBe(0);
    scheduler.dispose();
  });

  it('runNow：进行中（sending / checking）重复调用直接返回当前状态，不重复发送', async () => {
    const clock = new FakeClock(4_600_000_000);
    let resolveTest!: (r: AgyTestResult) => void;
    const testAccount = vi.fn(() => new Promise<AgyTestResult>((r) => { resolveTest = r; }));
    const fixedReset = clock.nowMs + FIVE_HOURS_MS;
    const readQuota = vi.fn(async () => makeQuota({ at: clock.nowMs, h5ResetsAt: fixedReset }));
    const scheduler = new AgyResetProbeScheduler({
      testAccount,
      readQuota,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    const s1 = scheduler.runNow('dup');
    expect(s1.state).toBe('sending');
    const s2 = scheduler.runNow('dup');
    expect(s2.state).toBe('sending');
    expect(testAccount).toHaveBeenCalledTimes(1);

    resolveTest({
      ok: true,
      model: 'gemini-4-hydrogen-low',
      ms: 500,
      quota: makeQuota({ at: clock.nowMs, h5ResetsAt: fixedReset }),
    });
    await clock.flushMicrotasks();
    expect(scheduler.statusOf('dup').state).toBe('checking');

    // checking 期间重复调用也不重复发送
    const s3 = scheduler.runNow('dup');
    expect(s3.state).toBe('checking');
    expect(testAccount).toHaveBeenCalledTimes(1);
    scheduler.dispose();
  });

  it('runNow：开关开启时固定成功后记录 lastRun 并按新 resetsAt + 10s 排下一轮', async () => {
    const clock = new FakeClock(4_700_000_000);
    const oldFixed = clock.nowMs + FIVE_HOURS_MS - 10 * 60_000;
    const newFixed = clock.nowMs + FIVE_HOURS_MS;
    const cached = makeQuota({ at: clock.nowMs, h5ResetsAt: oldFixed, h5Percent: 10 });
    const testAccount = vi.fn(async (): Promise<AgyTestResult> => ({
      ok: true,
      model: 'gemini-4-hydrogen-low',
      ms: 700,
      quota: makeQuota({ at: clock.nowMs, h5ResetsAt: newFixed, h5Percent: 1 }),
    }));
    const readQuota = vi.fn(async () => makeQuota({ at: clock.nowMs, h5ResetsAt: newFixed, h5Percent: 1 }));
    const scheduler = new AgyResetProbeScheduler({
      testAccount,
      readQuota,
      getCachedQuota: () => cached,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    scheduler.setEnabled('on-acc', true);
    await clock.flushMicrotasks();
    expect(scheduler.statusOf('on-acc').state).toBe('waiting');
    expect(testAccount).not.toHaveBeenCalled();

    // 手动触发立即探测
    const st = scheduler.runNow('on-acc');
    expect(st.state).toBe('sending');
    await clock.flushMicrotasks();
    expect(testAccount).toHaveBeenCalledTimes(1);

    await clock.advance(CHECK_INTERVAL_MS);
    const after = scheduler.statusOf('on-acc');
    expect(after.enabled).toBe(true);
    expect(after.state).toBe('waiting');
    expect(after.nextAt).toBe(newFixed + AFTER_RESET_DELAY_MS);
    expect(after.lastRun).toEqual({
      at: clock.nowMs,
      ok: true,
      window: '5h',
      resetsAt: newFixed,
    });
    scheduler.dispose();
  });

  it('runNow 期间关闭开关不打断本轮手动检测，完成后回 idle 并保留 lastRun', async () => {
    const clock = new FakeClock(4_800_000_000);
    const oldFixed = clock.nowMs + FIVE_HOURS_MS - 10 * 60_000;
    const newFixed = clock.nowMs + FIVE_HOURS_MS;
    const cached = makeQuota({ at: clock.nowMs, h5ResetsAt: oldFixed, h5Percent: 10 });
    let resolveTest!: (r: AgyTestResult) => void;
    const testAccount = vi.fn(() => new Promise<AgyTestResult>((r) => { resolveTest = r; }));
    const readQuota = vi.fn(async () => makeQuota({ at: clock.nowMs, h5ResetsAt: newFixed, h5Percent: 1 }));
    const scheduler = new AgyResetProbeScheduler({
      testAccount,
      readQuota,
      getCachedQuota: () => cached,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    scheduler.setEnabled('toggle-acc', true);
    await clock.flushMicrotasks();
    scheduler.runNow('toggle-acc');
    expect(scheduler.statusOf('toggle-acc').state).toBe('sending');

    // sending 期间关闭开关：不应打断
    scheduler.setEnabled('toggle-acc', false);
    expect(scheduler.statusOf('toggle-acc').enabled).toBe(false);
    expect(scheduler.statusOf('toggle-acc').state).toBe('sending');

    resolveTest({
      ok: true,
      model: 'gemini-4-hydrogen-low',
      ms: 500,
      quota: makeQuota({ at: clock.nowMs, h5ResetsAt: newFixed, h5Percent: 1 }),
    });
    await clock.flushMicrotasks();
    expect(scheduler.statusOf('toggle-acc').state).toBe('checking');

    // checking 期间再次开关也不应打断
    scheduler.setEnabled('toggle-acc', true);
    scheduler.setEnabled('toggle-acc', false);
    expect(scheduler.statusOf('toggle-acc').state).toBe('checking');

    await clock.advance(CHECK_INTERVAL_MS);
    expect(readQuota).toHaveBeenCalledTimes(1);
    const done = scheduler.statusOf('toggle-acc');
    expect(done.enabled).toBe(false);
    expect(done.state).toBe('idle');
    expect(done.lastRun).toEqual({
      at: clock.nowMs,
      ok: true,
      window: '5h',
      resetsAt: newFixed,
    });
    expect(clock.pendingCount).toBe(0);
    scheduler.dispose();
  });
});

// ───────────── AgyAccounts.testAccount & HTTP 路由 ─────────────

class FakeAcpProc extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  pid: number | undefined = undefined;
  killed = false;
  received: Record<string, unknown>[] = [];

  constructor(private readonly opts: {
    sid?: string;
    dir?: string;
    reply?: string;
    hang?: boolean;
    promptError?: string;
  } = {}) {
    super();
    let buf = '';
    this.stdin.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
        this.received.push(msg);
        if (this.opts.hang && msg.method === 'session/prompt') continue;
        this.respond(msg);
      }
    });
  }

  private respond(msg: { id?: number; method?: string }) {
    const sid = this.opts.sid ?? '11111111-2222-3333-4444-555555555555';
    if (msg.method === 'initialize') {
      this.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
    } else if (msg.method === 'session/new') {
      if (this.opts.dir) {
        fs.mkdirSync(path.join(this.opts.dir, 'conversations'), { recursive: true });
        fs.writeFileSync(path.join(this.opts.dir, 'conversations', `${sid}.db`), 'tmp');
        fs.mkdirSync(path.join(this.opts.dir, 'brain', sid), { recursive: true });
        fs.writeFileSync(path.join(this.opts.dir, 'brain', sid, 'x.txt'), 'tmp');
      }
      this.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: sid,
          _meta: { antigravity: { tier: { name: 'Google AI Pro' } } },
          models: {
            currentModelId: 'claude-opus-5-5',
            availableModels: [
              { modelId: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
              { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
              { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
              { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
            ],
          },
        },
      }) + '\n');
    } else if (msg.method === 'session/set_model') {
      this.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
    } else if (msg.method === 'session/prompt') {
      if (this.opts.promptError) {
        this.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: this.opts.promptError } }) + '\n');
        return;
      }
      const reply = this.opts.reply ?? 'OK';
      this.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
        },
      }) + '\n');
      this.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n');
    }
  }

  kill() {
    this.killed = true;
    if (this.exitCode === null) {
      this.exitCode = 0;
      this.emit('close', 0);
    }
    return true;
  }
}

describe('AgyAccounts.testAccount 与 HTTP 路由', () => {
  let tmp: string;
  let agyRoot: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-agy-test-'));
    agyRoot = path.join(tmp, 'agy-accounts');
    for (const k of ['COSYEE_HOME', 'COSYEE_AGY_ACCOUNTS_DIR']) saved[k] = process.env[k];
    process.env.COSYEE_HOME = path.join(tmp, 'home');
    process.env.COSYEE_AGY_ACCOUNTS_DIR = agyRoot;
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function createAcc(store: StateStore, id: string): string {
    const dir = path.join(agyRoot, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: `${id}@example.com` }));
    store.state.agyAccounts.list.push({ id, label: id, dir, createdAt: 1 });
    store.save();
    return dir;
  }

  it('testAccount：选最便宜低强度模型、发固定问候、截断回复、回读额度更新缓存、杀进程并清理会话残留、允许 disabled 与并发去重', async () => {
    const store = new StateStore(path.join(tmp, 'state.json'));
    const dir = createAcc(store, 'acc001');
    store.setAccountDisabled('agy', 'acc001', true);

    const procs: FakeAcpProc[] = [];
    const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const longReply = 'OK ' + 'x'.repeat(250);
    const quota = makeQuota({ at: 1_700_000_000_000, h5ResetsAt: 1_700_010_000_000, h5Percent: 12 });

    const agy = new AgyAccounts({
      store,
      resolveAgy: () => '/fake/agy',
      probeStatus: async (): Promise<AgyStatus> => ({ email: 'acc001@example.com', quota }),
      spawnProbe: () => {
        const p = new FakeAcpProc({ sid, dir, reply: longReply });
        procs.push(p);
        return p as unknown as ChildProcess;
      },
    });

    // 并发调用两次应去重为 1 个进程
    const [r1, r2] = await Promise.all([agy.testAccount('acc001'), agy.testAccount('acc001')]);
    expect(procs).toHaveLength(1);
    expect(r1).toEqual(r2);
    expect(r1.ok).toBe(true);
    expect(r1.model).toBe('gemini-4-hydrogen-low');
    expect(r1.reply?.length).toBe(200);
    expect(r1.quota?.groups[0]?.buckets[0]?.percent).toBe(12);
    expect(procs[0]!.killed).toBe(true);

    // 校验发出的 set_model 与 prompt
    const setModelMsg = procs[0]!.received.find((m) => m.method === 'session/set_model');
    expect(setModelMsg?.params).toEqual({ sessionId: sid, modelId: 'gemini-4-hydrogen-low' });
    const promptMsg = procs[0]!.received.find((m) => m.method === 'session/prompt');
    expect(promptMsg?.params).toEqual({ sessionId: sid, prompt: [{ type: 'text', text: AGY_TEST_PROMPT }] });

    // 缓存已更新
    expect(agy.list({ probe: false }).list[0]?.quota?.groups[0]?.buckets[0]?.percent).toBe(12);

    // 会话垃圾已清理
    await agy.waitCleanups();
    expect(fs.existsSync(path.join(dir, 'conversations', `${sid}.db`))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'brain', sid))).toBe(false);
    agy.dispose();
  });

  it('testAccount：回复里含上游报错（额度耗尽 / 404）算失败，超时返回失败并杀进程', async () => {
    const store = new StateStore(path.join(tmp, 'state.json'));
    const dir = createAcc(store, 'acc002');

    let mode: 'quota' | 'timeout' = 'quota';
    let lastProc: FakeAcpProc | null = null;
    const agy = new AgyAccounts({
      store,
      resolveAgy: () => '/fake/agy',
      testTimeoutMs: 60,
      probeStatus: async () => ({ email: null, quota: null }),
      spawnProbe: () => {
        lastProc = new FakeAcpProc({
          dir,
          reply: mode === 'quota' ? '⚠ Individual quota reached. Resets in 2h10m.' : undefined,
          hang: mode === 'timeout',
        });
        return lastProc as unknown as ChildProcess;
      },
    });

    const rQuota = await agy.testAccount('acc002');
    expect(rQuota.ok).toBe(false);
    expect(rQuota.error).toContain('额度已用完');
    expect(lastProc!.killed).toBe(true);

    mode = 'timeout';
    const rTimeout = await agy.testAccount('acc002');
    expect(rTimeout.ok).toBe(false);
    expect(rTimeout.error).toContain('超时');
    expect(lastProc!.killed).toBe(true);
    await agy.waitCleanups();
    agy.dispose();
  });

  it('HTTP 路由：POST /api/agy-accounts/test 与 /api/agy-accounts/reset-probe 正常与错误校验、开关持久化', async () => {
    const store = new StateStore(path.join(tmp, 'state.json'));
    const dir = createAcc(store, 'acc003');
    const clock = new FakeClock(5_000_000_000);
    const fixedReset = clock.nowMs + FIVE_HOURS_MS - 10 * 60_000;
    const currentQuota = () => makeQuota({ at: clock.nowMs, h5ResetsAt: fixedReset, h5Percent: 5 });

    const agy = new AgyAccounts({
      store,
      resolveAgy: () => '/fake/agy',
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      probeStatus: async () => ({ email: 'acc003@example.com', quota: currentQuota() }),
      spawnProbe: () => new FakeAcpProc({ dir, reply: 'OK' }) as unknown as ChildProcess,
    });

    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.0.0',
      webDist: null,
      workspaces: new Workspaces(store),
      sessions: {} as never,
      manager: { runningCount: () => 0 } as never,
      account: { get: async () => null },
      usage: { get: async () => null },
      store,
      previews: {} as never,
      pins: {} as never,
      trash: {} as never,
      pricing: { table: () => ({}) as never },
      agyAccounts: agy,
      authToken: 'tok-test',
    });
    const server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => {
      port = (server.address() as AddressInfo).port;
      r();
    }));

    const reqJson = (method: string, urlPath: string, body?: unknown) =>
      new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
        const payload = body !== undefined ? JSON.stringify(body) : undefined;
        const r = http.request(
          {
            host: '127.0.0.1',
            port,
            path: urlPath,
            method,
            headers: {
              'x-cosyee-token': 'tok-test',
              ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
            },
          },
          (res) => {
            let raw = '';
            res.on('data', (c) => (raw += c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(raw || '{}') }));
          },
        );
        r.on('error', reject);
        if (payload) r.write(payload);
        r.end();
      });

    try {
      // 400 / 404 参数校验
      expect((await reqJson('POST', '/api/agy-accounts/test', {})).status).toBe(400);
      expect((await reqJson('POST', '/api/agy-accounts/test', { id: 'nope' })).status).toBe(404);
      expect((await reqJson('POST', '/api/agy-accounts/reset-probe', { id: 'acc003', enabled: 'yes' })).status).toBe(400);
      expect((await reqJson('POST', '/api/agy-accounts/reset-probe', { id: 'nope', enabled: true })).status).toBe(404);
      expect((await reqJson('POST', '/api/agy-accounts/reset-probe/run', {})).status).toBe(400);
      expect((await reqJson('POST', '/api/agy-accounts/reset-probe/run', { id: 'nope' })).status).toBe(404);

      // 立即手动探测：不依赖开关、不等 3 分钟检测完，立刻返回 sending 状态
      const runRes = await reqJson('POST', '/api/agy-accounts/reset-probe/run', { id: 'acc003' });
      expect(runRes.status).toBe(200);
      expect(runRes.json.enabled).toBe(false);
      expect(runRes.json.state).toBe('sending');
      // 等待 FakeAcpProc 的 stdin/stdout 流完成 testAccount，进入 checking
      for (let i = 0; i < 20 && agy.list({ probe: false }).list[0]?.resetProbe?.state === 'sending'; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(agy.list({ probe: false }).list[0]?.resetProbe?.state).toBe('checking');
      await clock.advance(CHECK_INTERVAL_MS);
      for (let i = 0; i < 20 && agy.list({ probe: false }).list[0]?.resetProbe?.state === 'checking'; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(agy.list({ probe: false }).list[0]?.resetProbe?.state).toBe('idle');
      expect(agy.list({ probe: false }).list[0]?.resetProbe?.lastRun?.ok).toBe(true);

      // 正常测试连通性
      const testRes = await reqJson('POST', '/api/agy-accounts/test', { id: 'acc003' });
      expect(testRes.status).toBe(200);
      expect(testRes.json.ok).toBe(true);
      expect(testRes.json.model).toBe('gemini-4-hydrogen-low');

      // 开启重置探测并验证持久化文件与返回列表
      const rpRes = await reqJson('POST', '/api/agy-accounts/reset-probe', { id: 'acc003', enabled: true });
      expect(rpRes.status).toBe(200);
      await clock.flushMicrotasks();
      expect(fs.existsSync(path.join(dir, 'cosyee-reset-probe.json'))).toBe(true);
      const listAfter = agy.list({ probe: false });
      expect(listAfter.list[0]?.resetProbe?.enabled).toBe(true);
      expect(listAfter.list[0]?.resetProbe?.state).toBe('waiting');

      // 模拟进程重启：新实例 init() 自动恢复重置探测调度
      agy.dispose();
      const agy2 = new AgyAccounts({
        store,
        resolveAgy: () => '/fake/agy',
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        probeStatus: async () => ({ email: 'acc003@example.com', quota: currentQuota() }),
        spawnProbe: () => new FakeAcpProc({ dir, reply: 'OK' }) as unknown as ChildProcess,
      });
      agy2.init();
      await clock.flushMicrotasks();
      expect(agy2.list({ probe: false }).list[0]?.resetProbe?.enabled).toBe(true);
      agy2.dispose();
    } finally {
      await agy.waitCleanups();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
