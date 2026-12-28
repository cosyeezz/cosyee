// Antigravity（agy）连通性测试与 5h 重置探测单元测试：
// - pickAgyTestModel 模型选择纯函数
// - AgyResetProbeScheduler 假时钟调度（到点发送、每分钟检测、首次固定排下一轮、3 次未固定告警、失败告警、weekly 用尽不发、手动测试恢复）
// - AgyAccounts.testAccount（假引擎：成功/截断/缓存更新/清理、disabled 允许、并发去重、上游报错、超时）
// - 重置探测开关持久化与重启恢复
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgyTestResult } from './accounts/agy-reset-probe.js';
import type { AgyQuota, PriceTable } from '@cosyee/shared';
import { AccountCollector } from './accounts/account-collector.js';
import { AgyAccounts } from './accounts/agy.js';
import * as proxy from './proxy/runtime.js';
import { accountUseCount, acquireAccountUse } from './accounts/account-purge.js';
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
import { responseError } from './engine/adapters/agy/protocol.js';
import { Scheduler } from './scheduler/engine.js';
import { runAccountTest } from './engine/host/oneshotRunner.js';
import type { TranslateRun } from './translate/engine.js';
import { StateStore } from './workspaces.js';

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
  it('包装透传目标及原代次，换代后丢弃迟到测试，下一轮绑定新代次', async () => {
    const clock = new FakeClock();
    let generation = 4;
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const testAccount = vi.fn(async (): Promise<AgyTestResult> => {
      await gate;
      return { ok: true, model: 'test', ms: 1, quota: null };
    });
    const readQuota = vi.fn(async () => null);
    const onChanged = vi.fn();
    const scheduler = new AgyResetProbeScheduler({
      testAccount, readQuota, onChanged, generationOf: id => id === 'acc1' ? generation : undefined,
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    try {
      scheduler.setEnabled('missing', true);
      expect(scheduler.runNow('missing').state).toBe('idle');
      expect(testAccount).not.toHaveBeenCalled();
      expect(readQuota).not.toHaveBeenCalled();
      expect(onChanged).not.toHaveBeenCalled();

      expect(scheduler.runNow('acc1').state).toBe('sending');
      expect(onChanged.mock.calls).toEqual([['acc1', 4]]);
      generation++;
      resume();
      await clock.flushMicrotasks();
      expect(scheduler.statusOf('acc1', true)).toEqual({ enabled: true, state: 'idle', window: '5h' });
      expect(clock.pendingCount).toBe(0);
      expect(onChanged).toHaveBeenCalledTimes(1);

      scheduler.runNow('acc1');
      await clock.flushMicrotasks();
      expect(scheduler.statusOf('acc1').state).toBe('checking');
      expect(onChanged.mock.calls).toEqual([['acc1', 4], ['acc1', 5], ['acc1', 5]]);
      expect(testAccount).toHaveBeenCalledTimes(2);
    } finally { resume(); scheduler.dispose(); }
  });

  it('未注入代次时兼容无参回调，读取持久开关不创建调度', () => {
    const onChanged = vi.fn(() => {});
    const testAccount = vi.fn(async (): Promise<AgyTestResult> => ({ ok: true, model: 'test', ms: 1, quota: null }));
    const readQuota = vi.fn(async () => null);
    const scheduler = new AgyResetProbeScheduler({ testAccount, readQuota, onChanged });
    try {
      expect(scheduler.statusOf('acc1', true)).toEqual({ enabled: true, state: 'idle', window: '5h' });
      expect(scheduler.statusOf('acc1').enabled).toBe(false);
      expect(onChanged).not.toHaveBeenCalled();
      expect(testAccount).not.toHaveBeenCalled();
      expect(readQuota).not.toHaveBeenCalled();
      scheduler.setEnabled('acc1', false);
      expect(onChanged).toHaveBeenCalledTimes(1);
    } finally { scheduler.dispose(); }
  });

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

// ───────────── AgyAccounts.testAccount ─────────────

async function successfulTest() {
  return { ok: true, model: 'gemini-4-hydrogen-low', reply: 'OK', ms: 10 };
}

// 只替换运行器，截断、错误归类、超时与释放走真实的一次性测试入口。
function fakeEngine(run: (request: TranslateRun) => Promise<{ text: string }>) {
  const dispose = vi.fn();
  const create = vi.fn(() => ({ oneShot: true, ready: Promise.resolve(), exited: new Promise<string>(() => {}), run, dispose }));
  const runTest = vi.fn((id: string, timeoutMs: number) => runAccountTest({
    namespaceOf: () => null,
    vmUse: { acquire: async () => ({ release() {} }) },
    factory: () => ({ create }),
    models: async () => ['gemini-4-neon-high', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-low']
      .map(id => ({ id, label: id, efforts: [] })),
  }, {
    type: 'agy', id, timeoutMs, prompt: AGY_TEST_PROMPT,
    pickModel: list => ({ model: pickAgyTestModel(list.map(m => ({ id: m.id, name: m.label })), null) }),
  }));
  return { runTest, create, dispose };
}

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
        },
      }) + '\n');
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

describe('AgyAccounts.testAccount', () => {
  let tmp: string;
  let agyRoot: string;
  let store: StateStore;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-agy-test-'));
    agyRoot = path.join(tmp, 'agy-accounts');
    for (const k of ['COSYEE_HOME', 'COSYEE_AGY_ACCOUNTS_DIR']) saved[k] = process.env[k];
    process.env.COSYEE_HOME = path.join(tmp, 'home');
    process.env.COSYEE_AGY_ACCOUNTS_DIR = agyRoot;
  });

  afterEach(() => {
    store?.closeAccounts();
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
    store.accountDb.write([{ op: 'add', directoryPlace: 'host', family: 'agy', account: { id, label: id, dir, createdAt: 1 } }]);
    return dir;
  }

  it('模拟登录仅成功后登记，判重和重登保留原 ID、默认指针及历史，取消不换代', async () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const db = store.accountDb;
    let proc: FakeAcpProc;
    let loginDir: string;
    const agy = new AgyAccounts({
      store, resolveAgy: () => '/fake/agy',
      spawnLogin: (_path, args) => {
        loginDir = path.join(agyRoot, args[args.indexOf('--app-data-dir') + 1]!);
        proc = new FakeAcpProc();
        return proc as unknown as ChildProcess;
      },
    });
    const finish = (target?: string) => {
      fs.writeFileSync(path.join(loginDir, 'antigravity-oauth-token'), JSON.stringify({
        id_token_email: 'login@example.com', access_token: target ?? 'test-secret',
      }));
      proc.exitCode = 0;
      proc.emit('close', 0);
    };
    const { loginFacade } = await import('./accounts/managerLoginTestHelper.js');
    const h = loginFacade('agy', agy, db);
    const launch = async (accountId?: string) => {
      const previous = proc;
      const flow = h.start({ accountId });
      await vi.waitFor(() => expect(proc).not.toBe(previous));
      return flow;
    };
    const added = await launch();
    expect(store.state.agyAccounts.list).toEqual([]);
    finish();
    const id = (await h.wait(added, 'done')).accountId!;
    const key = { family: 'agy', id } as const;
    const row = db.get(key)!;
    expect(row.observation?.login.status).toBe('loggedIn');
    expect(store.state.agyAccounts.active).toBe(id);
    expect(JSON.stringify(row.observation)).not.toContain('test-secret');
    const history = path.join(row.dir!, 'history');
    fs.writeFileSync(history, 'keep');
    const again = await launch(id);
    expect(agy.isLoggingIn(id)).toBe(true);
    await expect(agy.remove(id, { force: true })).rejects.toMatchObject({ status: 409 });
    finish('changed-secret');
    expect((await h.wait(again, 'done')).accountId).toBe(id);
    expect(db.get(key)?.generation).toBe(row.generation + 1);
    expect(store.state.agyAccounts.active).toBe(id);
    expect(fs.readFileSync(history, 'utf8')).toBe('keep');
    expect(db.write([{ op: 'observe', key, generation: row.generation, value: { at: Date.now() + 1, plan: 'late' } }])).toBeNull();
    const duplicate = await launch();
    finish();
    expect((await h.wait(duplicate, 'failed')).error).toContain('已经添加过');
    expect(store.state.agyAccounts.list).toHaveLength(1);
    const cancelled = await launch(id);
    const closing = h.facade.cancelLogin(cancelled);
    proc!.kill();
    expect((await closing).status).toBe('failed');
    await h.facade.dispose();
    expect(db.get(key)?.generation).toBe(row.generation + 1);
    agy.dispose();
  });

  it.each([false, true])('连通性测试中及返回后引擎尚未释放占用时禁止移除，停用状态 %s', async disabled => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const key = { family: 'agy', id: 'acc009' } as const;
    createAcc(store, key.id);
    if (disabled) store.setAccountDisabled('agy', key.id, true);
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    let draining = false;
    const occupied = (id: string) => id === key.id && draining;
    const runTest = vi.fn(async () => { await gate; draining = true; return successfulTest(); });
    const collect = vi.fn(async () => false);
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy', runTest, occupied });
    agy.bindQuotaRunner(collect);
    const peerStore = new StateStore(path.join(tmp, 'state.json'));
    const peer = new AgyAccounts({ store: peerStore, resolveAgy: () => null, occupied });
    try {
      if (disabled) expect(acquireAccountUse(peerStore.accountDb, key, 'collection')).toBeNull();
      const pending = agy.testAccount(key.id);
      expect(runTest).toHaveBeenCalledWith(key.id, 60_000, undefined);
      expect(collect).not.toHaveBeenCalled();
      expect(accountUseCount(store.accountDb, key, 'operation')).toBe(1);
      expect(accountUseCount(peerStore.accountDb, key, 'operation')).toBe(1);
      await expect(peer.remove(key.id, { force: true })).rejects.toMatchObject({ status: 409 });
      expect(store.accountDb.get(key)?.removedAt).toBeNull();
      await expect(agy.remove(key.id, { force: true })).rejects.toMatchObject({ status: 409 });
      resume();
      expect(await pending).toMatchObject({ ok: true, reply: 'OK' });
      if (disabled) expect(collect).not.toHaveBeenCalled();
      else expect(collect).toHaveBeenCalledWith(key.id, store.accountDb.get(key)!.generation, false, expect.any(Function));
      await agy.waitCleanups();
      expect(accountUseCount(store.accountDb, key)).toBe(0);
      await expect(peer.remove(key.id, { force: true })).rejects.toMatchObject({ status: 409 });
      await expect(agy.remove(key.id, { force: true })).rejects.toMatchObject({ status: 409 });
      expect(store.accountDb.get(key)?.removedAt).toBeNull();
      draining = false;
      await agy.remove(key.id);
      expect(store.accountDb.get(key)?.removedAt).toBeTypeOf('number');
    } finally {
      resume();
      peer.dispose();
      peerStore.closeAccounts();
      agy.dispose();
      await agy.waitCleanups();
    }
  });

  it('手动诊断等待额度时原址换号，丢弃迟到结果并释放占用', async () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const key = { family: 'agy', id: 'acc010' } as const;
    const dir = createAcc(store, key.id);
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const collect = vi.fn(async () => { await gate; return true; });
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy', runTest: successfulTest });
    agy.bindQuotaRunner(collect);
    const db = store.accountDb;
    const revision = db.revision;
    try {
      const pending = agy.testAccount(key.id);
      await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(1));
      expect(accountUseCount(db, key, 'operation')).toBe(1);
      fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'other@example.com' }));
      resume();
      expect(await pending).toMatchObject({ ok: false, error: '测试已失效' });
      await agy.waitCleanups();
      expect(accountUseCount(db, key)).toBe(0);
      expect(db.revision).toBe(revision);
      expect(db.get(key)?.observation).toBeUndefined();
      const entry = agy.list({ probe: false }).list[0]!;
      expect(entry).not.toHaveProperty('quota');
      expect(entry.resetProbe?.lastTest).toBeUndefined();
    } finally {
      resume();
      agy.dispose();
      await agy.waitCleanups();
    }
  });

  it('列表每行只读一次凭据和账号，同大小同时间替换及退出都隐藏额度', () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const key = { family: 'agy', id: 'list001' } as const;
    const file = path.join(createAcc(store, key.id), 'antigravity-oauth-token');
    const db = store.accountDb;
    db.write([{ op: 'observe', key, generation: db.get(key)!.generation, value: {
      at: 100, login: { status: 'loggedIn' }, email: 'list001@example.com', quota: makeQuota({ at: 100 }),
    } }]);
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy' });
    const probe = vi.spyOn(agy['resetProbe'], 'statusOf');
    const list = () => {
      expect(agy.list({ probe: false }).list[0]).not.toHaveProperty('quota');
      return probe.mock.lastCall?.[2]?.snapshot;
    };
    fs.utimesSync(file, 100, 100);
    const read = vi.spyOn(fs, 'readFileSync');
    const get = vi.spyOn(db, 'get');
    try {
      expect(list()).toBeTruthy();
      expect(read.mock.calls.filter(([p]) => p === file)).toHaveLength(1);
      expect(get).not.toHaveBeenCalled();
      fs.writeFileSync(file, JSON.stringify({ id_token_email: 'list002@example.com' }));
      fs.utimesSync(file, 100, 100);
      expect(list()).toBeNull();
      fs.writeFileSync(file, JSON.stringify({ id_token_email: 'list001@example.com' }));
      expect(list()).toBeTruthy();
      fs.writeFileSync(file, JSON.stringify({ id_token_email: 'list001@example.com', logged_out: true }));
      expect(list()).toBeNull();
      fs.unlinkSync(file);
      expect(list()).toBeNull();
    } finally { get.mockRestore(); read.mockRestore(); agy.dispose(); }
  });

  it.each(['登记身份不同', '已退出', '停用'])('保留额度观测但%s时不展示旧额度', mode => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const key = { family: 'agy', id: 'guard01' } as const;
    createAcc(store, key.id);
    const db = store.accountDb;
    if (mode === '登记身份不同') db.write([{ op: 'patch', key, patch: { identityHash: 'a'.repeat(64) } }]);
    const generation = db.get(key)!.generation;
    db.write([{ op: 'observe', key, generation, value: { at: 100, quota: makeQuota({ at: 100 }) } }]);
    if (mode === '已退出') db.write([{ op: 'observe', key, generation, value: { at: 101, login: { status: 'loggedOut' } } }]);
    if (mode === '停用') store.setAccountDisabled('agy', key.id, true);
    expect(db.get(key)?.observation?.quota.value).toBeTruthy();
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy' });
    try { expect(agy['observedQuota'](key.id)).toBeFalsy(); } finally { agy.dispose(); }
  });

  it('同代完整采集后凭据丢失身份字段，不再展示此前身份的额度', async () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const id = 'guard02';
    const dir = createAcc(store, id);
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy', livePids: () => [42],
      probeStatus: async () => ({ email: null, quota: makeQuota({ at: Date.now() }) }) });
    try {
      expect(await agy.refreshSnapshot(id, 1, new AbortController().signal)).toBe(true);
      expect(agy['observedQuota'](id)).toBeTruthy();
      fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), '{}');
      expect(agy['observedQuota'](id)).toBeFalsy();
    } finally { agy.dispose(); }
  });

  it('原址快速交替写入等长身份，列表不能沿用上一身份的额度', () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const key = { family: 'agy', id: 'race001' } as const;
    const file = path.join(createAcc(store, key.id), 'antigravity-oauth-token');
    const db = store.accountDb;
    db.write([{ op: 'observe', key, generation: db.get(key)!.generation, value: {
      at: 100, login: { status: 'loggedIn' }, email: 'race001@example.com', quota: makeQuota({ at: 100 }),
    } }]);
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy' });
    try {
      for (let i = 0; i < 400; i++) {
        const original = i % 2 === 0;
        fs.writeFileSync(file, JSON.stringify({ id_token_email: original ? 'race001@example.com' : 'race002@example.com' }));
        expect(!!agy['observedQuota'](key.id)).toBe(original);
      }
    } finally { agy.dispose(); }
  });

  it('列表仅复用稳定凭据，近期改写、时钟回拨和未来修改时间均重读', () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const file = path.join(createAcc(store, 'stamp01'), 'antigravity-oauth-token');
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy' });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const read = vi.spyOn(fs, 'readFileSync');
    const reads = () => read.mock.calls.filter(([p]) => p === file).length;
    const list = () => agy.list({ probe: false });
    try {
      list(); list();
      expect(reads()).toBe(2);
      clock.mockReturnValue(now + 3000);
      list(); list();
      expect(reads()).toBe(3);
      clock.mockReturnValue(now - 3000);
      list();
      expect(reads()).toBe(4);
      clock.mockReturnValue(now + 3000);
      fs.utimesSync(file, now / 1000, now / 1000 + 60);
      list(); list();
      expect(reads()).toBe(6);
    } finally { read.mockRestore(); clock.mockRestore(); agy.dispose(); }
  });

  it('稳定凭据被等长同修改时间改写后不沿用旧身份，变更时间仍新时不复用，读取途中改写当次隐藏额度', () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const key = { family: 'agy', id: 'swap001' } as const;
    const file = path.join(createAcc(store, key.id), 'antigravity-oauth-token');
    const db = store.accountDb;
    db.write([{ op: 'observe', key, generation: db.get(key)!.generation, value: {
      at: 100, login: { status: 'loggedIn' }, email: 'swap001@example.com', quota: makeQuota({ at: 100 }),
    } }]);
    const save = (id: string) => {
      fs.writeFileSync(file, JSON.stringify({ id_token_email: `${id}@example.com` }));
      fs.utimesSync(file, 100, 100);
    };
    save('swap001');
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy' });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const original = fs.readFileSync;
    const read = vi.spyOn(fs, 'readFileSync');
    const reads = () => read.mock.calls.filter(([p]) => p === file).length;
    const probe = vi.spyOn(agy['resetProbe'], 'statusOf');
    const shown = () => {
      agy.list({ probe: false });
      return !!probe.mock.lastCall?.[2]?.snapshot;
    };
    try {
      // 修改时间早已过去，但变更时间就在刚才，不能算稳定。
      expect([shown(), shown(), reads()]).toEqual([true, true, 2]);
      clock.mockReturnValue(now + 60_000);
      expect([shown(), shown(), reads()]).toEqual([true, true, 3]);
      save('swap002');
      expect([shown(), reads()]).toEqual([false, 4]);
      save('swap001');
      read.mockImplementation(((target: fs.PathOrFileDescriptor, ...rest: never[]) => {
        const data = original(target, ...rest);
        if (target === file) save('swap002');
        return data;
      }) as typeof fs.readFileSync);
      expect(shown()).toBe(false);
    } finally { read.mockRestore(); clock.mockRestore(); agy.dispose(); }
  });

  it('等待代理时取消立即结束，不等代理恢复也不启动探测', async () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const dir = createAcc(store, 'abort01');
    const spawnProbe = vi.fn((): ChildProcess => { throw new Error('fake probe'); });
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy', spawnProbe });
    const previous = proxy.getProxyReadiness();
    const abort = new AbortController();
    try {
      proxy.setProxyReadiness({ state: 'connecting', since: Date.now() });
      let settled = false;
      const pending = agy.probeDir(dir, abort.signal).then(() => {}, () => {}).then(() => { settled = true; });
      await new Promise(resolve => setImmediate(resolve));
      expect(settled).toBe(false);
      abort.abort();
      await new Promise(resolve => setImmediate(resolve));
      expect(settled).toBe(true);
      proxy.setProxyReadiness(previous);
      await pending;
      expect(spawnProbe).not.toHaveBeenCalled();
    } finally { proxy.setProxyReadiness(previous); agy.dispose(); }
  });

  it('延后恢复时拒绝联网只跳过该账号，清空队列且不泄露原因', () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    for (const id of ['deny001', 'allow01']) {
      fs.writeFileSync(path.join(createAcc(store, id), 'cosyee-reset-probe.json'), '{"enabled":true}');
    }
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy', hostBlocked: id => id === 'deny001' ? 'private' : undefined });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const runner = vi.fn(async () => false);
    try {
      agy.init();
      expect(() => agy.bindQuotaRunner(runner)).not.toThrow();
      expect(agy['pendingProbes'].size).toBe(0);
      expect(store.accountDb.get({ family: 'agy', id: 'deny001' })?.observation?.resetProbe)
        .toMatchObject({ enabled: true, state: 'idle' });
      expect(runner.mock.calls).toHaveLength(1);
      expect(warn.mock.calls).toEqual([['[agy] 恢复重置探测失败']]);
      expect(store.accountDb.get({ family: 'agy', id: 'deny001' })?.observation?.resetProbe?.enabled).toBe(true);
    } finally { warn.mockRestore(); agy.dispose(); }
  });

  it('周期采集读不到存活进程的额度不另起进程', async () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const key = { family: 'agy', id: 'period01' } as const;
    createAcc(store, key.id);
    const spawnProbe = vi.fn((): ChildProcess => { throw new Error('unexpected'); });
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy', livePids: () => [42],
      probeStatus: async () => null, spawnProbe });
    try {
      expect(await agy.refreshSnapshot(key.id, store.accountDb.get(key)!.generation, new AbortController().signal)).toBe(false);
      expect(spawnProbe).not.toHaveBeenCalled();
    } finally { agy.dispose(); }
  });

  it('存活读取期间撤销联网资格，不再回退启动探测', async () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const id = 'guard03';
    createAcc(store, id);
    let blocked = false;
    const spawnProbe = vi.fn((): ChildProcess => { throw new Error('fake probe'); });
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy', livePids: () => [42], spawnProbe,
      hostBlocked: () => blocked ? 'blocked' : undefined, probeStatus: async () => { blocked = true; return null; } });
    agy.bindQuotaRunner((_id, _generation, _manual, run) => run(new AbortController().signal));
    try {
      expect(await agy['refreshQuotaNow'](id, () => true)).toBeNull();
      expect(blocked).toBe(true);
      expect(spawnProbe).not.toHaveBeenCalled();
    } finally { agy.dispose(); }
  });

  it.each([true, false])('常规采集并入复查后关闭开关，读到额度：%s，照常入库且不另起进程', async found => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const key = { family: 'agy', id: 'shared01' } as const;
    createAcc(store, key.id);
    const db = store.accountDb;
    const generation = db.get(key)!.generation;
    const quota = makeQuota({ at: Date.now() + 1 });
    let release!: () => void;
    const reading = new Promise<void>(resolve => { release = resolve; });
    const probeStatus = vi.fn(async () => { await reading; return found ? { email: null, quota } : null; });
    const spawnProbe = vi.fn((): ChildProcess => { throw new Error('fake probe'); });
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy', livePids: () => [42], probeStatus, spawnProbe });
    const scheduler = new Scheduler();
    const collector = new AccountCollector({ scheduler, get: k => db.get(k), supportsRefresh: () => true,
      refresh: (k, g, signal) => agy.refreshSnapshot(k.id, g, signal) });
    agy.bindQuotaRunner((id, g, manual, run) => collector.immediate({ family: 'agy', id }, g, manual, run));
    try {
      let alive = true;
      const reset = agy['refreshQuotaNow'](key.id, () => alive);
      await vi.waitFor(() => expect(probeStatus).toHaveBeenCalledOnce());
      const normal = collector.immediate(key, generation, false, async () => { throw new Error('应合并到进行中的读取'); });
      alive = false;
      release();
      expect(await normal).toBe(found);
      expect(await reset).toBeNull();
      expect(db.get(key)!.observation?.quota.fullAt).toBe(found ? quota.at : undefined);
      expect(probeStatus).toHaveBeenCalledOnce();
      expect(spawnProbe).not.toHaveBeenCalled();
    } finally { collector.stop(); agy.dispose(); await scheduler.shutdown({ timeoutMs: 0 }); }
  });

  it.each([true, false])('回退等待代理期间关闭开关：%s，恢复后只允许有效复查启动', async disable => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const id = 'proxy01';
    createAcc(store, id);
    const spawnProbe = vi.fn((): ChildProcess => { throw new Error('fake probe'); });
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy', livePids: () => [42],
      probeStatus: async () => null, spawnProbe, runTest: successfulTest });
    let pending!: Promise<boolean>;
    agy.bindQuotaRunner((_id, _generation, _manual, run) => pending = run(new AbortController().signal));
    const previous = proxy.getProxyReadiness();
    const wait = vi.spyOn(proxy, 'waitProxyReady');
    try {
      proxy.setProxyReadiness({ state: 'connecting', since: Date.now() });
      agy.setResetProbe(id, true);
      await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(1));
      expect(spawnProbe).not.toHaveBeenCalled();
      if (disable) agy.setResetProbe(id, false);
      proxy.setProxyReadiness(previous);
      await pending;
      expect(spawnProbe).toHaveBeenCalledTimes(disable ? 0 : 1);
    } finally { wait.mockRestore(); agy.dispose(); proxy.setProxyReadiness(previous); }
  });

  it.each(['补采返回前取消', '合并失败', '补采失败', '自己失败', '失败时取消', '新鲜命中', '已写未结束', '等待时推进', '自己执行', '自己未推进', '再次合并', '取消', '停机', '换代'] as const)('重置合并：%s', async mode => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const key = { family: 'agy', id: 'join001' } as const;
    createAcc(store, key.id);
    const db = store.accountDb;
    const generation = db.get(key)!.generation;
    const save = (at: number) => db.write([{ op: 'observe', key, generation, value: { at, quota: makeQuota({ at }) } }]);
    const now = Date.now();
    save(now - 1);
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy', now: () => now + 1,
      livePids: () => [42], probeStatus: async () => ({ email: null, quota: makeQuota({ at: now + 1 }) }) });
    let calls = 0;
    let finish!: () => void;
    const waiting = new Promise<void>(resolve => { finish = resolve; });
    let alive = true;
    agy.bindQuotaRunner(async (_id, _generation, _manual, run) => {
      calls++;
      if (mode === '自己失败') return run(AbortSignal.abort());
      if (mode === '补采失败' || mode === '失败时取消' || (mode === '合并失败' && calls === 1)) return false;
      if (mode === '自己未推进') {
        await run(AbortSignal.abort());
        return true;
      }
      if (mode === '补采返回前取消' && calls === 2) {
        save(now);
        alive = false;
        return true;
      }
      if (mode === '再次合并') return true;
      if (calls > 1 || mode === '自己执行') return run(new AbortController().signal);
      if (mode !== '新鲜命中') await waiting;
      return true;
    });
    try {
      if (mode === '已写未结束') save(now);
      const result = agy['refreshQuotaNow'](key.id, () => alive);
      if (mode === '等待时推进') save(now);
      if (mode === '取消' || mode === '失败时取消') alive = false;
      if (mode === '停机') agy.dispose();
      if (mode === '换代') db.write([{ op: 'patch', key, patch: { identityHash: 'a'.repeat(64) } }]);
      finish();
      const expected = ['合并失败', '新鲜命中', '已写未结束', '自己执行'].includes(mode) ? now + 1 : mode === '等待时推进' ? now : undefined;
      expect((await result)?.at).toBe(expected);
      expect(calls).toBe(['补采返回前取消', '合并失败', '补采失败', '新鲜命中', '已写未结束', '再次合并'].includes(mode) ? 2 : 1);
    } finally { agy.dispose(); }
  });

  it('Agy 重置回执按需读取一次，连续状态只推进重置时间，隔离同名 Codex', async () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const key = { family: 'agy', id: 'reset01' } as const;
    const other = { family: 'codex', id: key.id } as const;
    const dir = createAcc(store, key.id);
    const db = store.accountDb;
    db.write([{ op: 'add', family: other.family, account: {
      id: other.id, dir: path.join(tmp, 'other'), label: '', createdAt: 1,
    } }]);
    const clock = new FakeClock();
    const at = clock.nowMs;
    const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const proc = new FakeAcpProc({ dir, sid });
    const spawnProbe = vi.fn(() => proc as unknown as ChildProcess);
    const runTest = vi.fn(successfulTest);
    let live = true;
    const agy = new AgyAccounts({
      store, resolveAgy: () => '/fake/agy', spawnProbe, runTest, livePids: () => [42],
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
      probeStatus: async (_dir, pid) => pid === 42 && !live ? null : ({ email: null, quota: makeQuota({ at: clock.nowMs, h5ResetsAt: at + FIVE_HOURS_MS }) }),
    });
    const collected = vi.fn();
    agy.bindQuotaRunner((id, generation, manual, run) => {
      collected(id, generation, manual);
      return run(new AbortController().signal);
    });
    const list = vi.spyOn(agy, 'list');
    const snapshot = vi.spyOn(db, 'snapshot');
    try {
      const receipt = agy.setResetProbe(key.id, false);
      const revision = db.revision;
      agy.setResetProbe(key.id, false);
      expect(db.revision).toBe(revision);
      expect(agy.runResetProbe(key.id).state).toBe('sending');
      const first = db.get(key)!.observation!;
      expect(first.resetProbe?.state).toBe('sending');
      await vi.waitFor(() => expect(db.get(key)?.observation?.resetProbe?.state).toBe('checking'));
      const checking = db.get(key)!.observation!;
      expect(checking.resetProbeAt).toBe(first.resetProbeAt! + 1);
      expect(checking.resetProbe?.lastTest?.at).toBe(at);
      expect(checking.lastTest?.at).toBe(at);
      expect(checking.login.checkedAt).toBe(at);
      expect(checking.quota.fetchedAt).toBe(at);
      expect(db.get(other)?.observation).toBeUndefined();
      expect(runTest).toHaveBeenCalledTimes(1);
      expect(collected).toHaveBeenCalledWith(key.id, db.get(key)!.generation, false);
      live = false;
      expect(spawnProbe).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      expect(snapshot).not.toHaveBeenCalled();
      expect(JSON.parse(JSON.stringify(receipt)).list[0].id).toBe(key.id);
      expect(receipt.installed).toBe(true);
      expect(list).toHaveBeenCalledTimes(1);
      expect(list).toHaveBeenCalledWith({ probe: false });
      await agy.waitCleanups();
      await clock.advance(CHECK_INTERVAL_MS);
      await vi.waitFor(() => expect(db.get(key)?.observation?.resetProbe).toMatchObject({
        state: 'idle', lastRun: { ok: true },
      }));
      expect(collected.mock.calls).toEqual(Array(2).fill([key.id, db.get(key)!.generation, false]));
      expect(db.get(key)?.observation?.quota.fullAt).toBe(clock.nowMs);
      expect(spawnProbe).toHaveBeenCalledTimes(1);
      expect(proc.killed).toBe(true);
      await agy.waitCleanups();
      expect(fs.existsSync(path.join(dir, 'conversations', `${sid}.db`))).toBe(false);
      expect(fs.existsSync(path.join(dir, 'brain', sid))).toBe(false);
    } finally { agy.dispose(); await agy.waitCleanups(); }
  });

  it('Agy 重复开启不重发，关闭后同代迟到的窗口不改写探测状态', async () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const key = { family: 'agy', id: 'reset04' } as const;
    const dir = createAcc(store, key.id);
    fs.writeFileSync(path.join(dir, 'cosyee-reset-probe.json'), '{"enabled":true}');
    const db = store.accountDb;
    const clock = new FakeClock();
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const probeStatus = vi.fn(async () => { await gate; return { email: null, quota: makeQuota({ at: clock.nowMs }) }; });
    const spawnProbe = vi.fn((): ChildProcess => { throw new Error('unexpected probe'); });
    const agy = new AgyAccounts({
      store, resolveAgy: () => '/fake/agy', livePids: () => [42], probeStatus, spawnProbe,
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    try {
      agy.init();
      expect(probeStatus).not.toHaveBeenCalled();
      agy.bindQuotaRunner((_id, _generation, _manual, run) => run(new AbortController().signal));
      expect(probeStatus).toHaveBeenCalledTimes(1);
      const revision = db.revision;
      agy.setResetProbe(key.id, true);
      expect(db.revision).toBe(revision);
      expect(probeStatus).toHaveBeenCalledTimes(1);
      expect(db.get(key)?.observation?.resetProbe).toMatchObject({ enabled: true, state: 'waiting' });
      agy.setResetProbe(key.id, false);
      const stopped = db.get(key)!.observation!;
      expect(stopped.resetProbe).toMatchObject({ enabled: false, state: 'idle' });
      resume();
      await vi.waitFor(() => expect(accountUseCount(db, key)).toBe(0));
      await clock.flushMicrotasks();
      expect(db.get(key)?.observation?.resetProbe).toEqual(stopped.resetProbe);
      expect(db.get(key)?.observation?.resetProbeAt).toBe(stopped.resetProbeAt);
      expect(clock.pendingCount).toBe(0);
      expect(spawnProbe).not.toHaveBeenCalled();
    } finally { resume(); agy.dispose(); await agy.waitCleanups(); }
  });

  it('Agy 开关路径异常时不写入或发布假状态', () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const dir = createAcc(store, 'reset05');
    fs.mkdirSync(path.join(dir, 'cosyee-reset-probe.json'));
    const revision = store.accountDb.revision;
    const spawnProbe = vi.fn((): ChildProcess => { throw new Error('unexpected probe'); });
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy', spawnProbe });
    try {
      expect(() => agy.setResetProbe('reset05', true)).toThrow(/^无法保存重置探测开关$/);
      expect(store.accountDb.revision).toBe(revision);
      expect(spawnProbe).not.toHaveBeenCalled();
    } finally { agy.dispose(); }
  });

  it.each([false, true])('Agy 重启只读播种保留开关 %s 并清除旧检查，不启动进程', async enabled => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const key = { family: 'agy', id: 'reset02' } as const;
    const dir = createAcc(store, key.id);
    const db = store.accountDb;
    const clock = new FakeClock();
    const at = clock.nowMs;
    const spawnProbe = vi.fn((): ChildProcess => { throw new Error('unexpected probe'); });
    const probeStatus = vi.fn(async () => null);
    const agy = new AgyAccounts({
      store, resolveAgy: () => '/fake/agy', spawnProbe, probeStatus,
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), JSON.stringify({
      id_token_email: 'reset02@example.com', refresh_token: 'synthetic',
    }));
    const signal = new AbortController().signal;
    await agy.observeLocalLogin(key.id, 1, signal);
    const generation = db.get(key)!.generation;
    clock.nowMs++;
    db.write([{ op: 'observe', key, generation, value: {
      at: clock.nowMs, resetProbe: { enabled: !enabled, state: 'checking', window: '5h', checks: 2, nextAt: at + 5 },
    } }]);
    if (enabled) fs.writeFileSync(path.join(dir, 'cosyee-reset-probe.json'), '{"enabled":true}');
    await agy.observeLocalLogin(key.id, generation, signal);
    const saved = db.get(key)!.observation!;
    expect(saved.resetProbe).toEqual({ enabled, state: 'idle', window: '5h' });
    expect(saved.resetProbeAt).toBe(at + 2);
    expect(saved.login.checkedAt).toBe(at + 1);
    expect(clock.pendingCount).toBe(0);
    expect(spawnProbe).not.toHaveBeenCalled();
    expect(probeStatus).not.toHaveBeenCalled();
    agy.dispose();
  });

  it('Agy 重置检测发出后停启，拒绝旧代次回执、后续检查及停用时启动', async () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const key = { family: 'agy', id: 'reset03' } as const;
    createAcc(store, key.id);
    const db = store.accountDb;
    const clock = new FakeClock();
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const collect = vi.fn(async () => { await gate; return true; });
    const agy = new AgyAccounts({
      store, resolveAgy: () => '/fake/agy', runTest: successfulTest,
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    agy.bindQuotaRunner(collect);
    try {
      agy.runResetProbe(key.id);
      await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(1));
      expect(db.get(key)?.observation?.resetProbe?.state).toBe('sending');
      store.setAccountDisabled('agy', key.id, true);
      expect(() => agy.runResetProbe(key.id)).toThrow();
      expect(() => agy.setResetProbe(key.id, true)).toThrow();
      store.setAccountDisabled('agy', key.id, false);
      const revision = db.revision;
      resume();
      await agy.waitCleanups();
      await clock.flushMicrotasks();
      expect(clock.pendingCount).toBe(0);
      expect(db.revision).toBe(revision);
      expect(accountUseCount(db, key)).toBe(0);
    } finally { resume(); agy.dispose(); await agy.waitCleanups(); }
  });

  it('重置检测读取存活进程期间换号，不另起探测，不刷新原额度时间', async () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const key = { family: 'agy', id: 'acc011' } as const;
    const dir = createAcc(store, key.id);
    const db = store.accountDb;
    const clock = new FakeClock();
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const runTest = vi.fn(successfulTest);
    let first = true;
    const spawnProbe = vi.fn((): ChildProcess => { throw new Error('unexpected probe'); });
    const probeStatus = vi.fn(async (_dir: string, pid: number | undefined) => {
      if (pid === 42 && !first) await gate;
      first = false;
      return { email: null, quota: makeQuota({ at: clock.nowMs, h5Percent: 75 }) };
    });
    const agy = new AgyAccounts({
      store, resolveAgy: () => '/fake/agy', runTest, spawnProbe, probeStatus, livePids: () => [42],
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    agy.bindQuotaRunner((_id, _generation, _manual, run) => run(new AbortController().signal));
    try {
      agy.runResetProbe(key.id);
      await vi.waitFor(() => expect(agy.list({ probe: false }).list[0]?.resetProbe?.state).toBe('checking'));
      await agy.waitCleanups();
      const before = db.get(key)?.observation?.quota;
      expect(before?.status).toBe('ok');
      const revision = db.revision;
      await clock.advance(CHECK_INTERVAL_MS);
      expect(accountUseCount(db, key, 'collection')).toBe(1);
      fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'other@example.com' }));
      resume();
      await vi.waitFor(() => expect(accountUseCount(db, key)).toBe(0));
      expect(runTest).toHaveBeenCalledTimes(1);
      expect(probeStatus).toHaveBeenCalledTimes(2);
      expect(probeStatus.mock.calls[0]?.[1]).toBe(42);
      expect(spawnProbe).not.toHaveBeenCalled();
      expect(db.revision).toBe(revision);
      expect(db.get(key)?.observation?.quota).toEqual(before);
    } finally {
      resume();
      agy.dispose();
      await agy.waitCleanups();
    }
  });

  it('取消单次状态探测立即退出，不发测试提示、不写观测', async () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const key = { family: 'agy', id: 'acc008' } as const;
    const dir = createAcc(store, key.id);
    const proc = new FakeAcpProc({ dir });
    const agy = new AgyAccounts({
      store, resolveAgy: () => '/fake/agy', spawnProbe: () => proc as unknown as ChildProcess,
      probeStatus: async () => ({ email: null, quota: makeQuota({ at: Date.now() }) }),
    });
    const ac = new AbortController();
    const pending = agy.refreshSnapshot(key.id, store.accountDb.get(key)!.generation, ac.signal);
    ac.abort();
    expect(await pending).toBe(false);
    expect(proc.killed).toBe(true);
    expect(proc.received.map(m => m.method)).toEqual(['initialize', 'session/new']);
    expect(store.accountDb.get(key)?.observation).toBeUndefined();
    await agy.waitCleanups();
    agy.dispose();
  });

  it('单账号读取存活进程，失败保留旧值，停用后丢弃迟到观测，不调度 default', async () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const key = { family: 'agy', id: 'acc004' } as const;
    const dir = createAcc(store, key.id);
    createAcc(store, 'acc005');
    const db = store.accountDb;
    const clock = new FakeClock();
    const probeStatus = vi.fn(async (): Promise<AgyStatus | null> => ({
      email: null, quota: makeQuota({ at: clock.nowMs, h5Percent: 20 }),
    }));
    const spawnProbe = vi.fn((): ChildProcess => { throw new Error('unexpected probe'); });
    const agy = new AgyAccounts({
      store, now: clock.now, resolveAgy: () => '/fake/agy', spawnProbe, probeStatus,
      livePids: () => [42], setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    const list = vi.spyOn(agy, 'list');
    const ac = new AbortController();
    const refresh = () => agy.refreshSnapshot(key.id, db.get(key)!.generation, ac.signal);
    expect(agy.supportsSnapshotRefresh('default')).toBe(false);
    expect(await agy.refreshSnapshot('default', 1, ac.signal)).toBe(false);
    agy.setLabel(key.id, '备用');
    expect(probeStatus).not.toHaveBeenCalled();
    expect(await Promise.all([refresh(), refresh()])).toEqual([true, true]);
    expect(probeStatus).toHaveBeenCalledTimes(1);
    expect(probeStatus).toHaveBeenCalledWith(path.join(dir, 'log'), 42);
    const first = db.get(key)!.observation!;
    expect(first).toMatchObject({ login: { status: 'loggedIn' }, quota: { status: 'ok' } });
    clock.nowMs++;
    probeStatus.mockRejectedValueOnce(new Error('https://example.invalid/private?token=secret'));
    expect(await refresh()).toBe(false);
    const failed = db.get(key)!.observation!;
    expect(failed.quota).toMatchObject({ status: 'failed', value: first.quota.value });
    expect(JSON.stringify(failed)).not.toMatch(/secret|private|id_token/);
    clock.nowMs++;
    const pending = refresh();
    db.write([{ op: 'patch', key, patch: { disabled: true } }]);
    expect(await pending).toBe(false);
    expect(await refresh()).toBe(false);
    expect(db.get(key)?.observation).toEqual(failed);
    expect(list).not.toHaveBeenCalled();
    expect(spawnProbe).not.toHaveBeenCalled();
    expect(clock.pendingCount).toBe(0);
    agy.dispose();
  });

  it('force 不能绕过运行保护，移除后保留凭据、目录与 ID，启动清理避开墓碑', async () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    const key = { family: 'agy', id: 'acc006' } as const;
    const dir = createAcc(store, key.id);
    createAcc(store, 'acc007');
    let running = 1;
    const stopAccount = vi.fn(() => true);
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy', running: () => running, stopAccount });
    await agy.switchTo(key.id);
    await expect(agy.remove(key.id, { force: true })).rejects.toMatchObject({ status: 409 });
    expect(stopAccount).not.toHaveBeenCalled();
    running = 0;
    await agy.remove(key.id);
    expect(stopAccount).toHaveBeenCalledWith(key.id);
    expect(agy.activeId()).toBe('acc007');
    expect(agy.has(key.id)).toBe(false);
    expect(store.accountDb.get(key)?.removedAt).toBeTypeOf('number');
    expect(store.accountDb.hasReservedId(key)).toBe(true);
    expect(store.accountDb.hasReservedDir(dir)).toBe(true);
    const tokenFile = path.join(dir, 'antigravity-oauth-token');
    expect(fs.existsSync(tokenFile)).toBe(true);
    fs.unlinkSync(tokenFile);
    fs.utimesSync(dir, new Date(0), new Date(0));
    agy.init();
    await new Promise(r => setTimeout(r, 30));
    expect(fs.existsSync(dir)).toBe(true);
    agy.dispose();
  });

  it('testAccount：选最便宜低强度模型、发固定问候、截断回复、回读额度只随诊断返回、释放运行器、允许 disabled 与并发去重', async () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    createAcc(store, 'acc001');
    store.setAccountDisabled('agy', 'acc001', true);
    const longReply = 'OK ' + 'x'.repeat(250);

    const run = vi.fn(async () => ({ text: longReply }));
    const { runTest, create, dispose } = fakeEngine(run);
    const collect = vi.fn(async () => false);
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy', runTest });
    agy.bindQuotaRunner(collect);

    const [r1, r2] = await Promise.all([agy.testAccount('acc001'), agy.testAccount('acc001')]);
    expect(runTest.mock.calls).toEqual([['acc001', 60_000, undefined]]);
    expect(collect).not.toHaveBeenCalled();
    expect(r1).toEqual(r2);
    expect(r1.ok).toBe(true);
    expect(r1.model).toBe('gemini-4-hydrogen-low');
    expect(r1.reply).toBe(longReply.slice(0, 200));
    expect(r1).not.toHaveProperty('quota');
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ backend: 'agy', model: r1.model }), expect.objectContaining({ rawMessage: true }));
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ text: AGY_TEST_PROMPT }));
    expect(dispose).toHaveBeenCalledTimes(1);

    // 停用诊断不写当前值，重新启用也不能从管理器复活它。
    store.setAccountDisabled('agy', 'acc001', false);
    expect(agy['observedQuota']('acc001')).toBeNull();

    expect(accountUseCount(store.accountDb, { family: 'agy', id: 'acc001' })).toBe(0);
    agy.dispose();
  });

  it('testAccount：回复里含上游报错（额度耗尽 / 404）算失败，超时返回失败并释放运行器', async () => {
    store = new StateStore(path.join(tmp, 'state.json'));
    createAcc(store, 'acc002');
    const replies = ['⚠ Individual quota reached. Resets in 2h10m.', '⚠ NOT_FOUND (code 404): missing'];
    const { runTest, dispose } = fakeEngine(async ({ signal }) => {
      const text = replies.shift();
      if (!text) return new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('取消')), { once: true });
      });
      const error = responseError(text);
      if (error) throw error;
      return { text };
    });
    const collect = vi.fn(async () => false);
    const agy = new AgyAccounts({ store, resolveAgy: () => '/fake/agy', testTimeoutMs: 60, runTest });
    agy.bindQuotaRunner(collect);

    expect(await agy.testAccount('acc002')).toMatchObject({ ok: false, error: '账号额度已用尽' });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(await agy.testAccount('acc002')).toMatchObject({ ok: false, error: '账号连通性测试失败' });
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(await agy.testAccount('acc002')).toMatchObject({ ok: false, error: '连通性测试超时' });
    expect(runTest).toHaveBeenLastCalledWith('acc002', 60, undefined);
    expect(dispose).toHaveBeenCalledTimes(3);
    expect(collect).not.toHaveBeenCalled();
    expect(accountUseCount(store.accountDb, { family: 'agy', id: 'acc002' })).toBe(0);
    await agy.waitCleanups();
    agy.dispose();
  });
});
