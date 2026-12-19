import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import type { StopInfo } from '@cosyee/shared';
import type { InternalJob, JobCtx } from '../../scheduler/index.js';
import { MainRuntime, type MainRuntimeOptions } from '../host/mainRuntime.js';
import { fixture } from '../runtime/fake-adapter.js';
import { Store } from '../runtime/store.js';
import { copyScheduledStop, matchesStoredStop, sameScheduledStop, StopStore } from './stops.js';

const now = 4_000_000_000_000;
const waiting: StopInfo = {
  kind: 'rate_limit', state: 'waiting', reason: '限流', account: 'a', attempts: 2,
  at: now - 200, retryAt: now - 100, suggest: { account: 'b', remainPct: 80 },
};
const retrying = { ...waiting, state: 'retrying' as const, attempts: 3, at: now };
const stores: Store[] = [];
const runtimes: MainRuntime[] = [];
afterEach(async () => {
  try { for (const runtime of runtimes.splice(0)) await runtime.dispose(); }
  finally {
    vi.restoreAllMocks();
    for (const db of stores.splice(0)) db.close();
  }
});

function file() {
  const dir = realpathSync(process.env.COSYEE_HOME!);
  expect(dirname(dir)).toBe(realpathSync(tmpdir()));
  expect(basename(dir)).toMatch(/^cosyee-/);
  return join(dir, 'cosyee-stop-' + randomUUID() + '.sqlite');
}

function connect(database: string) {
  const db = new Store(database);
  stores.push(db);
  return db;
}

// 不经过本地通知，原样写回同一毫秒的记录。保留返回的身份，连同值回滚也能识别。
function writer(database: string) {
  const peer = connect(database);
  const rewrite = vi.fn(() => peer.writeStop('s', peer.readStop('s'), now));
  function preserved(info: StopInfo) {
    const row = peer.readStopRow('s')!;
    expect(row.data).toStrictEqual(info);
    expect(rewrite).toHaveBeenCalledOnce();
    expect(rewrite).toHaveReturnedWith(row.identity);
  }
  return { peer, rewrite, preserved };
}

async function setup(options: Partial<MainRuntimeOptions> = {}) {
  const database = file();
  const seed = fixture(true, { database });
  try {
    const engine = await seed.registry.get(seed.type);
    await engine.open({ sessionId: 's', kind: 'chat', cwd: '/work', model: 'one' });
    new StopStore(seed.registry.store, { now: () => now }).set('s', waiting);
  } finally { await seed.dispose(); }

  const f = fixture(true, { database });
  const { registry, adapter } = f;
  const jobs = new Map<string, InternalJob>();
  const onChange = vi.fn(), onError = vi.fn();
  const runtime = new MainRuntime({
    registry, now: () => now, onChange, onError,
    scheduler: {
      register(job) { jobs.set(job.id, job); },
      unregister: id => jobs.delete(id), upsertKeyed: vi.fn(),
    },
    canResume: () => true, schedule: vi.fn(), markUnread: vi.fn(), stopDelivery: vi.fn(),
    shuttingDown: () => false, draining: () => false, holding: () => false,
    hasBackground: () => false, hasRunningDelegateJobs: () => false,
    isQuotaCompactActive: () => false, isHostCompacting: () => false,
    ...options,
  });
  runtimes.push(runtime);
  await runtime.start();
  expect(registry.peekLocal('s')).toBeUndefined();
  const hooks: { start?(): void; prompt?(): void } = {};
  const create = adapter.createDriver;
  vi.spyOn(adapter, 'createDriver').mockImplementation(async context => {
    const driver = await create(context);
    const start = driver.start;
    driver.start = async (spec, emit) => {
      hooks.start?.();
      const live = await start(spec, emit);
      const prompt = live.prompt;
      live.prompt = async request => { hooks.prompt?.(); return prompt(request); };
      return live;
    };
    return driver;
  });
  async function poll() {
    await jobs.get('engine.retryPoll')!.run({} as JobCtx);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(onError).not.toHaveBeenCalled();
  }
  return { ...writer(database), f, registry, hooks, poll, onChange, stops: runtime.stops, mains: runtime.mains };
}

it('取时间时另一连接同值重写，旧条件写不通知也不结束在途回合', () => {
  const database = file(), db = connect(database);
  const { peer, rewrite, preserved } = writer(database);
  const { db: sql } = db as unknown as { db: DatabaseSync };
  sql.prepare('INSERT INTO inflight(s,t) VALUES(?,?)').run('s', 'turn');
  const clock = vi.fn(() => now), onChange = vi.fn();
  const stops = new StopStore(db, { now: clock, onChange });
  const finish = vi.spyOn(db, 'finishInflight');
  peer.writeStop('s', waiting, now);
  const old = stops.get('s')!;
  clock.mockImplementationOnce(() => { rewrite(); return now; });
  expect(stops.setIfCurrent('s', retrying, () => true, 'turn', old)).toBe(false);
  preserved(waiting);
  expect(finish).not.toHaveBeenCalled();
  expect(db.hasInflight('s', 'turn')).toBe(true);
  expect(onChange).not.toHaveBeenCalled();
});

it('轮询查目录期间同值替换，旧轮释放 pin，下一轮只投最新一次', async () => {
  const findCwd = vi.fn(async () => '/work');
  const h = await setup({ findCwd });
  const pin = vi.spyOn(h.stops, 'pin');
  const accounts = vi.spyOn(h.f.adapter, 'accounts');
  findCwd.mockImplementationOnce(async () => {
    await Promise.resolve();
    h.rewrite();
    return '/work';
  });
  await h.poll();
  h.preserved(waiting);
  expect(pin).toHaveBeenCalledOnce();
  expect(pin.mock.results[0]!.value.current()).toBe(false);
  expect(accounts).not.toHaveBeenCalled();
  expect(h.onChange).not.toHaveBeenCalled();
  expect(h.f.requests).toHaveLength(0);
  await h.poll();
  expect(findCwd).toHaveBeenCalledTimes(2);
  expect(h.f.requests).toHaveLength(1);
  expect(h.peer.readStop('s')).toBeUndefined();
});

it('确认目录缺失后同值重排，旧 gave_up 不覆盖也不误通知', async () => {
  const clock = vi.fn(() => now), findCwd = vi.fn(async () => null);
  const h = await setup({ now: clock, findCwd });
  findCwd.mockImplementationOnce(async () => {
    // 在最后一次 get 之后，构造 gave_up 取时间时换代。
    clock.mockImplementationOnce(() => { h.rewrite(); return now; });
    return null;
  });
  await h.poll();
  h.preserved(waiting);
  expect(h.onChange).not.toHaveBeenCalled();
  await h.poll();
  expect(h.stops.get('s')?.state).toBe('gave_up');
  expect(h.onChange).toHaveBeenCalledOnce();
  expect(h.f.requests).toHaveLength(0);
});

it('启动中另一连接重写 retrying，ready 阻止实际投递', async () => {
  const h = await setup();
  h.hooks.start = h.rewrite;
  await h.poll();
  h.preserved(retrying);
  expect(h.onChange.mock.calls).toEqual([['s', retrying]]);
  expect(h.f.requests).toHaveLength(0);
  expect(h.registry.store.pending('s')).toEqual([]);
});

it('旧投递返回 false 或抛错，都不能回滚同值新持有人的 retrying', async () => {
  const h = await setup();
  const main = await h.mains.resume('s');
  const session = h.registry.peekLocal('s')!;
  const send = session.send.bind(session);
  const guarded: {
    send(message: Parameters<typeof session.send>[0], ready: () => boolean):
      Promise<Awaited<ReturnType<typeof session.send>> | undefined>;
  } = session;
  const delivery = vi.spyOn(guarded, 'send');
  for (const fail of [false, true]) {
    if (fail) h.stops.set('s', waiting);
    h.onChange.mockClear();
    h.rewrite.mockClear();
    delivery.mockImplementationOnce(async message => {
      h.rewrite();
      if (fail) throw new Error('投递失败');
      return send(message, () => false);
    });
    if (fail) await expect(main.retry()).rejects.toThrow('投递失败');
    else expect(await main.retry()).toBe(false);
    h.preserved(retrying);
    expect(h.onChange.mock.calls).toEqual([['s', retrying]]);
  }
  expect(h.f.requests).toHaveLength(0);
});

it('迟到的 turn.end 保留同值新持有人，正常回合只清自己的记录', async () => {
  const h = await setup();
  h.hooks.prompt = h.rewrite;
  await h.poll();
  expect(h.f.requests).toHaveLength(1);
  expect(h.registry.peekLocal('s')?.state().lastTurn?.outcome).toBe('ok');
  h.preserved(retrying);
  expect(h.onChange.mock.calls).toEqual([['s', retrying]]);
  delete h.hooks.prompt;
  h.stops.set('s', waiting);
  h.onChange.mockClear();
  await h.poll();
  expect(h.f.requests).toHaveLength(2);
  expect(h.onChange.mock.calls).toEqual([['s', retrying], ['s', null]]);
  expect(h.peer.readStop('s')).toBeUndefined();
});

it('重建 StopStore 扫描后同值替换，只复位未被换代的 retrying', () => {
  const database = file(), db = connect(database);
  const { peer, rewrite, preserved } = writer(database);
  peer.writeStop('s', retrying, now);
  peer.writeStop('other', retrying, now);
  const rows = db.stopRows.bind(db);
  vi.spyOn(db, 'stopRows').mockImplementationOnce(function* () {
    yield* rows();
    rewrite();
  });
  const onChange = vi.fn();
  const loaded = new StopStore(db, { now: () => now, onChange });
  preserved(retrying);
  expect(loaded.get('other')).toStrictEqual({ ...retrying, state: 'waiting' });
  expect(onChange).not.toHaveBeenCalled();
});

it('复用旧对象和通知重入不串身份，独立副本不泄漏身份，旧 pin 不伤新读者', () => {
  const database = file(), db = connect(database), peer = connect(database);
  peer.writeStop('s', waiting, now);
  const stops = new StopStore(db, { now: () => now });
  const old = stops.get('s')!, listed = stops.list()[0]!.info;
  const first = stops.pin('s'), second = stops.pin('s');
  first.release();
  first.release();
  expect(first.current()).toBe(false);
  expect(second.current()).toBe(true);
  const seen: StopInfo[] = [], pins: boolean[] = [];
  const changed = vi.fn();
  const off = stops.onChange((id, info) => {
    if (!info) return;
    pins.push(second.current());
    seen.push(info);
    if (seen.length === 1) stops.writeIfCurrent(id, old, undefined, undefined, info);
  }, 's');
  const unsubscribe = stops.onChange(changed);
  const outer = stops.writeIfCurrent('s', old, undefined, undefined, listed);
  off();
  unsubscribe();
  if (!outer) throw new Error('首次条件写失败');
  expect(pins).toEqual([false, false]);
  const current = stops.pin('s');
  try {
    second.release();
    expect(current.current()).toBe(true);
    const latest = stops.get('s')!;
    expect(changed.mock.calls).toStrictEqual([['s', waiting], ['s', waiting]]);
    const [innerCopy, outerCopy] = changed.mock.calls.map(([, info]) => info as StopInfo);
    expect(outerCopy).not.toBe(seen[0]);
    expect(outerCopy!.suggest).not.toBe(seen[0]!.suggest);
    expect(sameScheduledStop(outer, outerCopy)).toBe(true);
    expect(sameScheduledStop(latest, innerCopy)).toBe(true);
    expect(sameScheduledStop(old, outer)).toBe(false);
    for (const stale of [old, listed, outer, outerCopy!, copyScheduledStop(seen[0]!)]) {
      expect(sameScheduledStop(stale, latest)).toBe(false);
      expect(matchesStoredStop(peer, 's', stale)).toBe(false);
      expect(stops.clear('s', stale)).toBe(false);
    }
    expect(stops.clear('s', structuredClone(latest))).toBe(false);
    expect(stops.setIfCurrent('s', old, undefined, undefined, null)).toBe(false);
    expect(current.current()).toBe(true);
    expect([...peer.stops()]).toStrictEqual([{ sessionId: 's', data: waiting }]);
    for (const info of [latest, listed, outer, ...seen, outerCopy!, innerCopy!]) {
      expect(new Set(Reflect.ownKeys(info))).toEqual(new Set(Reflect.ownKeys(waiting)));
      expect(JSON.parse(JSON.stringify(info))).toStrictEqual(waiting);
    }
    expect(stops.clear('s', innerCopy!)).toBe(true);
    expect(current.current()).toBe(false);
    expect(stops.setIfCurrent('s', old, undefined, undefined, null)).toBe(true);
    expect(stops.clear('s', latest)).toBe(false);
    expect(peer.readStop('s')).toStrictEqual(waiting);
  } finally { current.release(); }
});
