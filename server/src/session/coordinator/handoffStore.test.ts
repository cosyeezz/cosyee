import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, expect, it, vi } from 'vitest';
import type { TurnEndInfo } from '../../claude/runnerTypes.js';
import { saveHandoffNote } from './handoffNote.js';
import { HandoffStore, legacyHandoffRecovery, readOccupied, type HandoffRecord } from './handoffStore.js';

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
  const done = store.advance(store.advance(store.advance(saved, 'delivering')!, 'delivered')!, 'done', () => 'accepted')!;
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
  expect(() => store.advance(saved, 'done', () => 'accepted')).toThrow('非法交接状态跳转');
  expect(store.prepare(start, '替换', target, 'turn')).toBeNull();
  expect(store.advance({ ...saved, state: 'delivered' }, 'done', () => 'accepted')).toBeNull();
  const updated = store.retarget(saved, changed)!;
  expect(store.advance(saved, 'cancelled')).toBeNull();
  expect(store.begin('s', 'r')).toEqual(updated);
  expect(updated).toMatchObject({ target: changed, description, version: saved.version + 1 });
});

it('关库重开后说明与编号完整；准备和投递失败均可改选重试，确认完成才清正文不清编号', () => {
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
  const delivered = store.advance(store.advance(updated, 'delivering')!, 'delivered')!;
  expect(delivered.description).toBe(description); // 断电后仍可补登记标题
  expect(() => store.advance(delivered, 'done')).toThrow('交接确认缺少受理核对');
  expect(store.unfinished()).toEqual([delivered]);
  const done = store.advance(delivered, 'done', () => 'accepted')!;
  expect(done).toMatchObject({ ...ids, state: 'done' });
  expect(JSON.parse(String(db.prepare('SELECT data FROM handoffs').get()!.data))).not.toHaveProperty('description');
  expect(store.unfinished()).toEqual([]);
  expect(() => store.advance(done, 'failed')).toThrow();
});

it('只读探测保留整理中记录，接管复用时结束遗留整理并释放来源', () => {
  const { store } = open();
  const writing = store.begin('s', 'r');
  expect(store.reusable('s', 'turn')).toBeNull();
  expect(store.unfinished()).toEqual([writing]);
  expect(store.reusable('s', 'turn', store)).toBeNull();
  expect(store.begin('s', 'r')).toMatchObject({ id: writing.id, state: 'failed', error: '交接整理报错，请重新发起交接。' });
  expect(store.begin('s', 'next').state).toBe('writing');
});

it('新回合作废说明，清理来源不影响其他记录', () => {
  const { store } = open();
  const start = store.begin('s', 'r');
  expect(store.reusable('s', 'turn')).toBeNull();
  const saved = store.prepare(start, description, target, 'turn')!;
  expect(store.reusable('s', 'turn')).toEqual(saved);
  expect(store.reusable('s', 'next')).toBeNull();
  expect(store.begin('s', 'r').state).toBe('interrupted');
  expect(store.begin('s', 'r')).not.toHaveProperty('description');
  store.begin('s', 'next');
  const other = store.begin('other', 'r');
  store.purge('s');
  expect(store.unfinished()).toEqual([other]);
  expect(store.begin('s', 'r').id).not.toBe(start.id);
});

it('缺库冷读没有占用，删除目标也清掉来源的关联记录', () => {
  const missing = file();
  const read = vi.fn(() => readOccupied(missing));
  expect(read).not.toThrow();
  expect(read).toHaveReturnedWith(new Set());
  const { store } = open();
  const saved = store.prepare(store.begin('s', 'r'), description, target, 'turn')!;
  const other = store.begin('other', 'r');
  store.purge(saved.targetS!);
  expect(store.unfinished()).toEqual([other]);
});

it('重选目标清除上次错误、收起和提醒标志', () => {
  const { store } = open();
  const saved = store.prepare(store.begin('s', 'r'), description, target, 'turn')!;
  store.notified(store.advance(saved, 'failed')!);
  store.dismiss('s');
  const old = store.unfinished()[0]!;
  expect(old).toMatchObject({ error: expect.any(String), dismissed: true, notified: true });
  const next = store.retarget(old, changed)!;
  expect(next.reminder).toBe(1);
  expect([next.error, next.dismissed, next.notified]).toEqual([undefined, undefined, undefined]);
});

it('扫描后同状态版本推进，损坏快照不能作废新记录', () => {
  const { store, db } = open();
  const saved = store.prepare(store.begin('s', 'r'), description, target, 'turn')!;
  const stale = db.prepare('SELECT * FROM handoffs').get()!;
  const next = store.retarget(saved, changed);
  expect(store['readOrInterrupt']({ ...stale, data: '{' })).toBeUndefined();
  expect(store.unfinished()).toEqual([next]);
});

it('旧版已受理记录没有说明也能补确认，多余字段不影响读取', () => {
  const { store, db } = open();
  const saved = store.prepare(store.begin('s', 'r'), description, target, 'turn')!;
  expect(() => store.advance(saved, 'delivered')).not.toThrow();
  expect(store.unfinished()).toMatchObject([{ id: saved.id, state: 'delivered', messageId: saved.messageId }]);
  db.exec("UPDATE handoffs SET data=json_set(json_remove(data,'$.description'),'$.extra',1)");
  expect(store.recover(vi.fn(), () => true)).toMatchObject([{ action: 'confirm', record: { id: saved.id } }]);
  const recover = vi.fn(() => store.recover(vi.fn(), () => false));
  expect(recover).not.toThrow();
  expect(recover).toHaveReturnedWith([{ action: 'interrupt', record: expect.objectContaining({ id: saved.id, state: 'interrupted' }) }]);
  expect(store.unfinished()).toEqual([]);
});

it.each(['{', '{"description":"原文","writer":{}}'])('取消损坏记录只保存固定文案：%s', data => {
  const { store, db } = open();
  const writing = store.begin('s', 'r');
  db.prepare('UPDATE handoffs SET data=?').run(data);
  expect(store.advance(writing, 'cancelled')?.state).toBe('cancelled');
  expect(JSON.parse(String(db.prepare('SELECT data FROM handoffs').get()!.data))).toEqual({ error: '交接整理已中断，请重新发起交接。' });
});

it('清除提示仍可复用说明，取消后删除正文', () => {
  const { store } = open();
  store.prepare(store.begin('s', 'r'), description, target, 'turn');
  store.dismiss('s');
  const saved = store.reusable('s', 'turn')!;
  expect(saved.description).toBe(description);
  store.advance(saved, 'cancelled');
  expect(store.begin('s', 'r')).not.toHaveProperty('description');
});

it('整理失败与取消均可释放来源，恢复扫描只取未结束状态', () => {
  const { store } = open();
  expect(store.advance(store.begin('s', 'a'), 'failed')).toMatchObject({ state: 'failed', error: '交接整理报错，请重新发起交接。' });
  expect(store.advance(store.begin('s', 'b'), 'cancelled')?.state).toBe('cancelled');
  const writing = store.begin('s', 'c');
  const sending = store.advance(store.prepare(store.begin('t', 'c'), description, target, 'turn')!, 'delivering')!;
  expect(store.unfinished()).toEqual(expect.arrayContaining([writing, sending]));
  expect(store.unfinished()).toHaveLength(2);
  expect(store.advance(sending, 'cancelled')?.state).toBe('cancelled');
});

it('从整理轮结束事件直接保存，过期回调不可重写，失败不分配编号', () => {
  const { store } = open();
  const end = { ok: true, interrupted: false, turnId: 'turn', text: description, compactedInTurn: false, compactRequestedInTurn: false };
  const writing = store.begin('s', 'r');
  expect(saveHandoffNote(store, writing, end, target, [])).toMatchObject({ description, lastTurnId: 'turn', state: 'prepared' });
  expect(saveHandoffNote(store, writing, end, target, [])).toBeNull();
  for (const [session, info] of [['中断', { interrupted: true }], ['报错', { ok: false }], ['为空', { text: '' }]] as const) {
    const failed = saveHandoffNote(store, store.begin(session, 'r'), { ...end, ...info }, target, []);
    expect(failed).toMatchObject({ targetS: null, messageId: null, error: expect.stringContaining(session) });
  }
});

it.each(['empty', 'interrupted', 'error'] as const)('整理失败只存安全原因：%s', reason => {
  const { store } = open();
  const failed = store.failWriting(store.begin('s', 'r'), reason)!;
  expect(failed.state).toBe(reason === 'interrupted' ? 'interrupted' : 'failed');
  expect(failed.error).toContain({ empty: '说明为空', interrupted: '中断', error: '报错' }[reason]);
});

it('恢复扫描只中断遗留整理，不撤销仍由当前宿主执行的整理轮', () => {
  const { store } = open();
  const live = store.begin('live', 'r', 'current');
  store.begin('stale', 'r', 'old');
  const drop = vi.fn();
  const actions = store.recover(drop, () => false, new Map([[live.s, live]]));
  expect(drop.mock.calls).toEqual([['stale', 'old']]);
  expect(actions).toMatchObject([{ action: 'interrupt', record: { s: 'stale', state: 'interrupted' } }]);
  expect(store.unfinished()).toEqual([live]);
});

it('重启丢弃整理轮，不续跑，已保存说明只恢复原编号和通知引用', () => {
  const path = file();
  const first = open(path);
  first.store.begin('s', 'r', 'writer');
  const notice = { conversationId: 'c', toolUseId: 't', resultId: 'r', result: '不落库' };
  const saved = first.store.prepare(first.store.begin('other', 'r'), description, target, 'turn', [notice])!;
  first.close();
  const { store } = open(path);
  const drop = vi.fn();
  const actions = store.recover(drop, () => false);
  expect(drop).toHaveBeenCalledWith('s', 'writer');
  expect(actions).toContainEqual({ action: 'interrupt', record: expect.objectContaining({ s: 's', state: 'interrupted' }) });
  expect(saved.notifications).toEqual([{ conversationId: 'c', toolUseId: 't', resultId: 'r' }]);
  expect(store.recover(drop, () => false)).toEqual([{ action: 'interrupt', record: saved }]);
  expect(drop).toHaveBeenCalledTimes(1);
});

it.each(['prepared', 'delivering'] as const)('%s 明确失败后重启等用户，原编号可复用', state => {
  const path = file();
  const first = open(path);
  const saved = first.store.prepare(first.store.begin('s', 'r'), description, target, 'turn')!;
  const failed = first.store.advance(state === 'prepared' ? saved : first.store.advance(saved, 'delivering')!, 'failed')!;
  first.close();
  const { store } = open(path);
  const lookup = vi.fn(() => false);
  expect(store.recover(vi.fn(), lookup)).toEqual([{ action: 'interrupt', record: failed }]);
  expect(lookup).toHaveBeenCalledWith(failed);
  expect(store.reusable('s', 'turn')).toMatchObject({ description, messageId: saved.messageId, targetS: saved.targetS });
});

it('已准备但来源已开新回合，重启提示，重试才作废', () => {
  const path = file();
  const first = open(path);
  first.store.prepare(first.store.begin('s', 'r'), description, target, 'turn');
  first.close();
  const { store } = open(path);
  expect(store.recover(vi.fn(), () => false)).toMatchObject([{ action: 'interrupt', record: { state: 'prepared' } }]);
  expect(store.reusable('s', 'new')).toBeNull();
  expect(store.unfinished()).toEqual([]);
});

it.each(['sent', 'unsent'] as const)('投递中重启：%s，已受理只补确认，否则提示中断', status => {
  const path = file();
  const first = open(path);
  const saved = first.store.prepare(first.store.begin('s', 'r'), description, target, 'turn')!;
  const sending = first.store.advance(saved, 'delivering')!;
  expect(() => first.store.advance(sending, 'done')).toThrow();
  first.close();
  const second = open(path);
  expect(second.store.reusable('s', 'turn')).toEqual(sending);
  expect(second.store.reusable('s', 'new')).toEqual(sending);
  const [step] = second.store.recover(vi.fn(), () => status === 'sent');
  expect(step!.action).toBe(status === 'sent' ? 'confirm' : 'interrupt');
  if (status !== 'sent') { expect(step!.record).toEqual(sending); return; }
  second.close();
  const { store } = open(path);
  expect(step!.record).toMatchObject({ state: 'delivered', targetS: saved.targetS, messageId: saved.messageId });
  const evidence = vi.fn(() => true);
  expect(store.recover(vi.fn(), evidence)).toEqual([step]);
  expect(evidence).toHaveBeenCalledWith(step!.record);
  expect(() => store.advance(step!.record, 'failed')).toThrow();
  expect(store.advance(step!.record, 'done', () => 'accepted')?.state).toBe('done');
  expect(store.unfinished()).toEqual([]);
});

it('手动重试发现原编号已受理，即使来源已开新回合也只补确认', () => {
  const { store } = open();
  const saved = store.prepare(store.begin('s', 'r'), description, target, 'turn')!;
  const accepted = vi.fn(() => true);
  const retry = store.reusable('s', 'new', { accepted });
  expect(accepted).toHaveBeenCalledWith(saved);
  expect(retry).toMatchObject({ id: saved.id, state: 'delivered', targetS: saved.targetS, messageId: saved.messageId, description });
  expect(store.unfinished()).toEqual([retry]);
});

it('手动重试也核对 delivered 的受理证据', () => {
  const { store } = open();
  const saved = store.prepare(store.begin('s', 'r'), description, target, 'turn')!;
  store.advance(saved, 'delivered');
  expect(store.reusable('s', 'turn', { accepted: () => false })).toMatchObject({ state: 'prepared', description, messageId: saved.messageId });
});

it('整理轮没有回合编号时按失败收尾，不留下可投递的说明', () => {
  const { store } = open();
  const saved = saveHandoffNote(store, store.begin('s', 'r'), { ok: true, interrupted: false, text: description } as TurnEndInfo, target, []);
  expect(saved).toMatchObject({ state: 'failed' });
  expect(saved?.description).toBeUndefined();
  expect(store.unfinished()).toEqual([]);
});

it('最新交接中断按插入顺序选取，不受旧记录补写或其他类别影响', () => {
  const { db, store } = open();
  const older = store.interruptLegacy('s', false, () => {});
  const latest = store.interruptLegacy('s', false, () => {});
  db.prepare('UPDATE handoffs SET updated_at=? WHERE id=?').run(latest.updatedAt + 1, older.id);
  const other = store.begin('s', 'other');
  db.prepare("UPDATE handoffs SET kind='other' WHERE id=?").run(other.id);
  expect(store.latestResult(latest)).toBe(true);
  expect(store.latestResult(older)).toBe(false);
  expect(store.interrupted()).toEqual([latest]);
});

it('恢复只处理交接类记录，其他类别原样保留', () => {
  const { db, store } = open();
  const other = store.begin('s', 'r');
  db.prepare("UPDATE handoffs SET kind='other' WHERE id=?").run(other.id);
  const drop = vi.fn();
  expect(store.recover(drop, () => false)).toEqual([]);
  expect(drop).not.toHaveBeenCalled();
  expect(store.unfinished()).toMatchObject([{ id: other.id, state: 'writing', version: other.version }]);
});

it('旧意图只按原信箱结果收尾，未发送的整理不重放', () => {
  const legacy = (step: string, mail?: 'pending' | 'done' | { error: string }) =>
    legacyHandoffRecovery({ step, data: { msgId: 'm' } }, id => id === 'm' ? mail : undefined);
  for (const step of ['writing', 'wrapping', 'lost']) expect(legacy(step, 'done')).toBe('interrupt');
  expect(legacy('sending')).toBe('interrupt');
  expect(legacy('sending', 'pending')).toBe('wait');
  expect(legacy('sending', 'done')).toBe('confirm');
  expect(legacy('sending', { error: '失败' })).toBe('fail');
  expect(legacy('done')).toBe('confirm');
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
      state: 'interrupted', data: JSON.stringify({ error: '交接整理已中断，请重新发起交接。' }),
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
    require('tsx/esm/api').register();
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
