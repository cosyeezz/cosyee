import { expect, it, vi } from 'vitest';
import { BackendError, type BackendResult, type BackendRunOptions, type DelegateBackend } from './backend.js';
import { JobTable, newGen } from './job.js';
import type { DelegateCtx } from './jobTypes.js';
import { QuotaMemory } from './quota.js';
import type { DelegateIdRecord } from './record.js';
import { runPolicy } from './routing.js';
import { runTurns } from './turn.js';

function setup() {
  const result: BackendResult = { stopReason: 'end_turn', sessionId: 'saved', response: 'ok', toolCalls: 0 };
  const run = vi.fn(async (_opts: BackendRunOptions) => result);
  const compact = vi.fn(async () => ({ ok: true }));
  const backend: DelegateBackend = { id: 'claude', label: 'fake', available: () => true, models: vi.fn(), run, compact };
  const ctx: DelegateCtx = { cwd: '/work', agents: { configDir: '', cwd: '/work', disabled: [] }, backend };
  const job = new JobTable(vi.fn()).create(ctx, 'tool', '任务', 'dlg_test', {
    name: 'agent', description: '', prompt: 'prompt', source: 'builtin', omitClaudeMd: true, omitGitStatus: true,
  }, () => 1, () => null);
  job.state = 'running';
  job.queue.push({ text: 'original', steer: false });
  const gen = job.gen;
  const rec: DelegateIdRecord = { backend: 'claude', accountId: 'a', sessionId: 'saved', cwd: ctx.cwd, agent: 'agent', createdAt: 1 };
  const quota = new QuotaMemory();
  const success = vi.spyOn(quota, 'noteSuccess');
  const failure = vi.spyOn(quota, 'noteFailure');
  const lease = { generation: 1, release: vi.fn() };
  const checkUse = vi.fn(() => lease);
  const switchAccount = vi.fn(async () => ({
    rec: { ...rec, accountId: 'b', sessionId: 'new' }, prompt: 'replacement', isNewSession: false, note: 'switched',
  }));
  const closing = vi.fn(() => false);
  const deps = { backendFor: () => backend, accountsForGroup: () => ['a'] };
  const options: Parameters<typeof runTurns>[0]['options'] = { quota, useAccount: () => lease, git: async () => '' };
  const host = {
    options, now: () => 1, retryDelaysMs: [7], rateLimitMaxWaitMs: 120000, closing,
    live: () => !closing() && job.gen === gen && job.state === 'running', disposed: () => false, draining: vi.fn(() => false),
    pause: vi.fn(), stopSilently: vi.fn(), endGen: vi.fn(), changed: vi.fn(), markRunning: vi.fn(),
    recordBackendSession: vi.fn(), sleepAbortable: vi.fn(async () => true),
    persistence: { getId: vi.fn(() => rec), resolveIdRecord: vi.fn(async (): Promise<DelegateIdRecord | null> => rec), schedulePersist: vi.fn() },
    routing: {
      checkUse, switchAccount, inferGroup: () => 'claude' as const, checkResumeAccount: vi.fn(),
      effectiveRouteDeps: () => deps, switchFallback: vi.fn(), updateRoutedAccount: vi.fn(),
    },
    updates: {
      callbacks: vi.fn(() => ({ onSession: vi.fn() })), finish: vi.fn(), route: vi.fn(), recordPrompt: vi.fn(), reconcileTools: vi.fn(),
    },
  };
  return { job, gen, host, result, run, compact, deps, success, failure, lease, exec: () => runTurns(host, job, gen) };
}

it('续接不引入额外等待：读绑定后立刻发送，返回后同步记账、清理和结束', async () => {
  const s = setup();
  const done = s.exec();
  expect(s.run).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(s.run).toHaveBeenCalledOnce();
  expect(s.host.endGen).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(s.success).toHaveBeenCalledOnce();
  expect(s.host.updates.finish).toHaveBeenCalledOnce();
  expect(s.host.endGen).toHaveBeenCalledWith(s.job, s.gen, expect.objectContaining({ state: 'done', response: 'ok' }));
  await done;
});

it.each(['kirocli', 'claude', 'codex'])('%s 的浏览器调用方优先级及余额回调保持原策略', async id => {
  const s = setup();
  const ctx = s.job.ctx!;
  ctx.backend = { ...ctx.backend, id };
  s.host.persistence.getId().backend = id;
  const balance = s.host.options.onKiroTurnEnd = vi.fn();
  s.host.options.accountKind = () => 'kiro';
  await s.exec();
  expect(!!runPolicy(id)?.taskCallerFirst).toBe(id === 'codex');
  expect(balance).toHaveBeenCalledTimes(id === 'codex' ? 0 : 1);
  expect(runPolicy('claude')?.kiroBalance?.({}, 'a')).toBe(false);
});

it.each(['返回', '抛错'])('排空取消后%s只保存会话并暂停，不算失败', async mode => {
  const s = setup();
  s.run.mockImplementationOnce(async () => {
    s.job.drainAborted.add(s.job.cur!);
    if (mode === '抛错') throw new BackendError('cancelled', 'saved', 'a');
    return { ...s.result, stopReason: 'cancelled' };
  });
  await s.exec();
  expect(s.host.recordBackendSession).toHaveBeenCalledWith(s.job, 'saved', 'a', 'claude', 'claude');
  expect(s.host.pause).toHaveBeenCalledOnce();
  expect(s.host.recordBackendSession).toHaveBeenCalledOnce();
  expect(s.host.updates.reconcileTools).not.toHaveBeenCalled();
  expect(s.host.endGen).not.toHaveBeenCalled();
  expect(s.failure).not.toHaveBeenCalled();
  expect(s.gen.retries).toBe(0);
});

for (const state of ['关闭', '换代', '停止']) {
  it.each(['返回', '抛错'])(`${state}后迟到%s不结束或重试，只有关闭静默停止`, async mode => {
    const s = setup();
    const next = new AbortController();
    s.run.mockImplementationOnce(async () => {
      if (state === '关闭') s.host.closing.mockReturnValue(true);
      if (state === '停止') s.job.state = 'stopped';
      if (state === '换代') { s.job.gen = newGen(); s.job.cur = next; }
      if (mode === '抛错') throw new BackendError('usage limit reached', 'late', 'a');
      return { ...s.result, sessionId: 'late' };
    });
    await s.exec();
    expect(s.host.stopSilently).toHaveBeenCalledTimes(state === '关闭' ? 1 : 0);
    expect(s.host.recordBackendSession).not.toHaveBeenCalled();
    expect(s.host.endGen).not.toHaveBeenCalled();
    expect(s.failure).not.toHaveBeenCalled();
    expect(s.success).not.toHaveBeenCalled();
    expect(s.job.responses).toEqual([]);
    if (state === '换代') expect(s.job.cur).toBe(next);
  });
}

it.each(['回调', '返回会话', '返回账号'])('交接%s发生改绑即结束，不压缩也不保存笔记', async mode => {
  const s = setup();
  s.job.queue[0]!.compact = 'handoff';
  s.run.mockImplementationOnce(async opts => {
    if (mode === '回调') opts.onSession!('different', 'a');
    return { ...s.result, sessionId: mode === '返回会话' ? 'different' : 'saved', accountId: mode === '返回账号' ? 'b' : 'a' };
  });
  await s.exec();
  expect(s.host.endGen).toHaveBeenCalledWith(s.job, s.gen, expect.objectContaining({ state: 'error', error: '委派交接会话已变化' }));
  expect(s.host.recordBackendSession).not.toHaveBeenCalled();
  expect(s.compact).not.toHaveBeenCalled();
  expect(s.job.compactNote).toBeUndefined();
});

it('技能发送前复核拒绝，不跑后端也不重试', async () => {
  const s = setup();
  s.host.persistence.resolveIdRecord.mockResolvedValue(null);
  s.job.skills = [{ name: 'private', body: 'text', dir: 'dir', capabilityVersion: 'old' }];
  s.host.options.authorizeSkill = vi.fn(() => 'new');
  await s.exec();
  expect(s.host.options.authorizeSkill).toHaveBeenCalledOnce();
  expect(s.run).not.toHaveBeenCalled();
  expect(s.gen.retries).toBe(0);
  expect(s.host.endGen).toHaveBeenCalledWith(s.job, s.gen, expect.objectContaining({ error: '委派技能权限或内容已变化，没有发送' }));
});

it.each(['续接前', '失败后'])('%s换号使用新的提示和绑定，每次发送前核对占用', async mode => {
  const s = setup();
  s.deps.accountsForGroup = () => ['a', 'b'];
  if (mode === '续接前') s.host.options.quota!.record({ backend: 'claude', accountId: 'a' });
  else s.run.mockRejectedValueOnce(new BackendError('usage limit reached', 'saved', 'a'));
  await s.exec();
  expect(s.host.routing.switchAccount).toHaveBeenCalledOnce();
  expect(s.run).toHaveBeenCalledTimes(mode === '续接前' ? 1 : 2);
  expect(s.run).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: 'replacement', sessionId: 'new', accountId: 'b' }));
  expect(s.host.routing.checkUse).toHaveBeenCalledTimes(s.run.mock.calls.length * 2);
  expect(s.host.routing.checkUse).toHaveBeenLastCalledWith(s.job, 'claude', 'b');
});

it('退避后重新检查占用，已停用不再发送', async () => {
  const s = setup();
  s.run.mockRejectedValueOnce(new BackendError('ECONNRESET', 'saved', 'a'));
  s.host.sleepAbortable.mockImplementation(async () => {
    s.host.routing.checkUse.mockImplementation(() => { throw new Error('disabled'); });
    return true;
  });
  await s.exec();
  expect(s.host.sleepAbortable).toHaveBeenCalledWith(s.job, s.gen, 7);
  expect(s.run).toHaveBeenCalledOnce();
  expect(s.host.endGen).toHaveBeenCalledWith(s.job, s.gen, expect.objectContaining({ error: '委派账号不可用，请重新选择账号' }));
});

it.each(['成功', '失败'])('同代原租约被替换，%s都不能写额度', async mode => {
  const s = setup();
  s.run.mockImplementationOnce(async () => {
    s.host.routing.checkUse.mockReturnValue({ ...s.lease });
    if (mode === '失败') throw new BackendError('usage limit reached', 'saved', 'a');
    return s.result;
  });
  await s.exec();
  expect(s.success).not.toHaveBeenCalled();
  expect(s.failure).not.toHaveBeenCalled();
});
