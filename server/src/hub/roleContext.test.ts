import { expect, it, vi } from 'vitest';
import type { Actor, Command, HubTask, JournalEntry } from './contract.js';
import { readHubRoleContext } from './roleContext.js';
import { transition } from './rules.js';

const baseline = { goal: '列表显示', scope: ['列表'], criteria: ['刷新后正确'], rationale: '涉及接口',
  simpleFix: false, singleModule: true, unchangedContract: false };
const question = { type: 'ask', decision: { kind: 'data', question: '保留历史？', options: [
  { id: 'yes', label: '保留', effect: '增加占用' }, { id: 'no', label: '不保留', effect: '不能回查' },
] } } satisfies Command;
function setup() {
  const owners = { analyst: 'private-analyst', architect: 'private-architect' };
  const analyst = { role: 'analyst', sessionId: owners.analyst } as const;
  const architect = { role: 'architect', sessionId: owners.architect } as const;
  const user = { role: 'user' } as const;
  let task: HubTask = { id: 7, revision: 1, workspaceId: 'private-workspace', owners, original: '原始要求',
    phase: 'analysis', requirement: 0, contract: 0, submission: 0, updatedAt: 1, decisions: [] };
  const rows = new Map<number, JournalEntry>();
  function save(actor: Actor, event: unknown) {
    rows.set(task.revision, { taskId: task.id, revision: task.revision, task, event,
      operation: { actor, at: 1, id: 'private-operation', fingerprint: 'private-fingerprint', handledLetterId: 'private-letter' } });
  }
  save(user, { type: 'create' });
  function apply(actor: Actor, command: Command) {
    task = transition(task, actor, command, 2).task;
    save(actor, command);
    return task;
  }
  const binding = (sessionId = owners.analyst) => ({ sessionId, authorizedMain: true, taskId: task.id,
    workspaceId: task.workspaceId, revision: task.revision });
  const grant = Symbol();
  const deps = { workspaceGrant: () => grant, store: { bySession: vi.fn(() => task) }, workspaceAllowed: vi.fn(() => true),
    entryAt: vi.fn((id: number, revision: number) => id === task.id ? rows.get(revision) : undefined) };
  function stale() {
    const approvalRevision = task.revision;
    task = { ...task, revision: approvalRevision + 1, phase: 'build', updatedAt: 3 };
    delete task.approved;
    delete task.delivery;
    const entry: JournalEntry = { taskId: task.id, revision: task.revision, task,
      event: { type: 'mergeStale', approvalRevision },
      operation: { actor: { role: 'mergeHost' }, at: 3, id: 'private-merge', fingerprint: 'private-proof' } };
    rows.set(task.revision, entry);
    return entry;
  }
  return { analyst, architect, user, apply, deps, binding, rows, stale };
}

it('逐页取出重分析前的最终问答和当前卡号，不复用旧答或泄露日志，不修改任务', () => {
  const { apply, analyst, user, binding, deps } = setup();
  const old = apply(analyst, question).decisions[0];
  apply(user, { type: 'decide', key: old.key, optionId: 'yes' });
  apply(user, { type: 'supplement', text: '调整范围' });
  const second = apply(analyst, question).decisions[0];
  apply(user, { type: 'supplement', text: '再次调整' });
  const current = apply(analyst, question);
  const first = readHubRoleContext(deps, binding(), { offset: 0, limit: 1 });
  expect(first).toMatchObject({ role: 'analyst', pendingCount: 2, nextOffset: expect.any(Number), decisionCount: 1,
    pendingChecks: [{ key: old.key, kind: 'data', previous: { ...old, answer: 'yes' } }], decisions: current.decisions });
  expect(JSON.stringify(first)).not.toContain('private-');
  first.decisions[0].options[0].label = '变更副本';
  expect(current.decisions[0].options[0].label).toBe('保留');
  const last = readHubRoleContext(deps, binding(), { offset: first.nextOffset!, limit: 1 });
  expect(last).toMatchObject({ decisions: [], pendingChecks: [{ key: second.key, previous: second }], nextOffset: null });
  expect(last).not.toHaveProperty('pendingChecks.0.previous.answer');
  expect(last).not.toHaveProperty('feedback');
});

it('架构师取得当前基线、必要决定和有版本的复审退回；空反馈页不表示结束', () => {
  const { apply, analyst, architect, user, binding, deps } = setup();
  const card = apply(analyst, question).decisions[0];
  apply(user, { type: 'decide', key: card.key, optionId: 'no' });
  const intent = apply(analyst, { type: 'baseline', baseline });
  apply(user, { type: 'intent', key: intent.intentKey! });
  const design = apply(architect, { type: 'propose', artifact: { ref: 'doc', digest: 'digest' }, wiring: ['列表入口'] });
  const review = apply(analyst, { type: 'review', proposal: design.proposal!, pass: false, reason: '缺返回路径' });
  apply(architect, question);
  const bound = binding(architect.sessionId);
  const first = readHubRoleContext(deps, bound, { offset: 0, limit: 1 });
  expect(first).toMatchObject({ role: 'architect', baseline, decisions: [{ ...card, answer: 'no' }], feedback: [], nextOffset: expect.any(Number) });
  expect(first).not.toHaveProperty('pendingChecks');
  expect(first).not.toHaveProperty('original');
  expect(deps.entryAt).toHaveBeenCalledTimes(1);
  const next = readHubRoleContext(deps, bound, { offset: first.nextOffset!, limit: 1 });
  expect(next).toMatchObject({ feedback: [{ revision: review.revision, requirement: 1, contract: 1, type: 'review',
    version: 1, pass: false, reason: '缺返回路径' }] });
  expect(JSON.stringify(next)).not.toContain('private-');
});

it('复审可照录完整提案，验收可对照已审契约与交付，卡号随阶段更新', () => {
  const { apply, analyst, architect, user, binding, deps } = setup();
  const read = () => readHubRoleContext(deps, binding());
  const intent = apply(analyst, { type: 'baseline', baseline });
  expect(read().intentKey).toBe(intent.intentKey);
  apply(user, { type: 'intent', key: intent.intentKey! });
  const design = apply(architect, { type: 'propose', artifact: { ref: 'doc', digest: 'digest' }, wiring: ['列表入口'] });
  const proposal = read().proposal!;
  expect(proposal).toEqual(design.proposal);
  apply(analyst, { type: 'review', proposal, pass: true, reason: '覆盖' });
  const pending = apply(architect, { type: 'submit', delivery: { version: 1, requirement: 1, contract: 1, commit: 'tip', base: 'base',
    summary: '修复列表', risks: [], choices: [], evidence: [{ criterion: '刷新后正确', wiring: '列表入口',
      environment: '隔离环境', method: '刷新', result: 'pass', log: { ref: 'log', digest: 'digest' } }] } });
  const page = read();
  expect(page.reviewed).toEqual(proposal);
  expect(page.delivery).toEqual(pending.delivery);
  page.delivery!.evidence[0].log.ref = '改副本';
  expect(read().delivery!.evidence[0].log.ref).toBe('log');
  const accepted = apply(analyst, { type: 'accept', version: page.delivery!.version, pass: true, reason: '通过' });
  expect(read().deliveryKey).toBe(accepted.deliveryKey);
  expect(read().intentKey).toBeUndefined();
});

function staleFixture() {
  const f = setup();
  const { apply, analyst, architect, user } = f;
  const intent = apply(analyst, { type: 'baseline', baseline: { ...baseline, simpleFix: true, unchangedContract: true } });
  apply(user, { type: 'intent', key: intent.intentKey! });
  apply(architect, { type: 'submit', delivery: { version: 1, requirement: 1, contract: 0, commit: 'tip', base: 'base',
    summary: '修复列表', risks: [], choices: [], evidence: [{ criterion: '刷新后正确', wiring: '列表入口',
      environment: '隔离环境', method: '刷新', result: 'pass', log: { ref: 'log', digest: 'digest' } }] } });
  const accepted = apply(analyst, { type: 'accept', version: 1, pass: true, reason: '通过' });
  const approved = apply(user, { type: 'deliver', op: 'merge', key: accepted.deliveryKey! });
  return { ...f, approved, entry: f.stale() };
}

it('重开后架构师跨页核对原批准，失效反馈保留原版本且不占用额外游标', () => {
  const { apply, user, architect, binding, deps, entry, approved } = staleFixture();
  apply(user, { type: 'supplement', text: '重新核验' });
  const bound = binding(architect.sessionId);
  const page = (offset: number) => readHubRoleContext(deps, bound, { offset, limit: 1 });
  const first = page(0);
  expect(first).toMatchObject({ feedback: [], nextOffset: expect.any(Number) });
  const history = page(first.nextOffset!);
  expect(history).toMatchObject({ nextOffset: expect.any(Number), feedback: [{ revision: entry.revision, requirement: 1, contract: 0,
    type: 'mergeStale', approvalRevision: approved.revision, pass: false, reason: '合并前复核未通过，旧批准已失效，未合入' }] });
  expect(JSON.stringify(history)).not.toContain('private-');
  const third = page(history.nextOffset!);
  expect(third).toMatchObject({ feedback: [], nextOffset: expect.any(Number) });
  expect(page(third.nextOffset!)).toMatchObject({ feedback: [{ type: 'accept', pass: true }] });
  expect(readHubRoleContext(deps, binding())).not.toHaveProperty('feedback');
});

it('伪造宿主、错绑批准、缺少用户批准或回退不完整，整页拒绝', () => {
  const { architect, binding, deps, entry, rows, approved } = staleFixture();
  const prior = rows.get(approved.revision)!;
  const read = () => readHubRoleContext(deps, binding(architect.sessionId), { offset: 0, limit: 1 });
  const invalid: Partial<JournalEntry>[] = [
    { operation: prior.operation }, { operation: { ...entry.operation, actor: architect } },
    { event: { type: 'mergeStale', approvalRevision: approved.revision - 1 } },
    { task: { ...entry.task, phase: 'merging' } }, { task: { ...entry.task, approved: approved.approved } },
    { task: { ...entry.task, delivery: approved.delivery } }, { task: { ...entry.task, deliveryKey: 'old' } },
    { task: { ...entry.task, mergeCommit: 'merged' } },
  ];
  for (const patch of invalid) {
    rows.set(entry.revision, { ...entry, ...patch });
    expect(read).toThrowError(expect.objectContaining({ status: 503 }));
  }
  rows.set(entry.revision, entry);
  for (const patch of [{ operation: entry.operation }, { event: { type: 'deliver', op: 'revise' } },
    { task: { ...approved, approved: undefined } }]) {
    rows.set(prior.revision, { ...prior, ...patch });
    expect(read).toThrowError(expect.objectContaining({ status: 503 }));
  }
  rows.delete(prior.revision);
  expect(read).toThrowError(expect.objectContaining({ status: 503 }));
});

it('每页重新核对主会话、版本、工作空间与撤权，拒绝越界页', () => {
  const { apply, analyst, binding, deps } = setup();
  const bound = binding();
  for (const patch of [{ authorizedMain: false }, { sessionId: 'child' }, { taskId: 2 }, { workspaceId: 'other' }]) {
    expect(() => readHubRoleContext(deps, { ...bound, ...patch })).toThrowError(expect.objectContaining({ status: 403 }));
  }
  for (const limit of [0, -1, 1.5, 17]) expect(() => readHubRoleContext(deps, bound, { offset: 0, limit })).toThrow();
  expect(() => readHubRoleContext(deps, bound, { offset: -1, limit: 1 })).toThrow();
  apply(analyst, question);
  expect(() => readHubRoleContext(deps, bound)).toThrowError(expect.objectContaining({ status: 409 }));
  deps.workspaceAllowed.mockReturnValue(false);
  expect(() => readHubRoleContext(deps, binding())).toThrowError(expect.objectContaining({ status: 403 }));
  expect(deps.entryAt).not.toHaveBeenCalled();
});

it('缺失、串任务的历史或超大材料明确失败，不给半页或存储异常原文', () => {
  const { apply, analyst, user, deps, binding, rows } = setup();
  apply(analyst, question);
  apply(user, { type: 'supplement', text: '调整' });
  deps.entryAt.mockReturnValueOnce({ ...rows.get(2)!, taskId: 4 }).mockReturnValueOnce(undefined)
    .mockImplementationOnce(() => { throw new Error('private-operation'); });
  for (let i = 0; i < 3; i++) expect(() => readHubRoleContext(deps, binding())).toThrowError(
    expect.objectContaining({ status: 503, message: expect.not.stringContaining('private-') }));
  apply(analyst, { type: 'ask', decision: { ...question.decision, question: '文'.repeat(24000) } });
  expect(() => readHubRoleContext(deps, binding())).toThrowError(expect.objectContaining({ status: 503 }));
});
