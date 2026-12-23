import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { LegacyFixture } from './legacy.fixture.ts';
import { usageDirectory } from './directory.fixture.ts';
import { toFact } from './event.ts';
import { createMigration } from './migration.ts';
import { at, openBooks, row } from './official.fixture.ts';

const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const image = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const quota = { backend: 'kirocli', account: 'k 1', accountKind: 'kiro', kind: 'monthly', group: 'g', at, percent: 1.5, resetsAt: null,
  windowMs: null, source: 'probe', used: 3.25, limit: null } as const;

function legacy(file: string, from: number, to: number) {
  const store = new LegacyFixture({ path: file });
  for (let i = from; i < to; i++) store.record(row({ id: `m${i}`, output: i, at: at + i }));
  store.snapshot({ ...quota, at: at + from });
  store.flush();
  store.close();
}
async function setup(cleanup: Parameters<typeof usageDirectory>[0]) {
  const dir = usageDirectory(cleanup), file = join(dir, 'old.sqlite'), marker = join(dir, 'import.json');
  const books = await openBooks(dir);
  return { file, marker, books, migration: createMigration({ ledger: books.ledger, intake: books.intake, marker }) };
}

it('全部字段逐笔迁入，不合规的标识也能对上', async ({ onTestFinished }) => {
  const { file, books, migration } = await setup(onTestFinished);
  try {
    const store = new LegacyFixture({ path: file });
    const rows = [
      row({ id: 'full', layer: 'native', agent: '代码 复核', toolUseId: 'tool_1', fast: true, usGeo: true, credits: 1.25 }),
      row({ id: '含 空格', account: '', session: null, model: null, effort: null }),
      row({ id: 'temp', estimated: true }), row({ id: 'split', estimated: true, allocated: true }),
      row({ backend: 'codex', id: 'cx', create5m: 0, create1h: 0 }),
      row({ backend: 'kirocli', id: 'k', accountKind: 'kiro', input: 0, create5m: 0, create1h: 0, read: 0, output: 0, reasoning: 0, credits: 0.5 }),
    ];
    for (const r of rows) store.record(r);
    // 先分摊后精确：旧库的分摊标记会留着，不算差异。
    store.record(row({ id: 'split', output: 7 }));
    store.snapshot(quota);
    store.flush();
    store.close();
    expect(await migration.importLegacy(file)).toEqual({ scanned: 6, imported: 6, unchanged: 0, failed: 0, snapshots: 1, skipped: false });
    await books.settled();
    expect(await migration.reconcile(file)).toMatchObject({ total: 6, equal: 6, different: {}, snapshots: { total: 1, missing: 0 }, names: { total: 1, missing: 0 } });
    const full = (await books.facts()).find(f => f.id === 'full');
    expect(full).toMatchObject({ at, account: 'default', account_kind: 'subscription', session: 's1', layer: 'native', agent: '代码 复核',
      tool_use_id: 'tool_1', model: 'claude-opus-5-5', effort: 'high', input: 10, create5m: 20, create1h: 30, read: 40, output: 50, reasoning: 6,
      fast: 1, us_geo: 1, estimated: 0, allocated: 0, credits: 1.25 });
  } finally { await books.close(); }
});

it('中断续传、重跑零新增、旧库追加后只补新增，旧文件不变且旧版本仍能打开', async ({ onTestFinished }) => {
  const { file, marker, books, migration } = await setup(onTestFinished);
  try {
    legacy(file, 0, 1000);
    const before = image(file);
    const stopping = new AbortController();
    const first = migration.importLegacy(file, stopping.signal);
    const watch = setInterval(() => { if ((migration.status()?.scanned ?? 0) >= 256) stopping.abort(); }, 1);
    await expect(first).rejects.toThrow();
    clearInterval(watch);
    const partial = migration.status()!.imported;
    expect(partial).toBeGreaterThanOrEqual(256);
    expect(partial).toBeLessThan(1000);

    await books.settled();
    const resumed = await migration.importLegacy(file);
    expect(resumed).toMatchObject({ scanned: 1000, failed: 0, skipped: false });
    expect(resumed.imported + partial).toBeLessThanOrEqual(1000);
    expect(resumed.imported).toBeGreaterThanOrEqual(1000 - partial - 256);
    await books.settled();
    expect(await migration.importLegacy(file)).toMatchObject({ skipped: true, scanned: 0 });
    // 丢了标记也只是多扫一遍。
    rmSync(marker);
    expect(await migration.importLegacy(file)).toMatchObject({ scanned: 1000, imported: 0, unchanged: 1000, skipped: false });
    expect(image(file)).toBe(before);

    // 退回旧版本用了一段。
    legacy(file, 990, 1100);
    expect(await migration.importLegacy(file)).toMatchObject({ scanned: 1100, imported: 100, unchanged: 1000, skipped: false });
    await books.settled();
    expect(await migration.reconcile(file)).toMatchObject({ total: 1100, equal: 1100, newOnly: 0, snapshots: { total: 2, missing: 0 } });
    expect((await books.facts()).every(f => f.v === 1)).toBe(true);
    const db = new DatabaseSync(file, { readOnly: true });
    try { expect(db.prepare('SELECT count(*) AS n FROM requests').get()).toMatchObject({ n: 1100 }); }
    finally { db.close(); }
  } finally { await books.close(); }
}, 30_000);

it('新账本里更准的值不被旧库盖掉，对账列出差异', async ({ onTestFinished }) => {
  const { file, books, migration } = await setup(onTestFinished);
  try {
    await books.intake.apply([toFact(row({ id: 'm5', output: 3, at: at + 5, final: true })), toFact(row({ id: 'new' }))]);
    await books.settled();
    legacy(file, 0, 10);
    expect(await migration.importLegacy(file)).toMatchObject({ scanned: 10, imported: 9, unchanged: 1, failed: 0 });
    await books.settled();
    const report = await migration.reconcile(file);
    expect(report).toMatchObject({ total: 10, equal: 9, missing: 0, newOnly: 1, different: { output: 1 } });
    expect(report.samples).toEqual([{ id: expect.stringMatching(/^[a-f0-9]{12}$/), fields: ['output'] }]);
  } finally { await books.close(); }
});

it('更早的旧库：缺列、没回填分摊标记，按旧规则推算且不改旧库', async ({ onTestFinished }) => {
  const { file, books, migration } = await setup(onTestFinished);
  try {
    const store = new LegacyFixture({ path: file });
    store.record(row({ id: 'temp', estimated: true, create5m: 0, create1h: 0, read: 0, output: 0 }));
    store.record(row({ id: 'split', estimated: true }));
    store.record(row({ id: 'exact' }));
    store.flush();
    store.close();
    const db = new DatabaseSync(file);
    db.exec('ALTER TABLE requests DROP COLUMN credits; ALTER TABLE requests DROP COLUMN allocated; PRAGMA user_version=0');
    db.close();
    const before = image(file);
    expect(await migration.importLegacy(file)).toMatchObject({ imported: 3, failed: 0 });
    await books.settled();
    expect((await books.facts()).map(f => [f.id, f.estimated, f.allocated])).toEqual([['exact', 0, 0], ['split', 1, 1], ['temp', 1, 0]]);
    expect(image(file)).toBe(before);
    expect((await books.facts()).map(f => f.credits)).toEqual([0, 0, 0]);
    expect(await migration.importLegacy(file)).toMatchObject({ skipped: true });
    expect(image(file)).toBe(before);
    // 冻结旧客户端升级后的库：后写的估算行不能因有输出而再次被回填。
    const upgraded = new DatabaseSync(file);
    try {
      upgraded.exec(`ALTER TABLE requests ADD COLUMN allocated INTEGER DEFAULT 0;
        ALTER TABLE requests ADD COLUMN credits REAL DEFAULT 0;
        UPDATE requests SET allocated=1 WHERE id='split'; PRAGMA user_version=1`);
    } finally { upgraded.close(); }
    expect(await migration.reconcile(file)).toMatchObject({ total: 3, equal: 3 });
    const later = new LegacyFixture({ path: file });
    later.record(row({ id: 'later', estimated: true, output: 1 }));
    later.close();
    const after = image(file);
    expect(await migration.importLegacy(file)).toMatchObject({ imported: 1, unchanged: 3 });
    await books.settled();
    expect((await books.facts()).find(f => f.id === 'later')).toMatchObject({ estimated: 1, allocated: 0 });
    expect(image(file)).toBe(after);
  } finally { await books.close(); }
});

it('文件不存在或不是旧账本时报错，不留完成标记', async ({ onTestFinished }) => {
  const { file, marker, books, migration } = await setup(onTestFinished);
  try {
    await expect(migration.importLegacy(file)).rejects.toThrow();
    new DatabaseSync(file).close();
    await expect(migration.importLegacy(file)).rejects.toThrow();
    expect(() => readFileSync(marker)).toThrow();
    expect(migration.status()).toMatchObject({ running: false });
  } finally { await books.close(); }
});
