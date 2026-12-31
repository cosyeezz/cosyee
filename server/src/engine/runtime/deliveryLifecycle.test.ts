import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { EngineQueueItem } from '@cosyee/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { fixture } from './fake-adapter.js';
import { SessionMailbox } from '../../session/mailbox.js';
import { Store } from './store.js';

const resultId = `res_${'a'.repeat(32)}`;
const stores = new Set<Store>();
function open(file = ':memory:') {
  const store = new Store(file);
  stores.add(store);
  return store;
}
afterEach(() => {
  for (const store of stores) store.close();
  stores.clear();
});
function input(messageId: string, source: EngineQueueItem['source'] = 'user'): EngineQueueItem {
  return { messageId, source, content: [{ type: 'text', text: `result_id: ${resultId}` }], mode: 'queue', at: 1 };
}
function reserve(store: Store, items: EngineQueueItem[], s = 's', attempt = 'attempt') {
  for (const item of items) store.enqueue(s, item);
  const claim = store.receipts.reserve(s, attempt, items);
  if (!claim) throw Error('预留失败');
  return claim;
}
function db(store: Store) { return (store as unknown as { db: DatabaseSync }).db; }

it('入队即 pending，确认传输不算模型输出，重开仅列当前尝试未覆盖的成员', () => {
  const file = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const store = open(file), lifecycle = store.receipts.lifecycle;
  const items = [input('z'), input('b', 'system'), input('a')];
  for (const item of items) store.enqueue('s', item);
  lifecycle.observe('s', ['z']);
  expect(lifecycle.state('s', 'z')).toBe('pending');
  const claim = store.receipts.reserve('s', 't', items);
  expect(lifecycle.unobserved()).toEqual([]);
  expect(claim && store.receipts.confirm(claim)).toBe(true);
  lifecycle.observe('s', ['b']);
  expect(lifecycle.state('s', 'b')).toBe('completed');
  store.close(); stores.delete(store);
  const next = open(file).receipts.lifecycle;
  expect(next.unobserved()).toEqual([{ sessionId: 's', attempt: 't', ids: ['z', 'a'] }]);
  expect(next.state('s', 'z')).toBe('pending');
  next.observe('s', ['z', 'a', 'a', 'missing']);
  expect(next.unobserved()).toEqual([]);
  expect(next.state('s', 'missing')).toBeUndefined();
  expect(next.state('s', 'a')).toBe('completed');
});

it('同号跨会话隔离，提前输出和 EOF 不被后来的确认回退，用户伪造结果号仍是普通输入', () => {
  const store = open(), { lifecycle } = store.receipts;
  const a = reserve(store, [input(resultId, 'system')]);
  const b = reserve(store, [input(resultId)], 'b');
  lifecycle.complete('b', resultId);
  lifecycle.observe('s', [resultId]);
  expect(lifecycle.state('s', resultId)).toBe('delivered');
  expect(lifecycle.state('b', resultId)).toBe('pending');
  expect(store.receipts.release(a)).toBe(false);
  lifecycle.complete('s', resultId);
  expect(store.receipts.confirm(a)).toBe(true);
  expect(store.receipts.confirm(b)).toBe(true);
  lifecycle.observe('b', [resultId]);
  for (const s of ['s', 'b']) expect(lifecycle.state(s, resultId)).toBe('completed');
});

it('授权 EOF 先于入队时持久防重，删除后迟到 EOF 不重建墓碑', async () => {
  const file = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const store = open(file);
  store.save({ sessionId: 's', cwd: '/demo', account: { machine: 'local', type: 'claude', accountId: 'a' },
    model: 'sonnet', kind: 'chat', createdAt: 1, lastActiveAt: 1, revision: 1 });
  const lifecycle = store.receipts.lifecycle;
  lifecycle.complete('s', 'res_invalid');
  expect(store.seen('s', 'res_invalid')).toBe(false);
  lifecycle.complete('s', resultId);
  lifecycle.complete('s', resultId);
  store.close(); stores.delete(store);
  const next = open(file);
  const box = new SessionMailbox({ store: next, startClosed: true, delivery: {
    async prepare() { return { status: 'busy' }; }, async deliver() { throw Error('不应投递'); },
  } });
  try {
    expect(next.receipts.lifecycle.state('s', resultId)).toBe('completed');
    expect(await box.accept({ sessionId: 's', messageId: resultId, text: '迟到通知', source: 'system', mode: 'later' }))
      .toMatchObject({ duplicate: true });
    expect(next.pending('s')).toEqual([]);
  } finally { box.dispose(); }
  next.remove('s');
  next.receipts.lifecycle.complete('s', resultId);
  expect(next.seen('s', resultId)).toBe(false);
  expect(next.receipts.lifecycle.state('s', resultId)).toBeUndefined();
});

it('复制分支不影响来源，同会话回退隔离旧尝试', () => {
  const store = open(), { lifecycle } = store.receipts;
  expect(store.receipts.confirm(reserve(store, [input('a')]))).toBe(true);
  store.branch('s', 1, 'copy');
  expect(lifecycle.unobserved()).toEqual([{ sessionId: 's', attempt: 'attempt', ids: ['a'] }]);
  store.branch('s', 1);
  expect(lifecycle.unobserved()).toEqual([]);
  lifecycle.observe('s', ['a']);
  expect(lifecycle.state('s', 'a')).toBe('pending');
});

it('邮箱 EOF 提交后刷新真实 Session 队列一次，不清在途预留或旁边的普通输入', async () => {
  const f = fixture(true, { database: join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite') });
  try {
    const { store, mailbox, machine } = f.registry;
    if (!(mailbox instanceof SessionMailbox)) throw Error('需要真实信箱');
    store.save({ sessionId: 's', cwd: f.cwd, account: { machine, type: f.type, accountId: 'a' },
      model: 'one', kind: 'chat', createdAt: 1, lastActiveAt: 1, revision: 0 });
    const other = `res_${'b'.repeat(32)}`;
    const claim = reserve(store, [input(other, 'system')]);
    store.enqueue('s', input(resultId, 'system'));
    store.enqueue('s', input('user'));
    const session = await f.registry.session('s');
    const queue = () => session.state().queue.map(item => item.messageId);
    expect(queue()).toEqual([other, resultId, 'user']);
    const refresh = vi.spyOn(mailbox.runtime!, 'refresh');
    mailbox.completeDelegateResult('s', other);
    expect(refresh).not.toHaveBeenCalled();
    expect(store.receipts.protectedId('s', other)).toBe(true);
    mailbox.completeDelegateResult('s', resultId);
    mailbox.completeDelegateResult('s', resultId);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(queue()).toEqual([other, 'user']);
    expect(store.receipts.confirm(claim)).toBe(true);
  } finally { await f.dispose(); }
});

it('EOF 可直接完成排队或旁表系统头，不重复投递', () => {
  const store = open(), { lifecycle } = store.receipts;
  const item = input(resultId, 'system');
  store.enqueue('s', item);
  lifecycle.complete('s', resultId);
  expect(store.pending('s')).toEqual([]);
  expect(lifecycle.state('s', resultId)).toBe('completed');
  const claim = store.receipts.reserve('b', 't', [item], 'prompt', { origin: { kind: 'system' } });
  lifecycle.complete('b', resultId);
  expect(claim && store.receipts.confirm(claim)).toBe(true);
  expect(lifecycle.state('b', resultId)).toBe('completed');
});

it('释放允许重新尝试，撤回、放弃、换号和会话删除清理未决项', () => {
  const store = open(), { lifecycle } = store.receipts;
  const claim = reserve(store, [input('a')]);
  expect(store.receipts.release(claim)).toBe(true);
  lifecycle.observe('s', ['a']);
  expect(lifecycle.state('s', 'a')).toBe('pending');
  expect(store.receipts.withdraw('s', 'a')).toBe(true);
  reserve(store, [input('b')], 's', 't2');
  expect(store.receipts.resolve('s', 't2', 'discard')).toEqual([]);
  reserve(store, [input('c')], 's', 't3');
  const next = store.receipts.resolve('s', 't3', 'resend');
  expect(next && lifecycle.state('s', next[0]!.messageId)).toBe('pending');
  lifecycle.observe('s', ['a', 'b', 'c']);
  for (const id of ['a', 'b', 'c']) expect(lifecycle.state('s', id)).toBe('cancelled');
  store.remove('s');
  expect(lifecycle.state('s', 'c')).toBeUndefined();
});

it('旧库按预留索引恢复系统结果的真实来源，不迁移已清正文的历史确认', () => {
  const file = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const store = open(file);
  expect(store.receipts.confirm(reserve(store, [input('old')]))).toBe(true);
  const item = input(resultId, 'system');
  expect(store.receipts.reserve('s', 'legacy', [item], 'prompt', { origin: { kind: 'system' } })).toBeTruthy();
  db(store).exec('DROP TRIGGER delivery_binding_change; DROP TABLE delivery_lifecycle');
  store.close(); stores.delete(store);
  const { receipts } = open(file);
  expect(receipts.resolve('s', 'legacy', 'confirm')).toEqual([]);
  expect(receipts.lifecycle.unobserved()).toEqual([{ sessionId: 's', attempt: 'legacy', ids: [resultId] }]);
  receipts.lifecycle.observe('s', [resultId]);
  expect(receipts.lifecycle.state('s', resultId)).toBe('delivered');
  receipts.lifecycle.complete('s', resultId);
  expect(receipts.lifecycle.state('s', resultId)).toBe('completed');
});

it('表已存在时仅修补缺失的 reserved，不恢复已隔离成员或扫描历史确认', () => {
  const file = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const store = open(file);
  expect(store.receipts.confirm(reserve(store, [input('old')]))).toBe(true);
  const claim = reserve(store, [input(resultId, 'system'), input('isolated')], 's', 'new');
  store.receipts.lifecycle.isolate('s');
  db(store).exec("DELETE FROM delivery_lifecycle WHERE id!='isolated'");
  store.close(); stores.delete(store);
  const next = open(file);
  expect(next.receipts.confirm(claim)).toBe(true);
  expect(next.receipts.lifecycle.unobserved()).toEqual([{ sessionId: 's', attempt: 'new', ids: [resultId] }]);
  next.receipts.lifecycle.observe('s', [resultId]);
  expect(next.receipts.lifecycle.state('s', resultId)).toBe('delivered');
});

it('换段或换绑定后原尝试不参与恢复和输出确认，新尝试独立', () => {
  const store = open(), { lifecycle } = store.receipts;
  db(store).exec("INSERT INTO binding_epochs VALUES ('s','original')");
  expect(store.receipts.confirm(reserve(store, [input('a')]))).toBe(true);
  db(store).exec("UPDATE binding_epochs SET token='changed' WHERE s='s'");
  expect(lifecycle.unobserved()).toEqual([]);
  const b = reserve(store, [input('b')], 's', 't2');
  lifecycle.isolate('s');
  expect(store.receipts.confirm(b)).toBe(true);
  expect(store.receipts.confirm(reserve(store, [input('c')], 's', 't3'))).toBe(true);
  expect(lifecycle.unobserved()).toEqual([{ sessionId: 's', attempt: 't3', ids: ['c'] }]);
  lifecycle.observe('s', ['a', 'b', 'c']);
  expect(lifecycle.state('s', 'a')).toBe('pending');
  expect(lifecycle.state('s', 'b')).toBe('pending');
  expect(lifecycle.state('s', 'c')).toBe('completed');
});
