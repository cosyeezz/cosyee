import { expect, it } from 'vitest';
import { createCallRegistry, type CallRegistryDeps } from './callRegistry.js';

type Turn = NonNullable<ReturnType<CallRegistryDeps['current']>>;
type Main = NonNullable<ReturnType<CallRegistryDeps['mainCall']>>;
function setup(patch: Partial<Turn> = {}) {
  const turn: Turn = { kind: 'owner', authorizedMain: true, role: 'analyst', generation: Symbol(), sessionId: 'session',
    taskId: 1, revision: 2, workspaceId: 'local', accountId: 'account', turnId: 'turn', turnGeneration: Symbol(),
    messageIds: ['letter'], letterId: 'letter', ...patch };
  const { sessionId, accountId, turnId, generation, turnGeneration } = turn;
  const ref = { sessionId, accountId, turnId, toolUseId: 'use', name: 'hub_baseline' };
  const call: Main = { ...ref, generation, turnGeneration, instance: {}, source: 'main' };
  const deps: CallRegistryDeps = { current: () => turn, mainCall: () => call };
  return { ...createCallRegistry(deps), turn, ref, call, deps };
}

it('查询只读；缺正证、仅排除子代理、调用身份或开轮代次不符均不能登记', () => {
  const { deps, call, ref, registration, register } = setup();
  expect(registration(ref)).toBeUndefined();
  deps.mainCall = () => undefined;
  expect(register()).toBeUndefined();
  for (const patch of [{ source: undefined, subagent: false }, { source: 'child' }, { instance: undefined },
    { generation: Symbol() }, { turnGeneration: Symbol() }, { sessionId: 'child' }, { accountId: 'other' }, { turnId: 'old' }]) {
    deps.mainCall = () => ({ ...call, ...patch } as Main);
    expect(register()).toBeUndefined();
    expect(registration(ref)).toBeUndefined();
  }
});

it('开轮多信、串信、缺证和非主均拒绝；仅明确无信才登记 null', () => {
  for (const patch of [{ messageIds: ['letter', 'other'] }, { messageIds: ['other'] }, { messageIds: [] },
    { messageIds: undefined }, { letterId: undefined }, { letterId: null }, { authorizedMain: false }]) {
    expect(setup(patch).register()).toBeUndefined();
  }
  const empty = setup({ messageIds: [], letterId: null });
  empty.register();
  expect(empty.registration(empty.ref)?.letterId).toBeNull();
});

it('登记只取宿主快照，查询不能换工具、换号或串信，失证后不复活', () => {
  const { ref, register, registration, deps, turn } = setup();
  register();
  const entry = registration(ref)!;
  expect(Object.isFrozen(entry)).toBe(true);
  expect(entry.letterId).toBe('letter');
  for (const patch of [{ sessionId: 'x' }, { accountId: 'x' }, { turnId: 'x' }, { name: 'hub_ask' }, { toolUseId: 'x' }]) {
    expect(registration({ ...ref, ...patch })).toBeUndefined();
  }
  deps.current = () => ({ ...turn, messageIds: ['other'], letterId: 'other' });
  expect(registration(ref)).toBeUndefined();
  deps.current = () => turn;
  expect(registration(ref)).toBeUndefined();
});

it('同号重放换代不换操作号；迟到释放、旧实例、释放后换名均无效', () => {
  const { deps, call, ref, register, registration } = setup();
  const release = register()!;
  const first = registration(ref)!;
  const retry = { ...call, instance: {} };
  deps.mainCall = () => retry;
  expect(registration(ref)).toBeUndefined();
  const finish = register()!;
  release();
  const next = registration(ref)!;
  expect(next.operationId).toBe(first.operationId);
  expect(next.callGeneration).not.toBe(first.callGeneration);
  deps.mainCall = () => call;
  expect(register()).toBeUndefined();
  expect(registration(ref)).toBeUndefined();
  deps.mainCall = () => retry;
  finish();
  expect(registration(ref)).toBeUndefined();
  deps.mainCall = () => ({ ...call, name: 'hub_ask', instance: {} });
  expect(register()).toBeUndefined();
});

it('撤权、回合结束、账号或运行代次变化后永久关闭原表', () => {
  for (const patch of [undefined, { generation: Symbol() }, { turnGeneration: Symbol() }, { accountId: 'other' },
    { revision: 3 }, { role: 'architect' as const }, { turnId: 'next' }, { authorizedMain: false }]) {
    const { turn, deps, register, registration, ref } = setup();
    register();
    deps.current = () => patch && { ...turn, ...patch };
    expect(registration(ref)).toBeUndefined();
    deps.current = () => turn;
    expect(registration(ref)).toBeUndefined();
  }
});

it('重开由宿主重新证明，原四元组恢复原操作号，不继承登记或代次', () => {
  function replay(patch: Partial<Turn> = {}, toolUseId = 'use') {
    const { register, registration, close, ref, deps, call } = setup(patch);
    deps.mainCall = () => ({ ...call, toolUseId });
    const key = { ...ref, toolUseId };
    expect(registration(key)).toBeUndefined();
    register();
    const entry = registration(key)!;
    close();
    expect(registration(key)).toBeUndefined();
    expect(register()).toBeUndefined();
    return entry;
  }
  const first = replay();
  const next = replay();
  expect(next.operationId).toMatch(/^[0-9a-f]{64}$/);
  expect(next.operationId).toBe(first.operationId);
  expect(next.callGeneration).not.toBe(first.callGeneration);
  for (const other of [replay({ sessionId: 'x' }), replay({ accountId: 'x' }), replay({ turnId: 'x' }), replay({}, 'x')]) {
    expect(other.operationId).not.toBe(first.operationId);
  }
});

it('单回合保留的号有界，满表不挤掉原号', () => {
  const { deps, call, register } = setup();
  for (let i = 0; i < 1024; i++) {
    deps.mainCall = () => ({ ...call, toolUseId: String(i), instance: {} });
    register()!();
  }
  deps.mainCall = () => call;
  expect(register()).toBeUndefined();
  deps.mainCall = () => ({ ...call, toolUseId: '0', instance: {} });
  expect(register()).toBeTypeOf('function');
});
