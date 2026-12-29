import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Role } from './contract.js';
import { classifyOwnerSession, type SessionProof } from './ownerIdentity.js';
import { HubStore } from './store.js';
import { HubWorkspaces } from './workspace.js';

let store: HubStore;
beforeEach(() => { store = new HubStore(':memory:'); });
afterEach(() => store.close());
const denied = { kind: 'denied' };

function setup(role: Role = 'analyst') {
  const grant = { id: 'local', path: path.join(process.platform === 'win32' ? 'C:\\' : '/', 'project'), identity: Symbol() };
  const grants = [grant];
  const spaces = new HubWorkspaces({ list: () => ({ current: grant.path, list: [{ path: grant.path, name: '工程' }] }) }, {
    grants: () => grants, inspect: p => p === grant.path ? grant : undefined, registered: () => undefined,
  });
  const task = store.create({ id: 'new', fingerprint: 'new', actor: { role: 'user' }, at: 1 }, grant.id, '需求');
  const original = Object.freeze({ kind: 'owner', sessionId: task.owners[role], generation: Symbol(), role,
    taskId: task.id, workspaceId: task.workspaceId, revision: task.revision, authorizedMain: true } as const);
  const classify = (current: SessionProof | undefined) => classifyOwnerSession(store, spaces, original, current);
  return { task, original, classify, grants, spaces };
}

it.each(['analyst', 'architect'] as const)('按真实会话核准 %s，撤权后重新拒绝', role => {
  const { original, classify, grants } = setup(role);
  const result = classify({ ...original });
  expect(result).toEqual({ kind: 'owner', role, binding: { sessionId: original.sessionId, taskId: original.taskId,
    revision: original.revision, workspaceId: original.workspaceId, authorizedMain: true } });
  expect(result.kind === 'owner' && Object.isFrozen(result.binding)).toBe(true);
  grants.pop();
  expect(classify(original)).toEqual(denied);
});

it('只有原始和当前普通身份证明一致且就绪库查无归属才是普通会话', () => {
  const { original, spaces } = setup();
  const ordinary = { kind: 'ordinary', sessionId: 'normal', generation: Symbol() } as const;
  const disguised = { ...ordinary, sessionId: original.sessionId };
  expect(classifyOwnerSession(store, spaces, ordinary, ordinary)).toEqual({ kind: 'ordinary' });
  expect(classifyOwnerSession(store, spaces, disguised, disguised)).toEqual(denied);
  expect(classifyOwnerSession(store, spaces, undefined, ordinary)).toEqual(denied);
  expect(classifyOwnerSession(undefined, spaces, ordinary, ordinary)).toEqual(denied);
  expect(classifyOwnerSession({ bySession() { throw new Error('未就绪'); } }, spaces, ordinary, ordinary)).toEqual(denied);
  expect(classifyOwnerSession({ bySession: () => undefined }, spaces, original, original)).toEqual(denied);
});

it('不跟随新的会话、代次、任务或版本，也不以当前许可补原授权', () => {
  const { original, task, classify, spaces } = setup();
  expect(classify(undefined)).toEqual(denied);
  for (const patch of [{ generation: Symbol() }, { sessionId: task.owners.architect, role: 'architect' },
    { taskId: task.id + 1 }, { revision: task.revision + 1 }, { workspaceId: 'other' }, { authorizedMain: false }] as const) {
    const changed = { ...original, ...patch };
    expect(classify(changed)).toEqual(denied);
    expect(classifyOwnerSession(store, spaces, changed, original)).toEqual(denied);
  }
  expect(classifyOwnerSession(store, undefined, original, original)).toEqual(denied);
  expect(classifyOwnerSession(store, { workspaceAllowed() { throw new Error('失效'); } }, original, original)).toEqual(denied);
});

it.each(['analysis', 'merging', 'merged', 'abandoned'] as const)('库版本推进后拒绝旧绑定，重新授权仍核验阶段 %s', phase => {
  const { original, task, classify, spaces } = setup();
  const next = { ...task, revision: task.revision + 1, phase, updatedAt: 2 };
  store.commit({ id: 'next', fingerprint: 'next', actor: { role: 'user' }, at: 2 }, task.revision,
    { type: 'deliver' }, { task: next, notices: [] });
  expect(classify(original)).toEqual(denied);
  const fresh = { ...original, revision: next.revision };
  expect(classifyOwnerSession(store, spaces, fresh, fresh).kind).toBe(phase === 'analysis' ? 'owner' : 'denied');
});
