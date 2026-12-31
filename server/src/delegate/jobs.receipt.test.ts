import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { BackendRunOptions, DelegateBackend } from './backend.js';
import { DelegateJobs } from './jobs.js';
import type { DelegateCtx } from './jobTypes.js';
import { WorkspaceLimiter } from './limiter.js';
import { DelegateRecorder } from './recordFixture.js';

const sid = 'receipt';
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-receipt-'));
  const rec = new DelegateRecorder(dir);
  const ports = rec.ports(sid);
  const write = ports.persist.save;
  const save = vi.spyOn(ports.persist, 'save');
  const calls: BackendRunOptions[] = [];
  const release: (() => void)[] = [];
  const backend: DelegateBackend = {
    id: 'claude', label: 'fake', available: () => true, models: vi.fn(),
    run: async o => {
      calls.push(o);
      o.onSession?.('session', 'default');
      // 即使收到 steer 也先不退出，保持追加尚未取出。
      await new Promise<void>(resolve => release.push(resolve));
      return { response: '完成', sessionId: 'session', stopReason: 'end_turn', toolCalls: 0 };
    },
  };
  const cwd = process.cwd();
  const ctx: DelegateCtx = { backend, cwd, agents: { configDir: '', cwd, disabled: [] } };
  const jobs = new DelegateJobs({ ...ports, sessionId: sid, persistDebounceMs: 60000, limiter: new WorkspaceLimiter(), git: async () => '' });
  cleanup.push(async () => {
    save.mockRestore();
    jobs.abortAll();
    for (const finish of release) finish();
    await jobs.flushPersist();
    await rec.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const signal = new AbortController().signal;
  const start = () => jobs.callTool('AgentStart', { type: 'general-purpose', description: '任务', prompt: '首条' }, ctx, 'start', signal);
  const append = (session_id: string, task_id?: string, mode = 'queue') =>
    jobs.callTool('AgentAppend', { session_id, task_id, mode, message: '追加' }, ctx, 'append', signal);
  const read = () => rec.readJobs(sid)?.jobs[0];
  const running = (count = 1) => vi.waitFor(() => expect(calls).toHaveLength(count), { interval: 5 });
  return { jobs, calls, release, start, append, read, running, save, write, rec };
}

it.each(['beginClosing', 'abortAll', 'forget'] as const)('界面追加：%s 后拒绝，不改动已保存队列', async close => {
  const s = setup();
  const { task_id } = JSON.parse((await s.start()).content[0].text);
  await s.running();
  s.jobs[close]();
  const count = s.save.mock.calls.length;
  expect(s.jobs.sendByToolUse('start', '不应受理', 'queue', task_id)).toBe(false);
  expect(s.jobs.stopByToolUse('start', task_id)).toBe(false);
  expect(s.save.mock.calls.length).toBe(count);
  expect(s.read()?.followUps).toBeUndefined();
});

it('界面追加：换代旧操作不影响当前工作，交接后仅新归属可受理', async () => {
  const s = setup();
  const { task_id } = JSON.parse((await s.start()).content[0].text);
  await s.running();
  await s.jobs.flushPersist(true);
  expect(s.jobs.sendByToolUse('start', '旧代', 'queue', 'old')).toBe(false);
  expect(s.jobs.stopByToolUse('start', 'old')).toBe(false);
  const target = new DelegateJobs({ ...s.rec.ports('next'), sessionId: 'next' });
  try {
    s.jobs.transferDelegates(target);
    expect(s.jobs.sendByToolUse('start', '原会话', 'queue', task_id)).toBe(false);
    expect(await target.sendByToolUseConfirmed('start', '新会话', 'queue', task_id)).toBe(true);
    expect(s.rec.readJobs('next')?.jobs[0]?.followUps?.map(x => x.text)).toEqual(['新会话']);
  } finally {
    target.abortAll();
    await target.flushPersist();
  }
});

it('界面追加：保存被拒只报告未确认，不自动重复提交', async () => {
  const s = setup();
  const { task_id } = JSON.parse((await s.start()).content[0].text);
  await s.running();
  await s.jobs.flushPersist(true);
  s.save.mockRejectedValue(new Error('disk full'));
  await expect(s.jobs.sendByToolUseConfirmed('start', '界面消息', 'queue', task_id)).rejects.toThrow('保存未确认');
  expect(s.jobs['table'].all[0]!.queue.map(x => x.text)).toEqual(['界面消息']);
});

it('保存阻塞只延迟回执，不阻塞后端，等待期间换代也返回本次编号', async () => {
  const s = setup();
  let unlock!: () => void;
  const gate = new Promise<void>(resolve => { unlock = resolve; });
  s.save.mockImplementation(async (...args) => { await gate; await s.write(...args); });
  let returned = false;
  const pending = s.start().then(result => { returned = true; return result; });
  try {
    await s.running();
    expect(returned).toBe(false);
    const job = s.jobs['table'].all[0]!;
    const original = job.taskId;
    job.taskId = `task_${'b'.repeat(32)}`;
    unlock();
    expect(JSON.parse((await pending).content[0].text).task_id).toBe(original);
  } finally { unlock(); }
});

it.each(['queue', 'steer'])('AgentStart 和 %s 成功回执后立即读盘，不需要后端返回', async mode => {
  const s = setup();
  const { session_id, task_id } = JSON.parse((await s.start()).content[0].text);
  expect(s.read()).toMatchObject({ conversationId: session_id, taskId: task_id, prompt: '首条' });
  await s.running();
  const result = await s.append(session_id, task_id, mode);
  expect(JSON.parse(result.content[0].text)).toMatchObject({ session_id, task_id, mode, status: mode === 'queue' ? 'queued' : 'steer_requested' });
  expect(s.read()?.followUps).toEqual([{ text: '追加', steer: mode === 'steer', visible: true }]);
  expect(s.calls[0]!.signal.aborted).toBe(mode === 'steer');
});

it('终态 AgentAppend 回执对应新任务，后端仍阻塞时已落盘', async () => {
  const s = setup();
  const { session_id, task_id } = JSON.parse((await s.start()).content[0].text);
  await s.running();
  s.release[0]!();
  await vi.waitFor(() => expect(s.jobs.list()[0]?.state).toBe('done'), { interval: 5 });
  const next = JSON.parse((await s.append(session_id)).content[0].text);
  expect(next).toMatchObject({ session_id, status: 'accepted' });
  expect(next.task_id).not.toBe(task_id);
  expect(s.read()).toMatchObject({ conversationId: session_id, taskId: next.task_id });
  await s.running(2);
});

it.each(['start', 'queue', 'steer', 'resume'])('%s 保存拒绝时回报原编号和不确定状态，不重派', async mode => {
  const s = setup();
  if (mode !== 'start') { await s.start(); await s.running(); }
  if (mode === 'resume') {
    s.release[0]!();
    await vi.waitFor(() => expect(s.jobs.list()[0]?.state).toBe('done'), { interval: 5 });
  }
  s.save.mockRejectedValue(new Error('disk full'));
  const job = s.read();
  const result = await (job ? s.append(job.conversationId, mode === 'resume' ? undefined : job.taskId, mode === 'steer' ? 'steer' : 'queue') : s.start());
  expect(result.isError).toBe(true);
  const current = s.jobs['table'].all[0]!;
  expect(result.content[0].text).toContain('保存未确认，任务可能已在执行');
  expect(result.content[0].text).toContain(`session_id=${current.conversationId} task_id=${current.taskId}`);
  await s.running(mode === 'resume' ? 2 : 1);
  if (mode === 'queue' || mode === 'steer') expect(current.queue).toHaveLength(1);
});
