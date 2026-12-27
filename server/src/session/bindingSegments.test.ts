import { Store } from '../engine/runtime/store.js';
import { afterEach, expect, it } from 'vitest';
import { BindingSegments, planBindingChange, type SegmentBinding } from './bindingSegments.js';

const old: SegmentBinding = { engine: 'claude', accountId: 'a', place: 'host', native: 'n0' };
const next: SegmentBinding = { ...old, engine: 'pi', native: 'n1' };
const change = { nativeMode: 'new' as const, sessionId: 's', from: old, target: next, seq: null, epoch: 'e', createdAt: 1, at: 10, requestId: 'r' };
const dbs: Store[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
function setup() {
  const runtime = new Store(':memory:');
  dbs.push(runtime);
  const db = runtime['db'];
  const store = new BindingSegments(db);
  function apply(input: Parameters<typeof planBindingChange>[0]) {
    db.exec('BEGIN');
    try {
      const result = store.apply(planBindingChange(input));
      db.exec('COMMIT');
      return result;
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  return { db, store, apply, runtime };
}

it('真实回退删首轮后活动段读空并可重记，已关闭段保留边界', () => {
  const { db, store, apply, runtime } = setup();
  apply(change);
  function start(id: string) {
    runtime.transaction(() => {
      db.prepare('INSERT INTO turns(s,id) VALUES (?,?)').run('s', id);
      store.firstTurn('s', 1, id);
    });
  }
  start('first');
  db.exec(`INSERT INTO turns(s,id) VALUES ('other','first')`);
  runtime.branch('s', 1);
  expect(store.active('s')?.firstTurn).toBeNull();
  expect(store.list(['s'])[1]?.firstTurn).toBeNull();
  start('again');
  start('later');
  expect(store.active('s')?.firstTurn).toBe('again');
  apply({ ...change, seq: 1, requestId: 'r2', from: next, target: { ...old, native: 'n2' } });
  runtime.branch('s', 1);
  expect(store.list(['s'])[1]?.firstTurn).toBe('again');
});

it.each([
  ['会话编号与行键不符', { sessionId: 'different' }, '正式绑定会话编号不符'],
  ['原生引用缺编号', { native: { kind: 'claude' } }, '原生编号不合法'],
  ['未知引擎且无原生引用', { account: { type: 'unknown' } }, '无法确认转录引用'],
  ['数字原生编号', { native: { kind: 'claude', id: 42 } }, '原生编号不合法'],
  ['空白原生编号', { native: { kind: 'claude', id: '  ' } }, '原生编号不合法'],
] as const)('遍历正式绑定拒绝%s', (_, fields, reason) => {
  const { db, store } = setup();
  const record = { sessionId: 'other', account: { type: 'claude' }, ...fields };
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run('other', JSON.stringify(record), '1');
  expect(() => [...store.otherBindings('s')]).toThrow(reason);
});

it('零段不登记首轮', () => {
  const { db, store, apply, runtime } = setup();
  const reuse = { ...change, nativeMode: 'reuse' as const, target: old };
  apply(reuse);
  runtime.transaction(() => {
    db.exec(`INSERT INTO turns(s,id) VALUES ('s','t')`);
    store.firstTurn('s', 0, 't');
  });
  expect(store.active('s')?.firstTurn).toBeNull();
});

it('沿用原生换账号或位置均换代', () => {
  const reuse = { ...change, nativeMode: 'reuse' as const, target: old };
  expect(planBindingChange(reuse).rotateEpoch).toBe(false);
  expect(planBindingChange({ ...reuse, target: { ...old, place: 'vm' } }).rotateEpoch).toBe(true);
  const update = { ...reuse, seq: 0, requestId: 'account', target: { ...old, accountId: 'b' } };
  expect(planBindingChange(update).rotateEpoch).toBe(true);
});

it('沿用原生换号非首请求按 lastUpdate 判重', () => {
  const { apply } = setup();
  const reuse = { ...change, nativeMode: 'reuse' as const, target: old };
  apply(reuse);
  const update = { ...reuse, seq: 0, requestId: 'account', target: { ...old, accountId: 'b' } };
  expect(apply(update)).toBe(true);
  expect(apply(update)).toBe(false);
});

it('不回填，首切补零；连续切三次保留空段且首轮只记一次', () => {
  const { db, store, apply } = setup();
  expect(store.list(['s'])).toEqual([]);
  expect(store.active('s')).toBeNull();
  expect(apply(change)).toBe(true);
  const third = { ...old, native: 'n2' };
  apply({ ...change, seq: 1, from: next, target: third, requestId: 'r2', at: 20 });
  db.exec('BEGIN');
  store.firstTurn('s', 1, 'late');
  db.exec(`INSERT INTO turns(s,id) VALUES ('s','t'),('s','t2')`);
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
  const move = { ...change, nativeMode: 'reuse' as const, target: account };
  expect(planBindingChange(move)).toMatchObject({ clearLastContext: false, close: null, open: null });
  apply(move);
  expect(apply(move)).toBe(false);
  apply({ ...move, from: account, seq: 0, requestId: 'place', target: { ...account, place: 'vm' } });
  expect(store.list(['s'])).toMatchObject([{ ...account, place: 'vm', seq: 0, endedAt: null }]);
  expect(() => planBindingChange({ ...change, target: { ...next, native: old.native } })).toThrow();
});

it('显式区分新开与沿用，不接受空来源、复用时换引擎或换编号、新开时沿用旧编号', () => {
  const reuse = { ...change, nativeMode: 'reuse' as const };
  for (const target of [{ ...old, native: null }, { ...old, native: 'new' }, { ...next, native: old.native }]) {
    expect(() => planBindingChange({ ...reuse, target })).toThrow(/沿用/);
  }
  expect(() => planBindingChange({ ...change, target: old })).toThrow(/新原生/);
  expect(() => planBindingChange({ ...change, from: { ...old, native: null } })).toThrow(/来源/);
  expect(() => planBindingChange({ ...change, target: { ...next, native: '  ' } })).toThrow(/编号/);
});

it('同引擎正式编号待定时仍切段，读出的是空值，第零段不能清空', () => {
  const { db, store, apply } = setup();
  const pending = { ...change, target: { ...old, native: null } };
  expect(planBindingChange(pending)).toMatchObject({ open: { seq: 1, native: null }, rotateEpoch: true, clearLastContext: true });
  apply(pending);
  expect(store.active('s')?.native).toBeNull();
  expect(store.list(['s']).map(x => x.native)).toEqual(['n0', null]);
  expect(() => db.exec('UPDATE binding_segments SET native=NULL WHERE seq=0')).toThrow();
});

it('仅在调用方事务给活动段补一次正式编号，拒绝旧段编号、错段、改号和迟到回调', () => {
  const { db, store, apply } = setup();
  apply({ ...change, target: { ...next, native: null } });
  expect(() => store.bindNative('s', 1, 'n1')).toThrow(/事务/);
  db.exec('BEGIN');
  expect(() => store.bindNative('s', 1, ' ')).toThrow(/编号/);
  expect(() => store.bindNative('s', 1, 'n0')).toThrow();
  expect(() => store.bindNative('s', 2, 'n1')).toThrow(/活动段/);
  expect(() => store.bindNative('s', 0, 'n0')).toThrow(/活动段/);
  expect(store.bindNative('s', 1, 'n1')).toBe(true);
  db.exec('ROLLBACK');
  expect(store.active('s')?.native).toBeNull();
  db.exec('BEGIN');
  expect(store.bindNative('s', 1, 'n1')).toBe(true);
  expect(store.bindNative('s', 1, 'n1')).toBe(false);
  expect(() => store.bindNative('s', 1, 'n2')).toThrow(/编号/);
  db.exec('COMMIT');
  expect(store.active('s')?.native).toBe('n1');
});

it('空编号段关闭后拒绝迟到的正式编号，旧段保持空值', () => {
  const { db, store, apply } = setup();
  apply({ ...change, target: { ...next, native: null } });
  db.exec(`BEGIN; UPDATE binding_segments SET ended_at=20 WHERE s='s' AND seq=1`);
  expect(() => store.bindNative('s', 1, 'late')).toThrow(/活动段/);
  db.exec('COMMIT');
  expect(store.list(['s'])[1]).toMatchObject({ seq: 1, endedAt: 20, native: null });
});

it('旧快照不能重复关段；批查不串会话，永久删除只清本会话', () => {
  const { db, store, apply } = setup();
  apply(change);
  expect(() => apply({ ...change, requestId: 'other' })).toThrow();
  expect(() => apply({ ...change, seq: 0, requestId: 'late' })).toThrow();
  expect([...store.otherBindings('s')]).toEqual([]);
  apply({ ...change, sessionId: 'z' });
  expect([...store.otherBindings('s')].map(r => r.native)).toEqual(['n0', 'n1']);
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
