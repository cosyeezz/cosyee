import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BackendRunOptions, DelegateBackend } from './backend.js';
import { DelegateJobs, type DelegateJobsOptions } from './jobs.js';
import type { DelegateCtx } from './jobTypes.js';
import { accountLimiterKey, WorkspaceLimiter } from './limiter.js';
import { QuotaMemory } from './quota.js';
import type { DelegateIdRecord } from './record.js';
import { runDefaults } from './routing.js';

let cwd: string;
const managers: DelegateJobs[] = [];
beforeEach(() => { cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-routing-')); });
afterEach(() => {
  for (const jobs of managers.splice(0)) jobs.abortAll();
  fs.rmSync(cwd, { recursive: true, force: true });
});

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

function fixture(from = 'a', to = from, opts: DelegateJobsOptions = {}) {
  const limiter = opts.limiter ?? new WorkspaceLimiter(1);
  const rec: DelegateIdRecord = {
    backend: 'claude', group: 'claude', accountId: from, sessionId: 'saved', agent: 'general-purpose', cwd, createdAt: 1,
  };
  const run = vi.fn(async (o: BackendRunOptions) => ({
    stopReason: 'end_turn', response: 'ok', sessionId: o.sessionId!, accountId: o.accountId!, toolCalls: 0,
  }));
  const backend: DelegateBackend = { id: 'claude', label: 'fake', available: () => true, models: vi.fn(), run };
  const ctx: DelegateCtx = {
    cwd, backend, agents: { cwd, configDir: cwd, disabled: [] },
    routeDeps: { backendFor: () => backend, accountsForGroup: () => [to] },
  };
  const saveId = vi.fn(async () => {});
  const leases: { id: string; release: ReturnType<typeof vi.fn> }[] = [];
  const jobs = new DelegateJobs({
    limiter, quota: new QuotaMemory(), ids: { readId: async () => rec, saveId },
    git: async () => { throw new Error('no git'); },
    useAccount: ({ id }) => {
      const release = vi.fn();
      leases.push({ id, release });
      return { generation: 1, release };
    },
    ...opts,
  });
  managers.push(jobs);
  const resume = () => jobs.callTool('delegate', {
    conversation_id: 'dlg_' + from.repeat(24), prompt: 'continue', run_in_background: false,
  }, ctx, 'tool', new AbortController().signal);
  const key = (id: string) => accountLimiterKey('claude', id);
  const active = (id: string) => limiter.activeCount(key(id));
  const held = () => leases.filter(l => !l.release.mock.calls.length).map(l => l.id);
  const clear = () => vi.waitFor(() => {
    for (const id of [from, to]) {
      expect(active(id)).toBe(0);
      expect(limiter.waitingCount(key(id))).toBe(0);
    }
    for (const lease of leases) expect(lease.release).toHaveBeenCalledOnce();
  });
  return { jobs, resume, run, rec, saveId, backend, limiter, key, active, held, clear, leases };
}

it.each(['取消', '超时'])('排队%s后移除等待，不取得账号占用', async mode => {
  const h = fixture('a', 'a', { maxJobMs: mode === '超时' ? 100 : 5000 });
  const key = h.key('a');
  const release = h.limiter.tryAcquire(key)!;
  try {
    const result = h.resume();
    await vi.waitFor(() => expect(h.limiter.waitingCount(key)).toBe(1), { interval: 5 });
    if (mode === '取消') expect(h.jobs.stopByToolUse('tool')).toBe(true);
    await result;
    expect(h.jobs.list()[0]?.state).toBe(mode === '取消' ? 'stopped' : 'error');
    if (mode === '超时') expect(h.jobs.list()[0]?.error).toBe('超时');
    expect(h.limiter.waitingCount(key)).toBe(0);
    expect(h.leases).toHaveLength(0);
    expect(h.run).not.toHaveBeenCalled();
  } finally {
    release();
  }
  await h.clear();
});

it.each(['停止', '排空'])('刚排到名额就%s：归还名额，不启动后端', async mode => {
  const h = fixture();
  const release = h.limiter.tryAcquire(h.key('a'))!;
  const result = h.resume();
  await vi.waitFor(() => expect(h.limiter.waitingCount(h.key('a'))).toBe(1), { interval: 5 });
  release(); // 名额已转给排队的任务，它还没来得及继续执行
  expect(h.active('a')).toBe(1);
  if (mode === '停止') h.jobs.stopByToolUse('tool');
  else await h.jobs.drain({ timeoutMs: 1000 });
  await vi.waitFor(() => expect(h.active('a')).toBe(0));
  expect(h.run).not.toHaveBeenCalled();
  if (mode === '排空') h.jobs.cancelDrain();
  await result;
  expect(h.run).toHaveBeenCalledTimes(mode === '排空' ? 1 : 0);
  await h.clear();
});

it('还没去取名额就排空：不拖住排空，恢复后才启动', async () => {
  let drained: ReturnType<DelegateJobs['drain']> | undefined;
  const h = fixture('a', 'a', { onChange: () => {
    if (h.jobs.list()[0]?.state === 'running') drained ??= h.jobs.drain({ timeoutMs: 300 });
  } });
  const result = h.resume();
  await vi.waitFor(() => expect(drained).toBeDefined(), { interval: 5 });
  expect(await drained).toEqual({ paused: [], finished: [], forced: [] });
  expect(h.jobs.list()[0]?.state).toBe('running');
  expect(h.run).not.toHaveBeenCalled();
  h.jobs.cancelDrain();
  await result;
  expect(h.run).toHaveBeenCalledOnce();
  await h.clear();
});

it('排队时开始关闭：拿到名额后立即归还并结束等待，不启动后端，保留运行状态供下次续跑', async () => {
  const h = fixture();
  const release = h.limiter.tryAcquire(h.key('a'))!;
  const settled = vi.fn();
  void h.resume().then(settled);
  await vi.waitFor(() => expect(h.limiter.waitingCount(h.key('a'))).toBe(1), { interval: 5 });
  h.jobs.beginClosing();
  release();
  await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
  expect(h.run).not.toHaveBeenCalled();
  expect(h.jobs.list()[0]?.state).toBe('running');
  await h.clear();
});

it('激活占用抛错时归还已登记名额', async () => {
  const useAccount = vi.fn(() => { throw new Error('failed'); });
  const h = fixture('a', 'a', { useAccount });
  expect((await h.resume()).isError).toBe(true);
  expect(useAccount).toHaveBeenCalledOnce();
  expect(h.run).not.toHaveBeenCalled();
  await h.clear();
});

it.each(['迁移抛错', '迁移中会话改绑'])('%s时不提交目标，归还两端占用和名额', async mode => {
  const migration = gate();
  const h = fixture('a', 'b', { migrate: async () => {
    await migration.wait;
    if (mode === '迁移抛错') throw new Error('failed');
    return { ok: true, sessionId: 'new' };
  } });
  const forget = h.backend.forgetSession = vi.fn();
  const result = h.resume();
  try {
    await vi.waitFor(() => expect(h.held()).toEqual(['a', 'b']));
    if (mode === '迁移中会话改绑') h.rec.sessionId = 'rebound';
  } finally {
    migration.open();
  }
  expect((await result).isError).toBe(true);
  expect(forget).not.toHaveBeenCalled();
  expect(h.saveId).not.toHaveBeenCalled();
  expect(h.run).not.toHaveBeenCalled();
  await h.clear();
});

it('后端运行抛错时归还名额与账号占用', async () => {
  const h = fixture();
  h.run.mockRejectedValueOnce(new Error('invalid argument'));
  expect((await h.resume()).isError).toBe(true);
  expect(h.run).toHaveBeenCalledOnce();
  expect(h.leases.length).toBeGreaterThan(0);
  await h.clear();
});

it('运行中停用账号不打断本次后端请求', async () => {
  let disabled = false;
  const h = fixture('a', 'a', { isAccountDisabled: () => disabled });
  const exit = gate();
  h.run.mockImplementationOnce(async () => {
    await exit.wait;
    return { stopReason: 'end_turn', response: 'ok', sessionId: 'saved', accountId: 'a', toolCalls: 0 };
  });
  const result = h.resume();
  try {
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledOnce());
    disabled = true;
    expect(h.jobs.list()[0]?.state).toBe('running');
    expect(h.held()).toEqual(['a']);
  } finally {
    exit.open();
  }
  expect((await result).isError).toBeUndefined();
  expect(h.run).toHaveBeenCalledOnce();
  await h.clear();
});

it('用户停止后只提前还名额，后端退场才且仅归还一次占用', async () => {
  const h = fixture('a', 'a', { prevRunWaitMs: 5 });
  const exit = gate();
  h.run.mockImplementationOnce(async () => {
    await exit.wait;
    return { stopReason: 'cancelled', response: '', sessionId: 'saved', accountId: 'a', toolCalls: 0 };
  });
  const result = h.resume();
  try {
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledOnce());
    expect(h.jobs.stopByToolUse('tool')).toBe(true);
    await vi.waitFor(() => expect(h.active('a')).toBe(0));
    expect(h.held()).toEqual(['a']);
  } finally {
    exit.open();
  }
  await result;
  await h.clear();
});

it('旧一代迟到退场不动新一代的名额登记', async () => {
  const h = fixture('a', 'a', { prevRunWaitMs: 5 });
  const exits = [gate(), gate()];
  for (const exit of exits) h.run.mockImplementationOnce(async () => {
    await exit.wait;
    return { stopReason: 'cancelled', response: '', sessionId: 'saved', accountId: 'a', toolCalls: 0 };
  });
  const results = [h.resume()];
  try {
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    h.jobs.stopByToolUse('tool');
    await results[0];
    results.push(h.resume());
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(2));
    exits[0]!.open();
    await vi.waitFor(() => expect(h.held()).toEqual(['a']));
    expect(h.active('a')).toBe(1);
    h.jobs.stopByToolUse('tool');
    await vi.waitFor(() => expect(h.active('a')).toBe(0));
    expect(h.held()).toEqual(['a']);
  } finally {
    for (const exit of exits) exit.open();
  }
  await Promise.all(results);
  await h.clear();
});

it('两个满额账号互换不等待，运行时只计新名额', async () => {
  const limiter = new WorkspaceLimiter(1);
  const migration = gate();
  const exit = gate();
  const migrate = vi.fn(async () => {
    await migration.wait;
    return { ok: true as const, sessionId: 'moved' };
  });
  const a = fixture('a', 'b', { limiter, migrate });
  const b = fixture('b', 'a', { limiter, migrate });
  for (const h of [a, b]) h.run.mockImplementationOnce(async o => {
    await exit.wait;
    return { stopReason: 'end_turn', response: 'ok', sessionId: 'moved', accountId: o.accountId!, toolCalls: 0 };
  });
  const results = Promise.all([a.resume(), b.resume()]);
  try {
    await vi.waitFor(() => expect(migrate).toHaveBeenCalledTimes(2));
    expect([a.active('a'), a.active('b')]).toEqual([1, 1]);
    migration.open();
    await vi.waitFor(() => expect([a.run.mock.calls.length, b.run.mock.calls.length]).toEqual([1, 1]));
    expect([a.held(), b.held()]).toEqual([['b'], ['a']]);
    expect(a.saveId).toHaveBeenCalledOnce();
    expect(b.saveId).toHaveBeenCalledOnce();
    expect([a.active('a'), a.active('b')]).toEqual([1, 1]);
  } finally {
    migration.open();
    exit.open();
  }
  for (const result of await results) expect(result.isError).toBeUndefined();
  await Promise.all([a.clear(), b.clear()]);
});

it('智能体自带强度只作兜底，不接受强度的 Kiro 不传', () => {
  const agent = { name: 'custom', effort: 'high' } as Parameters<typeof runDefaults>[0];
  for (const id of ['codex', 'agy', 'pi']) expect(runDefaults(agent, id, null, false).fallbackEffort).toBe('high');
  expect(runDefaults(agent, 'kirocli', { model: 'm', effort: null }, false)).toEqual({
    resolvedDefaults: { model: 'm', effort: null }, fallbackEffort: undefined,
  });
});
