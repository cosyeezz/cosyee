import { afterEach, expect, it, vi } from 'vitest';
import type { BackendRunOptions } from './backend.js';
import type { DelegateCtx } from './jobTypes.js';
import { DelegateJobs } from './jobs.js';
import { WorkspaceLimiter } from './limiter.js';
import { DLG_RE, RESULT_RE, TASK_RE } from './format.js';

const start = { type: 'general-purpose', description: '检查', prompt: '检查输出' };
const active: DelegateJobs[] = [];
afterEach(() => { for (const jobs of active.splice(0)) jobs.abortAll(); });

function setup(remote = false) {
  const jobs = new DelegateJobs({ git: async () => '', limiter: new WorkspaceLimiter() });
  active.push(jobs);
  const cwd = process.cwd();
  let finish!: () => void;
  const run = vi.fn(async (o: BackendRunOptions) => {
    o.onSession?.('backend-session', remote ? 'peer' : 'default');
    await new Promise<void>(resolve => {
      finish = resolve;
      o.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    return { response: 'done-body', sessionId: 'backend-session', stopReason: 'end_turn', toolCalls: 1 };
  });
  const backend = { id: remote ? 'remote' : 'claude', label: 'test', available: () => true, models: vi.fn(), run };
  const ctx: DelegateCtx = { cwd, agents: { cwd, configDir: cwd, disabled: [] }, backend,
    ...(remote && { route: () => ({ backend, accountId: 'peer', defaults: { model: null, effort: null } }) }) };
  let seq = 0;
  const call = (tool: string, args: object) => jobs.callTool(tool, args, ctx, `call-${++seq}`, new AbortController().signal);
  const read = async (tool: string, args: object) => {
    const out = await call(tool, args);
    expect(out.isError, out.content[0].text).toBeUndefined();
    return JSON.parse(out.content[0].text);
  };
  return { jobs, call, read, run, finish: () => finish() };
}

it.each([
  ['AgentStart', { ...start, mode: 'invalid' }],
  ['AgentStart', { ...start, account_id: 'missing' }], ['AgentStart', { ...start, prompt: '' }],
  ['AgentStart', { ...start, skills: [42] }], ['AgentStart', { ...start, type: 'missing' }],
  ['AgentList', { unexpected: true }], ['AgentAppend', { session_id: `dlg_${'a'.repeat(24)}`, message: '' }],
  ['AgentCancel', { session_id: `dlg_${'a'.repeat(24)}` }],
  ['AgentResult', { result_id: `res_${'a'.repeat(32)}`, offset: -1 }], ['AgentResult', { result_id: 'not-a-result' }],
] as const)('%s 严格校验参数 %j', async (tool, args) => {
  const s = setup();
  expect((await s.call(tool, args)).isError).toBe(true);
  expect(s.run).not.toHaveBeenCalled();
});

it.each([false, true])('异步受理、按任务纠偏、取消和结果回执（跨机=%s）', async remote => {
  const s = setup(remote);
  const list = await s.read('AgentList', {});
  expect(list.roles).toContainEqual(expect.objectContaining({ type: start.type, resources: [expect.objectContaining({ machine: remote ? 'peer' : 'local' })] }));
  if (remote) expect((await s.call('AgentStart', { ...start, account_id: 'peer' })).isError).toBe(true);
  const accepted = await s.read('AgentStart', start);
  expect(accepted).toEqual({ session_id: expect.stringMatching(DLG_RE), task_id: expect.stringMatching(TASK_RE), status: 'accepted' });
  const { session_id, task_id } = accepted;
  await vi.waitFor(() => expect(s.run).toHaveBeenCalledOnce());
  expect(JSON.stringify(await s.read('AgentList', {}))).not.toContain(task_id);
  expect(s.jobs.pendingNotifications()).toEqual([]);
  const wrong = { session_id, task_id: `task_${'f'.repeat(32)}` };
  expect((await s.call('AgentAppend', { session_id, message: '无编号' })).isError).toBe(true);
  expect((await s.call('AgentAppend', { ...wrong, message: '错误编号' })).isError).toBe(true);
  expect((await s.call('AgentCancel', wrong)).isError).toBe(true);
  expect(await s.read('AgentAppend', { session_id, task_id, message: '尚未送达', mode: 'queue' })).toMatchObject({
    session_id, task_id, status: 'queued', mode: 'queue', message_id: expect.stringMatching(/^msg_/),
  });
  expect(await s.read('AgentCancel', { session_id, task_id })).toEqual({ session_id, task_id, status: 'cancel_requested', rollback: false });
  const n = s.jobs.pendingNotifications()[0]!.n;
  expect(n).toMatchObject({ taskId: task_id, resultId: expect.stringMatching(RESULT_RE), status: 'stopped' });
  const page = await s.read('AgentResult', { result_id: n.resultId });
  expect(page).toEqual({ result_id: n.resultId, body: expect.stringContaining('尚未送达'), eof: true, offset: null });
  expect(s.jobs.pendingNotifications()).toEqual([]);
});

it('终态会话发起新工作必须换任务编号，旧编号不得控制新工作', async () => {
  const s = setup();
  const { session_id, task_id } = await s.read('AgentStart', start);
  await vi.waitFor(() => expect(s.run).toHaveBeenCalledOnce());
  s.finish();
  await s.jobs['table'].all[0]!.loopP;
  const n = s.jobs.pendingNotifications()[0]!.n;
  const page = await s.read('AgentResult', { result_id: n.resultId });
  expect(page.body).toContain('done-body');
  expect(page.body).toContain(`task_id: ${task_id}`);
  expect((await s.call('AgentAppend', { session_id, task_id, message: '过时' })).isError).toBe(true);
  const next = await s.read('AgentAppend', { session_id, message: '新工作' });
  expect(next).toMatchObject({ session_id, task_id: expect.stringMatching(TASK_RE), status: 'accepted' });
  expect(next.task_id).not.toBe(task_id);
  expect((await s.call('AgentCancel', { session_id, task_id })).isError).toBe(true);
});
