import { expect, it, vi } from 'vitest';
import type { BackendCompactOptions, DelegateBackend } from './backend.js';
import { compactAfterHandoff } from './compact.js';
import { newGen } from './job.js';
import type { DelegateCtx, Job } from './jobTypes.js';

function setup() {
  const compact = vi.fn(async (_opts: BackendCompactOptions) => ({ ok: true }));
  const runner = { id: 'fake', available: () => true, compact } as unknown as DelegateBackend;
  const gen = newGen();
  gen.activeRunner = runner;
  const job = {
    gen, conversationId: 'task', compactNote: 'note', queue: [{ text: 'next', steer: false }],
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
  return { compact, bound, job, host, item, run: () => compactAfterHandoff(item, done, host) };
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
    expect(opts).toMatchObject({ taskId: 'task', parentSessionId: 'parent', sessionId: 's', accountId: 'a' });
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
    if (mode === '换代') job.gen = newGen();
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
  expect(host.stopSilently).toHaveBeenCalledTimes(mode === '关闭' ? 1 : 0);
  expect(host.pause).toHaveBeenCalledTimes(mode === '排空' ? 1 : 0);
  expect(job.queue).toHaveLength(1);
});
