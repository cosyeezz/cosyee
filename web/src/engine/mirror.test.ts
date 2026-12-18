import { createEngineSessionState, type EngineEvent, type EventCursor } from '@cosyee/shared';
import { describe, expect, it, vi } from 'vitest';
import { createEngineMirror } from './mirror';

const base = { sessionId: 's', v: 1, epoch: 'a', ts: 1 } as const;
const snapshot = (seq: number, epoch = 'a'): EngineEvent => ({
  ...base, seq, epoch, kind: 'snapshot',
  data: { state: createEngineSessionState({ phase: '开始' }), turnMessages: ['旧帧'], truncated: true },
});
const message = (seq: number, epoch = 'a'): EngineEvent => ({
  ...base, seq, epoch, kind: 'message', data: { text: seq },
});

function setup() {
  const events = vi.fn();
  const notify = vi.fn();
  const mirror = createEngineMirror('s', events);
  const off = mirror.subscribe(notify);
  const streams: { after?: EventCursor; receive: (e: EngineEvent) => void; close: ReturnType<typeof vi.fn> }[] = [];
  const connect = () => mirror.connect((id, after, receive) => {
    expect(id).toBe('s');
    const close = vi.fn();
    streams.push({ after, receive, close });
    return close;
  });
  const stop = connect();
  return { streams, connect, stop, mirror, events, notify, off, emit: streams[0].receive };
}

describe('会话镜像', () => {
  it('空游标先取快照，完整转交当前回合帧，忽略其他会话、重发与过期快照', () => {
    const { emit, mirror, streams, events, notify } = setup();
    expect(streams[0].after).toBeUndefined();
    emit(message(1));
    emit(snapshot(0));
    emit({ ...message(1), sessionId: 'other' });
    emit(message(1));
    emit(message(1));
    emit(snapshot(0));
    emit({ ...base, seq: 2, kind: 'notice', data: { level: 'warn', message: '提醒' } });
    expect(events.mock.calls.map(([e]) => e)).toEqual([snapshot(0), message(1), expect.objectContaining({ kind: 'notice' })]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(mirror.getCursor()).toEqual({ epoch: 'a', seq: 2 });
  });

  it('断线再连从最后的连续序号恢复，补发窗口过期时以新快照覆盖镜像', () => {
    const { emit, mirror, stop, streams, connect } = setup();
    emit(snapshot(15));
    emit({ ...base, seq: 16, kind: 'settings', data: { effort: 'long' } });
    stop();
    emit(message(17));
    connect();
    expect(streams[1].after).toEqual({ epoch: 'a', seq: 16 });
    expect(streams[0].close).toHaveBeenCalledTimes(1);
    expect(mirror.getSnapshot().settings.effort).toBe('long');
    streams[1].receive(snapshot(100));
    expect(mirror.getSnapshot().settings).toEqual({});
    expect(mirror.getCursor()?.seq).toBe(100);
  });

  it('缺号时重订一次，旧回调不能接着写入或越过缺口', async () => {
    const { emit, mirror, streams, events } = setup();
    emit(snapshot(4));
    emit(message(7));
    emit(message(8));
    await Promise.resolve();
    expect(streams).toHaveLength(2);
    expect(streams[1].after).toEqual({ epoch: 'a', seq: 4 });
    emit(snapshot(40));
    for (const seq of [4, 5, 6, 7]) streams[1].receive(message(seq));
    expect(events.mock.calls.map(([e]) => e.seq)).toEqual([4, 5, 6, 7]);
    expect(mirror.getCursor()?.seq).toBe(7);
  });

  it('普通事件换代强制取快照，直接收到新代快照也接受更小序号', async () => {
    const { emit, mirror, streams } = setup();
    emit(snapshot(20));
    emit(message(1, 'b'));
    await Promise.resolve();
    expect(streams[1].after).toBeUndefined();
    streams[1].receive(snapshot(2, 'b'));
    expect(mirror.getCursor()).toEqual({ epoch: 'b', seq: 2 });
    streams[1].receive(snapshot(0, 'c'));
    expect(mirror.getCursor()).toEqual({ epoch: 'c', seq: 0 });
  });

  it('停止后取消排队的续传，过期注销函数不影响新订阅', async () => {
    const { emit, stop, streams, connect, off, notify } = setup();
    emit(snapshot(1));
    emit(message(3));
    stop();
    off();
    connect();
    stop();
    await Promise.resolve();
    expect(streams).toHaveLength(2);
    streams[1].receive(snapshot(3));
    expect(streams[1].close).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('契约外未知事件只推进游标并转交，不折叠也不通知状态订阅者', () => {
    const { emit, mirror, notify, events } = setup();
    emit(snapshot(0));
    const before = mirror.getSnapshot();
    const notified = notify.mock.calls.length;
    const unknown = { ...base, seq: 1, kind: 'future', data: {} } as unknown as EngineEvent;
    emit(unknown);
    expect(mirror.getSnapshot()).toBe(before);
    expect(notify).toHaveBeenCalledTimes(notified);
    expect(mirror.getCursor()).toEqual({ epoch: 'a', seq: 1 });
    expect(events.mock.calls.at(-1)?.[0]).toBe(unknown);
  });

  it('沿用共享折叠逻辑处理出口、回合收尾与迟到修正', () => {
    const { emit, mirror } = setup();
    emit(snapshot(0));
    const turn = { turnId: 't', messageIds: ['m'], startedBy: 'message' as const, startedAt: 1 };
    emit({ ...base, seq: 1, kind: 'turn.start', turnId: 't', data: turn });
    emit({ ...base, seq: 2, kind: 'egress', data: { mode: 'proxy', state: 'blocked' } });
    const usage = { requestId: 'r', scope: 'main', at: 1, input: null, output: 2, cacheRead: null, cacheWrite: null, reasoning: null } as const;
    emit({ ...base, turnId: 't', seq: 3, kind: 'usage', data: usage });
    emit({ ...base, turnId: 't', seq: 4, kind: 'turn.end', data: { outcome: 'interrupted' } });
    emit({ ...base, turnId: 't', seq: 5, kind: 'usage', data: { ...usage, output: 4 } });
    expect(mirror.getSnapshot()).toMatchObject({
      egress: { mode: 'proxy', state: 'blocked' }, turn: null,
      lastTurn: { outcome: 'interrupted' }, usage: [{ ...usage, output: 4 }],
    });
  });

  it('迟到的 usage 按 EngineUsage.turnId 归原回合，新回合中不混入当前用量', () => {
    const { emit, mirror, events } = setup();
    emit(snapshot(0));
    const t1 = { turnId: 't1', messageIds: ['m1'], startedBy: 'message' as const, startedAt: 1 };
    const t2 = { turnId: 't2', messageIds: ['m2'], startedBy: 'message' as const, startedAt: 2 };
    const usage = {
      requestId: 'r', turnId: 't1', scope: 'main' as const, at: 1,
      input: null, output: 2, cacheRead: null, cacheWrite: null, reasoning: null,
    };
    emit({ ...base, seq: 1, kind: 'turn.start', turnId: 't1', data: t1 });
    emit({ ...base, turnId: 't1', seq: 2, kind: 'usage', data: usage });
    emit({ ...base, turnId: 't1', seq: 3, kind: 'turn.end', data: { outcome: 'ok' } });
    emit({ ...base, seq: 4, kind: 'usage', data: { ...usage, output: 5 } });
    expect(mirror.getSnapshot().usage).toEqual([{ ...usage, output: 5 }]);
    emit({ ...base, seq: 5, kind: 'turn.start', turnId: 't2', data: t2 });
    expect(mirror.getSnapshot().usage).toEqual([]);
    const late = { ...base, turnId: 't2', seq: 6, kind: 'usage' as const, data: { ...usage, requestId: 'late', output: 99 } };
    emit(late);
    expect(mirror.getSnapshot().usage).toEqual([]);
    expect(events.mock.calls.at(-1)?.[0]).toBe(late);
  });
});
