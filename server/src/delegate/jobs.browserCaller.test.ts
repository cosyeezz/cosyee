import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserCallerOf, setBrowserCallerReleaser } from '../browser/caller.js';
import type { BackendResult, BackendRunOptions, DelegateBackend } from './backend.js';
import type { GitRunner } from './context.js';
import { type DelegateCtx, DelegateJobs } from './jobs.js';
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

afterEach(() => setBrowserCallerReleaser(null));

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
});
