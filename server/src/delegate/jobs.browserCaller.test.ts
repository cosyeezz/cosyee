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
import { DelegateJobs } from './jobs.js';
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
  const args = { type: 'research', description: 'd', prompt: 'p' };
  const mk = (run: (o: BackendRunOptions) => Promise<BackendResult>) => ({
    jobs: new DelegateJobs({ run, git: noGit, limiter: new WorkspaceLimiter(), retryDelaysMs: [0, 0, 0] }),
    ctx: ctxOf(run),
  });

  it('成功：后端拿到 taskId（与受理回执一致），结束后按它的调用方标识释放；并行的两个委派互不相同', async () => {
    const released: string[] = [];
    setBrowserCallerReleaser((c) => void released.push(c));
    const seen: string[] = [];
    const run = vi.fn(async (o: BackendRunOptions) => {
      seen.push(o.taskId ?? '');
      return ok;
    });
    const { jobs, ctx } = mk(run);
    const receipts = await Promise.all([
      jobs.callTool('AgentStart', args, ctx, 'tu-1', new AbortController().signal),
      jobs.callTool('AgentStart', args, ctx, 'tu-2', new AbortController().signal),
    ]);
    await Promise.all(jobs['table'].all.map(j => j.loopP));
    expect(seen).toEqual(receipts.map(r => JSON.parse(r.content[0].text).task_id));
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
    await jobs.callTool('AgentStart', args, ctx, 'tu-1', new AbortController().signal);
    await jobs['table'].all[0]!.loopP;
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
        }),
    );
    const { jobs, ctx } = mk(run);
    const receipt = await jobs.callTool('AgentStart', args, ctx, 'tu-1', ac.signal);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const { session_id, task_id } = JSON.parse(receipt.content[0].text);
    await jobs.callTool('AgentCancel', { session_id, task_id }, ctx, 'stop', ac.signal);
    await jobs['table'].all[0]!.loopP;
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

    const old = await go('AgentStart', args, 'old');
    await vi.waitFor(() => expect(finish).toHaveLength(1));
    const previous = loops();
    const cid = jobs.list()[0]!.conversationId;
    const { task_id } = JSON.parse(old.content[0].text);
    await go('AgentCancel', { session_id: cid, task_id }, 'stop');
    const next = await go('AgentAppend', { session_id: cid, message: '继续' }, 'second');
    const taskCaller = browserCallerOf(JSON.parse(next.content[0].text).task_id);
    await vi.waitFor(() => expect(finish).toHaveLength(2));
    finish[0]!(ok);
    await vi.waitFor(() => expect(released).toEqual([browserCallerOf(task_id)]));
    expect(browserCallerInfo(taskCaller)?.parentCaller).toBe(parent);
    expect(browserCallerInfo(procCaller)?.parentCaller).toBe(parent);

    const previousSecond = loops();
    finish[1]!(ok);
    await vi.waitFor(() => expect(released).toEqual([browserCallerOf(task_id), taskCaller, procCaller]));
    expect(browserCallerInfo(taskCaller)?.parentCaller).toBe(parent);
    expect(browserCallerInfo(procCaller)?.parentCaller).toBe(parent);
    finishCleanup();
    await Promise.all([previous, previousSecond]);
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
    let taskId = '';

    const run = vi.fn(async (o: BackendRunOptions) => {
      convId = jobs.list()[0]!.conversationId;
      taskId = o.taskId ?? '';
      seenTaskInfo = browserCallerInfo(browserCallerOf(taskId));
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
      'AgentStart',
      { type: 'research', description: '查网页资料', prompt: 'p' },
      ctx,
      'tu-pool',
      new AbortController().signal,
    );

    await jobs['table'].all[0]!.loopP;
    const expectedParent = sessionCallerOf('parent-session-1');
    expect(seenTaskInfo).toEqual({
      caller: browserCallerOf(taskId),
      kind: 'delegate',
      conversationId: convId,
      parentCaller: expectedParent,
      label: '查网页资料',
    });
    expect(seenReverseBeforeSession).toBe(browserCallerOf(taskId));
    expect(seenProcInfo).toEqual({
      caller: 'p1234567890',
      kind: 'delegate',
      conversationId: convId,
      parentCaller: expectedParent,
      label: '查网页资料',
    });
    expect(seenReverseAfterSession).toBe('p1234567890');

    // 任务结束后注销并释放
    expect(browserCallerInfo(browserCallerOf(taskId))).toBeNull();
    expect(browserCallerInfo('p1234567890')).toBeNull();
    expect(findBrowserCaller(convId)).toBeNull();
    expect(released).toContain(browserCallerOf(taskId));
    expect(released).toContain('p1234567890');
  });
});
