import { describe, expect, it } from 'vitest';
import {
  applyEngineEvent, createEngineSessionState, type EngineEvent, type EngineEventBase,
  type EngineEventMap, type EngineSessionState, type EngineUsage,
} from '@cosyee/shared';

const base: EngineEventBase = { v: 1, sessionId: 's', epoch: 'e', seq: 1, ts: 10 };
const turn = { turnId: 'one', startedBy: 'message' as const, startedAt: 10, messageIds: ['m'] };
const error = { code: 'AUTH_REQUIRED', message: '请登录', retryable: false };
const usage: EngineUsage = {
  requestId: 'u', at: 11, scope: 'main', input: null, output: null, cacheRead: null, cacheWrite: null,
};
type Payload = { [K in keyof EngineEventMap]: { kind: K; data: EngineEventMap[K] } }[keyof EngineEventMap];
const events: EngineEvent[] = ([
  { kind: 'status', data: { status: 'starting' } },
  { kind: 'turn.start', data: turn },
  { kind: 'message', data: { type: 'cosyee_user', id: 'm' } },
  { kind: 'settings', data: { model: 'm1', effort: 'low' } },
  { kind: 'phase', data: { phase: 'tool', toolUseId: 't' } },
  { kind: 'queue', data: { items: [{ at: 10, messageId: 'later', content: [], mode: 'queue' }] } },
  { kind: 'request', data: { kind: 'question', requestId: 'p', questions: [{ question: '第一版', options: [] }], at: 11 } },
  { kind: 'request', data: { kind: 'question', requestId: 'q', questions: [], at: 12 } },
  { kind: 'request', data: { kind: 'question', requestId: 'p', questions: [{ question: '第二版', options: [] }], at: 13 } },
  { kind: 'usage', data: usage },
  { kind: 'background', data: { tasks: [{ taskId: 'b', state: 'running' }] } },
  { kind: 'context', data: { usedTokens: 10, windowTokens: null, percent: null, estimated: true, asOf: 12 } },
  { kind: 'compaction', data: { phase: 'running', trigger: 'manual' } },
  { kind: 'egress', data: { mode: 'proxy', state: 'ok' } },
  { kind: 'notice', data: { level: 'warn', message: '提醒' } },
  { kind: 'settings', data: { effort: null, revision: 2 } },
  { kind: 'usage', data: { ...usage, requestId: 'v', scope: 'subagent' } },
  { kind: 'usage', data: { ...usage, input: 30 } },
  { kind: 'request.closed', data: { requestId: 'p', reason: 'answered' } },
  { kind: 'request.closed', data: { requestId: 'q', reason: 'cancelled' } },
  { kind: 'queue', data: { items: [] } },
  { kind: 'background', data: { tasks: [] } },
  { kind: 'compaction', data: { phase: 'done', trigger: 'manual', afterTokens: 4 } },
  { kind: 'turn.end', data: { outcome: 'error', error, text: '部分' } },
  { kind: 'closed', data: { reason: 'crashed', error, resumable: true } },
] satisfies Payload[]).map((e, i) => ({ ...base, ...e, seq: i + 1, ts: 10 + i, turnId: turn.turnId }));

function fold(batch: EngineEvent[], state: EngineSessionState = createEngineSessionState()) {
  return batch.reduce(applyEngineEvent, state);
}

describe('Engine 会话状态镜像', () => {
  it('重连后插话只记入消费编号，重复帧和其他轮的帧不改变开轮批次', () => {
    const message = { ...base, kind: 'message' as const, turnId: turn.turnId,
      data: { type: 'cosyee_user', mode: 'next', id: 'more' } };
    const state = applyEngineEvent(createEngineSessionState({ turn }), message);
    const resumed = applyEngineEvent(createEngineSessionState(), {
      ...base, kind: 'snapshot', data: { state: JSON.parse(JSON.stringify(state)), turnMessages: [] },
    });
    const repeated = applyEngineEvent(resumed, message);
    const ignored = applyEngineEvent(repeated, { ...message, turnId: 'other', data: { ...message.data, id: 'late' } });
    const ended = applyEngineEvent(ignored, { ...base, kind: 'turn.end', turnId: turn.turnId, data: { outcome: 'ok' } });
    expect(ended.lastTurn).toMatchObject({ messageIds: ['m'], consumedSteerIds: ['more'] });
  });
  it('初始状态互相独立，支持传入已知设置和出口', () => {
    const a = createEngineSessionState();
    const b = createEngineSessionState({ settings: { model: 'small' }, egress: { mode: 'proxy', state: 'blocked' } });
    expect(a).toMatchObject({
      status: 'idle', phase: null, turn: null, lastTurn: null, context: null, compaction: null,
      requests: [], queue: [], background: [], settings: {}, usage: [],
    });
    expect(b.settings.model).toBe('small');
    expect(b.egress.state).toBe('blocked');
    expect(a.queue).not.toBe(b.queue);
  });

  it('逐条折叠不修改入参，帧、提醒和未知事件不改状态', () => {
    let state = createEngineSessionState();
    for (const event of [...events, { ...base, kind: 'future', data: {} } as unknown as EngineEvent]) {
      const before = structuredClone({ event, state });
      const next = applyEngineEvent(state, event);
      expect(next).not.toBe(state);
      expect({ event, state }).toStrictEqual(before);
      if (['message', 'notice', 'future'].includes(event.kind)) expect(next).toEqual(state);
      state = next;
    }
  });

  it('同 id 更新待答请求和用量，settings 增量合并，队列和后台任务全量替换', () => {
    const active = fold(events.slice(0, 14));
    expect(active).toMatchObject({
      status: 'running', turn, lastTurn: null, phase: 'tool', phaseToolUseId: 't',
      queue: [{ messageId: 'later' }], requests: [{ requestId: 'p', questions: [{ question: '第二版' }] }, { requestId: 'q' }],
      background: [{ taskId: 'b', state: 'running' }], context: { usedTokens: 10, percent: null, estimated: true },
      compaction: { phase: 'running' }, egress: { mode: 'proxy', state: 'ok' },
    });
    const answered = fold(events.slice(14, 19), active);
    expect(answered.requests.map((r) => r.requestId)).toEqual(['q']);
    expect(answered.settings).toEqual({ model: 'm1', effort: null, revision: 2 });
    expect(answered.usage).toMatchObject([{ requestId: 'u', input: 30 }, { requestId: 'v', input: null }]);
    expect(fold(events)).toMatchObject({ queue: [], requests: [], background: [], compaction: { phase: 'done' } });
  });

  it('回合结束保留用量，迟到的同 requestId 覆盖原值，新 requestId 追加', () => {
    const ended = fold(events.slice(0, -1));
    expect(ended.turn).toBeNull();
    expect(ended.usage).toHaveLength(2);
    const corrected = applyEngineEvent(ended, {
      ...base, kind: 'usage', turnId: turn.turnId, data: { ...usage, input: 42 },
    });
    const added = applyEngineEvent(corrected, {
      ...base, kind: 'usage', turnId: turn.turnId, data: { ...usage, requestId: 'late' },
    });
    expect(ended.usage[0].input).toBe(30);
    expect(added.usage).toMatchObject([{ requestId: 'u', input: 42 }, { requestId: 'v' }, { requestId: 'late' }]);
  });

  it('新回合清空用量，上一回合的迟到修正不能混入当前回合', () => {
    const next = applyEngineEvent(fold(events), {
      ...base, kind: 'turn.start', turnId: 'two', data: { ...turn, turnId: 'two' },
    });
    expect(next.usage).toEqual([]);
    const late: EngineEvent = { ...base, kind: 'usage', turnId: 'one', data: { ...usage, input: 12 } };
    const current = applyEngineEvent(next, {
      ...base, kind: 'usage', turnId: 'two', data: { ...usage, requestId: 'current' },
    });
    expect(current.usage).toEqual([{ ...usage, requestId: 'current' }]);
    expect(applyEngineEvent(current, late)).toEqual(current);
    const ended = applyEngineEvent(current, { ...base, kind: 'turn.end', turnId: 'two', data: { outcome: 'ok' } });
    const older = { ...late, data: { ...usage, input: 99 } };
    expect(applyEngineEvent(ended, older)).toEqual(ended);
    const third = applyEngineEvent(ended, {
      ...base, kind: 'turn.start', turnId: 'three', data: { ...turn, turnId: 'three' },
    });
    expect(applyEngineEvent(third, older).usage).toEqual([]);
  });

  it('无 turnId 的用量在运行中归当前回合，空闲时归刚结束的回合', () => {
    const active = fold([
      { ...base, kind: 'turn.start', turnId: turn.turnId, data: turn },
      { ...base, kind: 'usage', data: usage },
    ]);
    expect(active.usage).toEqual([usage]);
    const ended = applyEngineEvent(active, { ...base, kind: 'turn.end', turnId: turn.turnId, data: { outcome: 'ok' } });
    const corrected = { ...usage, input: 42 };
    expect(applyEngineEvent(ended, { ...base, kind: 'usage', data: corrected }).usage).toEqual([corrected]);
  });

  it('旧 snapshot 缺少 usage 时补空数组，不沿用旧镜像，后续可继续记用量', () => {
    const legacy: Partial<EngineSessionState> = createEngineSessionState({ status: 'running', turn });
    delete legacy.usage;
    const restored = applyEngineEvent(fold(events), {
      ...base, kind: 'snapshot', data: { state: legacy as EngineSessionState, turnMessages: [] },
    });
    expect(restored.usage).toEqual([]);
    expect(restored.turn).toEqual(turn);
    const updated = applyEngineEvent(restored, { ...base, kind: 'usage', turnId: turn.turnId, data: usage });
    expect(updated.usage).toEqual([usage]);
    expect(legacy).not.toHaveProperty('usage');
  });

  it('收尾保留结果和时间，退出保留错误，新回合不被迟到的旧收尾覆盖', () => {
    const end = events.at(-2)!;
    const exited = fold(events);
    expect(exited).toMatchObject({
      status: 'exited', turn: null, phase: null, error,
      lastTurn: { ...turn, endedAt: end.ts, outcome: 'error', text: '部分', error },
    });
    expect(exited.phaseToolUseId).toBeUndefined();
    const next = applyEngineEvent(exited, {
      ...base, kind: 'turn.start', turnId: 'two', data: { ...turn, turnId: 'two', startedBy: 'engine', messageIds: [] },
    });
    expect(next.error).toBeUndefined();
    expect(next.lastTurn).toEqual(exited.lastTurn);
    expect(applyEngineEvent(next, end)).toEqual(next);
    const idle = applyEngineEvent(next, { ...base, kind: 'turn.end', turnId: 'two', data: { outcome: 'ok' } });
    expect(idle).toMatchObject({ status: 'idle', turn: null, lastTurn: { turnId: 'two', outcome: 'ok' } });
  });

  it('在任一水位换入跨进程序列化的 snapshot 后继续折叠，与从头逐条应用一致', () => {
    const expected = fold(events);
    for (let i = 0; i <= events.length; i++) {
      const state = fold(events.slice(0, i));
      const snapshot: EngineEvent = {
        ...base, seq: i, kind: 'snapshot', data: { state: JSON.parse(JSON.stringify(state)), turnMessages: [] },
      };
      const dirty = createEngineSessionState({ status: 'exited', error, phaseToolUseId: '旧数据' });
      const restored = applyEngineEvent(dirty, snapshot);
      expect(restored).toStrictEqual(snapshot.data.state);
      expect(restored).not.toBe(snapshot.data.state);
      expect(fold(events.slice(i), restored)).toEqual(expected);
    }
  });
});
