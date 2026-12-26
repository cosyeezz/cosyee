import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as drain } from 'node:timers/promises';
import { expect, it } from 'vitest';
import type { DriverEvent, DriverSession, EngineAdapter } from '../contract.js';
import type { BridgeClient } from '../consumers/bridge.js';
import { assistantText } from '../consumers/turn.js';
import { databaseFile, deliveryFixture, delta, percentiles, workload } from './deliveryPerformanceFixture.js';
import { fakeAdapter } from './fake-adapter.js';
import { testSessionSpec } from '../testing/specFixture.js';
import { Store, type RecordData } from './store.js';

type Emit = (event: DriverEvent) => void;
const noise = [
  delta(''),
  { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '思考' } } },
  { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{}' } } },
  { ...delta('工具内部'), parent_tool_use_id: 'tool' },
];
const assistant = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const usage = (requestId: string, output: number, turnId?: string) => ({
  requestId, turnId, output, scope: 'main' as const, input: 1, at: Date.now(), cacheRead: null, cacheWrite: null,
});

// 保留测试适配器的账户、资源和启停，只在新建的驱动上提供增量剧本。
function streamingAdapter(started?: (emit: Emit) => void): EngineAdapter {
  const { adapter } = fakeAdapter();
  return { ...adapter, async createDriver(ctx) {
    const driver = await adapter.createDriver(ctx);
    return { ...driver, async start(spec, emit) {
      const live = await driver.start(spec, emit);
      started?.(emit);
      return { ...live, async prompt({ turnId, messages }) {
        const id = messages[0].messageId;
        emit({ kind: 'turn.start', data: { turnId, messageIds: [id], startedBy: 'message', startedAt: Date.now() } });
        for (const data of noise) emit({ kind: 'message', data });
        emit({ kind: 'message', data: delta(id + '首') });
        emit({ kind: 'message', data: delta('尾') });
        await drain(); // 最终消息和用量落盘放到下一轮，首增量可先到达客户端。
        const text = id + '首尾';
        emit({ kind: 'message', data: assistant(text) });
        emit({ kind: 'usage', data: usage(id, 2, turnId) });
        emit({ kind: 'turn.end', data: { outcome: 'ok', text } });
      } };
    } };
  } };
}

function firstDelta() {
  const parts: string[] = [];
  let at: number | undefined;
  return {
    receive(frame: unknown) {
      const part = assistantText(frame);
      if (!part?.delta || !part.text) return;
      at ??= performance.now();
      parts.push(part.text);
    },
    get at() { return at; }, parts,
  };
}

it('仅以顶层非空 text_delta 计时，完整回答不能补缺', () => {
  const probe = firstDelta();
  for (const frame of [...noise, assistant('完整回答')]) probe.receive(frame);
  expect(probe.at).toBeUndefined();
  expect(probe.parts).toEqual([]);
});

async function latencyArm(direct: boolean, restart: boolean) {
  let starts = 0;
  let probe = firstDelta(), published = firstDelta();
  const f = deliveryFixture({ adapter: streamingAdapter(() => { starts++; }), onEvent: (_, event) => {
    if (event.kind === 'message') published.receive(event.data);
  } });
  const { session } = await f.open();
  const engine = await f.registry.get(session.record.account.type);
  const { driver, account } = await f.registry.placement.driver(session.record.account);
  const { resources, systemPrompt } = await f.registry.resources.resolve(engine.request(session.record));
  let live: DriverSession | undefined;
  function launch() {
    return driver.start({ sessionId: session.sessionId, account, resources, systemPrompt, model: 'one',
      cwd: f.cwd, spec: testSessionSpec('claude', 'chat', { sessionId: session.sessionId }),
      native: live?.native ?? undefined }, (event) => {
      if (event.kind === 'message') probe.receive(event.data);
    });
  }
  const client: BridgeClient = { send(msg) { if (msg.t === 'event') probe.receive(msg.e); } };
  if (direct) live = await launch();
  else {
    await session.warm();
    await f.bridge.handle(client, { t: 'subscribe', sessionId: session.sessionId,
      after: { epoch: session.stream.epoch, seq: session.stream.seq } });
  }
  return {
    async measure(id: string) {
      const previousStarts = starts;
      if (restart) {
        if (live) await live.close();
        else await session.close();
      }
      const turn = { turnId: randomUUID(), messages: [{ messageId: id, source: 'user' as const,
        content: [{ type: 'text' as const, text: 'test' }] }] };
      const send = { t: 'send', sessionId: session.sessionId, cwd: f.cwd, id, text: 'test', isNew: false };
      probe = firstDelta();
      published = firstDelta();
      const begin = performance.now();
      if (live) {
        if (restart) live = await launch();
        await live.prompt(turn);
      } else await f.bridge.handle(client, send);
      expect(starts).toBe(previousStarts + Number(restart));
      expect(probe.parts, '首增量丢失或次序错误').toEqual([id + '首', '尾']);
      if (!direct) expect(published.parts).toEqual(probe.parts);
      return { total: probe.at! - begin, publish: (published.at ?? probe.at!) - begin };
    },
    close: async () => { try { await live?.close(); } finally { await f.dispose(); } },
  };
}

workload('同脚本直调与持久会话经 bridge 的热启动、重启首增量', async (large) => {
  const warmup = large ? 10 : 2, n = large ? 100 : 5;
  const results = [];
  for (const restart of [false, true]) {
    const baseline = await latencyArm(true, restart);
    const runtime = await latencyArm(false, restart);
    const direct: number[] = [], client: number[] = [], publish: number[] = [];
    try {
      for (let i = -warmup; i < n; i++) {
        const id = 'pair-' + i;
        // 每对交换先后，避免将先跑者的缓存或调度开销固定算给一侧。
        const [a, b] = i % 2 === 0
          ? [await baseline.measure(id), await runtime.measure(id)]
          : [await runtime.measure(id), await baseline.measure(id)].reverse();
        if (i >= 0) { direct.push(a.total); client.push(b.total); publish.push(b.publish); }
      }
    } finally { await baseline.close(); await runtime.close(); }
    results.push({ restart, direct: percentiles(direct), client: percentiles(client),
      sendToPublish: percentiles(publish), publishToClient: percentiles(client.map((ms, i) => ms - publish[i])),
      pairedExtra: percentiles(client.map((ms, i) => ms - direct[i])) });
  }
  return { warmup, n, ms: results };
}, ({ ms }) => {
  for (const arm of ms) expect(arm.pairedExtra.p95, arm.restart ? '重启' : '热会话').toBeLessThanOrEqual(50);
});

it('迟到用量只订正原轮，重启前驱动的迟到消息和结束事件不能污染新轮', async () => {
  const emitters: Emit[] = [];
  const f = deliveryFixture({ adapter: streamingAdapter((emit) => emitters.push(emit)), onEvent: (_, event) => {
    if (event.kind === 'turn.start' && event.data.messageIds[0] === 'new') {
      emitters[0]({ kind: 'message', data: assistant('旧进程') });
      emitters[0]({ kind: 'turn.end', data: { outcome: 'error' } });
    }
  } });
  const { session } = await f.open();
  const send = (messageId: string) => session.send({ messageId, content: [{ type: 'text', text: messageId }] });
  await send('a');
  const turnId = session.state().lastTurn!.turnId;
  await send('b');
  const before = session.stream.seq;
  emitters[0]({ kind: 'usage', data: usage('a', 9, turnId) });
  expect(session.stream.seq).toBe(before + 1);
  const events = session.events({ epoch: session.stream.epoch, seq: before });
  try {
    expect((await events.next()).value).toMatchObject({ kind: 'usage', turnId, data: { output: 9 } });
  } finally { await events.return(undefined); }
  expect(session.state().usage).toMatchObject([{ requestId: 'b', output: 2 }]);
  await session.close();
  await send('new');
  expect(emitters).toHaveLength(2);
  expect(session.state().lastTurn).toMatchObject({ messageIds: ['new'], outcome: 'ok' });
  await f.dispose();
  const reopened = new Store(f.database);
  try {
    const page = reopened.page(session.sessionId, { turns: 'all' });
    expect(page.turns).toMatchObject([
      { turnId, usage: [{ requestId: 'a', output: 9 }] },
      { usage: [{ requestId: 'b', output: 2 }] }, { usage: [{ requestId: 'new', output: 2 }] },
    ]);
    expect(page.entries, '关库重读必须逐轮保留用户与完整助手帧').toMatchObject(['a', 'b', 'new'].flatMap((id) => [
      { type: 'user', uuid: id }, assistant(id + '首尾'),
    ]));
  } finally { reopened.close(); }
});

async function batch(concurrency: number, total: number) {
  const f = deliveryFixture({ adapter: streamingAdapter() });
  const perSession = total / concurrency;
  const lanes = await Promise.all(Array.from({ length: concurrency }, async (_, i) => {
    const { session } = await f.open('batch-' + i);
    await session.warm();
    const parts: string[] = [];
    const client: BridgeClient = { send(msg) {
      if (msg.t !== 'event') return;
      const part = assistantText(msg.e);
      if (part?.text) parts.push(msg.sessionId + '/' + part.text);
    } };
    const sessionId = session.sessionId;
    await f.bridge.handle(client, { t: 'subscribe', sessionId, after: { epoch: session.stream.epoch, seq: session.stream.seq } });
    const ids = Array.from({ length: perSession }, (_, j) => 'm' + (j * concurrency + i));
    const messages = ids.map((id) => ({ t: 'send', id, sessionId, cwd: f.cwd, isNew: false, text: id.padEnd(1024, '.') }));
    return { client, session, ids, messages, parts };
  }));
  const begin = performance.now();
  for (let i = 0; i < perSession; i += 4) {
    await Promise.all(lanes.flatMap((lane) => lane.messages.slice(i, i + 4).map((msg) => f.bridge.handle(lane.client, msg))));
  }
  await drain();
  const ms = performance.now() - begin;
  for (const { session, parts, ids } of lanes) {
    const prefix = session.sessionId + '/';
    expect(parts).toEqual(ids.flatMap((id) => [prefix + id + '首', prefix + '尾', prefix + id + '首尾']));
    const page = await session.history({ turns: 'all' });
    expect(page.entries).toHaveLength(ids.length * 2);
    expect(page.turns?.map((turn) => turn.messageIds)).toEqual(ids.map((id) => [id]));
    expect(f.registry.store.pending(session.sessionId)).toEqual([]);
  }
  await f.dispose();
  return { concurrency, total, ms, messagesPerSecond: total * 1000 / ms };
}

workload('等量 1 KiB 批量发送，多会话各自有序、提交后无残留', async (large) => {
  const total = large ? 800 : 16;
  return { single: await batch(1, total), parallel: await batch(large ? 8 : 2, total) };
});

function size(file: string) {
  return existsSync(file) ? statSync(file).size : 0;
}

function disk(store: Store, file: string) {
  const { db } = store as unknown as { db: DatabaseSync };
  const pragma = (name: string) => db.prepare('PRAGMA ' + name).get()?.[name];
  return { bytes: size(file), wal: size(file + '-wal'), pageBytes: Number(pragma('page_size')),
    pages: Number(pragma('page_count')), free: Number(pragma('freelist_count')), mode: pragma('journal_mode') };
}

workload('文件 SQLite 逐级增长、翻页、回退删除和复用，关闭后重读', async (large) => {
  const file = databaseFile();
  const record: RecordData = { sessionId: 'history', account: { type: 'scripted', machine: 'local', accountId: 'a' },
    model: 'one', kind: 'chat', cwd: dirname(file), createdAt: 1, lastActiveAt: 1, revision: 0 };
  const s = record.sessionId;
  const store = new Store(file);
  const payload = (id: string) => id.padEnd(1024, '.');
  function append(from: number, to: number, prefix: string) {
    const begin = performance.now();
    for (let i = from; i < to; i++) {
      const id = prefix + i;
      const turn = { turnId: id, startedBy: 'message' as const, startedAt: i, messageIds: ['u' + id] };
      store.start(s, turn);
      store.frame(record, id, { type: 'user', uuid: 'u' + id, message: { role: 'user', content: payload(id) } }, i);
      store.frame(record, id, delta('不入历史'), i);
      store.frame(record, id, { ...assistant(payload(id)), uuid: 'a' + id }, i);
      store.end(s, turn, { outcome: 'ok' }, i);
    }
    return performance.now() - begin;
  }

  function read(db: Store, turns: number, prefix: string) {
    const start = performance.now();
    const tail = db.page(s, { limit: 16 });
    const tailMs = performance.now() - start;
    expect(tail.range).toEqual({ startLine: turns * 2 - 15, endLine: turns * 2 });
    expect(tail.entries).toHaveLength(16);
    expect(tail.hasMore).toBe(true);
    const previous = db.page(s, { limit: 16, before: Number(tail.range?.startLine) });
    expect(previous.entries.at(-1), '逆向翻页仍应按行号升序返回').toMatchObject({ uuid: 'a' + prefix + (turns - 9) });
    expect(tail.entries[0]).toMatchObject({ uuid: 'u' + prefix + (turns - 8) });
    const begin = performance.now();
    const all = db.page(s, { turns: 'all' });
    const allMs = performance.now() - begin;
    expect(all.entries, '每轮只持久化一对用户与助手帧').toHaveLength(turns * 2);
    expect(all.turns).toHaveLength(turns);
    for (let i = 0; i < turns; i++) {
      const id = prefix + i;
      const user = all.entries[i * 2] as { uuid: string; message: { content: string } };
      const answer = all.entries[i * 2 + 1] as { uuid: string };
      if (user.uuid !== 'u' + id || user.message.content !== payload(id)
          || answer.uuid !== 'a' + id || assistantText(answer)?.text !== payload(id)) {
        throw new Error('落盘内容或顺序错误，轮号 ' + i);
      }
    }
    return { tailMs, allMs };
  }

  const small = large ? 5_000 : 16, total = large ? 25_000 : 32;
  const stages = [];
  try {
    store.save(record);
    const empty = disk(store, file);
    expect(empty.mode).toBe('wal');
    let from = 0, pages = empty.pages;
    for (const turns of [small, total]) {
      const writeMs = append(from, turns, 'x');
      const current = disk(store, file);
      expect(current.wal).toBeGreaterThan(0);
      expect(current.pages).toBeGreaterThan(pages);
      pages = current.pages;
      stages.push({ frames: turns * 2, writeMs, ...current, ...read(store, turns, 'x') });
      from = turns;
    }
    const cut = store.point(s, 'ux' + small);
    expect(cut.dropTurns).toBe(total - small);
    const begin = performance.now();
    store.branch(s, cut.row);
    const rewindMs = performance.now() - begin;
    expect(store.detail(s, 'ax' + small)).toBeNull();
    stages.push({ frames: small * 2, rewindMs, ...disk(store, file), ...read(store, small, 'x') });
    const deleting = performance.now();
    store.remove(s);
    const deleteMs = performance.now() - deleting;
    const removed = disk(store, file);
    expect(store.get(s)).toBeUndefined();
    expect(store.page(s, { turns: 'all' }).entries).toEqual([]);
    expect(removed.free).toBeGreaterThan(0);
    stages.push({ frames: 0, deleteMs, ...removed });
    store.save(record);
    const refillMs = append(0, total, 'y');
    const reused = disk(store, file);
    expect(reused.free).toBeLessThan(removed.free);
    expect(store.detail(s, 'ax0')).toBeNull();
    stages.push({ frames: total * 2, refillMs, ...reused });
  } finally { store.close(); }
  const closed = { bytes: size(file), wal: size(file + '-wal'), shm: size(file + '-shm') };
  expect(closed.bytes).toBeGreaterThan(0);
  expect(existsSync(file + '-wal')).toBe(false);
  expect(existsSync(file + '-shm')).toBe(false);
  const reopened = new Store(file);
  try { return { stages, closed, reopen: read(reopened, total, 'y') }; }
  finally { reopened.close(); }
});
