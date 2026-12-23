import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { LedgerRequest, LedgerSnapshot } from '../ledger/sink.js';
import { UsageLedgerIndex } from '../engine/host/usageLedgerIndex.js';
import { usageDirectory } from './directory.fixture.ts';
import { factOf, toFact } from './event.ts';
import { createIntake, factKey } from './intake.ts';
import { commit, read } from './ledger.ts';
import { openBooks, random, row } from './official.fixture.ts';

type Books = Awaited<ReturnType<typeof openBooks>>;

async function using(cleanup: Parameters<typeof usageDirectory>[0], run: (books: Books, dir: string) => Promise<void>, options?: { now?: () => number }) {
  const dir = usageDirectory(cleanup);
  const books = await openBooks(dir, options);
  try { await run(books, dir); } finally { await books.close(); }
}
const quota: LedgerSnapshot = { backend: 'claude', account: 'default', accountKind: 'subscription', kind: 'session', group: null,
  at: Date.now(), percent: 12, resetsAt: Date.now() + 1000, windowMs: 5000, source: 'event' };
const total = async (books: Books, metric: string) =>
  Number((await read(books.summary, 'SELECT sum(n) n FROM totals WHERE metric=?', metric))[0].n ?? 0);
const issues = (books: Books) => read(books.hot, 'SELECT * FROM issues');

it('重复、乱序、迟到、下修只留一个结果，汇总与逐笔一致', ({ onTestFinished }) => using(onTestFinished, async books => {
  const { sink } = books.intake;
  for (const output of [5, 9, 7]) sink.record(row({ output, final: false }));
  sink.record(row({ id: 'est', estimated: true, output: 99 }));
  await books.settled();
  expect(await books.facts()).toMatchObject([{ id: 'est', output: 99, estimated: 1, v: 1 }, { id: 'm1', output: 9, v: 1 }]);
  sink.record(row({ output: 8, final: true }));
  sink.record(row({ id: 'est', output: 4 }));
  await books.settled();
  // 迟到的中间值、估算值和重复的最终值都不再产生新版本。
  sink.record(row({ output: 100, final: false }));
  sink.record(row({ output: 8, final: true }));
  sink.record(row({ id: 'est', estimated: true, output: 99 }));
  sink.snapshot(quota);
  sink.snapshot({ ...quota });
  await books.settled();
  expect(await books.facts()).toMatchObject([{ id: 'est', output: 4, estimated: 0, v: 2 }, { id: 'm1', output: 8, v: 2 }]);
  expect(await total(books, 'output')).toBe(12);
  expect(await read(books.summary, 'SELECT percent FROM quota')).toEqual([{ percent: 12 }]);
  expect(books.intake.status()).toEqual({ pending: 0, dead: {}, lost: 0, written: 4, failure: null });
  expect(await issues(books)).toEqual([]);
}));

it('随机乱序重放与一次合并的结果相同，且没有冲突', ({ onTestFinished }) => using(onTestFinished, async books => {
  const r = random(99), all: LedgerRequest[] = [];
  for (let i = 0; i < 600; i++) {
    all.push(row({ id: `m${r.int(90)}`, output: r.int(1000), input: r.int(1000), at: 1_790_000_000_000 + r.int(9), estimated: r.next() < 0.3,
      final: r.pick([undefined, true, false]), account: r.pick(['a', 'b']) }));
  }
  for (const value of all) {
    books.intake.sink.record(value);
    if (r.next() < 0.05) await new Promise(resolve => setTimeout(resolve, 30));
  }
  await books.settled();
  const first = await books.facts();
  expect(new Set(first.map(f => f.id)).size).toBe(first.length);
  expect(await total(books, 'output')).toBe(first.reduce((n, f) => n + f.output, 0));
  const written = books.intake.status().written;
  // 缓存清空后（相当于重启）再放一遍每个请求的当前值，不产生新版本。
  const again = createIntake({ ledger: books.ledger, outbox: books.outbox });
  const current = await read(books.hot, 'SELECT body FROM detail');
  expect(new Set(await again.apply(current.map(d => factOf(JSON.parse(d.body).event)!)))).toEqual(new Set(['same']));
  await again.stop();
  expect(written).toBeGreaterThanOrEqual(first.length);
  expect(await issues(books)).toEqual([]);
}), 30_000);

it('坏数据单独搁置，不挡后面的', ({ onTestFinished }) => using(onTestFinished, async books => {
  books.shared.db.exec("INSERT INTO outbox(kind,body) VALUES('request','{坏'),('request','null'),('snapshot','{}')");
  books.intake.sink.record(row({ id: 'bad-time', at: Number.NaN }));
  books.intake.sink.record(row({ id: 'bad-backend', backend: 'x y' as LedgerRequest['backend'] }));
  books.intake.sink.record(row({ id: 'good' }));
  await books.settled();
  expect((await books.facts()).map(f => f.id)).toEqual(['good']);
  expect(books.intake.status()).toMatchObject({ pending: 0, dead: { invalid: 5 }, failure: null });
}));

it('同一请求号已被别的来源占用时记冲突，不挡后面的', ({ onTestFinished }) => using(onTestFinished, async books => {
  expect(await books.intake.apply([toFact(row({ id: 'taken' }))])).toEqual(['written']);
  await books.settled();
  await commit(books.hot, [{ sql: "UPDATE admission SET owner='other'" }]);
  books.intake.sink.record(row({ id: 'taken', output: 500 }));
  books.intake.sink.record(row({ id: 'free' }));
  await books.settled();
  expect(books.intake.status()).toMatchObject({ pending: 0, dead: { conflict: 1 } });
  expect((await books.facts()).map(f => [f.id, f.output])).toEqual([['free', 50], ['taken', 50]]);
}));

it('存储故障时全部留在待投递表，恢复后逐笔补上', ({ onTestFinished }) => using(onTestFinished, async books => {
  books.fault.down = true;
  for (let i = 0; i < 300; i++) books.intake.sink.record(row({ id: `m${i}` }));
  await vi.waitFor(() => expect(books.intake.busy()).toBe(true));
  await new Promise(resolve => setTimeout(resolve, 400));
  expect(books.intake.status()).toMatchObject({ pending: 300, dead: {}, written: 0 });
  books.fault.down = false;
  await books.settled();
  expect(await books.facts()).toHaveLength(300);
  expect(books.intake.status()).toMatchObject({ pending: 0, dead: {}, written: 300, lost: 0 });
}), 30_000);

it('明细迟迟没落地的先搁置，重启后再试', async ({ onTestFinished }) => {
  let now = Date.now();
  await using(onTestFinished, async books => {
    await books.intake.apply([toFact(row())]);
    await books.settled();
    await commit(books.hot, [{ sql: 'UPDATE admission SET v=2' }]);
    const intake = createIntake({ ledger: books.ledger, outbox: books.outbox, now: () => now });
    intake.sink.record(row({ output: 70 }));
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(intake.status()).toMatchObject({ pending: 1, dead: {} });
    now += 6 * 60_000;
    await vi.waitFor(() => expect(intake.status()).toMatchObject({ pending: 0, dead: { stalled: 1 } }), 5000);
    await intake.stop();
    await commit(books.hot, [{ sql: 'UPDATE admission SET v=1' }]);
    books.intake.start();
    await books.settled();
    expect(books.intake.status().dead).toEqual({});
    expect((await books.facts())[0].output).toBe(70);
  });
});

it('整页都在等明细时，后面的请求照常入账，同一请求保持先后', ({ onTestFinished }) => using(onTestFinished, async books => {
  const waiting = Array.from({ length: 256 }, (_, i) => row({ id: `late${i}` }));
  await commit(books.hot, [{ sql: "INSERT INTO admission(k,v,fingerprint,owner) SELECT value,1,'x','x' FROM json_each(?)",
    params: [JSON.stringify(waiting.map(r => factKey(toFact(r))))] }]);
  for (const r of waiting) books.outbox.add('request', r);
  books.intake.sink.record(row({ id: 'fresh' }));
  books.intake.sink.record(row({ id: 'late0', output: 70, final: true }));
  await vi.waitFor(async () => expect((await books.facts()).map(f => f.id)).toEqual(['fresh']), 2000);
  expect(books.intake.status()).toMatchObject({ pending: 257, dead: {} });
  // 不再等待后，两次上报按先后合并。
  await commit(books.hot, [{ sql: "DELETE FROM admission WHERE owner='x'" }]);
  await books.settled();
  expect(await books.facts()).toHaveLength(257);
  expect((await books.facts()).find(f => f.id === 'late0')).toMatchObject({ output: 70 });
  expect(books.intake.status()).toMatchObject({ pending: 0, dead: {} });
}));

it('原文写不进去时用量也先不入账，恢复后一起补上', ({ onTestFinished }) => using(onTestFinished, async books => {
  const write = books.summary.write.bind(books.summary);
  books.summary.write = async (...input) => input[0].some(step => step.sql.includes('INTO alias')) ? { status: 'closed', rows: [] } : write(...input);
  books.intake.sink.record(row({ session: '会话' }));
  await vi.waitFor(() => expect(books.intake.status().failure).not.toBeNull());
  expect(books.intake.status()).toMatchObject({ pending: 1, written: 0 });
  books.summary.write = write;
  await books.settled();
  expect(await books.facts()).toHaveLength(1);
  expect(await read(books.summary, 'SELECT raw FROM alias')).toEqual([{ raw: '会话' }]);
}));

it('整页都是满长的控制字符标识也能一次写完原文，不卡住', ({ onTestFinished }) => using(onTestFinished, async books => {
  const ids = Array.from({ length: 256 }, (_, i) => String(i).padEnd(1024, '\u0001'));
  for (const id of ids) books.outbox.add('request', row({ id }));
  books.intake.sink.record(row({ id: 'fresh' }));
  await books.settled();
  expect(books.intake.status()).toMatchObject({ pending: 0, dead: {}, written: 257 });
  expect(new Set((await read(books.summary, 'SELECT raw FROM alias')).map(r => r.raw))).toEqual(new Set(ids));
}));

it('待投递表写不进去时不影响调用方，计入丢失数；关闭后不再接收', ({ onTestFinished }) => using(onTestFinished, async books => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  books.shared.db.exec('PRAGMA query_only=1');
  expect(() => { books.intake.sink.record(row()); books.intake.sink.snapshot(quota); }).not.toThrow();
  expect(() => books.intake.add('request', row())).toThrow();
  books.shared.db.exec('PRAGMA query_only=0');
  expect(books.intake.status()).toMatchObject({ lost: 2, pending: 0 });
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
  await books.intake.stop();
  expect(() => books.intake.add('request', row())).toThrow('已关闭');
}));

it('逐笔投影丢失后从明细重建，中途关闭也能接着做', async ({ onTestFinished }) => {
  const dir = usageDirectory(onTestFinished);
  let books = await openBooks(dir);
  await books.intake.apply(Array.from({ length: 600 }, (_, i) => toFact(row({ id: `m${i}`, output: i }))));
  await books.settled();
  const before = await books.facts();
  expect(before).toHaveLength(600);
  await books.close();
  // 相当于投影加入之前建的库：没有这两张表，也没有新表结构的执行凭据。
  const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
  const old = new DatabaseSync(join(dir, 'summary.db'));
  old.exec("DROP TABLE facts; DROP TABLE facts_state; DELETE FROM _storage_ops WHERE id LIKE 'usage:schema:%'");
  old.close();
  for (let pass = 0; pass < 2; pass++) {
    books = await openBooks(dir);
    if (pass) await books.ledger.factsReady;
    await books.close();
  }
  books = await openBooks(dir);
  await books.ledger.factsReady;
  expect(await books.facts()).toEqual(before);
  expect((await read(books.summary, 'SELECT done FROM facts_state'))[0].done).toBe(1);
  await books.close();
}, 30_000);

it.each(['queued', 'committed', 'between'])('进程在 %s 处被强制结束，重启后不漏不重', async point => {
  const dir = usageDirectory(onTestFinished);
  const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  const child = spawn(process.execPath, ['--no-warnings', '--import', loader, fileURLToPath(new URL('./crash.fixture.ts', import.meta.url)), dir, point],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let errors = '';
  child.stderr.on('data', data => { errors += data; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  await once(child, 'close');
  clearTimeout(timer);
  expect(errors).toBe('');

  const books = await openBooks(dir);
  try {
    const waiting = books.intake.status().pending;
    if (point === 'between') {
      const index = new UsageLedgerIndex(books.shared);
      expect(waiting).toBe(1);
      expect(index.read('claude', 'saved')).toBeDefined();
      // 归属没有单独留下，引擎再报一次时仍会当作新请求入账。
      expect(index.read('claude', 'half')).toBeUndefined();
    } else expect(waiting).toBe(point === 'queued' ? 21 : 20);
    books.intake.start();
    await books.settled();
    const facts = await books.facts();
    expect(facts).toHaveLength(point === 'between' ? 1 : 20);
    expect(facts.every(f => f.v === 1 && f.output === 50)).toBe(true);
    expect(await total(books, 'output')).toBe(50 * facts.length);
    expect(await read(books.summary, 'SELECT percent FROM quota')).toHaveLength(point === 'queued' ? 1 : 0);
    expect(books.intake.status()).toMatchObject({ pending: 0, dead: {} });
    expect(await issues(books)).toEqual([]);
  } finally { await books.close(); }
}, 40_000);
