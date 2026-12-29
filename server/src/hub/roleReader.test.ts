import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Actor, Command, Role } from './contract.js';
import { createRoleReader } from './roleReader.js';
import { transition } from './rules.js';
import { HubStore } from './store.js';

let store: HubStore;
beforeEach(() => { store = new HubStore(':memory:'); });
afterEach(() => store.close());

function setup() {
  let task = store.create({ actor: { role: 'user' }, id: 'private-create', fingerprint: 'private-create', at: 1 },
    'private-workspace', '原始要求');
  const workspaceAllowed = vi.fn((id: string) => id === 'private-workspace');
  const entryAt = vi.spyOn(store, 'entryAt');
  const token = Symbol();
  const workspaceGrant = vi.fn((): symbol => token);
  const reader = createRoleReader({ store, workspaceGrant, workspaceAllowed, entryAt: (id, revision) => store.entryAt(id, revision) });
  function binding(role: Role = 'analyst') {
    return { sessionId: task.owners[role], authorizedMain: true, taskId: task.id, revision: task.revision };
  }
  function apply(role: Actor['role'], command: Command) {
    const actor: Actor = role === 'user' ? { role } : { role, sessionId: task.owners[role] };
    const op = { actor, id: `private-op-${task.revision}`, fingerprint: `private-fp-${task.revision}`, at: 2 };
    task = store.commit(op, task.revision, command, transition(task, actor, command, op.at));
    return task;
  }
  function ask(n: number) {
    return apply('analyst', { type: 'ask', decision: { kind: 'data', question: `保留记录 ${n}？`, options: [
      { id: 'yes', label: '保留', effect: '增加占用' }, { id: 'no', label: '不保留', effect: '无法回查' },
    ] } });
  }
  return { reader, binding, workspaceGrant, workspaceAllowed, entryAt, ask, apply };
}

it('仅声明两个可省略的分页字段；默认八条，按返回偏移续页，不结已受理原信', () => {
  const { reader, binding, ask } = setup();
  expect(reader.spec).toMatchObject({ name: 'hub_context', category: 'read', inputSchema: {
    additionalProperties: false, required: [], properties: { offset: { default: 0 }, limit: { default: 8, maximum: 16 } },
  } });
  expect(Object.keys(reader.spec.inputSchema.properties as object)).toEqual(['offset', 'limit']);
  for (let n = 1; n <= 9; n++) ask(n);
  const bound = binding();
  const [letter] = store.letters(bound.taskId);
  store.mark(letter.id, 'pending', 'unknown');
  store.mark(letter.id, 'unknown', 'accepted');
  const first = reader.read(bound, {});
  expect(first.decisions).toHaveLength(8);
  expect(first.nextOffset).toEqual(expect.any(Number));
  expect(reader.read(bound, { offset: first.nextOffset })).toMatchObject({ nextOffset: null, decisions: [{ question: '保留记录 9？' }] });
  expect(reader.read(bound, { limit: 1 })).toMatchObject({ offset: 0, nextOffset: expect.any(Number) });
  expect(store.letters(bound.taskId)).toEqual([{ ...letter, state: 'accepted' }]);
  expect(store.get(bound.taskId)?.revision).toBe(bound.revision);
});

it('点查真实历史，旧答只给分析员；架构师空反馈页仍可续读，输出不含内部登记', () => {
  const { reader, binding, ask, apply, entryAt } = setup();
  const key = ask(1).decisions[0].key;
  apply('user', { type: 'decide', key, optionId: 'yes' });
  apply('user', { type: 'supplement', text: '调整范围' });
  const current = ask(2);
  const analyst = reader.read(binding(), {});
  expect(analyst).toMatchObject({ role: 'analyst', pendingChecks: [{ key, previous: { answer: 'yes' } }], decisions: current.decisions });
  expect(entryAt).toHaveBeenCalledWith(current.id, 3);
  entryAt.mockClear();
  const architect = reader.read(binding('architect'), { limit: 1 });
  expect(architect).toMatchObject({ role: 'architect', feedback: [], nextOffset: expect.any(Number) });
  expect(entryAt).toHaveBeenCalledTimes(1);
  expect(architect).not.toHaveProperty('pendingChecks');
  expect(architect).not.toHaveProperty('original');
  const output = JSON.stringify([analyst, architect]);
  for (const secret of ['private-', ...Object.values(current.owners), store.letters(current.id)[0].id]) {
    expect(output).not.toContain(secret);
  }
});

it('工作空间重授后拒绝旧页，重新读取首页签发可用游标', () => {
  const { reader, binding, ask, workspaceGrant } = setup();
  ask(1);
  ask(2);
  const bound = binding();
  const first = reader.read(bound, { limit: 1 });
  workspaceGrant.mockReturnValue(Symbol());
  expect(() => reader.read(bound, { offset: first.nextOffset })).toThrowError(expect.objectContaining({ status: 409 }));
  const fresh = reader.read(bound, { limit: 1 });
  expect(reader.read(bound, { offset: fresh.nextOffset }).offset).toBe(1);
});

it('拒绝越权、撤权、过期续页及错任务，不用最新版本替换原绑定', () => {
  const { reader, binding, ask, workspaceAllowed, entryAt } = setup();
  ask(1);
  ask(2);
  const bound = binding();
  const first = reader.read(bound, { limit: 1 });
  for (const patch of [{ authorizedMain: false }, { sessionId: 'child' }, { taskId: 99 }]) {
    expect(() => reader.read({ ...bound, ...patch }, {})).toThrowError(expect.objectContaining({ status: 403 }));
  }
  workspaceAllowed.mockReturnValueOnce(false);
  expect(() => reader.read(bound, { offset: first.nextOffset })).toThrowError(expect.objectContaining({ status: 403 }));
  ask(3);
  expect(() => reader.read(bound, { offset: first.nextOffset })).toThrowError(expect.objectContaining({ status: 409 }));
  expect(entryAt).not.toHaveBeenCalled();
});

it('畸形参数及自报身份不触发查询；存储故障不透传异常', () => {
  const { reader, binding } = setup();
  const lookup = vi.spyOn(store, 'bySession');
  for (const args of [undefined, null, [], '1', 1, Object.create({ offset: 1 }), { offset: -1 }, { offset: 0.5 },
    { offset: Number.MAX_SAFE_INTEGER + 1 }, { limit: null }, { limit: undefined }, { limit: 0 }, { limit: 17 },
    { limit: NaN }, { limit: '8' }, { get offset() { throw new Error('不应读取'); } },
    ...['authorizedMain', 'workspaceId', 'sessionId', 'taskId', 'revision', 'role', 'operationId', 'handledLetterId']
      .map(key => ({ offset: 0, [key]: 'fake' }))]) {
    expect(() => reader.read(binding(), args)).toThrowError(expect.objectContaining({ status: 400 }));
  }
  expect(lookup).not.toHaveBeenCalled();
  lookup.mockImplementationOnce(() => { throw new Error('private-failure'); });
  expect(() => reader.read(binding(), {})).toThrowError(expect.objectContaining({ status: 503,
    message: expect.not.stringContaining('private-') }));
});
