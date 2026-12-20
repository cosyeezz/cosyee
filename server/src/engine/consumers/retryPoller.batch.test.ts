import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as immediate } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import type { StopInfo } from '@cosyee/shared';
import { Store } from '../runtime/store.js';
import { RetryPoller } from './retryPoller.js';
import { StopStore } from './stops.js';

const now = 100;
const waiting: StopInfo = {
  kind: 'transient', reason: '过载', attempts: 1, state: 'waiting', retryAt: now, at: 10, cwd: '/work',
};
const ids = Array.from({ length: 260 }, (_, i) => 's-' + (260 - i));
const stores: Store[] = [], pollers: RetryPoller[] = [];
afterEach(() => {
  for (const poller of pollers.splice(0)) poller.dispose();
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
});

type Entry = { sessionId: string; info: StopInfo };
const entry = ({ sessionId, info }: Entry) => ({ sessionId, stop: info });

function setup(consume = false) {
  const db = new Store(':memory:');
  stores.push(db);
  const stops = new StopStore(db, { now: () => now });
  db.transaction(() => {
    for (const id of ids) db.writeStop(id, waiting, now);
  });
  const sent: string[] = [];
  const closed = new Set<string>();
  const hooks: { shutdown?: boolean; batch?(size: number): void; pin?(): void; send?(id: string): void } = {};
  const pins = { acquired: 0, released: 0, peak: 0 };
  function* batches(source: Iterable<Entry[]>) {
    for (const batch of source) {
      hooks.batch?.(batch.length);
      yield batch.map(entry);
    }
  }
  const list = vi.fn((time?: number) => {
    const result = time === undefined ? stops.list() : stops.pollDue(time);
    return Array.isArray(result) ? result.map(entry) : { batches: batches(result.batches) };
  });
  const get = vi.fn((id: string) => stops.get(id));
  const compact = vi.fn(async () => {}), onError = vi.fn();
  const poller = new RetryPoller({
    scheduler: { register: vi.fn(), unregister: vi.fn(() => true) }, retryPollMs: 0, now: () => now,
    stops: {
      list, get, set: (id, stop) => { stops.set(id, stop); },
      pin(id) {
        const pin = stops.pin(id);
        pins.acquired++;
        pins.peak = Math.max(pins.peak, pins.acquired - pins.released);
        hooks.pin?.();
        return { current: pin.current, release() { pins.released++; pin.release(); } };
      },
    },
    idle: () => ({ hasBackground: () => false, isCompacting: () => false, hasRunningDelegateJobs: () => false }),
    shuttingDown: () => !!hooks.shutdown, draining: id => id !== undefined && closed.has(id), holding: () => false,
    async executeRetry(id, expected) {
      sent.push(id);
      hooks.send?.(id);
      if (consume && !stops.clear(id, expected)) throw new Error('未能按原身份移除已投项');
      return true;
    },
    onReset: { compact, handoff: vi.fn(async () => {}), switch: vi.fn(async () => {}) }, onError,
  });
  pollers.push(poller);
  return { db, stops, poller, sent, closed, hooks, pins, list, get, compact, onError };
}

it('快回调也在首个宏任务后按快照顺序各投一次，期间不重入或倒灌', async () => {
  const h = setup();
  let batches = 0;
  h.hooks.batch = () => { batches++; };
  const probe = immediate().then(async () => {
    const start = [batches, h.pins.acquired, h.sent.length];
    await h.poller.tick();
    return start;
  });
  const round = h.poller.tick();
  h.db.writeStop('late', waiting, now);
  const [start] = await Promise.all([probe, round]);
  expect(start).toEqual([0, 0, 0]);
  expect(h.list).toHaveBeenCalledTimes(1);
  expect(h.sent).toEqual(ids);
  expect(h.onError).not.toHaveBeenCalled();
});

it('首项同步同毫秒同值重写尾项，旧轮不借新 token，次轮只投新卡', async () => {
  const h = setup(true);
  const old = h.db.readStopRow('s-1')!;
  h.hooks.send = id => {
    if (id === ids[0]) h.db.writeStop('s-1', old.data, now);
  };
  await h.poller.tick();
  expect(h.sent).toEqual(ids.slice(0, -1));
  const next = h.db.readStopRow('s-1')!;
  expect(next.data).toStrictEqual(old.data);
  expect(next.identity.token).not.toBe(old.identity.token);
  await h.poller.tick();
  expect(h.sent).toEqual(ids);
  expect(h.db.readStopRow('s-1')).toBeUndefined();
  expect(h.onError).not.toHaveBeenCalled();
});

it('首片后关停立即停止，余项留库，解除后续投且归还所有 pin', async () => {
  const h = setup(true);
  let pause: Promise<void> | undefined, count = 0;
  h.hooks.send = () => {
    pause ??= immediate().then(() => { count = h.sent.length; h.hooks.shutdown = true; });
  };
  await h.poller.tick();
  await pause;
  expect(count).toBeGreaterThan(0);
  expect(count).toBeLessThanOrEqual(64);
  expect(h.sent).toEqual(ids.slice(0, count));
  expect(h.stops.listDue(now).map(row => row.sessionId)).toEqual(ids.slice(count));
  expect(h.pins.acquired).toBeGreaterThan(0);
  expect(h.pins.released).toBe(h.pins.acquired);
  h.hooks.shutdown = false;
  await h.poller.tick();
  expect(h.sent).toEqual(ids);
  expect(h.pins.released).toBe(h.pins.acquired);
  expect(h.onError).not.toHaveBeenCalled();
});

it('片间停止、撤销、关闭只拦各自会话，事务新增的等待项到次轮才投', async () => {
  const h = setup(true);
  let change: Promise<void> | undefined;
  h.hooks.send = () => {
    change ??= immediate().then(() => {
      h.closed.add('s-2');
      h.db.transaction(() => {
        h.stops.set('s-4', { ...waiting, state: 'stopped' });
        h.stops.clear('s-3');
        h.db.writeStop('new', waiting, now);
      });
    });
  };
  await h.poller.tick();
  await change;
  const delivered = ids.filter(id => !['s-4', 's-3', 's-2'].includes(id));
  expect(h.sent).toEqual(delivered);
  expect(h.stops.get('s-2')).toEqual(waiting);
  await h.poller.tick();
  expect(h.sent).toEqual([...delivered, 'new']);
  expect(h.onError).not.toHaveBeenCalled();
});

it('冻结未确认集合，排除未到期和失效项，旧空身份可投，单扫后一次关联取身份', async () => {
  const h = setup();
  h.db.writeStop('s-5', { ...waiting, retryAt: now + 1 }, now);
  h.db.writeStop('s-4', { ...waiting, state: 'gave_up' }, now);
  h.db.writeStop('s-3', { ...waiting, error: '过期', retryAt: waiting.at }, now);
  const { db } = h.db as unknown as { db: DatabaseSync };
  db.prepare("DELETE FROM journal_identity WHERE kind='stop' AND session_id=?").run('s-1');
  db.prepare("INSERT INTO journal_identity VALUES('quota',?,?)").run('s-1', 'other');
  expect(h.db.readStopRow('s-1')!.identity.token).toBeNull();
  const receipts: { pendingSessions(): readonly { sessionId: string }[] } = h.db.receipts;
  const pending = vi.spyOn(receipts, 'pendingSessions').mockReturnValue([{ sessionId: 's-2' }]);
  const scan = vi.spyOn(h.db, 'stops');
  const queries = vi.spyOn(h.db as unknown as { sql(query: string): unknown }, 'sql');
  const round = h.poller.tick();
  pending.mockReturnValue([]);
  await round;
  expect(pending).toHaveBeenCalledOnce();
  expect(h.sent).toEqual(ids.filter(id => !['s-5', 's-4', 's-3', 's-2'].includes(id)));
  expect(scan).toHaveBeenCalledOnce();
  const identity = queries.mock.calls.filter(([query]) => /journal_identity/i.test(query));
  expect(identity.filter(([query]) => /LEFT\s+JOIN\s+journal_identity/i.test(query))).toHaveLength(1);
  // 只有 dispatch 的实时 get 允许再点读，装配过程不能为每一行补 token。
  expect(identity).toHaveLength(1 + h.get.mock.calls.length);
  expect(h.onError).not.toHaveBeenCalled();
});

it('解析空片、入队和分派分次让出，慢压缩跨轮独占，取消不再取得 pin', async () => {
  const h = setup();
  for (const id of ids.slice(64, 192)) h.db.writeStop(id, { ...waiting, retryAt: now + 1 }, now);
  h.db.writeStop('s-2', { ...waiting, kind: 'rate_limit', onReset: 'compact' }, now);
  let finish!: () => void;
  const slow = new Promise<void>(resolve => { finish = resolve; });
  h.compact.mockReturnValueOnce(slow);
  // 脉冲只在观察到工作时排队，不轮询时钟，也不制造常驻计时器。
  let turn = 0, pulse: Promise<void> | undefined;
  const parsed: number[] = [], queued: number[] = [], dispatched: number[] = [];
  function mark(events: number[]) {
    events.push(turn);
    pulse ??= immediate().then(() => { turn++; pulse = undefined; });
  }
  h.hooks.batch = () => mark(parsed);
  h.hooks.pin = () => mark(queued);
  h.hooks.send = () => mark(dispatched);
  try {
    await h.poller.tick();
    await pulse;
    expect(new Set(parsed).size).toBeGreaterThanOrEqual(5);
    for (const events of [queued, dispatched]) {
      expect(events.length).toBeGreaterThan(128);
      for (const t of new Set(events)) expect(events.filter(value => value === t).length).toBeLessThanOrEqual(64);
    }
    expect(h.pins.peak).toBeLessThanOrEqual(64);
    expect(h.pins.released).toBe(h.pins.acquired);
    expect(h.compact).toHaveBeenCalledOnce();
    expect(h.sent).toEqual([...ids.slice(0, 64), ...ids.slice(192, -2), 's-1']);
    h.hooks.batch = h.hooks.pin = h.hooks.send = undefined;
    const next = h.poller.tick();
    finish();
    await next;
    expect(h.compact).toHaveBeenCalledOnce();
    await h.poller.tick();
    expect(h.compact).toHaveBeenCalledTimes(2);
    const before = h.pins.acquired;
    const cancelled = h.poller.tick();
    h.poller.dispose();
    await cancelled;
    expect(h.pins.acquired).toBe(before);
    expect(h.pins.released).toBe(before);
    expect(h.onError).not.toHaveBeenCalled();
  } finally { finish(); await pulse; }
});
