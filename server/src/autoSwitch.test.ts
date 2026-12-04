import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Manager } from './claude/manager.js';
import {
  AUTO_SWITCH_MAX_PER_TURN,
  type AutoSwitchAccountInfo,
  autoSwitchGroupMembers,
  autoSwitchGroupOf,
  pickAutoSwitchCandidates,
  resetsSoon,
} from './accounts/autoSwitch.js';
import { delegateQuota } from './delegate/quota.js';
import { DotState } from './state.js';
import { StopStore, classifyStop } from './stops.js';
import { StateStore } from './workspaces.js';

const SID = '11111111-1111-4111-8111-111111111111';
const NOW = 1_700_000_000_000;

describe('classifyStop：额度类报错', () => {
  it.each([
    'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"too many"}}',
    'Too Many Requests',
    'API Error: 402 Payment Required',
    'Your credit balance is too low to access the Anthropic API',
    'insufficient balance',
    'You exceeded your current quota, please check your plan',
    'quota exceeded for this key',
    '所有 CodeBuddy 账号额度都已用尽，请稍后再试',
    '余额不足',
  ])('%s → rate_limit', (text) => {
    const c = classifyStop(text, null, NOW);
    expect(c.kind).toBe('rate_limit');
    expect(c.state).toBe('waiting');
    expect(c.retryAt).toBeGreaterThan(NOW);
  });

  it('认证类仍是 fatal，529 仍是 transient', () => {
    expect(classifyStop('Invalid API key · Please run /login', null, NOW).kind).toBe('fatal');
    expect(classifyStop('API Error: 529 overloaded', null, NOW).kind).toBe('transient');
  });

  it('rate_limit_event 带 resetsAt 时仍按 resetsAt 计算', () => {
    const resetsAt = 1_700_003_600;
    const c = classifyStop('API Error: 429', { status: 'rejected', resetsAt }, NOW);
    expect(c.retryAt).toBe(resetsAt * 1000 + 60_000);
  });
});

describe('autoSwitch 分组与候选', () => {
  const info = (id: string, api: boolean, tag: string | null, usable = true): AutoSwitchAccountInfo => ({ id, api, tag, usable });

  it('分组：订阅账号同组，API 按类型，无类型不参与', () => {
    expect(autoSwitchGroupOf({ api: false, tag: null })).toBe('claude');
    expect(autoSwitchGroupOf({ api: true, tag: 'wb' })).toBe('api:wb');
    expect(autoSwitchGroupOf({ api: true, tag: null })).toBeNull();
  });

  it('同 tag 才算候选；排除自身、未登录 / 停用（usable=false）', () => {
    const all = [
      info('default', false, null),
      info('c2', false, null),
      info('wb1', true, 'wb'),
      info('wb2', true, 'wb'),
      info('wb3', true, 'wb', false),
      info('kiro1', true, 'kiro'),
      info('plain', true, null),
    ];
    expect(autoSwitchGroupMembers('wb1', all)).toEqual(['wb2']);
    expect(autoSwitchGroupMembers('default', all)).toEqual(['c2']);
    expect(autoSwitchGroupMembers('kiro1', all)).toEqual([]);
    // 无类型的 API 账号不换号
    expect(autoSwitchGroupMembers('plain', all)).toEqual([]);
    expect(autoSwitchGroupMembers('不存在', all)).toEqual([]);
  });

  it('剔除本回合已失败与已知额度用完的账号，保持顺序', () => {
    const exhausted = new Set(['b']);
    const out = pickAutoSwitchCandidates(['a', 'b', 'c', 'd'], new Set(['a']), (id) => exhausted.has(id));
    expect(out).toEqual(['c', 'd']);
  });

  it('resetsAt 已知且 ≤2 分钟不换号', () => {
    expect(resetsSoon(undefined, NOW)).toBe(false);
    expect(resetsSoon(0, NOW)).toBe(false);
    expect(resetsSoon((NOW + 60_000) / 1000, NOW)).toBe(true);
    expect(resetsSoon((NOW + 120_000) / 1000, NOW)).toBe(true);
    expect(resetsSoon((NOW + 121_000) / 1000, NOW)).toBe(false);
    expect(resetsSoon((NOW - 5_000) / 1000, NOW)).toBe(true);
  });
});

describe('Manager 额度用尽自动换号', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-autoswitch-'));
  });
  afterEach(() => {
    delegateQuota.reset();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  interface Fake {
    enabled: boolean;
    mode: 'switch' | 'parallel';
    active: string;
    pin: { account: string; kind: 'pin' | 'once' } | null;
    members: Record<string, string[]>;
  }

  function setup(fake: Partial<Fake> = {}) {
    const f: Fake = { enabled: true, mode: 'switch', active: 'wb1', pin: null, members: { wb1: ['wb2', 'wb3'], wb2: ['wb1', 'wb3'], wb3: ['wb1', 'wb2'] }, ...fake };
    const switchTo = vi.fn(async (id: string) => {
      f.active = id;
    });
    const store = new StateStore(path.join(dir, 'state.json'));
    const dots = new DotState(store);
    const stops = new StopStore(store);
    const m = new Manager({
      dots,
      stops,
      sessions: { findCwd: async () => dir } as any,
      accounts: {
        resolve: () => ({ id: f.active, dir: null }),
        prepare: () => {},
        bind: () => {},
        mode: () => f.mode,
        pinOf: () => f.pin,
        activeId: () => f.active,
        autoSwitchEnabled: () => f.enabled,
        autoSwitchMembers: (id: string) => f.members[id] ?? [],
        switchTo,
      } as any,
    });
    const anyM = m as any;
    anyM.runners.set(SID, { sessionId: SID, cwd: dir, accountId: 'wb1', alive: true, status: 'idle', queueItems: () => [], promptItems: () => [] });
    anyM.cwdOf.set(SID, dir);
    const switchSession = vi.fn(async () => ({ ok: true as const }));
    anyM.switchSessionAccount = switchSession;
    const retry = vi.fn(async () => ({ ok: true }));
    anyM.executeRetry = retry;
    const stopWith = async (account: string, extra: { resetsAt?: number } = {}) => {
      anyM.runners.get(SID).accountId = account;
      anyM.onRunnerStopped(SID, { kind: 'rate_limit', reason: 'API Error: 429 rate_limit_error', ...extra });
      // maybeAutoSwitchAccount 是 void 异步：等微任务跑完
      await new Promise((r) => setTimeout(r, 5));
    };
    return { f, m, anyM, switchTo, switchSession, retry, stopWith, stops };
  }

  it('切换模式 + 未固定 + 失败账号是全局账号：走全局切换并立即重试', async () => {
    const h = setup();
    await h.stopWith('wb1');
    expect(h.switchTo).toHaveBeenCalledWith('wb2', false);
    expect(h.switchSession).not.toHaveBeenCalled();
    expect(h.retry).toHaveBeenCalledTimes(1);
  });

  it('并行模式：只切本会话，mode=pin', async () => {
    const h = setup({ mode: 'parallel' });
    await h.stopWith('wb1');
    expect(h.switchTo).not.toHaveBeenCalled();
    expect(h.switchSession).toHaveBeenCalledWith(SID, 'wb2', { mode: 'pin' });
  });

  it('会话已固定：只切本会话并保持 pin；单次覆盖保持 once', async () => {
    const h = setup({ pin: { account: 'wb1', kind: 'pin' } });
    await h.stopWith('wb1');
    expect(h.switchSession).toHaveBeenCalledWith(SID, 'wb2', { mode: 'pin' });
    const h2 = setup({ pin: { account: 'wb1', kind: 'once' } });
    await h2.stopWith('wb1');
    expect(h2.switchSession).toHaveBeenCalledWith(SID, 'wb2', { mode: 'once' });
    expect(h2.switchTo).not.toHaveBeenCalled();
  });

  it('失败账号不是全局账号：只切本会话 once', async () => {
    const h = setup({ active: 'wb3' });
    await h.stopWith('wb1');
    expect(h.switchTo).not.toHaveBeenCalled();
    expect(h.switchSession).toHaveBeenCalledWith(SID, 'wb2', { mode: 'once' });
  });

  it('开关关闭 / 无候选 / 非 rate_limit / resetsAt ≤2 分钟：不换号', async () => {
    const off = setup({ enabled: false });
    await off.stopWith('wb1');
    expect(off.switchTo).not.toHaveBeenCalled();
    expect(off.switchSession).not.toHaveBeenCalled();

    const none = setup({ members: { wb1: [] } });
    await none.stopWith('wb1');
    expect(none.switchTo).not.toHaveBeenCalled();
    expect(none.switchSession).not.toHaveBeenCalled();

    const soon = setup();
    await soon.stopWith('wb1', { resetsAt: (Date.now() + 60_000) / 1000 });
    expect(soon.switchTo).not.toHaveBeenCalled();
    expect(soon.switchSession).not.toHaveBeenCalled();

    const fatal = setup();
    fatal.anyM.runners.get(SID).accountId = 'wb1';
    fatal.anyM.onRunnerStopped(SID, { kind: 'transient', reason: '529' });
    await new Promise((r) => setTimeout(r, 5));
    expect(fatal.switchTo).not.toHaveBeenCalled();
    expect(fatal.switchSession).not.toHaveBeenCalled();
  });

  it('已知额度用完的候选被跳过', async () => {
    const h = setup({ mode: 'parallel' });
    delegateQuota.record({ backend: 'claude', accountId: 'wb2', resetsAt: null, source: 'error' });
    await h.stopWith('wb1');
    expect(h.switchSession).toHaveBeenCalledWith(SID, 'wb3', { mode: 'pin' });
  });

  it('防循环：本回合失败过的账号不再选，全部失败后停止；回合成功后清空', async () => {
    const h = setup({ mode: 'parallel' });
    await h.stopWith('wb1'); // → wb2
    await h.stopWith('wb2'); // → wb3（wb1 已失败）
    await h.stopWith('wb3'); // 候选只剩已失败的 → 不再换
    expect(h.switchSession.mock.calls.map((c: any[]) => c[1])).toEqual(['wb2', 'wb3']);
    // 保留现有 waiting 行为
    expect(h.stops.get(SID)?.state).toBe('waiting');

    // 回合成功清空记录
    h.anyM.noteAutoSwitchTurnOk(SID, 'wb3');
    await h.stopWith('wb3');
    expect(h.switchSession.mock.calls.at(-1)).toEqual([SID, 'wb1', { mode: 'pin' }]);
  });

  it(`单回合自动换号次数不超过 ${AUTO_SWITCH_MAX_PER_TURN}`, async () => {
    const ids = ['a1', 'a2', 'a3', 'a4', 'a5'];
    const members: Record<string, string[]> = {};
    for (const id of ids) members[id] = ids.filter((x) => x !== id);
    const h = setup({ mode: 'parallel', members });
    for (const id of ids) await h.stopWith(id);
    expect(h.switchSession).toHaveBeenCalledTimes(AUTO_SWITCH_MAX_PER_TURN);
  });
});
