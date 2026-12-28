import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { delegateRouteOf, type DelegateRunRoute } from '@cosyee/shared';
import { DelegateRecorder } from './recordFixture.js';
import * as ledger from '../ledger/collect/delegate.js';
import { BackendError, type BackendRunOptions, type DelegateBackend } from './backend.js';
import { DelegateJobs, type DelegateJobsOptions } from './jobsFixture.js';
import type { DelegateCtx } from './jobTypes.js';
import { accountLimiterKey, WorkspaceLimiter } from './limiter.js';
import { QuotaMemory } from './quota.js';
import type { DelegateIdRecord } from './record.js';
import { runDefaults } from './routing.js';

// 服务端测试没有网页图标别名；统计文案仍走真实组件导出。
vi.mock('../../../web/src/ui/icons/Icon.tsx', () => ({ Icon: vi.fn() }));

let cwd: string;
const managers: DelegateJobs[] = [];
beforeEach(() => { cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-delegate-routing-')); });
afterEach(async () => {
  vi.restoreAllMocks();
  for (const jobs of managers.splice(0)) jobs.abortAll();
  await DelegateRecorder.closeAll();
  expect(path.dirname(cwd)).toBe(os.tmpdir());
  expect(path.basename(cwd)).toMatch(/^cosyee-delegate-routing-/);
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
  const owns = vi.fn(() => true);
  const jobs = new DelegateJobs({
    limiter, quota: new QuotaMemory(), ids: { owns, readId: async () => rec, saveId },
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
  return { jobs, ctx, resume, run, rec, owns, saveId, backend, limiter, key, active, held, clear, leases };
}

function newRetry(lease: boolean, pinned: boolean, options: DelegateJobsOptions = {}) {
  const h = fixture('aaaa', 'bbbb', { ids: undefined, retryDelaysMs: [0], ...(!lease && { useAccount: undefined }), ...options });
  const defaults = { model: null, effort: null };
  h.ctx.route = () => ({ backend: h.backend, accountId: 'aaaa', group: 'claude', defaults,
    route: { backend: 'claude', group: 'claude', ...defaults } });
  h.ctx.routeDeps!.accountsForGroup = () => ['aaaa', 'bbbb'];
  const start = () => h.jobs.callTool('delegate', { agent: 'research', prompt: 'test', run_in_background: false,
    ...(pinned && { account_id: 'aaaa' }) }, h.ctx, 'tool', new AbortController().signal);
  return { ...h, start };
}

it.each([true, false])('指定账号同代追加拒绝后端改绑，注入占用=%s', async lease => {
  const h = newRetry(lease, true);
  const done = gate();
  h.run.mockImplementationOnce(async () => {
    await done.wait;
    return { sessionId: 'S', accountId: 'bbbb', stopReason: 'end_turn', response: 'ok', toolCalls: 0 };
  });
  const result = h.start();
  try {
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledOnce());
    const sent = await h.jobs.callTool('delegate_send', { conversation_id: h.jobs.list()[0]!.conversationId,
      message: '追加', mode: 'queue' }, h.ctx, 'more', new AbortController().signal);
    expect(sent.isError).toBeUndefined();
  } finally { done.open(); }
  await result;
  expect(h.run).toHaveBeenCalledOnce();
  expect(h.jobs.list()[0]?.error).toBe('委派账号不可用，请重新选择账号');
  expect(h.leases.some(l => l.id === 'bbbb')).toBe(false);
  await h.clear();
});

it('带会话号续接即使指定原账号也拒绝', async () => {
  const h = fixture('aaaa');
  const result = await h.jobs.callTool('delegate', { conversation_id: 'dlg_' + 'a'.repeat(24), account_id: 'aaaa',
    prompt: '继续' }, h.ctx, 'tool', new AbortController().signal);
  expect(JSON.stringify(result)).toContain('account_id 只能用于新建本地委派，不能用于续聊');
  expect(h.run).not.toHaveBeenCalled();
  await h.clear();
});

it.each([true, false])('指定账号重试拒绝后端改绑，注入占用=%s', async lease => {
  const h = newRetry(lease, true);
  h.run.mockRejectedValueOnce(new BackendError('ECONNRESET', 'S', 'bbbb'));
  await h.start();
  expect(h.run.mock.calls.map(([o]) => o.routeAccountId)).toEqual(['aaaa']);
  expect(h.jobs.list()[0]?.error).toBe('委派账号不可用，请重新选择账号');
  expect(h.leases.some(l => l.id === 'bbbb')).toBe(false);
  await h.clear();
});

it.each([true, false])('按更新的会话账号重试，注入占用=%s', async lease => {
  for (const disabled of [true, false]) {
    const h = fixture('a', 'b', { retryDelaysMs: [0], ...(!lease && { useAccount: undefined }) });
    h.ctx.routeDeps!.accountsForGroup = () => ['a', 'b'];
    const checks: string[] = [], seen: unknown[] = [];
    h.backend.accountAvailability = id => {
      checks.push(id);
      return disabled && id === 'b' ? { ok: false, reason: '账号已停用' } : { ok: true };
    };
    h.run.mockImplementationOnce(async () => { checks.length = 0; throw new BackendError('503 Service Unavailable', 'S', 'b'); });
    h.run.mockImplementationOnce(async o => {
      seen.push([o.accountId, o.sessionId, h.active('a'), h.active('b'), h.held()]);
      return { stopReason: 'end_turn', response: 'ok', sessionId: 'S', accountId: 'b', toolCalls: 0 };
    });
    await h.resume();
    expect.soft(checks[0]).toBe('b');
    expect.soft(seen).toEqual(disabled ? [] : [['b', 'S', 0, 1, lease ? ['b'] : []]]);
    if (disabled) {
      expect.soft(h.jobs.list()[0]?.error).toContain('停用');
      expect.soft(h.leases.some(l => l.id === 'b')).toBe(false);
    }
    await h.clear();
  }
});

it('退避期间收到的新账号先等目标名额，放行后复核停用状态', async () => {
  const h = fixture('a', 'b');
  const sleep = gate();
  const waiting = vi.spyOn(h.jobs['execution'], 'sleepAbortable').mockImplementationOnce(async () => {
    await sleep.wait;
    return true;
  });
  h.ctx.routeDeps!.accountsForGroup = () => ['a', 'b'];
  let disabled = false;
  h.backend.accountAvailability = id => disabled && id === 'b' ? { ok: false, reason: '账号已停用' } : { ok: true };
  h.run.mockRejectedValueOnce(new BackendError('503 Service Unavailable', 'saved', 'a'));
  const release = h.limiter.tryAcquire(h.key('b'))!;
  const result = h.resume();
  try {
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
    h.run.mock.calls[0]![0].onSession?.('updated', 'b');
    sleep.open();
    await vi.waitFor(() => expect(h.limiter.waitingCount(h.key('b'))).toBe(1));
    expect(h.active('a')).toBe(0);
    expect(h.held()).toEqual(['a', 'b']);
    disabled = true;
  } finally { sleep.open(); release(); }
  await result;
  expect(h.jobs.list()[0]?.error).toContain('停用');
  expect(h.run).toHaveBeenCalledOnce();
  await h.clear();
});

it.each([true, false])('无会话退避后复核已选账号，注入占用=%s', async lease => {
  for (const pinned of [false, true]) {
    let disabled = false;
    const h = newRetry(lease, pinned, { isAccountDisabled: (_, id) => disabled && id === 'aaaa' });
    vi.spyOn(h.jobs['execution'], 'sleepAbortable').mockImplementationOnce(async () => { disabled = true; return true; });
    h.run.mockRejectedValueOnce(new Error('ECONNRESET'));
    const seen: unknown[] = [];
    h.run.mockImplementationOnce(async o => {
      seen.push([o.routeAccountId, h.active('aaaa'), h.active('bbbb'), h.held()]);
      return { stopReason: 'end_turn', response: 'ok', sessionId: 'S', accountId: 'bbbb', toolCalls: 0 };
    });
    await h.start();
    expect.soft(seen).toEqual(pinned ? [] : [['bbbb', 0, 1, lease ? ['bbbb'] : []]]);
    if (pinned) expect.soft(h.jobs.list()[0]?.error).toContain('不可用');
    else expect.soft(h.jobs.list()[0]?.state).toBe('done');
    await h.clear();
  }
});

it.each([true, false])('无会话退避后无备选，已选账号可用=%s', async available => {
  const h = newRetry(true, false);
  h.ctx.routeDeps!.accountsForGroup = () => ['aaaa'];
  vi.spyOn(h.jobs['execution'], 'sleepAbortable').mockImplementationOnce(async () => {
    h.backend.accountAvailability = () => available ? { ok: true } : { ok: false, reason: '未登录' };
    return true;
  });
  h.run.mockRejectedValueOnce(new Error('ECONNRESET'));
  await h.start();
  expect(h.run.mock.calls.map(([o]) => o.routeAccountId)).toEqual(available ? ['aaaa', 'aaaa'] : ['aaaa']);
  if (!available) expect(h.jobs.list()[0]?.error).toBe('委派账号不可用，请重新选择账号');
  await h.clear();
});

it('同账号重试不换绑或重复保存', async () => {
  const h = fixture('a', 'a', { retryDelaysMs: [0] });
  h.run.mockRejectedValueOnce(new BackendError('503 Service Unavailable', 'saved', 'a'));
  await h.resume();
  expect(h.run).toHaveBeenCalledTimes(2);
  expect(h.saveId).not.toHaveBeenCalled();
  await h.clear();
});

it.each(['消费者', '内部发布'])('回退启动后%s抛错，退出前仍持有名额和账号', async mode => {
  const done = gate();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const h = failedStart(true, { onEvents: events => {
    if (mode === '消费者' && events.some(e => delegateRouteOf(e)?.fallback)) throw new Error('observer');
  } });
  await h.waiting();
  if (mode === '内部发布') vi.spyOn(h.jobs['updates'], 'route').mockImplementation(() => { throw new Error('internal'); });
  h.targetRun.mockImplementationOnce(async o => {
    o.onSession?.('new', 'b');
    await done.wait;
    return { stopReason: 'end_turn', response: 'ok', sessionId: 'new', accountId: 'b', toolCalls: 0 };
  });
  h.release();
  try {
    await vi.waitFor(() => expect(h.targetRun).toHaveBeenCalledOnce());
    expect.soft(h.targetRun.mock.calls[0]![0].signal.aborted).toBe(mode === '内部发布');
    expect.soft(h.limiter.activeCount(h.keyB)).toBe(1);
    expect.soft(h.held()).toEqual(['b']);
    if (mode === '消费者') expect.soft(warn).toHaveBeenCalled();
  } finally { done.open(); }
  await h.result;
  expect(h.jobs.list()[0]?.state).toBe(mode === '消费者' ? 'done' : 'error');
  expect(h.limiter.activeCount(h.keyB)).toBe(0);
  await h.clear();
});

it('首次、改选名额和追加消息事件抛错都只记警告', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const seen: string[] = [];
  const h = fixture('a', 'b', { ids: undefined, onEvents: events => {
    for (const e of events) seen.push(delegateRouteOf(e)?.accountId ?? e.type);
    throw new Error('observer');
  } });
  const defaults = { model: null, effort: null };
  h.ctx.route = () => ({ backend: h.backend, accountId: 'a', group: 'claude', defaults,
    route: { backend: 'claude', group: 'claude', ...defaults } });
  h.run.mockResolvedValue({ stopReason: 'end_turn', response: 'ok', sessionId: 'S', accountId: 'b', toolCalls: 0 });
  const call = (name: string, data: object) => h.jobs.callTool(name, data, h.ctx, name, new AbortController().signal);
  await call('delegate', { agent: 'research', prompt: 'test', run_in_background: false });
  expect(seen.slice(0, 2)).toEqual(['a', 'b']);
  await call('delegate_send', { conversation_id: h.jobs.list()[0]!.conversationId, message: '追加' });
  await h.jobs['table'].all[0]!.loopP;
  expect(seen).toContain('user');
  expect(h.run).toHaveBeenCalledTimes(2);
  expect(h.jobs.list()[0]?.state).toBe('done');
  expect(warn).toHaveBeenCalled();
  await h.clear();
});

function failedStart(fallback: boolean, options: DelegateJobsOptions = {}) {
  let disabled = false;
  const h = fixture('a', 'b', { ids: undefined, isAccountDisabled: (_, id) => disabled && id === 'b', ...options });
  const defaults = { model: null, effort: null };
  h.ctx.route = () => ({ backend: h.backend, accountId: 'a', group: 'claude', defaults,
    route: { backend: 'claude', group: 'claude', ...defaults } });
  h.ctx.routeDeps!.accountsForGroup = () => fallback ? ['a'] : ['a', 'b'];
  const run = vi.fn(async (_o: BackendRunOptions) => ({ stopReason: 'end_turn', response: 'ok', sessionId: 'new', accountId: 'b', toolCalls: 0 }));
  const target = { ...h.backend, id: 'codex', run };
  h.ctx.backendFor = id => id === 'codex' ? target : h.backend;
  if (fallback) h.ctx.fallbackRoute = () => ({ backend: target, group: 'codex', accountId: 'b', defaults });
  h.run.mockRejectedValueOnce(new Error(fallback ? 'invalid argument' : '401 unauthorized'));
  const key = accountLimiterKey(fallback ? 'codex' : 'claude', 'b');
  const release = h.limiter.tryAcquire(key)!;
  const result = h.jobs.callTool('delegate', { agent: 'research', prompt: 'test', run_in_background: false }, h.ctx, 'tool', new AbortController().signal);
  const waiting = () => vi.waitFor(() => expect(h.limiter.waitingCount(key)).toBe(1));
  return { ...h, keyB: key, release, result, waiting, targetRun: run, disable: () => { disabled = true; } };
}

it.each([true, false])('无会话退避换号等名额时目标未登录，注入占用=%s', async lease => {
  let disabled = false;
  const h = newRetry(lease, false, { isAccountDisabled: (_, id) => disabled && id === 'aaaa' });
  vi.spyOn(h.jobs['execution'], 'sleepAbortable').mockImplementationOnce(async () => { disabled = true; return true; });
  h.run.mockRejectedValueOnce(new Error('ECONNRESET'));
  const release = h.limiter.tryAcquire(h.key('bbbb'))!;
  const result = h.start();
  try {
    await vi.waitFor(() => expect(h.limiter.waitingCount(h.key('bbbb'))).toBe(1));
    h.backend.accountAvailability = () => ({ ok: false, reason: '未登录' });
  } finally { release(); }
  await result;
  expect(h.run).toHaveBeenCalledOnce();
  expect(h.jobs.list()[0]?.error).toContain('目标委派账号不可用');
  await h.clear();
});

it('换路线等名额时目标未登录，不启动目标', async () => {
  const h = failedStart(true);
  try {
    await h.waiting();
    h.ctx.backendFor!('codex')!.accountAvailability = () => ({ ok: false, reason: '未登录' });
  } finally { h.release(); }
  await h.result;
  expect(h.targetRun).not.toHaveBeenCalled();
  expect(h.jobs.list()[0]?.error).toContain('目标委派账号不可用');
  expect(h.limiter.activeCount(h.keyB)).toBe(0);
  await h.clear();
});

it.each(['换号', '回退'])('无原会话%s等待期间两次登记会话或停用目标，不启动旧目标', async mode => {
  for (const change of ['改绑', '停用']) {
    const h = failedStart(mode === '回退');
    try {
      await h.waiting();
      if (change === '停用') h.disable();
      else {
        const opts = h.run.mock.calls[0]![0];
        opts.onSession?.('late', 'a');
        opts.onSession?.('latest', 'a');
      }
    } finally { h.release(); }
    expect((await h.result).isError).toBe(true);
    expect(h.jobs.list()[0]?.error).toContain(change === '停用' ? '停用' : '绑定已变化');
    expect(h.run).toHaveBeenCalledOnce();
    expect(h.targetRun).not.toHaveBeenCalled();
    expect(h.limiter.activeCount(h.keyB)).toBe(0);
    await h.clear();
  }
});

it.each(['停止', '放行'])('回退等待时显示目标名额，%s后按实际启动记录统计', async mode => {
  const h = failedStart(true);
  try {
    await h.waiting();
    expect(h.jobs.list()[0]?.tail).toContain('等待 codex/b 的并发名额');
    expect(h.targetRun).not.toHaveBeenCalled();
    if (mode === '停止') h.jobs.stopByToolUse('tool');
  } finally { h.release(); }
  const text = JSON.stringify(await h.result);
  if (mode === '停止') {
    expect(text).not.toContain('重新运行');
    expect(h.jobs.list()[0]?.tail).not.toContain('等待 codex/b');
    expect(h.targetRun).not.toHaveBeenCalled();
  } else {
    expect(text).toContain('已改用默认路线 codex/b 重新运行');
    expect(h.targetRun).toHaveBeenCalledOnce();
  }
  expect(h.limiter.activeCount(h.keyB)).toBe(0);
  await h.clear();
});

function send(h: ReturnType<typeof failedStart>) {
  return h.jobs.callTool('delegate_send', { conversation_id: h.jobs.list()[0]!.conversationId, message: 'continue' },
    h.ctx, 'send', new AbortController().signal);
}

const ok = (accountId: string) => ({ stopReason: 'end_turn', response: 'ok', sessionId: 'B', accountId, toolCalls: 0 });

it('回退提交前保存抛错仍可登记原会话，目标名额和占用归还', async () => {
  const h = failedStart(true);
  await h.waiting();
  vi.spyOn(h.jobs['persistence'], 'saveIdRecord').mockImplementationOnce(() => { throw new Error('commit failed'); });
  h.release();
  expect((await h.result).isError).toBe(true);
  h.run.mock.calls[0]![0].onSession?.('latest', 'a');
  expect(h.jobs['persistence'].getId(h.jobs.list()[0]!.conversationId)).toMatchObject({ sessionId: 'latest', accountId: 'a' });
  expect(h.targetRun).not.toHaveBeenCalled();
  expect(h.limiter.activeCount(h.keyB)).toBe(0);
  await h.clear();
});

it('有会话迁移提交后旧尝试不能覆盖目标', async () => {
  const h = fixture('a', 'b', { migrate: async () => ({ ok: true, sessionId: 'moved' }) });
  h.ctx.routeDeps!.accountsForGroup = () => ['a', 'b'];
  h.run.mockRejectedValueOnce(new Error('401 unauthorized'));
  const release = h.limiter.tryAcquire(h.key('b'))!;
  const result = h.resume();
  try {
    await vi.waitFor(() => expect(h.limiter.waitingCount(h.key('b'))).toBe(1));
  } finally { release(); }
  await Promise.resolve();
  const id = h.jobs.list()[0]!.conversationId;
  const bound = () => h.jobs['persistence'].getId(id);
  expect(bound()).toMatchObject({ accountId: 'b', sessionId: 'moved' });
  h.run.mock.calls[0]![0].onSession?.('stale', 'a');
  expect(bound()).toMatchObject({ accountId: 'b', sessionId: 'moved' });
  expect((await result).isError).not.toBe(true);
  await h.clear();
});

it.each(['换号', '回退'])('%s提交后启动前及启动后，旧回调不能写入，停止后可续接目标', async mode => {
  const record = vi.spyOn(ledger, 'recordDelegateUsage').mockImplementation(() => {});
  const h = failedStart(mode === '回退');
  await h.waiting();
  const job = h.jobs['table'].all[0]!;
  const bound = () => h.jobs['persistence'].getId(job.conversationId);
  const old = h.run.mock.calls[0]![0];
  const target = mode === '回退' ? h.targetRun : h.run;
  const backend = mode === '回退' ? 'codex' : 'claude';
  const started = gate(), exit = gate();
  target.mockImplementationOnce(async o => {
    o.onSession?.('B', 'b'); started.open(); await exit.wait; return ok('b');
  });
  const late = () => {
    old.onSession?.('stale', 'a'); old.onPid?.(2345); old.onModel?.({ model: 'stale' });
    old.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stale' } });
    old.onWarn?.('stale');
  };
  try {
    h.release();
    await Promise.resolve();
    expect(bound()).toMatchObject({ backend, accountId: 'b' });
    expect(target).toHaveBeenCalledTimes(mode === '回退' ? 0 : 1);
    late();
    expect.soft(bound()?.sessionId).toBeUndefined();
    expect.soft(job.gen.activePid).not.toBe(2345);
    expect.soft(job.tail).not.toContain('stale');
    await started.wait;
    const route = job.runRoute;
    late();
    old.onUsage?.({ id: 'pt', turn: 1, input: 10, read: 2, create: 3, rate: 0, tools: [] }, 100);
    expect(record).toHaveBeenCalledOnce();
    expect(record.mock.calls[0]![1]).toMatchObject({ account: 'a', backend: 'claude' });
    expect.soft(job.lastContextTokens).toBeUndefined();
    expect.soft(job.runRoute).toEqual(route);
    expect.soft(job.tail).not.toContain('stale');
    expect.soft(job.gen.activePid).not.toBe(2345);
    expect.soft(bound()).toMatchObject({ backend, accountId: 'b', sessionId: 'B' });
    h.jobs.stopByToolUse('tool');
  } finally { exit.open(); }
  await h.result;
  await h.clear();
  h.ctx.routeDeps!.accountsForGroup = () => ['b'];
  target.mockResolvedValueOnce(ok('b'));
  await send(h);
  await vi.waitFor(() => expect(job.state).toBe('done'));
  expect(target).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'B', accountId: 'b' }));
  await h.clear();
  expect(h.limiter.activeCount(h.keyB)).toBe(0);
});

it.each(['同步抛错', '异步拒绝'])('回退未建会话%s，delegate_send 沿新路线取名额、占用和运行', async mode => {
  const h = failedStart(true);
  await h.waiting();
  const error = new Error('invalid argument');
  if (mode === '同步抛错') h.targetRun.mockImplementationOnce(() => { throw error; });
  else h.targetRun.mockRejectedValueOnce(error);
  h.release();
  expect((await h.result).isError).toBe(true);
  const job = h.jobs['table'].all[0]!;
  if (mode === '同步抛错') {
    expect.soft(job.error).not.toContain('重跑');
    expect.soft(job.fallbackNote).toBeFalsy();
  } else expect(job.fallbackNote).toContain('codex/b');
  await h.clear();
  const release = h.limiter.tryAcquire(h.key('a'))!;
  h.run.mockImplementationOnce(async o => {
    expect(o.routeAccountId).toBe('a'); expect(h.active('a')).toBe(1); expect(h.held()).toEqual(['a']);
    o.onSession?.('B');
    expect(h.jobs['persistence'].getId(job.conversationId)).toMatchObject({ backend: 'claude', accountId: 'a', sessionId: 'B' });
    return ok('a');
  });
  try {
    await send(h);
    await vi.waitFor(() => expect(h.limiter.waitingCount(h.key('a'))).toBe(1));
    expect.soft(job.runRoute).toMatchObject({ backend: 'claude', accountId: 'a' });
  } finally { release(); }
  await vi.waitFor(() => expect(job.state).toBe('done'));
  expect(h.run).toHaveBeenCalledTimes(2);
  expect(h.limiter.activeCount(h.keyB)).toBe(0);
  await h.clear();
});

it.each(['换号', '再次回退'])('回退目标同步抛错后%s不追记失败目标', async mode => {
  const h = failedStart(true);
  await h.waiting();
  h.targetRun.mockImplementationOnce(() => { throw new Error(mode === '换号' ? '401 unauthorized' : 'invalid argument'); });
  h.ctx.routeDeps!.accountsForGroup = () => ['b', 'c'];
  if (mode === '再次回退') h.ctx.fallbackRoute = () => ({ backend: { ...h.backend, id: 'pi', run: h.targetRun },
    accountId: 'c', group: 'pi', defaults: { model: null, effort: null }, fallbackKind: 'chain' });
  h.targetRun.mockResolvedValueOnce(ok('c'));
  h.release();
  const text = JSON.stringify(await h.result);
  expect(h.jobs.list()[0]?.state).toBe('done');
  expect(text).not.toContain('codex/b 重新运行');
  if (mode === '再次回退') expect(text).toContain('pi/c 重新运行');
  expect(h.limiter.activeCount(h.keyB)).toBe(0);
  expect(h.limiter.activeCount(accountLimiterKey(mode === '换号' ? 'codex' : 'pi', 'c'))).toBe(0);
  await h.clear();
});

it.each(['同步', '换号', '同步再回退', '异步再回退', '成功', '同步上报', '无返回', '同步重试', '异步重试'])('回退%s：事件、统计文案和落盘索引只认已启动的目标', async mode => {
  const dock = '../../../web/src/ui/flow/SubagentStatsDock.tsx';
  const { resolveSubagentFallback } = await import(dock);
  const recorder = new DelegateRecorder(cwd);
  const routes: DelegateRunRoute[] = [];
  const h = failedStart(true, { retryDelaysMs: [0], persist: recorder.ports('owner').persist, onEvents: events => {
    for (const event of events) {
      const route = delegateRouteOf(event);
      if (route) routes.push(route);
    }
  } });
  await h.waiting();
  const twice = mode.endsWith('再回退');
  if (mode !== '成功') h.targetRun.mockImplementationOnce(o => {
    o.onModel?.({ model: 'model' });
    if (mode === '同步上报') {
      o.onSession?.('B', 'b');
      expect(routes.some(r => r.fallback)).toBe(false);
      return Promise.resolve(ok('b'));
    }
    if (mode === '无返回') return undefined!;
    const err = new Error(mode.endsWith('重试') ? 'ECONNRESET' : mode === '换号' ? '401 unauthorized' : 'invalid argument');
    if (mode.startsWith('异步')) return Promise.reject(err);
    throw err;
  });
  if (mode === '异步重试') h.targetRun.mockImplementationOnce(o => {
    o.onModel?.({ model: 'model' });
    return Promise.resolve(ok('b'));
  });
  if (twice || mode === '换号') {
    h.ctx.routeDeps!.accountsForGroup = () => ['b', 'c'];
    if (twice) h.ctx.fallbackRoute = () => ({ backend: { ...h.backend, id: 'pi', run: h.targetRun },
      accountId: 'c', group: 'pi', defaults: { model: null, effort: null }, fallbackKind: 'chain' });
    h.targetRun.mockResolvedValueOnce(ok('c'));
  }
  h.release();
  await h.result;
  await h.clear();
  expect(h.limiter['slots'].size).toBe(0);
  await h.jobs['persistence'].flushPersist();
  const job = h.jobs['table'].all[0]!;
  const expected = ['成功', '同步上报', '异步重试'].includes(mode) ? ['b'] : twice ? mode === '异步再回退' ? ['b', 'c'] : ['c'] : [];
  if (mode === '同步上报') expect(job.runRoute?.model).toBe('model');
  if (mode.endsWith('重试')) expect(h.targetRun).toHaveBeenCalledTimes(2);
  expect.soft(routes.filter(r => r.fallback).map(r => r.accountId)).toEqual(expected);
  expect(job.state).toBe(mode === '同步' || mode === '无返回' ? 'error' : 'done');
  expect(job.runRoute).toEqual(routes.at(-1));
  await recorder.close();
  const reopened = new DelegateRecorder(cwd);
  const saved = reopened.readJobs('owner')!.jobs[0]!;
  expect(saved.state).toBe(job.state);
  expect(saved.error ?? '').not.toContain('重跑');
  expect(saved.route).not.toHaveProperty('fallback');
  const index = (await reopened.readIndex('owner'))[0]!;
  expect(index.route).toEqual(job.runRoute);
  for (const route of [job.runRoute, index.route]) {
    const info = resolveSubagentFallback({ run: { delegate: true, route } });
    if (expected.length) expect(info.detail).toContain(`已改用${twice ? '备选账号类型' : '默认路线'}重新运行`);
    else expect(info).toBeNull();
  }
});

it('回退排队中排空暂停清除等待提示', async () => {
  const h = failedStart(true);
  try {
    await h.waiting();
    await h.jobs.drain({ timeoutMs: 100 });
    await h.result;
    expect(h.jobs.list()[0]).toMatchObject({ state: 'paused', tail: '' });
    expect(h.limiter.waitingCount(h.keyB)).toBe(0);
  } finally { h.release(); }
  expect(h.limiter.activeCount(h.keyB)).toBe(0);
  await h.clear();
});

it('同批千人只计算千次提示，取消和放行后不回写，多账号每批只通知一次', async () => {
  const h = fixture();
  const routing = h.jobs['routing'];
  const a = h.limiter.tryAcquire('a')!, b = h.limiter.tryAcquire('b')!;
  const changed = vi.fn(), counts = vi.spyOn(h.limiter, 'runningCount');
  const noteFor = vi.fn((s: string) => s);
  const controllers = Array.from({ length: 1002 }, () => new AbortController());
  const waits = controllers.map((ac, i) => routing['request'](String(i), i === 1001 ? ['a', 'b'] : ['a'], () => 1, noteFor)
    .wait(ac.signal, note => changed(i, note)));
  controllers[1]!.abort(); a();
  await Promise.resolve();
  expect(noteFor).toHaveBeenCalledTimes(1000);
  expect(changed).toHaveBeenCalledTimes(1000);
  expect(changed.mock.calls.some(([i]) => i < 2)).toBe(false);
  expect(counts).toHaveBeenCalledTimes(2);
  expect(changed.mock.calls.at(-1)?.[1]).toContain('最快位次 1');
  controllers.forEach(ac => ac.abort());
  for (const slot of await Promise.all(waits)) slot?.release();
  b();
  expect(h.limiter.activeCount('a') + h.limiter.activeCount('b')).toBe(0);
});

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
  if (mode === '排空') {
    const job = h.jobs['table'].all[0]!;
    expect.soft(job.tail).toBe('');
    expect.soft(job.queuedNote).toBeNull();
    const block = h.limiter.tryAcquire(h.key('a'))!;
    h.jobs.cancelDrain();
    try { await vi.waitFor(() => expect(job.tail).toContain('排队中')); } finally { block(); }
  }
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
  expect(h.jobs.list()[0]?.tail).toBe('');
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

it.each(['迁移抛错', '迁移中会话改绑', '迁移中归属失效'])('%s时不提交目标，归还两端占用和名额', async mode => {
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
    if (mode === '迁移中归属失效') h.owns.mockReturnValue(false);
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

it('停止宽限期占容量但列表不算运行，新的委派只排队', async () => {
  const h = fixture('a', 'a', { prevRunWaitMs: 5000 });
  const exit = gate();
  h.run.mockImplementationOnce(async () => {
    await exit.wait;
    return { stopReason: 'cancelled', response: '', sessionId: 'saved', accountId: 'a', toolCalls: 0 };
  });
  const result = h.resume();
  try {
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledOnce());
    h.jobs.stopByToolUse('tool');
    h.ctx.route = () => ({ backend: h.backend, accountId: 'a', defaults: { model: null, effort: null },
      route: { group: 'claude', backend: 'claude', model: null, effort: null } });
    const signal = new AbortController().signal;
    await h.jobs.callTool('delegate', { agent: 'research', prompt: 'test' }, h.ctx, 'second', signal);
    await vi.waitFor(() => expect(h.limiter.waitingCount(h.key('a'))).toBe(1));
    const list = await h.jobs.callTool('delegate_agents', { query: 'research' }, h.ctx, 'list', signal);
    expect(JSON.stringify(list)).toContain('运行 0/1，排队 1，退场 1');
    expect(h.jobs.list().find(j => j.toolUseId === 'second')?.tail).toContain('0 个在运行，1 个退场中');
    expect(h.run).toHaveBeenCalledOnce();
  } finally {
    h.jobs.stopByToolUse('second');
    exit.open();
  }
  await result;
  await h.clear();
});

it('已排队提示随退场、前位取消和归还放行更新', async () => {
  const h = fixture('a', 'a', { prevRunWaitMs: 5000 });
  const exit = gate(), next = gate();
  for (const g of [exit, next]) h.run.mockImplementationOnce(async () => {
    await g.wait;
    return { stopReason: 'end_turn', response: 'ok', sessionId: 'saved', accountId: 'a', toolCalls: 0 };
  });
  const result = h.resume();
  const tail = () => h.jobs.list().find(j => j.toolUseId === 'last')?.tail;
  try {
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledOnce());
    for (const id of ['second', 'third', 'last']) {
      await h.jobs.callTool('delegate', { agent: 'research', prompt: 'test' }, h.ctx, id, new AbortController().signal);
    }
    await vi.waitFor(() => expect(h.limiter.waitingCount(h.key('a'))).toBe(3));
    expect(tail()).toContain('1 个在运行，排队 3，位次 3');
    h.jobs.stopByToolUse('tool');
    await Promise.resolve();
    expect(tail()).toContain('0 个在运行，1 个退场中');
    expect(tail()).toContain('排队 3，位次 3');
    h.jobs.stopByToolUse('second');
    await Promise.resolve();
    expect(tail()).toContain('排队 2，位次 2');
    exit.open();
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(2));
    expect(tail()).toContain('1 个在运行，排队 1，位次 1');
  } finally {
    h.jobs.stopByToolUse('last');
    exit.open(); next.open();
  }
  await result;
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

it.each(['放行', '停止', '排空', '改绑', '未登录'])('换号遇满先还原名额，等待目标期间%s', async mode => {
  const h = fixture('a', 'b', { migrate: async () => ({ ok: true, sessionId: 'moved' }) });
  const release = h.limiter.tryAcquire(h.key('b'))!;
  const result = h.resume();
  try {
    await vi.waitFor(() => expect(h.limiter.waitingCount(h.key('b'))).toBe(1), { timeout: 500 });
    expect([h.active('a'), h.active('b')]).toEqual([0, 1]);
    expect(h.run).not.toHaveBeenCalled();
    expect(h.saveId).not.toHaveBeenCalled();
    if (mode === '改绑') h.rec.sessionId = 'rebound';
    if (mode === '未登录') h.backend.accountAvailability = id => id === 'b' ? { ok: false, reason: '未登录' } : { ok: true };
    if (mode === '停止') h.jobs.stopByToolUse('tool');
    if (mode === '排空') expect((await h.jobs.drain({ timeoutMs: 100 })).paused).toHaveLength(1);
    if (mode === '停止' || mode === '排空') expect(h.limiter.waitingCount(h.key('b'))).toBe(0);
    else expect(h.limiter.details(h.key('b')).waiting).toEqual(['dlg_' + 'a'.repeat(24)]);
  } finally {
    release();
  }
  await result;
  expect(h.run).toHaveBeenCalledTimes(mode === '放行' ? 1 : 0);
  if (mode === '未登录') expect(h.jobs.list()[0]?.error).toContain('目标委派账号不可用');
  if (mode === '改绑') expect(h.saveId).not.toHaveBeenCalled();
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
