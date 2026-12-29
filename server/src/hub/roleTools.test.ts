import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHubRoleTools, type HubRoleDeps } from './roleTools.js';
import { HubStore } from './store.js';
import { canImplement, transition } from './rules.js';
import type { Command } from './contract.js';

let store: HubStore;
beforeEach(() => { store = new HubStore(':memory:'); });
afterEach(() => store.close());

const args = { baseline: { goal: '修复显示', criteria: ['刷新后仍正确'], scope: ['列表'], simpleFix: true,
  singleModule: true, unchangedContract: true, rationale: '仅列表展示字段错误' } };
function setup() {
  const task = store.create({ id: 'new', actor: { role: 'user' }, fingerprint: 'new', at: 1 }, 'local', '显示错误');
  const call = { authorizedMain: true, sessionId: task.owners.analyst, taskId: task.id, revision: task.revision, operationId: 'op' };
  const snapshot = vi.fn(() => undefined);
  const deps: HubRoleDeps = { store, workspaceAllowed: () => true, now: () => 2, notify: vi.fn(), readSnapshot: () => ({}),
    artifacts: { snapshot }, verifiedLetter: () => null };
  const tools = createHubRoleTools(deps);
  return { task, call, deps, snapshot, tools, architect: { ...call, sessionId: task.owners.architect } };
}

it('只向当前主负责人提供各自的逻辑定义，不暴露用户操作或宿主字段', () => {
  const { tools, call, architect } = setup();
  expect(tools.definitions(call).map(d => d.name)).toEqual(['hub_baseline', 'hub_ask', 'hub_expand', 'hub_review', 'hub_accept']);
  expect(tools.definitions(architect).map(d => d.name)).toEqual(['hub_ask', 'hub_expand', 'hub_propose', 'hub_submit']);
  expect(tools.definitions(call)[0].inputSchema).toMatchObject({ required: ['baseline'], additionalProperties: false,
    properties: { decisionChecks: { type: 'array', items: { required: ['key', 'reason', 'replacement'],
      additionalProperties: false, properties: { replacement: { type: ['string', 'null'] } } } } } });
  for (const patch of [{ authorizedMain: false }, { sessionId: 'child' }, { taskId: 2 }, { revision: 2 }]) {
    expect(tools.definitions({ ...call, ...patch })).toEqual([]);
    expect(() => tools.execute({ ...call, ...patch }, 'hub_baseline', args)).toThrow();
  }
  expect(() => tools.execute(architect, 'hub_baseline', args)).toThrow();
  for (const name of ['hub_intent', 'hub_supplement', 'hub_decide', 'hub_deliver']) {
    expect(() => tools.execute(call, name, {})).toThrow();
  }
  for (const key of ['type', 'role', 'sessionId', 'operationId', 'revision', 'taskId', 'handledLetterId']) {
    expect(() => tools.execute(call, 'hub_baseline', { ...args, [key]: 'fake' })).toThrow();
  }
  expect(() => tools.execute({ ...call, operationId: '' }, 'hub_baseline', args)).toThrow();
  expect(store.history(call.taskId)).toHaveLength(1);
});

function reanalysis() {
  const { tools, call, architect } = setup();
  const current = () => store.get(call.taskId)!;
  const binding = () => ({ ...call, revision: current().revision, operationId: `op-${current().revision}` });
  const user = (command: Command) => {
    const task = current();
    const actor = { role: 'user' } as const;
    const change = transition(task, actor, command, 3);
    store.commit({ id: `user-${task.revision}`, fingerprint: JSON.stringify(command), actor, at: 3 }, task.revision, command, change);
  };
  const ask = (kind: string) => {
    tools.execute(binding(), 'hub_ask', { decision: { kind, question: '是否保留历史？', options: [
      { id: 'yes', label: '保留', effect: '增加占用' }, { id: 'no', label: '不保留', effect: '无法回查' },
    ] } });
    return current().decisions.at(-1)!.key;
  };
  const old = ask('data');
  user({ type: 'decide', key: old, optionId: 'yes' });
  user({ type: 'supplement', text: '修改列表范围' });
  return { tools, current, binding, user, ask, old, architect };
}

it('旧卡失效，只允许分析员逐项复核；同类替代新卡不继承旧答，确认意图不代替用户决定', () => {
  const { tools, current, binding, user, ask, old, architect } = reanalysis();
  expect(current().decisions).toEqual([]);
  expect(() => user({ type: 'decide', key: old, optionId: 'no' })).toThrow();
  const wrong = ask('cost');
  const replacement = ask('data');
  const check = { key: old, reason: '仍需确定历史保留范围', replacement };
  const submit = (decisionChecks: unknown[]) => tools.execute(binding(), 'hub_baseline', { ...args, decisionChecks });
  expect(() => tools.execute(binding(), 'hub_baseline', args)).toThrow();
  expect(() => tools.execute({ ...binding(), sessionId: architect.sessionId }, 'hub_baseline',
    { ...args, decisionChecks: [check] })).toThrow();
  for (const checks of [[], [{ ...check, replacement: old }], [{ ...check, replacement: wrong }],
    [{ ...check, reason: ' ' }], [{ ...check, answer: 'yes' }], [{ key: old, reason: '无关' }]]) {
    expect(() => submit(checks)).toThrow();
  }
  submit([check]);
  expect(() => tools.execute(binding(), 'hub_baseline', args)).toThrow();
  submit([check]);
  user({ type: 'intent', key: current().intentKey! });
  user({ type: 'decide', key: wrong, optionId: 'yes' });
  const actor = { role: 'architect', sessionId: architect.sessionId } as const;
  expect(canImplement(current(), actor)).toBe(false);
  user({ type: 'decide', key: replacement, optionId: 'no' });
  expect(canImplement(current(), actor)).toBe(true);
});

it('连续补充累积待复核项，不可重复用新卡；不再适用逐项显式填 null，保留重放语义', () => {
  const { tools, binding, ask, old, user, current } = reanalysis();
  const second = ask('data');
  user({ type: 'supplement', text: '仅调整展示，不再变更历史' });
  const replacement = ask('data');
  const call = binding();
  const submit = (decisionChecks: unknown[]) => tools.execute(call, 'hub_baseline', { ...args, decisionChecks });
  const first = { key: old, reason: '不变更历史', replacement: null };
  const next = { ...first, key: second, reason: '仍要确认展示来源', replacement };
  expect(() => submit([first, first])).toThrow();
  expect(() => submit([{ ...first, replacement }, next])).toThrow();
  const receipt = submit([first, next]);
  expect(submit([first, next])).toEqual(receipt);
  expect(() => submit([{ ...first, reason: '改变依据' }, next])).toThrow();
  expect(current().phase).toBe('intent');
});

it('只结宿主核准的原信，原操作重放先于版本检查，不换信、不重复通知', () => {
  const { tools, call, deps } = setup();
  const [letter] = store.letters(call.taskId);
  deps.verifiedLetter = () => letter.id;
  expect(() => tools.execute(call, 'hub_baseline', args)).toThrow();
  store.mark(letter.id, 'pending', 'unknown');
  store.mark(letter.id, 'unknown', 'accepted');
  const result = tools.execute(call, 'hub_baseline', args);
  expect(result).toEqual({ status: 'recorded', taskId: call.taskId, revision: 2 });
  expect(store.letters(call.taskId)[0].state).toBe('handled');
  expect(tools.execute(call, 'hub_baseline', args)).toEqual(result);
  deps.verifiedLetter = () => null;
  expect(() => tools.execute(call, 'hub_baseline', args)).toThrow();
  expect(() => tools.execute({ ...call, operationId: 'new-op' }, 'hub_baseline', args)).toThrow();
  expect(deps.notify).toHaveBeenCalledTimes(1);
});

it('核查端口必需，原信未知不提交，不回传内部错误', () => {
  const { tools, deps, call } = setup();
  expect(() => createHubRoleTools({ ...deps, artifacts: undefined! })).toThrow();
  deps.verifiedLetter = () => { throw new Error('private'); };
  expect(() => tools.execute(call, 'hub_baseline', args)).toThrowError(expect.objectContaining({ status: 503,
    message: expect.not.stringContaining('private') }));
  expect(store.history(call.taskId)).toHaveLength(1);
});

it('可实施也不能凭模型自报的工件或通过日志交回', () => {
  const { task, architect, tools, snapshot } = setup();
  const build = { ...task, revision: 2, requirement: 1, phase: 'build' as const, baseline: args.baseline };
  store.commit({ id: 'intent', actor: { role: 'user' }, fingerprint: 'intent', at: 2 }, 1,
    { type: 'intent', key: 'fixture' }, { task: build, notices: [] });
  const call = { ...architect, revision: 2 };
  const artifact = { ref: 'record', digest: 'a'.repeat(64) };
  expect(() => tools.execute(call, 'hub_propose', { artifact, wiring: ['列表入口'] })).toThrow();
  expect(() => tools.execute(call, 'hub_submit', { delivery: {
    version: 1, requirement: 1, contract: 0, commit: 'c', base: 'b', summary: '已修复', risks: [], choices: [],
    evidence: [{ criterion: '刷新后仍正确', wiring: '列表入口', environment: '本机', method: '刷新', result: 'pass', log: artifact }],
  } })).toThrow();
  expect(snapshot).toHaveBeenCalledTimes(2);
  expect(store.get(task.id)).toEqual(build);
});

it('只向实施已获准且挂接委派端口的架构师公开四项，不开放普通工具', () => {
  const { tools, task, call, architect } = setup();
  const build = { ...task, revision: 2, requirement: 1, phase: 'build' as const, baseline: args.baseline };
  store.commit({ id: 'build', actor: { role: 'user' }, fingerprint: 'build', at: 2 }, 1,
    { type: 'fixture' }, { task: build, notices: [] });
  const names = (binding: typeof call, attached = true) => tools.definitions({ ...binding, revision: 2 }, attached)
    .map(t => t.name).filter(n => n.startsWith('delegate')).sort();
  expect(names(call)).toEqual([]);
  expect(names(architect, false)).toEqual([]);
  expect(names(architect)).toEqual(['delegate', 'delegate_result', 'delegate_send', 'delegate_stop']);
});
