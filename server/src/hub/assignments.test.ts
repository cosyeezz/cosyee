import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DelegateJobState, DelegateNotification } from '@cosyee/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HubAssignments, type Assignment, type AssignmentPort } from './assignments.js';
import type { HubTask } from './contract.js';
import { HubStore } from './store.js';

let directory: string;
let file: string;
let store: HubStore;
let ledger: HubAssignments;
let task: HubTask;
let grant: Assignment;
let port: AssignmentPort;
let notice: DelegateNotification;
let jobs: { conversationId: string; state: DelegateJobState }[];
const ack = vi.fn();

function advance(change: Partial<HubTask>) {
  const revision = task.revision + 1;
  task = store.commit({ id: `op${revision}`, fingerprint: `fp${revision}`, actor: { role: 'user' }, at: revision },
    task.revision, { type: 'fixture' }, { task: { ...task, ...change, revision }, notices: [] });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cosyee-hub-assignments-'));
  file = join(directory, 'hub.sqlite');
  store = new HubStore(file);
  task = store.create({ id: 'create', fingerprint: 'fp', actor: { role: 'user' }, at: 1 }, 'w', '修复');
  advance({ phase: 'build', requirement: 1, baseline: { goal: '修复', criteria: ['验证'], scope: ['模块'],
    rationale: '不改接口', simpleFix: true, singleModule: true, unchangedContract: true } });
  grant = { taskId: task.id, ownerId: task.owners.architect, conversationId: 'dlg_' + 'a'.repeat(24), revision: task.revision,
    requirement: 1, contract: 0, scope: ['resource-b', 'resource-a'] };
  jobs = [{ conversationId: 'dlg_' + 'a'.repeat(24), state: 'paused' }];
  notice = { conversationId: 'dlg_' + 'a'.repeat(24), taskId: 'task_' + '1'.repeat(32), toolUseId: 'turn', resultId: 'res_' + '1'.repeat(32), status: 'done', result: '', description: '' };
  let pending = true;
  ack.mockReset().mockImplementation((n: DelegateNotification) => {
    if (!pending || n !== notice) return false;
    pending = false;
    return true;
  });
  const original = { list: () => jobs, hasPendingNotification: (n: DelegateNotification) => pending && n === notice, ackNotification: ack };
  port = {
    lookup: () => ({ sessionId: task.owners.architect, jobs: original }),
    permits: () => true,
    notifyParent: vi.fn(async () => 'accepted' as const),
  };
  ledger = new HubAssignments(file, store, port);
});

afterEach(() => {
  ledger.close();
  store.close();
  unlinkSync(file);
  rmdirSync(directory);
});

it('原编号只绑定一次；范围按集合核对，不能换父或扩权', () => {
  expect(ledger.bind(grant)).toBe('created');
  expect(ledger.bind({ ...grant, scope: [...grant.scope].reverse() })).toBe('existing');
  expect(() => ledger.bind({ ...grant, scope: ['other'] })).toThrow();
  expect(() => ledger.bind({ ...grant, ownerId: task.owners.analyst })).toThrow();
  expect(() => ledger.bind({ ...grant, scope: [] })).toThrow();
  expect(() => ledger.checkResume({ ...grant, scope: [...grant.scope, 'other'] })).toThrow();
  expect(() => ledger.checkResume({ ...grant, taskId: task.id + 1 })).toThrow();
  ledger.checkResume(grant);
  port.permits = () => false;
  expect(() => ledger.checkResume(grant)).toThrow();
  expect(() => ledger.bind({ ...grant, conversationId: 'dlg_' + 'b'.repeat(24) })).toThrow();
});

it('A 查到原号后换成没有任务的 B，不得用 B 的权限续跑', () => {
  ledger.bind(grant);
  const a = port.lookup(grant.ownerId)!;
  const b = { ...a, jobs: { ...a.jobs, list: () => [] } };
  a.jobs.list = () => { port.lookup = () => b; return jobs; };
  port.permits = vi.fn(() => true);
  expect(() => ledger.checkResume(grant)).toThrow();
  expect(port.permits).not.toHaveBeenCalled();
});

it('授权返回前换实例，即使新实例也有同号，续跑和登记均拒绝', () => {
  ledger.bind(grant);
  const a = port.lookup(grant.ownerId)!;
  const b = { ...a, jobs: { ...a.jobs } };
  port.permits = vi.fn(() => { port.lookup = () => b; return true; });
  expect(() => ledger.checkResume(grant)).toThrow();
  expect(port.permits).toHaveBeenCalledWith(task, expect.objectContaining({ conversationId: grant.conversationId }), a.jobs);
  port.lookup = () => a;
  expect(() => ledger.bind({ ...grant, conversationId: 'dlg_' + 'b'.repeat(24) })).toThrow();
  expect(ledger.reconcile(grant.ownerId)).toHaveLength(1);
});

it('重开只核对原父的真实编号，不按暂停、缺失、结束状态补派', () => {
  ledger.bind(grant);
  ledger.close();
  store.close();
  store = new HubStore(file);
  ledger = new HubAssignments(file, store, port);
  const assignment = { ...grant, scope: ['resource-a', 'resource-b'] };
  expect(ledger.reconcile(grant.ownerId)).toEqual([{ assignment, state: 'paused' }]);
  expect(ledger.reconcile(grant.ownerId, grant.conversationId)).toEqual([]);
  expect(ledger.reconcile(task.owners.analyst)).toEqual([]);
  jobs = [{ conversationId: 'dlg_' + 'b'.repeat(24), state: 'running' }];
  expect(ledger.reconcile(grant.ownerId)).toEqual([{ assignment, state: 'unknown' }]);
  expect(() => ledger.checkResume(grant)).toThrow();
  jobs = [{ conversationId: grant.conversationId, state: 'done' }];
  expect(ledger.reconcile(grant.ownerId)).toEqual([{ assignment, state: 'done' }]);
  port.lookup = () => undefined;
  expect(ledger.reconcile(grant.ownerId)).toEqual([{ assignment, state: 'unknown' }]);
  expect(store.get(task.id)).toEqual(task);
  expect(port.notifyParent).not.toHaveBeenCalled();
});

it('未答决定和缺复审均不授权；不能把旧委派刷成新许可', () => {
  ledger.bind(grant);
  advance({ decisions: [{ key: 'd', kind: 'data', question: '选择', options: [
    { id: 'a', label: '甲', effect: '一' }, { id: 'b', label: '乙', effect: '二' },
  ] }] });
  expect(() => ledger.checkResume(grant)).toThrow();
  expect(() => ledger.bind({ ...grant, conversationId: 'dlg_' + 'b'.repeat(24), revision: task.revision })).toThrow();
  const proposal = { requirement: 1, version: 1, artifact: { ref: 'file', digest: 'hash' }, wiring: ['入口'] };
  advance({ decisions: [], contract: 1, proposal });
  expect(() => ledger.bind({ ...grant, conversationId: 'dlg_' + 'b'.repeat(24), contract: 1, revision: task.revision })).toThrow();
  advance({ reviewed: proposal });
  const current = { ...grant, contract: 1, revision: task.revision };
  expect(() => ledger.checkResume(grant)).toThrow();
  expect(() => ledger.checkResume(current)).toThrow();
  expect(() => ledger.bind(current)).toThrow();
  expect(ledger.bind({ ...current, conversationId: 'dlg_' + 'b'.repeat(24) })).toBe('created');
});

it('迟到通知仅回原父且不改任务；冒名、复制和未知受理均不签收', async () => {
  ledger.bind(grant);
  advance({ phase: 'analysis', requirement: 2 });
  expect(await ledger.notify(task.owners.analyst, notice)).toBe(false);
  expect(await ledger.notify(grant.ownerId, { ...notice })).toBe(false);
  expect(port.notifyParent).not.toHaveBeenCalled();
  vi.mocked(port.notifyParent).mockResolvedValueOnce('unknown');
  expect(await ledger.notify(grant.ownerId, notice)).toBe(false);
  expect(ack).not.toHaveBeenCalled();
  expect(await ledger.notify(grant.ownerId, notice)).toBe(true);
  expect(port.notifyParent).toHaveBeenCalledWith({ ...grant, scope: ['resource-a', 'resource-b'] }, 'res_' + '1'.repeat(32), 'done');
  expect(ack).toHaveBeenCalledWith(notice);
  expect(store.get(task.id)).toEqual(task);
  expect(store.letters(task.id)).toHaveLength(1);
});

it('受理后签收被拒不报成功；重核签收后重复通知不再投递', async () => {
  ledger.bind(grant);
  ack.mockReturnValueOnce(false);
  expect(await ledger.notify(grant.ownerId, notice)).toBe(false);
  expect(await ledger.notify(grant.ownerId, notice)).toBe(true);
  expect(await ledger.notify(grant.ownerId, notice)).toBe(false);
  expect(port.notifyParent).toHaveBeenCalledTimes(2);
  expect(ack).toHaveBeenCalledTimes(2);
});

it('受理期间原实例失效，不向替代实例签收', async () => {
  ledger.bind(grant);
  const pending = ledger.notify(grant.ownerId, notice);
  port.lookup = () => undefined;
  expect(await pending).toBe(false);
  expect(ack).not.toHaveBeenCalled();
});

it('预启动占位跨重启保留，原请求即使换实例或编号也不能再开会话', () => {
  const a = { ...grant, instanceId: 'lease', requestId: 'req', readOnly: true };
  expect(ledger.bind(a)).toBe('created');
  ledger.close();
  ledger = new HubAssignments(file, store, port);
  expect(ledger.reconcile(a.ownerId)[0]).toMatchObject({ start: 'pending', assignment: { ...a, scope: [...a.scope].sort() } });
  expect(ledger.bind(a)).toBe('existing');
  expect(ledger.claimLaunch(a.conversationId)).toBe(true);
  ledger.close();
  ledger = new HubAssignments(file, store, port);
  expect(ledger.reconcile(a.ownerId)[0].start).toBe('launching');
  expect(ledger.claimLaunch(a.conversationId)).toBe(false);
  expect(() => ledger.bind({ ...a, instanceId: 'new', conversationId: 'new' })).toThrow();
  expect(() => ledger.checkResume({ ...a, instanceId: 'new' })).toThrow();
  expect(() => ledger.checkResume({ ...a, readOnly: false })).toThrow();
  ledger.recordStart(a.conversationId, 'backend');
  expect(ledger.reconcile(a.ownerId)[0].start).toBe('started');
});

it('实际工作树闸门先于续跑、读结果、停止和通知；恢复使用原只读范围', async () => {
  const { createAssignmentRuntime } = await import('./assignmentRuntime.js');
  const { DelegateJobs } = await import('../delegate/jobs.js');
  const id = 'dlg_' + 'a'.repeat(24);
  const result = 'res_' + 'a'.repeat(32);
  const n = { ...notice, conversationId: id, resultId: result };
  const table = new DelegateJobs({ controlled: true, sessionId: grant.ownerId, persist: {
    load: () => ({ jobs: [{ conversationId: id, taskId: n.taskId, toolUseId: 'turn', agent: 'research', description: '委派',
      startedAt: 1, endedAt: 2, background: true, state: 'done' }], pendingNotifications: [n] }), save: async () => {},
  } });
  const binding = { taskId: task.id, ownerId: grant.ownerId, revision: task.revision, tree: Symbol() };
  const proof = { ...binding, runner: 'owner' as const, sessionId: grant.ownerId };
  const scope = Symbol(), cwd = 'tree';
  const resource = { handle: Symbol(), effect: 'read' as const };
  const resources = new Set([resource]);
  let open = true, allowed = true, accepted = false, resourceLive = true;
  let kind: 'delegate' | 'resume' = 'delegate';
  const submit = vi.fn(async () => { accepted = true; });
  const runtime = createAssignmentRuntime(file, store, { registeredTree: () => allowed ? {
    path: cwd, taskId: task.id, identity: binding.tree, workspaceId: task.workspaceId, workspace: Symbol(),
  } : undefined }, { current: () => table, permits: () => true, inspect: () => accepted ? 'accepted' : 'absent', submit,
    invocation: () => ({ enforced: true, key: Symbol(), resources: new Map([['r', resource]]) }),
    execution: {
      original: () => ({ ...proof, scope, request: { kind, childId: id } }),
      current: () => ({ ...proof, allowed, readOnly: false }),
      grant: () => ({ ...binding, kind: 'isolated', workspaceId: task.workspaceId, resources }),
      child: () => ({ ...binding, scope, childId: id, readOnly: true, resources }),
      resource: () => resourceLive ? resource : undefined, perform: vi.fn(),
    },
  });
  try {
    const call = runtime.attach(grant.ownerId, task.id, task.revision, { instanceId: 'run', live: () => open })!;
    const auth = table.assignment!;
    expect(auth.check({ step: 'bind', conversationId: id, cwd, readOnly: true }, 'request')).toBe(true);
    expect(runtime.reconcile(grant.ownerId)[0].assignment).toMatchObject({ readOnly: true, instanceId: 'run' });
    kind = 'resume';
    const ctx = { cwd } as import('../delegate/jobTypes.js').DelegateCtx;
    expect(auth.restore(id, ctx, cwd, 'claude', undefined, 'research', 'session')).toBeUndefined();
    expect(auth.check({ step: 'launch', conversationId: id, cwd })).toBe(true);
    expect(auth.check({ step: 'launch', conversationId: id, cwd })).toBe(false);
    auth.started(id, 'session');
    expect(auth.restore(id, ctx, cwd, 'claude', undefined, 'research', 'other')).toBeUndefined();
    auth.result(id, result);
    expect(auth.restore(id, ctx, cwd, 'claude', undefined, 'research', 'session')?.readOnly).toBe(true);
    expect(auth.check({ step: 'resume', conversationId: id, cwd, readOnly: false })).toBe(false);
    const invoke = (name: string, args: Record<string, unknown>) => call('req', name, { jobs: table, ctx }, args,
      'use', new AbortController().signal, () => true);
    const native = vi.spyOn(table, 'callTool').mockResolvedValue({ content: [] });
    const start = { type: 'research', description: '委派', prompt: '查证' };
    for (const extra of [{ mode: 'independent' }, { cwd }, { account_id: 'other' }, { session_id: id }, { unknown_field: id }]) {
      await expect(invoke('AgentStart', { ...start, ...extra })).rejects.toThrow();
    }
    await expect(invoke('AgentAppend', { session_id: id, task_id: ' ', message: 'test' })).rejects.toThrow();
    for (const session_id of ['foreign', 'dlg_' + 'b'.repeat(24)]) {
      await expect(invoke('AgentAppend', { session_id, message: '追加' })).rejects.toThrow();
    }
    await expect(invoke('AgentCancel', { session_id: id })).rejects.toThrow();
    await expect(invoke('AgentCancel', { session_id: 'foreign', task_id: 'task' })).rejects.toThrow();
    await expect(invoke('AgentResult', { result_id: 'foreign' })).rejects.toThrow();
    const actions = { AgentAppend: { session_id: id, message: '追加', mode: 'queue', task_id: 'task' },
      AgentResult: { result_id: result, offset: 10 }, AgentCancel: { session_id: id, task_id: 'task' } };
    allowed = false;
    for (const [name, args] of Object.entries(actions)) await expect(invoke(name, args)).rejects.toThrow();
    expect(native).not.toHaveBeenCalled();
    expect(await auth.notify(n)).toBe(false);
    allowed = true;
    open = false;
    expect(await auth.notify(n)).toBe(false);
    expect(submit).not.toHaveBeenCalled();
    open = true;
    for (const [name, args] of Object.entries(actions)) {
      await invoke(name, args);
      expect(native).toHaveBeenLastCalledWith(name, args, expect.objectContaining({ readOnly: true }), 'use', expect.anything());
    }
    await invoke('AgentList', {});
    await invoke('AgentStart', start);
    await invoke('AgentStart', { ...start, mode: 'delegate' });
    expect(native).toHaveBeenCalledTimes(6);
    table.ackNotification(n, 'other');
    expect(table.delegateStatus()).toBe('');
    expect(table.hasPendingNotification(n)).toBe(true);
    submit.mockImplementationOnce(async () => { await Promise.resolve(); accepted = true; resourceLive = false; });
    expect(await auth.notify(n)).toBe(false);
    expect(table.hasPendingNotification(n)).toBe(true);
    resourceLive = true;
    expect(await auth.notify(n)).toBe(true);
    expect(submit).toHaveBeenCalledOnce();
    advance({ phase: 'abandoned' });
    await expect(invoke('AgentList', {})).rejects.toThrow();
    await expect(invoke('AgentStart', start)).rejects.toThrow();
    await expect(invoke('AgentAppend', actions.AgentAppend)).rejects.toThrow();
    expect(native).toHaveBeenCalledTimes(6);
  } finally {
    runtime.close();
    await table.flushPersist();
    table.forget();
  }
});
