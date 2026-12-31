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

function setup(role: 'architect' | 'analyst' = 'analyst', name = 'hub_baseline') {
  const task = store.create({ id: 'new', actor: { role: 'user' }, fingerprint: 'new', at: 1 }, 'local', '显示错误');
  const letterId = store.letters(task.id)[0].id;
  store.mark(letterId, 'pending', 'unknown');
  store.mark(letterId, 'unknown', 'accepted');
  const ref = { sessionId: task.owners[role], accountId: 'account', turnId: 'turn', toolUseId: 'use', name };
  const original: RoleChannelDeps['original'] = { kind: 'owner', generation: Symbol(), authorizedMain: true,
    sessionId: ref.sessionId, accountId: ref.accountId, taskId: task.id, workspaceId: task.workspaceId,
    role, revision: task.revision };
  const entry: RoleRegistration = { ...original, ...ref, letterId: role === 'analyst' ? letterId : null, operationId: 'stable', callGeneration: Symbol() };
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

const artifact = { ref: 'registered', digest: 'a'.repeat(64) };

it.each(['hub_commit', 'hub_design', 'hub_verify'])('项目工具仅授权已接端口的架构师：%s', name => {
  const { channel, deps, ref } = setup('architect', name);
  expect(channel.authorize(ref)).toBeUndefined();
  deps.project = async () => artifact;
  deps.evidence = async kind => ({ kind, artifact });
  const names = channel.definitions(ref.sessionId).map(spec => spec.name);
  expect(names).toContain(name);
  expect(names).not.toContain('hub_capture');
  expect(channel.authorize(ref)).toBeDefined();
  const analyst = setup('analyst', name);
  analyst.deps.project = deps.project;
  expect(analyst.channel.definitions(analyst.ref.sessionId).map(spec => spec.name)).not.toContain(name);
  expect(analyst.channel.authorize(analyst.ref)).toBeUndefined();
});

it('项目调用锁定原登记、原回合和端口，异步返回时重核授权并隐藏异常', async () => {
  const { channel, deps, ref, entry, execution } = setup('architect', 'hub_commit');
  let started = 0, live = () => false;
  const port = deps.project = async (request, abort, current) => {
    started++;
    live = current;
    expect(execution()?.turnId).toBe(ref.turnId);
    expect(abort).toBe(signal);
    expect(request).toEqual({ name: ref.name, args: {}, operationId: entry.operationId,
      sessionId: ref.sessionId, taskId: entry.taskId, revision: entry.revision });
    await Promise.resolve();
    expect(execution()).toBeUndefined();
    return artifact;
  };
  const call = channel.authorize(ref)!;
  expect(await call.execute({}, signal)).toEqual({ content: [{ type: 'text', text: JSON.stringify(artifact) }] });
  deps.project = async () => { throw new Error('private'); };
  expect((await call.execute({}, signal)).isError).toBe(true);
  expect(started).toBe(1);
  const error = await channel.authorize(ref)!.execute({}, signal);
  expect(error.isError).toBe(true);
  expect(JSON.stringify(error)).not.toContain('private');
  for (const revoke of [() => { deps.registration = () => ({ ...entry, callGeneration: Symbol() }); },
    () => { deps.current = () => ({ ...entry, turnId: 'other' }); }, () => { deps.project = undefined; },
    () => { deps.registration = () => ({ ...entry, letterId: 'other' }); }]) {
    deps.project = port;
    deps.current = deps.registration = () => entry;
    const pending = call.execute({}, signal);
    expect(live()).toBe(true);
    revoke();
    expect(live()).toBe(false);
    expect(await pending).toEqual(error);
  }
});

it.each(['architect', 'analyst'] as const)('无端口或非架构师不列出也不授权采集：%s', role => {
  const { channel, deps, ref } = setup(role, 'hub_capture');
  if (role === 'analyst') deps.evidence = async kind => ({ kind, artifact });
  expect(channel.definitions(ref.sessionId).map(spec => spec.name)).not.toContain(ref.name);
  expect(channel.authorize(ref)).toBeUndefined();
});

it('架构师在原信作用域内发起采集，异步等待不保留作用域，错误不泄露', async () => {
  const { channel, deps, ref, execution } = setup('architect', 'hub_capture');
  deps.evidence = async (kind, id, abort, current) => {
    expect(execution()?.operationId).toBe('stable');
    expect(id).toBe('stable');
    expect(abort).toBe(signal);
    expect(current()).toBe(true);
    await Promise.resolve();
    expect(execution()).toBeUndefined();
    return { kind, artifact };
  };
  expect(channel.definitions(ref.sessionId).map(spec => spec.name)).toContain(ref.name);
  expect(await channel.authorize(ref)!.execute({ kind: 'run' }, signal)).toEqual({
    content: [{ type: 'text', text: JSON.stringify({ kind: 'run', artifact }) }],
  });
  deps.evidence = async () => { throw new Error('private'); };
  const result = await channel.authorize(ref)!.execute({ kind: 'run' }, signal);
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toMatch(/private|artifact/);
});

it('原信作用域内错代次不启动；采集期间撤权、换登记、移除端口或取消不返回回执', async () => {
  const { channel, deps, ref, entry } = setup('architect', 'hub_capture');
  let started = 0;
  let current = () => false;
  deps.evidence = async (kind, _id, _signal, check) => {
    started++;
    current = check;
    return { kind, artifact };
  };
  const call = channel.authorize(ref)!;
  const scope = deps.withLetter;
  deps.withLetter = (origin, run) => scope(origin, () => {
    deps.registration = () => ({ ...entry, callGeneration: Symbol() });
    run();
  });
  expect((await call.execute({ kind: 'run' }, signal)).isError).toBe(true);
  expect(started).toBe(0);
  deps.withLetter = scope;
  const controller = new AbortController();
  const port = deps.evidence;
  for (const revoke of [() => { deps.registration = () => undefined; },
    () => { deps.current = () => ({ ...entry, generation: Symbol() }); },
    () => { deps.workspaces.workspaceAllowed = () => false; },
    () => { deps.evidence = undefined; }, () => controller.abort()]) {
    deps.registration = deps.current = () => entry;
    deps.workspaces.workspaceAllowed = () => true;
    deps.evidence = port;
    const pending = call.execute({ kind: 'run' }, controller.signal);
    expect(current()).toBe(true);
    revoke();
    expect(current()).toBe(false);
    expect((await pending).isError).toBe(true);
  }
  expect(started).toBe(5);
});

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
