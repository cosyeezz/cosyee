import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';
import { BUILTIN_PRICES } from '@cosyee/shared';
import { ledger, type LedgerRequest } from '../ledger/sink.js';
import { LegacyFixture } from './legacy.fixture.ts';
import { startServer } from '../server.js';
import type { Ledger } from './ledger.ts';
import type { Store } from '../storage/v1/core.ts';

const loaded = vi.hoisted(() => vi.fn());
vi.mock('./host.js', async original => {
  loaded();
  return original();
});

const temp = () => fs.mkdtempSync(path.join(process.env.COSYEE_HOME!, 'cosyee-usage-'));
const row: LedgerRequest = {
  backend: 'claude', id: 'request with spaces', at: Date.now(), account: 'default', accountKind: 'subscription',
  session: 'session1', layer: 'native', agent: null, toolUseId: null, model: 'claude-opus-5-5', effort: null,
  input: 7, create5m: 2, create1h: 3, read: 4, output: 1, reasoning: 0, fast: false, usGeo: false, estimated: true,
};
const query = { filter: { machine: 'local', account: 'default', session: 'session1', days: 7 as const }, page: 1 };

it('显式关闭优先于环境变量，不载入宿主或创建目录', async () => {
  const dir = temp();
  vi.stubEnv('COSYEE_USAGE_V2', ' on ');
  try {
    const srv = await startServer({ stateFile: path.join(dir, 'state.json'), port: 0, webDist: null, usageV2: false });
    try {
      const api = `http://127.0.0.1:${srv.port}/api/usage-v2`;
      expect(await (await fetch(`${api}/status`)).json()).toEqual({ enabled: false });
      expect((await fetch(`${api}/query`, { method: 'POST' })).status).toBe(404);
      expect(loaded).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(dir, 'usage-v2'))).toBe(false);
    } finally { await srv.stop(); }
  } finally { vi.unstubAllEnvs(); }
});

it('真实服务以新账本为准，重复及跨重启修订只计一次，界面可查询、查看和导出', async () => {
  const dir = temp();
  const table = vi.fn(() => ({ ...BUILTIN_PRICES, source: 'official' as const, fetchedAt: 123 }));
  const opts = { stateFile: path.join(dir, 'state.json'), port: 0, webDist: null, pricing: { table } };
  for (const pass of [1, 2]) {
    vi.stubEnv('COSYEE_USAGE_V2', ' TrUe ');
    const srv = await startServer(opts).finally(() => vi.unstubAllEnvs());
    try {
      const base = `http://127.0.0.1:${srv.port}/api`;
      const api = `${base}/usage-v2`;
      const post = (op: string, data: unknown) => fetch(`${api}/${op}`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
      const status = async () => (await fetch(`${api}/status`)).json() as Promise<{ official: boolean; intake: { lost: number; written: number } }>;
      expect(await status()).toMatchObject({ enabled: true, machine: 'local', failure: null });
      expect((await fetch(`${api}/status`, { headers: { 'x-cosyee-agent-token': srv.agentToken } })).status).toBe(403);
      expect((await fetch(`${api}/status`, { headers: { 'x-cosyee-agent-token': 'invalid' } })).status).toBe(403);
      expect((await post('query', { query: { ...query, page: 0 } })).status).toBe(400);
      expect((await post('query', { query: { ...query, filter: { ...query.filter, machine: 'other' } } })).status).toBe(403);
      const flush = () => fetch(`${base}/ledger/windows`).then(res => res.json());
      if (pass === 1) {
        ledger.record(row);
        // 新账本异步合并同批更新。先确认初版可查，再投递修订，才能验证版本递增。
        await vi.waitFor(async () => {
          expect(await (await post('query', { query })).json()).toMatchObject({
            totals: { requests: 1, ordinary: row.input, output: row.output },
          });
        }, { timeout: 6000 });
      }
      const final = { ...row, input: 10, output: pass * 10, estimated: false };
      ledger.record(final);
      ledger.record({ ...final, input: 2 });
      await flush();
      ledger.record(final);
      await flush();
      await vi.waitFor(async () => expect(await status()).toMatchObject({
        official: true, intake: { lost: 0, failure: null, written: expect.any(Number) },
      }), { timeout: 5000 });
      const page = await vi.waitFor(async () => {
        const value = await (await post('query', { query })).json() as { snapshot: string; rows: { id: string }[] };
        expect(value).toMatchObject({ totals: { requests: 1, ordinary: 10, input: 19, write: 5, output: final.output },
          rows: [{ purpose: 'native', session: row.session }] });
        return value;
      }, { timeout: 6000 });
      const bound = { ...query, snapshot: page.snapshot };
      const detail = await post('detail', { query: bound, id: page.rows[0].id });
      expect(await detail.json()).toMatchObject({ priceVersion: 'official:123', measures: expect.arrayContaining([
        expect.objectContaining({ name: 'write1h', value: 3, basis: '实报' }),
      ]) });
      const download = await post('export', { query: bound });
      expect(download.headers.get('content-disposition')).toContain('usage-v2.json');
      expect(await download.json()).toMatchObject({ rows: [{ measures: { output: { value: final.output } } }] });
    } finally { await srv.stop(); }
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(path.join(dir, 'usage-v2', 'usage.db'), { readOnly: true });
    try {
      expect(db.prepare('SELECT v,location FROM head').all()).toEqual([{ v: pass + 1, location: 'hot' }]);
      expect(db.prepare('SELECT v FROM admission').all()).toEqual([{ v: pass + 1 }]);
    }
    finally { db.close(); }
  }
});

it('只有界面可以发起切换，不能允许缺笔，切换后不能重复执行', async () => {
  const dir = temp();
  const store = new LegacyFixture({ path: path.join(dir, 'usage-ledger.sqlite') });
  try { store.record(row); store.flush(); } finally { store.close(); }
  const srv = await startServer({ stateFile: path.join(dir, 'state.json'), port: 0, webDist: null, usageV2: true });
  try {
    const api = `http://127.0.0.1:${srv.port}/api/usage-v2`;
    const adopt = (body: object, token?: string) => fetch(`${api}/adopt`, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...(token ? { 'x-cosyee-agent-token': token } : {}) },
    });
    expect((await adopt({}, srv.agentToken)).status).toBe(403);
    expect((await adopt({ missing: 1 })).status).toBe(400);
    expect(await (await fetch(`${api}/status`)).json()).toMatchObject({ official: false });
    const started = await adopt({ missing: 0 });
    expect(started.status).toBe(202);
    expect(await started.json()).toMatchObject({ adoption: { running: true } });
    await vi.waitFor(async () => {
      expect(await (await fetch(`${api}/status`)).json()).toMatchObject({
        official: true, adoption: { running: false, report: { missing: 0 } },
      });
    }, { timeout: 10000 });
    expect((await adopt({})).status).toBe(409);
  } finally { await srv.stop(); }
}, 20000);

it('队列满、回调抛错、查证未决均不影响旧账本，未知只查原号', async () => {
  const { createLegacySink } = await import('./legacySink.ts');
  const submit = vi.fn(async (_event: { eventId: string }) => 'unknown');
  const receipt = vi.fn(async () => 'unknown');
  const mirror = createLegacySink({ db: { hot: { read: async () => ({ status: 'committed', rows: [[]] }) } },
    submit, receipt } as unknown as Ledger, { capacity: 1 });
  const store = new LegacyFixture({ path: ':memory:', onCommitted: r => {
    if (r.id === 'error') throw Error('测试回调异常');
    mirror.record(r);
  } });
  try {
    store.snapshot({ backend: 'claude', account: 'default', accountKind: 'subscription', kind: 'session', group: null,
      at: row.at, percent: 10, resetsAt: null, windowMs: null, source: 'event' });
    for (const id of ['one', 'two', 'error']) store.record({ ...row, id, allocated: true });
    store.flush();
    await mirror.stop();
    expect(store.enabled()).toBe(true);
    expect(store.queryRequests({})).toHaveLength(3);
    expect(mirror.stats()).toEqual({ accepted: 1, dropped: 1, failed: 1, recovered: 0, pending: 0 });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      provider: { namespace: 'claude', key: 'one' },
      measures: expect.objectContaining({ ordinary: { value: 7, quality: 'allocated' } }),
    }));
    expect(receipt).toHaveBeenCalledWith(submit.mock.calls[0][0].eventId);
  } finally { store.close(); }
});

it('漏记按旧账本补录：首次开启不导入历史，重启补缺口，队列满后自动补，中断保留起点', async () => {
  const { createLegacySink } = await import('./legacySink.ts');
  const checkpoint = path.join(temp(), 'mirror.json');
  const from = () => JSON.parse(fs.readFileSync(checkpoint, 'utf8')).from as number;
  const admitted = new Map<string, { v: number; fingerprint: string }>();
  const ids: string[] = [];
  let hang = false;
  const { digest, key } = await import('./ledger.ts');
  const { content } = await import('./v1.ts');
  const fake = {
    db: { hot: { read: async ([{ params }]: { params: string[] }[]) => {
      const last = admitted.get(params[0]);
      return { status: 'committed', rows: [last ? [last] : []] };
    } } },
    submit: async (event: import('./v1.ts').UsageEvent) => {
      if (hang) await new Promise(() => {});
      admitted.set(key(event), { v: event.revision, fingerprint: digest(content(event)) });
      ids.push(event.provider!.key);
      return 'committed';
    },
  } as unknown as Ledger;
  const day = 86_400_000;
  let time = row.at;
  let mirror: ReturnType<typeof createLegacySink> | undefined;
  const store = new LegacyFixture({ path: ':memory:', now: () => time, onCommitted: r => mirror?.record(r) });
  const add = (id: string, at: number) => { store.record({ ...row, id, at }); };
  const open = (capacity?: number) => {
    mirror = createLegacySink(fake, { capacity, checkpoint, now: () => time });
    mirror.backfill((after, limit) => store.requestsAfter(after, limit));
    return mirror;
  };
  try {
    add('history', time - 1000);
    store.flush();
    let current = open();
    await vi.waitFor(() => expect(from()).toBe(time));
    add('live', time);
    store.flush();
    await current.stop();
    expect(ids).toEqual(['live']);

    mirror = undefined;
    time += 5 * day;
    for (let i = 0; i < 300; i++) add(`gap${i}`, time - 1000 + i);
    add('ancient', time - 20 * day);
    store.flush();
    current = open(1);
    await vi.waitFor(() => expect(current.stats().recovered).toBeGreaterThanOrEqual(300));
    expect(ids).not.toContain('ancient');
    for (const id of ['full1', 'full2', 'full3']) add(id, time);
    store.flush();
    expect(current.stats().dropped).toBe(2);
    await vi.waitFor(() => expect(ids).toEqual(expect.arrayContaining(['full1', 'full2', 'full3'])));
    await current.stop();
    expect(new Set(ids).size).toBe(ids.length);
    expect(from()).toBe(time);

    mirror = undefined;
    const last = time;
    time += day;
    add('stuck', time);
    store.flush();
    hang = true;
    current = open();
    await current.stop(20);
    expect(from()).toBe(last - day);
  } finally { store.close(); }
});

it('首轮冷复制不挡 HTTP 监听，停机等待在途写入且不改变热明细', async () => {
  const dir = temp();
  const root = path.join(dir, 'usage-v2');
  const { openUsageHost } = await import('./host.js');
  const { Store } = await import('../storage/v1/core.ts');
  const archive = await import('./copyArchive.ts');
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  function rows(file: string, sql: string) {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return db.prepare(sql).all(); } finally { db.close(); }
  }
  const hot = path.join(root, 'usage.db');
  const at = Date.now() - 2 * 86400000;
  const month = 'm' + new Date(at).toISOString().slice(0, 7).replace('-', '');
  const seed = await openUsageHost({ dir: root, now: () => at });
  try {
    seed.record({ ...row, at });
    await vi.waitFor(() => {
      expect(rows(hot, 'SELECT location FROM head WHERE NOT EXISTS (SELECT 1 FROM pending)')).toEqual([{ location: 'hot' }]);
    }, { timeout: 5000 });
  } finally { await seed.stop(); }
  const before = rows(hot, 'SELECT * FROM detail');
  expect(before).toHaveLength(1);
  const head = rows(hot, 'SELECT * FROM head');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const write = Store.prototype.writeBatch;
  const pending = vi.spyOn(Store.prototype, 'writeBatch').mockImplementationOnce(async function (this: Store, ...args) {
    await gate;
    return write.apply(this, args);
  });
  const create = archive.createCopyArchive;
  const factory = vi.spyOn(archive, 'createCopyArchive').mockImplementationOnce(options => {
    const copier = create(options);
    vi.spyOn(copier, 'stop');
    return copier;
  });
  const starting = startServer({ stateFile: path.join(dir, 'state.json'), port: 0, webDist: null, usageV2: true });
  let listening = false;
  void starting.then(() => { listening = true; }, () => {});
  try {
    await vi.waitFor(() => {
      expect(pending).toHaveBeenCalledOnce();
      expect(listening).toBe(true);
    }, { timeout: 8000 });
    const srv = await starting;
    const status = await fetch(`http://127.0.0.1:${srv.port}/api/usage-v2/status`);
    expect(await status.json()).toMatchObject({ enabled: true, official: true, copy: { copied: 0, failed: 0 } });
    const copier = factory.mock.results[0].value;
    let stopped = false;
    const stopping = srv.stop().then(() => { stopped = true; });
    await vi.waitFor(() => expect(copier.stop).toHaveBeenCalledOnce(), { timeout: 6000 });
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(copier.stats()).toMatchObject({ copied: 1, failed: 0 });
    expect(rows(hot, 'SELECT * FROM detail')).toEqual(before);
    expect(rows(hot, 'SELECT * FROM head')).toEqual(head);
    expect(rows(hot, 'SELECT month FROM usage_copy')).toEqual([{ month }]);
    expect(rows(path.join(root, 'cold', `part-${month}.db`), 'SELECT * FROM detail')).toEqual(before);
    const reopened = await openUsageHost({ dir: root });
    try {
      const page = await reopened.request('query', query, '', new AbortController().signal);
      expect(page).toMatchObject({ code: 200, data: { archiveBacklog: 0 } });
    } finally { await reopened.stop(); }
  } finally {
    release();
    pending.mockRestore();
    factory.mockRestore();
    await (await starting).stop();
  }
});

it('实例锁冲突时启动降级，不影响旧账本', async () => {
  const dir = temp();
  const { openUsageHost } = await import('./host.js');
  const host = await openUsageHost({ dir: path.join(dir, 'usage-v2') });
  try {
    const srv = await startServer({ stateFile: path.join(dir, 'state.json'), port: 0, webDist: null, usageV2: true });
    try {
      const base = `http://127.0.0.1:${srv.port}/api`;
      expect(await (await fetch(`${base}/usage-v2/status`)).json()).toMatchObject({ official: false, failure: '初始化失败' });
      expect((await fetch(`${base}/usage-v2/query`, { method: 'POST' })).status).toBe(503);
      ledger.record(row);
      expect(await (await fetch(`${base}/ledger/windows`)).json()).toMatchObject({ enabled: true });
    } finally { await srv.stop(); }
  } finally { await host.stop(); }
});
