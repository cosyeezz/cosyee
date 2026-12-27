import { createHook } from 'node:async_hooks';
import { setImmediate as drain } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { deliveryFixture, delta, percentiles, workload } from '../runtime/deliveryPerformanceFixture.js';
import type { ReplayOptions } from '../runtime/events.js';
import { EngineSocketBridge, type BridgeClient, type BridgeMsg } from './bridge.js';
import { MainSessions } from './main.js';

const payload = (n: number) => delta(String(n).padEnd(1024, '.'));

async function setup(limits: ReplayOptions = {}) {
  let revision = 0;
  const f = deliveryFixture(limits);
  const sessions = new MainSessions(f.registry, () => ({ decisions: {
    snapshot: () => ({ items: [], archived: revision }),
    takeCompactRequest: () => null, markCompacted() {},
  } }));
  const bridge = new EngineSocketBridge(sessions);
  f.beforeClose.push(() => { bridge.dispose(); return sessions.dispose(); });
  const { session } = await f.open();
  const main = await sessions.resume(session.sessionId);
  const { stream } = session;
  stream.publish('turn.start', { turnId: 't', startedAt: 1, startedBy: 'engine', messageIds: [] });
  const publish = (n: number) => stream.publish('message', payload(n));
  publish(0); // 有效非零游标，连同这条探针都不能重发。
  const after = { epoch: stream.epoch, seq: stream.seq };
  await drain(); // 先让共享观察者追平起点，其快照不能插入待测订阅。
  function subscribe(client: BridgeClient, offset = 0) {
    return bridge.handle(client, { t: 'subscribe', sessionId: main.id, after: { ...after, seq: after.seq + offset } });
  }
  function watch() { revision++; main.refreshDecisions(); }
  const event = (n: number) => ({ t: 'event', sessionId: main.id, e: payload(n), epoch: after.epoch, seq: after.seq + n });
  const decision = (archived: number) => ({ t: 'decisions', sessionId: main.id, items: [], archived });
  return { ...f, sessions, bridge, main, session, stream, after, publish, subscribe, watch, event, decision };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

function receiver() {
  const frames: BridgeMsg[] = [];
  const client: BridgeClient = { send(msg) { frames.push(msg); } };
  return { frames, client };
}

async function replay(count: number, consumers: number, bridge: boolean) {
  const f = await setup();
  const expected = Array.from({ length: count }, (_, i) => JSON.stringify(payload(i + 1)));
  for (let i = 1; i <= count; i++) f.publish(i);
  await drain(); // MainSession 的共享观察者先追平，计时排除填窗。
  const readers = Array.from({ length: consumers }, () => {
    let received = 0, end = 0;
    let mismatch: string | undefined;
    // safeSend 会吞掉客户端抛错，回调只记录，断言全部在外部执行。
    function accept(id: string, epoch: string | undefined, seq: number | undefined, data: unknown) {
      if (id !== f.main.id || epoch !== f.after.epoch || seq !== f.after.seq + received + 1
          || JSON.stringify(data) !== expected[received]) {
        mismatch ??= '第 ' + (received + 1) + ' 帧的会话、游标或内容不符，实际 seq=' + seq;
      }
      if (++received === count) end = performance.now();
    }
    const client: BridgeClient = { send(msg) {
      if (msg.t !== 'event') mismatch ??= '有效游标收到非事件帧 ' + msg.t;
      else accept(msg.sessionId, msg.epoch, msg.seq, msg.e);
    } };
    async function read(signal: AbortSignal) {
      for await (const e of f.session.events(f.after, { signal })) {
        if (e.kind !== 'message') mismatch ??= '有效游标收到 ' + e.kind;
        accept(e.sessionId, e.epoch, e.seq, e.data);
      }
    }
    function check(start: number) {
      expect(mismatch).toBeUndefined();
      expect(received, '补发条数必须与完整窗口一致').toBe(count);
      return end - start;
    }
    return { client, read, check };
  });
  const controller = new AbortController();
  const start = performance.now();
  const tasks = readers.map((r) => bridge ? f.subscribe(r.client) : r.read(controller.signal));
  if (bridge) await Promise.all(tasks);
  // 本地迭代器连续产出微任务，排空后核总数，不能在收满时立刻断开而漏验末尾重复。
  await drain();
  controller.abort();
  await Promise.all(tasks);
  const times = readers.map((r) => r.check(start));
  await f.dispose();
  return Math.max(...times);
}

workload('有效 after 的连续 1 KiB 增量逐帧完整送达每个消费者', async (large) => {
  const count = large ? 10_000 : 64;
  const pairs = large ? 20 : 1;
  const ms = [];
  for (const consumers of [1, 4]) {
    const direct: number[] = [], bridge: number[] = [];
    for (let i = 0; i < pairs; i++) {
      for (const viaBridge of i % 2 === 0 ? [false, true] : [true, false]) {
        (viaBridge ? bridge : direct).push(await replay(count, consumers, viaBridge));
      }
    }
    ms.push({ consumers, direct: percentiles(direct), bridge: percentiles(bridge),
      pairedExtra: percentiles(bridge.map((elapsed, i) => elapsed - direct[i])), slowest: Math.max(...bridge) });
  }
  return { count, pairs, ms };
}, ({ ms }) => {
  for (const sample of ms) expect(sample.slowest, sample.consumers + ' 个并发订阅的最慢接收者').toBeLessThanOrEqual(1000);
});

// 只暂停本次订阅的下一次取帧。真实窗口、共享观察者、其他订阅和 watch 都继续工作。
async function holdAfterFirst(f: Fixture, client: BridgeClient, whilePaused: () => Promise<void>) {
  const events = f.session.events.bind(f.session);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let paused = false;
  const spy = vi.spyOn(f.session, 'events').mockImplementationOnce(async function* (after, options) {
    for await (const event of events(after, options)) {
      yield event;
      if (!paused) { paused = true; await gate; }
    }
  });
  try {
    await f.subscribe(client);
    await drain();
    expect(paused).toBe(true);
    await whilePaused();
  } finally {
    spy.mockRestore();
    release();
  }
  await drain();
}

for (const limits of [{ eventLimit: 3 }, { byteLimit: 4096 }]) {
  it('慢订阅超窗只取快照尾部，边界游标仍全量补发 ' + JSON.stringify(limits), async () => {
    const f = await setup(limits);
    f.publish(1);
    f.publish(2);
    const slow = receiver(), fast = receiver(), edge = receiver();
    await f.subscribe(fast.client);
    await holdAfterFirst(f, slow.client, async () => {
      for (let i = 3; i <= 7; i++) { f.publish(i); await drain(); }
      expect(fast.frames).toEqual([1, 2, 3, 4, 5, 6, 7].map(f.event));
      expect(slow.frames).toEqual([f.event(1)]);
    });
    const seq = f.after.seq + 7;
    const tail = [5, 6, 7].map(payload);
    const snapshot = f.session.events({ ...f.after, seq: seq - 4 });
    try {
      expect((await snapshot.next()).value, '窗口尾部只保留最新三条').toMatchObject({ kind: 'snapshot', seq,
        data: { truncated: true, turnMessages: tail } });
    } finally { await snapshot.return(undefined); }
    expect(slow.frames.filter((m) => m.t === 'replay')).toEqual([
      { t: 'replay', sessionId: f.main.id, epoch: f.after.epoch, seq, status: 'running', events: tail },
    ]);
    await f.subscribe(edge.client, 4);
    await drain();
    f.publish(8);
    await drain();
    expect(edge.frames, '恰在最旧保留帧之前仍可补发').toEqual([5, 6, 7, 8].map(f.event));
    expect(slow.frames.filter((m) => m.t === 'event')).toEqual([f.event(1), f.event(8)]);
  });
}

function subscriptionCounts(f: Fixture) {
  const { listeners } = f.main as unknown as { listeners: Set<unknown> };
  const { waiting } = f.stream as unknown as { waiting: Set<unknown> };
  const { clients } = f.bridge as unknown as { clients: Map<BridgeClient, { subs: Map<string, { deferred: unknown[] }> }> };
  let subscriptions = 0, deferred = 0;
  for (const client of clients.values()) {
    subscriptions += client.subs.size;
    for (const sub of client.subs.values()) deferred += sub.deferred.length;
  }
  return { clients: clients.size, subscriptions, deferred, listeners: listeners.size, waiting: waiting.size };
}

function memory() {
  global.gc?.();
  const { rss, heapUsed, external } = process.memoryUsage();
  return { rss, heapUsed, external };
}

workload('补发期间并发 watch 到订阅水位才放行，随后接实时增量', async (large) => {
  const f = await setup();
  f.publish(1);
  f.publish(2);
  f.publish(3);
  const n = large ? 4096 : 8;
  const { client, frames } = receiver();
  const before = memory();
  const backlog: (ReturnType<typeof subscriptionCounts> & ReturnType<typeof memory>)[] = [];
  await holdAfterFirst(f, client, async () => {
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < n / 2; i++) f.watch();
      backlog.push({ ...subscriptionCounts(f), ...memory() });
    }
    f.publish(4);
    expect(frames, 'watch 不可插入补发帧').toEqual([f.event(1)]);
  });
  expect(frames.slice(0, 3), '补发必须先到订阅水位').toEqual([1, 2, 3].map(f.event));
  // decisions 是全量状态，允许合并已被后续版本覆盖的刷新。只要求按序且最终状态不丢。
  let last = 0;
  for (const msg of frames.slice(3, -1)) {
    if (msg.t !== 'decisions' || msg.sessionId !== f.main.id || !msg.archived || msg.archived <= last) {
      throw new Error('watch 状态重复、倒退或混入其他会话');
    }
    last = msg.archived;
  }
  expect(frames.at(-2)).toEqual(f.decision(n));
  expect(frames.at(-1)).toEqual(f.event(4));
  const flushed = subscriptionCounts(f);
  expect(flushed.deferred).toBe(0);
  const delivered = frames.length - 4;
  frames.length = 0;
  return { n, delivered, before, backlog, flushed: { ...flushed, ...memory() } };
});

for (const disconnect of [false, true]) {
  it((disconnect ? '断连后' : '连接内') + '同 id 重订，不接收旧订阅积压帧且新订阅仍有效', async () => {
    const f = await setup();
    for (let i = 1; i <= 3; i++) f.publish(i);
    const { client, frames } = receiver();
    await holdAfterFirst(f, client, async () => {
      f.watch();
      if (disconnect) f.bridge.removeClient(client);
      await f.subscribe(client, 2);
      await drain();
      f.watch();
    });
    f.publish(4);
    await drain();
    f.watch();
    expect(frames, '旧订阅不得混入重订结果').toEqual([f.event(1), f.event(3), f.decision(2), f.event(4), f.decision(3)]);
    expect(subscriptionCounts(f)).toMatchObject({ subscriptions: 1, listeners: 1, waiting: 2 });
  });
}

it('单客户端同步发送抛错或改写载荷，不得打断后续投递或污染其他订阅', async () => {
  const f = await setup();
  for (let i = 1; i <= 3; i++) f.publish(i);
  const attempts: number[] = [];
  const broken: BridgeClient = { send(msg) {
    if (msg.t !== 'event') return;
    attempts.push(msg.seq!);
    if (attempts.length === 2) {
      (msg.e as ReturnType<typeof delta>).event.delta.text = '污染';
      throw new Error('模拟客户端发送失败');
    }
  } };
  const healthy = receiver();
  await f.subscribe(broken);
  await drain();
  await f.subscribe(healthy.client);
  await drain();
  f.publish(4);
  await drain();
  expect(attempts, '异常客户端仍可接收后续帧').toEqual([1, 2, 3, 4].map((n) => f.after.seq + n));
  expect(healthy.frames, '订阅之间不得共享可变消息').toEqual([1, 2, 3, 4].map(f.event));
});

// 在另一个实例计数，避免异步钩子改变堆采样。Timeout 包括 unref 的计时器。
async function subscriptionTimers(n: number) {
  const f = await setup();
  f.publish(1);
  await drain();
  const timers = new Set<number>();
  let created = 0;
  const hook = createHook({
    init(id, type) {
      if (type === 'Timeout') { timers.add(id); created++; }
    },
    destroy(id) { timers.delete(id); },
  });
  hook.enable();
  try {
    await Promise.all(Array.from({ length: n }, () => f.subscribe({ send() {} })));
    await drain();
    const active = timers.size;
    f.bridge.dispose();
    await drain();
    const removed = timers.size;
    await f.sessions.release(f.main.id);
    await drain();
    return { created, active, removed, released: timers.size };
  } finally {
    hook.disable();
    await f.dispose();
  }
}

workload('活跃订阅与移除后的监听器、等待者和内存净增量', async (large) => {
  const f = await setup();
  const n = large ? 256 : 8;
  f.publish(1);
  await drain();
  const before = memory();
  const sample = () => {
    const { rss, heapUsed, external } = memory();
    return { ...subscriptionCounts(f), rss: rss - before.rss, heapUsed: heapUsed - before.heapUsed,
      external: external - before.external };
  };
  let delivered = 0;
  await Promise.all(Array.from({ length: n }, () => f.subscribe({ send() { delivered++; } })));
  await drain();
  expect(delivered).toBe(n);
  const active = sample();
  expect(active).toMatchObject({ clients: n, subscriptions: n, listeners: n, waiting: n + 1, deferred: 0 });
  f.bridge.dispose();
  await drain();
  const removed = sample();
  expect(removed).toMatchObject({ clients: 0, subscriptions: 0, listeners: 0, waiting: 1, deferred: 0 });
  f.watch();
  f.publish(2);
  await drain();
  expect(delivered).toBe(n);
  await f.sessions.release(f.main.id);
  expect(subscriptionCounts(f).waiting).toBe(0);
  const released = sample();
  await f.dispose();
  const timers = large ? await subscriptionTimers(n) : undefined;
  return { n, gc: !!global.gc, before, active, removed, released, timers };
});
