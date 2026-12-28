import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  browserCallerInfo,
  browserCallerOf,
  clearBrowserCallers,
  findBrowserCaller,
  sessionCallerOf,
  setBrowserCallerReleaser,
} from '../browser/caller.js';
import type { BackendResult, BackendRunOptions, DelegateBackend } from './backend.js';
import type { GitRunner } from './context.js';
import { DelegateJobs } from './jobsFixture.js';
import type { DelegateCtx } from './jobTypes.js';
import { WorkspaceLimiter } from './limiter.js';

const noGit: GitRunner = async () => {
  throw new Error('no git');
};
const ok: BackendResult = { stopReason: 'end_turn', response: 'ok', sessionId: 'bs-1', toolCalls: 0 };

function ctxOf(run: (o: BackendRunOptions) => Promise<BackendResult>): DelegateCtx {
  const backend: DelegateBackend = {
    id: 'fake',
    label: 'Fake',
    available: () => true,
    models: async () => ({ models: [], current: null, at: 0 }),
    run,
  };
  return { cwd: '/work', backend, agents: { configDir: '', cwd: '', disabled: [] } };
}

afterEach(() => {
  setBrowserCallerReleaser(null);
  clearBrowserCallers();
});

describe('委派结束时释放浏览器调用方', () => {
  const args = { agent: 'research', description: 'd', prompt: 'p', run_in_background: false };
  const mk = (run: (o: BackendRunOptions) => Promise<BackendResult>) => ({
    jobs: new DelegateJobs({ run, git: noGit, limiter: new WorkspaceLimiter(), retryDelaysMs: [0, 0, 0] }),
    ctx: ctxOf(run),
  });

  it('成功：后端拿到 taskId（= conversation_id），结束后按它的调用方标识释放；并行的两个委派互不相同', async () => {
    const released: string[] = [];
    setBrowserCallerReleaser((c) => void released.push(c));
    const seen: string[] = [];
    const run = vi.fn(async (o: BackendRunOptions) => {
      seen.push(o.taskId ?? '');
      return ok;
    });
    const { jobs, ctx } = mk(run);
    await Promise.all([
      jobs.callTool('delegate', args, ctx, 'tu-1', new AbortController().signal),
      jobs.callTool('delegate', args, ctx, 'tu-2', new AbortController().signal),
    ]);
    expect(seen).toHaveLength(2);
    expect(new Set(seen).size).toBe(2);
    expect(released.sort()).toEqual(seen.map(browserCallerOf).sort());
  });

  it('失败（后端抛错）也释放', async () => {
    const released: string[] = [];
    setBrowserCallerReleaser((c) => void released.push(c));
    const run = vi.fn(async (): Promise<BackendResult> => {
      throw new Error('boom');
    });
    const { jobs, ctx } = mk(run);
    await jobs.callTool('delegate', args, ctx, 'tu-1', new AbortController().signal);
    expect(released.length).toBeGreaterThanOrEqual(1);
    expect(new Set(released).size).toBe(1);
  });

  it('被停止（abort）也释放', async () => {
    const released: string[] = [];
    setBrowserCallerReleaser((c) => void released.push(c));
    const ac = new AbortController();
    const run = vi.fn(
      (o: BackendRunOptions) =>
        new Promise<BackendResult>((_, reject) => {
          o.signal.addEventListener('abort', () => reject(new Error('aborted')));
          setTimeout(() => ac.abort(), 5);
        }),
    );
    const { jobs, ctx } = mk(run);
    await jobs.callTool('delegate', args, ctx, 'tu-1', ac.signal);
    expect(released.length).toBeGreaterThanOrEqual(1);
  });

  it('上一代迟到的 finally 不释放新版的任务级和进程级 caller；清理期间保留父会话登记', async () => {
    const procCaller = 'p1234567890';
    const finish: Array<(result: BackendResult) => void> = [];
    const run = (o: BackendRunOptions) => {
      o.onSession?.('bs-1');
      return new Promise<BackendResult>((resolve) => finish.push(resolve));
    };
    const parent = sessionCallerOf('parent-session-race');
    const ctx = ctxOf(run);
    ctx.backend.processFor = () => ({ pid: 999, activeSessions: 1, exclusive: true, browserCaller: procCaller });
    const jobs = new DelegateJobs({
      sessionId: 'parent-session-race', git: noGit, limiter: new WorkspaceLimiter(), prevRunWaitMs: 10,
    });
    const signal = new AbortController().signal;
    const go = (tool: string, input: object, id: string) => jobs.callTool(tool, input, ctx, id, signal);
    const loops = () => (jobs as unknown as { table: { all: { loopP: Promise<void> }[] } }).table.all[0]!.loopP;
    const released: string[] = [];
    let finishCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => { finishCleanup = resolve; });
    setBrowserCallerReleaser((c) => {
      released.push(c);
      expect(browserCallerInfo(c)?.parentCaller).toBe(parent);
      return cleanup;
    });

    await go('delegate', { ...args, run_in_background: true }, 'old');
    await vi.waitFor(() => expect(finish).toHaveLength(1));
    const previous = loops();
    const cid = jobs.list()[0]!.conversationId;
    const taskCaller = browserCallerOf(cid);
    await go('delegate_stop', { conversation_id: cid }, 'stop');
    await go('delegate_send', { conversation_id: cid, message: '继续' }, 'second');
    await vi.waitFor(() => expect(finish).toHaveLength(2));
    finish[0]!(ok);
    await previous;
    expect(released).toEqual([]);
    expect(browserCallerInfo(taskCaller)?.parentCaller).toBe(parent);
    expect(browserCallerInfo(procCaller)?.parentCaller).toBe(parent);

    const previousSecond = loops();
    finish[1]!(ok);
    await vi.waitFor(() => expect(released).toEqual([taskCaller, procCaller]));
    expect(browserCallerInfo(taskCaller)?.parentCaller).toBe(parent);
    expect(browserCallerInfo(procCaller)?.parentCaller).toBe(parent);
    finishCleanup();
    await previousSecond;
    expect(browserCallerInfo(taskCaller)).toBeNull();
    expect(browserCallerInfo(procCaller)).toBeNull();
  });

  it('任务开始登记调用方信息（含 parentCaller 与 label），池化后端拿到进程后登记进程级 caller，结束时注销', async () => {
    const released: string[] = [];
    setBrowserCallerReleaser((c) => void released.push(c));

    let seenTaskInfo: ReturnType<typeof browserCallerInfo> = null;
    let seenProcInfo: ReturnType<typeof browserCallerInfo> = null;
    let seenReverseBeforeSession: string | null = null;
    let seenReverseAfterSession: string | null = null;
    let convId = '';

    const run = vi.fn(async (o: BackendRunOptions) => {
      convId = o.taskId ?? '';
      seenTaskInfo = browserCallerInfo(browserCallerOf(convId));
      seenReverseBeforeSession = findBrowserCaller(convId);
      o.onSession?.('bs-pool-1', 'acc-1');
      seenProcInfo = browserCallerInfo('p1234567890');
      seenReverseAfterSession = findBrowserCaller(convId);
      return { ...ok, sessionId: 'bs-pool-1' };
    });

    const backend: DelegateBackend = {
      id: 'agy',
      label: 'Agy',
      available: () => true,
      models: async () => ({ models: [], current: null, at: 0 }),
      run,
      processFor: (sid) =>
        sid === 'bs-pool-1' ? { pid: 999, activeSessions: 1, exclusive: true, browserCaller: 'p1234567890' } : null,
    };
    const ctx: DelegateCtx = { cwd: '/work', backend, agents: { configDir: '', cwd: '', disabled: [] } };
    const jobs = new DelegateJobs({
      sessionId: 'parent-session-1',
      git: noGit,
      limiter: new WorkspaceLimiter(),
      retryDelaysMs: [0, 0, 0],
    });

    await jobs.callTool(
      'delegate',
      { agent: 'research', description: '查网页资料', prompt: 'p', run_in_background: false },
      ctx,
      'tu-pool',
      new AbortController().signal,
    );

    const expectedParent = sessionCallerOf('parent-session-1');
    expect(seenTaskInfo).toEqual({
      caller: browserCallerOf(convId),
      kind: 'delegate',
      conversationId: convId,
      parentCaller: expectedParent,
      label: '查网页资料',
    });
    expect(seenReverseBeforeSession).toBe(browserCallerOf(convId));
    expect(seenProcInfo).toEqual({
      caller: 'p1234567890',
      kind: 'delegate',
      conversationId: convId,
      parentCaller: expectedParent,
      label: '查网页资料',
    });
    expect(seenReverseAfterSession).toBe('p1234567890');

    // 任务结束后注销并释放
    expect(browserCallerInfo(browserCallerOf(convId))).toBeNull();
    expect(browserCallerInfo('p1234567890')).toBeNull();
    expect(findBrowserCaller(convId)).toBeNull();
    expect(released).toContain(browserCallerOf(convId));
    expect(released).toContain('p1234567890');
  });
});
