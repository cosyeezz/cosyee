import { expect, it, vi } from 'vitest';
import { BackendError, type BackendResult, type BackendRunOptions, type DelegateBackend } from './backend.js';
import { isDelegateCompactEvent } from '@cosyee/shared';
import { toPersistedJob } from './persistence.js';
import { JobTable, newGen, statsOf } from './job.js';
import { DelegateJobs } from './jobs.js';
import { WorkspaceLimiter } from './limiter.js';
import { RESTART_RESUME_PROMPT } from './format.js';
import type { DelegateCtx } from './jobTypes.js';
import { QuotaMemory } from './quota.js';
import type { DelegateIdRecord } from './record.js';
import { runPolicy } from './routing.js';
import { runTurns } from './turn.js';

function realTurns(script: (opts: BackendRunOptions, n: number) => Promise<BackendResult>) {
  const calls: BackendRunOptions[] = [];
  const phases: string[] = [];
  const backend: DelegateBackend = {
    id: 'agy', label: 'fake', available: () => true, models: async () => ({ models: [], current: null, at: 0 }),
    run: opts => {
      calls.push(opts);
      opts.onSession?.('saved', 'a');
      return script(opts, calls.length);
    },
  };
  const ctx: DelegateCtx = { cwd: '/work', agents: { configDir: '', cwd: '', disabled: [] }, backend };
  const jobs = new DelegateJobs({ git: async () => '', limiter: new WorkspaceLimiter(), quota: new QuotaMemory(),
    retryDelaysMs: [0, 0, 0], onEvents: events => {
      for (const e of events) if (isDelegateCompactEvent(e)) phases.push(e.phase);
    },
  });
  const start = async () => {
    const receipt = await jobs.callTool('AgentStart', { type: 'general-purpose', prompt: '完整任务：核对两个版本', description: '核对' }, ctx, 'first', new AbortController().signal);
    expect(receipt.isError).toBeUndefined();
    return jobs['table'].all[0]!.gen.done;
  };
  const send = () => jobs.callTool('AgentAppend', { session_id: jobs.list()[0]!.conversationId, message: '追加核对', mode: 'queue',
    ...(jobs.list()[0]!.state === 'running' && { task_id: jobs['table'].all[0]!.taskId }) },
    ctx, 'extra', new AbortController().signal);
  return { jobs, ctx, backend, calls, phases, start, send };
}

const completed = { stopReason: 'end_turn', sessionId: 'saved', response: '已核对', toolCalls: 0 };

async function queuedTurn(mode: string) {
  let drain: ReturnType<DelegateJobs['drain']> | undefined;
  const s = realTurns(async (opts, n) => {
    if (n === 1) {
      if (mode === '取消') {
        opts.onUpdate!({ sessionUpdate: 'tool_call', toolCallId: 't', status: 'in_progress' });
        drain = s.jobs.drain({ timeoutMs: 1000 });
        opts.onUpdate!({ sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed' });
        await Promise.resolve();
      } else {
        await s.send();
        if (mode === '排空') drain = s.jobs.drain({ timeoutMs: 1000 });
      }
    }
    return { ...completed, usage: { totalTokens: n === 1 ? 37 : 21 } };
  });
  try {
    const out = await s.start();
    const report = await drain;
    const before = s.calls.length;
    const cid = s.jobs.list()[0]!.conversationId;
    if (mode === '排空') {
      s.jobs.cancelDrain();
      await vi.waitFor(() => expect(s.jobs.list()[0]?.state).toBe('done'));
    }
    return { report, cid, before, calls: s.calls, text: s.jobs.pendingNotifications()[0]?.n.result ?? out.response };
  } finally { s.jobs.abortAll(); }
}

it('排空已取消工具轮但后端正常结束：保留回答并归入 finished', async () => {
  const { report, cid, calls, text } = await queuedTurn('取消');
  expect(calls[0]!.signal.aborted).toBe(true);
  expect(report).toEqual({ finished: [cid], paused: [], forced: [] });
  expect(text).toContain('已核对');
});

it('同任务追加一轮，终态结果报告两轮令牌之和', async () => {
  const { calls, text } = await queuedTurn('追加');
  expect(calls).toHaveLength(2);
  expect(calls[1]!.prompt).toBe('追加核对');
  expect(text).toContain('total_tokens: 58\n');
});

it('排空时首轮正常结束但仍有追加：暂停，取消排空后按原会话恢复', async () => {
  const { report, cid, before, calls } = await queuedTurn('排空');
  expect(report).toEqual({ finished: [], paused: [cid], forced: [] });
  expect(before).toBe(1);
  expect(calls).toHaveLength(3);
  expect(calls[1]).toMatchObject({ sessionId: 'saved', prompt: RESTART_RESUME_PROMPT });
  expect(calls[2]).toMatchObject({ sessionId: 'saved', prompt: '追加核对' });
});

it('同账号续接重试后跨类型回退，新会话收到完整首轮提示', async () => {
  const s = realTurns(async () => { throw new BackendError('ECONNRESET', 'saved', 'a'); });
  const fallback = vi.fn(async (_opts: BackendRunOptions) => ({ ...completed, sessionId: 'new', accountId: 'b' }));
  s.ctx.route = () => ({ backend: s.backend, accountId: 'a', defaults: { model: 'x', effort: null } });
  s.ctx.fallbackRoute = () => ({ backend: { ...s.backend, id: 'claude', run: fallback }, accountId: 'b', defaults: { model: 'y', effort: null } });
  try {
    expect((await s.start()).state).toBe('done');
    const first = s.calls[0]!.prompt;
    expect(first).toContain('完整任务：核对两个版本');
    expect(s.calls[1]!.sessionId).toBe('saved');
    expect(s.calls[1]!.prompt).not.toBe(first);
    expect(fallback).toHaveBeenCalledOnce();
    expect(fallback.mock.calls[0]![0].sessionId).toBeUndefined();
    expect(fallback.mock.calls[0]![0].prompt).toBe(first);
  } finally { s.jobs.abortAll(); }
});

it('交接失败后同任务续发，用量回落再越阈值也不再次压缩', async () => {
  const s = realTurns(async (opts, n) => {
    const usage = (input: number) => opts.onUsage!({ id: `${n}-${input}`, turn: n, input, read: 0, create: 0, rate: 0 }, 200000);
    if (n === 2) throw new BackendError('handoff failed', 'saved', 'a');
    if (n === 3) usage(100);
    if (n === 1 || n === 3) usage(200000);
    return opts.signal.aborted ? { ...completed, stopReason: 'cancelled' } : completed;
  });
  s.backend.compact = async () => ({ ok: true });
  try {
    expect((await s.start()).state).toBe('error');
    expect(s.phases).toEqual(['triggered', 'failed']);
    await s.send();
    await vi.waitFor(() => expect(s.jobs.list()[0]?.state).toBe('done'));
    expect(s.calls[2]).toMatchObject({ sessionId: 'saved', prompt: '追加核对' });
    expect(s.phases).toEqual(['triggered', 'failed']);
    expect(s.calls).toHaveLength(3);
  } finally { s.jobs.abortAll(); }
});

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
    persistence: { getId: vi.fn(() => rec), resolveIdRecord: vi.fn(async (): Promise<DelegateIdRecord | null> => rec),
      schedulePersist: vi.fn(), flushPersist: vi.fn(async () => {}) },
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

it('追加等待读绑定：快照和未送达统计仍含取出的原项', async () => {
  const s = setup();
  const done = s.exec();
  const saved = toPersistedJob(s.job);
  const stats = statsOf(s.job, 10);
  s.job.state = 'stopped';
  await done;
  expect(s.run).not.toHaveBeenCalled();
  expect(saved.followUps).toEqual([{ text: 'original', steer: false }]);
  expect(stats.dropped).toEqual(['original']);
});

it.each(['成功', '压缩打断抛错'])('追加%s后在清理控制器前已解除发送引用', async mode => {
  const s = setup();
  let during = false;
  s.run.mockImplementationOnce(async () => {
    during = !!s.gen.sending;
    if (mode === '成功') return s.result;
    s.job.compactAborted.add(s.job.cur!);
    throw new Error('cancelled');
  });
  const after: boolean[] = [];
  s.host.updates.finish.mockImplementation(() => { after.push(!!s.gen.sending); });
  await s.exec();
  expect(during).toBe(true);
  expect(after[0]).toBe(false);
  if (mode !== '成功') expect(s.compact).toHaveBeenCalledOnce();
});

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
