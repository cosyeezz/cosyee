import type { DelegateAccountGroup, SubagentRoute } from '@cosyee/shared';
import { staleSummary, type StaleInfo } from './format.js';
import type { DelegateCtx, Gen, Job } from './jobTypes.js';
import { routePool, type QuotaMemory } from './quota.js';
import type { DelegateIdRecord } from './record.js';
import type { DelegateRouting } from './routing.js';
import { accountCandidates, groupLabel, modelForAccount, type RouteDeps } from './routes.js';

type Routing = Pick<DelegateRouting, 'checkResumeAccount' | 'inferGroup' | 'effectiveRouteDeps' | 'switchAccount'>;
type Switched = Awaited<ReturnType<Routing['switchAccount']>>;
type ResumeResult =
  | { kind: 'continue'; rec: DelegateIdRecord; prompt: string; isNewSession: boolean; note: string | null }
  | { kind: 'stale'; stale: StaleInfo; error: string }
  | { kind: 'expired' };

export function switchCandidates(group: DelegateAccountGroup, backend: string, model: string | null,
  deps: RouteDeps | undefined, route: SubagentRoute | null = null) {
  const ids = accountCandidates(group, { pool: routePool(backend, model), model: route?.model ?? model, deps });
  return { ids, route, deps };
}

/** 不换号时同步返回；换号时直接交出原迁移 promise，不在 run 前多等一拍。 */
export function prepareResume(input: {
  job: Job; gen: Gen; ctx: DelegateCtx; rec: DelegateIdRecord; prompt: string;
  originalPrompt: string; quota: QuotaMemory; customRun: boolean;
}, routing: Routing, live: (job: Job, gen: Gen) => boolean): ResumeResult | {
  kind: 'switch'; pending: Promise<Switched>; finish(sw: Switched): ResumeResult;
} {
  const { job, gen, ctx, rec, prompt, quota } = input;
  const keep: ResumeResult = { kind: 'continue', rec, prompt, isNewSession: false, note: null };
  const runner = rec.backend === ctx.backend.id ? ctx.backend : ctx.backendFor?.(rec.backend);
  if (!runner || runner.id === 'remote') return keep;
  const current = rec.accountId ?? 'default';
  const status = routing.checkResumeAccount(runner, current);
  const group = routing.inferGroup(runner.id, current, rec.group);
  if (!group || gen.requestedAccountId || input.customRun) return keep;
  const deps = routing.effectiveRouteDeps(ctx, quota);
  const model = job.persistedRoute?.model ?? null;
  const available = status?.ok ?? runner.availability?.().ok ?? runner.available();
  const listed = deps?.accountsForGroup ? deps.accountsForGroup(group) : null;
  const unlisted = listed !== null && !listed.includes(current);
  const blocked = quota.check({ backend: runner.id, accountId: current, model });
  if (available && !unlisted && !blocked) return keep;
  const reasonLabel = unlisted || !available ? '未登录或不可用' : '额度已用完';
  const { ids } = switchCandidates(group, runner.id, model, deps);
  const next = ids.find(id => {
    if (id === current) return false;
    if (job.persistedRoute?.model && modelForAccount(job.persistedRoute, id, deps) === null) return false;
    // 仅因额度换号时，不能挑另一个也已用尽的账号。
    if (!unlisted && available && blocked) {
      const target = job.persistedRoute ? modelForAccount(job.persistedRoute, id, deps) : model;
      if (quota.check({ backend: runner.id, accountId: id, model: target })) return false;
    }
    return true;
  });
  if (next) {
    return {
      kind: 'switch',
      pending: routing.switchAccount({
        job, gen, ctx, runner, backendId: runner.id, group, fromAccountId: current, toAccountId: next,
        rec, reasonLabel, originalPrompt: job.originalPrompt || input.originalPrompt, currentPrompt: prompt, preservePrompt: true,
      }),
      finish: sw => live(job, gen) ? { kind: 'continue', ...sw } : { kind: 'expired' },
    };
  }
  const info = ctx.chainInfo?.(job.agent.name, group);
  if (!info?.hasChain) {
    // 默认目标可能在候选排序前刚被移除，accountCandidates 会提前过滤它。
    // 原账号已不在列表时不能因此绕开迁移的硬失效检查；空列表和临时登出沿用原规则。
    if (unlisted && listed?.length && !ids.length) {
      for (const id of listed) routing.checkResumeAccount(runner, id, '目标');
    }
    return keep;
  }
  const stale: StaleInfo = { label: groupLabel(group), accounts: [[current, reasonLabel]], next: info.next?.label ?? null };
  return { kind: 'stale', stale, error: staleSummary(stale, reasonLabel) };
}
