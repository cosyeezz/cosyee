import { expect, it, vi } from 'vitest';
import type { DelegateBackend } from './backend.js';
import { newGen } from './job.js';
import type { DelegateCtx, Job } from './jobTypes.js';
import { QuotaMemory } from './quota.js';
import { prepareResume } from './resumeRouting.js';

function setup() {
  const runner: DelegateBackend = { id: 'claude', label: 'fake', available: () => true, run: vi.fn(), models: vi.fn() };
  const ctx: DelegateCtx = { cwd: 'dir', backend: runner, agents: { cwd: 'dir', disabled: [], configDir: '' } };
  const rec = { accountId: 'a', backend: runner.id, sessionId: 's', cwd: 'dir', agent: 'agent', createdAt: 1 };
  const job = { agent: { name: 'agent' }, originalPrompt: 'first', persistedRoute: null } as Job;
  const gen = newGen();
  const quota = new QuotaMemory();
  const deps = { backendFor: () => runner, accountsForGroup: () => ['a', 'b', 'c'] };
  const input = { ctx, rec, job, gen, quota, prompt: 'current', originalPrompt: 'raw', customRun: false };
  const routing = {
    checkResumeAccount: vi.fn(), inferGroup: () => 'claude' as const, effectiveRouteDeps: vi.fn(() => deps),
    switchAccount: vi.fn(async () => ({ rec: { ...rec, accountId: 'c', sessionId: 'new' }, prompt: 'summary', isNewSession: false, note: 'note' })),
  };
  const live = vi.fn(() => true);
  const block = (accountId: string) => quota.record({ backend: runner.id, accountId });
  return { input, routing, deps, block, live, plan: () => prepareResume(input, routing, live) };
}

it.each(['指定账号', '自定义运行', '原账号可用'])('%s同步沿用原绑定，仍先复核账号', mode => {
  const s = setup();
  if (mode !== '原账号可用') s.block('a');
  if (mode === '指定账号') s.input.gen.requestedAccountId = 'a';
  if (mode === '自定义运行') s.input.customRun = true;
  expect(s.plan()).toEqual({ kind: 'continue', rec: s.input.rec, prompt: 'current', isNewSession: false, note: null });
  expect(s.routing.checkResumeAccount).toHaveBeenCalledWith(s.input.ctx.backend, 'a');
  expect(s.routing.switchAccount).not.toHaveBeenCalled();
});

it.each([true, false])('额度不足跳过已用完的候选，换号后复核代次 live=%s', async live => {
  const s = setup();
  s.block('a');
  s.block('b');
  const plan = s.plan();
  if (plan.kind !== 'switch') throw new Error('未换号');
  s.live.mockReturnValue(live);
  const sw = await plan.pending;
  expect(plan.finish(sw)).toEqual(live ? { kind: 'continue', ...sw } : { kind: 'expired' });
  expect(s.routing.switchAccount).toHaveBeenCalledWith(expect.objectContaining({
    fromAccountId: 'a', toAccountId: 'c', originalPrompt: 'first', currentPrompt: 'current', preservePrompt: true,
  }));
});

it.each([true, false])('同类型候选全失效，有备选链才按中途失效结束 hasChain=%s', hasChain => {
  const s = setup();
  s.input.ctx.chainInfo = () => ({ hasChain, next: null });
  s.deps.accountsForGroup = () => [];
  const plan = s.plan();
  if (hasChain) expect(plan).toMatchObject({ kind: 'stale', stale: { accounts: [['a', '未登录或不可用']] } });
  else expect(plan).toMatchObject({ kind: 'continue', rec: s.input.rec });
  expect(s.routing.switchAccount).not.toHaveBeenCalled();
});

it.each([true, false])('原账号复核不可用但仍排候选首位，不迁回自己，有其他账号=%s', other => {
  const s = setup();
  s.routing.checkResumeAccount.mockReturnValue({ ok: false, reason: '暂不可用' });
  s.deps.accountsForGroup = () => other ? ['a', 'c'] : ['a'];
  const plan = s.plan();
  if (other) {
    expect(plan.kind).toBe('switch');
    expect(s.routing.switchAccount).toHaveBeenCalledWith(expect.objectContaining({ fromAccountId: 'a', toAccountId: 'c' }));
  } else {
    expect(plan).toMatchObject({ kind: 'continue', rec: s.input.rec });
    expect(s.routing.switchAccount).not.toHaveBeenCalled();
  }
});

it('未列出时保留原规则，不因候选也被标记额度用完而过滤', () => {
  const s = setup();
  s.deps.accountsForGroup = () => ['c'];
  s.block('c');
  expect(s.plan().kind).toBe('switch');
  expect(s.routing.switchAccount).toHaveBeenCalledWith(expect.objectContaining({ toAccountId: 'c', reasonLabel: '未登录或不可用' }));
});
