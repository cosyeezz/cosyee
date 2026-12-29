import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { FakeCli } from '../../engine/adapters/acp/fake.js';
import type { ApplicationContext } from '../../engine/host/application.js';
import { registerTestMailbox } from '../../engine/testing/mainMailbox.js';
import { testDual } from '../../engine/testing/testDual.js';
import { Store } from '../../engine/runtime/store.js';
import { ContextUpdates, type ContextUpdateRequest } from './updateContext.js';

const stores = new Set<Store>();
afterEach(() => { for (const store of stores) store.close(); stores.clear(); });
const request: ContextUpdateRequest = { type: 'update-context', sessionId: 's', strategy: 'rebuild', reason: 'manual' };
function setup(memory = false, queued = true) {
  const cwd = process.env.COSYEE_HOME!;
  const file = memory ? ':memory:' : join(cwd, `${randomUUID()}.sqlite`);
  const store = new Store(file);
  stores.add(store);
  const updates = new ContextUpdates(store);
  store.save({ sessionId: 's', kind: 'chat', cwd, model: 'one', effort: 'medium', revision: 0,
    createdAt: 1, lastActiveAt: 1, account: { machine: 'local', type: 'codex', accountId: 'a' }, native: { kind: 'codex', id: 'original' } });
  if (queued) store.enqueue('s', { messageId: 'm', mode: 'queue', content: [{ type: 'text', text: '保留' }], at: 2,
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
    authorizationVersion: () => 'fixture-v1',
    probe: async target => ({ engine: target.engine, accountId: target.accountId, place: target.place, native: 'temporary',
      identity: { source: 'engine', accountId: target.accountId, authorizationVersion: 'fixture-v1' },
      actual: { source: 'rpc', model: target.model, effort: 'medium' } }),
    brief: () => ({ groups: [{ conversationId: 'D1', role: '开发', tasks: [{ toolUseId: 'T1', description: '任务', status: 'running' }] }], unreadResults: [] }),
  };
  return { store, updates, ports, file };
}

it('同号重建不调用旧模型补记，安全点后无需推进时钟即试开并提交', async () => {
  const { updates, ports } = setup();
  vi.useFakeTimers();
  try {
    const describe = vi.fn(() => new Promise<string>(() => {}));
    const probe = vi.fn(ports.probe);
    const trapped = { ...ports, describe, probe };
    const result = updates.run(request, trapped);
    await Promise.resolve();
    expect(describe).not.toHaveBeenCalled();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await expect(result).resolves.toMatchObject({ strategyUsed: 'rebuild', segmentIndex: 1 });
    expect(describe).not.toHaveBeenCalled();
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

// 仅验证已有协调器单测夹具提交后的持久状态。真实试开缺账号证明仍须拒绝，不能拿此例验收授权。
it('Pi 同号重建后重启：仅 high 的目录接受未指定，信箱首件正式开段且不发强度命令', async () => {
  const { store, file, updates, ports } = setup();
  const model = 'test/two';
  const models = () => [{ id: model, label: 'Two', efforts: ['high'], defaultEffort: 'high' }];
  ports.targets.models = models;
  const target = { engine: 'pi', accountId: 'a', model } as const;
  await expect(updates.run({ ...request, target }, { ...ports, probe: async choice => ({
    ...await ports.probe(choice), actual: { source: 'rpc', model: 'test/two', effort: null },
  }) })).resolves.toMatchObject({ segmentIndex: 1 });
  const cwd = store.get('s')!.cwd;
  const epoch = store.bindingEpoch('s');
  store.close(); stores.delete(store);

  const fake = new FakeCli('pi');
  const create = fake.adapter.createDriver.bind(fake.adapter);
  vi.spyOn(fake.adapter, 'createDriver').mockImplementation(() => create(fake.ctx));
  fake.intercept = (m, child) => {
    // FakeCli 只实现 RPC；模拟它在正式首轮发布文件，重开仍须通过 published 和原生号检查。
    if (m.type === 'prompt') writeFileSync(child.arg('--session')!, '{"type":"session"}\n', { flag: 'wx' });
    if (m.type !== 'get_available_thinking_levels') return false;
    child.reply(m, { levels: ['high'] });
    return true;
  };
  const dual = testDual({ database: file, piAdapter: fake.adapter, models: async () => models() });
  try {
    const runtime = dual.local;
    const segment = runtime.updates.segments.active('s')!;
    expect(segment).toMatchObject({ seq: 1, native: null });
    expect(runtime.store.bindingEpoch('s')).toBe(epoch);
    const intent = runtime.updates.journal.find('s', segment.requestId)!;
    expect(intent.phase).toBe('committed');
    const config = { engine: 'pi', model: intent.target.model, effort: intent.target.effort } as const;
    expect(config.effort).toBe('default');
    expect(runtime.store.pending('s')).toMatchObject([{ messageId: 'm', epoch, meta: { config } }]);
    runtime.updates.configured('s', intent.requestId);
    const failed = vi.fn();
    const context: ApplicationContext = {
      engine: 'pi', accountId: 'a', onNativeId: vi.fn(), deny: () => [], onDelivery: vi.fn(), onSendFailed: failed,
      init: { sessionId: 's', cwd, isNew: false, account: { id: 'a', dir: fake.home }, config,
        hooks: { onStatus() {}, onExit() {}, onSettings() {}, onTurnEnd() {}, onEvent() {} },
      } as unknown as ApplicationContext['init'],
    };
    const box = registerTestMailbox(dual, fake.root, context, true);
    await box.start();
    await runtime.mailbox.release('s', 'restart');
    await vi.waitFor(() => expect(runtime.store.lastTurn('s')).toMatchObject({ messageIds: ['m'] }), { timeout: 5000 });
    expect(failed).not.toHaveBeenCalled();
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.model).toBe(model);
    expect(JSON.stringify(fake.requests[0]?.messages)).toContain('保留');
    expect(fake.child.input.some(m => m.type === 'set_thinking_level')).toBe(false);
    expect(runtime.store.pending('s')).toEqual([]);
    const active = runtime.updates.segments.active('s')!;
    expect(active.native).toBeTruthy();
    expect(active.native).not.toBe(intent.proof?.native);
    expect(active.firstTurn).toBe(runtime.store.lastTurn('s')!.turnId);
    expect(runtime.updates.journal.find('s', segment.requestId)?.injection?.state).toBe('consumed');
    await dual.dispose();
    const resumed = testDual({ database: file, piAdapter: fake.adapter, models: async () => models() });
    try {
      const local = resumed.local;
      const row = local.store.get('s')!;
      expect(row.native?.id).toBe(active.native);
      expect(local.updates.fresh('s')).toBe(false);
      const session = await local.open({ ...context, nativeId: row.native!.id });
      await session.warm();
      expect(fake.child.arg('--session')).toBe(join(fake.home, 'sessions', row.native!.id));
      expect(fake.child.input.some(m => m.type === 'set_thinking_level')).toBe(false);
      expect(fake.requests).toHaveLength(1);
      expect(local.store.pending('s')).toEqual([]);
      expect(local.updates.segments.active('s')).toEqual(active);
    } finally { await resumed.dispose(); }
  } finally {
    try { await dual.dispose(); } finally { fake.cleanup(); }
  }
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

it.each([
  { source: 'unknown' },
  { source: 'rpc', model: null, effort: 'medium' },
  { source: 'rpc', model: 'two', effort: 'medium' },
  { source: 'rpc', model: 'one', effort: null },
  { source: 'rpc', model: 'one', effort: 'high' },
] as const)('试开未证实显式配置 %j：不释放、不改绑定或排队原件', async actual => {
  const { store, updates, ports } = setup(true);
  const row = store.get('s'), epoch = store.bindingEpoch('s'), pending = store.pending('s');
  const release = vi.fn(async () => {});
  await expect(updates.run({ ...request, target: { effort: 'medium' } }, { ...ports, release, probe: async () => ({
    engine: 'codex', accountId: 'a', place: 'host', native: 'temporary', actual,
  }) })).rejects.toThrow(/试开未证实/);
  expect(release).not.toHaveBeenCalled();
  expect(store.get('s')).toEqual(row);
  expect(store.bindingEpoch('s')).toBe(epoch);
  expect(store.pending('s')).toEqual(pending);
  expect(updates.segments.list(['s'])).toEqual([]);
  expect(updates.journal.unfinished()).toEqual([]);
});

const piTarget = { engine: 'pi', accountId: 'b', model: 'two' } as const;

it.each([undefined, 'default'] as const)('Pi 同号重建 %s：目录只有 high，未指定强度仍可提交', async effort => {
  const { store, updates, ports } = setup(true);
  ports.targets.models = () => [{ id: 'two', efforts: ['high'], defaultEffort: 'high' }];
  const probe = vi.fn<typeof ports.probe>(async () => ({
    engine: 'pi', accountId: 'b', place: 'host', native: 'trial-pi',
    identity: { source: 'engine', accountId: 'b', authorizationVersion: 'fixture-v1' },
    actual: { source: 'rpc', model: 'two', effort: null },
  }));
  await expect(updates.run({ ...request, target: { ...piTarget, effort } }, { ...ports, probe }))
    .resolves.toMatchObject({ segmentIndex: 1 });
  expect(probe.mock.calls[0]?.[0].effort).toBe('default');
  expect(store.get('s')).toMatchObject({ model: 'two', effort: 'default' });
  expect(store.pending('s')).toMatchObject([{ meta: { config: { effort: 'default' } } }]);
});

it.each(['none', 'low'])('Pi 同号重建显式 %s 不在目录时不进入安全点', async effort => {
  const { updates, ports } = setup(true);
  const safePoint = vi.fn(ports.safePoint);
  await expect(updates.run({ ...request, target: { ...piTarget, effort } }, { ...ports, safePoint }))
    .rejects.toThrow('effort-invalid');
  expect(safePoint).not.toHaveBeenCalled();
});

it.each(['none', 'high'])('Pi 同号重建显式 %s 在目录但无回读时不放行', async effort => {
  const { updates, ports } = setup(true);
  ports.targets.models = () => [{ id: 'two', efforts: ['none', 'high'] }];
  const release = vi.fn(ports.release);
  await expect(updates.run({ ...request, target: { ...piTarget, effort } }, { ...ports, release, probe: async target => ({
    ...await ports.probe(target), actual: { source: 'rpc', model: 'two', effort: null },
  }) })).rejects.toThrow('试开未证实目标强度');
  expect(release).not.toHaveBeenCalled();
});

it('Pi 同号重建未指定强度仍拒绝未知身份，保留旧绑定和队列', async () => {
  const { store, updates, ports } = setup(true);
  const release = vi.fn(ports.release), row = store.get('s'), pending = store.pending('s');
  await expect(updates.run({ ...request, target: piTarget }, { ...ports, release, probe: async () => ({
    engine: 'pi', place: 'host', native: 'trial-pi', identity: { source: 'unknown' },
    actual: { source: 'rpc', model: 'two', effort: null },
  }) })).rejects.toThrow('试开未证实账号或授权版本');
  expect(release).not.toHaveBeenCalled();
  expect(store.get('s')).toEqual(row);
  expect(store.pending('s')).toEqual(pending);
});

it('省略强度不继承来源 medium，也不要求引擎报告强度', async () => {
  const { updates, ports } = setup(true);
  const probe = vi.fn<typeof ports.probe>(async target => ({ ...await ports.probe(target),
    actual: { source: 'rpc', model: 'two', effort: null } }));
  await expect(updates.run({ ...request, target: { model: 'two' } }, { ...ports, probe })).resolves.toMatchObject({ segmentIndex: 1 });
  expect(probe.mock.calls[0]?.[0].effort).toBe('default');
});

it.each(['unknown', '账号', '授权', '撤销', '版本', '机器', '种类', '原生类型', '目录'])('试开期间%s变化或未知，释放前停止', async mode => {
  const { store, updates, ports } = setup(true);
  const release = vi.fn(async () => {});
  const pending = store.pending('s');
  let version = 'fixture-v1';
  await expect(updates.run(request, { ...ports, release, probe: async target => {
    const proof = await ports.probe(target);
    const row = store.get('s')!;
    if (mode === '版本') store.save({ ...row, revision: row.revision + 1 });
    if (mode === '机器') store.save({ ...row, account: { ...row.account, machine: 'other' } });
    if (mode === '种类') store.save({ ...row, kind: 'other' });
    if (mode === '原生类型') store.save({ ...row, native: { ...row.native!, kind: 'file' } });
    if (mode === '目录') ports.targets.models = () => [];
    if (mode === '撤销') version = 'fixture-v2';
    if (mode === 'unknown') return { ...proof, identity: { source: 'unknown' } };
    return { ...proof, identity: { source: 'engine', accountId: mode === '账号' ? 'other' : 'a',
      authorizationVersion: mode === '授权' ? 'other' : 'fixture-v1' } };
  }, authorizationVersion: () => version })).rejects.toThrow();
  expect(release).not.toHaveBeenCalled();
  expect(store.pending('s')).toEqual(pending);
  expect(updates.segments.list(['s'])).toEqual([]);
  expect(updates.journal.unfinished()).toEqual([]);
});

it('安全点后试开失败：不释放原实例，不核销暂停轮或改变暂扣原件', async () => {
  const { store, updates, ports } = setup();
  const epoch = store.bindingEpoch('s');
  const pending = store.pending('s');
  store.start('s', { startedBy: 'message', turnId: 'paused', messageIds: [], startedAt: 2 });
  ports.safePoint = async () => ({ pausedTurnId: 'paused' });
  ports.probe = async () => { throw new Error('试开不可用'); };
  ports.release = vi.fn(ports.release);
  await expect(updates.run(request, ports)).rejects.toThrow('试开不可用');
  expect(ports.release).not.toHaveBeenCalled();
  expect(store.inflightTurnId('s')).toBe('paused');
  expect(store.bindingEpoch('s')).toBe(epoch);
  expect(store.pending('s')).toEqual(pending);
  expect(updates.journal.unfinished()).toEqual([]);
});

it('释放期间重启接管：段事务内最终复验失败不得结算同号暂停轮', async () => {
  const { store, updates, ports } = setup();
  const epoch = store.bindingEpoch('s');
  const pending = store.pending('s');
  store.start('s', { startedBy: 'message', turnId: 'paused', messageIds: [], startedAt: 2 });
  ports.safePoint = async () => ({ pausedTurnId: 'paused' });
  let restart = false;
  ports.release = async () => { restart = true; };
  ports.checkDrain = () => {
    if (!restart) return;
    expect(store['depth']).toBeGreaterThan(0);
    throw new Error('服务正在重启');
  };
  await expect(updates.run(request, ports)).rejects.toThrow('服务正在重启');
  expect(store.inflightTurnId('s')).toBe('paused');
  expect(store.bindingEpoch('s')).toBe(epoch);
  expect(store.pending('s')).toEqual(pending);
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

it.each(['提交冲突', '暂停轮变化'])('阈值重建%s：重启后仍保留原队尾与实际在途轮', async mode => {
  const { store, updates, ports, file } = setup();
  store.enqueue('s', { ...store.pending('s')[0]!, messageId: 'tail', at: 3 });
  const pending = store.pending('s');
  expect(pending.map(item => item.messageId)).toEqual(['m', 'tail']);
  const start = (turnId: string) => store.start('s', { startedBy: 'message', turnId, messageIds: [], startedAt: 2 });
  start('paused');
  ports.safePoint = async () => ({ pausedTurnId: 'paused' });
  if (mode === '暂停轮变化') ports.release = async () => { start('replacement'); };
  else store.attach(db => db.exec("CREATE TRIGGER fail_tail BEFORE UPDATE ON inputs BEGIN SELECT RAISE(ABORT,'queue'); END"));
  await expect(updates.run({ ...request, reason: 'threshold' }, ports)).rejects.toThrow(/queue|未决投递/);
  store.close(); stores.delete(store);
  const reopened = new Store(file); stores.add(reopened);
  expect(new ContextUpdates(reopened).recover()).toEqual([]);
  expect(reopened.inflightTurnId('s')).toBe(mode === '暂停轮变化' ? 'replacement' : 'paused');
  expect(reopened.pending('s')).toEqual(pending);
  expect(reopened.get('s')?.native?.id).toBe('original');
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

// 用原协调器夹具完成提交和补号，只替换最后的 runner；不跳过 Manager 的锚点与配置校验。
it.each([
  ['已提交，目录命中', true, 'two', 'default', 'high', ''],
  ['已提交，目录未缓存', true, 'two', 'default', '', ''],
  ['目录中模型已下架', true, 'other', 'default', 'high', 'model 不合法'],
  ['显式 none', true, 'two', 'none', 'high', 'effort 不合法'],
  ['显式 high 可用', true, 'two', 'high', 'high', ''],
  ['显式 high 不可用', true, 'two', 'high', 'low', 'effort 不合法'],
  ['普通会话同样保存 default', false, 'two', 'default', 'high', 'effort 不合法'],
] as const)('Pi 无 runner 回退：%s', async (_, rebuilt, listed, effort, level, error) => {
  const { Manager } = await import('../../claude/manager.js');
  const { fakeMainHost } = await import('../../engine/testing/fakeMain.js');
  const { testSessionStore } = await import('../../engine/testing/testDual.js');
  const { store, updates, ports, file } = setup(false, false);
  const cwd = store.get('s')!.cwd;
  const native = { kind: 'file', id: 'official.jsonl' } as const;
  if (rebuilt) {
    ports.targets.models = () => [{ id: 'two', efforts: ['high'], defaultEffort: 'high' }];
    const probe = ports.probe;
    ports.probe = async choice => ({ ...await probe(choice), actual: { source: 'rpc', model: 'two', effort: null } });
    await expect(updates.run({ ...request, target: { engine: 'pi', accountId: 'b', model: 'two' } }, ports))
      .resolves.toMatchObject({ segmentIndex: 1 });
    const key = updates.segments.active('s')!.requestId;
    updates.configured('s', key);
    const row = store.get('s')!;
    expect(store.save({ ...row, native }, row, 'nativeStart')).toBe(true);
    expect(updates.journal.find('s', key)?.phase).toBe('done');
  } else {
    store.save({ ...store.get('s')!, native, model: 'two', effort: 'default',
      account: { machine: 'local', type: 'pi', accountId: 'b' } });
  }
  expect(store.get('s')).toMatchObject({ native, model: 'two', effort: 'default' });
  const first = { turnId: 'first', messageIds: ['anchor'], startedAt: 4, startedBy: 'message' as const };
  store.start('s', first);
  store.user(store.get('s')!, first.turnId, { messageId: 'anchor', mode: 'queue', at: 4,
    content: [{ type: 'text', text: 'first' }] }, 'start');
  store.end('s', first, { outcome: 'ok' }, 5);
  store.close(); stores.delete(store);
  const host = fakeMainHost({ database: file });
  const sessionStore = testSessionStore();
  sessionStore.bind('s', { engine: 'pi', accountId: 'b', nativeId: native.id });
  sessionStore.setConfig('s', { engine: 'pi', model: 'two', effort: 'default' });
  // 校验完整公开接口，覆盖 shutdown 触发的 runner 退出回调，不写状态文件。
  type Dots = import('../../claude/manager.js').ManagerOptions['dots'];
  const dots: Pick<Dots, keyof Dots> = {
    stateDir: cwd, inflightPath: join(cwd, 'inflight.json'),
    engineStatus: () => undefined, onChange: null, onRunningChange: null,
    setRunning: () => false, setBackground: () => false, setWaiting: () => false,
    setAttention: () => false, setStop: () => false, turnFinished: () => false,
    isRunning: () => false, hasBackground: () => false, hasAttention: () => false,
    viewed: () => false, markHandoffUnread: () => false, markUnread: () => {},
    markInflight: () => {}, clearInflight: () => {}, getInflight: () => null,
    allInflight: () => ({}), takeInflight: () => [], dot: () => null,
    indicators: (_id, phase = 'idle') => ({ phase, running: false, dot: null }),
  };
  const manager = new Manager({ dual: host.dual, sessionStore, deferRecover: true,
    engineAccount: () => ({ id: 'b', dir: cwd }),
    dots: dots as Dots,
    sessions: { locateSync: () => ({}) } as unknown as import('../../claude/manager.js').ManagerOptions['sessions'],
  });
  try {
    const saved = sessionStore.configOf('s')!;
    const lists = manager['modelLists'];
    lists.set('pi:other', [{ id: 'two', name: 'Two', efforts: ['low'] }]);
    if (level) lists.set('pi:b', [{ id: listed, name: listed, efforts: [level] }]);
    const snapshot = JSON.stringify([...lists]);
    if (level && listed === 'two') expect(() => manager.validateSessionConfig('s', saved)).toThrow('effort 不合法');
    expect(manager.runnerCount).toBe(0);
    const result = manager.rewindSession('s', cwd, 'anchor', { ...saved, effort });
    if (error) {
      await expect(result).rejects.toThrow(error);
      expect(host.runners).toHaveLength(0);
    } else {
      await expect(result).resolves.toMatchObject({ canRewind: true });
      expect(host.last('s').calls).toContain('rewind:anchor');
      expect(host.last('s').config.effort).toBe(effort);
    }
    expect(JSON.stringify([...lists])).toBe(snapshot);
  } finally { await manager.shutdown(0); }
});
