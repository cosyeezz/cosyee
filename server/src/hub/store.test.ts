import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Actor, Change, Command, HubTask, Operation } from './contract.js';
import { HubMergeLedger } from './mergeLedger.js';
import { transition } from './rules.js';
import { FrontInbox } from './front.js';
import { HubStore } from './store.js';

let directory: string;
let file: string;
let store: HubStore;
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const handles: HubStore[] = [];
function open(): HubStore {
  const db = new HubStore(file);
  handles.push(db);
  return db;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cosyee-hub-store-'));
  file = join(directory, 'hub.sqlite');
  store = open();
});

afterEach(() => {
  for (const db of handles.splice(0)) db.close();
  unlinkSync(file);
  rmdirSync(directory);
});

function op(id: string, actor: Actor = { role: 'user' }): Operation {
  return { id, actor, fingerprint: `fp:${id}`, at: 123 };
}
function next(task: HubTask): Change {
  return { task: { ...task, revision: task.revision + 1 }, notices: [{ to: 'architect', text: '交接' }] };
}

it('未装账本也保留合并操作号，普通建单和角色提交不创建账本', () => {
  const reserved = 'hub:merge:1:2';
  const forbidden = expect.objectContaining({ status: 403 });
  expect(() => store.create(op(reserved), 'w', 't')).toThrowError(forbidden);
  const task = store.create(op('a'), 'w', 't');
  const analyst: Actor = { role: 'analyst', sessionId: task.owners.analyst };
  expect(() => store.commit(op(reserved), 1, {}, next(task))).toThrowError(forbidden);
  expect(() => store.commit(op(reserved, analyst), 1, {}, next(task))).toThrowError(forbidden);
  expect(store.commit(op('b', analyst), 1, {}, next(task)).revision).toBe(2);
  const db = new DatabaseSync(file);
  try {
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='hub_merge_ledger'").get()).toBeUndefined();
  } finally { db.close(); }
});

it.each(['merged', 'stale'] as const)('旧连接读后账本抢先占号，普通写入须让位，终态 %s 按任务隔离', async terminal => {
  let task = store.create(op('a'), 'w', '排序');
  const user: Actor = { role: 'user' };
  const analyst: Actor = { role: 'analyst', sessionId: task.owners.analyst };
  const architect: Actor = { role: 'architect', sessionId: task.owners.architect };
  function step(actor: Actor, command: Command) {
    task = store.commit(op(command.type, actor), task.revision, command, transition(task, actor, command, 123));
  }
  step(analyst, { type: 'baseline', baseline: { goal: '升序', criteria: ['排序'], scope: ['列表'],
    simpleFix: true, singleModule: true, unchangedContract: true, rationale: '只改比较器' } });
  step(user, { type: 'intent', key: task.intentKey! });
  step(architect, { type: 'submit', delivery: { base: 'base', commit: 'tip', version: 1, requirement: 1, contract: 0,
    summary: '排序', risks: [], choices: [], evidence: [{ criterion: '排序', environment: '合成', method: '点击',
      wiring: '列表', result: 'pass', log: { ref: 'log', digest: 'digest' } }] } });
  step(analyst, { type: 'accept', pass: true, version: 1, reason: '已核对' });
  const prior = task;
  const approval: Command = { type: 'deliver', key: task.deliveryKey!, op: 'merge' };
  step(user, approval);
  const { id: taskId, revision, workspaceId } = task;
  const request = { id: `hub:merge:${taskId}:${revision}`, taskId, revision, workspaceId, approved: task.approved! };
  const pending = next(store.get(taskId)!);
  const letters = store.letters(taskId);
  const conflict = expect.objectContaining({ status: 409 });
  const ledger = new HubMergeLedger(file);
  try {
    const load = async () => (await ledger.load(taskId, revision))!;
    expect(await ledger.cas(await load(), { request, state: 'unknown' })).toBe(true);
    expect(() => store.commit(op('later'), revision, {}, pending)).toThrowError(conflict);
    expect(store.commit(op('deliver'), prior.revision, approval, { task, notices: [] })).toEqual(task);
    const other = store.create(op('other'), 'w', '另一单');
    expect(store.commit(op('other-change'), 1, {}, next(other)).revision).toBe(2);
    expect(await ledger.cas(await load(), { request, state: 'accepted' })).toBe(true);
    expect(() => store.commit(op('role', analyst), revision, {}, pending)).toThrowError(conflict);
    expect(store.get(taskId)).toEqual(task);
    expect(store.letters(taskId)).toEqual(letters);
    expect(store.replay('later', 'fp:later')).toBeUndefined();
    if (terminal === 'merged') {
      expect(await ledger.cas(await load(), { request, state: 'merged', commit: 'done' })).toBe(true);
      const latest = store.get(taskId)!;
      expect(() => store.commit(op('later'), latest.revision, {}, next(latest))).toThrowError(conflict);
    } else {
      expect(await ledger.cas(await load(), { request, state: 'stale' })).toBe(true);
      const latest = store.get(taskId)!;
      expect(store.commit(op('later'), latest.revision, {}, next(latest)).revision).toBe(latest.revision + 1);
    }
  } finally { ledger.close(); }
});

it('前台表后建也能识别已占用的操作号，重放、建单和提交统一拒绝', () => {
  const task = store.create(op('a'), 'w', 't');
  expect(store.replay('front', 'fp:front')).toBeUndefined();
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE hub_front(operation TEXT NOT NULL UNIQUE); INSERT INTO hub_front VALUES('front')");
  } finally { db.close(); }
  const conflict = expect.objectContaining({ status: 409 });
  expect(() => store.replay('front', 'fp:front')).toThrowError(conflict);
  expect(() => store.create(op('front'), 'w', 't')).toThrowError(conflict);
  expect(() => store.commit(op('front'), 1, {}, next(task))).toThrowError(conflict);
  expect(store.snapshot().revision).toBe(1);
  expect(store.letters(task.id)).toHaveLength(1);
  expect(store.commit(op('b'), 1, {}, next(task)).revision).toBe(2);
});

it('合成版本只随三项来源变化递增，跨连接、重开复用，未变化轮询不写盘', () => {
  const peer = open();
  const initial = store.snapshotRevision(0, 0, 'A');
  expect(Number.isSafeInteger(initial)).toBe(true);
  const observer = new DatabaseSync(file);
  try {
    const version = observer.prepare('PRAGMA data_version');
    const before = version.get();
    expect(peer.snapshotRevision(0, 0, 'A')).toBe(initial);
    expect(store.snapshotRevision(0, 0, 'A')).toBe(initial);
    expect(version.get()).toEqual(before);
    expect(store.snapshotRevision(1, 0, 'A')).toBe(initial + 1);
    expect(version.get()).not.toEqual(before);
  } finally { observer.close(); }
  expect(peer.snapshotRevision(1, 1, 'A')).toBe(initial + 2);
  expect(store.snapshotRevision(1, 1, 'B')).toBe(initial + 3);
  expect(peer.snapshotRevision(1, 1, 'A')).toBe(initial + 4);
  store.close();
  peer.close();
  const reopened = open();
  expect(reopened.snapshotRevision(1, 1, 'A')).toBe(initial + 4);
  expect(reopened.snapshotRevision(2, 2, 'B')).toBe(initial + 5);
  expect(reopened.snapshot()).toEqual({ revision: 0, tasks: [], entries: [] });
});

it('总装核对两表真实版本，旧连接晚到不能命中旧缓存或给过期快照升号', async () => {
  const peer = open();
  const front = new FrontInbox(file, {
    answer: async () => 'unknown' as const,
    inspect: async () => 'unknown' as const,
  }, () => {});
  try {
    const stale = expect.objectContaining({ status: 503, message: '快照来源已变化，请重新读取' });
    expect(() => store.checkedSnapshotRevision(1, 0, 'A')).toThrowError(stale);
    const initial = store.checkedSnapshotRevision(0, 0, 'A');
    expect(initial).toBe(1);
    peer.create(op('a'), 'w', 't');
    expect(() => store.checkedSnapshotRevision(0, 0, 'A')).toThrowError(stale);
    expect(peer.checkedSnapshotRevision(1, 0, 'A')).toBe(initial + 1);
    expect(() => store.checkedSnapshotRevision(0, 0, 'B')).toThrowError(stale);

    // 首条领取后保留 unknown，仅将旧行升至版本 3；不能按最后一行的 seq 或 version 取值。
    front.routeAuto(op('first'), '第一问');
    front.routeAuto(op('second'), '第二问');
    expect(peer.checkedSnapshotRevision(1, 2, 'A')).toBe(initial + 2);
    await front.reconcile('first');
    expect(() => store.checkedSnapshotRevision(1, 2, 'A')).toThrowError(stale);
    expect(peer.checkedSnapshotRevision(1, 3, 'A')).toBe(initial + 3);
    expect(() => store.checkedSnapshotRevision(1, 2, 'B')).toThrowError(stale);
    expect(store.checkedSnapshotRevision(1, 3, 'B')).toBe(initial + 4);
    // WAL 下另一连接持有写锁时，相同输入仍能完成只读轮询。
    const db = new DatabaseSync(file);
    try {
      db.exec('BEGIN IMMEDIATE');
      expect(peer.checkedSnapshotRevision(1, 3, 'B')).toBe(initial + 4);
      db.exec('ROLLBACK');
    } finally { db.close(); }
  } finally { front.close(); }
});

it('无效来源或合成版本耗尽不能写入不安全版本', () => {
  const invalid = expect.objectContaining({ status: 400 });
  expect(() => store.snapshotRevision(-1, 0, 'A')).toThrowError(invalid);
  expect(() => store.snapshotRevision(0, Number.MAX_SAFE_INTEGER + 1, 'A')).toThrowError(invalid);
  store.snapshotRevision(0, 0, 'A');
  const db = new DatabaseSync(file);
  try {
    db.prepare('UPDATE hub_snapshot_revision SET revision=?').run(Number.MAX_SAFE_INTEGER);
  } finally { db.close(); }
  expect(() => store.snapshotRevision(0, 1, 'A')).toThrowError(expect.objectContaining({ status: 503 }));
  expect(store.snapshotRevision(0, 0, 'A')).toBe(Number.MAX_SAFE_INTEGER);
});

it('只有用户能建单；原文、两位全局唯一负责人、日志和首封信同时落库', () => {
  expect(() => store.create(op('a', { role: 'analyst', sessionId: 'x' }), 'w', 't')).toThrowError(expect.objectContaining({ status: 403 }));
  const task = store.create(op('a'), 'w', ' 原文\n');
  const other = store.create(op('b'), 'w', '第二单');
  expect(Number.isSafeInteger(task.id) && task.id > 0).toBe(true);
  expect(task).toEqual({ id: task.id, revision: 1, workspaceId: 'w', original: ' 原文\n', owners: task.owners,
    updatedAt: 123, requirement: 0, contract: 0, submission: 0, phase: 'analysis', decisions: [] });
  const ids = [...Object.values(task.owners), ...Object.values(other.owners)];
  expect(new Set(ids).size).toBe(4);
  for (const id of ids) expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  expect(store.history(task.id)).toEqual([{ taskId: task.id, revision: 1, operation: op('a'), task,
    event: { type: 'create', text: task.original, workspaceId: 'w' } }]);
  expect(store.letters(task.id)).toEqual([{ taskId: task.id, revision: 1, id: expect.any(String),
    state: 'pending', text: task.original, to: 'analyst', sessionId: task.owners.analyst }]);
});

it('来信证明按主键取实时状态、按任务和版本取唯一日志', () => {
  const task = store.create(op('a'), 'w', 't');
  const other = store.create(op('b'), 'w', 'other');
  const [letter] = store.letters(task.id);
  store.mark(letter.id, 'pending', 'unknown');
  store.mark(letter.id, 'unknown', 'accepted');
  expect(store.letterById(letter.id)).toEqual({ ...letter, state: 'accepted' });
  expect(store.letterById('missing')).toBeUndefined();
  const operation = { ...op('c', { role: 'analyst', sessionId: task.owners.analyst }), handledLetterId: letter.id };
  store.commit(operation, 1, {}, next(task));
  expect(store.letterById(letter.id)?.state).toBe('handled');
  expect(store.entryAt(task.id, 1)?.task).toEqual(task);
  expect(store.entryAt(task.id, 2)?.operation).toEqual(operation);
  expect(store.entryAt(other.id, 2)).toBeUndefined();

  const db = new DatabaseSync(file);
  try {
    const letterPlan = db.prepare('EXPLAIN QUERY PLAN SELECT body,state FROM hub_letters WHERE id=?').all(letter.id);
    const entryPlan = db.prepare('EXPLAIN QUERY PLAN SELECT entry FROM hub_journal WHERE task=? AND revision=?').all(task.id, 2);
    expect(letterPlan.map(row => row.detail)).toEqual([expect.stringMatching(/SEARCH hub_letters USING .*INDEX .*\(id=\?\)/)]);
    expect(entryPlan.map(row => row.detail)).toEqual([expect.stringMatching(/SEARCH hub_journal USING .*INDEX .*\(task=\? AND revision=\?\)/)]);
  } finally { db.close(); }
});

it('同义重放返回原版本；拒绝指纹、事件、任务与操作类型别名', () => {
  const task = store.create(op('a'), 'w', 't');
  const other = store.create(op('b'), 'w', 't');
  const event = { type: 'supplement', text: '说明' };
  const second = store.commit(op('c'), 1, event, next(task));
  const third = store.commit(op('d'), 2, { type: 'update' }, next(second));
  const before = store.snapshot();
  expect(store.create({ ...op('a'), at: 456 }, 'w', 't')).toEqual(task);
  expect(store.commit({ ...op('c'), at: 456 }, 1, { text: '说明', type: 'supplement' }, next(task))).toEqual(second);
  expect(store.replay('c', 'fp:c')).toEqual(second);
  expect(store.replay('missing', 'none')).toBeUndefined();
  const conflict = expect.objectContaining({ status: 409 });
  expect(() => store.replay('c', 'different')).toThrowError(conflict);
  expect(() => store.create(op('a'), 'other', 't')).toThrowError(conflict);
  expect(() => store.create(op('a'), 'w', 'other')).toThrowError(conflict);
  expect(() => store.create(op('c'), 'w', 't')).toThrowError(conflict);
  expect(() => store.commit(op('a'), 1, event, next(task))).toThrowError(conflict);
  expect(() => store.commit(op('c'), 1, event, next(other))).toThrowError(conflict);
  expect(() => store.commit(op('c'), 1, { ...event, text: '变化' }, next(task))).toThrowError(conflict);
  expect(store.snapshot()).toEqual(before);
  expect(before.tasks).toEqual([third, other]);
  expect(before.revision).toBe(4);
  expect(store.letters(task.id)).toHaveLength(3);
});

it('按旧身份验写，拒绝换角色、跨单冒名、篡改来源和负责人', () => {
  const task = store.create(op('a'), 'w', 't');
  const other = store.create(op('b'), 'w', 't');
  const change = next(task);
  const forbidden = expect.objectContaining({ status: 403 });
  for (const sessionId of [task.owners.architect, other.owners.analyst]) {
    const fake = op('x', { role: 'analyst', sessionId });
    expect(() => store.commit(fake, 1, {}, change)).toThrowError(forbidden);
  }
  for (const patch of [{ owners: other.owners }, { original: '改写' }, { workspaceId: '其他' }]) {
    expect(() => store.commit(op('x'), 1, {}, { ...change, task: { ...change.task, ...patch } })).toThrowError(forbidden);
  }
  const analyst = op('x', { role: 'analyst', sessionId: task.owners.analyst });
  const second = store.commit(analyst, 1, {}, change);
  expect(() => store.commit(op('x'), 1, {}, change)).toThrowError(expect.objectContaining({ status: 409 }));
  const third = store.commit(op('y', { role: 'architect', sessionId: task.owners.architect }), 2, {}, {
    task: next(second).task, notices: [{ to: 'analyst', text: '退回' }],
  });
  store.close();
  const reopened = open();
  for (const id of Object.values(task.owners)) expect(reopened.bySession(id)).toEqual(third);
  expect(reopened.letters(task.id).map(letter => letter.sessionId)).toEqual([
    task.owners.analyst, task.owners.architect, task.owners.analyst,
  ]);
});

it('两个连接读取同一版本，只有一个能提交，回执不覆盖胜者', () => {
  const task = store.create(op('a'), 'w', 't');
  const peer = open();
  const stale = peer.get(task.id)!;
  const letter = peer.unsettled()[0];
  const winner = store.commit(op('b'), 1, {}, next(task));
  expect(() => peer.commit(op('c'), 1, {}, next(stale))).toThrowError(expect.objectContaining({ status: 409 }));
  expect(() => peer.commit(op('c'), 2, {}, next(stale))).toThrowError(expect.objectContaining({ status: 409 }));
  expect(peer.mark(letter.id, 'pending', 'unknown')).toBe(true);
  expect(store.mark(letter.id, 'pending', 'unknown')).toBe(false);
  expect(store.get(task.id)).toEqual(winner);
  expect(peer.snapshot().revision).toBe(2);
  expect(peer.letters(task.id)).toHaveLength(2);
});

it('拒绝未受理、伪造、跨任务和非原收件人结信，不留下操作收据', () => {
  const task = store.create(op('a'), 'w', 't');
  const other = store.create(op('b'), 'w', 't');
  const [{ id }] = store.letters(task.id);
  const actor: Actor = { role: 'analyst', sessionId: task.owners.analyst };
  const operation = { ...op('c', actor), handledLetterId: id };
  const change = next(task);
  const conflict = expect.objectContaining({ status: 409 });
  const forbidden = expect.objectContaining({ status: 403 });
  expect(() => store.commit(operation, 1, {}, change)).toThrowError(conflict);
  expect(store.mark(id, 'pending', 'unknown')).toBe(true);
  expect(() => store.commit(operation, 1, {}, change)).toThrowError(conflict);
  expect(store.mark(id, 'unknown', 'accepted')).toBe(true);
  const before = store.snapshot();
  const user = { ...op('c'), handledLetterId: id };
  expect(() => store.create(user, 'w', 't')).toThrowError(forbidden);
  expect(() => store.commit(user, 1, {}, change)).toThrowError(forbidden);
  expect(() => store.commit({ ...operation, handledLetterId: 'missing' }, 1, {}, change)).toThrowError(forbidden);
  expect(() => store.commit({ ...operation, handledLetterId: ' ' }, 1, {}, change)).toThrowError(expect.objectContaining({ status: 400 }));
  const architect = { ...op('c', { role: 'architect', sessionId: task.owners.architect }), handledLetterId: id };
  expect(() => store.commit(architect, 1, {}, change)).toThrowError(forbidden);
  const outsider = { ...op('c', { role: 'analyst', sessionId: other.owners.analyst }), handledLetterId: id };
  expect(() => store.commit(outsider, 1, {}, change)).toThrowError(forbidden);
  expect(() => store.commit(outsider, 1, {}, next(other))).toThrowError(forbidden);
  expect(store.snapshot()).toEqual(before);
  expect(store.replay('c', 'fp:c')).toBeUndefined();
  expect(store.letters(task.id)[0].state).toBe('accepted');
});

it('第二封消息无效时，结信、日志、收据、首封消息一起回滚，原号可重试', () => {
  const task = store.create(op('a'), 'w', 't');
  const [{ id }] = store.letters(task.id);
  store.mark(id, 'pending', 'unknown');
  store.mark(id, 'unknown', 'accepted');
  const operation = { ...op('b', { role: 'analyst', sessionId: task.owners.analyst }), handledLetterId: id };
  const before = store.snapshot();
  const change = next(task);
  change.notices.push({ to: 'analyst', text: ' ' });
  expect(() => store.commit(operation, 1, {}, change)).toThrowError(expect.objectContaining({ status: 400 }));
  expect(store.snapshot()).toEqual(before);
  expect(store.replay('b', 'fp:b')).toBeUndefined();
  expect(store.letters(task.id)).toEqual([expect.objectContaining({ id, state: 'accepted' })]);
  store.commit(operation, 1, {}, next(task));
  expect(store.letters(task.id)[0].state).toBe('handled');
  expect(store.snapshot().revision).toBe(2);
});

it('明确取消回执只能落一次，迟到的受理和重开都不能复活原信', () => {
  const task = store.create(op('a'), 'w', 't');
  const [{ id }] = store.unsettled();
  expect(store.mark(id, 'pending', 'unknown')).toBe(true);
  const peer = open();
  expect(peer.mark(id, 'unknown', 'cancelled')).toBe(true);
  expect(store.mark(id, 'unknown', 'cancelled')).toBe(false);
  expect(store.mark(id, 'unknown', 'accepted')).toBe(false);
  expect(store.mark(id, 'unknown', 'pending')).toBe(false);
  peer.close();
  store.close();
  const reopened = open();
  expect(reopened.mark(id, 'cancelled', 'pending')).toBe(false);
  expect(reopened.mark(id, 'cancelled', 'unknown')).toBe(false);
  expect(reopened.unsettled()).toEqual([]);
  expect(reopened.letters(task.id)).toEqual([expect.objectContaining({ id, state: 'cancelled' })]);
  expect(reopened.snapshot().revision).toBe(1);
});

it('重开保留 unknown 和 accepted，核对同号后才退回或结案，终态不可复活', () => {
  const task = store.create(op('a'), 'w', 't');
  const { id } = store.unsettled()[0];
  expect(store.mark(id, 'pending', 'accepted')).toBe(false);
  expect(store.mark(id, 'pending', 'unknown')).toBe(true);
  store.close();
  const second = open();
  second.create(op('a'), 'w', 't');
  expect(second.unsettled()).toEqual([expect.objectContaining({ id, state: 'unknown' })]);
  expect(second.mark(id, 'unknown', 'handled')).toBe(false);
  // 模拟宿主按原号拿到明确未受理回执。
  expect(second.mark(id, 'unknown', 'pending')).toBe(true);
  expect(second.mark(id, 'pending', 'unknown')).toBe(true);
  expect(second.mark(id, 'unknown', 'accepted')).toBe(true);
  second.close();
  const third = open();
  expect(third.unsettled()).toEqual([expect.objectContaining({ id, state: 'accepted' })]);
  expect(third.mark(id, 'accepted', 'pending')).toBe(false);
  expect(third.mark(id, 'unknown', 'cancelled')).toBe(false);
  expect(third.mark(id, 'accepted', 'cancelled')).toBe(false);
  expect(third.mark(id, 'accepted', 'handled')).toBe(false);
  const operation = { ...op('b', { role: 'analyst', sessionId: task.owners.analyst }), handledLetterId: id };
  const result = third.commit(operation, 1, {}, next(task));
  expect(third.mark(id, 'handled', 'pending')).toBe(false);
  const peer = open();
  expect(peer.history(task.id)[1].operation).toEqual(operation);
  expect(peer.commit(operation, 1, {}, next(task))).toEqual(result);
  const conflict = expect.objectContaining({ status: 409 });
  expect(() => peer.commit(op('b', operation.actor), 1, {}, next(task))).toThrowError(conflict);
  expect(() => peer.commit({ ...operation, handledLetterId: 'other' }, 1, {}, next(task))).toThrowError(conflict);
  expect(() => peer.commit({ ...operation, id: 'c' }, 2, {}, next(result))).toThrowError(conflict);
  expect(peer.snapshot().revision).toBe(2);
  const pending = third.unsettled()[0];
  expect(third.mark(pending.id, 'pending', 'cancelled')).toBe(true);
  expect(third.mark(pending.id, 'cancelled', 'unknown')).toBe(false);
  expect(third.unsettled()).toEqual([]);
  expect(third.letters(task.id).map(letter => letter.state)).toEqual(['handled', 'cancelled']);
});
