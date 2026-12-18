import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyEngineEvent, createEngineSessionState, IDLE_COMPACT_DEFAULT, type EngineEvent, type EngineMessage,
  type EngineTurnEnd, type IdleCompactSettings, type SendResult,
} from '@cosyee/shared';
import { DecisionStore } from '../../claude/decisionStore.js';
import { Scheduler } from '../../scheduler/index.js';
import { FakeClaude } from '../adapters/claude/fake.js';
import { createClaudeAdapter } from '../adapters/claude/index.js';
import { createDecisionHost } from '../host/decisions.js';
import type { Session } from '../runtime/session.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { isSessionIdleForRetry } from './idle.js';
import {
  IdleCompact, idleCheckText, publishTurnEnd, type IdleAdvisorView, type IdleCompactOptions,
  type IdleCompactRequest, type IdleTurnEnd,
} from './idleCompact.js';
import { MainSessions } from './main.js';

const MIN = 60_000;
const AT = 100 * MIN;
const HOUR = 60 * MIN;
const base = { v: 1, sessionId: 's', epoch: 'e', ts: AT, seq: 1 } as const;
const start = (messageId: string, turnId = 'check') => ({
  ...base, kind: 'turn.start' as const, turnId,
  data: { turnId, startedBy: 'message' as const, startedAt: AT, messageIds: [messageId] },
});
const end = (turnId = 'check', data: EngineTurnEnd = { outcome: 'ok' }) => ({
  ...base, kind: 'turn.end' as const, turnId, data,
});
const running = {
  ...base, kind: 'compaction', turnId: 'compact', data: { trigger: 'manual', phase: 'running' },
} as const;

function setup(initial: unknown = IDLE_COMPACT_DEFAULT, scheduler = new Scheduler()) {
  const state = {
    now: AT, live: {} as object | undefined,
    view: { used: 50_000, lastAssistantAt: AT, ttlMs: HOUR } as IdleAdvisorView | undefined,
  };
  const timers: { run(): void; at: number; cancelled: boolean; unref(): void }[] = [];
  const sent: EngineMessage[] = [];
  const errors: unknown[] = [];
  const write = vi.fn<(s: IdleCompactSettings) => void>();
  const broadcast = vi.fn<(s: IdleCompactSettings) => void>();
  const options: IdleCompactOptions = {
    scheduler, now: () => state.now,
    setTimer(fn, ms, value) {
      const timer = { run: () => fn(value), at: state.now + ms, cancelled: false, unref: vi.fn() };
      timers.push(timer);
      return timer;
    },
    clearTimer(handle) { (handle as typeof timers[number]).cancelled = true; },
    store: { get: () => initial, set: write }, broadcast,
    sessions: () => ['s'], live: () => state.live, advisor: () => state.view,
    quiescent: () => true,
    send: async (_, message) => { sent.push(message); return { state: 'started' }; },
    onError: (_, error) => { errors.push(error); },
  };
  const watch = new IdleCompact(options);
  const advance = (ms: number) => {
    state.now += ms;
    for (const timer of timers.slice()) {
      if (timer.at > state.now || timer.cancelled) continue;
      timer.cancelled = true;
      timer.run();
    }
  };
  const fire = () => { watch.schedule('s'); advance(50 * MIN); };
  return { watch, options, state, scheduler, timers, sent, errors, write, broadcast, advance, fire };
}

function effects(result?: IdleTurnEnd) {
  const log: string[] = [];
  publishTurnEnd(result, {
    turnFinished: () => log.push('unread'), touch: () => log.push('pin'), changed: () => log.push('sessions.changed'),
    notifyPeerTurnEnd: () => log.push('peer'), notifyTurnEnd: () => log.push('turn-end'),
    refreshContext: () => log.push('context'),
  });
  return log;
}

describe('闲置检查', () => {
  it('只在第 50 分钟用精确协议发送，阈值含等号且计时与观测配对', () => {
    const t = setup();
    t.watch.schedule('s');
    expect(t.timers[0].unref).toHaveBeenCalledOnce();
    expect(t.scheduler.snapshot()).toMatchObject([{ id: 'session.engine.idle-compact:s', owner: 'session:s' }]);
    t.advance(50 * MIN - 1);
    expect(t.sent).toEqual([]);
    t.advance(1);
    expect(t.sent).toEqual([{
      messageId: expect.any(String), source: 'system', meta: { origin: 'idle-check' },
      content: [{ type: 'text', text:
        '【缓存即将过期】会话已空闲约 50 分钟，提示缓存约 10 分钟后失效，之后续接要为整段上下文重新计费。请判断：最初的任务是否尚未完成、之后还会继续？\n' +
        '- 会继续：调用 request_compaction，不要继续推进任务本身。\n' +
        '- 已完成或不会继续：只回复「无需压缩」，不做其他操作。',
      }],
    }]);
    expect(idleCheckText(40 * MIN, 7 * MIN)).toContain('已空闲约 33 分钟，提示缓存约 7 分钟后失效');
    expect(t.scheduler.snapshot()).toEqual([]);
    t.timers[0].run();
    t.watch.schedule('s');
    expect(t.timers).toHaveLength(1);
    expect(t.sent).toHaveLength(1);
  });

  it.each([undefined, null, 0, NaN, 5 * MIN, HOUR - 1, HOUR + 1])('TTL 为 %s 时不登记，到点变为该值也不发送', ttl => {
    const t = setup();
    t.state.view!.ttlMs = ttl;
    t.watch.schedule('s');
    expect(t.timers).toHaveLength(0);
    expect(t.scheduler.snapshot()).toEqual([]);
    t.state.view!.ttlMs = HOUR;
    t.watch.schedule('s');
    t.state.view!.ttlMs = ttl;
    t.advance(50 * MIN);
    expect(t.sent).toHaveLength(0);
    expect(t.watch.size).toBe(0);
  });

  it.each([0, -1, NaN, Infinity, AT + HOUR, AT - HOUR])('无效或过期的助手时间 %s 不登记也不触发', at => {
    const t = setup();
    t.state.view!.lastAssistantAt = at;
    t.watch.schedule('s');
    expect(t.timers).toHaveLength(0);
    t.state.view!.lastAssistantAt = AT;
    t.watch.schedule('s');
    t.state.view!.lastAssistantAt = at;
    t.advance(50 * MIN);
    expect(t.sent).toEqual([]);
    expect(t.watch.size).toBe(0);
  });

  it.each([0, 49_999, NaN, Infinity])('触发时重新读取实际用量 %s，压缩后归零也拦截', used => {
    const t = setup();
    t.watch.schedule('s');
    t.state.view!.used = used;
    t.options.quiescent = vi.fn(() => true);
    t.advance(50 * MIN);
    expect(t.options.quiescent).not.toHaveBeenCalled();
    expect(t.sent).toEqual([]);
    expect(t.scheduler.snapshot()).toEqual([]);
  });

  it('无顾问、顾问消失或计时器晚到整一小时时均不发送', () => {
    const t = setup();
    const view = t.state.view;
    t.state.view = undefined;
    t.watch.schedule('s');
    expect(t.timers).toHaveLength(0);
    t.state.view = view;
    t.watch.schedule('s');
    t.state.view = undefined;
    t.advance(50 * MIN);
    t.state.view = view;
    t.watch.schedule('s');
    t.advance(10 * MIN);
    expect(t.sent).toEqual([]);
    expect(t.watch.size).toBe(0);
  });

  it('早到或助手时间前移则重排，缓存失效前最后 1 ms 仍可发送', () => {
    const t = setup();
    t.watch.schedule('s');
    t.timers[0].run();
    expect(t.sent).toEqual([]);
    expect(t.timers[1].at).toBe(AT + 50 * MIN);
    t.state.view!.lastAssistantAt += 5 * MIN;
    t.advance(50 * MIN);
    expect(t.sent).toEqual([]);
    expect(t.scheduler.snapshot()).toHaveLength(1);
    expect(t.timers[2].at).toBe(AT + 55 * MIN);
    t.advance(15 * MIN - 1);
    expect(t.sent).toHaveLength(1);
  });

  it.each([0, 1, 3])('截止前 1 ms 起检，静止判定耗时 %i ms 后按交付时刻决定', cost => {
    const t = setup();
    const checks: number[] = [];
    t.options.quiescent = () => {
      checks.push(t.state.now);
      t.state.now += cost;
      return true;
    };
    t.watch.schedule('s');
    t.advance(HOUR - 1);
    expect(checks).toEqual([9_599_999]);
    expect(t.sent).toHaveLength(cost === 0 ? 1 : 0);
    expect(t.watch.size).toBe(cost === 0 ? 1 : 0);
    expect(t.timers.filter(timer => !timer.cancelled)).toHaveLength(0);
    expect(t.scheduler.snapshot()).toEqual([]);
    expect(t.errors).toEqual([]);
  });

  it('静止判定通过后最后一次读取 live 跨过截止点也不投递', () => {
    const t = setup();
    t.options.quiescent = () => {
      t.options.live = () => { t.state.now++; return t.state.live; };
      return true;
    };
    t.watch.schedule('s');
    t.advance(HOUR - 1);
    expect(t.state.now).toBe(AT + HOUR);
    expect(t.sent).toEqual([]);
    expect(t.watch.size).toBe(0);
    expect(t.scheduler.snapshot()).toEqual([]);
  });

  const changes: [string, (state: ReturnType<typeof setup>['state']) => void][] = [
    ['撤下顾问', s => { s.view = undefined; }],
    ['失去 TTL 证据', s => { s.view = { ...s.view!, ttlMs: undefined }; }],
    ['压缩清零', s => { s.view = { ...s.view!, used: 0 }; }],
    ['用量失效', s => { s.view!.used = Infinity; }],
    ['原地换成仍在窗口内的另一回复', s => { s.view!.lastAssistantAt++; }],
    ['时钟退回窗口之前', s => { s.now -= 2 * MIN; }],
  ];
  it.each(changes)('静止判定期间%s，旧检查不能发送', (_, change) => {
    const t = setup();
    t.options.quiescent = () => { change(t.state); return true; };
    t.watch.schedule('s');
    t.advance(51 * MIN);
    expect(t.sent).toEqual([]);
    expect(t.watch.size).toBe(0);
    expect(t.scheduler.snapshot()).toEqual([]);
    expect(t.errors).toEqual([]);
  });

  it.each(['重排', '禁用', '关闭'])('首次登记读取 live 时同步%s，外层不得另挂计时', action => {
    const t = setup();
    const live = t.options.live;
    t.options.live = id => {
      t.options.live = live;
      if (action === '重排') t.watch.schedule(id);
      if (action === '禁用') t.watch.setIdleCompact({ enabled: false });
      if (action === '关闭') t.watch.dispose();
      return live(id);
    };
    t.watch.schedule('s');
    const count = action === '重排' ? 1 : 0;
    expect(t.timers).toHaveLength(count);
    expect(t.watch.size).toBe(count);
    expect(t.scheduler.snapshot()).toHaveLength(count);
    t.watch.dispose();
    expect(t.timers.every(timer => timer.cancelled)).toBe(true);
    expect(t.scheduler.snapshot()).toEqual([]);
  });

  it('重排撤观测时同步关闭，不再访问已关闭的宿主顾问', () => {
    const t = setup();
    t.watch.schedule('s');
    t.options.scheduler = {
      observe: job => t.scheduler.observe(job),
      unobserve: job => {
        const removed = t.scheduler.unobserve(job);
        t.watch.dispose();
        return removed;
      },
    };
    t.options.advisor = vi.fn(t.options.advisor);
    t.watch.schedule('s');
    expect(t.options.advisor).not.toHaveBeenCalled();
    expect(t.watch.size).toBe(0);
    expect(t.scheduler.snapshot()).toEqual([]);
  });

  it.each(['关闭', '关闭并注销 live', '同一 live 重排'])('撤观测同步通知触发%s，旧回调不再读取宿主', async action => {
    const scheduler = new Scheduler({ changeThrottleMs: 0 });
    const t = setup(IDLE_COMPACT_DEFAULT, scheduler);
    scheduler.startForTest();
    t.watch.schedule('s');
    const live = vi.fn(t.options.live);
    const advisor = vi.fn(t.options.advisor);
    Object.assign(t.options, { live, advisor });
    const rearm = action === '同一 live 重排';
    const observed: number[] = [];
    // Scheduler 会捕获监听器异常。只在首次撤观测时重入，等同步通知返回后再断言。
    const unsubscribe = scheduler.onChange(() => {
      observed.push(scheduler.snapshot().length);
      if (observed.length !== 1) return;
      if (rearm) {
        t.watch.schedule('s');
      } else {
        t.watch.dispose();
        if (action === '关闭并注销 live') live.mockImplementation(() => { throw new Error('live 已注销'); });
      }
    });
    try {
      t.advance(50 * MIN);
      expect(observed).toEqual(rearm ? [0, 1] : [0]);
      expect(t.sent).toEqual([]);
      expect(t.watch.size).toBe(rearm ? 1 : 0);
      expect(t.timers.filter(timer => !timer.cancelled)).toHaveLength(rearm ? 1 : 0);
      expect(t.errors).toEqual([]);
      expect([live.mock.calls.length, advisor.mock.calls.length]).toEqual(rearm ? [1, 1] : [0, 0]);
      if (rearm) {
        t.advance(0);
        expect(t.sent).toHaveLength(1);
      }
    } finally {
      unsubscribe();
      t.watch.dispose();
      await scheduler.shutdown();
    }
    expect(t.watch.size).toBe(0);
    expect(scheduler.snapshot()).toEqual([]);
  });

  it('到点读取顾问时新消息已在同一 live 重排，早到分支不能删除新登记再开计时', () => {
    const t = setup();
    t.watch.schedule('s');
    const advisor = t.options.advisor;
    t.options.advisor = id => {
      t.options.advisor = advisor;
      t.watch.onMessage(id, 'user');
      t.state.view!.lastAssistantAt = t.state.now;
      t.watch.schedule(id);
      return advisor(id);
    };
    t.advance(50 * MIN);
    expect(t.sent).toEqual([]);
    expect(t.timers.filter(timer => !timer.cancelled)).toHaveLength(1);
    expect(t.scheduler.snapshot()).toHaveLength(1);
    t.watch.dispose();
    expect(t.timers.every(timer => timer.cancelled)).toBe(true);
    expect(t.scheduler.snapshot()).toEqual([]);
  });

  it('最后读取 live 时同周期重排，旧检查不能抢占新登记', () => {
    const t = setup();
    const live = t.options.live;
    t.options.quiescent = () => {
      t.options.quiescent = () => true;
      t.options.live = id => {
        t.options.live = live;
        t.watch.schedule(id);
        return live(id);
      };
      return true;
    };
    t.fire();
    expect(t.sent).toEqual([]);
    expect(t.scheduler.snapshot()).toHaveLength(1);
    t.advance(0);
    expect(t.sent).toHaveLength(1);
    expect(t.scheduler.snapshot()).toEqual([]);
    t.watch.dispose();
    expect(t.watch.size).toBe(0);
  });

  const idle = () => ({
    state: createEngineSessionState(), pendingCards: 0, driver: { alive: true, idle: true },
    hasBackground: () => false, isCompacting: () => false, hasRunningDelegateJobs: () => false,
  });
  const blocks: [string, (s: ReturnType<typeof idle>) => void][] = [
    ['未开轮的忙驱动', s => { s.driver.idle = false; }],
    ['运行中', s => { s.state.turn = start('u').data; }],
    ['队列', s => { s.state.queue.push({ messageId: 'u', content: [], mode: 'queue', at: AT }); }],
    ['held', s => { s.state.queue.push({ messageId: 'u', content: [], mode: 'queue', at: AT, state: 'held' }); }],
    ['请求', s => { s.state.requests.push({ kind: 'question', questions: [], requestId: 'r', at: AT }); }],
    ['卡片', s => { s.pendingCards++; }],
    ['引擎压缩', s => { s.state.compaction = running.data; }],
    ['宿主压缩', s => { s.isCompacting = () => true; }],
    ['后台任务', s => { s.hasBackground = () => true; }],
    ['委派', s => { s.hasRunningDelegateJobs = () => true; }],
  ];
  it.each(blocks)('到点用实时空闲判定拦截%s', (_, block) => {
    const t = setup();
    const input = idle();
    t.options.quiescent = id => isSessionIdleForRetry(id, input);
    t.watch.schedule('s');
    block(input);
    t.advance(50 * MIN);
    expect(t.sent).toEqual([]);
    expect(t.watch.size).toBe(0);
  });

  it('冷会话即便满足重试谓词也不能安排或发送，同 ID 换驱动不能继承计时', () => {
    const t = setup();
    t.options.quiescent = id => isSessionIdleForRetry(id, { ...idle(), driver: undefined });
    expect(t.options.quiescent('s')).toBe(true);
    t.state.live = undefined;
    t.watch.schedule('s');
    expect(t.timers).toHaveLength(0);
    for (const replacement of [undefined, {}]) {
      t.state.live = {};
      t.state.view!.lastAssistantAt = t.state.now;
      t.watch.schedule('s');
      t.state.live = replacement;
      t.advance(50 * MIN);
      expect(t.sent).toEqual([]);
      expect(t.watch.size).toBe(0);
    }
  });

  it('消息取消，重用相同句柄和 ID 时旧回调及迟到退出不能撤新计时', () => {
    const t = setup();
    const run: (() => void)[] = [];
    t.options.setTimer = (fn, _, value) => { run.push(() => fn(value)); return 1; };
    t.options.clearTimer = vi.fn();
    const first = t.state.live;
    t.watch.schedule('s');
    t.watch.onMessage('s', 'user');
    expect(t.options.clearTimer).toHaveBeenCalledWith(1);
    expect(t.scheduler.snapshot()).toEqual([]);
    t.state.live = {};
    t.watch.schedule('s');
    t.watch.forget('s', first);
    t.advance(50 * MIN);
    run[0]();
    expect(t.sent).toEqual([]);
    expect(t.scheduler.snapshot()).toHaveLength(1);
    run[1]();
    expect(t.sent).toHaveLength(1);
  });

  it('比用户消息早 1 ms 的助手用量不能登记，也不能在到点被换回', () => {
    const t = setup();
    t.advance(1);
    t.watch.onMessage('s', 'user');
    t.watch.schedule('s');
    expect(t.timers).toHaveLength(0);
    t.state.view!.lastAssistantAt = t.state.now;
    t.watch.schedule('s');
    expect(t.timers).toHaveLength(1);
    t.state.view!.lastAssistantAt = AT;
    t.advance(50 * MIN);
    expect(t.sent).toEqual([]);
    expect(t.watch.size).toBe(0);
    expect(t.scheduler.snapshot()).toEqual([]);
  });

  it('宿主按消息和回合过滤，同毫秒旧用量不能重排，新回复可以释放后重排', () => {
    const t = setup();
    let mirror = createEngineSessionState();
    let expected = 'first';
    let seq = 0;
    const fold = (event: EngineEvent) => {
      mirror = applyEngineEvent(mirror, { ...event, seq: ++seq });
    };
    const usage = (turnId: string, explicit = true) => fold({
      ...base, kind: 'usage', turnId, data: {
        requestId: turnId, turnId: explicit ? turnId : undefined, scope: 'main', at: AT, input: 20_000, output: 0,
        cacheRead: 0, cacheWrite: 30_000, cacheWrite1h: 30_000,
      },
    });
    t.options.advisor = () => {
      const turn = mirror.lastTurn;
      if (mirror.turn || !turn?.messageIds.includes(expected)) return;
      const u = mirror.usage.find(item => item.scope === 'main' && item.turnId === turn.turnId);
      if (!u || !u.cacheWrite1h) return;
      return { used: (u.input ?? 0) + (u.cacheWrite ?? 0), lastAssistantAt: u.at, ttlMs: HOUR };
    };
    fold(start(expected, 'old'));
    usage('old');
    fold(end('old'));
    t.watch.schedule('s');
    expect(t.scheduler.snapshot()).toHaveLength(1);

    expected = 'second';
    t.watch.onMessage('s', expected);
    expect(t.timers[0].cancelled).toBe(true);
    t.watch.setIdleCompact({ enabled: true }); // 新消息尚未开轮，镜像仍保留上一轮。
    expect(t.watch.size).toBe(0);
    fold(start(expected, 'new'));
    fold(end('new'));
    usage('old'); // 旧轮修正晚到，时间戳与新消息相同。
    expect(mirror.usage).toEqual([]);
    usage('new', false); // 运行时可以补事件外层 turnId，不能据此认定驱动明确标记了归属。
    expect(mirror.usage).toHaveLength(1);
    t.watch.schedule('s');
    expect(t.timers).toHaveLength(1);
    expect(t.scheduler.snapshot()).toEqual([]);

    usage('new');
    t.watch.schedule('s');
    expect(t.scheduler.snapshot()).toHaveLength(1);
    t.watch.setIdleCompact({ minTokens: 50_000 });
    expect(t.timers.map(timer => timer.cancelled)).toEqual([true, true, false]);
    t.timers[0].run();
    t.timers[1].run();
    t.advance(50 * MIN);
    expect(t.sent).toHaveLength(1);
    expect(t.scheduler.snapshot()).toEqual([]);
    t.watch.forget('s', t.state.live);
    expect(t.watch.size).toBe(0);
  });

  it('静止检查期间用户接手或驱动被替换，不得沿用检查前的实例发送', () => {
    for (const action of ['message', 'replace']) {
      const t = setup();
      t.options.quiescent = id => {
        if (action === 'message') t.watch.onMessage(id, 'user');
        else t.state.live = {};
        return true;
      };
      t.fire();
      expect(t.sent).toEqual([]);
      expect(t.watch.size).toBe(0);
    }
  });

  it('静止判定异常时释放计时，错误回调抛错不影响其他会话重排和广播', () => {
    const t = setup();
    t.options.sessions = () => ['s', 'other'];
    t.options.quiescent = id => {
      if (id === 's') throw new Error('状态不可用');
      return true;
    };
    t.options.onError = async (id, error) => {
      t.errors.push([id, (error as Error).message]);
      throw new Error('上报失败');
    };
    t.fire();
    expect(t.watch.size).toBe(0);
    t.watch.setIdleCompact({ enabled: true });
    expect(t.errors).toEqual([['s', '状态不可用'], ['s', '状态不可用']]);
    expect(t.broadcast).toHaveBeenCalledOnce();
    expect(t.scheduler.snapshot()).toMatchObject([{ owner: 'session:other' }]);
    t.advance(0);
    expect(t.sent).toHaveLength(1);
  });

  it('关闭移除全部计时、观测与在途标记，重复关闭或晚到回调不复活', () => {
    const t = setup();
    t.fire();
    t.watch.schedule('other');
    expect(t.watch.size).toBe(2);
    t.watch.dispose();
    t.watch.dispose();
    t.watch.schedule('s');
    t.timers[1].run();
    expect(t.timers[1].cancelled).toBe(true);
    expect(t.scheduler.snapshot()).toEqual([]);
    expect(t.watch.size).toBe(0);
    expect(t.sent).toHaveLength(1);
    expect(() => t.watch.setIdleCompact({ enabled: true })).toThrow('已关闭');
  });
});

describe('闲置设置', () => {
  it('禁用时不枚举未登记的会话、不检查静止或报错，只广播一次', () => {
    const t = setup();
    const sessions = vi.fn(() => ['a', 'b', 'c']);
    const quiescent = vi.fn((id: string) => {
      if (id === 'b') throw new Error('状态不可用');
      return true;
    });
    const onError = vi.fn(t.options.onError);
    Object.assign(t.options, { sessions, quiescent, onError });
    t.watch.setIdleCompact({ enabled: false });
    expect([sessions.mock.calls.length, quiescent.mock.calls.length, onError.mock.calls.length]).toEqual([0, 0, 0]);
    expect(t.broadcast).toHaveBeenCalledOnce();
    expect(t.broadcast).toHaveBeenCalledWith({ ...IDLE_COMPACT_DEFAULT, enabled: false });
    expect(t.timers).toHaveLength(0);
    expect(t.scheduler.snapshot()).toEqual([]);
    expect(t.watch.size).toBe(0);
  });

  it.each(['宿主可用', 'advisor 已注销', 'live 已注销'])('显式禁用后主动排期（%s），不读宿主、不抛错也不报错', state => {
    const t = setup();
    t.watch.setIdleCompact({ enabled: false });
    const advisor = vi.fn(t.options.advisor);
    const live = vi.fn(t.options.live);
    if (state === 'advisor 已注销') advisor.mockImplementation(() => { throw new Error(state); });
    if (state === 'live 已注销') live.mockImplementation(() => { throw new Error(state); });
    Object.assign(t.options, { advisor, live });
    const escaped: unknown[] = [];
    try { t.watch.schedule('s'); } catch (error) { escaped.push(error); }
    expect(t.errors).toEqual([]);
    expect(escaped).toEqual([]);
    expect([advisor.mock.calls.length, live.mock.calls.length]).toEqual([0, 0]);
    expect(t.timers).toHaveLength(0);
    expect(t.scheduler.snapshot()).toEqual([]);
    expect(t.watch.size).toBe(0);
    expect(t.sent).toEqual([]);
  });

  it('载入时取共享默认值，部分设置先持久化再广播，读写对象隔离', () => {
    const t = setup({ enabled: 1, minTokens: -1 });
    expect(t.watch.idleCompactSettings()).toEqual(IDLE_COMPACT_DEFAULT);
    const order: string[] = [];
    t.write.mockImplementation(value => { order.push('store'); value.enabled = false; });
    t.broadcast.mockImplementation(value => { order.push('context'); value.minTokens = 1; });
    const saved = t.watch.setIdleCompact({ minTokens: 10_000.4 });
    expect(saved).toEqual({ enabled: true, minTokens: 10_000 });
    expect(order).toEqual(['store', 'context']);
    saved.enabled = false;
    t.watch.idleCompactSettings().minTokens = 1;
    expect(t.watch.idleCompactSettings()).toEqual({ enabled: true, minTokens: 10_000 });
    expect(t.watch.setIdleCompact({ enabled: false })).toEqual({ enabled: false, minTokens: 10_000 });
    expect(t.watch.setIdleCompact({ minTokens: 1_000_000 })).toEqual({ enabled: false, minTokens: 1_000_000 });
  });

  it('拒绝无效补丁和写入失败，不广播、不变更内存或原计划', () => {
    const t = setup();
    t.watch.schedule('s');
    for (const patch of [null, [], {}, '1', { enabled: 'false' }, { minTokens: NaN }, { minTokens: '50000' },
      { minTokens: 9999 }, { enabled: false, minTokens: 1_000_001 }]) {
      expect(() => t.watch.setIdleCompact(patch)).toThrow('设置无效');
    }
    expect(t.write).not.toHaveBeenCalled();
    t.write.mockImplementation(() => { throw new Error('无法写入'); });
    expect(() => t.watch.setIdleCompact({ enabled: false })).toThrow('无法写入');
    expect(t.broadcast).not.toHaveBeenCalled();
    expect(t.watch.idleCompactSettings()).toEqual(IDLE_COMPACT_DEFAULT);
    expect(t.timers).toHaveLength(1);
    expect(t.timers[0].cancelled).toBe(false);
    t.advance(50 * MIN);
    expect(t.sent).toHaveLength(1);
  });

  it('仅重排可用会话，关停撤观测，调整阈值后在未过期窗口补检一次', () => {
    const t = setup({ enabled: false });
    t.options.sessions = () => ['busy', 's', 'cold'];
    t.options.live = id => id === 'cold' ? undefined : t.state.live;
    t.options.quiescent = id => id !== 'busy';
    t.watch.schedule('s');
    expect(t.timers).toHaveLength(0);
    expect(t.watch.size).toBe(0);
    t.watch.setIdleCompact({ enabled: true });
    expect(t.scheduler.snapshot()).toMatchObject([{ owner: 'session:s' }]);
    t.watch.setIdleCompact({ enabled: false });
    expect(t.scheduler.snapshot()).toEqual([]);
    expect(t.timers[0].cancelled).toBe(true);
    t.advance(52 * MIN);
    t.timers[0].run();
    expect(t.sent).toEqual([]);
    t.watch.setIdleCompact({ enabled: true, minTokens: 50_001 });
    t.advance(0);
    expect(t.sent).toEqual([]);
    t.watch.setIdleCompact({ minTokens: 50_000 });
    expect(t.timers.at(-1)?.at).toBe(t.state.now);
    t.advance(0);
    expect(t.sent).toHaveLength(1);
    t.watch.setIdleCompact({ enabled: false });
    t.watch.setIdleCompact({ enabled: true });
    t.advance(0);
    expect(t.sent).toHaveLength(1);
    t.watch.onEvent(start(t.sent[0].messageId));
    expect(t.watch.onEvent(end())?.quiet).toBe(true);
  });
});

describe('闲置轮归属', () => {
  const quietEffects = ['sessions.changed', 'context'];
  const normalEffects = ['unread', 'pin', 'sessions.changed', 'peer', 'turn-end', 'context'];

  it('按实际消息、会话、epoch 和回合消费一次，不匹配的收尾保留正常通知', () => {
    const t = setup();
    t.fire();
    const check = t.sent[0].messageId;
    t.watch.onMessage('s', check);
    t.watch.onEvent(start('伪造相同来源'));
    expect(t.watch.onEvent(end())).toBeUndefined();
    t.watch.onEvent(start(check));
    t.watch.onEvent(start(check, 'duplicate'));
    expect(t.watch.onEvent({ ...end(), sessionId: 'other' })).toBeUndefined();
    expect(t.watch.onEvent({ ...end(), epoch: 'old' })).toBeUndefined();
    expect(effects(t.watch.onEvent(end('other')))).toEqual(normalEffects);
    const result = t.watch.onEvent(end());
    expect(result).toEqual({ quiet: true, resume: false });
    expect(effects(result)).toEqual(quietEffects);
    expect(t.watch.onEvent(end())).toBeUndefined();
    t.watch.schedule('s');
    expect(t.timers).toHaveLength(1);
    t.watch.onMessage('s', 'user');
    t.state.view!.lastAssistantAt = t.state.now;
    t.fire();
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1].messageId).not.toBe(check);
  });

  it('用户消息合并在同一轮或投递期间接手，均不吞正常收尾', () => {
    const t = setup();
    t.fire();
    const mixed = start(t.sent[0].messageId);
    mixed.data.messageIds.push('user');
    t.watch.onEvent(mixed);
    expect(effects(t.watch.onEvent(end()))).toEqual(normalEffects);
    t.state.view!.lastAssistantAt = t.state.now;
    t.fire();
    t.watch.onMessage('s', 'user');
    t.watch.onEvent(start(t.sent[1].messageId));
    expect(effects(t.watch.onEvent(end()))).toEqual(normalEffects);
  });

  it.each(['check', 'compact'])('用户在 %s 轮插话撤销 quiet，不自动续跑', stage => {
    const t = setup();
    t.fire();
    t.watch.onEvent(start(t.sent[0].messageId));
    if (stage === 'compact') {
      const request = t.watch.onEvent(end(), '重点')!.compact!;
      expect(t.watch.bindCompact(request, running)).toBe(true);
    }
    t.watch.onMessage('s', 'user');
    const result = t.watch.onEvent(end(stage), '未处理的请求');
    expect(result).toEqual({ quiet: false, resume: false });
    expect(effects(result)).toEqual(normalEffects);
    expect(t.watch.size).toBe(0);
    t.state.view!.lastAssistantAt = t.state.now;
    t.fire();
    expect(t.sent).toHaveLength(2);
  });

  it.each(['interrupted', 'error', 'compacted', 'auto', 'running', 'drain', 'replace'] as const)('%s 不重复发起压缩或续跑', mode => {
    const t = setup();
    t.fire();
    t.watch.onEvent(start(t.sent[0].messageId));
    if (mode === 'drain') t.options.quiescent = () => false;
    if (mode === 'replace') t.state.live = {};
    if (mode === 'running') t.watch.onEvent({ ...running, turnId: 'check', data: { phase: 'running', trigger: 'auto' } });
    if (mode === 'auto') t.watch.onEvent({ ...running, turnId: 'check', data: { phase: 'done', trigger: 'auto' } });
    const result = t.watch.onEvent(end('check', {
      outcome: mode === 'error' || mode === 'interrupted' ? mode : 'ok', compacted: mode === 'compacted',
    }), '');
    expect(result).toEqual({ quiet: true, resume: false });
    expect(effects(result)).toEqual(quietEffects);
  });

  it('用真实 DecisionHost 消费焦点，只为本次请求确认的压缩轮静默收尾', () => {
    const t = setup();
    const host = createDecisionHost({ store: new DecisionStore(process.env.COSYEE_HOME!) });
    const call = (focus: string) => host.request_compaction({ name: 'request_compaction', args: { focus }, sessionId: 's' });
    t.fire();
    t.watch.onEvent(start(t.sent[0].messageId));
    call('旧');
    call('保留\n   重点');
    t.watch.onEvent({ ...running, turnId: 'other', data: { trigger: 'auto', phase: 'done' } });
    const result = t.watch.onEvent(end(), host.takeCompactRequest('s'));
    expect(result).toEqual({ quiet: true, resume: false, compact: { sessionId: 's', origin: 'idle', focus: '保留 重点' } });
    expect(host.takeCompactRequest('s')).toBeNull();
    const request = result!.compact!;
    expect(t.watch.onEvent(end(), '重复')).toBeUndefined();
    expect(t.watch.onEvent(end('other'))).toBeUndefined();
    expect(t.watch.bindCompact({ ...request }, running)).toBe(false);
    expect(t.watch.bindCompact(request, { ...running, epoch: 'old' })).toBe(false);
    expect(t.watch.bindCompact(request, { ...running, sessionId: 'other' })).toBe(false);
    expect(t.watch.bindCompact(request, { ...running, data: { ...running.data, trigger: 'auto' } })).toBe(false);
    expect(t.watch.bindCompact(request, { ...running, data: { ...running.data, origin: 'request' } })).toBe(false);
    expect(t.watch.bindCompact(request, running)).toBe(true);
    expect(t.watch.bindCompact(request, { ...running, turnId: 'other' })).toBe(false);
    expect(t.watch.finishCompact(request)).toBeUndefined();
    const compactEnd = t.watch.onEvent(end('compact', { outcome: 'ok', compacted: true }), '再次压缩');
    expect(compactEnd).toEqual({ quiet: true, resume: false });
    expect(effects(compactEnd)).toEqual(quietEffects);
    expect(t.watch.onEvent(end('compact'))).toBeUndefined();
    t.watch.schedule('s');
    expect(t.timers).toHaveLength(1);
  });

  it('无重点请求仍压缩，拒绝或无压缩轮按请求原件释放，不能影响下一轮', () => {
    const t = setup();
    t.fire();
    t.watch.onEvent(start(t.sent[0].messageId));
    const request = t.watch.onEvent(end(), '')!.compact!;
    expect(request).toEqual({ sessionId: 's', origin: 'idle', focus: '' });
    expect(t.watch.finishCompact({ ...request })).toBeUndefined();
    expect(t.watch.finishCompact(request)).toEqual({ quiet: true, resume: false });
    expect(t.watch.finishCompact(request)).toBeUndefined();
    expect(t.watch.bindCompact(request, running)).toBe(false);
    expect(t.watch.onEvent(end('compact'))).toBeUndefined();
  });

  it('同步重入 schedule、发送、开轮与收尾，晚到的 Promise 不恢复已消费标记', async () => {
    const t = setup();
    const results: (IdleTurnEnd | undefined)[] = [];
    t.options.send = async (id, message) => {
      t.watch.schedule(id);
      t.watch.onMessage(id, message.messageId);
      t.watch.onEvent(start(message.messageId));
      results.push(t.watch.onEvent(end()));
      return { state: 'started', turnId: 'check' };
    };
    t.fire();
    await Promise.resolve();
    expect(results).toEqual([{ quiet: true, resume: false }]);
    expect(t.watch.onEvent(end())).toBeUndefined();
    expect(t.timers).toHaveLength(1);
  });

  it.each(['throw', 'reject', 'duplicate', 'steered'] as const)('发送 %s 回滚 quiet 并上报，本周期不重复尝试', async failure => {
    const t = setup();
    t.options.send = (_, message) => {
      t.sent.push(message);
      if (failure === 'throw') throw new Error('拒绝');
      if (failure === 'reject') return Promise.reject(new Error('拒绝'));
      return Promise.resolve({ state: failure });
    };
    t.fire();
    await Promise.resolve();
    expect(t.errors).toHaveLength(1);
    t.watch.onEvent(start(t.sent[0].messageId));
    expect(t.watch.onEvent(end())).toBeUndefined();
    t.watch.schedule('s');
    t.advance(0);
    expect(t.sent).toHaveLength(1);
    expect(t.scheduler.snapshot()).toEqual([]);
  });

  it('旧发送晚拒绝不回滚同 ID 的新轮，queued 按实际开轮认领', async () => {
    const t = setup();
    let reject!: (error: Error) => void;
    t.options.send = () => new Promise<SendResult>((_, fail) => { reject = fail; });
    t.fire();
    t.watch.forget('s');
    t.state.live = {};
    t.state.view!.lastAssistantAt = t.state.now;
    t.options.send = async (_, message) => { t.sent.push(message); return { state: 'queued' }; };
    t.fire();
    reject(new Error('旧结果'));
    await Promise.resolve();
    t.watch.onEvent(start(t.sent[0].messageId));
    expect(t.watch.onEvent(end())).toEqual({ quiet: true, resume: false });
    expect(t.errors).toEqual([]);
  });
});

describe('驱动回收与闲置预压缩', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each(['回收', '保活', '压缩', '用户接手', '保活后预压缩'])('第 30 分钟%s，第 50 分钟不唤醒冷会话', async mode => {
    const root = process.env.COSYEE_HOME!;
    vi.stubEnv('COSYEE_CLAUDE', path.join(root, 'fake-claude'));
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const scheduler = new Scheduler();
    scheduler.startForTest();
    const cli = new FakeClaude(root);
    let background = mode !== '回收';
    const adapter = createClaudeAdapter({
      machine: 'local', baseHome: root, version: async () => '2.1.351',
      idle: { scheduler, hasBackground: () => background },
      accounts: {
        listAsync: async () => ({ list: [{ id: 'one', label: 'one', name: null, plan: null,
          loggedIn: true, disabled: false, isDefault: true, active: true }] }),
        dirFor: () => null, activeId: () => 'one', subagentClaudeId: () => 'one',
        sessionAccountState: () => ({ id: 'one', missing: false }),
      },
    });
    const registry = createHostTestRegistry([adapter], {
      machine: 'local', workRoot: root, spawn: cli.spawn, mcp: [], skills: [],
    });
    const sid = randomUUID();
    const usage: IdleAdvisorView = { lastAssistantAt: 0, used: 0 };
    const events: EngineEvent[] = [];
    const errors: unknown[] = [];
    const finished: (IdleTurnEnd | undefined)[] = [];
    const decisions = createDecisionHost({ store: new DecisionStore(root) });
    let compact: IdleCompactRequest | undefined;
    let session: Session;
    const sessions = new MainSessions(registry, () => ({
      onError: e => errors.push(e),
      onEvent(event) {
        events.push(event);
        if (event.kind === 'usage' && event.data.scope === 'main') {
          const u = event.data;
          usage.used = (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
          usage.lastAssistantAt = u.at;
          usage.ttlMs = (u.cacheWrite1h ?? 0) > 0 ? HOUR : undefined;
        }
        if (event.kind === 'compaction' && event.data.phase === 'done') usage.used = 0;
        if (mode === '保活后预压缩' && event.kind === 'turn.start' && finished.length === 1) {
          decisions.request_compaction({ name: 'request_compaction', sessionId: sid, args: { focus: '保留进展' } });
        }
        if (compact && event.kind === 'compaction' && event.data.phase === 'running') watch.bindCompact(compact, event);
        const result = watch.onEvent(event, event.kind === 'turn.end' ? decisions.takeCompactRequest(sid) : null);
        if (event.kind === 'turn.end') {
          finished.push(result);
          if (result?.compact) {
            compact = result.compact;
            void session.invoke('compact', 'start', { focus: compact.focus }).catch(e => errors.push(e));
          }
          watch.schedule(sid);
        }
      },
    }));
    const watch = new IdleCompact({
      now: Date.now, scheduler, setTimer: (fn, ms, value) => setTimeout(fn, ms, value),
      clearTimer: handle => clearTimeout(handle as NodeJS.Timeout),
      store: { get: () => IDLE_COMPACT_DEFAULT, set() {} }, broadcast() {},
      sessions: () => [sid], live: () => session?.live, advisor: () => usage,
      quiescent: id => !background && !session.busy && isSessionIdleForRetry(id, sessions.peek(id)!.retryIdle()),
      send: (id, message) => sessions.peek(id)!.send(message),
      onError: (_, e) => { errors.push(e); },
    });
    try {
      const main = await sessions.open({ type: adapter.type, cwd: root, sessionId: sid });
      session = await registry.session(sid);
      cli.scripts.push([{ kind: 'gate', id: 'first' }]);
      await main.send({ messageId: randomUUID(), content: [{ type: 'text', text: '开始' }] });
      const proc = cli.processes.at(-1)!;
      proc.send({ type: 'assistant', message: {
        role: 'assistant', id: randomUUID(), content: [{ type: 'text', text: '完成' }],
        usage: { input_tokens: 20_000, cache_creation_input_tokens: 30_000,
          cache_creation: { ephemeral_1h_input_tokens: 30_000 } },
      } });
      cli.wait('first').release();
      await vi.waitFor(() => expect(finished).toHaveLength(1), { interval: 1 });
      expect(usage).toMatchObject({ used: 50_000, ttlMs: HOUR });
      expect(watch.size).toBe(1);
      const at = usage.lastAssistantAt;
      const until = (ms: number) => vi.advanceTimersByTimeAsync(at + ms - Date.now());
      // 回收从 turn.end 计，缓存从最后一条有效 usage 计。两者可能相差几毫秒。
      const idleAt = main.state.lastTurn!.endedAt;
      const reclaim = scheduler.snapshot().find(job => job.baseId === 'session.claude.idle-reclaim');
      expect(reclaim?.nextAt).toBe(idleAt + 30 * MIN);
      await until(idleAt - at + 30 * MIN - 1);
      expect(proc.stopped).toBe(false);
      await until(idleAt - at + 30 * MIN);
      expect(proc.stopped).toBe(mode === '回收');
      background = false;
      expect(sessions.peek(sid)).toBe(main);
      if (mode === '回收') {
        expect(session.live).toBeUndefined();
        expect(events.some(e => e.kind === 'closed')).toBe(true);
        expect(watch.size).toBe(0);
        expect(scheduler.snapshot()).toEqual([]);
        watch.setIdleCompact({ enabled: true });
        expect(watch.size).toBe(0);
      } else {
        expect(session.live).toBeDefined();
        if (mode === '压缩') {
          await main.session.invoke('compact', 'start', { focus: '重点' });
          await vi.waitFor(() => expect(finished).toHaveLength(2), { interval: 1 });
          expect(usage.used).toBe(0);
        } else if (mode === '用户接手') {
          const messageId = randomUUID();
          watch.onMessage(sid, messageId);
          expect(watch.size).toBe(0);
          await main.send({ messageId, content: [{ type: 'text', text: '继续' }] });
          await vi.waitFor(() => expect(finished).toHaveLength(2), { interval: 1 });
        }
      }
      const count = cli.requests.length, processes = cli.processes.length;
      await until(50 * MIN - 1);
      expect(cli.requests).toHaveLength(count);
      await until(50 * MIN);
      const check = mode === '保活' || mode === '保活后预压缩';
      if (check) {
        await vi.waitFor(() => expect(finished).toHaveLength(mode === '保活' ? 2 : 3), { interval: 1 });
        expect(finished[1]).toMatchObject({ quiet: true, resume: false });
        expect(cli.requests[count].messages[0].content).toEqual([{ type: 'text', text: idleCheckText() }]);
        expect(events.some(e => e.kind === 'message' && (e.data as { origin?: string }).origin === 'idle-check')).toBe(true);
      }
      if (mode === '保活后预压缩') {
        expect(finished[2]).toEqual({ quiet: true, resume: false });
        expect(cli.requests[count + 1].messages[0].content).toEqual([{ type: 'text', text: '/compact 保留进展' }]);
        expect(cli.requests).toHaveLength(count + 2);
      } else {
        expect(cli.requests).toHaveLength(count + (check ? 1 : 0));
        expect(cli.processes).toHaveLength(processes);
      }
      expect(errors).toEqual([]);
    } finally {
      watch.dispose();
      await sessions.dispose();
      await registry.dispose();
      await scheduler.shutdown();
    }
    expect(watch.size).toBe(0);
    expect(scheduler.snapshot()).toEqual([]);
  });
});
