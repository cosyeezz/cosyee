import { expect, it, vi } from 'vitest';
import type { BackendCompactOptions, DelegateBackend } from './backend.js';
import { beginCompact } from './compact.js';
import { newGen } from './job.js';
import { isDelegateCompactEvent } from '@cosyee/shared';
import { DelegateJobs } from './jobs.js';
import { WorkspaceLimiter } from './limiter.js';
import type { DelegateCtx, Job } from './jobTypes.js';

function setup() {
  const compact = vi.fn(async (_opts: BackendCompactOptions) => ({ ok: true }));
  const runner = { id: 'fake', available: () => true, compact } as unknown as DelegateBackend;
  const gen = newGen();
  gen.activeRunner = runner;
  const job = {
    gen, conversationId: 'task', taskId: `task_${'a'.repeat(32)}`, compactNote: 'note', queue: [{ text: 'next', steer: false }],
    drainAborted: new WeakSet(), usagePoints: new Map(),
  } as Job;
  const item = {
    job, gen, options: { sessionId: 'parent' }, progress: null, toolUseId: 'tu', emit: vi.fn(), now: () => 1,
    live: vi.fn(() => job.gen === gen), markRunning: vi.fn(),
  };
  const bound = { backend: 'fake', accountId: 'a', sessionId: 's', cwd: 'dir', agent: 'agent', createdAt: 0 };
  const done = { runner, backendId: 'fake', accountId: 'a', sessionId: 's', effort: 'high' };
  const host = {
    ctx: { backend: runner } as DelegateCtx, cwd: 'dir',
    persistence: { getId: () => bound, schedulePersist: vi.fn() },
    routing: { checkUse: vi.fn(), checkResumeAccount: vi.fn() }, changed: vi.fn(),
    closing: vi.fn(() => false), draining: vi.fn(() => false), stopSilently: vi.fn(), pause: vi.fn(), unavailable: vi.fn(),
  };
  const begin = () => beginCompact(item, done, host);
  const run = () => {
    const plan = begin();
    return typeof plan === 'boolean' ? plan : plan.pending.then(
      result => plan.finish({ result }), error => plan.finish({ error }),
    );
  };
  return { compact, bound, job, host, item, run, begin };
}

it.each(['backend', 'accountId', 'sessionId'] as const)('压缩前复核绑定：%s 变化不压缩也不续接', async field => {
  const { bound, compact, host, run, job } = setup();
  bound[field] = 'changed';
  expect(await run()).toBe(false);
  expect(compact).not.toHaveBeenCalled();
  expect(host.unavailable).toHaveBeenCalledTimes(1);
  expect(job.queue.map(q => q.text)).toEqual(['next']);
  expect(job.cur).toBeNull();
});

it.each(['返回失败', '抛错', '成功'])('压缩%s，笔记续接排在已有消息之前', async mode => {
  const { compact, host, run, job, item } = setup();
  compact.mockImplementation(async opts => {
    expect(opts).toMatchObject({ taskId: job.taskId, parentSessionId: 'parent', sessionId: 's', accountId: 'a' });
    opts.onUsage!({ id: 'p', turn: 1, input: 200000, read: 0, create: 0, rate: 0 }, null);
    if (mode === '抛错') throw new Error('failed');
    return { ok: mode === '成功' };
  });
  expect(await run()).toBe(true);
  expect(host.routing.checkUse).toHaveBeenCalledWith(job, 'fake', 'a');
  expect(host.routing.checkResumeAccount).toHaveBeenCalledOnce();
  expect(item.gen.peakContextTokens).toBeUndefined();
  expect(job.lastContextTokens).toBe(200000);
  expect(job.queue).toMatchObject([{ text: expect.stringContaining('note'), compact: 'resume' }, { text: 'next' }]);
  expect(!!job.compactDisabled).toBe(mode !== '成功');
  expect(host.changed).toHaveBeenCalledTimes(1);
  expect(item.emit).toHaveBeenCalledTimes(3);
});

it.each(['关闭', '排空', '换代'])('压缩迟到返回：%s 后不续接，不清新控制器', async mode => {
  const { compact, host, run, job, item } = setup();
  const next = new AbortController();
  compact.mockImplementation(async () => {
    if (mode === '换代') {
      job.gen = newGen();
      job.compacting = true;
      job.compactRunning = true;
    }
    if (mode === '关闭') {
      item.live.mockReturnValue(false);
      host.closing.mockReturnValue(true);
    }
    if (mode === '排空') host.draining.mockReturnValue(true);
    job.cur = next;
    return { ok: true };
  });
  expect(await run()).toBe(false);
  expect(job.cur).toBe(next);
  expect(job.compacting).toBe(mode === '换代');
  expect(job.compactRunning).toBe(mode === '换代');
  expect(host.stopSilently).toHaveBeenCalledTimes(mode === '关闭' ? 1 : 0);
  expect(host.pause).toHaveBeenCalledTimes(mode === '排空' ? 1 : 0);
  expect(job.queue).toHaveLength(1);
});

it('直接交出后端的 Promise，排空抛错时先暂停再清理', async () => {
  const { compact, begin, host, job } = setup();
  const pending = Promise.reject(new Error('drain'));
  compact.mockReturnValueOnce(pending);
  const plan = begin();
  if (typeof plan === 'boolean') throw new Error('未调用压缩');
  expect(plan.pending).toBe(pending);
  host.draining.mockReturnValue(true);
  host.pause.mockImplementation(() => {
    expect(job.compactRunning).toBe(true);
    expect(job.cur).not.toBeNull();
  });
  const error = await pending.catch(e => e);
  expect(plan.finish({ error })).toBe(false);
  expect(host.pause).toHaveBeenCalledOnce();
  expect(job.compactRunning).toBe(false);
  expect(job.cur).toBeNull();
});

async function drainOnResume(mode: string) {
  const order: string[] = [];
  const prompts: string[] = [];
  let drain: ReturnType<DelegateJobs['drain']> | undefined;
  let ticks = 0;
  let resumedAt = -1;
  const backend: DelegateBackend = {
    id: 'codex', label: 'fake', available: () => true, models: async () => ({ models: [], current: null, at: 0 }),
    compact: () => {
      if (mode === '同步抛错') throw new Error('sync');
      if (mode === '异步抛错') return Promise.reject(new Error('async'));
      return Promise.resolve({ ok: mode === '成功' });
    },
    run: async opts => {
      prompts.push(opts.prompt);
      opts.onSession?.('sess', 'acc');
      if (prompts.length === 1) {
        opts.onUsage?.({ id: 'p', turn: 1, input: 200000, read: 0, create: 0, rate: 0 }, 200000);
        return { stopReason: 'cancelled', response: '', sessionId: 'sess', toolCalls: 0 };
      }
      order.push('run');
      if (mode === '不支持') delete backend.compact;
      return { stopReason: 'end_turn', response: 'handoff-note', sessionId: 'sess', toolCalls: 0 };
    },
  };
  const jobs = new DelegateJobs({ git: async () => '', limiter: new WorkspaceLimiter(), onEvents: events => {
    for (const event of events) {
      if (!isDelegateCompactEvent(event)) continue;
      if (event.phase === 'compacting') queueMicrotask(() => {
        ticks++;
        queueMicrotask(() => { ticks++; });
      });
      if (event.phase === 'resumed') {
        resumedAt = ticks;
        queueMicrotask(() => {
          order.push('drain');
          drain = jobs.drain({ timeoutMs: 1000 });
        });
      }
    }
  } });
  try {
    await jobs.callTool('AgentStart', { type: 'general-purpose', prompt: 'p', description: '压缩' },
      { cwd: '/work', backend, agents: { configDir: '', cwd: '', disabled: [] } }, 'tu-drain', new AbortController().signal);
    await jobs['table'].all[0]!.gen.done;
    return { order, resumedAt, resumed: prompts[2]?.includes('handoff-note') ?? false, report: await drain, cid: jobs.list()[0]?.conversationId };
  } finally { jobs.abortAll(); }
}

it.each(['成功', '返回失败', '异步抛错', '同步抛错', '不支持'])('压缩%s：resumed 后微任务排空不抢走续接项', async mode => {
  const { order, resumedAt, resumed, report, cid } = await drainOnResume(mode);
  expect(report).toEqual({ finished: [cid], paused: [], forced: [] });
  expect(order).toEqual(['run', 'drain', 'run']);
  expect(resumed).toBe(true);
  expect(resumedAt).toBe(mode === '不支持' || mode === '同步抛错' ? 0 : 1);
});
