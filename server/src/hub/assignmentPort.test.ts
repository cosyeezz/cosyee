import type { DelegateNotification } from '@cosyee/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { DelegateJobs } from '../delegate/jobs.js';
import { createAssignmentPort, type AssignmentHost, type AssignmentParent } from './assignmentPort.js';
import type { Assignment } from './assignments.js';
import type { HubTask } from './contract.js';

const grant: Assignment = { taskId: 7, ownerId: 'architect', conversationId: 'dlg_' + 'a'.repeat(24), revision: 4,
  requirement: 1, contract: 1, scope: ['resource'] };
const task: HubTask = { id: 7, revision: 4, requirement: 1, contract: 1, phase: 'build', original: '任务',
  owners: { analyst: 'analyst', architect: 'architect' }, workspaceId: 'w', decisions: [], updatedAt: 1, submission: 0 };
const instances: DelegateJobs[] = [];
afterEach(async () => {
  for (const jobs of instances.splice(0)) {
    await jobs.flushPersist();
    jobs.forget();
  }
});

// 只加载终态快照；不配置后端、续跑上下文或真实存储。
function fixture(duplicate = false) {
  const n: DelegateNotification = { conversationId: 'dlg_' + 'a'.repeat(24), taskId: 'task_' + '1'.repeat(32), toolUseId: 'turn', resultId: 'res_' + '1'.repeat(32), status: 'done',
    result: '不得转发正文', description: '完成' };
  const jobs = new DelegateJobs({ sessionId: 'architect', persist: {
    load: () => ({ jobs: [{ conversationId: 'dlg_' + 'a'.repeat(24), taskId: 'task_' + '1'.repeat(32), toolUseId: 'turn', agent: 'implement', description: '任务',
      startedAt: 1, endedAt: 2, background: true, state: 'done' }],
      pendingNotifications: duplicate ? [n, { ...n, conversationId: 'dlg_' + 'b'.repeat(24) }] : [n] }),
    save: async () => {},
  } });
  instances.push(jobs);
  const parent: AssignmentParent = { taskId: 7, sessionId: 'architect', jobs };
  const host: AssignmentHost = { current: () => parent, permits: () => false,
    inspect: () => 'unknown', submit: vi.fn(async () => {}) };
  return { host, jobs, parent, n, port: createAssignmentPort(host) };
}

it('只暴露原实例的编号和状态；宿主缺失、父不符、许可未证均关闭', () => {
  const { port, host, parent } = fixture();
  expect(createAssignmentPort().lookup('architect')).toBeUndefined();
  expect(port.lookup('analyst')).toBeUndefined();
  const view = port.lookup('architect')!.jobs;
  expect(view).toBe(port.lookup('architect')!.jobs);
  expect(view.list()).toEqual([{ conversationId: 'dlg_' + 'a'.repeat(24), state: 'done' }]);
  expect(view).not.toHaveProperty('callTool');
  expect(port.permits(task, grant, view)).toBe(false);
  host.permits = () => true;
  expect(port.permits(task, grant, view)).toBe(true);
  host.current = () => ({ ...parent, taskId: 8 });
  expect(port.permits(task, grant, view)).toBe(false);
  expect(view.list()).toEqual([]);
});

it('查号后或授权中换成同父同任务的空实例，均不能沿用原视图放行', () => {
  const { port, host, parent } = fixture();
  const replacement = fixture();
  vi.spyOn(replacement.jobs, 'list').mockReturnValue([]);
  const original = port.lookup('architect')!.jobs;
  expect(original.list()[0]?.conversationId).toBe(grant.conversationId);
  host.current = () => replacement.parent;
  const next = port.lookup('architect')!.jobs;
  expect(next.list()).toEqual([]);
  host.permits = vi.fn(() => true);
  expect(port.permits(task, grant, original)).toBe(false);
  expect(host.permits).not.toHaveBeenCalled();
  host.current = () => parent;
  host.permits = () => { host.current = () => replacement.parent; return true; };
  expect(port.permits(task, grant, original)).toBe(false);
});

it('原号已受理不重投，仅原对象可签收且不移交其他会话', async () => {
  const { port, host, jobs, n } = fixture();
  const ack = vi.spyOn(jobs, 'ackNotification');
  const view = port.lookup('architect')!.jobs;
  expect(view.ackNotification(n)).toBe(false);
  expect(ack).not.toHaveBeenCalled();
  host.inspect = () => 'accepted';
  expect(await port.notifyParent(grant, 'res_' + '1'.repeat(32), 'done')).toBe('accepted');
  expect(host.submit).not.toHaveBeenCalled();
  expect(view.hasPendingNotification({ ...n })).toBe(false);
  expect(view.ackNotification({ ...n })).toBe(false);
  expect(ack).not.toHaveBeenCalled();
  expect(view.ackNotification(n)).toBe(true);
  expect(view.ackNotification(n)).toBe(false);
  expect(ack).toHaveBeenCalledWith(n);
  expect(jobs.pendingNotifications()).toEqual([]);
});

it('受理后第二条通知变为同号，拒签并保留两份原件', async () => {
  const { port, host, jobs, n } = fixture(true);
  const other = jobs.pendingNotifications()[1]!.n;
  other.resultId = 'other';
  const view = port.lookup('architect')!.jobs;
  host.inspect = () => 'accepted';
  expect(await port.notifyParent(grant, 'res_' + '1'.repeat(32), 'done')).toBe('accepted');
  other.resultId = 'res_' + '1'.repeat(32);
  expect(view.ackNotification(n)).toBe(false);
  expect(jobs.hasPendingNotification(n)).toBe(true);
  expect(jobs.hasPendingNotification(other)).toBe(true);
  other.resultId = 'other';
  expect(view.ackNotification(n)).toBe(false);
});

it('受理后撤销原父登记或原生签收未移除原件均不报成功', async () => {
  const { port, host, jobs, parent, n } = fixture();
  const view = port.lookup('architect')!.jobs;
  host.inspect = () => 'accepted';
  expect(await port.notifyParent(grant, 'res_' + '1'.repeat(32), 'done')).toBe('accepted');
  host.current = () => undefined;
  expect(view.ackNotification(n)).toBe(false);
  expect(jobs.hasPendingNotification(n)).toBe(true);
  host.current = () => parent;
  expect(await port.notifyParent(grant, 'res_' + '1'.repeat(32), 'done')).toBe('accepted');
  vi.spyOn(jobs, 'ackNotification').mockImplementationOnce(() => {});
  expect(view.ackNotification(n)).toBe(false);
  expect(jobs.hasPendingNotification(n)).toBe(true);
});

it('未知、歧义、错号或缺失均不重发，保留原通知', async () => {
  for (const duplicate of [true, false]) {
    const { port, host, jobs, n } = fixture(duplicate);
    if (duplicate) host.inspect = () => 'absent';
    expect(await port.notifyParent(grant, 'res_' + '1'.repeat(32), 'done')).toBe('unknown');
    expect(await port.notifyParent(grant, 'res_' + '1'.repeat(32), 'error')).toBe('unknown');
    expect(await port.notifyParent({ ...grant, conversationId: 'dlg_z' }, 'res_' + '1'.repeat(32), 'done')).toBe('unknown');
    host.current = () => undefined;
    expect(await port.notifyParent(grant, 'res_' + '1'.repeat(32), 'done')).toBe('unknown');
    expect(host.submit).not.toHaveBeenCalled();
    expect(jobs.hasPendingNotification(n)).toBe(true);
  }
});

it('明确未受理才交原引用；提交抛错仍查原号，返回本身不作回执', async () => {
  const { port, host, parent } = fixture();
  host.inspect = () => 'absent';
  expect(await port.notifyParent(grant, 'res_' + '1'.repeat(32), 'done')).toBe('unknown');
  expect(host.submit).toHaveBeenCalledWith(parent, { assignment: grant, resultId: 'res_' + '1'.repeat(32), status: 'done' });
  host.submit = async () => { host.inspect = () => 'accepted'; throw new Error('断线'); };
  expect(await port.notifyParent(grant, 'res_' + '1'.repeat(32), 'done')).toBe('accepted');
});

it('同一通知在途不并发投递，等待时换实例不签收任一方', async () => {
  const { port, host, jobs, n } = fixture();
  const replacement = fixture();
  host.inspect = () => 'absent';
  const pending = port.notifyParent(grant, 'res_' + '1'.repeat(32), 'done');
  const concurrent = port.notifyParent(grant, 'res_' + '1'.repeat(32), 'done');
  host.current = () => replacement.parent;
  host.inspect = () => 'accepted';
  expect(await concurrent).toBe('unknown');
  expect(await pending).toBe('unknown');
  expect(host.submit).toHaveBeenCalledTimes(1);
  expect(jobs.hasPendingNotification(n)).toBe(true);
  expect(replacement.jobs.hasPendingNotification(replacement.n)).toBe(true);
});
