import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Store } from '../../engine/runtime/store.js';
import { ContextUpdates, type ContextUpdateRequest } from './updateContext.js';

const stores = new Set<Store>();
afterEach(() => { for (const store of stores) store.close(); stores.clear(); });
const request: ContextUpdateRequest = { type: 'update-context', sessionId: 's', strategy: 'rebuild', reason: 'manual' };
function setup(memory = false) {
  const cwd = process.env.COSYEE_HOME!;
  const file = memory ? ':memory:' : join(cwd, `${randomUUID()}.sqlite`);
  const store = new Store(file);
  stores.add(store);
  const updates = new ContextUpdates(store);
  store.save({ sessionId: 's', kind: 'chat', cwd, model: 'one', effort: 'medium', revision: 0,
    createdAt: 1, lastActiveAt: 1, account: { machine: 'local', type: 'codex', accountId: 'a' }, native: { kind: 'codex', id: 'original' } });
  store.enqueue('s', { messageId: 'm', mode: 'queue', content: [{ type: 'text', text: '保留' }], at: 2,
    state: 'held', heldReason: 'restart', meta: { config: { model: 'one', effort: 'medium', permissionMode: 'plan' } } });
  const ports: Parameters<ContextUpdates['run']>[1] = {
    targets: {
      accounts: { resolveMovedToResult: key => ({ ok: true, record: { ...key, generation: 1, place: 'host', dir: null,
        label: '', createdAt: 1, position: 1, removedAt: null, disabled: false, shown: true } }) },
      status: () => ({ loggedIn: true, bindable: true, loggingIn: false }), occupation: () => 'idle',
      routeOf: () => ({ place: 'host' }), vmStatus: () => null,
      models: () => ['one', 'two'].map(id => ({ id, efforts: ['medium'] })),
    },
    compact: vi.fn(async () => {}), safePoint: async () => {}, release: async () => {},
    describe: async () => { throw new Error('额度不足'); }, probe: async target => ({ ...target, native: 'temporary' }),
    brief: () => ({ groups: [{ conversationId: 'D1', role: '开发', tasks: [{ toolUseId: 'T1', description: '任务', status: 'running' }] }], unreadResults: [] }),
  };
  return { store, updates, ports, file };
}

it('可选补记挂起只等十五秒，超时仍试开并提交一次', async () => {
  const { updates, ports } = setup();
  vi.useFakeTimers();
  try {
    ports.describe = vi.fn(() => new Promise<string>(() => {}));
    const probe = vi.fn(ports.probe);
    const result = updates.run(request, { ...ports, probe });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(probe).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(ports.describe).toHaveBeenCalledTimes(1);
    await expect(result).resolves.toMatchObject({ strategyUsed: 'rebuild', segmentIndex: 1 });
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it.each([undefined, { accountId: 'b' }, { model: 'two' }])('同号重建 %j 无摘要也新开段，重启不重复换代', async target => {
  const { store, updates, ports, file } = setup();
  const before = store.bindingEpoch('s');
  await expect(updates.run({ ...request, target }, ports)).resolves.toEqual({ sessionId: 's', segmentIndex: 1, epoch: 1,
    strategyUsed: 'rebuild', delegatesRechecked: { runningIds: ['D1'], unreadResultIds: [] } });
  const epoch = store.bindingEpoch('s');
  expect(epoch).not.toBe(before);
  store.close(); stores.delete(store);
  const reopened = new Store(file); stores.add(reopened);
  const next = new ContextUpdates(reopened);
  expect(next.recover()).toMatchObject([{ phase: 'committed', injection: { seq: 1, state: 'pending' } }]);
  expect(next.segments.list(['s'])).toMatchObject([{ seq: 0, native: 'original' }, { seq: 1, native: null }]);
  expect(reopened.bindingEpoch('s')).toBe(epoch);
  expect(reopened.get('s')?.native).toBeUndefined();
  expect(reopened.pending('s')).toMatchObject([{ messageId: 'm', state: 'held', heldReason: 'restart', epoch,
    accountId: target?.accountId ?? 'a', meta: { config: { model: target?.model ?? 'one', permissionMode: 'plan' } } }]);
  expect(() => next.checkAnchor('s', 'fork')).toThrow(/empty-segment/);
  const key = next.segments.active('s')!.requestId;
  next.configured('s', key);
  const row = reopened.get('s')!;
  expect(next.fresh('s')).toBe(true);
  const bind = (id: string) => reopened.save({ ...row, native: { kind: 'codex', id } }, row, 'nativeStart');
  expect(() => bind('temporary')).toThrow(/试开/);
  expect(reopened.get('s')?.native).toBeUndefined();
  expect(bind('official')).toBe(true);
  expect(next.fresh('s')).toBe(false);
  expect(next.journal.find('s', key)).toMatchObject({ phase: 'done', injection: { state: 'pending' } });
  reopened.start('s', { startedBy: 'message', turnId: 'first', messageIds: ['m'], startedAt: 4 });
  expect(next.segments.active('s')).toMatchObject({ firstTurn: 'first', native: 'official' });
  expect(next.recover()).toEqual([]);
});

it.each([
  ['未提供本次暂停轮', undefined, 'old'],
  ['提交前换轮', 'paused', 'new'],
  ['提交前暂停轮消失', 'paused', undefined],
] as const)('安全点：%s 不得结算', async (_, proof, actual) => {
  const { store, updates, ports } = setup();
  const before = store.bindingEpoch('s');
  if (actual) store.start('s', { startedBy: 'message', turnId: actual, messageIds: [], startedAt: 2 });
  if (proof) ports.safePoint = async () => ({ pausedTurnId: proof });
  await expect(updates.run(request, ports)).rejects.toThrow(/未决投递/);
  expect(store.inflightTurnId('s')).toBe(actual);
  expect(store.bindingEpoch('s')).toBe(before);
  expect(updates.segments.list(['s'])).toEqual([]);
});

it('安全点：只结算本会话的暂停轮，重启不复活', async () => {
  const { store, updates, ports, file } = setup();
  for (const id of ['s', 'other']) store.start(id, { startedBy: 'message', turnId: 'paused', messageIds: [], startedAt: 2 });
  ports.safePoint = async () => ({ pausedTurnId: 'paused' });
  await expect(updates.run(request, ports)).resolves.toMatchObject({ segmentIndex: 1 });
  store.close(); stores.delete(store);
  const reopened = new Store(file); stores.add(reopened);
  expect(reopened.inflightTurnId('s')).toBeUndefined();
  expect(reopened.inflightTurnId('other')).toBe('paused');
});

it('队列写入失败时回滚段、绑定、恢复令牌和代次', async () => {
  const { store, updates, ports } = setup();
  const epoch = store.bindingEpoch('s');
  store.start('s', { startedBy: 'message', turnId: 'paused', messageIds: [], startedAt: 2 });
  ports.safePoint = async () => ({ pausedTurnId: 'paused' });
  store.attach(db => db.exec("CREATE TRIGGER fail_queue BEFORE UPDATE ON inputs BEGIN SELECT RAISE(ABORT,'queue'); END"));
  await expect(updates.run(request, ports)).rejects.toThrow(/queue/);
  expect(store.inflightTurnId('s')).toBe('paused');
  expect(store.bindingEpoch('s')).toBe(epoch);
  expect(store.get('s')?.native?.id).toBe('original');
  expect(updates.segments.list(['s'])).toEqual([]);
  expect(updates.journal.unfinished()).toEqual([]);
});

it('首轮正式编号未回报时按真实回执预留，未送释放，重启后未知重发只消费一次', async () => {
  const { store, updates, ports, file } = setup();
  await expect(updates.run(request, ports)).resolves.toMatchObject({ segmentIndex: 1 });
  const key = updates.segments.active('s')!.requestId;
  updates.configured('s', key);
  const held = store.pending('s')[0]!;
  const message = { ...held, state: 'pending' as const, heldReason: undefined };
  expect(store.updatePending('s', held, message)).toBe(true);
  expect(store.segmentHooks!.reserve('s', message)).toBe(false);
  const first = store.receipts.reserve('s', 'first', [message]);
  if (!first) throw new Error('预留失败');
  expect(store.segmentHooks!.reserve('s', { ...message, source: 'system' })).toBe(false);
  expect(store.segmentHooks!.reserve('s', message)).toBe(true);
  expect(store.receipts.release(first)).toBe(true);
  expect(updates.journal.find('s', key)?.injection?.state).toBe('pending');
  const binding = JSON.stringify([JSON.stringify(['local', 'codex', 'a']), store.get('s')!.cwd]);
  expect(store.receipts.reserve('s', 'second', [message], 'prompt', { binding })).toBeTruthy();
  expect(store.segmentHooks!.reserve('s', message)).toBe(true);
  store.close(); stores.delete(store);
  const reopened = new Store(file); stores.add(reopened);
  const next = new ContextUpdates(reopened);
  next.recover();
  const retry = reopened.receipts.resolve('s', 'second', 'resend');
  if (!retry) throw new Error('重发失败');
  const claim = reopened.receipts.reserve('s', 'third', retry);
  if (!claim) throw new Error('重发占用失败');
  // 无新标记的旧系统头只允许复用同一重发编号的预留。
  expect(reopened.segmentHooks!.reserve('s', { ...retry[0]!, source: 'system' })).toBe(true);
  expect(reopened.receipts.confirm(claim)).toBe(true);
  expect(next.journal.find('s', key)).toMatchObject({ phase: 'configuring', injection: { state: 'consumed' } });
});

it('旧段未知重试头换号重发后跨段排队，不抢新段首个可控输入的恢复令牌', async () => {
  const { store, updates, ports } = setup(true);
  await updates.run(request, ports);
  updates.configured('s', updates.segments.active('s')!.requestId);
  const row = store.get('s')!;
  expect(store.save({ ...row, native: { kind: 'codex', id: 'official' } }, row, 'nativeStart')).toBe(true);
  const binding = JSON.stringify([JSON.stringify(['local', 'codex', 'a']), row.cwd]);
  const retryHeadEpoch = store.bindingEpoch('s');
  const head = { messageId: 'head', source: 'system' as const, mode: 'queue' as const, at: 3,
    content: [{ type: 'text' as const, text: '重试' }], meta: { retryHead: true, retryHeadEpoch } };
  expect(store.receipts.reserve('s', 'old', [head], 'prompt', { binding, origin: { kind: 'system' } })).toBeTruthy();
  expect(store.segmentHooks!.reserve('s', head)).toBe(true);
  const resent = store.receipts.resolve('s', 'old', 'resend');
  if (!resent) throw new Error('未知重发失败');
  expect(resent[0]!.messageId).not.toBe(head.messageId);
  await expect(updates.run(request, ports)).resolves.toMatchObject({ segmentIndex: 2 });
  const key = updates.segments.active('s')!.requestId;
  updates.configured('s', key);
  const token = () => updates.journal.find('s', key)?.injection;
  const [old, held] = store.pending('s');
  expect(store.bindingEpoch('s')).not.toBe(retryHeadEpoch);
  expect(old).toMatchObject({ messageId: resent[0]!.messageId, meta: head.meta, epoch: store.bindingEpoch('s') });
  const claim = store.receipts.reserve('s', 'migrated', [old!]);
  if (!claim) throw new Error('迁移重发占用失败');
  expect(store.segmentHooks!.reserve('s', old!)).toBe(false);
  expect(store.receipts.confirm(claim)).toBe(true);
  expect(token()).toMatchObject({ state: 'pending', seq: 2 });
  const user = { ...held!, state: 'pending' as const, heldReason: undefined };
  expect(store.updatePending('s', held!, user)).toBe(true);
  const next = store.receipts.reserve('s', 'new', [user]);
  if (!next) throw new Error('首轮占用失败');
  expect(store.segmentHooks!.reserve('s', user)).toBe(true);
  expect(token()).toMatchObject({ state: 'reserved', messageId: 'm' });
  expect(store.receipts.confirm(next)).toBe(true);
  expect(token()?.state).toBe('consumed');
});

it('原生压缩不试开不换代', async () => {
  const { store, updates, ports } = setup();
  const epoch = store.bindingEpoch('s');
  ports.probe = vi.fn();
  await updates.run({ ...request, strategy: 'native-compact' }, ports);
  expect(ports.compact).toHaveBeenCalledWith('s');
  expect(ports.probe).not.toHaveBeenCalled();
  expect(store.bindingEpoch('s')).toBe(epoch);
  expect(updates.segments.active('s')).toBeNull();
});
