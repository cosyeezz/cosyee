import { expect, it } from 'vitest';
import type { Actor, Command, Delivery, HubTask, JournalEntry, MergeFact } from './contract.js';
import type { FrontRecord } from './front.js';
import { transition } from './rules.js';
import { buildHubSnapshot } from './view.js';

const baseline = {
  goal: '修复导出', scope: ['列表'], criteria: ['导出全部'], rationale: '仅本模块',
  simpleFix: true, singleModule: true, unchangedContract: true,
};
const delivery: Delivery = {
  version: 1, requirement: 1, contract: 0, commit: 'candidate', base: 'target', summary: '修复导出范围',
  evidence: [{ criterion: '导出全部', wiring: '导出按钮', environment: '隔离环境', method: '比对行数',
    result: 'pass', log: { ref: 'export-log', digest: 'digest' } }],
  risks: ['大文件耗时'], choices: ['保留原顺序'],
};

function fixture() {
  const owners = { analyst: 'private-analysis', architect: 'private-design' };
  let task: HubTask = {
    id: 1, revision: 1, workspaceId: 'local', original: '导出结果少了一页', owners, phase: 'analysis',
    updatedAt: 0, requirement: 0, contract: 0, submission: 0, decisions: [],
  };
  const entries: JournalEntry[] = [];
  function record(actor: Actor, event: JournalEntry['event']) {
    entries.push({ taskId: task.id, revision: task.revision, task, event,
      operation: { id: `private-${task.revision}`, fingerprint: 'private-fingerprint', actor, at: task.updatedAt } });
  }
  record({ role: 'user' }, { type: 'create', text: task.original, workspaceId: task.workspaceId });
  function apply(role: Actor['role'], command: Command) {
    const actor: Actor = role === 'user' ? { role } : { role, sessionId: owners[role] };
    task = transition(task, actor, command, task.updatedAt + 1000).task;
    record(actor, command);
    return task;
  }
  function snapshot(now = 60_000, latest = task, front?: readonly FrontRecord[]) {
    return buildHubSnapshot({ revision: 90, tasks: [latest], entries }, [{ id: 'local', name: '项目', path: '/local',
      description: '', aliases: [], disabled: false, lastUsed: '' }], now, front);
  }
  function terminal(next: HubTask, event: MergeFact) {
    task = next;
    const entry: JournalEntry = { taskId: task.id, revision: task.revision, task, event,
      operation: { id: 'hub:merge:private-op', fingerprint: 'private-proof', actor: { role: 'mergeHost' }, at: task.updatedAt } };
    entries.push(entry);
    return entry;
  }
  return { apply, snapshot, terminal };
}

it('前台按请求时间混排，结果变化不换键、不泄露操作号或虚构任务', () => {
  const { apply, snapshot } = fixture();
  apply('user', { type: 'supplement', text: '任务补充' });
  const front: readonly FrontRecord[] = [
    { id: 'private-a', seq: 98113, at: 1100, state: 'clarify', text: '再问', reply: '指哪个项目？' },
    { id: 'private-b', seq: 98112, at: 500, state: 'unknown', text: '原话' },
  ];
  const before = snapshot(2000, undefined, front);
  expect(before.flow.slice(2)).toMatchObject([
    { kind: 'user', text: '原话' }, { kind: 'front', waiting: true, text: expect.stringContaining('等待管家回复') },
    { kind: 'user', text: '任务补充' }, { kind: 'user', text: '再问' }, { kind: 'front', text: '指哪个项目？' },
  ]);
  expect(JSON.stringify(before)).not.toMatch(/private-|9811[23]/);
  const after = snapshot(3000, undefined, [front[0], { ...front[1], state: 'answer', reply: '答复' }]);
  expect(after.flow.map(e => e.key)).toEqual(before.flow.map(e => e.key));
  expect(after.flow[3]).toMatchObject({ kind: 'front', text: '答复' });
  const only = buildHubSnapshot({ tasks: [], entries: [], revision: 3 }, [], 5000, [
    { ...front[0], state: 'accepted' }, { ...front[1], state: 'pending' },
  ]);
  expect(only.items).toEqual([]);
  expect(after.flow[3]).not.toHaveProperty('waiting');
  expect(only.flow[1]).toMatchObject({ waiting: true, text: '消息已保存，等待发送。' });
  expect(only.flow[3]).toMatchObject({ waiting: true, text: '管家已收到，等待回复。' });
  expect(JSON.stringify(only)).not.toMatch(/receipts|开工|已建单/);
});

it('补充后旧决定收起，保留历史选择；仅合并中、已合并和放弃禁止回复', () => {
  const { apply, snapshot } = fixture();
  const ask = (question: string) => apply('analyst', { type: 'ask', decision: { kind: 'data', question,
    options: [{ id: 'a', label: '保留', effect: '不删' }, { id: 'b', label: '删除', effect: '清空' }] } });
  const first = ask('保留记录？');
  apply('user', { type: 'decide', key: first.decisions[0].key, optionId: 'a' });
  ask('保留文件？');
  const latest = apply('user', { type: 'supplement', text: '范围变了' });
  ask('保留附件？');
  const cards = snapshot().flow.filter(e => e.kind === 'decide');
  expect(cards[0]).toMatchObject({ settled: expect.stringMatching(/保留：不删.*已失效/) });
  expect(cards[1]).toMatchObject({ settled: expect.stringContaining('已失效') });
  expect(cards[2]).not.toHaveProperty('settled');
  expect(snapshot().items[0]).toMatchObject({ canReply: true });
  for (const phase of ['merging', 'merged', 'abandoned'] as const) {
    expect(snapshot(6000, { ...latest, phase }).items[0]).toMatchObject({ canReply: false });
  }
});

it('按原始建单和意图留痕，重读不重置窗口、不带出私有身份或推断档位', () => {
  const { apply, snapshot } = fixture();
  const first = apply('analyst', { type: 'baseline', baseline });
  expect(snapshot(6000).flow.at(-1)).toMatchObject({ kind: 'intent', seconds: 15 });
  apply('user', { type: 'intent', key: first.intentKey!, correction: '包括全部筛选结果' });
  const next = apply('analyst', { type: 'baseline', baseline: { ...baseline, goal: '导出筛选结果' } });
  const view = snapshot();
  expect(view).toEqual(snapshot());
  expect(Object.keys(view).sort()).toEqual(['flow', 'items', 'revision', 'workspaces']);
  expect(view.revision).toBe(90);
  expect(view.items[0]).toMatchObject({ agent: '分析员 · 架构师', meta: '等待确认意图', project: '项目' });
  expect(view.flow[0]).toMatchObject({ kind: 'user', text: first.original });
  expect(view.flow.filter(e => e.kind === 'front')).toHaveLength(1);
  expect(view.flow[2]).toMatchObject({ kind: 'intent', goal: baseline.goal, settled: expect.stringContaining('已纠正') });
  expect(view.flow[3]).toMatchObject({ kind: 'user', text: '包括全部筛选结果' });
  expect(view.flow.at(-1)).toMatchObject({ key: next.intentKey, seconds: 0 });
  expect(view.flow.at(-1)).not.toHaveProperty('settled');
  expect(JSON.stringify(view)).not.toMatch(/private-|tier|sessionId/);
});

it('逐项等待明确决定，不因时间或另一个回答收起；复审退回保留原因', () => {
  const { apply, snapshot } = fixture();
  const ask = (question: string) => apply('analyst', { type: 'ask', decision: { kind: 'behavior', question,
    options: [{ id: 'a', label: '保持', effect: '不变' }, { id: 'b', label: '调整', effect: '更新' }] } });
  const a = ask('样式？');
  const b = ask('顺序？');
  apply('user', { type: 'decide', key: a.decisions[0].key, optionId: 'a' });
  const view = snapshot(1e12);
  const cards = view.flow.filter(e => e.kind === 'decide');
  expect(cards).toHaveLength(2);
  expect(cards[0]).toMatchObject({ settled: expect.stringContaining('保持') });
  expect(cards[1]).not.toHaveProperty('seconds');
  expect(cards[1]).not.toHaveProperty('settled');
  expect(view.items[0].state).toBe('attention');
  apply('user', { type: 'decide', key: b.decisions[1].key, optionId: 'b' });
  const intent = apply('analyst', { type: 'baseline', baseline: { ...baseline, simpleFix: false } });
  apply('user', { type: 'intent', key: intent.intentKey! });
  const design = apply('architect', { type: 'propose', artifact: { ref: 'spec', digest: 'hash' }, wiring: ['入口'] });
  apply('analyst', { type: 'review', proposal: design.proposal!, pass: false, reason: '缺少接口' });
  expect(snapshot().flow.at(-1)).toMatchObject({ tone: 'warn', text: expect.stringContaining('退回：缺少接口') });
});

function approvedFixture() {
  const { apply, snapshot, terminal } = fixture();
  const intent = apply('analyst', { type: 'baseline', baseline });
  apply('user', { type: 'intent', key: intent.intentKey! });
  apply('architect', { type: 'submit', delivery });
  const accepted = apply('analyst', { type: 'accept', version: 1, pass: true, reason: '证据完整' });
  const approved = apply('user', { type: 'deliver', op: 'merge', key: accepted.deliveryKey! });
  return { apply, snapshot, terminal, accepted, approved };
}

function staleFixture() {
  const f = approvedFixture();
  const stale: HubTask = { ...f.approved, phase: 'build', revision: f.approved.revision + 1,
    updatedAt: f.approved.updatedAt + 1000 };
  delete stale.approved;
  delete stale.delivery;
  const entry = f.terminal(stale, { type: 'mergeStale', approvalRevision: f.approved.revision });
  return { ...f, entry };
}

it('仅宿主终证能标记旧批准失效，后续新提交保留历史且只开放新卡', () => {
  const { apply, snapshot, accepted } = staleFixture();
  const view = snapshot();
  const stale = expect.stringMatching(/合并前复核未通过.*旧批准已失效.*未合入.*不会自动返工.*回复本任务重开.*重新核验.*新证据.*验收.*再次确认合并/);
  expect(view.items[0]).toMatchObject({ state: 'attention', canReply: true, meta: stale, report: { conclusion: stale } });
  expect(view.flow.at(-1)).toMatchObject({ kind: 'notice', tone: 'warn', text: stale });
  expect(view.flow.find(e => e.key === accepted.deliveryKey)).toMatchObject({ settled: expect.stringContaining('旧批准已失效') });
  expect(JSON.stringify(view)).not.toMatch(/已合并|等待合并|private-|hub:merge:|approvalRevision/);
  apply('architect', { type: 'submit', delivery: { ...delivery, version: 2, base: 'new-target', commit: 'new-tip' } });
  expect(snapshot().items[0].meta).toBe('分析员验收');
  const next = apply('analyst', { type: 'accept', version: 2, pass: true, reason: '已重新核验' });
  const history = snapshot().flow;
  expect(history.filter(e => e.kind === 'notice' && e.text.includes('旧批准已失效'))).toEqual([
    { ...view.flow.at(-1), text: '合并前复核未通过，旧批准已失效，未合入' },
  ]);
  expect(history.find(e => e.key === accepted.deliveryKey)).toHaveProperty('settled');
  expect(history.find(e => e.key === next.deliveryKey)).not.toHaveProperty('settled');
  apply('user', { type: 'deliver', op: 'merge', key: next.deliveryKey! });
  expect(snapshot().flow.filter(e => e.kind === 'notice' && e.text.includes('等待合并'))).toHaveLength(1);
});

it('用户回复重开后撤下待处理提示，流水原位保留未合入事实', () => {
  const { apply, snapshot } = staleFixture();
  const key = snapshot().flow.at(-1)!.key;
  apply('user', { type: 'supplement', text: '请重新核验' });
  const view = snapshot();
  expect(view.items[0]).toMatchObject({ state: 'running', canReply: true, meta: '需求分析', report: { conclusion: '需求分析' } });
  expect(view.flow.find(e => e.key === key)).toMatchObject({ kind: 'notice', text: '合并前复核未通过，旧批准已失效，未合入' });
  expect(JSON.stringify(view)).not.toContain('回复本任务重开');
});

it('拒绝用户或模型伪造、错绑版本或未清空交付的失效终证', () => {
  const { entry, snapshot, approved, accepted } = staleFixture();
  const original = { ...entry };
  const invalid: Partial<JournalEntry>[] = [
    { operation: { ...entry.operation, actor: { role: 'user' } } },
    { operation: { ...entry.operation, actor: { role: 'architect', sessionId: approved.owners.architect } } },
    { event: { type: 'mergeStale', approvalRevision: approved.revision - 1 } },
    { revision: entry.revision + 1 }, { task: { ...entry.task, id: 2 } },
    { task: { ...entry.task, phase: 'merging' } }, { task: { ...entry.task, approved: delivery } },
    { task: { ...entry.task, delivery } }, { task: { ...entry.task, deliveryKey: accepted.deliveryKey } },
  ];
  for (const change of invalid) {
    Object.assign(entry, original, change);
    const view = snapshot(9000, entry.task);
    expect(view.items[0].state).not.toBe('attention');
    expect(JSON.stringify(view)).not.toMatch(/旧批准已失效|新证据/);
  }
});

it('仅已合并且有实际合入提交才报告成功，旧交付卡不复活、不展示操作号', () => {
  const { snapshot, terminal, approved, accepted } = approvedFixture();
  const merged: HubTask = { ...approved, phase: 'merged', revision: approved.revision + 1,
    updatedAt: approved.updatedAt + 1000, mergeCommit: 'merged-tip' };
  const view = snapshot(9000, merged);
  terminal(merged, { type: 'merged', approvalRevision: approved.revision, commit: 'merged-tip' });
  expect(snapshot()).toEqual(view);
  expect(view.items[0]).toMatchObject({ state: 'done', canReply: false,
    meta: expect.stringContaining('已合并'), report: { conclusion: expect.stringContaining('合入提交 merged-tip') } });
  expect(view.flow.filter(e => e.kind === 'notice' && e.text.includes('merged-tip'))).toHaveLength(1);
  expect(view.flow.at(-1)).toMatchObject({ kind: 'notice', tone: 'ok', itemId: 1 });
  expect(view.flow.find(e => e.key === accepted.deliveryKey)).toHaveProperty('settled');
  expect(JSON.stringify(view)).not.toMatch(/等待合并|private-|hub:merge:/);
  for (const mergeCommit of [undefined, '  ', 'hub:merge:1:6', delivery.commit, delivery.base]) {
    const unknown = snapshot(9000, { ...merged, mergeCommit });
    expect(unknown.items[0]).toMatchObject({ state: 'running', canReply: false, meta: '合并结果待核实' });
    expect(unknown.flow.at(-1)).toMatchObject({ tone: 'warn' });
    expect(JSON.stringify(unknown)).not.toMatch(/已合并|hub:merge:/);
  }
  const waiting = snapshot(9000, { ...approved, mergeCommit: 'merged-tip' });
  expect(JSON.stringify(waiting)).not.toMatch(/已合并|merged-tip/);
  const abandoned = snapshot(9000, { ...accepted, phase: 'abandoned' });
  expect(abandoned.items[0]).toMatchObject({ meta: '已放弃，未合入', canReply: false });
  expect(abandoned.flow.find(e => e.key === accepted.deliveryKey)).toHaveProperty('settled');
});

it('验收退回后仍能看到未测证据，改版只开放当前交付，批准不是合并成功', () => {
  const { apply, snapshot } = fixture();
  const intent = apply('analyst', { type: 'baseline', baseline });
  apply('user', { type: 'intent', key: intent.intentKey! });
  apply('architect', { type: 'submit', delivery: { ...delivery, evidence: [{ ...delivery.evidence[0], result: 'untested' }] } });
  apply('analyst', { type: 'accept', version: 1, pass: false, reason: '需实测' });
  expect(snapshot().flow.some(e => e.kind === 'deliver')).toBe(false);
  expect(JSON.stringify(snapshot().flow)).toContain('未测');
  function accept(version: number, requirement: number) {
    apply('architect', { type: 'submit', delivery: { ...delivery, version, requirement } });
    return apply('analyst', { type: 'accept', version, pass: true, reason: '覆盖全部' });
  }
  const old = accept(2, 1);
  apply('user', { type: 'deliver', op: 'revise', key: old.deliveryKey!, text: '请再修改' });
  const revised = apply('analyst', { type: 'baseline', baseline });
  apply('user', { type: 'intent', key: revised.intentKey! });
  const current = accept(3, 2);
  const cards = snapshot().flow.filter(e => e.kind === 'deliver');
  expect(cards[0]).toMatchObject({ key: old.deliveryKey, settled: expect.stringContaining('要求修改') });
  expect(cards[1]).toMatchObject({ key: current.deliveryKey, choices: delivery.choices, alsoPushed: [] });
  expect(cards[1]).not.toHaveProperty('settled');
  const changed = { ...current, delivery: { ...current.delivery!, base: 'different' } };
  expect(snapshot(60_000, changed).flow.at(-1)).toHaveProperty('settled');
  apply('user', { type: 'deliver', op: 'merge', key: current.deliveryKey! });
  const view = snapshot();
  expect(view.items[0]).toMatchObject({ state: 'running', meta: '已批准，等待合并',
    report: { risk: '大文件耗时', verify: expect.stringContaining('export-log') } });
  expect(view.flow.find(e => e.key === current.deliveryKey)).toHaveProperty('settled');
  expect(new Set(view.flow.map(e => e.key)).size).toBe(view.flow.length);
  expect(JSON.stringify(view)).not.toContain('已合并');
});
