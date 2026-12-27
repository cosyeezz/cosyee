import { setImmediate as drain } from 'node:timers/promises';
import { expect, vi } from 'vitest';
import { deliveryFixture, delta, workload } from '../runtime/deliveryPerformanceFixture.js';
import { EngineSocketBridge, type BridgeClient } from './bridge.js';
import { MainSessions } from './main.js';

const sample = process.env.COSYEE_DELIVERY_PERF === 'smoke';

async function setup(count: number) {
  let revision = 0;
  const f = deliveryFixture();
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
  const after = { epoch: stream.epoch, seq: stream.seq };
  const expected = Array.from({ length: count }, (_, i) => {
    const body = delta(String(i).padEnd(1024, '.'));
    stream.publish('message', body);
    return JSON.stringify(body);
  });
  await drain();
  const subscribe = (client: BridgeClient) => bridge.handle(client, { t: 'subscribe', sessionId: main.id, after });
  function watch() { revision++; main.refreshDecisions(); }
  function resources() {
    const { listeners } = main as unknown as { listeners: Set<unknown> };
    const { waiting } = stream as unknown as { waiting: Set<unknown> };
    type Sub = { deferred: { length: number; bytes: number } };
    const { clients } = bridge as unknown as { clients: Map<BridgeClient, { subs: Map<string, Sub> }> };
    let pending = 0, bytes = 0, subscriptions = 0;
    for (const { subs } of clients.values()) {
      subscriptions += subs.size;
      for (const { deferred } of subs.values()) {
        pending += deferred.length;
        bytes += deferred.bytes;
      }
    }
    return { clients: clients.size, subscriptions, listeners: listeners.size, waiting: waiting.size, pending, bytes };
  }
  return { ...f, sessions, bridge, main, session, after, expected, subscribe, watch, resources };
}

function memory() {
  global.gc?.();
  const { heapUsed, rss, external } = process.memoryUsage();
  return { heapUsed, rss, external };
}

// 只有第一端会停在第一帧。其余消费者必须能独立追平，然后才制造 watch 积压。
async function measure(count: number, clients: number, updates: number) {
  const f = await setup(count);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const events = f.session.events.bind(f.session);
  const slow = updates > 0;
  const spy = slow ? vi.spyOn(f.session, 'events').mockImplementationOnce(async function* (after, options) {
    for await (const event of events(after, options)) {
      yield event;
      if (event.seq === f.after.seq + 1) await gate;
    }
  }) : undefined;
  const readers = Array.from({ length: clients }, () => {
    let received = 0, last = 0, end = 0, decisions = 0, flushed = 0;
    let mismatch: string | undefined;
    const client: BridgeClient = { send(m) {
      if (m.t === 'event') {
        if (m.sessionId !== f.main.id || m.epoch !== f.after.epoch || m.seq !== f.after.seq + received + 1
          || JSON.stringify(m.e) !== f.expected[received]) mismatch ??= '第 ' + (received + 1) + ' 帧错序或内容变化';
        if (++received === count) end = performance.now();
      } else if (m.t === 'decisions' && received === count && m.archived && m.archived > last) {
        last = m.archived;
        decisions++;
        if (last === updates) flushed = performance.now();
      } else mismatch ??= '水位前插入 watch、状态倒退或混入无关帧 ' + m.t;
    } };
    return { client, read: () => ({ received, last, end, decisions, flushed, mismatch }) };
  });
  const base = memory();
  const sampleNow = () => {
    const { heapUsed, rss, external } = memory();
    return { ...f.resources(), heap: heapUsed - base.heapUsed, rss: rss - base.rss, external: external - base.external };
  };
  const backlog = [];
  const start = performance.now();
  let heldMs = 0, watchMs = 0;
  try {
    await Promise.all(readers.map(r => f.subscribe(r.client)));
    await drain();
    if (slow) {
      const hold = performance.now();
      expect(readers.map(r => r.read().received)).toEqual(readers.map((_, i) => i ? count : 1));
      for (let i = 0; i < updates;) {
        const stop = Math.min(updates, i + 4096);
        const before = performance.now();
        while (i < stop) { f.watch(); i++; }
        watchMs += performance.now() - before;
        backlog.push({ updates: i, ...sampleNow() });
      }
      heldMs = performance.now() - hold;
    }
  } finally {
    spy?.mockRestore();
    release();
  }
  await drain();
  const results = readers.map(r => r.read());
  for (const result of results) {
    expect(result.mismatch).toBeUndefined();
    expect(result.received).toBe(count);
    expect(result.last).toBe(updates);
  }
  const active = sampleNow();
  expect(active).toMatchObject({ clients, subscriptions: clients, listeners: clients, waiting: clients + 1, pending: 0 });
  const wallMs = Math.max(...results.map(r => r.end)) - start;
  const flushMs = slow ? results[0].flushed - results[0].end : 0;
  const delivered = results[0].decisions;
  f.bridge.dispose();
  await drain();
  const removed = sampleNow();
  expect(removed).toMatchObject({ clients: 0, subscriptions: 0, listeners: 0, waiting: 1, pending: 0 });
  await f.sessions.release(f.main.id);
  expect(f.resources().waiting).toBe(0);
  await f.dispose();
  return { count, clients, updates, delivered, wallMs, heldMs, watchMs, flushMs, backlog, active, removed };
}

workload('单端和四端补发与单慢端超限 watch 对照', async large => {
  // 并行阶段 smoke 只各取一轮，独占发布沿用 bridgePerformance 的 20 对正常端基线。
  const count = large || sample ? 10_000 : 64;
  const results = [];
  for (const clients of [1, 4]) {
    results.push(await measure(count, clients, 0));
    results.push(await measure(count, clients, large || sample ? 8193 : 4097));
  }
  return { gc: !!global.gc, results };
}, ({ results }) => {
  for (const r of results) {
    expect(r.wallMs, '含主动暂停与采样的最慢端').toBeLessThanOrEqual(1000);
    for (const item of r.backlog) {
      expect(item.pending).toBeLessThanOrEqual(4096);
      expect(item.bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    }
  }
});

workload('积压中反复断开与同端重订，旧监听和等待者逐轮归零', async large => {
  const rounds = large || sample ? 256 : 8;
  const f = await setup(2);
  const received: number[] = [];
  const client: BridgeClient = { send(m) {
    if (m.t === 'decisions') received.push(m.archived!);
  } };
  // 复用一个 spy，逐轮清空调用记录，避免把测试框架持有的旧 Promise 统计成订阅残留。
  const info = f.session.info.bind(f.session);
  const spy = vi.spyOn(f.session, 'info');
  const before = memory();
  const start = performance.now();
  try {
    for (let i = 0; i < rounds; i++) {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      spy.mockImplementationOnce(async () => { await gate; return info(); });
      try {
        await f.subscribe(client);
        f.watch();
        if (i % 2) f.bridge.removeClient(client);
        await f.subscribe(client);
        await drain();
        f.watch();
      } finally {
        release();
        f.bridge.removeClient(client);
      }
      await drain();
      spy.mockClear();
      expect(f.resources()).toMatchObject({ clients: 0, subscriptions: 0, listeners: 0, waiting: 1, pending: 0 });
    }
  } finally { spy.mockRestore(); }
  const elapsed = performance.now() - start;
  expect(received).toEqual(Array.from({ length: rounds }, (_, i) => 2 * i + 2));
  await f.sessions.release(f.main.id);
  const released = f.resources();
  expect(released.waiting).toBe(0);
  await f.dispose();
  return { rounds, elapsed, before, after: memory(), released };
});
