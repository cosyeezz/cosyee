import { afterEach, beforeEach, expect, it } from 'vitest';
import { HubError } from './contract.js';
import { createVerifiedLetter, type LetterProofDeps } from './letterProof.js';
import { createLetterScope } from './letterScope.js';
import { createRoleChannel, type RoleRegistration } from './roleChannel.js';
import { createHubRoleTools } from './roleTools.js';
import { HubStore } from './store.js';

let store: HubStore;
beforeEach(() => { store = new HubStore(':memory:'); });
afterEach(() => store.close());

function setup() {
  const task = store.create({ id: 'new', actor: { role: 'user' }, fingerprint: 'new', at: 1 }, 'local', '显示错误');
  const letterId = store.letters(task.id)[0].id;
  store.mark(letterId, 'pending', 'unknown');
  store.mark(letterId, 'unknown', 'accepted');
  const ref = { sessionId: task.owners.analyst, accountId: 'account', turnId: 'turn', toolUseId: 'use', name: 'hub_baseline' };
  const entry: RoleRegistration = { ...ref, kind: 'owner', authorizedMain: true, generation: Symbol(), callGeneration: Symbol(),
    taskId: task.id, workspaceId: task.workspaceId, revision: task.revision, role: 'analyst', operationId: 'op', letterId };
  const host: { turn: ReturnType<LetterProofDeps['currentTurn']> } = { turn: ref };
  const scope = createLetterScope(() => host.turn);
  const verify = createVerifiedLetter({ store, ...scope, letterById: id => store.letterById(id),
    entryAt: (id, revision) => store.entryAt(id, revision) });
  return { host, scope, verify, entry, ref, letterId };
}

it('共用真实通道和校信端口，提交后仅原操作可在有效作用域内核回原信', async () => {
  const { scope, verify, entry, ref, letterId } = setup();
  const token = Symbol();
  const workspaces = { workspaceAllowed: () => true, workspaceGrant: () => token };
  const tools = createHubRoleTools({ store, ...workspaces, verifiedLetter: verify, now: () => 2, notify: () => {},
    readSnapshot: () => ({}), artifacts: { snapshot: () => undefined } });
  const channel = createRoleChannel({ store, workspaces, tools, original: entry, current: () => entry,
    registration: () => entry, withLetter: scope.withLetter });
  const grant = channel.authorize(ref)!;
  const baseline = { goal: '修复显示', criteria: ['刷新后仍正确'], scope: ['列表'], simpleFix: true,
    singleModule: true, unchangedContract: true, rationale: '仅列表展示字段错误' };
  expect((await grant.execute({ baseline }, new AbortController().signal)).isError).not.toBe(true);
  expect(scope.execution()).toBeUndefined();
  expect(store.letterById(letterId)?.state).toBe('handled');
  expect(store.entryAt(entry.taskId, 2)?.operation.handledLetterId).toBe(letterId);
  expect(() => verify(entry, 'analyst')).toThrow(HubError);
  scope.withLetter(entry, () => expect(verify(entry, 'analyst')).toBe(letterId));
  const other = { ...entry, operationId: 'other' };
  expect(() => scope.withLetter(other, () => verify(other, 'analyst'))).toThrow(HubError);
});

it('只暴露冻结的字段副本，重入被拒且实例彼此隔离', () => {
  const { scope, host, entry, verify, letterId } = setup();
  const other = createLetterScope(() => host.turn);
  const source = { ...entry };
  scope.withLetter(source, () => {
    source.operationId = 'changed';
    const copy = scope.execution();
    expect(copy).not.toBe(source);
    expect(Object.isFrozen(copy)).toBe(true);
    expect(copy).not.toHaveProperty('accountId');
    expect(scope.currentTurn()).not.toBe(host.turn);
    expect(Object.isFrozen(scope.currentTurn())).toBe(true);
    expect(() => scope.withLetter(entry, () => {})).toThrow(HubError);
    expect(other.execution()).toBeUndefined();
    other.withLetter({ ...entry, letterId: null }, () => {
      expect(other.execution()?.letterId).toBeNull();
      expect(verify(entry, 'analyst')).toBe(letterId);
    });
    expect(other.execution()).toBeUndefined();
  });
  expect(scope.execution()).toBeUndefined();
});

it('无授权、错会话、旧回合、缺登记均不调用；执行中撤权立即失效', () => {
  const { scope, host, ref, entry, verify } = setup();
  let count = 0;
  const run = () => { count++; };
  for (const turn of [undefined, { ...ref, sessionId: 'other' }, { ...ref, turnId: 'next' }]) {
    host.turn = turn;
    expect(() => scope.withLetter(entry, run)).toThrow(HubError);
  }
  host.turn = ref;
  for (const patch of [{ authorizedMain: false }, { operationId: ' ' }, { revision: 0 }, { taskId: -1 }, { letterId: '' }]) {
    expect(() => scope.withLetter({ ...entry, ...patch }, run)).toThrow(HubError);
  }
  const missing = { ...entry };
  Reflect.deleteProperty(missing, 'letterId');
  expect(() => scope.withLetter(missing, run)).toThrow(HubError);
  expect(count).toBe(0);
  scope.withLetter(entry, () => {
    host.turn = undefined;
    expect(() => verify(entry, 'analyst')).toThrow(HubError);
    host.turn = ref;
    expect(scope.execution()).toBeUndefined();
  });
});

it('回合查询时也禁止重入，回调异常后可重新进入，延后校验没有登记', async () => {
  const { scope, entry, ref, verify } = setup();
  const guarded = createLetterScope(() => {
    expect(() => guarded.withLetter(entry, () => {})).toThrow(HubError);
    return ref;
  });
  guarded.withLetter(entry, () => {});
  expect(() => scope.withLetter(entry, () => { throw new Error('中断'); })).toThrow('中断');
  expect(scope.execution()).toBeUndefined();
  let late: Promise<unknown> | undefined;
  scope.withLetter(entry, () => { late = Promise.resolve().then(() => verify(entry, 'analyst')); });
  await expect(late).rejects.toThrow(HubError);
  expect(() => scope.withLetter(entry, async () => { await Promise.resolve(); verify(entry, 'analyst'); })).toThrow(HubError);
  expect(scope.execution()).toBeUndefined();
});
