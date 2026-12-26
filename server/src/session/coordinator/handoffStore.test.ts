import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, expect, it, vi } from 'vitest';
import { HandoffStore, type HandoffRecord } from './handoffStore.js';

const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const target = { engine: 'claude', account: 'a', model: 'one', effort: 'high' } as const;
const changed = { engine: 'pi', account: 'b', model: 'two', effort: 'low' } as const;
const description = '  已完成第一步\n下一步继续  ';
const databases = new Set<InstanceType<typeof DatabaseSync>>();
const file = () => join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
function open(path = ':memory:') {
  const db = new DatabaseSync(path);
  databases.add(db);
  return { db, store: new HandoffStore(db), close() { db.close(); databases.delete(db); } };
}
afterEach(() => {
  for (const db of databases) db.close();
  databases.clear();
  vi.restoreAllMocks();
});

it('重复确认返回原记录，来源仅允许一条在途，完成后只认确认编号', () => {
  const { store } = open();
  const start = store.begin('s', 'confirm');
  expect(store.begin('s', 'confirm')).toEqual(start);
  expect(() => store.begin('s', 'next')).toThrow(/UNIQUE/);
  expect(store.begin('other', 'confirm').id).not.toBe(start.id);
  const saved = store.prepare(start, description, target, 'turn')!;
  const done = store.advance(store.advance(saved, 'delivering')!, 'done')!;
  expect(store.begin('s', 'next').id).not.toBe(start.id);
  expect(store.begin('s', 'confirm')).toEqual(done);
});

it('不同来源不能共用目标会话号或消息号，已有锁等待设置不被覆盖', () => {
  const { db, store } = open();
  db.exec('PRAGMA busy_timeout=250');
  new HandoffStore(db);
  expect(db.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(250);
  const saved = store.prepare(store.begin('s', 'r'), description, target, 'turn')!;
  store.begin('other', 'r');
  expect(() => db.prepare("UPDATE handoffs SET target_s=? WHERE s='other'").run(saved.targetS)).toThrow(/UNIQUE/);
  expect(() => db.prepare("UPDATE handoffs SET message_id=? WHERE s='other'").run(saved.messageId)).toThrow(/UNIQUE/);
});

it('拒绝空正文、非法跳转与正文重写，过期版本或预期状态不符不更新', () => {
  const { store } = open();
  const start = store.begin('s', 'r');
  expect(() => store.prepare(start, ' \n', target, 'turn')).toThrow(/不能为空/);
  expect(() => store.advance(start, 'delivering')).toThrow();
  expect(() => store.retarget(start, changed)).toThrow();
  const saved = store.prepare(start, description, target, 'turn')!;
  expect(() => store.prepare(saved, '替换', target, 'turn')).toThrow();
  expect(() => store.advance(saved, 'done')).toThrow();
  expect(store.prepare(start, '替换', target, 'turn')).toBeNull();
  expect(store.advance({ ...saved, state: 'delivering' }, 'done')).toBeNull();
  const updated = store.retarget(saved, changed)!;
  expect(store.advance(saved, 'cancelled')).toBeNull();
  expect(store.begin('s', 'r')).toEqual(updated);
  expect(updated).toMatchObject({ target: changed, description, version: saved.version + 1 });
});

it('关库重开后说明与编号完整；准备和投递失败均可改选重试，送达清正文不清编号', () => {
  const path = file();
  const first = open(path);
  const saved = first.store.prepare(first.store.begin('s', 'r'), description, target, 'turn')!;
  expect(saved).toMatchObject({ state: 'prepared', description, target, lastTurnId: 'turn',
    targetS: expect.any(String), messageId: expect.any(String) });
  first.close();
  const { db, store } = open(path);
  expect(store.unfinished()).toEqual([saved]);
  const ids = { targetS: saved.targetS, messageId: saved.messageId };
  const retry = store.advance(saved, 'failed')!;
  expect(retry).toMatchObject({ ...ids, state: 'prepared', description, error: '交接目标准备失败，请重试。' });
  const sending = store.advance(retry, 'delivering')!;
  expect(sending.error).toBeUndefined();
  expect(() => store.retarget(sending, changed)).toThrow();
  const failed = store.advance(sending, 'failed')!;
  expect(failed).toMatchObject({ ...ids, state: 'prepared', description, error: '交接说明投递失败，请重试。' });
  const updated = store.retarget({ ...failed, description: '不可写', targetS: '不可写', messageId: '不可写' } as HandoffRecord, changed)!;
  expect(updated).toMatchObject({ ...ids, target: changed, description });
  const done = store.advance(store.advance(updated, 'delivering')!, 'done')!;
  expect(done).toMatchObject({ ...ids, state: 'done' });
  expect(JSON.parse(String(db.prepare('SELECT data FROM handoffs').get()!.data))).not.toHaveProperty('description');
  expect(store.unfinished()).toEqual([]);
  expect(() => store.advance(done, 'failed')).toThrow();
});

it('新回合作废说明，删除目标不删来源，清理来源不影响其他记录', () => {
  const { store } = open();
  const start = store.begin('s', 'r');
  expect(store.reusable('s', 'turn')).toBeNull();
  const saved = store.prepare(start, description, target, 'turn')!;
  store.purge(saved.targetS!);
  expect(store.reusable('s', 'turn')).toEqual(saved);
  expect(store.reusable('s', 'next')).toBeNull();
  expect(store.begin('s', 'r').state).toBe('interrupted');
  store.begin('s', 'next');
  const other = store.begin('other', 'r');
  store.purge('s');
  expect(store.unfinished()).toEqual([other]);
  expect(store.begin('s', 'r').id).not.toBe(start.id);
});

it('整理失败与取消均可释放来源，恢复扫描只取未结束状态', () => {
  const { store } = open();
  expect(store.advance(store.begin('s', 'a'), 'failed')).toMatchObject({ state: 'failed', error: '交接说明生成失败。' });
  expect(store.advance(store.begin('s', 'b'), 'cancelled')?.state).toBe('cancelled');
  const writing = store.begin('s', 'c');
  const sending = store.advance(store.prepare(store.begin('t', 'c'), description, target, 'turn')!, 'delivering')!;
  expect(store.unfinished()).toEqual(expect.arrayContaining([writing, sending]));
  expect(store.unfinished()).toHaveLength(2);
  expect(store.advance(sending, 'cancelled')?.state).toBe('cancelled');
});

it('保存中途触发器抛错后，正文、编号、版本与状态一起回滚', () => {
  const { db, store } = open();
  const start = store.begin('s', 'r');
  db.exec(`CREATE TRIGGER abort_prepare AFTER UPDATE ON handoffs WHEN NEW.state='prepared'
    BEGIN SELECT RAISE(ABORT, '中途失败'); END;`);
  expect(() => store.prepare(start, description, target, 'turn')).toThrow(/中途失败/);
  expect(store.begin('s', 'r')).toEqual(start);
});

it('损坏 JSON 和未知状态分别报告编号，不影响其他来源恢复', () => {
  const { db, store } = open();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const bad = store.begin('bad', 'r');
  const unknown = store.begin('unknown', 'r');
  const good = store.begin('good', 'r');
  db.exec(`UPDATE handoffs SET data='{' WHERE s='bad'; UPDATE handoffs SET state='unknown' WHERE s='unknown'`);
  expect(store.unfinished()).toEqual([good]);
  for (const { id } of [bad, unknown]) expect(warn).toHaveBeenCalledWith('跳过损坏的交接记录', id);
  for (const { id, s } of [bad, unknown]) {
    expect.soft(db.prepare('SELECT state, data FROM handoffs WHERE id=?').get(id)).toEqual({
      state: 'interrupted', data: s === 'bad' ? '{' : '{}',
    });
    expect.soft(() => store.begin(s, 'new')).not.toThrow();
  }
  expect(store.unfinished()).toHaveLength(3);
  expect(warn).toHaveBeenCalledTimes(2);
});

it('扫描后被别处推进的损坏记录不改回已中断', () => {
  const { db, store } = open();
  const { id, version } = store.begin('s', 'r');
  db.exec(`UPDATE handoffs SET data='{' WHERE s='s'`);
  vi.spyOn(console, 'warn').mockImplementation(() => { db.exec(`UPDATE handoffs SET state='cancelled', version=version+1`); });
  expect(store.unfinished()).toEqual([]);
  expect(db.prepare('SELECT state, version FROM handoffs WHERE id=?').get(id)).toEqual({ state: 'cancelled', version: version + 1 });
});

it('两个连接并发推进同一版本，只有一个成功', async () => {
  const path = file();
  const { store } = open(path);
  const saved = store.prepare(store.begin('s', 'r'), description, target, 'turn')!;
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(`
    const { parentPort, workerData: { moduleUrl, path, saved, gate } } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    import(moduleUrl).then(({ HandoffStore }) => {
      const db = new DatabaseSync(path);
      try {
        const store = new HandoffStore(db);
        parentPort.postMessage('ready');
        Atomics.wait(gate, 0, 0, 3000);
        parentPort.postMessage(store.advance(saved, 'delivering'));
      } finally { db.close(); }
    });`, { eval: true, execArgv: [], workerData: { moduleUrl: new URL('./handoffStore.ts', import.meta.url).href, path, saved, gate } });
  const receive = () => new Promise<unknown>((resolve, reject) => {
    worker.once('error', reject);
    worker.once('message', resolve);
  });
  try {
    expect(await receive()).toBe('ready');
    const pending = receive();
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    const results = [store.advance(saved, 'delivering'), await pending];
    expect(results).toContain(null);
    expect(results.filter(Boolean)).toEqual([{ ...store.begin('s', 'r'), state: 'delivering', version: saved.version + 1 }]);
  } finally { await worker.terminate(); }
});
