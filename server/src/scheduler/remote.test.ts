import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailHandler } from '../collab/mailbox.js';
import { RemoteSchedule, parseScheduleEnvelope, remoteScriptCwd, type ScheduleMailbox } from './remote.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fakeMailbox() {
  const handlers = new Map<string, MailHandler>();
  const enqueued: Array<{ peer: string; type: string; taskId: string; turn: number; payload: Record<string, unknown> }> = [];
  const mailbox: ScheduleMailbox = {
    registerHandler: (type, handler) => { handlers.set(type, handler); },
    enqueue: (peer, type, taskId, turn, payload) => { enqueued.push({ peer, type, taskId, turn, payload }); },
  };
  return { mailbox, handlers, enqueued };
}
const mail = (peer: string, taskId: string) => ({ peer, task_id: taskId }) as Parameters<MailHandler>[0];

describe('parseScheduleEnvelope', () => {
  const good = { id: 'm1', from: 'Mac-B', type: 'schedule.exec', taskId: 'run1', turn: 1, payload: { a: 1 }, createdAt: 5 };

  it('合法信封', () => {
    expect(parseScheduleEnvelope(good)).toEqual(good);
    expect(parseScheduleEnvelope({ ...good, type: 'schedule.result' })?.type).toBe('schedule.result');
  });

  it('createdAt 缺失时补当前时间', () => {
    expect(typeof parseScheduleEnvelope({ ...good, createdAt: undefined })?.createdAt).toBe('number');
  });

  it('拒绝非调度类型、非法 ID/来源、turn 非 1、载荷非对象', () => {
    expect(parseScheduleEnvelope({ ...good, type: 'task.new' })).toBeNull();
    expect(parseScheduleEnvelope({ ...good, id: '../x' })).toBeNull();
    expect(parseScheduleEnvelope({ ...good, taskId: 'a b' })).toBeNull();
    expect(parseScheduleEnvelope({ ...good, from: 'bad name!' })).toBeNull();
    expect(parseScheduleEnvelope({ ...good, from: 5 })).toBeNull();
    expect(parseScheduleEnvelope({ ...good, turn: 2 })).toBeNull();
    expect(parseScheduleEnvelope({ ...good, payload: [] })).toBeNull();
    expect(parseScheduleEnvelope({ ...good, payload: null })).toBeNull();
  });
});

describe('RemoteSchedule', () => {
  const request = {
    runId: 'run1', taskName: '远端任务', payload: { kind: 'script', shell: 'bash', command: 'echo hi' },
    timeoutMs: 1000, judge: { type: 'exit' }, number: 2, deadline: 99_999,
  };

  it('send / result 入发件箱（turn=1，task_id=runId）', () => {
    const { mailbox, enqueued } = fakeMailbox();
    const remote = new RemoteSchedule(mailbox);
    remote.send('peer', request as never);
    remote.result('peer', 'run1', { status: 'ok', summary: 's' });
    expect(enqueued[0]).toMatchObject({ peer: 'peer', type: 'schedule.exec', taskId: 'run1', turn: 1 });
    expect(enqueued[1]).toMatchObject({ type: 'schedule.result', payload: { runId: 'run1', status: 'ok', summary: 's' } });
  });

  it('exec 处理：解析请求交给 accept', () => {
    const { mailbox, handlers } = fakeMailbox();
    const accept = vi.fn();
    new RemoteSchedule(mailbox).start(accept, vi.fn());
    handlers.get('schedule.exec')!(mail('Mac-B', 'run1'), { ...request, backendAccount: 'acc1' });
    expect(accept).toHaveBeenCalledWith('Mac-B', expect.objectContaining({
      runId: 'run1', taskName: '远端任务', timeoutMs: 1000, number: 2, deadline: 99_999, backendAccount: 'acc1',
      payload: expect.objectContaining({ kind: 'script', shell: 'bash' }),
    }));
  });

  it('exec 处理：旧设备发来的 Kiro 任务去掉强度再接受', () => {
    const { mailbox, handlers, enqueued } = fakeMailbox();
    const accept = vi.fn();
    new RemoteSchedule(mailbox).start(accept, vi.fn());
    const payload = { kind: 'agent', backend: 'kirocli', session: 'new', prompt: '检查', cwd: '/work', effort: 'high' };
    handlers.get('schedule.exec')!(mail('p', 'run1'), { ...request, payload });
    expect(accept).toHaveBeenCalledOnce();
    expect(accept.mock.calls[0]![1].payload).toMatchObject({ backend: 'kirocli', effort: undefined });
    expect(enqueued).toEqual([]);
  });

  it.each([null, 42, false, [], {}, 'bogus'])('exec 处理：Kiro 任务带从来不合法的强度 %j，仍然拒绝', (effort) => {
    const { mailbox, handlers, enqueued } = fakeMailbox();
    const accept = vi.fn();
    new RemoteSchedule(mailbox).start(accept, vi.fn());
    const payload = { kind: 'agent', backend: 'kirocli', session: 'new', prompt: '检查', cwd: '/work', effort };
    handlers.get('schedule.exec')!(mail('p', 'run1'), { ...request, payload });
    expect(accept).not.toHaveBeenCalled();
    expect(enqueued).toMatchObject([{ type: 'schedule.result', payload: { status: 'fail', summary: '该后端不支持思考强度' } }]);
  });

  it('exec 处理：runId 与信封 task_id 不一致时忽略', () => {
    const { mailbox, handlers, enqueued } = fakeMailbox();
    const accept = vi.fn();
    new RemoteSchedule(mailbox).start(accept, vi.fn());
    handlers.get('schedule.exec')!(mail('p', 'other'), request);
    expect(accept).not.toHaveBeenCalled();
    expect(enqueued).toEqual([]);
  });

  it('exec 处理：载荷不合法时回 fail 结果而不是抛出', () => {
    const { mailbox, handlers, enqueued } = fakeMailbox();
    const accept = vi.fn();
    new RemoteSchedule(mailbox).start(accept, vi.fn());
    handlers.get('schedule.exec')!(mail('p', 'run1'), { ...request, timeoutMs: -5 });
    handlers.get('schedule.exec')!(mail('p', 'run1'), { ...request, payload: { kind: 'script', shell: 'cmd', command: 'x' } });
    expect(accept).not.toHaveBeenCalled();
    expect(enqueued).toHaveLength(2);
    expect(enqueued[0]).toMatchObject({ type: 'schedule.result', payload: { runId: 'run1', status: 'fail' } });
  });

  it('result 处理：解析并清洗字段', () => {
    const { mailbox, handlers } = fakeMailbox();
    const finish = vi.fn();
    new RemoteSchedule(mailbox).start(vi.fn(), finish);
    handlers.get('schedule.result')!(mail('Mac-B', 'run1'), {
      runId: 'run1', status: 'attention', summary: 'x'.repeat(800), output: 'out', sessionId: 'sess1', accountId: '../bad', exitCode: 3,
    });
    expect(finish).toHaveBeenCalledTimes(1);
    const [peer, id, result] = finish.mock.calls[0]!;
    expect(peer).toBe('Mac-B');
    expect(id).toBe('run1');
    expect(result).toMatchObject({ status: 'attention', output: 'out', sessionId: 'sess1', accountId: undefined, exitCode: 3 });
    expect(result.summary).toHaveLength(500);
  });

  it('result 处理：未知状态或 ID 不匹配时忽略', () => {
    const { mailbox, handlers } = fakeMailbox();
    const finish = vi.fn();
    new RemoteSchedule(mailbox).start(vi.fn(), finish);
    handlers.get('schedule.result')!(mail('p', 'run1'), { runId: 'run1', status: 'running' });
    handlers.get('schedule.result')!(mail('p', 'run1'), { runId: 'run2', status: 'ok' });
    expect(finish).not.toHaveBeenCalled();
  });
});

describe('remoteScriptCwd', () => {
  it('只允许已登记工作区内的目录', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-sched-ws-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-sched-out-'));
    dirs.push(root, outside);
    const sub = path.join(root, 'sub');
    fs.mkdirSync(sub);
    const workspaces = { list: () => ({ list: [{ path: root }] }) } as never;
    expect(remoteScriptCwd(sub, workspaces)).toBe(fs.realpathSync(sub));
    expect(remoteScriptCwd(root, workspaces)).toBe(fs.realpathSync(root));
    expect(() => remoteScriptCwd(outside, workspaces)).toThrow('工作区');
    expect(() => remoteScriptCwd(path.join(root, 'missing'), workspaces)).toThrow('工作区');
  });
});
