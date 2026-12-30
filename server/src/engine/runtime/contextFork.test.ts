import { expect, it, vi } from 'vitest';
import { contextFork, type ContextForkHost, type ContextForkPort, type ContextForkSource } from './contextFork.js';
import { fakeAdapter, fixture } from './fake-adapter.js';
import { createHostTestRegistry } from './testing.js';
import type { DriverStart, DriverSession, EngineDriver } from '../contract.js';
import type { EngineEvent } from '@cosyee/shared';

const empty = { text: '', totalChars: 0, truncated: false };

const point: ContextForkSource = Object.freeze({ sessionId: 'S1', turnId: 'T1', segmentId: 'B1', generation: 2,
  contextRef: 'snapshot-7', requestId: 'fork-1', attemptId: 'attempt-1' });
const usage = { requestId: 'wire-1', at: 1, input: 8, output: 2, cacheRead: null, cacheWrite: null };

function controlled(execute: (tail: string, host: ContextForkHost) => Promise<string>) {
  const cancel = new AbortController();
  const request = { ...point, tail: 'only tail', signal: cancel.signal, timeoutMs: 10_000 };
  const send = vi.fn(execute);
  const release = vi.fn();
  const onUsage = vi.fn();
  const lease = { source: point, mode: 'same-point-isolated-text' as const, send, release };
  const port: ContextForkPort = { authorize: () => true, acquire: () => lease, onUsage };
  return { request, cancel, send, release, onUsage, lease, port };
}

it('同点即发，保留正常续发的有效前缀，只加一个尾部任务', async () => {
  const prefix = Object.freeze(['account:a', 'model:m', 'effort:h', 'system:s', 'tools:z,a', 'call:z', 'result:z']);
  const snapshots = new Map([[point.contextRef, prefix]]);
  const wire: string[][] = [];
  const f = controlled(async tail => {
    wire.push([...snapshots.get(f.lease.source.contextRef)!, tail]);
    return 'candidate';
  });
  const pending = contextFork(f.request, f.port);
  f.request.tail = 'later';
  expect(wire).toEqual([[...prefix, 'only tail']]);
  await expect(pending).resolves.toEqual({ status: 'ok', candidate: 'candidate' });
  expect(f.release).toHaveBeenCalledTimes(1);
});

it.each(['tool', 'native', 'write', 'message', 'approval', 'mainEvent'] as const)('执行前拦截 %s，不能再交候选', async action => {
  const effect = vi.fn();
  const f = controlled(async (_, host) => {
    if (host.allow(action)) effect();
    return 'ignored';
  });
  await expect(contextFork(f.request, f.port)).resolves.toEqual({ status: 'denied' });
  expect(effect).not.toHaveBeenCalled();
  expect(f.release).toHaveBeenCalledTimes(1);
});

it('失败照计各实际请求及同键修正，来源不跟随父会话或驱动上报改变', async () => {
  const f = controlled(async (_, host) => {
    const forged = { ...usage, turnId: 'T2', scope: 'main' };
    host.usage(forged);
    host.usage({ ...usage, requestId: 'wire-2' });
    host.usage({ ...usage, output: 1, final: true });
    throw new Error('driver failed');
  });
  await expect(contextFork(f.request, f.port)).resolves.toEqual({ status: 'failed' });
  expect(f.onUsage.mock.calls).toEqual([[point, usage], [point, { ...usage, requestId: 'wire-2' }],
    [point, { ...usage, output: 1, final: true }]]);
  expect(f.release).toHaveBeenCalledTimes(1);
});

it('分叉挂起期间，同一 S1 继续主投递且不收到分叉事件', async () => {
  const events: EngineEvent[] = [];
  const main = fixture(true, { database: ':memory:', onEvent(id, event) {
    if (id === point.sessionId) events.push(event);
  } });
  const f = controlled(() => new Promise<string>(() => {}));
  try {
    const session = await (await main.registry.get(main.type)).open({ sessionId: point.sessionId, cwd: main.cwd });
    const first = await session.send({ messageId: 'first', content: [{ type: 'text', text: 'first' }] });
    expect(first.turnId).toBeTruthy();
    await expect.poll(() => session.state().lastTurn?.turnId).toBe(first.turnId);
    f.request.turnId = first.turnId!;
    f.lease.source = { ...point, turnId: first.turnId! };
    const pending = contextFork(f.request, f.port);
    try {
      expect(f.send).toHaveBeenCalledTimes(1);
      const next = await session.send({ messageId: 'next', content: [{ type: 'text', text: 'next' }] });
      expect(next.turnId).toBeTruthy();
      await expect.poll(() => session.state().lastTurn?.turnId).toBe(next.turnId);
      await isolated(events, [first.turnId!, next.turnId!], false, ['first', 'next']);
      expect(main.requests.map(r => r.messages.map(m => m.messageId))).toEqual([['first'], ['next']]);
      expect(f.release).not.toHaveBeenCalled();
    } finally {
      f.cancel.abort();
      await pending;
    }
  } finally { await main.dispose(); }
});

it.each(['cancelled', 'timeout'] as const)('%s 不等驱动返回，独立释放，迟到只接用量', async status => {
  vi.useFakeTimers();
  try {
    let finish!: (candidate: string) => void;
    const f = controlled(() => new Promise<string>(resolve => { finish = resolve; }));
    const pending = contextFork(f.request, f.port);
    const host = f.send.mock.calls[0]![1];
    if (status === 'cancelled') f.cancel.abort();
    else vi.advanceTimersByTime(f.request.timeoutMs);
    await expect(pending).resolves.toEqual({ status, partial: empty });
    expect(host.signal.aborted).toBe(true);
    expect(f.cancel.signal.aborted).toBe(status === 'cancelled');
    host.usage(usage);
    finish('late');
    await Promise.resolve();
    expect(f.onUsage).toHaveBeenCalledWith(point, usage);
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it.each(['revoke', 'throw', 'abort', 'identity'] as const)('取得句柄后 %s 零发送且释放一次', async change => {
  const f = controlled(async () => 'not reached');
  let acquired = false;
  f.port.acquire = () => {
    acquired = true;
    if (change === 'identity') f.lease.source = { ...point, contextRef: 'other' };
    return f.lease;
  };
  f.port.authorize = () => {
    if (!acquired) return true;
    if (change === 'throw') throw new Error('auth');
    if (change === 'abort') f.cancel.abort();
    return change !== 'revoke';
  };
  await expect(contextFork(f.request, f.port)).resolves.toMatchObject({ status: change === 'abort' ? 'cancelled' : 'restricted' });
  expect(f.send).not.toHaveBeenCalled();
  expect(f.release).toHaveBeenCalledTimes(1);
});

it.each(['missing', 'throw', 'reject', 'pending'] as const)('计量 %s 不能把返回的正文当成功', async state => {
  const f = controlled(async (_, host) => {
    host.usage(state === 'missing' ? { ...usage, requestId: ' ' } : usage);
    return 'ignored';
  });
  let reject!: (error: Error) => void;
  if (state === 'throw') f.onUsage.mockImplementation(() => { throw new Error('write'); });
  if (state === 'reject') f.onUsage.mockRejectedValue(new Error('write'));
  if (state === 'pending') f.onUsage.mockImplementation(() => new Promise<void>((_, fail) => { reject = fail; }));
  const pending = contextFork(f.request, f.port);
  if (state === 'pending') {
    await Promise.resolve();
    expect(f.release).not.toHaveBeenCalled();
    reject(new Error('late failure'));
  }
  await expect(pending).resolves.toEqual({ status: 'unknown' });
  expect(f.release).toHaveBeenCalledTimes(1);
  if (state === 'missing') expect(f.onUsage).not.toHaveBeenCalled();
});

it('能力、授权、来源任一不可证，或已取消，零发送', async () => {
  const f = controlled(async () => 'not reached');
  const restricted = { status: 'restricted' };
  await expect(contextFork(f.request)).resolves.toMatchObject(restricted);
  await expect(contextFork(f.request, { ...f.port, acquire: () => null })).resolves.toMatchObject(restricted);
  await expect(contextFork(f.request, { ...f.port, authorize: () => false })).resolves.toMatchObject(restricted);
  await expect(contextFork(f.request, { ...f.port, authorize: () => { throw new Error(); } })).resolves.toMatchObject(restricted);
  await expect(contextFork(f.request, { ...f.port, acquire: () => ({ ...f.lease, mode: 'unknown' as never }) }))
    .resolves.toEqual({ status: 'restricted', reason: 'unsupported' });
  for (const wrong of [{ generation: 1 }, { sessionId: 'S2' }, { segmentId: 'B2' }, { turnId: 'T2' },
    { contextRef: 'other' }, { requestId: 'other' }, { attemptId: 'other' }]) {
    await expect(contextFork({ ...f.request, ...wrong }, f.port)).resolves.toMatchObject(restricted);
  }
  expect(f.release).toHaveBeenCalledTimes(8);
  f.cancel.abort();
  await expect(contextFork(f.request, f.port)).resolves.toEqual({ status: 'cancelled', partial: empty });
  expect(f.send).not.toHaveBeenCalled();
  expect(f.onUsage).not.toHaveBeenCalled();
});

it.each(['tool_call', 'approval', 'native', 'write', 'message', 'side_effect'] as const)(
  '即便声明隔离模式，驱动流 %s 也同步终止且不交候选', async kind => {
    const execute = vi.fn();
    const f = controlled(async (_, host) => {
      host.event({ kind, snapshot: 'looks like text' }); // 不主动调用 allow
      if (!host.signal.aborted) execute();
      return 'ignored';
    });
    await expect(contextFork(f.request, f.port)).resolves.toEqual({ status: 'denied' });
    expect(execute).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledOnce();
  });

it('数字槽和策略槽分别校验，非法值不得获取租约', async () => {
  const f = controlled(async () => 'unexpected');
  const acquire = vi.fn(f.port.acquire);
  const clock = { preTextIdleMs: 10, postTextIdleMs: 5, hardLimitMs: 20 };
  const invalid = { status: 'restricted', reason: 'invalid' };
  for (const value of [clock, { startupMs: 100, idleMs: 50, totalMs: 200 }, NaN, Infinity, 0, -1, '10', null]) {
    for (const policy of [undefined, clock]) {
      await expect(contextFork({ ...f.request, timeoutMs: value as never, clock: policy }, { ...f.port, acquire }))
        .resolves.toEqual(invalid);
    }
    for (const key of Object.keys(clock)) {
      await expect(contextFork({ ...f.request, clock: { ...clock, [key]: value } }, { ...f.port, acquire }))
        .resolves.toEqual(invalid);
    }
  }
  for (const value of [null, 10, {}, Object.assign([], clock), Object.assign(new Date(), clock), Object.create(clock)]) {
    await expect(contextFork({ ...f.request, clock: value }, { ...f.port, acquire })).resolves.toEqual(invalid);
  }
  expect(acquire).not.toHaveBeenCalled();
});

it('分阶段模式计量排空撤空闲钟但保留绝对硬限', async () => {
  vi.useFakeTimers();
  try {
    const f = controlled(async (_, host) => {
      host.event({ kind: 'text', snapshot: '答' });
      host.usage(usage);
      return 'candidate';
    });
    f.onUsage.mockReturnValue(new Promise<void>(() => {}));
    const clock = { preTextIdleMs: 8, postTextIdleMs: 3, hardLimitMs: 10 };
    const pending = contextFork({ ...f.request, clock }, f.port);
    clock.hardLimitMs = 100;
    await vi.advanceTimersByTimeAsync(9);
    expect(f.release).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await expect(pending).resolves.toEqual({ status: 'timeout', partial: { text: '答', totalChars: 1, truncated: false } });
    expect(f.release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it.each([point.requestId, point.attemptId])('业务号 %s 不得充当实际模型请求号', async requestId => {
  const f = controlled(async (_, host) => {
    host.usage({ ...usage, requestId });
    return 'ignored';
  });
  await expect(contextFork(f.request, f.port)).resolves.toEqual({ status: 'unknown' });
  expect(f.onUsage).not.toHaveBeenCalled();
});

it.each(['cancel', 'drain'] as const)('候选生成后排空跨多个空闲期：%s', async mode => {
  vi.useFakeTimers();
  try {
    let unlock!: () => void;
    const f = controlled(async (_, host) => {
      host.event({ kind: 'text', snapshot: '答' });
      host.usage(usage);
      return 'candidate';
    });
    f.onUsage.mockImplementation(() => new Promise<void>(resolve => { unlock = resolve; }));
    const pending = contextFork(f.request, f.port);
    await vi.advanceTimersByTimeAsync(600_000);
    const host = f.send.mock.calls[0]![1];
    host.event({ kind: 'text', snapshot: '答迟到' });
    expect(vi.getTimerCount()).toBe(0);
    expect(host.signal.aborted).toBe(false);
    expect(f.release).not.toHaveBeenCalled();
    if (mode === 'cancel') {
      f.cancel.abort();
      await expect(pending).resolves.toEqual({ status: 'cancelled', partial: { text: '答', totalChars: 1, truncated: false } });
    }
    unlock();
    if (mode === 'drain') await expect(pending).resolves.toEqual({ status: 'ok', candidate: 'candidate' });
  } finally { vi.useRealTimers(); }
});

// 白名单来自无分叉、同消息和同中断脚本的独立宿主。保留所有事件、顺序、字段及序号，
// 只规范化跨运行变化的时间、epoch、主轮号与真实用量请求号。
function trace(events: EngineEvent[]): EngineEvent[] {
  const ids = new Map<string, string>();
  for (const e of events) {
    if (e.kind === 'turn.start') ids.set(e.turnId, `turn:${e.seq}`);
    if (e.kind === 'usage') ids.set(e.data.requestId, `usage:${e.seq}`);
  }
  return events.map(e => JSON.parse(JSON.stringify(e, (key, value) => {
    if (key === 'epoch' && value === events[0].epoch) return 'epoch';
    if (['ts', 'at', 'startedAt', 'endedAt', 'asOf'].includes(key) && typeof value === 'number') return 0;
    return typeof value === 'string' ? ids.get(value) ?? value : value;
  })));
}

async function control(messages: string[], interrupted: boolean) {
  const events: EngineEvent[] = [];
  const main = fixture(true, { database: ':memory:', onEvent(id, e) {
    if (id === point.sessionId) events.push(e);
  } });
  try {
    const session = await (await main.registry.get(main.type)).open({ sessionId: point.sessionId, cwd: main.cwd });
    for (const messageId of messages) {
      if (messageId === 'parallel') main.script([{ kind: 'gate', id: 'parallel' }]);
      const { turnId } = await session.send({ messageId, content: [{ type: 'text', text: messageId }] });
      expect(turnId).toBeTruthy();
      if (messageId === 'parallel') {
        await expect.poll(() => session.state().turn?.turnId).toBe(turnId);
        if (interrupted) expect(await session.interrupt({ turnId: turnId! })).toBe(true);
        main.release('parallel');
      }
      await expect.poll(() => session.state().lastTurn?.turnId).toBe(turnId);
    }
    return trace(events);
  } finally { main.release('parallel'); await main.dispose(); }
}

async function isolated(events: EngineEvent[], turns: string[], interrupted = false, messages = ['source', 'parallel']) {
  const expected = await control(messages, interrupted);
  expect(trace(events)).toStrictEqual(expected);
  const counts = {
    snapshot: 0, message: 2, status: 0, phase: 0, queue: 0, request: 0, 'request.closed': 0,
    usage: interrupted ? 1 : 2, context: 0, settings: 0, background: 0, compaction: 0, notice: 0,
    egress: 0, 'turn.start': 2, 'turn.end': 2, closed: 0,
  } satisfies Record<EngineEvent['kind'], number>;
  for (const e of expected) {
    if (e.kind === 'status' || e.kind === 'queue' || e.kind === 'egress') counts[e.kind]++;
  }
  for (const [kind, count] of Object.entries(counts)) expect(events.filter(e => e.kind === kind), kind).toHaveLength(count);
  // message 同时承载 delta、thinking、tool_use 和 tool_result；只准两条主轮用户帧。
  expect(events.flatMap(e => e.kind === 'message' ? [e.data] : [])).toEqual([
    ...messages.map(text => expect.objectContaining({ type: 'cosyee_user', text })),
  ]);
  expect(events.filter(e => e.kind === 'request' || e.kind === 'request.closed' || e.kind === 'notice'
    || (e.kind === 'phase' && e.data.toolUseId) || (e.kind === 'closed' && e.data.error)
    || (e.kind === 'status' && e.data.error) || (e.kind === 'turn.end' && e.data.error))).toEqual([]);
  expect(events.filter(e => e.kind === 'turn.start').map(e => e.turnId)).toEqual(turns);
  expect(events.flatMap(e => e.kind === 'turn.end' ? [[e.turnId, e.data.outcome, e.data.text]] : []))
    .toEqual([[turns[0], 'ok', undefined], [turns[1], interrupted ? 'interrupted' : 'ok', undefined]]);
  expect(events.filter(e => e.kind === 'usage').map(e => e.turnId)).toEqual(interrupted ? turns.slice(0, 1) : turns);
  expect(JSON.stringify(events)).not.toMatch(/fork-only|wire-1|candidate/);
}

it('同一驱动工厂的分叉帧经隔离桥到宿主，S1 公共订阅与通知均零收件', async () => {
  const main = fakeAdapter();
  const received: EngineEvent[] = [];
  let spec!: DriverStart;
  let driver!: EngineDriver;
  const create = main.adapter.createDriver.bind(main.adapter);
  main.adapter.createDriver = async (...args) => {
    driver = await create(...args);
    const start = driver.start.bind(driver);
    driver.start = async (s, emit) => { spec = s; return start(s, emit); };
    return driver;
  };
  const registry = createHostTestRegistry([main.adapter], { database: ':memory:', onEvent(id, e) {
    if (id === point.sessionId) received.push(e);
  } });
  const stop = new AbortController();
  let branch: DriverSession | undefined;
  try {
    const session = await (await registry.get(main.type)).open({ sessionId: point.sessionId, cwd: main.cwd });
    const send = (messageId: string) => session.send({ messageId, content: [{ type: 'text', text: messageId }] });
    const first = await send('source');
    await expect.poll(() => session.state().lastTurn?.turnId).toBe(first.turnId);
    const cursor = received.at(-1)!;
    const count = received.length;
    const subscription = session.events(cursor, { signal: stop.signal })[Symbol.asyncIterator]();
    const next = subscription.next();
    const subscriber = vi.fn();
    void next.then(subscriber);
    const frames: string[] = [];
    const display = vi.fn();
    main.script([{ kind: 'text', text: 'fork-only' }]);
    // 合成适配器桥：用真实 fake driver 的第二个独立句柄，不调用父 emit。
    const f = controlled(async (tail, host) => {
      let answer = '';
      branch = await driver.start({ ...spec, sessionId: point.requestId }, frame => {
        frames.push(frame.kind);
        if (frame.kind === 'message') {
          answer = (frame.data as { message: { content: { text: string }[] } }).message.content[0].text;
          host.event({ kind: 'text', snapshot: answer });
        } else if (frame.kind === 'usage') host.usage(frame.data);
        else host.event({ kind: 'control' });
      });
      await branch.prompt({ turnId: point.attemptId, messages: [
        { messageId: point.requestId, source: 'user', content: [{ type: 'text', text: tail }] },
      ] });
      return answer;
    });
    f.request.turnId = first.turnId!;
    f.lease.source = { ...point, turnId: first.turnId! };
    f.port.onProgress = display;
    await expect(contextFork(f.request, f.port)).resolves.toEqual({ status: 'ok', candidate: 'fork-only' });
    expect(frames).toEqual(['turn.start', 'message', 'usage', 'turn.end']);
    expect(display).toHaveBeenCalledWith(f.lease.source, 'fork-only');
    expect(f.onUsage).toHaveBeenCalledOnce();
    await branch!.close();
    branch = undefined;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(subscriber).not.toHaveBeenCalled();
    expect(received).toHaveLength(count);
    // 用下一次真实主投递作订阅栅栏，排除订阅未启动或已断开的假阳性。
    main.script([{ kind: 'gate', id: 'parallel' }]);
    const parallel = await send('parallel');
    const delivered = await next;
    expect(subscriber).toHaveBeenCalledOnce();
    expect(delivered.done).toBe(false);
    expect(delivered.value).toStrictEqual(received[count]);
    expect(delivered.value.seq).toBe(cursor.seq + 1);
    main.release('parallel');
    await expect.poll(() => session.state().lastTurn?.turnId).toBe(parallel.turnId);
    await subscription.return?.(undefined);
    await isolated(received, [first.turnId!, parallel.turnId!], false, ['source', 'parallel']);
  } finally { stop.abort(); main.release('parallel'); await branch?.close(); await registry.dispose(); }
});

it.each(['main', 'fork', 'meter'] as const)('同 S1 主轮与 Fork 并行：%s 隔离', async mode => {
  const events: EngineEvent[] = [];
  const mainUsage: string[] = [];
  const main = fixture(true, { database: ':memory:', onEvent(id, event) {
    if (id !== point.sessionId) return;
    events.push(event);
    if (event.kind === 'usage') mainUsage.push(event.data.requestId);
  } });
  let finish!: (candidate: string) => void;
  const f = controlled(() => new Promise<string>(resolve => { finish = resolve; }));
  let unlock!: () => void;
  const writing = new Promise<void>(resolve => { unlock = resolve; });
  if (mode === 'meter') f.onUsage.mockReturnValue(writing);
  try {
    const session = await (await main.registry.get(main.type)).open({ sessionId: point.sessionId, cwd: main.cwd });
    const send = (messageId: string) => session.send({ messageId, content: [{ type: 'text', text: messageId }] });
    const first = await send('source');
    expect(first.turnId).toBeTruthy();
    await expect.poll(() => session.state().lastTurn?.turnId).toBe(first.turnId);
    expect(mainUsage).toHaveLength(1);
    const original = mainUsage[0]!;
    f.request.turnId = first.turnId!;
    f.lease.source = { ...point, turnId: first.turnId! };
    const pending = contextFork(f.request, f.port);
    try {
      const host = f.send.mock.calls[0]![1];
      for (const kind of ['text', 'thinking', 'tool_args', 'tool_result', 'control'] as const) {
        host.event({ kind, snapshot: 'fork-only:' + kind });
      }
      host.usage(usage);
      if (mode === 'meter') finish('candidate'); // 候选已返回，原计量写入尚未完成。
      main.script([{ kind: 'gate', id: 'parallel' }]);
      const next = await send('parallel');
      expect(next.turnId).toBeTruthy();
      expect(next.turnId).not.toBe(first.turnId);
      await expect.poll(() => session.state().turn?.turnId).toBe(next.turnId);
      if (mode === 'main') {
        expect(await session.interrupt({ turnId: next.turnId! })).toBe(true);
      } else if (mode === 'fork') {
        f.cancel.abort();
        await expect(pending).resolves.toMatchObject({ status: 'cancelled', partial: { text: 'fork-only:text' } });
        expect(session.state().turn?.turnId).toBe(next.turnId);
      }
      main.release('parallel');
      await expect.poll(() => session.state().lastTurn?.turnId).toBe(next.turnId);
      expect(session.state().lastTurn?.outcome).toBe(mode === 'main' ? 'interrupted' : 'ok');
      if (mode !== 'fork') {
        expect(host.signal.aborted).toBe(false);
        expect(f.release).not.toHaveBeenCalled();
        expect(f.onUsage).toHaveBeenCalledTimes(1);
        if (mode === 'main') finish('candidate');
        unlock();
        await expect(pending).resolves.toEqual({ status: 'ok', candidate: 'candidate' });
      }
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.release).toHaveBeenCalledTimes(1);
      expect(f.onUsage).toHaveBeenCalledTimes(1);
      expect(f.onUsage).toHaveBeenCalledWith(f.lease.source, expect.objectContaining(usage));
      await isolated(events, [first.turnId!, next.turnId!], mode === 'main');
      expect(mainUsage.filter(id => id === original)).toHaveLength(1);
      expect(mainUsage).not.toContain(usage.requestId);
      if (mode !== 'main') expect(mainUsage).toHaveLength(2);
      expect(main.requests.map(r => r.messages.map(m => m.messageId))).toEqual([['source'], ['parallel']]);
    } finally {
      main.release('parallel');
      unlock();
      f.cancel.abort();
      await pending;
    }
  } finally { await main.dispose(); }
});
