import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SubagentAvailability } from '@cosyee/shared';
import { BackendError, type BackendRunOptions, type DelegateBackend } from './backend.js';
import { DelegateJobs, type DelegateJobsOptions } from './jobsFixture.js';
import type { DelegateCtx } from './jobTypes.js';
import { QuotaMemory } from './quota.js';
import type { DelegateIdRecord } from './record.js';
import { setLedgerSink } from '../ledger/sink.js';

let cwd: string;
let jobs: DelegateJobs;
beforeEach(() => { cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-delegate-binding-')); });
afterEach(() => {
  jobs.abortAll();
  expect(path.dirname(cwd)).toBe(os.tmpdir());
  expect(path.basename(cwd)).toMatch(/^cosyee-delegate-binding-/);
  fs.rmSync(cwd, { recursive: true, force: true });
});

function setup(opts: Partial<DelegateJobsOptions> = {}) {
  const cid = 'dlg_' + 'a'.repeat(24);
  const rec: DelegateIdRecord = {
    backend: 'claude', group: 'claude', accountId: 'original', sessionId: 'saved', agent: 'general-purpose', cwd, createdAt: 1,
  };
  const availability: Record<string, SubagentAvailability> = {};
  const run = vi.fn(async (o: BackendRunOptions) => ({
    stopReason: 'end_turn', response: 'ok', sessionId: o.sessionId!, accountId: o.accountId!, toolCalls: 0,
  }));
  const backend: DelegateBackend = {
    id: 'claude', label: 'fake', available: () => true, models: vi.fn(), run,
    accountAvailability: id => availability[id] ?? { ok: true },
  };
  const migrate = vi.fn(async () => ({ ok: true as const, sessionId: 'migrated' }));
  const saveId = vi.fn(async () => {});
  const quota = new QuotaMemory();
  jobs = new DelegateJobs({
    quota, migrate, ids: { readId: async () => ({ ...rec }), saveId }, retryDelaysMs: [0],
    git: async () => { throw new Error('no git'); }, ...opts,
  });
  const ctx: DelegateCtx = {
    cwd, backend, agents: { cwd, configDir: cwd, disabled: [] },
    routeDeps: { backendFor: () => backend, accountsForGroup: () => ['next'] },
  };
  const resume = () => jobs.callTool('delegate', {
    conversation_id: cid, prompt: 'continue', run_in_background: false,
  }, ctx, 'tool', new AbortController().signal);
  return { cid, ctx, run, resume, migrate, saveId, availability, rec, quota };
}

it.each(['Claude 账号已移除', '账号不存在', '账号已停用'])('原账号明确失效时保留绑定，%s', async reason => {
  const h = setup();
  h.availability.original = { ok: false, reason };
  h.quota.record({ backend: 'claude', accountId: 'original', pool: '*' });
  expect((await h.resume()).isError).toBe(true);
  expect(h.run).not.toHaveBeenCalled();
  expect(h.migrate).not.toHaveBeenCalled();
  expect(h.saveId).not.toHaveBeenCalled();
});

it('账号仍登录但已停用时不能续接', async () => {
  const h = setup({ isAccountDisabled: (_, id) => id === 'original' });
  expect((await h.resume()).isError).toBe(true);
  expect(h.run).not.toHaveBeenCalled();
  expect(h.migrate).not.toHaveBeenCalled();
  expect(h.saveId).not.toHaveBeenCalled();
});

it('旧记录无账号时按 default 检查，delegate_send 不借用主账号', async () => {
  const h = setup();
  delete h.rec.accountId;
  h.ctx.account = { id: 'next', dir: cwd };
  h.availability.default = { ok: false, reason: 'Claude 账号已移除' };
  await jobs.callTool('delegate_send', { conversation_id: h.cid, message: 'continue' }, h.ctx, 'tool', new AbortController().signal);
  await vi.waitFor(() => expect(jobs.list()[0]?.state).toBe('error'));
  expect(h.run).not.toHaveBeenCalled();
  expect(h.migrate).not.toHaveBeenCalled();
  expect(h.saveId).not.toHaveBeenCalled();
});

it('明确改绑后使用记录中的目标账号', async () => {
  const h = setup({ isAccountDisabled: (_, id) => id === 'original' });
  h.rec.accountId = 'next';
  expect((await h.resume()).isError).toBeUndefined();
  expect(h.run.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'saved', accountId: 'next' });
  expect(h.migrate).not.toHaveBeenCalled();
});

it('临时登出仍沿用原有同组换号规则', async () => {
  const h = setup();
  h.availability.original = { ok: false, reason: 'Claude 账号未登录' };
  expect((await h.resume()).isError).toBeUndefined();
  expect(h.run.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'migrated', accountId: 'next' });
});

it.each(['账号已移除', '账号已停用', '账号正在清理'])('选出候选后、迁移前目标%s，保留旧会话', async reason => {
  const h = setup();
  h.ctx.routeDeps!.defaultAccountForGroup = () => {
    h.availability.next = { ok: false, reason };
    return 'next';
  };
  expect((await h.resume()).isError).toBe(true);
  expect(h.migrate).not.toHaveBeenCalled();
  expect(h.saveId).not.toHaveBeenCalled();
  expect(h.run).not.toHaveBeenCalled();
});

it.each([true, false])('迁移期间停用时不更新绑定或兜底新建，迁移结果 %s', async ok => {
  let disabled = false;
  const h = setup({
    isAccountDisabled: () => disabled,
    migrate: async () => {
      disabled = true;
      return ok ? { ok, sessionId: 'migrated' } : { ok, reason: 'failed' };
    },
  });
  expect((await h.resume()).isError).toBe(true);
  expect(disabled).toBe(true);
  expect(h.saveId).not.toHaveBeenCalled();
  expect(h.run).not.toHaveBeenCalled();
});

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

async function leased(opts: Partial<DelegateJobsOptions> = {}) {
  const { WorkspaceLimiter, accountLimiterKey } = await import('./limiter.js');
  const limiter = new WorkspaceLimiter(1);
  const counts = new Map<string, number>();
  const inactive = new Set<string>();
  const generations = new Map<string, number>();
  const advance = (id: string, family = 'claude') => {
    const key = accountLimiterKey(family, id);
    generations.set(key, (generations.get(key) ?? 1) + 1);
  };
  const count = (id: string, family = 'claude') => counts.get(accountLimiterKey(family, id)) ?? 0;
  const useAccount: NonNullable<DelegateJobsOptions['useAccount']> = ({ family, id }) => {
    const key = accountLimiterKey(family, id);
    if (inactive.has(key)) return null;
    counts.set(key, count(id, family) + 1);
    let held = true;
    return { generation: generations.get(key) ?? 1, release() {
      if (held) counts.set(key, count(id, family) - 1);
      held = false;
    } };
  };
  const h = setup({ ...opts, useAccount, limiter });
  const start = () => jobs.callTool('delegate', {
    agent: 'general-purpose', prompt: 'test', description: 'test', run_in_background: false,
  }, h.ctx, 'tool', new AbortController().signal);
  const clear = () => vi.waitFor(() => {
    for (const [key, n] of counts) {
      expect(n).toBe(0);
      expect(limiter.activeCount(key)).toBe(0);
    }
  });
  return { ...h, start, limiter, count, inactive, advance, clear, key: accountLimiterKey };
}

for (const outcome of ['成功', '额度用完', '长限流'] as const) {
  it.each(['同代', '重登', '移除', '其他族重登'])(`委派延迟${outcome}，%s 时只允许原代次更新额度`, async state => {
    const h = await leased();
    h.rec.accountId = 'next';
    const wait = gate();
    const ref = { backend: 'claude', accountId: 'next' };
    const success = vi.spyOn(h.quota, 'noteSuccess');
    const failure = vi.spyOn(h.quota, 'noteFailure');
    h.run.mockImplementationOnce(async () => {
      await wait.wait;
      if (outcome !== '成功') {
        throw new BackendError(outcome === '额度用完' ? 'usage limit reached' : '429 retry after 3600s', 'saved', 'next');
      }
      return { sessionId: 'saved', accountId: 'next', response: 'done', stopReason: 'end_turn', toolCalls: 0 };
    });
    const result = h.resume();
    try {
      await vi.waitFor(() => expect(h.run).toHaveBeenCalledOnce());
      expect(h.count('next')).toBe(1);
      if (state === '重登') h.advance('next');
      if (state === '移除') h.inactive.add(h.key('claude', 'next'));
      if (state === '其他族重登') h.advance('next', 'codex');
      if (outcome === '成功') h.quota.record(ref);
    } finally {
      wait.open();
    }
    expect((await result).isError).toBe(outcome === '成功' ? undefined : true);
    const current = state === '同代' || state === '其他族重登';
    expect(success).toHaveBeenCalledTimes(current && outcome === '成功' ? 1 : 0);
    expect(failure).toHaveBeenCalledTimes(current && outcome !== '成功' ? 1 : 0);
    const shouldRemember = outcome === '成功' ? !current : current;
    expect(h.quota.list()).toHaveLength(shouldRemember ? 1 : 0);
    expect(h.run).toHaveBeenCalledOnce();
    expect(h.migrate).not.toHaveBeenCalled();
    await h.clear();
  });
}

it('换代后旧任务的用量仍入历史账本，不清新额度', async () => {
  const h = await leased();
  h.rec.accountId = 'next';
  const record = vi.fn();
  setLedgerSink({ record, snapshot: vi.fn() });
  try {
    h.run.mockImplementationOnce(async opts => {
      h.advance('next');
      h.quota.record({ backend: 'claude', accountId: 'next' });
      opts.onUsage?.({ id: 'old-turn', model: 'sonnet', turn: 1, input: 123, read: 0, create: 0, output: 4, rate: 0 }, null);
      return { stopReason: 'end_turn', response: 'done', accountId: 'next', sessionId: 'saved', toolCalls: 0 };
    });
    expect((await h.resume()).isError).toBeUndefined();
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ backend: 'claude', account: 'next', input: 123 }));
    expect(h.quota.list()).toHaveLength(1);
    await h.clear();
  } finally {
    setLedgerSink(null);
  }
});

it('长限流分类后换代，不再补写额度', async () => {
  const h = await leased();
  h.rec.accountId = 'next';
  const failure = vi.spyOn(h.quota, 'noteFailure').mockImplementationOnce(() => {
    h.advance('next');
    return null;
  });
  const record = vi.spyOn(h.quota, 'record');
  h.run.mockRejectedValueOnce(new BackendError('429 retry after 3600s', 'saved', 'next'));
  expect((await h.resume()).isError).toBe(true);
  expect(failure).toHaveBeenCalledOnce();
  expect(record).not.toHaveBeenCalled();
  await h.clear();
});

it.each(['original', 'next'])('迁移等待期间 %s 停用再启用，不用新代次继续旧绑定', async id => {
  const wait = gate();
  const h = await leased({ migrate: async () => {
    await wait.wait;
    return { ok: true, sessionId: 'migrated' };
  } });
  const result = h.resume();
  try {
    await vi.waitFor(() => expect(h.count('next')).toBe(1));
    const key = h.key('claude', id);
    h.inactive.add(key);
    h.advance(id);
    h.inactive.delete(key);
  } finally {
    wait.open();
  }
  expect((await result).isError).toBe(true);
  expect(h.saveId).not.toHaveBeenCalled();
  expect(h.run).not.toHaveBeenCalled();
  await h.clear();
});

it.each(['original', 'next'])('迁移后 %s 换代，按目标租约决定是否清除额度', async id => {
  const h = await leased();
  h.advance('next');
  const wait = gate();
  h.run.mockImplementationOnce(async () => {
    await wait.wait;
    return { sessionId: 'migrated', accountId: 'next', response: 'done', stopReason: 'end_turn', toolCalls: 0 };
  });
  const result = h.resume();
  try {
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledOnce());
    expect(h.migrate).toHaveBeenCalledOnce();
    expect([h.count('original'), h.count('next')]).toEqual([0, 1]);
    h.advance(id);
    h.quota.record({ backend: 'claude', accountId: 'next' });
  } finally {
    wait.open();
  }
  expect((await result).isError).toBeUndefined();
  expect(h.quota.list()).toHaveLength(id === 'next' ? 1 : 0);
  await h.clear();
});

it.each([false, true])('同号瞬时故障后仅原代次可重试，换代 %s', async changed => {
  const h = await leased();
  h.rec.accountId = 'next';
  h.run.mockImplementationOnce(async () => {
    if (changed) h.advance('next');
    throw new BackendError('ECONNRESET', 'saved', 'next');
  });
  expect((await h.resume()).isError).toBe(changed ? true : undefined);
  expect(h.run).toHaveBeenCalledTimes(changed ? 1 : 2);
  expect(h.migrate).not.toHaveBeenCalled();
  await h.clear();
});

it.each(['自动', '续接', 'pin'])('%s 排队后账号失效不派发，归还并发名额', async mode => {
  const h = await leased();
  const id = mode === '续接' ? 'original' : 'next';
  const key = h.key('claude', id);
  const release = h.limiter.tryAcquire(key)!;
  h.ctx.route = () => ({
    backend: h.ctx.backend, accountId: id, group: 'kiro',
    route: { backend: 'claude', group: 'kiro', model: null, effort: null, ...(mode === 'pin' && { pinAccount: id }) },
    defaults: { model: null, effort: null },
  });
  const result = mode === '续接' ? h.resume() : h.start();
  await vi.waitFor(() => expect(h.limiter.waitingCount(key)).toBe(1));
  expect(h.count(id)).toBe(0);
  h.inactive.add(key);
  release();
  expect((await result).isError).toBe(true);
  expect(h.run).not.toHaveBeenCalled();
  expect(h.migrate).not.toHaveBeenCalled();
  expect(h.limiter.activeCount(key)).toBe(0);
});

it.each([true, false])('迁移等待占用两端，结束后仅目标保持占用，成功 %s', async ok => {
  const migration = gate();
  const run = gate();
  const h = await leased({ migrate: async () => {
    await migration.wait;
    return ok ? { ok, sessionId: 'migrated' } : { ok, reason: 'failed' };
  } });
  h.run.mockImplementationOnce(async () => {
    await run.wait;
    return { sessionId: 'complete', accountId: 'next', response: 'done', stopReason: 'end_turn', toolCalls: 0 };
  });
  const result = h.resume();
  try {
    await vi.waitFor(() => expect([h.count('original'), h.count('next')]).toEqual([1, 1]));
    migration.open();
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledOnce());
    expect([h.count('original'), h.count('next')]).toEqual([0, 1]);
  } finally {
    migration.open();
    run.open();
  }
  expect((await result).isError).toBeUndefined();
  await h.clear();
});

it.each([true, false])('迁移完成时目标租约无法续取，不保存绑定，成功 %s', async ok => {
  const migration = gate();
  const h = await leased({ migrate: async () => {
    await migration.wait;
    return ok ? { ok, sessionId: 'migrated' } : { ok, reason: 'failed' };
  } });
  const result = h.resume();
  await vi.waitFor(() => expect(h.count('next')).toBe(1));
  h.inactive.add(h.key('claude', 'next'));
  migration.open();
  expect((await result).isError).toBe(true);
  expect(h.saveId).not.toHaveBeenCalled();
  expect(h.run).not.toHaveBeenCalled();
  await h.clear();
});

it.each([false, true])('新任务回退到另一族同名账号先取目标占用，目标不可用 %s', async blocked => {
  const h = await leased();
  const wait = gate();
  const run = vi.fn(async () => {
    await wait.wait;
    return { stopReason: 'end_turn', response: 'done', accountId: 'next', sessionId: 'fallback', toolCalls: 0 };
  });
  const backend = { ...h.ctx.backend, id: 'codex', run };
  h.ctx.route = () => ({
    backend: h.ctx.backend, accountId: 'next', group: 'api',
    defaults: { model: null, effort: null }, own: true,
  });
  h.ctx.fallbackRoute = () => ({ backend, accountId: 'next', group: 'codex', defaults: { model: null, effort: null } });
  h.run.mockRejectedValueOnce(new BackendError('model not found', undefined, 'next'));
  if (blocked) h.inactive.add(h.key('codex', 'next'));
  const result = h.start();
  try {
    if (!blocked) {
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
      expect([h.count('next'), h.count('next', 'codex')]).toEqual([0, 1]);
    }
  } finally {
    wait.open();
  }
  expect((await result).isError).toBe(blocked ? true : undefined);
  expect(run).toHaveBeenCalledTimes(blocked ? 0 : 1);
  if (blocked) expect(h.saveId).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ backend: 'codex' }));
  await h.clear();
});

it('取消宽限结束归还并发名额，后端未退场仍保护目录', async () => {
  const run = gate();
  const h = await leased({ prevRunWaitMs: 5 });
  h.rec.accountId = 'next';
  h.run.mockImplementationOnce(async () => {
    await run.wait;
    return { sessionId: 'saved', accountId: 'next', response: '', stopReason: 'cancelled', toolCalls: 0 };
  });
  const result = h.resume();
  await vi.waitFor(() => expect(h.run).toHaveBeenCalledOnce());
  jobs.abortAll();
  try {
    await vi.waitFor(() => expect(h.limiter.activeCount(h.key('claude', 'next'))).toBe(0));
    expect(h.count('next')).toBe(1);
  } finally {
    run.open();
  }
  await result;
  await h.clear();
});

it.each(['正常', '停用', '后端变更', '后端不可用', '会话变更', '账号变更', '回调改绑'])('交接后压缩前复核绑定，%s', async state => {
  const h = await leased();
  h.rec.accountId = 'next';
  const compact = vi.fn(async () => ({ ok: true }));
  h.ctx.backend.compact = compact;
  h.ctx.backendFor = () => h.ctx.backend;
  h.run.mockImplementationOnce(async opts => {
    opts.onUsage?.({ id: 'point', turn: 1, input: 2_000_000, read: 0, create: 0, output: 1, at: 1, rate: 1 }, 2_000_000);
    return { stopReason: 'cancelled', response: '', accountId: 'next', sessionId: 'saved', toolCalls: 0 };
  }).mockImplementationOnce(async opts => {
    if (state === '回调改绑') opts.onSession?.('different', 'original');
    if (state === '停用') h.inactive.add(h.key('claude', 'next'));
    if (state === '后端变更') h.ctx.backendFor = () => ({ ...h.ctx.backend });
    if (state === '后端不可用') {
      delete h.ctx.backend.accountAvailability;
      h.ctx.backend.available = () => false;
    }
    return {
      stopReason: 'end_turn', response: 'note', toolCalls: 0,
      sessionId: state === '会话变更' ? 'other' : 'saved',
      accountId: state === '账号变更' ? 'original' : 'next',
    };
  });
  const result = await h.resume();
  expect(h.run).toHaveBeenCalledTimes(state === '正常' ? 3 : 2);
  expect(compact).toHaveBeenCalledTimes(state === '正常' ? 1 : 0);
  if (state === '回调改绑') expect(h.saveId).not.toHaveBeenCalled();
  expect(result.isError).toBe(state === '正常' ? undefined : true);
  await h.clear();
});

for (const id of ['original', 'next']) {
  it.each([true, false])(`迁移期间仅 ${id} 停用时不更新绑定或兜底新建，迁移结果 %s`, async ok => {
    let disabled = false;
    const readRecord = vi.fn(async () => null);
    const h = setup({
      readRecord,
      isAccountDisabled: (family, account) => disabled && family === 'claude' && account === id,
      migrate: async () => {
        disabled = true;
        return ok ? { ok, sessionId: 'migrated' } : { ok, reason: 'failed' };
      },
    });
    expect((await h.resume()).isError).toBe(true);
    expect(disabled).toBe(true);
    expect(readRecord).not.toHaveBeenCalled();
    expect(h.saveId).not.toHaveBeenCalled();
    expect(h.run).not.toHaveBeenCalled();
  });

  it.each([true, false])(`迁移期间仅 ${id} 移除时拒绝继续，迁移结果 %s`, async ok => {
    const h = setup({
      migrate: async () => {
        h.availability[id] = { ok: false, reason: 'Claude 账号已移除' };
        return ok ? { ok, sessionId: 'migrated' } : { ok, reason: 'failed' };
      },
    });
    expect((await h.resume()).isError).toBe(true);
    expect(h.availability[id]).toBeDefined();
    expect(h.saveId).not.toHaveBeenCalled();
    expect(h.run).not.toHaveBeenCalled();
  });

  it.each([true, false])(`清理缓存或读取摘要后复核 ${id}，迁移结果 %s`, async ok => {
    const { WorkspaceLimiter } = await import('./limiter.js');
    const limiter = new WorkspaceLimiter(1);
    const transfer = vi.spyOn(limiter, 'acquireAny');
    let disabled = false;
    const h = setup({
      limiter,
      isAccountDisabled: (_, account) => disabled && account === id,
      migrate: async () => ok ? { ok, sessionId: 'migrated' } : { ok, reason: 'failed' },
      readRecord: async () => { disabled = true; return null; },
    });
    h.ctx.backend.forgetSession = () => { disabled = true; };
    expect((await h.resume()).isError).toBe(true);
    expect(disabled).toBe(true);
    expect(transfer).not.toHaveBeenCalled();
    expect(h.saveId).not.toHaveBeenCalled();
    expect(h.run).not.toHaveBeenCalled();
  });
}

it('新任务首选账号满额时仍使用下一可用账号', async () => {
  const { WorkspaceLimiter, accountLimiterKey } = await import('./limiter.js');
  const limiter = new WorkspaceLimiter(1);
  const release = limiter.tryAcquire(accountLimiterKey('claude', 'original'))!;
  const h = setup({ limiter });
  h.ctx.account = { id: 'original', dir: cwd };
  h.ctx.route = () => ({
    backend: h.ctx.backend, accountId: 'original', group: 'claude',
    route: { backend: 'claude', group: 'claude', model: null, effort: null },
    defaults: { model: null, effort: null },
  });
  h.ctx.routeDeps!.accountsForGroup = () => ['original', 'next'];
  try {
    const result = await jobs.callTool('delegate', {
      agent: 'general-purpose', prompt: 'test', description: 'test', run_in_background: false,
    }, h.ctx, 'tool', new AbortController().signal);
    expect(result.isError).toBeUndefined();
    expect(h.run.mock.calls[0]?.[0].routeAccountId).toBe('next');
    expect(h.migrate).not.toHaveBeenCalled();
  } finally {
    release();
  }
});

it.each(['状态读取', '迁移'])('%s异常时停止迁移，不透出内部原因', async phase => {
  const fail = () => { throw new Error('private-detail'); };
  const h = setup(phase === '状态读取' ? { isAccountDisabled: fail } : { migrate: fail });
  const result = await h.resume();
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain('private-detail');
  expect(h.saveId).not.toHaveBeenCalled();
  expect(h.run).not.toHaveBeenCalled();
});

it('迁移失败后正常兜底，不回显原错', async () => {
  const h = setup({ migrate: async () => ({ ok: false, reason: 'private-detail' }) });
  const result = await h.resume();
  expect(result.isError).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain('private-detail');
  expect(h.run.mock.calls[0]?.[0].sessionId).toBeUndefined();
  expect(h.saveId).toHaveBeenCalledWith(h.cid, expect.objectContaining({ accountId: 'next' }));
});

it('同账号重试前重新检查停用状态', async () => {
  let disabled = false;
  const h = setup({ isAccountDisabled: () => disabled });
  h.rec.accountId = 'next';
  h.run.mockImplementationOnce(async () => {
    disabled = true;
    throw new BackendError('fetch failed: ECONNRESET', 'saved', 'next');
  });
  expect((await h.resume()).isError).toBe(true);
  expect(h.run).toHaveBeenCalledOnce();
  expect(h.migrate).not.toHaveBeenCalled();
});
