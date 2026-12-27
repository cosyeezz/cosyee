import { createRequire } from 'node:module';
import { afterEach, expect, it } from 'vitest';
import { BindingSegments, planBindingChange, type SegmentBinding } from './bindingSegments.js';

const old: SegmentBinding = { engine: 'claude', accountId: 'a', place: 'host', native: 'n0' };
const next: SegmentBinding = { ...old, engine: 'pi', native: 'n1' };
const change = { sessionId: 's', from: old, target: next, seq: null, epoch: 'e', createdAt: 1, at: 10, requestId: 'r' };
const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const dbs: InstanceType<typeof DatabaseSync>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
function setup() {
  const db = new DatabaseSync(':memory:');
  dbs.push(db);
  const store = new BindingSegments(db);
  function apply(input: Parameters<typeof planBindingChange>[0]) {
    db.exec('BEGIN');
    try {
      const result = store.apply(planBindingChange(input));
      db.exec('COMMIT');
      return result;
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  return { db, store, apply };
}

it('不回填，首切补零；连续切三次保留空段且首轮只记一次', () => {
  const { db, store, apply } = setup();
  expect(store.list(['s'])).toEqual([]);
  expect(store.active('s')).toBeNull();
  expect(apply(change)).toBe(true);
  const third = { ...old, native: 'n2' };
  apply({ ...change, seq: 1, from: next, target: third, requestId: 'r2', at: 20 });
  db.exec('BEGIN');
  store.firstTurn('s', 1, 'late');
  store.firstTurn('s', 2, 't');
  store.firstTurn('s', 2, 't2');
  db.exec('COMMIT');
  apply({ ...change, seq: 2, from: third, target: { ...third, native: 'n3' }, requestId: 'r3', at: 30 });
  expect(store.list(['s','s'])).toMatchObject([
    { ...old, seq: 0, startedAt: 1, endedAt: 10, firstTurn: null },
    { ...next, seq: 1, startedAt: 10, endedAt: 20, firstTurn: null },
    { ...third, seq: 2, startedAt: 20, endedAt: 30, firstTurn: 't' },
    { seq: 3, native: 'n3', startedAt: 30, endedAt: null, firstTurn: null },
  ]);
  expect(store.active('s')?.seq).toBe(3);
  expect(apply(change)).toBe(false);
  expect(() => apply({ ...change, from: { ...third, native: 'n3' }, seq: 3, target: old, requestId: 'reuse' })).toThrow();
});

it('同账号新原生会话也换代并清空占用；同原生换号、换位置只更新当前段', () => {
  const { store, apply } = setup();
  expect(planBindingChange({ ...change, target: { ...old, native: 'new' } })).toMatchObject({
    rotateEpoch: true, clearLastContext: true, expectedEpoch: 'e', close: 0, open: { seq: 1 },
  });
  const account = { ...old, accountId: 'b' };
  const move = { ...change, target: account };
  expect(planBindingChange(move)).toMatchObject({ clearLastContext: false, close: null, open: null });
  apply(move);
  expect(apply(move)).toBe(false);
  apply({ ...change, from: account, seq: 0, requestId: 'place', target: { ...account, place: 'vm' } });
  expect(store.list(['s'])).toMatchObject([{ ...account, place: 'vm', seq: 0, endedAt: null }]);
  expect(() => planBindingChange({ ...change, target: { ...next, native: old.native } })).toThrow();
});

it('旧快照不能重复关段；批查不串会话，永久删除只清本会话', () => {
  const { db, store, apply } = setup();
  apply(change);
  expect(() => apply({ ...change, requestId: 'other' })).toThrow();
  expect(() => apply({ ...change, seq: 0, requestId: 'late' })).toThrow();
  apply({ ...change, sessionId: 'z' });
  expect(store.list(['s','z'])).toHaveLength(4);
  db.exec('BEGIN');
  store.purge('s');
  db.exec('COMMIT');
  expect(store.list(['s','z']).map(x => x.sessionId)).toEqual(['z','z']);
});

it('必须共用调用方事务，关段后插入失败连同正式绑定整体回滚', () => {
  const { db, store, apply } = setup();
  expect(() => store.apply(planBindingChange(change))).toThrow(/事务/);
  apply(change);
  db.exec(`CREATE TABLE current(native TEXT); INSERT INTO current VALUES ('n1');
    CREATE TRIGGER broken BEFORE INSERT ON binding_segments WHEN NEW.seq=2 BEGIN SELECT RAISE(ABORT,'broken'); END;
    BEGIN; UPDATE current SET native='n2'`);
  expect(() => store.apply(planBindingChange({ ...change, seq: 1, requestId: 'r2', from: next,
    target: { ...old, native: 'n2' } }))).toThrow(/broken/);
  db.exec('ROLLBACK');
  expect(db.prepare('SELECT native FROM current').get()?.native).toBe('n1');
  expect(store.active('s')).toMatchObject({ seq: 1, endedAt: null });
});
