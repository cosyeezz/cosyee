import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { BUILTIN_PRICES } from '@cosyee/shared';
import type { LedgerRequest } from '../ledger/sink.js';
import { Store } from '../storage/v1/core.ts';
import { openOfficialUsageHost } from './host.ts';
import { createReferenceLedger } from './reference.fixture.ts';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
type Host = Awaited<ReturnType<typeof openOfficialUsageHost>>;
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 1, 2, 12, 0, 0);
const TABLE = { ...BUILTIN_PRICES };
const monthOf = (t: number) => 'm' + new Date(t).toISOString().slice(0, 7).replace('-', '');
const REAL_NOW = Date.now.bind(Date);

afterEach(() => { vi.restoreAllMocks(); });

// 存储 v1 的工作线程用真实时钟核对主线程传来的 deadline；把查询时钟拨到合成时间时，
// 需要同步延长传给 SQLite 工作线程的超时，避免它把合成时钟算成已过期。
function bridgeStorageClock() {
  const original = (Store.prototype as any).send;
  const spy = vi.spyOn(Store.prototype as any, 'send') as any;
  spy.mockImplementation(function (this: any, ...args: any[]) {
    const shift = Math.max(0, REAL_NOW() - Date.now());
    if (shift > 0) {
      const options = args[2] ?? {};
      args[2] = { ...options, timeoutMs: (options.timeoutMs ?? 30_000) + shift };
    }
    return original.apply(this, args);
  });
}

function rowOf(id: string, at: number, index: number, session = 'session-joint'): LedgerRequest {
  const codex = index % 2 === 1;
  return {
    backend: codex ? 'codex' : 'claude',
    id,
    at,
    account: 'default',
    accountKind: 'subscription',
    session,
    layer: codex ? 'native' : 'main',
    agent: null,
    toolUseId: null,
    model: codex ? 'gpt-5.5' : 'claude-opus-5-5',
    effort: null,
    input: 100 + index * 10,
    create5m: 20 + index * 10,
    create1h: 30 + index * 10,
    read: 40 + index * 10,
    output: 50 + index * 10,
    reasoning: 5 + index,
    fast: false,
    usGeo: false,
    estimated: codex,
  };
}

const sum = (rows: readonly LedgerRequest[], pick: (r: LedgerRequest) => number) =>
  rows.reduce((n, r) => n + pick(r), 0);

function query(days: number, session = 'session-joint') {
  return { filter: { machine: 'local', account: 'default', session, days }, page: 1 };
}

async function request(host: Host, time: number, op: 'query' | 'detail' | 'export', q: unknown, id = '') {
  const spy = vi.spyOn(Date, 'now').mockReturnValue(time);
  try {
    const result = await host.request(op, q as any, id, new AbortController().signal);
    if (result.code !== 200) throw Error(`${op} 返回 ${result.code}`);
    return result.data as any;
  } finally {
    spy.mockRestore();
  }
}

function dbRows(file: string, sql: string): any[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).all() as any[]; } finally { db.close(); }
}

async function settle(host: Host, expected: number, time: number, session = 'session-joint') {
  await vi.waitFor(() => {
    expect(host.status().intake).toMatchObject({ written: expected, pending: 0, dead: {}, lost: 0, failure: null });
  }, { timeout: 10_000 });
  await vi.waitFor(async () => {
    const page = await request(host, time, 'query', query(180, session));
    expect(page.totals.requests).toBe(expected);
    expect(page.coverage).toBe('complete');
  }, { timeout: 10_000 });
}

it('冷热联合：24小时门槛、UTC月分库、归档前后与重启一致、与旧账本对账、90天明细与长期汇总', async () => {
  bridgeStorageClock();
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-joint-'));
  const hotFile = join(dir, 'usage.db');
  const specs: [string, number][] = [
    ['old95', NOW - 95 * DAY],
    ['y-end', Date.UTC(2025, 11, 31, 23, 59, 59, 999)],
    ['y-start', Date.UTC(2026, 0, 1, 0, 0, 0, 0)],
    ['jan-end', Date.UTC(2026, 0, 31, 23, 59, 59, 999)],
    ['feb-start', Date.UTC(2026, 1, 1, 0, 0, 0, 0)],
    ['due-edge', NOW - DAY],
    ['young', NOW - DAY + 3_600_000],
  ];
  const rows = specs.map(([id, at], i) => rowOf(id, at, i));
  const due = rows.filter(r => r.at <= NOW - DAY);
  expect(due).toHaveLength(6);
  expect(monthOf(rows.find(r => r.id === 'old95')!.at)).toBe('m202510');
  expect(monthOf(rows.find(r => r.id === 'y-end')!.at)).toBe('m202512');
  expect(monthOf(rows.find(r => r.id === 'y-start')!.at)).toBe('m202601');
  expect(monthOf(rows.find(r => r.id === 'jan-end')!.at)).toBe('m202601');
  expect(monthOf(rows.find(r => r.id === 'feb-start')!.at)).toBe('m202602');

  let host: Host | undefined;
  let hotBefore: any[] = [];
  let headBefore: any[] = [];
  let baseline: any;
  let baselineDetail: any;
  let old30: any;
  let host30: any;
  let host90: any;
  let host180: any;
  const coldDir = join(dir, 'cold');
  try {
    // 归档前：先记满热库（后台冷复制首轮在写入前已跑过，下一轮在 60 秒后）
    host = await openOfficialUsageHost({ dir, price: () => TABLE, now: () => NOW });
    for (const row of rows) host.sink.record(row);
    await settle(host, rows.length, NOW);

    host180 = await request(host, NOW, 'query', query(180));
    baseline = host180.totals;
    expect(baseline.requests).toBe(rows.length);
    expect(typeof baseline.estimate).toBe('number');
    expect(baseline.estimate).not.toBeNull();
    const dueRow = rows.find(r => r.id === 'due-edge')!;
    const dueItem = host180.rows.find((r: any) => r.time === new Date(dueRow.at).toISOString());
    expect(dueItem).toBeTruthy();
    baselineDetail = await request(host, NOW, 'detail', { ...query(180), snapshot: host180.snapshot }, dueItem.id);
    const measureValue = (name: string) =>
      baselineDetail.measures.find((m: any) => m.name === name)?.value;
    expect(measureValue('ordinary')).toBe(dueRow.input);
    expect(measureValue('read')).toBe(dueRow.read);
    expect(measureValue('write')).toBe(dueRow.create5m + dueRow.create1h);
    expect(measureValue('write5m')).toBe(dueRow.create5m);
    expect(measureValue('write1h')).toBe(dueRow.create1h);
    expect(measureValue('output')).toBe(dueRow.output);
    expect(measureValue('input')).toBe(dueRow.input + dueRow.read + dueRow.create5m + dueRow.create1h);
    expect(measureValue('reasoning')).toBe(dueRow.reasoning);
    expect(baselineDetail.priceVersion).toBe('builtin:builtin');

    // 90 天明细上限与长期汇总（days=180 汇总仍包含 95 天前的记录，但明细行没有）
    expect(host180.totals.requests).toBe(rows.length);
    expect(host180.rows).toHaveLength(6);
    expect(host180.rows.map((r: any) => r.time)).not.toContain(new Date(rows[0]!.at).toISOString());
    host90 = await request(host, NOW, 'query', query(90));
    expect(host90.totals.requests).toBe(6);
    expect(host90.rows).toHaveLength(6);
    host30 = await request(host, NOW, 'query', query(30));
    expect(host30.totals.requests).toBe(4);
    expect(host30.rows).toHaveLength(4);

    await host.stop();
    host = undefined;
    hotBefore = dbRows(hotFile, 'SELECT k,t,v,h,body FROM detail ORDER BY k');
    headBefore = dbRows(hotFile, 'SELECT k,t,v,h,location FROM head ORDER BY k');
    expect(hotBefore).toHaveLength(rows.length);
    expect(dbRows(hotFile, 'SELECT * FROM usage_copy')).toEqual([]);
    expect(readdirSync(coldDir).filter(f => f.startsWith('part-'))).toEqual([]);

    // 旧账本：summary 的请求数和 token、明细（sessionRequests）与旧口径一致
    const old = createReferenceLedger({
      path: join(dir, 'old-ledger.sqlite'),
      prices: () => TABLE,
      accountInfo: () => ({ name: null }),
      now: () => NOW,
    });
    try {
      for (const row of rows) old.sink.record(row);
      old.flush?.();
      const s30 = old.summary('30d');
      const recent = rows.filter(r => r.at >= s30.sinceAt && r.at < s30.untilAt);
      expect(recent.map(r => r.id).sort()).toEqual(['due-edge', 'feb-start', 'jan-end', 'young']);
      expect(s30.totals.requests).toBe(recent.length);
      expect(s30.totals.tokens).toEqual({
        input: sum(recent, r => r.input),
        create5m: sum(recent, r => r.create5m),
        create1h: sum(recent, r => r.create1h),
        read: sum(recent, r => r.read),
        output: sum(recent, r => r.output),
        reasoning: sum(recent, r => r.reasoning),
      });
      expect(host30.totals).toMatchObject({
        requests: s30.totals.requests,
        ordinary: s30.totals.tokens.input,
        read: s30.totals.tokens.read,
        write: s30.totals.tokens.create5m + s30.totals.tokens.create1h,
        output: s30.totals.tokens.output,
        input: s30.totals.tokens.input + s30.totals.tokens.read + s30.totals.tokens.create5m + s30.totals.tokens.create1h,
      });
      const oldReqs = old.sessionRequests('session-joint');
      expect(oldReqs.map(r => r.id).sort()).toEqual(rows.map(r => r.id).sort());
      expect(baseline.requests).toBe(oldReqs.length);
      expect(baseline.ordinary).toBe(sum(oldReqs, r => r.input));
      expect(baseline.read).toBe(sum(oldReqs, r => r.read));
      expect(baseline.write).toBe(sum(oldReqs, r => r.create5m + r.create1h));
      expect(baseline.output).toBe(sum(oldReqs, r => r.output));
      expect(baseline.input).toBe(sum(oldReqs, r => r.input + r.read + r.create5m + r.create1h));
    } finally { old.close(); }
  } finally {
    if (host) await host.stop();
  }

  // 归档中：卡住第一个冷写，再放行；总请求数、各 token、估价与归档前一致
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const archiveStarted = new Promise<void>(resolve => { started = resolve; });
  let gated = false;
  const originalWriteBatch = Store.prototype.writeBatch;
  const writeBatchSpy = vi.spyOn(Store.prototype, 'writeBatch').mockImplementation(async function (this: Store, ...args) {
    const items = (args as any[])[0];
    if (!gated && Array.isArray(items) && typeof items[0]?.id === 'string' && items[0].id.startsWith('copy:')) {
      gated = true;
      started();
      await gate;
    }
    return originalWriteBatch.apply(this, args);
  });
  let host2: Host | undefined;
  try {
    host2 = await openOfficialUsageHost({ dir, price: () => TABLE, now: () => NOW });
    await archiveStarted;
    const mid = await request(host2, NOW, 'query', query(180));
    expect(mid.totals).toEqual(baseline);
    expect(host2.status().copy).toMatchObject({ copied: 0, failed: 0 });
    release();
    await vi.waitFor(() => {
      expect(host2!.status().copy).toMatchObject({ copied: due.length, failed: 0 });
    }, { timeout: 20_000 });
    const after = await request(host2, NOW, 'query', query(180));
    expect(after.totals).toEqual(baseline);
    await host2.stop();
    host2 = undefined;
  } finally {
    release();
    writeBatchSpy.mockRestore();
    if (host2) await host2.stop();
  }

  // 归档后：热明细与 head 位置原样保留，冷库按 UTC 月落正确库，24 小时内的未复制
  const hotAfter = dbRows(hotFile, 'SELECT k,t,v,h,body FROM detail ORDER BY k');
  const headAfter = dbRows(hotFile, 'SELECT k,t,v,h,location FROM head ORDER BY k');
  expect(hotAfter).toEqual(hotBefore);
  expect(headAfter).toEqual(headBefore);
  expect(headAfter.every((r: any) => r.location === 'hot')).toBe(true);
  if (dbRows(hotFile, "SELECT name FROM sqlite_master WHERE type='table' AND name='usage_expired'").length) {
    expect(dbRows(hotFile, 'SELECT count(*) n FROM usage_expired')[0].n).toBe(0);
  }
  const copyRows = dbRows(hotFile, 'SELECT k,v,h,month,at FROM usage_copy ORDER BY k');
  expect(copyRows).toHaveLength(due.length);
  const hotByKey = new Map<string, any>(hotBefore.map((r: any) => [String(r.k), r]));
  for (const cr of copyRows) {
    const hr = hotByKey.get(String(cr.k));
    expect(hr).toBeTruthy();
    expect(cr.v).toBe(hr.v);
    expect(cr.h).toBe(hr.h);
    expect(cr.month).toBe(monthOf(hr.t));
    expect(cr.at).toBe(NOW);
  }
  const expectedMonths = [...new Set(due.map(r => monthOf(r.at)))].sort();
  const partFiles = readdirSync(coldDir).filter(f => /^part-m\d{6}\.db$/.test(f)).sort();
  expect(partFiles).toEqual(expectedMonths.map(m => `part-${m}.db`).sort());
  let coldCount = 0;
  for (const month of expectedMonths) {
    const coldRows = dbRows(join(coldDir, `part-${month}.db`), 'SELECT k,t,v,h,body FROM detail ORDER BY k');
    const expected = hotBefore.filter((r: any) => monthOf(r.t) === month && r.t <= NOW - DAY);
    expect(coldRows).toEqual(expected);
    coldCount += coldRows.length;
  }
  expect(coldCount).toBe(due.length);

  // 重启后：冷热一致、无重复、无丢失
  let restarted: Host | undefined;
  try {
    restarted = await openOfficialUsageHost({ dir, price: () => TABLE, now: () => NOW });
    await vi.waitFor(() => {
      expect(restarted!.status().copy).toMatchObject({ copied: 0, failed: 0, lastAt: NOW });
    }, { timeout: 5000 });
    const page = await request(restarted, NOW, 'query', query(180));
    expect(page.totals).toEqual(baseline);
    const item = page.rows.find((r: any) => r.time === new Date(rows.find(x => x.id === 'due-edge')!.at).toISOString());
    const detail = await request(restarted, NOW, 'detail', { ...query(180), snapshot: page.snapshot }, item.id);
    expect(detail.measures).toEqual(baselineDetail.measures);
    expect(detail.priceVersion).toBe(baselineDetail.priceVersion);
    const page90 = await request(restarted, NOW, 'query', query(90));
    expect(page90.totals.requests).toBe(6);
    await restarted.stop();
    restarted = undefined;
  } finally { if (restarted) await restarted.stop(); }
  expect(dbRows(hotFile, 'SELECT k,t,v,h,body FROM detail ORDER BY k')).toEqual(hotBefore);
  expect(dbRows(hotFile, 'SELECT k,t,v,h,location FROM head ORDER BY k')).toEqual(headBefore);
  expect(dbRows(hotFile, 'SELECT k,v,h,month,at FROM usage_copy ORDER BY k')).toEqual(copyRows);
  for (const month of expectedMonths) {
    expect(dbRows(join(coldDir, `part-${month}.db`), 'SELECT k,t,v,h,body FROM detail ORDER BY k'))
      .toEqual(hotBefore.filter((r: any) => monthOf(r.t) === month && r.t <= NOW - DAY));
  }

  // 满 24 小时后：young 被复制到正确月库，总数与估价仍不变
  const later = NOW + 3_600_000;
  let host4: Host | undefined;
  try {
    host4 = await openOfficialUsageHost({ dir, price: () => TABLE, now: () => later });
    await vi.waitFor(() => {
      expect(host4!.status().copy).toMatchObject({ copied: 1, failed: 0 });
    }, { timeout: 15_000 });
    const page = await request(host4, NOW, 'query', query(180));
    expect(page.totals).toEqual(baseline);
    await host4.stop();
    host4 = undefined;
  } finally { if (host4) await host4.stop(); }
  expect(dbRows(hotFile, 'SELECT k,t,v,h,body FROM detail ORDER BY k')).toEqual(hotBefore);
  expect(dbRows(hotFile, 'SELECT k,t,v,h,location FROM head ORDER BY k')).toEqual(headBefore);
  const finalCopy = dbRows(hotFile, 'SELECT k,v,h,month,at FROM usage_copy ORDER BY k');
  expect(finalCopy).toHaveLength(rows.length);
  expect(new Set(finalCopy.map((r: any) => r.k)).size).toBe(rows.length);
  const youngCopy = finalCopy.find((r: any) => r.month === 'm202602' && r.at === later);
  expect(youngCopy).toBeTruthy();
  for (const month of [...new Set(rows.map(r => monthOf(r.at)))].sort()) {
    const coldRows = dbRows(join(coldDir, `part-${month}.db`), 'SELECT k,t,v,h,body FROM detail ORDER BY k');
    expect(coldRows).toEqual(hotBefore.filter((r: any) => monthOf(r.t) === month));
  }
  const allCold = [...new Set(rows.map(r => monthOf(r.at)))].flatMap(month =>
    dbRows(join(coldDir, `part-${month}.db`), 'SELECT k,t,v,h,body FROM detail ORDER BY k'));
  expect(allCold).toHaveLength(rows.length);
  expect(new Set(allCold.map((r: any) => r.k)).size).toBe(rows.length);
});

it('归档中途登记前强制关闭再开：按原号核对不重写，不重复不丢', async () => {
  bridgeStorageClock();
  const NOW2 = Date.UTC(2026, 0, 2, 12, 0, 0);
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-joint-crash-'));
  const hotFile = join(dir, 'usage.db');
  const rows = [
    rowOf('c1', Date.UTC(2025, 11, 30, 0, 0, 0), 0, 'session-crash'),
    rowOf('c2', Date.UTC(2025, 11, 31, 0, 0, 0), 1, 'session-crash'),
    rowOf('c3', Date.UTC(2025, 11, 31, 23, 59, 59, 999), 2, 'session-crash'),
  ];
  expect(rows.every(r => r.at <= NOW2 - DAY)).toBe(true);
  const seed = await openOfficialUsageHost({ dir, price: () => TABLE, now: () => NOW2 });
  try {
    for (const row of rows) seed.sink.record(row);
    await settle(seed, rows.length, NOW2, 'session-crash');
  } finally { await seed.stop(); }
  const hotBefore = dbRows(hotFile, 'SELECT k,t,v,h,body FROM detail ORDER BY k');
  const headBefore = dbRows(hotFile, 'SELECT k,t,v,h,location FROM head ORDER BY k');
  expect(hotBefore).toHaveLength(rows.length);

  // 冷写成功后在写 usage_copy 登记时中断，模拟归档中途强制关闭
  const originalWrite = Store.prototype.write;
  let failed = false;
  const writeSpy = vi.spyOn(Store.prototype, 'write').mockImplementation(async function (this: Store, ...args) {
    const steps = (args as any[])[0];
    if (!failed && Array.isArray(steps) && typeof steps[0]?.sql === 'string' &&
      steps[0].sql.startsWith('INSERT INTO usage_copy')) {
      failed = true;
      throw Error('模拟冷写后登记前中断');
    }
    return originalWrite.apply(this, args);
  });
  let crashed: Host | undefined;
  try {
    crashed = await openOfficialUsageHost({ dir, price: () => TABLE, now: () => NOW2 });
    await vi.waitFor(() => {
      expect(crashed!.status().copy).toMatchObject({ copied: 0, failed: 1 });
    }, { timeout: 15_000 });
    const page = await request(crashed, NOW2, 'query', query(180, 'session-crash'));
    expect(page.totals.requests).toBe(rows.length);
    await crashed.stop();
    crashed = undefined;
  } finally {
    if (crashed) await crashed.stop();
    writeSpy.mockRestore();
  }
  expect(dbRows(hotFile, 'SELECT k,t,v,h,body FROM detail ORDER BY k')).toEqual(hotBefore);
  expect(dbRows(hotFile, 'SELECT k,t,v,h,location FROM head ORDER BY k')).toEqual(headBefore);
  expect(dbRows(hotFile, 'SELECT * FROM usage_copy')).toEqual([]);
  const coldFile = join(dir, 'cold', 'part-m202512.db');
  expect(dbRows(coldFile, 'SELECT k,t,v,h,body FROM detail ORDER BY k')).toEqual(hotBefore);

  // 重开：按原号结算冷写回执，不再发起冷写，只补登记
  const originalWriteBatch = Store.prototype.writeBatch;
  const rewrites: string[] = [];
  const writeBatchSpy = vi.spyOn(Store.prototype, 'writeBatch').mockImplementation(async function (this: Store, ...args) {
    const items = (args as any[])[0];
    if (Array.isArray(items)) {
      for (const item of items) {
        if (typeof item?.id === 'string' && item.id.startsWith('copy:')) rewrites.push(item.id);
      }
    }
    return originalWriteBatch.apply(this, args);
  });
  let reopened: Host | undefined;
  try {
    reopened = await openOfficialUsageHost({ dir, price: () => TABLE, now: () => NOW2 });
    await vi.waitFor(() => {
      expect(reopened!.status().copy).toMatchObject({ copied: rows.length, failed: 0 });
    }, { timeout: 15_000 });
    const page = await request(reopened, NOW2, 'query', query(180, 'session-crash'));
    expect(page.totals.requests).toBe(rows.length);
    await reopened.stop();
    reopened = undefined;
  } finally {
    if (reopened) await reopened.stop();
    writeBatchSpy.mockRestore();
  }
  expect(rewrites).toEqual([]);
  expect(dbRows(hotFile, 'SELECT k,t,v,h,body FROM detail ORDER BY k')).toEqual(hotBefore);
  expect(dbRows(hotFile, 'SELECT k,t,v,h,location FROM head ORDER BY k')).toEqual(headBefore);
  const registry = dbRows(hotFile, 'SELECT k,v,h,month,at FROM usage_copy ORDER BY k');
  expect(registry).toHaveLength(rows.length);
  expect(registry.every((r: any) => r.month === 'm202512')).toBe(true);
  const coldRows = dbRows(coldFile, 'SELECT k,t,v,h,body FROM detail ORDER BY k');
  expect(coldRows).toEqual(hotBefore);
  expect(new Set(coldRows.map((r: any) => r.k)).size).toBe(rows.length);
});
