import { afterEach, beforeEach, expect, it } from 'vitest';
import { createVerifiedLetter, type LetterProofDeps } from './letterProof.js';
import { createRoleChannel, type RoleChannelDeps, type RoleRegistration } from './roleChannel.js';
import { createHubRoleTools } from './roleTools.js';
import { HubStore } from './store.js';

let store: HubStore;
beforeEach(() => { store = new HubStore(':memory:'); });
afterEach(() => store.close());
const signal = new AbortController().signal;
const args = { baseline: { goal: '修复显示', criteria: ['刷新后仍正确'], scope: ['列表'], simpleFix: true,
  singleModule: true, unchangedContract: true, rationale: '仅列表展示字段错误' } };

function setup() {
  const task = store.create({ id: 'new', actor: { role: 'user' }, fingerprint: 'new', at: 1 }, 'local', '显示错误');
  const letterId = store.letters(task.id)[0].id;
  store.mark(letterId, 'pending', 'unknown');
  store.mark(letterId, 'unknown', 'accepted');
  const ref = { sessionId: task.owners.analyst, accountId: 'account', turnId: 'turn', toolUseId: 'use', name: 'hub_baseline' };
  const original: RoleChannelDeps['original'] = { kind: 'owner', generation: Symbol(), authorizedMain: true,
    sessionId: ref.sessionId, accountId: ref.accountId, taskId: task.id, workspaceId: task.workspaceId,
    role: 'analyst', revision: task.revision };
  const entry: RoleRegistration = { ...original, ...ref, letterId, operationId: 'stable', callGeneration: Symbol() };
  let active: ReturnType<LetterProofDeps['execution']>;
  const execution = () => active;
  const verifiedLetter = createVerifiedLetter({ store, execution, currentTurn: () => ref,
    letterById: id => store.letters(task.id).find(letter => letter.id === id),
    entryAt: (id, revision) => store.history(id).find(item => item.revision === revision) });
  const token = Symbol();
  const workspaces = { workspaceAllowed: () => true, workspaceGrant: () => token };
  const tools = createHubRoleTools({ store, ...workspaces, verifiedLetter, now: () => 2, notify: () => {},
    readSnapshot: () => ({}), artifacts: { snapshot: () => undefined } });
  const deps: RoleChannelDeps = { store, workspaces, tools, original, current: () => entry, registration: () => entry,
    withLetter(origin, run) {
      active = origin;
      try { run(); } finally { active = undefined; }
    } };
  return { channel: createRoleChannel(deps), deps, entry, ref, execution };
}

it('工作空间重授使旧通道和已签发调用同时失效', async () => {
  const { deps, channel, ref } = setup();
  const call = channel.authorize(ref)!;
  const next = Symbol();
  deps.workspaces.workspaceGrant = () => next;
  expect(channel.definitions(ref.sessionId)).toEqual([]);
  expect(channel.authorize(ref)).toBeUndefined();
  expect((await call.execute(args, signal)).isError).toBe(true);
  expect(createRoleChannel(deps).authorize(ref)?.operationId).toBe('stable');
});

it('真实角色工具只在宿主原信作用域内落库；换版后旧授权和旧通道均失效', async () => {
  const { channel, ref, entry, execution, deps } = setup();
  expect(channel.definitions(ref.sessionId).map(spec => spec.name)).toContain(ref.name);
  const grant = channel.authorize(ref)!;
  expect(grant.operationId).toBe('stable');
  expect(await grant.execute(args, signal)).toEqual({ content: [{ type: 'text', text: JSON.stringify({
    status: 'recorded', taskId: entry.taskId, revision: 2 }) }] });
  expect(execution()).toBeUndefined();
  expect(store.letters(entry.taskId)[0].state).toBe('handled');
  expect((await grant.execute(args, signal)).isError).toBe(true);
  const fresh = { ...entry, revision: 2, operationId: 'next', callGeneration: Symbol(), letterId: null };
  deps.registration = deps.current = () => fresh;
  expect(channel.definitions(ref.sessionId)).toEqual([]);
  expect(channel.authorize(ref)).toBeUndefined();
  expect(createRoleChannel({ ...deps, original: fresh }).authorize(ref)?.operationId).toBe('next');
});

it('普通、子会话、错误账号、错回合和无登记的驱动引用均不能授权', () => {
  const { channel, deps, entry, ref } = setup();
  for (const patch of [{ accountId: 'other' }, { sessionId: 'child' }, { turnId: 'late' }, { toolUseId: 'other' }, { name: 'hub_propose' }]) {
    expect(channel.authorize({ ...ref, ...patch })).toBeUndefined();
  }
  for (const live of [undefined, { ...entry, kind: 'ordinary' as const }, { ...entry, authorizedMain: false }]) {
    deps.current = () => live;
    expect(channel.definitions(ref.sessionId)).toEqual([]);
    expect(channel.authorize(ref)).toBeUndefined();
  }
  deps.current = () => entry;
  deps.registration = () => undefined;
  expect(channel.authorize(ref)).toBeUndefined();
  deps.registration = () => ({ ...entry, name: 'hub_propose' });
  expect(channel.authorize({ ...ref, name: 'hub_propose' })).toBeUndefined();
});

it('执行时重新核对主回合、撤权、代次、操作和原信，取消不写', async () => {
  const { channel, deps, entry, ref } = setup();
  const grant = channel.authorize(ref)!;
  for (const patch of [{ generation: Symbol() }, { turnId: 'other' }, { accountId: 'other' }, { authorizedMain: false }]) {
    deps.current = () => ({ ...entry, ...patch });
    expect((await grant.execute(args, signal)).isError).toBe(true);
  }
  deps.current = () => entry;
  for (const patch of [{ operationId: 'other' }, { callGeneration: Symbol() }, { revision: 2 }, { letterId: null }]) {
    deps.registration = () => ({ ...entry, ...patch });
    expect((await grant.execute(args, signal)).isError).toBe(true);
  }
  deps.registration = () => entry;
  expect((await grant.execute(args, AbortSignal.abort())).isError).toBe(true);
  deps.workspaces.workspaceAllowed = () => false;
  expect((await grant.execute(args, signal)).isError).toBe(true);
  expect(store.history(entry.taskId)).toHaveLength(1);
});

it('参数不能指定原信；迟到回调不可执行，异常不外泄', async () => {
  const { channel, deps, ref, entry, execution } = setup();
  const grant = channel.authorize(ref)!;
  const failure = await grant.execute({ ...args, handledLetterId: entry.letterId }, signal);
  expect(failure.isError).toBe(true);
  expect(execution()).toBeUndefined();
  let late = () => {};
  const scope = deps.withLetter;
  deps.withLetter = (origin, run) => { late = () => scope(origin, run); };
  expect(await grant.execute(args, signal)).toEqual(failure);
  late();
  deps.withLetter = () => { throw new Error('private'); };
  expect(await grant.execute(args, signal)).toEqual(failure);
  deps.current = () => { throw new Error('private'); };
  expect(channel.definitions(ref.sessionId)).toEqual([]);
  expect(channel.authorize(ref)).toBeUndefined();
  expect(store.history(entry.taskId)).toHaveLength(1);
});
