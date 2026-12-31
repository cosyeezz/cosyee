import { afterEach, expect, it, vi } from 'vitest';
import type { Json } from '../engine/shared/jsonLines.js';
import type { DelegateBackend } from './backend.js';
import { DelegateJobs } from './jobs.js';
import type { DelegateCtx } from './jobTypes.js';
import { WorkspaceLimiter } from './limiter.js';
import type { DelegateIdRecord } from './record.js';

const cid = 'dlg_0123456789abcdef01234567';
const resume = { session_id: cid, message: '继续' };
const active: DelegateJobs[] = [];

afterEach(() => {
  for (const jobs of active.splice(0)) jobs.abortAll();
});

function setup() {
  const cwd = process.cwd();
  const backend: DelegateBackend = {
    id: 'agy', label: 'agy', available: () => true,
    models: async () => ({ models: [], current: null, at: 0 }),
    run: ({ signal }) => new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  };
  const ctx: DelegateCtx = { cwd, backend, agents: { cwd, configDir: cwd, disabled: [] } };
  const record: DelegateIdRecord = { backend: 'agy', sessionId: 'session', agent: 'implement', cwd, createdAt: 1 };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const readId = vi.fn(async () => record).mockImplementationOnce(async () => {
    await gate;
    return record;
  });
  const jobs = new DelegateJobs({
    ids: { readId, saveId: async () => {} }, limiter: new WorkspaceLimiter(),
    git: async () => { throw new Error('no git'); },
  });
  active.push(jobs);
  const ctl = new AbortController();
  const delegate = (args: Json) => jobs.callTool('AgentAppend', args, ctx, 'first', ctl.signal);
  return { jobs, ctx, ctl, delegate, readId, release };
}

it.each([
  ['排空', '服务即将重启，重启后再试。'],
  ['收尾', '主会话正在交接，请勿新建、续跑或追加委派。'],
  ['取消', '已取消'],
])('delegate 读盘期间进入%s：拒绝续聊，不创建任务', async (state, expected) => {
  const { jobs, ctl, delegate, readId, release } = setup();
  const pending = delegate(resume);
  expect(readId).toHaveBeenCalledWith(cid);
  if (state === '排空') await jobs.drain({ timeoutMs: 100 });
  else if (state === '收尾') jobs.beginWrapUp();
  else ctl.abort();
  release();
  const result = await pending;
  expect(result.content[0].text).toBe(expected);
  expect(result.isError).toBe(true);
  expect(jobs.list()).toEqual([]);
});

it('delegate 读盘期间另一个调用已续跑：拒绝重复启动', async () => {
  const { jobs, ctx, ctl, delegate, release } = setup();
  const pending = delegate(resume);
  const second = await jobs.callTool('AgentAppend', resume, ctx, 'second', ctl.signal);
  expect(second.isError).toBeUndefined();
  release();
  const result = await pending;
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('工作已变更');
  expect(jobs.list()).toMatchObject([{ toolUseId: 'second', state: 'running' }]);
});

it.each(['agent', 'cwd', 'account_id', 'description', 'prompt'])('AgentAppend 不允许覆盖 %s', async key => {
  const { jobs, delegate, readId } = setup();
  expect((await delegate({ ...resume, [key]: 'x' })).isError).toBe(true);
  expect(readId).not.toHaveBeenCalled();
  expect(jobs.list()).toEqual([]);
});

it('仅内存宿主的启动和追加不等待持久化屏障', async () => {
  const { jobs, ctx, ctl } = setup();
  const flush = vi.spyOn(jobs['persistence'], 'flushPersist');
  const start = await jobs.callTool('AgentStart', { type: 'implement', description: '任务', prompt: '开始' }, ctx, 'start', ctl.signal);
  const { session_id, task_id } = JSON.parse(start.content[0].text);
  const appended = await jobs.callTool('AgentAppend', { session_id, task_id, message: '追加', mode: 'queue' }, ctx, 'append', ctl.signal);
  expect(appended.isError).toBeUndefined();
  expect(flush).not.toHaveBeenCalled();
});

it('只读授权下不能续聊记录中的 implement', async () => {
  const { jobs, ctx, delegate, release } = setup();
  ctx.readOnly = true;
  ctx.assignment = { requestId: 'req', valid: () => true,
    authority: { instanceId: 'lease', check: () => true, restore: () => undefined,
      started: vi.fn(), result: vi.fn(), notify: async () => false } };
  release();
  const result = await delegate(resume);
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('委派未获授权');
  expect(jobs.list()).toEqual([]);
});
