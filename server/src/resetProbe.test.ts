// 通用连通性测试与额度窗口重置探测单元测试：
// - ResetProbeScheduler 通用调度（含 resetsAt=null 视为未固定、自定义 windowMs、外层窗口用尽跳过）
// - Claude / Codex 窗口适配器（claudeUsageToSnapshot / codexQuotaToSnapshot）
// - 各后端模型选择纯函数（pickClaudeTestModel / pickCodexTestModel / pickCodeBuddyTestModel / pickDshTestModel / pickPiTestModel）
// - 会话文件安全清理与路径校验（isPathInsideDir / safeDeleteInAccountDir / cleanup*SessionFile）
// - 各账号模块 testAccount / setResetProbe / runResetProbe 与 HTTP 路由（404 / 503 / 400 / 200）
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountTestResult, CodexQuota, PriceTable, UsageInfo } from '@cosyee/shared';
import { Accounts } from './accounts/index.js';
import { CodexAccounts } from './accounts/codex.js';
import { CodeBuddyAccounts } from './accounts/codebuddy.js';
import { DshAccounts } from './accounts/dsh.js';
import { PiAccounts } from './accounts/pi.js';
import { writeApiConfig } from './accounts/api-config.js';
import { credFileIn } from './accounts/codebuddy-env.js';
import { DSH_CRED_FILE, renderApiKeyCredentials } from './accounts/dsh-status.js';
import { writePiCredential } from './accounts/pi-status.js';
import {
  AFTER_RESET_DELAY_MS,
  CHECK_INTERVAL_MS,
  FIVE_HOURS_MS,
  RESET_PROBE_FILE,
  SEVEN_DAYS_MS,
  ResetProbeScheduler,
  claudeUsageToSnapshot,
  cleanupCodeBuddySessionFile,
  cleanupCodeBuddyProjectDir,
  cleanupCodexSessionFile,
  cleanupDshSessionFile,
  codexQuotaToSnapshot,
  isPathInsideDir,
  isWindowFixedSingle,
  parseCodeBuddyCreditMultiplier,
  pickClaudeTestModel,
  pickCodeBuddyTestModel,
  pickCodexTestModel,
  pickDshTestModel,
  pickPiTestModel,
  readResetProbeEnabled,
  safeDeleteInAccountDir,
  writeResetProbeEnabled,
  type ProbeWindowSnapshot,
} from './accounts/reset-probe.js';
import { createHandler } from './http.js';
import { scheduler as sharedScheduler } from './scheduler/index.js';
import { StateStore, Workspaces } from './workspaces.js';
import { stubFixtureHome } from '../test-setup/fixture-home.js';
import { TestStores } from '../test-setup/state-stores.js';

// 路由夹具仅通过本机 http.request 通信，所有 CLI 与服务商均须使用注入的模拟实现。
vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const reject = () => { throw new Error('单测禁止启动真实命令'); };
  const methods = { spawn: reject, spawnSync: reject, exec: reject, execSync: reject, execFile: reject, execFileSync: reject, fork: reject };
  return { ...original, ...methods, default: { ...original, ...methods } };
});
beforeEach(() => { vi.stubGlobal('fetch', async () => { throw new Error('单测禁止外网'); }); });
afterEach(() => { vi.unstubAllGlobals(); });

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

  async flush(): Promise<void> {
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
      await this.flush();
    }
    this.nowMs = target;
    await this.flush();
  }
}

describe('ResetProbeScheduler 与窗口适配器', () => {
  it('claudeUsageToSnapshot：session resetsAt 为 null 视为未固定，weekly >= 100 标记 blocked', () => {
    const now = 1_700_000_000_000;
    const u1: UsageInfo = {
      at: now,
      limits: [
        { kind: 'session', percent: 0, severity: 'normal', resetsAt: null },
        { kind: 'weekly', percent: 20, severity: 'normal', resetsAt: now + SEVEN_DAYS_MS },
      ],
    };
    const s1 = claudeUsageToSnapshot(u1, now);
    expect(s1).toEqual({
      window: '5h',
      hasBucket: true,
      resetsAt: null,
      windowMs: FIVE_HOURS_MS,
      at: now,
    });

    const u2: UsageInfo = {
      at: now,
      limits: [
        { kind: 'session', percent: 50, severity: 'normal', resetsAt: now + 3 * 3600_000 },
        { kind: 'weekly', percent: 100, severity: 'critical', resetsAt: now + 2 * 86400_000 },
      ],
    };
    const s2 = claudeUsageToSnapshot(u2, now);
    expect(s2?.blocked).toEqual({ resetsAt: now + 2 * 86400_000 });
  });

  it('codexQuotaToSnapshot：优先 primary 并尊重 windowMins，无 primary 回退 secondary(weekly)', () => {
    const now = 1_700_000_000_000;
    const q1: CodexQuota = {
      fetchedAt: now,
      groups: [
        {
          limitId: 'codex',
          primary: { usedPercent: 10, windowMins: 180, resetsAt: now + 100 * 60_000 },
          secondary: { usedPercent: 30, windowMins: 10080, resetsAt: now + SEVEN_DAYS_MS },
        },
      ],
    };
    const s1 = codexQuotaToSnapshot(q1, now);
    expect(s1).toEqual({
      window: '5h',
      hasBucket: true,
      resetsAt: now + 100 * 60_000,
      windowMs: 180 * 60_000,
      at: now,
    });
    // 自定义 3h 窗口：距今 100min <= 180min - 2min → 单读判已固定
    expect(isWindowFixedSingle('5h', s1!.resetsAt!, now, s1!.windowMs)).toBe(true);
    // 距今 179min > 180min - 2min → 单读判未固定
    expect(isWindowFixedSingle('5h', now + 179 * 60_000, now, 180 * 60_000)).toBe(false);

    const q2: CodexQuota = {
      fetchedAt: now,
      groups: [
        {
          limitId: 'codex',
          primary: null,
          secondary: { usedPercent: 5, windowMins: null, resetsAt: now + SEVEN_DAYS_MS },
        },
      ],
    };
    const s2 = codexQuotaToSnapshot(q2, now);
    expect(s2?.window).toBe('weekly');
    expect(s2?.windowMs).toBe(SEVEN_DAYS_MS);
  });

  it('Claude 5h resetsAt 为 null（未开始计时）时开启自动探测会立即发一次并在固定后排下一轮', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const lockedReset = clock.nowMs + FIVE_HOURS_MS;
    let currentSnap: ProbeWindowSnapshot = {
      window: '5h',
      hasBucket: true,
      resetsAt: null,
      windowMs: FIVE_HOURS_MS,
      at: clock.nowMs,
    };
    const testAccount = vi.fn(async (): Promise<AccountTestResult> => {
      currentSnap = { window: '5h', hasBucket: true, resetsAt: lockedReset, windowMs: FIVE_HOURS_MS, at: clock.nowMs };
      return { ok: true, model: 'claude-haiku-4-5', ms: 400, reply: 'OK' };
    });
    const readWindow = vi.fn(async () => ({ ...currentSnap, at: clock.nowMs }));

    const changes: Array<[string, number | undefined, string]> = [];
    const scheduler = new ResetProbeScheduler({
      testAccount,
      readWindow,
      generationOf: id => id === 'default' ? 7 : undefined,
      onChanged: (id, generation) => { changes.push([id, generation, scheduler.statusOf(id).state]); },
      getCachedWindow: () => currentSnap,
      extractWindow: () => currentSnap,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    scheduler.setEnabled('default', true);
    await clock.flush();
    expect(testAccount).toHaveBeenCalledTimes(1);
    expect(scheduler.statusOf('default').state).toBe('checking');

    await clock.advance(CHECK_INTERVAL_MS);
    expect(readWindow).toHaveBeenCalledTimes(1);
    const st = scheduler.statusOf('default');
    expect(st.state).toBe('waiting');
    expect(st.nextAt).toBe(lockedReset + AFTER_RESET_DELAY_MS);
    expect(changes).toEqual(['waiting', 'sending', 'checking', 'waiting'].map(state => ['default', 7, state]));
    scheduler.dispose();
  });

  it('停用或换代后不沿用迟到窗口、请求和计划，恢复可用时只通知新任务的原代次', async () => {
    const clock = new FakeClock();
    let generation: number | undefined;
    const onChanged = vi.fn();
    const readWindow = vi.fn(async () => null);
    const testAccount = vi.fn(async () => ({ ok: true, model: 'mock', ms: 1 }));
    const scheduler = new ResetProbeScheduler({
      generationOf: () => generation, onChanged, readWindow, testAccount,
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    scheduler.setEnabled('a', true);
    expect(scheduler.runNow('a').state).toBe('idle');
    expect(onChanged).not.toHaveBeenCalled();
    expect(readWindow).not.toHaveBeenCalled();
    generation = 1;
    scheduler.setEnabled('a', true);
    generation = 2;
    await clock.flush();
    expect(testAccount).not.toHaveBeenCalled();
    expect(onChanged.mock.calls).toEqual([['a', 1]]);
    expect(scheduler.runNow('a').state).toBe('sending');
    generation = 3;
    scheduler.runNow('a');
    await clock.flush();
    expect(scheduler.statusOf('a').state).toBe('checking');
    expect(onChanged.mock.calls).toEqual([['a', 1], ['a', 2], ['a', 3], ['a', 3]]);
    generation = undefined;
    await clock.advance(CHECK_INTERVAL_MS);
    expect(readWindow).toHaveBeenCalledTimes(1);
    expect(scheduler.statusOf('a')).toEqual({ state: 'idle', enabled: false, window: '5h' });
    expect(onChanged).toHaveBeenCalledTimes(4);
    scheduler.dispose();
  });

  it('手动检查等待回读时换代，旧结果不能污染新一轮；同代取消自动任务仍按 runId 丢弃', async () => {
    const clock = new FakeClock();
    let generation = 5;
    let finish!: () => void;
    const onChanged = vi.fn();
    const readWindow = vi.fn(() => new Promise<null>(resolve => { finish = () => resolve(null); }));
    const testAccount = vi.fn(async () => ({ ok: true, model: 'mock', ms: 1 }));
    const scheduler = new ResetProbeScheduler({
      generationOf: () => generation, onChanged, readWindow, testAccount,
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    scheduler.runNow('a');
    await clock.flush();
    scheduler.setEnabled('a', false);
    expect(scheduler.statusOf('a').state).toBe('checking');
    await clock.advance(CHECK_INTERVAL_MS);
    generation++;
    scheduler.setEnabled('a', false);
    finish();
    await clock.flush();
    expect(onChanged.mock.calls).toEqual([['a', 5], ['a', 5], ['a', 5], ['a', 6]]);
    scheduler.setEnabled('a', true);
    scheduler.setEnabled('a', false);
    finish();
    await clock.flush();
    expect(testAccount).toHaveBeenCalledTimes(1);
    expect(scheduler.statusOf('a')).toEqual({ state: 'idle', enabled: false, window: '5h' });
    scheduler.dispose();
  });

  it('统一调度器按账号登记，检查态每 60 秒读取，关闭开关后注销', async () => {
    const now = 1_700_000_000_000;
    const resetsAt = now + FIVE_HOURS_MS;
    vi.useFakeTimers({ now });
    sharedScheduler.startForTest();
    const fixedWindow = (): ProbeWindowSnapshot => ({
      window: '5h', hasBucket: true, resetsAt, windowMs: FIVE_HOURS_MS, at: Date.now(),
    });
    const testAccount = vi.fn(async (): Promise<AccountTestResult> => ({
      ok: true, model: 'claude-haiku-4-5', ms: 400, reply: 'OK',
    }));
    const readWindow = vi.fn(async () => fixedWindow());
    const probe = new ResetProbeScheduler({
      backend: 'claude',
      testAccount,
      getCachedWindow: () => null,
      readWindow,
      extractWindow: fixedWindow,
    });
    const findJob = () => sharedScheduler.snapshot().find((job) => job.id === 'account.claude.reset-probe:default');

    try {
      probe.setEnabled('default', true);
      await vi.advanceTimersByTimeAsync(0);
      expect(findJob()).toMatchObject({ owner: 'account:default', lane: 'process', nextAt: now + CHECK_INTERVAL_MS });
      expect(readWindow).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS - 1);
      expect(readWindow).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(readWindow).toHaveBeenCalledTimes(2);
      expect(findJob()).toMatchObject({ nextAt: resetsAt + AFTER_RESET_DELAY_MS, runCount: 1 });

      probe.setEnabled('default', false);
      expect(findJob()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(FIVE_HOURS_MS + AFTER_RESET_DELAY_MS);
      expect(testAccount).toHaveBeenCalledTimes(1);
    } finally {
      probe.dispose();
      await sharedScheduler.shutdown();
      vi.useRealTimers();
    }
  });
});

describe('各后端最便宜模型选择', () => {
  it('pickClaudeTestModel：订阅挑价格最低（haiku）；第三方映射查不到价格时用 haiku 别名再退回默认', () => {
    const subModel = pickClaudeTestModel({
      isSubscription: true,
      cliModels: [
        { value: 'claude-opus-4-6', displayName: 'Opus 4.6', description: '' },
        { value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', description: '' },
        { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5', description: '' },
      ],
    });
    expect(subModel).toBe('claude-haiku-4-5');

    const emptyPrices: PriceTable = { source: 'builtin', fetchedAt: null, models: [] };
    const mappedHaiku = pickClaudeTestModel({
      isSubscription: false,
      apiMap: { alias: { sonnet: { id: 'custom-big' }, haiku: { id: 'custom-small' } } },
      priceTable: emptyPrices,
    });
    expect(mappedHaiku).toBe('haiku');

    const mappedNoHaiku = pickClaudeTestModel({
      isSubscription: false,
      apiMap: { alias: { sonnet: { id: 'custom-only' } } },
      priceTable: emptyPrices,
    });
    expect(mappedNoHaiku).toBe('sonnet');
  });

  it('pickCodexTestModel：按价格表取最便宜模型与最低 reasoning effort', () => {
    const picked = pickCodexTestModel({
      at: 1,
      current: { model: 'gpt-5.4', effort: 'high' },
      models: [
        { value: 'gpt-5.4', displayName: 'GPT-5.4', efforts: ['low', 'medium', 'high'] },
        { value: 'gpt-5.4-mini', displayName: 'GPT-5.4 Mini', efforts: ['medium', 'low'] },
      ],
    });
    expect(picked).toEqual({ model: 'gpt-5.4-mini', effort: 'low' });
  });

  it('pickCodeBuddyTestModel：按 credits 倍率取最小（免费 0 优先），不走 findPrice', () => {
    expect(parseCodeBuddyCreditMultiplier('x0.29 credits')).toBe(0.29);
    expect(parseCodeBuddyCreditMultiplier('free')).toBe(0);
    expect(parseCodeBuddyCreditMultiplier('0x credits')).toBe(0);

    const picked = pickCodeBuddyTestModel([
      { id: 'claude-sonnet', name: 'Sonnet', credits: 'x1 credits', efforts: ['low', 'high'], maxInputTokens: null },
      { id: 'hy4-flash-free', name: 'Hy4 Flash', credits: 'x0 credits', efforts: ['medium', 'none'], maxInputTokens: null },
      { id: 'hy4-flash-paid', name: 'Hy4 Flash', credits: 'x0.29 credits', efforts: ['low'], maxInputTokens: null },
    ]);
    expect(picked).toEqual({ model: 'hy4-flash-free', effort: 'none' });
  });

  it('pickDshTestModel：按价格表选最便宜（deepseek-flash）与最低 effort', () => {
    const picked = pickDshTestModel({
      at: 1,
      current: { model: 'deepseek-reasoner', effort: 'high' },
      models: [
        { value: 'deepseek-reasoner', displayName: 'DeepSeek Reasoner', efforts: ['low', 'high'] },
        { value: 'deepseek-chat', displayName: 'DeepSeek Chat', efforts: ['none', 'low'] },
        { value: 'deepseek-flash', displayName: 'DeepSeek Flash', efforts: ['low', 'none'] },
      ],
    });
    expect(picked).toEqual({ model: 'deepseek-flash', effort: 'none' });
  });

  it('pickPiTestModel：有价格取最便宜，查不到价格用 currentModelId', () => {
    const emptyPrices: PriceTable = { source: 'builtin', fetchedAt: null, models: [] };
    expect(
      pickPiTestModel(
        [
          { id: 'claude-opus-4-6', name: 'Opus', provider: 'anthropic', levels: ['off'], contextWindow: null },
          { id: 'claude-haiku-4-5', name: 'Haiku', provider: 'anthropic', levels: ['off'], contextWindow: null },
        ],
        'claude-opus-4-6',
      ),
    ).toBe('claude-haiku-4-5');

    expect(
      pickPiTestModel(
        [{ id: 'my-local-model', name: 'Local', provider: 'cosyee-custom', levels: ['off'], contextWindow: null }],
        'my-current-model',
        emptyPrices,
      ),
    ).toBe('my-current-model');
  });
});

describe('会话文件安全清理与路径校验', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-cleanup-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('isPathInsideDir 与 safeDeleteInAccountDir 拒绝目录本身、.. 逃逸与跨目录文件', () => {
    const accDir = path.join(tmp, 'acc1');
    const outside = path.join(tmp, 'outside.jsonl');
    fs.mkdirSync(accDir, { recursive: true });
    fs.writeFileSync(outside, 'secret');

    expect(isPathInsideDir(accDir, accDir)).toBe(false);
    expect(isPathInsideDir(path.join(accDir, '..', 'outside.jsonl'), accDir)).toBe(false);
    expect(safeDeleteInAccountDir(outside, accDir)).toBe(false);
    expect(safeDeleteInAccountDir(path.join(accDir, '..', 'outside.jsonl'), accDir)).toBe(false);
    expect(fs.existsSync(outside)).toBe(true);
  });

  it('cleanupCodexSessionFile / cleanupCodeBuddySessionFile / cleanupDshSessionFile 只删本次会话文件', () => {
    const accDir = path.join(tmp, 'acc');
    // Codex
    const codexSub = path.join(accDir, 'sessions', '2026', '12', '06');
    fs.mkdirSync(codexSub, { recursive: true });
    const targetCodex = path.join(codexSub, 'rollout-2026-12-06-thread-abc.jsonl');
    const otherCodex = path.join(codexSub, 'rollout-2026-12-06-thread-other.jsonl');
    fs.writeFileSync(targetCodex, '{}');
    fs.writeFileSync(otherCodex, '{}');
    expect(cleanupCodexSessionFile(accDir, '../evil')).toBe(0);
    expect(cleanupCodexSessionFile(accDir, 'thread-abc')).toBe(1);
    expect(fs.existsSync(targetCodex)).toBe(false);
    expect(fs.existsSync(otherCodex)).toBe(true);

    // CodeBuddy
    const cbProj = path.join(accDir, '.codebuddy', 'projects', 'tmp-proj');
    fs.mkdirSync(cbProj, { recursive: true });
    const targetCb = path.join(cbProj, 'sid-123.jsonl');
    const otherCb = path.join(cbProj, 'sid-456.jsonl');
    fs.writeFileSync(targetCb, '{}');
    fs.writeFileSync(otherCb, '{}');
    expect(cleanupCodeBuddySessionFile(accDir, 'sid-123')).toBe(1);
    expect(fs.existsSync(targetCb)).toBe(false);
    expect(fs.existsSync(otherCb)).toBe(true);

    // DeepSeek
    const dshSess = path.join(accDir, 'sessions');
    fs.mkdirSync(dshSess, { recursive: true });
    const targetDsh = path.join(dshSess, 'dsh-sid-1.jsonl');
    const otherDsh = path.join(dshSess, 'dsh-sid-2.jsonl');
    fs.writeFileSync(targetDsh, '{}');
    fs.writeFileSync(otherDsh, '{}');
    expect(cleanupDshSessionFile(accDir, 'dsh-sid-1')).toBe(1);
    expect(fs.existsSync(targetDsh)).toBe(false);
    expect(fs.existsSync(otherDsh)).toBe(true);
  });

  it('cleanupCodeBuddyProjectDir 只删测试专用 cwd 对应的会话目录', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-cbproj-'));
    try {
      const projects = path.join(root, '.codebuddy', 'projects');
      const mine = path.join(projects, 'c-Users-x-AppData-Local-Temp-cosyee-cbtest-AbC123');
      const other = path.join(projects, 'f-Cosyee');
      fs.mkdirSync(mine, { recursive: true });
      fs.mkdirSync(other, { recursive: true });
      fs.writeFileSync(path.join(mine, 's1.jsonl'), '{}');
      fs.writeFileSync(path.join(other, 's2.jsonl'), '{}');
      expect(cleanupCodeBuddyProjectDir(root, 'cosyee-cbtest-AbC123')).toBe(1);
      expect(fs.existsSync(mine)).toBe(false);
      expect(fs.existsSync(path.join(other, 's2.jsonl'))).toBe(true);
      expect(cleanupCodeBuddyProjectDir(root, 'f-Cosyee')).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('readResetProbeEnabled / writeResetProbeEnabled 读写 cosyee-reset-probe.json', () => {
    const accDir = path.join(tmp, 'probe-acc');
    fs.mkdirSync(accDir, { recursive: true });
    expect(readResetProbeEnabled(accDir)).toBe(false);
    writeResetProbeEnabled(accDir, true);
    expect(fs.existsSync(path.join(accDir, RESET_PROBE_FILE))).toBe(true);
    expect(readResetProbeEnabled(accDir)).toBe(true);
    writeResetProbeEnabled(accDir, false);
    expect(readResetProbeEnabled(accDir)).toBe(false);
  });
});

class FakeClaudeProc extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid: number | undefined = undefined;

  constructor(reply = 'OK', model = 'claude-haiku-4-5') {
    super();
    this.stdin.on('data', () => {
      this.stdout.write(JSON.stringify({ type: 'system', model }) + '\n');
      this.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: reply }) + '\n');
      this.emit('close', 0, null);
    });
  }

  kill() {
    this.emit('close', 0, null);
    return true;
  }
}

describe('多账号 testAccount / resetProbe 与 HTTP 路由', () => {
  let tmp: string;
  const stores = new TestStores();

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-all-test-'));
    stubFixtureHome(tmp);
    vi.stubEnv('COSYEE_HOME', path.join(tmp, 'home'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(tmp, 'claude-default'));
    vi.stubEnv('CLAUDE_SECURESTORAGE_CONFIG_DIR', undefined);
    vi.stubEnv('COSYEE_ACCOUNTS_DIR', path.join(tmp, 'claude-accounts'));
    fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR!, { recursive: true });
    fs.writeFileSync(
      path.join(process.env.CLAUDE_CONFIG_DIR!, '.claude.json'),
      JSON.stringify({ oauthAccount: { accountUuid: 'u1', displayName: 'Alice', billingType: 'stripe_subscription' } }),
    );
    fs.writeFileSync(
      path.join(process.env.CLAUDE_CONFIG_DIR!, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'tok', subscriptionType: 'pro' } }),
    );
  });

  afterEach(async () => {
    try { await stores.close(); } finally { vi.unstubAllEnvs(); }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function req(server: http.Server, method: string, urlPath: string, body?: unknown): Promise<{ status: number; body: any }> {
    const port = (server.address() as AddressInfo).port;
    return new Promise((resolve, reject) => {
      const r = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path: urlPath,
          headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
        },
        (res) => {
          let raw = '';
          res.on('data', (c) => (raw += c));
          res.on('end', () => {
            try {
              resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null });
            } catch {
              resolve({ status: res.statusCode ?? 0, body: raw });
            }
          });
        },
      );
      r.on('error', reject);
      if (body !== undefined) r.write(JSON.stringify(body));
      r.end();
    });
  }

  it('HTTP 路由覆盖 Claude / Codex / CodeBuddy / DeepSeek / Pi 的测试与探测接口及错误码', async () => {
    const store = stores.track(new StateStore(path.join(tmp, 'state.json')));
    await store.load();

    // 1. Claude：默认订阅账号 + API Key 账号
    const apiDir = path.join(tmp, 'claude-accounts', 'api1');
    fs.mkdirSync(apiDir, { recursive: true });
    writeApiConfig(apiDir, { apiKey: 'sk-test', baseUrl: 'https://api.example.com', authType: 'apiKey' });

    // 2. Codex：订阅账号 + API Key 账号
    const codexRoot = path.join(tmp, 'codex-accounts');
    const codexSubDir = path.join(codexRoot, 'default');
    const codexApiDir = path.join(codexRoot, 'xapi');
    fs.mkdirSync(codexSubDir, { recursive: true });
    fs.mkdirSync(codexApiDir, { recursive: true });
    fs.writeFileSync(path.join(codexSubDir, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt', tokens: { access_token: 'x', account_id: 'mock-subscription' },
    }));
    fs.writeFileSync(path.join(codexApiDir, 'auth.json'), JSON.stringify({ auth_mode: 'api_key', OPENAI_API_KEY: 'sk-x' }));

    // 3. CodeBuddy
    const cbDir = path.join(tmp, 'cb-accounts', 'cb01');
    const cbCred = credFileIn(cbDir);
    fs.mkdirSync(path.dirname(cbCred), { recursive: true });
    fs.writeFileSync(cbCred, JSON.stringify({ auth: { accessToken: 'tok' }, account: { uid: 'cb-u1', nickname: 'CBUser' } }));

    // 4. DeepSeek
    const dshDir = path.join(tmp, 'dsh-accounts', 'dsh1');
    fs.mkdirSync(dshDir, { recursive: true });
    fs.writeFileSync(path.join(dshDir, DSH_CRED_FILE), renderApiKeyCredentials('sk-dsh'));

    // 5. Pi
    const piRoot = path.join(tmp, 'pi-accounts');
    const piDir = path.join(piRoot, 'pi01');
    fs.mkdirSync(piDir, { recursive: true });
    writePiCredential(piDir, 'openai', { type: 'api_key', key: 'sk-pi' });
    store.accountDb.write([
      { op: 'add', family: 'claude', account: { id: 'api1', label: 'MyAPI', dir: apiDir, createdAt: 1 },
        api: { kind: 'api', authType: 'apiKey', origin: 'https://api.example.com' } },
      { op: 'add', family: 'codex', account: { id: 'xapi', label: 'CodexAPI', dir: codexApiDir, createdAt: 1 } },
      { op: 'add', family: 'codebuddy', account: { id: 'cb01', label: 'CB1', dir: cbDir, createdAt: 1 } },
      { op: 'add', family: 'dsh', account: { id: 'dsh1', label: 'DSH1', dir: dshDir, createdAt: 1 } },
      { op: 'add', family: 'pi', account: { id: 'pi01', label: 'Pi1', dir: piDir, provider: 'openai', authType: 'apiKey', createdAt: 1 } },
    ]);

    const accounts = new Accounts({
      store,
      running: () => 0,
      stop: async () => {},
      onChanged: () => {},
      resolveClaude: () => '/fake/claude',
      spawnTest: () => new FakeClaudeProc('OK ' + 'a'.repeat(260), 'claude-haiku-4-5') as unknown as ChildProcess,
      fetchCliModels: async () => ({ cli: '1', models: [{ value: 'claude-haiku-4-5', displayName: 'Haiku 4.5', description: '' }] }),
      fetchUsage: async () => ({ at: Date.now(), limits: [{ kind: 'session', percent: 1, severity: 'normal', resetsAt: Date.now() + FIVE_HOURS_MS - 600_000 }] }),
    });
    const codex = new CodexAccounts({
      store,
      accountsRoot: () => codexRoot,
      resolveCodex: () => ({ execPath: '/fake/codex', rawPath: '/fake/codex', installKind: 'npm', version: '1.0.0' }),
      readRateLimits: async () => ({ rateLimits: { primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: Math.floor((Date.now() + 3600_000) / 1000) } } }),
      runTest: async ({ account }) => {
        const sdir = path.join(account.dir!, 'sessions');
        fs.mkdirSync(sdir, { recursive: true });
        fs.writeFileSync(path.join(sdir, 'rollout-tid1.jsonl'), '{}');
        return { ok: true, model: 'gpt-5.4-mini', ms: 300, reply: 'OK', threadId: 'tid1' };
      },
    });
    const codebuddy = new CodeBuddyAccounts({
      store,
      resolveCodeBuddy: () => '/fake/codebuddy',
      runTest: async ({ account }) => {
        const pdir = path.join(account.dir!, '.codebuddy', 'projects', 'p1');
        fs.mkdirSync(pdir, { recursive: true });
        fs.writeFileSync(path.join(pdir, 'cbsid1.jsonl'), '{}');
        return { ok: true, model: 'hy4-flash-free', ms: 200, reply: 'OK', sessionId: 'cbsid1' };
      },
    });
    const dsh = new DshAccounts({
      store,
      resolveDsh: () => '/fake/dsh',
      runTest: async ({ account }) => {
        const sdir = path.join(account.dir!, 'sessions');
        fs.mkdirSync(sdir, { recursive: true });
        fs.writeFileSync(path.join(sdir, 'dshsid1.jsonl'), '{}');
        return { ok: true, model: 'deepseek-flash', ms: 250, reply: 'OK', sessionId: 'dshsid1' };
      },
    });
    const pi = new PiAccounts({
      store,
      accountsRoot: () => piRoot,
      resolvePi: () => ({ rawPath: '/fake/pi', cliJs: '/fake/pi.js', pkgRoot: '/fake', installKind: 'npm' }),
      runTest: async () => ({ ok: true, model: 'gpt-5.4-mini', ms: 180, reply: 'OK' }),
    });

    const workspaces = new Workspaces(store);
    let listenPort = 0;
    const handler = createHandler({
      port: () => listenPort,
      version: 'test',
      webDist: null,
      workspaces,
      sessions: {} as any,
      manager: {} as any,
      account: { get: async () => null },
      accounts,
      codexAccounts: codex,
      codebuddyAccounts: codebuddy,
      dshAccounts: dsh,
      piAccounts: pi,
      usage: { get: async () => null },
      store,
      previews: {} as any,
      pins: {} as any,
      trash: {} as any,
      pricing: { table: () => ({ source: 'builtin', fetchedAt: null, models: [] }) },
    });
    const server = http.createServer(handler);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    listenPort = (server.address() as AddressInfo).port;

    try {
      // Claude 订阅测试 + 截断 200 字
      const rClaude = await req(server, 'POST', '/api/accounts/test', { id: 'default' });
      expect(rClaude.status).toBe(200);
      expect(rClaude.body.ok).toBe(true);
      expect(rClaude.body.model).toBe('claude-haiku-4-5');
      expect(rClaude.body.reply.length).toBe(200);

      // Claude 订阅自动探测 + 手动探测；API 账号拒绝探测 (400)
      const revision = store.accountDb.revision;
      const rClaudeProbe = await req(server, 'POST', '/api/accounts/reset-probe', { id: 'default', enabled: true });
      expect(rClaudeProbe.status).toBe(200);
      expect(readResetProbeEnabled(process.env.CLAUDE_CONFIG_DIR!)).toBe(true);
      expect(store.accountDb.revision).toBeGreaterThan(revision);
      expect(store.accountDb.get({ family: 'claude', id: 'default' })?.observation?.resetProbe)
        .toMatchObject({ enabled: true, state: 'waiting' });
      const rClaudeRun = await req(server, 'POST', '/api/accounts/reset-probe/run', { id: 'default' });
      expect(rClaudeRun.status).toBe(200);
      expect(rClaudeRun.body.state).toBe('sending');
      const rApiProbe = await req(server, 'POST', '/api/accounts/reset-probe', { id: 'api1', enabled: true });
      expect(rApiProbe.status).toBe(400);
      const rClaudeMissing = await req(server, 'POST', '/api/accounts/test', { id: 'nope' });
      expect(rClaudeMissing.status).toBe(404);

      // Codex 订阅测试 + 会话清理 + 探测；API Key 拒绝探测 (400)
      const rCodex = await req(server, 'POST', '/api/codex-accounts/test', { id: 'default' });
      expect(rCodex.status).toBe(200);
      expect(rCodex.body.ok).toBe(true);
      expect(fs.existsSync(path.join(codexSubDir, 'sessions', 'rollout-tid1.jsonl'))).toBe(false);
      const rCodexProbe = await req(server, 'POST', '/api/codex-accounts/reset-probe', { id: 'default', enabled: true });
      expect(rCodexProbe.status).toBe(200);
      const rCodexApiProbe = await req(server, 'POST', '/api/codex-accounts/reset-probe', { id: 'xapi', enabled: true });
      expect(rCodexApiProbe.status).toBe(400);

      // CodeBuddy 测试 + 会话清理
      const rCb = await req(server, 'POST', '/api/codebuddy-accounts/test', { id: 'cb01' });
      expect(rCb.status).toBe(200);
      expect(rCb.body.model).toBe('hy4-flash-free');
      expect(fs.existsSync(path.join(cbDir, '.codebuddy', 'projects', 'p1', 'cbsid1.jsonl'))).toBe(false);

      // DeepSeek 测试 + 会话清理
      const rDsh = await req(server, 'POST', '/api/dsh-accounts/test', { id: 'dsh1' });
      expect(rDsh.status).toBe(200);
      expect(rDsh.body.model).toBe('deepseek-flash');
      expect(fs.existsSync(path.join(dshDir, 'sessions', 'dshsid1.jsonl'))).toBe(false);

      // Pi 测试 + 404
      const rPi = await req(server, 'POST', '/api/pi-accounts/test', { id: 'pi01' });
      expect(rPi.status).toBe(200);
      expect(rPi.body.model).toBe('gpt-5.4-mini');
      const rPi404 = await req(server, 'POST', '/api/pi-accounts/test', { id: 'missing' });
      expect(rPi404.status).toBe(404);
    } finally {
      accounts.dispose();
      codex.dispose();
      codebuddy.dispose();
      dsh.dispose();
      pi.dispose();
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  });
  it('Claude 测试：上游 4xx 重试立即判失败，<synthetic> 不当作实际模型', async () => {
    const store = stores.track(new StateStore(path.join(tmp, 'state.json')));
    await store.load();
    class RetryProc extends EventEmitter {
      stdin = new PassThrough();
      stdout = new PassThrough();
      stderr = new PassThrough();
      pid: number | undefined = undefined;
      constructor() {
        super();
        this.stdin.on('data', () => {
          this.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', model: '<synthetic>' }) + '\n');
          this.stdout.write(JSON.stringify({ type: 'system', subtype: 'api_retry', attempt: 1, error_status: 401, error: 'authentication_failed' }) + '\n');
        });
      }
      kill() { this.emit('close', null, 'SIGTERM'); return true; }
    }
    const accounts = new Accounts({
      store,
      running: () => 0,
      stop: async () => {},
      onChanged: () => {},
      resolveClaude: () => '/fake/claude',
      spawnTest: () => new RetryProc() as unknown as ChildProcess,
      fetchCliModels: async () => ({ cli: '1', models: [{ value: 'claude-haiku-4-5', displayName: 'Haiku 4.5', description: '' }] }),
      fetchUsage: async () => null,
    });
    try {
      const r = await accounts.testAccount('default');
      expect(r.ok).toBe(false);
      expect(r.model).toBe('claude-haiku-4-5');
      expect(r.error).toBe('上游拒绝请求（HTTP 401 authentication_failed）');
    } finally {
      accounts.dispose();
    }
  });
});
