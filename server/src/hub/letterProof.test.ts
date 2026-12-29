import { afterEach, beforeEach, expect, it } from 'vitest';
import { HubApi } from './api.js';
import { HubError } from './contract.js';
import { transition } from './rules.js';
import { createVerifiedLetter, type LetterProofDeps } from './letterProof.js';
import { createHubRoleTools } from './roleTools.js';
import { HubStore } from './store.js';

let store: HubStore;
beforeEach(() => { store = new HubStore(':memory:'); });
afterEach(() => store.close());

function setup() {
  const task = store.create({ id: 'new', actor: { role: 'user' }, fingerprint: 'new', at: 1 }, 'local', '显示错误');
  const call = { authorizedMain: true, sessionId: task.owners.analyst, taskId: task.id, revision: task.revision, operationId: 'op' };
  const id = store.letters(task.id)[0].id;
  store.mark(id, 'pending', 'unknown');
  store.mark(id, 'unknown', 'accepted');
  const origin = { ...call, turnId: 'turn', letterId: id as string | null };
  const deps: LetterProofDeps = {
    store, execution: () => origin, currentTurn: () => ({ sessionId: call.sessionId, turnId: 'turn' }),
    letterById: key => store.letterById(key),
    entryAt: (key, version) => store.entryAt(key, version),
  };
  const verify = createVerifiedLetter(deps);
  const tools = createHubRoleTools({ store, now: () => 2, workspaceAllowed: () => true, notify: () => {},
    readSnapshot: () => ({}), artifacts: { snapshot: () => undefined }, verifiedLetter: verify });
  return { call, origin, deps, verify, tools, id };
}

it('仅以本次宿主登记证明确实无关联，忽略自报信号，缺证不降级', () => {
  const { call, origin, deps, verify, id } = setup();
  const forged = { ...call, letterId: 'other', turnId: 'other' };
  expect(verify(forged, 'analyst')).toBe(id);
  origin.letterId = null;
  expect(verify(forged, 'analyst')).toBeNull();
  Reflect.deleteProperty(origin, 'letterId');
  expect(() => verify(forged, 'analyst')).toThrow(HubError);
  deps.execution = () => undefined;
  expect(() => verify(call, 'analyst')).toThrow(HubError);
});

it('拒绝串会话、迟到回合、换操作或版本和非原负责人', () => {
  const { call, origin, deps, verify } = setup();
  for (const patch of [{ sessionId: 'other' }, { authorizedMain: false }, { taskId: 2 }, { revision: 2 }, { operationId: 'other' }]) {
    expect(() => verify({ ...call, ...patch }, 'analyst')).toThrow(HubError);
  }
  expect(() => verify(call, 'architect')).toThrow(HubError);
  for (const turn of [undefined, { sessionId: 'other', turnId: origin.turnId }, { sessionId: call.sessionId, turnId: 'next' }]) {
    deps.currentTurn = () => turn;
    expect(() => verify(call, 'analyst')).toThrow(HubError);
  }
});

function rounds() {
  const fixture = setup();
  const { call, origin, deps, tools } = fixture;
  const api = new HubApi({ store, transition, workspaceAllowed: () => true, now: () => 3, notify: () => {},
    readSnapshot: () => ({ revision: 1, items: [], flow: [], workspaces: [] }) });
  const current = () => store.get(call.taskId)!;
  function sign(letterId: string | null) {
    const revision = current().revision;
    const next = { ...call, revision, operationId: `op-${revision}` };
    const turnId = `turn-${revision}`;
    Object.assign(origin, next, { letterId, turnId });
    deps.currentTurn = () => ({ sessionId: call.sessionId, turnId });
    return next;
  }
  function ask(next: typeof call, question: string) {
    return tools.execute(next, 'hub_ask', { decision: { kind: 'data', question, options: [
      { id: 'yes', label: '保留', effect: '增加占用' }, { id: 'no', label: '不保留', effect: '无法回查' },
    ] } });
  }
  function supplement() {
    expect(api.handle('POST', '/api/hub/send', { clientId: 'more', text: '补充列表范围',
      target: { kind: 'task', itemId: call.taskId } }).status).toBe(200);
  }
  return { ...fixture, api, current, sign, ask, supplement };
}

it('补充至 v2 后仅新登记可结 v1 原信，原操作可对账但新操作不能再结', () => {
  const { id, call, sign, ask, supplement, verify } = rounds();
  supplement();
  expect(() => verify(call, 'analyst')).toThrowError(expect.objectContaining({ status: 409 }));
  const next = sign(id);
  expect(next.revision).toBe(2);
  const run = () => ask(next, '是否保留历史？');
  const saved = run();
  expect(store.letterById(id)?.state).toBe('handled');
  expect(store.entryAt(call.taskId, 3)?.operation.handledLetterId).toBe(id);
  expect(run()).toEqual(saved);
  const again = sign(id);
  expect(() => verify(again, 'analyst')).toThrowError(expect.objectContaining({ status: 409 }));
  expect(store.unsettled()).toMatchObject([{ revision: 2, state: 'pending' }]);
});

it('连续回答两张决定卡后，逐轮仅结清本轮登记的旧信', () => {
  const { api, current, call, sign, ask } = rounds();
  ask(call, '是否保留历史？');
  ask(sign(null), '是否保留备份？');
  for (const { key } of current().decisions) {
    expect(api.handle('POST', '/api/hub/action', { clientId: key, action: { type: 'decide', key, optionId: 'yes' } }).status).toBe(200);
    const { id } = store.letters(call.taskId).find(letter => letter.revision === current().revision)!;
    store.mark(id, 'pending', 'unknown');
    store.mark(id, 'unknown', 'accepted');
  }
  const [first, second] = store.unsettled();
  expect([first.revision, second.revision]).toEqual([4, 5]);
  ask(sign(first.id), '是否保留历史索引？');
  expect(store.unsettled()).toEqual([second]);
  ask(sign(second.id), '是否保留备份索引？');
  expect(store.unsettled()).toEqual([]);
  expect(store.history(call.taskId).slice(-2).map(e => e.operation.handledLetterId)).toEqual([first.id, second.id]);
});

it('跨版首结必须查到原版任务和两位固定负责人', () => {
  const { id, sign, supplement, deps, verify } = rounds();
  supplement();
  const next = sign(id);
  const source = store.entryAt(next.taskId, 1)!;
  for (const role of ['analyst', 'architect']) {
    const owners = { ...source.task.owners, [role]: 'other' };
    deps.entryAt = () => ({ ...source, task: { ...source.task, owners } });
    expect(() => verify(next, 'analyst')).toThrowError(expect.objectContaining({ status: 403 }));
  }
  deps.entryAt = () => store.entryAt(next.taskId, 2);
  expect(() => verify(next, 'analyst')).toThrowError(expect.objectContaining({ status: 503 }));
  deps.entryAt = () => undefined;
  expect(() => verify(next, 'analyst')).toThrowError(expect.objectContaining({ status: 503 }));
});

it('不能用其他信、错版信或未受理信结账', () => {
  const { call, deps, verify, id } = setup();
  const letter = deps.letterById(id)!;
  for (const patch of [{ taskId: 2 }, { sessionId: 'other' }, { to: 'architect' }] as const) {
    deps.letterById = () => ({ ...letter, ...patch });
    expect(() => verify(call, 'analyst')).toThrowError(expect.objectContaining({ status: 403 }));
  }
  for (const patch of [{ revision: 2 }, { revision: 0 }, { revision: 0.5 },
    { state: 'pending' }, { state: 'unknown' }, { state: 'cancelled' }, { state: 'handled' }] as const) {
    deps.letterById = () => ({ ...letter, ...patch });
    expect(() => verify(call, 'analyst')).toThrowError(expect.objectContaining({ status: 409 }));
  }
  deps.letterById = () => ({ ...letter, id: 'other' });
  expect(() => verify(call, 'analyst')).toThrow(HubError);
  deps.letterById = () => undefined;
  expect(() => verify(call, 'analyst')).toThrow(HubError);
});

it.each([true, false])('原操作按原关联重放，不能换信、换号或改命令（关联=%s）', linked => {
  const { call, origin, tools, verify, id } = setup();
  if (!linked) origin.letterId = null;
  const baseline = { goal: '修复显示', criteria: ['刷新后仍正确'], scope: ['列表'], simpleFix: true,
    singleModule: true, unchangedContract: true, rationale: '仅列表展示字段错误' };
  const run = () => tools.execute(call, 'hub_baseline', { baseline });
  const receipt = run();
  expect(store.letters(call.taskId)[0].state).toBe(linked ? 'handled' : 'accepted');
  expect(run()).toEqual(receipt);
  expect(() => tools.execute(call, 'hub_baseline', { baseline: { ...baseline, goal: '另一个目标' } })).toThrow(HubError);
  origin.operationId = 'other';
  expect(() => verify({ ...call, operationId: 'other' }, 'analyst')).toThrow(HubError);
  origin.operationId = call.operationId;
  origin.letterId = linked ? null : id;
  expect(() => verify(call, 'analyst')).toThrow(HubError);
  expect(store.history(call.taskId)).toHaveLength(2);
});
