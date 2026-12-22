import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CommitQueue } from './phase3-serial.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
let db: import('node:sqlite').DatabaseSync;
let queue: CommitQueue;
let file: string;
const write = (key: string) => {
  db.prepare('INSERT INTO events VALUES(?)').run(key);
  return `result:${key}`;
};
const submit = (key: string) => queue.enqueue(key, 'body', () => write(key));
const events = () => db.prepare('SELECT k FROM events ORDER BY k').all().map(row => row.k);

beforeEach(() => {
  file = join(mkdtempSync(join(tmpdir(), 'cosyee-queue-')), 'fixture.sqlite');
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE events(k TEXT PRIMARY KEY)');
  queue = new CommitQueue(db);
});
afterEach(async () => {
  await queue.close();
  vi.restoreAllMocks();
  db.close();
});

it('并发重复等待整组 FULL 提交，已提交重复不进批次', async () => {
  const ack = vi.fn();
  const exec = db.exec.bind(db);
  const spy = vi.spyOn(db, 'exec').mockImplementation(sql => {
    if (sql === 'COMMIT') {
      expect(ack).not.toHaveBeenCalled();
      expect(db.prepare('PRAGMA synchronous').get()?.synchronous).toBe(2);
    }
    exec(sql);
  });
  const writes = [submit('a'), submit('a'), submit('b')].map(p => p.then(r => { ack(); return r; }));
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(ack).not.toHaveBeenCalled();
  const [first, repeat] = await Promise.all(writes);
  expect(first).toEqual({ status: 'committed', result: 'result:a', duplicate: false });
  expect(repeat).toEqual({ ...first, duplicate: true });
  expect(spy.mock.calls.filter(([sql]) => sql === 'COMMIT')).toHaveLength(1);
  spy.mockClear();
  await expect(submit('a')).resolves.toEqual(repeat);
  expect(spy).not.toHaveBeenCalled();
  expect(events()).toEqual(['a', 'b']);
});

it('组中首笔失败与等待者同错，其他项提交，失败键可重投', async () => {
  const error = Error('failed');
  const a = submit('a');
  const b = queue.enqueue('b', 'body', () => { write('b'); throw error; });
  const [left, failed, duplicate, right] = await Promise.allSettled([a, b, submit('b'), submit('c')]);
  expect([left.status, right.status]).toEqual(['fulfilled', 'fulfilled']);
  for (const result of [failed, duplicate]) {
    expect(result.status === 'rejected' && result.reason).toBe(error);
  }
  expect(events()).toEqual(['a', 'c']);
  await expect(submit('b')).resolves.toMatchObject({ status: 'committed', duplicate: false });
});

it.each([false, true])('COMMIT 报错整组未知，不重投，只按原键核实：已落盘=%s', async committed => {
  const exec = db.exec.bind(db);
  vi.spyOn(db, 'exec').mockImplementation(sql => {
    if (sql !== 'COMMIT' || committed) exec(sql);
    if (sql === 'COMMIT') throw Error('lost acknowledgement');
  });
  const rows = await Promise.all([submit('a'), submit('a'), submit('b')]);
  expect(rows.map(row => row.status)).toEqual(['unknown', 'unknown', 'unknown']);
  expect(events()).toEqual(committed ? ['a', 'b'] : []);
  await queue.close();
  db.close();
  db = new DatabaseSync(file);
  queue = new CommitQueue(db);
  const retry = vi.fn(() => 'wrong');
  for (const key of ['a', 'b']) {
    const outcome = queue.query(key, 'body');
    expect(outcome?.status).toBe(committed ? 'committed' : 'unknown');
    await expect(queue.enqueue(key, 'body', retry)).resolves.toEqual(outcome);
  }
  expect(retry).not.toHaveBeenCalled();
});

it('同键不同内容在途及落盘后都冲突，不改原值', async () => {
  const first = submit('a');
  const conflict = () => queue.enqueue('a', 'other', () => 'wrong');
  await expect(conflict()).rejects.toThrow('key conflict');
  await first;
  await expect(conflict()).rejects.toThrow('key conflict');
  expect(queue.query('a', 'body')).toMatchObject({ result: 'result:a' });
});

it('重开数据库仍识别持久结果', async () => {
  await submit('a');
  await queue.close();
  db.close();
  db = new DatabaseSync(file);
  queue = new CommitQueue(db);
  await expect(submit('a')).resolves.toEqual({ status: 'committed', result: 'result:a', duplicate: true });
});

it('在途上限包含执行项，完成后释放', async () => {
  const full = Array.from({ length: 256 }, (_, i) => submit(String(i)));
  await expect(submit('extra')).rejects.toThrow('queue full');
  await Promise.all(full);
  await expect(submit('extra')).resolves.toMatchObject({ status: 'committed' });
});
