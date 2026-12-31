import {
  type AccountFamily, type DelegateAccountGroup, type DelegateBackendId, type LedgerAccountKind, type LedgerBackend,
  type SubagentRoute, delegatePolicy, delegateRouteOf, EFFORTS, familyForBackend, familyForGroup, isDelegateAccountGroup,
  isDelegateBackendId, isDelegateEffort,
} from '@cosyee/shared';
import type { Json } from '../engine/shared/jsonLines.js';
import { resolveAccountKind } from './usage.js';
import type { DelegateAgent } from './agents.js';
import type { BackendDefaults, BackendRunOptions, DelegateBackend } from './backend.js';
import { fullPartial } from './job.js';
import { continuationPrompt, RESTART_RESUME_PROMPT, QUEUED_NOTE_ACCOUNT, QUEUED_NOTE_REMOTE } from './format.js';
import type { DelegateCtx, DelegateRouteChoice, Gen, Job } from './jobTypes.js';
import { accountLimiterKey, delegateLimiter, remoteLimiterKey, type AcquiredSlot, type WorkspaceLimiter } from './limiter.js';
import { delegateRouteEvent } from './mcp.js';
import { type MigrateOptions, type MigrateResult, migrateSession } from './migrate/index.js';
import type { DelegatePersistence } from './persistence.js';
import { delegateQuota, type QuotaMemory, routePool } from './quota.js';
import { type DelegateIdRecord, extractTranscriptSummary } from './record.js';
import { accountCandidates, groupLabel, accountModelError, type RouteDeps } from './routes.js';

type AccountKey = import('../accounts/database.js').AccountKey;
type AccountUseLease = import('../accounts/account-purge.js').AccountUseLease;
interface HeldSlot extends AcquiredSlot {
  account?: AccountKey;
  use?: AccountUseLease;
  target?: { account: AccountKey; use: AccountUseLease };
}

export interface RoutingOptions {
  /** 读某委派的过程记录（jsonl），迁移失败兜底时提取已完成工作摘要 */
  readRecord?: (toolUseId: string) => Promise<Json[] | null>;
  useAccount?: (key: AccountKey) => AccountUseLease | null;
  /** 路线依赖（账号列表、默认账号等）；优先级低于 ctx.routeDeps，高于进程默认 */
  routeDeps?: RouteDeps;
  /** 跨账号会话迁移实现（默认 migrateSession，测试可注入） */
  migrate?: (backend: DelegateBackendId, opts: MigrateOptions) => Promise<MigrateResult>;
  /** 停用保留登录态，不能从候选列表或登录检查反推。 */
  isAccountDisabled?: (family: AccountFamily, id: string) => boolean;
  /** 查询指定后端账号的计费类型（账本用；不传默认 'subscription'） */
  accountKind?: (backend: LedgerBackend, accountId: string) => LedgerAccountKind;
  /** 额度用完的记忆（失败时记、跑完时清；默认进程内共用的 delegateQuota，测试可注入） */
  quota?: QuotaMemory;
  limiter?: WorkspaceLimiter;
  /** 父会话 id（供账本记录委派归属会话；跨机协同用于填 origin.sessionId） */
  sessionId?: string;
  /** 后端进度翻译成的子代理事件，交给 runner 推给前端 */
  onEvents?: (evs: Json[]) => void;
}

interface RoutingHost {
  persistence: Pick<DelegatePersistence, 'getId' | 'saveIdRecord'>;
  live(job: Job, gen: Gen): boolean;
  disposed(): boolean;
}

interface SlotRequest {
  acquired: AcquiredSlot | null;
  queuedNote(): string;
  wait(signal: AbortSignal): Promise<AcquiredSlot | null>;
  activate?(slot: HeldSlot): void;
}

// 共享存储族不代表共享主会话配置（如 Kiro CLI）。
const policies: Partial<Record<DelegateBackendId, {
  parentAccount: boolean;
  agentModel: boolean;
  groupForKind?(kind?: LedgerAccountKind): DelegateAccountGroup;
  taskCallerFirst?: boolean;
  kiroBalance?(options: Pick<RoutingOptions, 'accountKind'>, account: string): boolean;
}>> = {
  codex: { parentAccount: false, agentModel: false, taskCallerFirst: true },
  kirocli: { parentAccount: false, agentModel: false, kiroBalance: () => true },
  claude: {
    parentAccount: true,
    agentModel: true,
    kiroBalance: (options, account) => resolveAccountKind(options, 'claude', account) === 'kiro',
    groupForKind: kind => kind === 'api' || kind === 'kiro' ? kind : 'claude',
  },
};

export function runPolicy(backendId: string) {
  return isDelegateBackendId(backendId) ? policies[backendId] : undefined;
}

export function parentAccountId(backendId: string, ctx?: DelegateCtx | null): string | undefined {
  return isDelegateBackendId(backendId) && policies[backendId]?.parentAccount ? ctx?.account?.id : undefined;
}

/**
 * 新会话传给后端的模型 / 强度：Claude 后端依次看类型路线 > 智能体定义 > 默认路线 > 主会话；其它后端看类型路线 > 默认路线，
 * 智能体定义的强度另作兜底，但后端不接受强度时不传（传了会被引擎拒绝）。accountDefault（回退到账号默认模型）时不传模型，强度照旧
 */
export function runDefaults(
  agent: DelegateAgent,
  backendId: string,
  defaults: BackendDefaults | null | undefined,
  accountDefault: boolean,
): { resolvedDefaults: BackendDefaults | undefined; fallbackEffort: BackendRunOptions['effort'] } {
  const ov = defaults?.agents?.[agent.name];
  let model: string | null;
  let effort: BackendDefaults['effort'];
  let fallbackEffort: BackendRunOptions['effort'];
  if (isDelegateBackendId(backendId) && policies[backendId]?.agentModel) {
    const fmModel = agent.model === 'inherit' ? (defaults?.parentModel ?? null) : (agent.model ?? null);
    const agentEffort = isDelegateEffort(agent.effort) ? agent.effort : null;
    const parentRaw = defaults?.parentEffort;
    const parentEffort = isDelegateEffort(parentRaw) && EFFORTS.some((e) => e.id === parentRaw) ? parentRaw : null;
    model = ov?.model ?? fmModel ?? defaults?.model ?? defaults?.parentModel ?? null;
    effort = ov?.effort ?? agentEffort ?? defaults?.effort ?? parentEffort ?? null;
  } else {
    const agentEffort = isDelegateEffort(agent.effort) ? agent.effort : null;
    model = ov?.model ?? defaults?.model ?? null;
    effort = ov?.effort ?? defaults?.effort ?? null;
    const accepts = !isDelegateBackendId(backendId) || delegatePolicy(backendId).effort !== 'absent';
    if (agentEffort && accepts) fallbackEffort = agentEffort;
  }
  if (accountDefault) model = null;
  return { resolvedDefaults: model || effort ? { model, effort } : undefined, fallbackEffort };
}

export class DelegateRouting {
  private readonly limiter: WorkspaceLimiter;
  private readonly migrateFn: NonNullable<RoutingOptions['migrate']>;
  private readonly heldSlots = new WeakMap<Job, HeldSlot>();

  constructor(private readonly o: RoutingOptions, private readonly host: RoutingHost) {
    this.limiter = o.limiter ?? delegateLimiter;
    this.migrateFn = o.migrate ?? migrateSession;
  }

  activeCount(family: string, id: string): number {
    return this.limiter.activeCount(accountLimiterKey(family, id));
  }

  routeAccountIds(ctx: DelegateCtx, route: SubagentRoute, routedAccount = 'default'): Set<string> {
    const deps = ctx.routeDeps ?? this.o.routeDeps;
    const ids = deps?.accountsForGroup?.(route.group) ?? [routedAccount];
    return new Set(ids.filter(id => id && (!route.pinAccount || id === route.pinAccount)));
  }

  /** 列表和执行共用校验。只读取本地登录状态、模型缓存和额度记忆。 */
  selectAccount(
    ctx: DelegateCtx, agent: DelegateAgent, choice: DelegateRouteChoice | null, id: string, ids?: Set<string>,
  ): DelegateRouteChoice | { error: string; quota?: boolean } {
    if (agent.remote || choice?.backend.id === 'remote') return { error: '远端委派不支持 account_id' };
    if (!choice?.route) return { error: '当前没有可用的本地委派路线' };
    const { route, backend } = choice;
    if (!(ids ?? this.routeAccountIds(ctx, route, choice.accountId)).has(id)) {
      return { error: `该账号不在当前 ${groupLabel(route.group)} 路线内，请用 AgentList 查看可选账号` };
    }
    const availability = backend.accountAvailability?.(id) ?? backend.availability?.() ?? { ok: backend.available() };
    if (!availability.ok) return { error: availability.reason || '账号未登录或不可用' };
    const deps = this.effectiveRouteDeps(ctx, this.o.quota ?? delegateQuota);
    const selected = this.updateRoutedAccount(choice, agent.name, id, route, deps)!;
    const { resolvedDefaults, fallbackEffort } = runDefaults(agent, backend.id, selected.defaults, false);
    const model = resolvedDefaults?.model ?? null;
    const error = accountModelError({ ...route, model, effort: resolvedDefaults?.effort ?? fallbackEffort ?? null }, id, deps);
    if (error) return { error };
    const ref = { backend: backend.id, accountId: id, model };
    const blocked = deps?.quota ? deps.quota(ref) : (this.o.quota ?? delegateQuota).check(ref);
    if (blocked) return { error: blocked.reason, quota: true };
    return selected;
  }

  effectiveRouteDeps(ctx: DelegateCtx, quota: QuotaMemory): RouteDeps | undefined {
    const base = ctx.routeDeps ?? this.o.routeDeps;
    if (!base) return undefined;
    if (base.quota) return base;
    return { ...base, quota: (ref) => quota.check(ref) };
  }

  inferGroup(backendId: string, accountId?: string, explicit?: DelegateAccountGroup): DelegateAccountGroup | undefined {
    if (explicit) return explicit;
    if (backendId === 'remote') return undefined;
    const policy = isDelegateBackendId(backendId) ? policies[backendId] : undefined;
    if (!policy?.groupForKind) return isDelegateAccountGroup(backendId) ? backendId : 'claude';
    try {
      return policy.groupForKind(this.o.accountKind?.('claude', accountId ?? 'default'));
    } catch {
      return policy.groupForKind();
    }
  }

  requestSlot(job: Job, gen: Gen, rec0: DelegateIdRecord | null, remoteMachine?: string): SlotRequest {
    if (remoteMachine) {
      const key = remoteLimiterKey(remoteMachine);
      const limit = this.limiter.limit;
      return this.request([key], () => limit, () => QUEUED_NOTE_REMOTE(remoteMachine, this.limiter.activeCount(key) || limit));
    }
    const ctx = job.ctx;
    const isResume = !gen.attach && !!rec0?.sessionId;
    const routed0 = !isResume && gen.hasInitialRouted ? (gen.initialRouted ?? null) : null;
    const backendId = isResume
      ? (rec0.backend ?? ctx?.backend.id ?? 'claude')
      : (routed0?.backend.id ?? ctx?.backend.id ?? 'claude');
    const ctxAccount = parentAccountId(backendId, ctx);
    const initialAccountId = isResume
      ? (rec0.accountId ?? 'default')
      : (rec0?.accountId ?? routed0?.accountId ?? ctxAccount ?? 'default');
    const group = this.inferGroup(backendId, initialAccountId, isResume ? rec0.group : (routed0?.group ?? rec0?.group));
    const family = this.slotFamily(backendId, group);
    const currentRoute = routed0?.route ?? job.persistedRoute;
    const deps = ctx ? this.effectiveRouteDeps(ctx, this.o.quota ?? delegateQuota) : undefined;
    // 续接只等原账号；新会话且无 pinAccount 时按同账号类型（group）候选顺序寻找空位，满额自动换号
    let candidates: string[] = [];
    if (gen.requestedAccountId) {
      candidates = [gen.requestedAccountId];
    } else if (isResume) {
      candidates = [initialAccountId];
    } else if (routed0?.route?.pinAccount) {
      candidates = [routed0.route.pinAccount];
    } else if (group && deps?.accountsForGroup) {
      const { resolvedDefaults, fallbackEffort } = runDefaults(job.agent, backendId, routed0?.defaults ?? ctx?.defaults, false);
      const model = resolvedDefaults?.model ?? currentRoute?.model ?? null;
      const effort = resolvedDefaults?.effort ?? fallbackEffort ?? currentRoute?.effort ?? null;
      const pool = routePool(backendId, model);
      const target = currentRoute && { ...currentRoute, model, effort };
      candidates = accountCandidates(group, { pool, model, deps }).filter(id => !target || !accountModelError(target, id, deps));
    }
    if (!candidates.length) candidates = [initialAccountId];
    const keys: string[] = [];
    const accountByKey = new Map<string, string>();
    for (const id of candidates) {
      const k = accountLimiterKey(family, id);
      if (accountByKey.has(k)) continue;
      accountByKey.set(k, id);
      keys.push(k);
    }
    const limitOf = (k: string) => this.slotLimitFor(ctx, family, accountByKey.get(k) ?? initialAccountId);
    return this.request(keys, limitOf, () => {
      const running = keys.reduce((sum, k) => sum + this.limiter.activeCount(k), 0);
      const label = group ? groupLabel(group) : backendId;
      return gen.requestedAccountId
        ? `排队中：指定账号 ${gen.requestedAccountId} 已达同时运行上限（${running} 个在运行）`
        : QUEUED_NOTE_ACCOUNT(label, running);
    }, slot => {
      const acquiredAccountId = accountByKey.get(slot.key) ?? initialAccountId;
      // 排队期间授权池可能变化；自动调度也不能在池为空时回落到初选账号。
      if (!isResume && !gen.requestedAccountId && ctx && routed0?.route &&
          !this.routeAccountIds(ctx, routed0.route, routed0.accountId).has(acquiredAccountId)) {
        throw new Error('账号已不在当前委派路线授权范围内');
      }
      if (this.o.useAccount && backendId !== 'remote') {
        const actual = familyForBackend(backendId);
        if (!actual || actual !== family) throw new Error('委派账号类型不匹配');
        slot.account = { family: actual, id: acquiredAccountId };
        slot.use = this.acquireUse(slot.account);
      }
      if (isResume || acquiredAccountId === initialAccountId) return;
      gen.slotAccountId = acquiredAccountId;
      if (gen.hasInitialRouted && gen.initialRouted) {
        gen.initialRouted = this.updateRoutedAccount(gen.initialRouted, job.agent.name, acquiredAccountId, currentRoute, deps);
      }
      if (job.toolUseId && !this.host.disposed() && ctx) {
        const nextRouted = gen.hasInitialRouted ? (gen.initialRouted ?? null) : null;
        const baseBackend = nextRouted?.backend ?? ctx.backend;
        const defaults = nextRouted ? nextRouted.defaults : ctx.defaults;
        const { resolvedDefaults, fallbackEffort } = runDefaults(job.agent, baseBackend.id, defaults, nextRouted?.accountDefault === true);
        const skipped = nextRouted?.skipped
          ? { reason: nextRouted.skipped.reason, from: nextRouted.skipped.from, to: 'default' as const, skipped: true }
          : null;
        const ev = delegateRouteEvent(job.toolUseId, {
          backend: baseBackend.id,
          accountId: acquiredAccountId,
          model: resolvedDefaults?.model ?? null,
          effort: resolvedDefaults?.effort ?? fallbackEffort ?? null,
          ...(skipped ? { fallback: skipped } : {}),
        });
        const rk = JSON.stringify(ev);
        if (rk !== gen.lastRouteKey) {
          gen.lastRouteKey = rk;
          const rr = delegateRouteOf(ev);
          if (rr) job.runRoute = rr;
          this.o.onEvents?.([ev]);
        }
      }
    });
  }

  private request(
    keys: string[], limitOf: (key: string) => number, queuedNote: () => string, activate?: SlotRequest['activate'],
  ): SlotRequest {
    return {
      acquired: this.limiter.tryAcquireAny(keys, limitOf),
      queuedNote,
      wait: signal => this.limiter.acquireAny(keys, signal, limitOf),
      activate,
    };
  }

  recordBackendSession(
    job: Job,
    backendSessionId: string,
    accountId?: string,
    backendId?: string,
    group?: DelegateAccountGroup,
  ): void {
    if (!backendSessionId) return;
    const effBackend = backendId ?? job.ctx?.backend.id ?? 'agy';
    const cur: DelegateIdRecord = this.host.persistence.getId(job.conversationId) ?? {
      backend: effBackend,
      agent: job.agent.name,
      cwd: job.ctx?.cwd ?? '',
      createdAt: job.startedAt,
      ...(job.toolUseId ? { toolUseId: job.toolUseId } : {}),
    };
    const nextAcc = accountId && cur.accountId !== accountId ? accountId : undefined;
    const nextBackend = !cur.sessionId && backendId && cur.backend !== backendId ? backendId : undefined;
    const effGroup = group ?? cur.group ?? this.inferGroup(nextBackend ?? cur.backend, nextAcc ?? cur.accountId);
    const nextGroup = cur.group !== effGroup ? effGroup : undefined;
    if (cur.sessionId !== backendSessionId || nextAcc || nextBackend || nextGroup) {
      cur.sessionId = backendSessionId;
      if (nextAcc) cur.accountId = nextAcc;
      if (nextBackend) cur.backend = nextBackend;
      if (nextGroup) cur.group = nextGroup;
      const sending = job.gen.sending;
      const bound = sending?.awaitingSession === true;
      if (bound) delete sending.awaitingSession;
      this.host.persistence.saveIdRecord(job.conversationId, cur, bound);
    }
  }

  // 先登记并交给调用方 finally，再激活可能抛错的账号占用。
  hold(job: Job, held: HeldSlot): () => void {
    this.heldSlots.set(job, held);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // stopJob 可以提前归还并发名额，目录占用只能在这一代后端实际退场后归还。
      held.target?.use.release();
      held.use?.release();
      held.release();
      if (this.heldSlots.get(job) === held) this.heldSlots.delete(job);
    };
  }

  releaseAfterGrace(job: Job, delayMs: number): void {
    // 后端不理会取消、一直不返回时名额也不能永远占着：宽限一段时间后代为归还（归还是幂等的）
    const held = this.heldSlots.get(job);
    if (held) {
      this.heldSlots.delete(job);
      const t = setTimeout(() => held.release(), delayMs);
      t.unref?.();
    }
  }

  slotFamily(backendId: string, group?: DelegateAccountGroup): string {
    if (group) return familyForGroup(group);
    return familyForBackend(backendId) ?? backendId;
  }

  slotLimitFor(ctx: DelegateCtx | null | undefined, family: string, accountId: string): number {
    return ctx?.maxRuns?.(family, accountId) ?? this.limiter.limit;
  }

  /**
   * 运行中换号（失败换号 / 续接预检换号 / 跨类型回退）时，把持有的名额从旧账号转移到新账号。
   * 策略：立即释放旧账号名额，并用 forceAcquire 对新账号做允许临时超额的计数占用。
   * 理由：已在执行中的任务若阻塞等待新账号空位，在两账号互换或新账号满载时会死锁或长时间卡死；
   * forceAcquire 既能及时归还旧账号名额，又如实累加新账号的 active 计数，使后续新委派看到满额并避开。
   */
  private transferSlot(
    job: Job,
    backendId: string,
    accountId: string,
    group: DelegateAccountGroup | undefined,
    ctx: DelegateCtx | null | undefined,
  ): void {
    if (backendId === 'remote') return;
    const held = this.heldSlots.get(job);
    if (!held) return;
    const family = this.slotFamily(backendId, group);
    const nextKey = accountLimiterKey(family, accountId);
    if (held.key === nextKey) return;
    const target = held.target;
    if (this.o.useAccount && (target?.account.family !== family || target.account.id !== accountId)) {
      throw new Error('目标委派账号不可用');
    }
    const release = this.limiter.forceAcquire(nextKey, this.slotLimitFor(ctx, family, accountId));
    held.release();
    held.use?.release();
    held.key = nextKey;
    held.release = release;
    held.account = target?.account;
    held.use = target?.use;
    delete held.target;
  }

  private acquireUse(key: AccountKey): AccountUseLease {
    try {
      const lease = this.o.useAccount?.(key);
      if (lease) return lease;
    } catch { /* 账号库的内部错误不进入任务记录 */ }
    throw new Error('委派账号不可用，请重新选择账号');
  }

  checkUse(job: Job, backendId: string, id: string, target = false): AccountUseLease | undefined {
    if (!this.o.useAccount || backendId === 'remote') return;
    const held = this.heldSlots.get(job);
    const slot = target ? held?.target : held;
    const key = slot?.account;
    if (!slot?.use || !key || key.family !== familyForBackend(backendId) || key.id !== id) throw new Error('委派账号绑定已变化');
    // 停用后重新启用仍是同一 id。复核只比较代次，不能让旧任务取得新代次。
    const probe = this.acquireUse(key);
    try {
      if (probe.generation !== slot.use.generation) throw new Error('委派账号已变化，请重新续接');
      return slot.use;
    } finally {
      probe.release();
    }
  }

  private holdTarget(job: Job, backendId: string, id: string, group?: DelegateAccountGroup): void {
    if (!this.o.useAccount || backendId === 'remote') return;
    const held = this.heldSlots.get(job);
    const family = familyForBackend(backendId);
    if (!held || !family || family !== this.slotFamily(backendId, group) || held.target) {
      throw new Error('目标委派账号不可用');
    }
    const account = { family, id };
    const use = this.acquireUse(account);
    if (held.key === accountLimiterKey(family, id)) use.release();
    else held.target = { account, use };
  }

  // 候选列表还会过滤未登录等暂时不可用的账号，只有明确移除或停用才禁止原会话续接和迁移。
  checkResumeAccount(runner: DelegateBackend, id: string, role: '原' | '目标' = '原') {
    const family = familyForBackend(runner.id);
    let disabled, status;
    try {
      disabled = family && this.o.isAccountDisabled?.(family, id);
      if (!disabled) status = runner.accountAvailability?.(id);
    } catch {
      throw new Error(`${role}委派账号状态不可用，请重新选择账号`);
    }
    if (disabled) throw new Error(`${role}委派账号已停用，请重新选择账号`);
    if (status && !status.ok && /账号(?:已移除|不存在|已停用|已禁用|正在清理|清理中)/.test(status.reason ?? '')) {
      throw new Error(`${role}委派账号已移除、停用或清理中，请重新选择账号`);
    }
    return status;
  }

  switchFallback(job: Job, ctx: DelegateCtx, fb: DelegateRouteChoice): DelegateIdRecord {
    this.holdTarget(job, fb.backend.id, fb.accountId, fb.group);
    const rec = this.resetBackendSession(job, fb.backend.id, fb.group, fb.accountId);
    this.transferSlot(job, fb.backend.id, fb.accountId, fb.group, ctx);
    return rec;
  }

  /** 回退重跑前：丢掉失败那次的后端会话，之后续接用回退后的会话 */
  private resetBackendSession(
    job: Job,
    backendId: string,
    group?: DelegateAccountGroup,
    accountId?: string,
  ): DelegateIdRecord {
    const cur = this.host.persistence.getId(job.conversationId);
    const nextGroup = group ?? this.inferGroup(backendId, accountId);
    const next: DelegateIdRecord = {
      backend: backendId,
      ...(nextGroup ? { group: nextGroup } : {}),
      ...(accountId ? { accountId } : {}),
      agent: cur?.agent ?? job.agent.name,
      cwd: cur?.cwd ?? job.ctx?.cwd ?? '',
      createdAt: cur?.createdAt ?? job.startedAt,
      ...((cur?.toolUseId ?? job.toolUseId) ? { toolUseId: cur?.toolUseId ?? job.toolUseId } : {}),
    };
    // 旧账号已经收到的追加不能靠新账号续接。直到新会话登记前，重启都必须能重放它。
    const sending = job.gen.sending;
    if (sending?.handedOff) sending.awaitingSession = true;
    this.host.persistence.saveIdRecord(job.conversationId, next, !!sending);
    return next;
  }

  async switchAccount(params: {
    job: Job;
    gen: Gen;
    ctx: DelegateCtx;
    runner: DelegateBackend;
    backendId: string;
    group: DelegateAccountGroup;
    fromAccountId: string;
    toAccountId: string;
    rec: DelegateIdRecord | null;
    reasonLabel: string;
    originalPrompt: string;
    currentPrompt: string;
    preservePrompt: boolean;
  }): Promise<{
    rec: DelegateIdRecord;
    prompt: string;
    isNewSession: boolean;
    note: string;
  }> {
    const { job, ctx, runner, backendId, group, fromAccountId, toAccountId, rec, reasonLabel, originalPrompt, currentPrompt, preservePrompt } = params;
    // 管家委派没有跨账号迁移授权；不复制会话或按回退提示另建会话。
    if (ctx.assignment) throw new Error('管家委派不能切换账号');
    this.checkUse(job, backendId, fromAccountId);
    this.holdTarget(job, backendId, toAccountId, group);
    if (rec?.sessionId && isDelegateBackendId(backendId)) {
      const sessionId = rec.sessionId;
      const checkBinding = () => {
        if (!this.host.live(job, params.gen)) throw new Error('已取消');
        const bound = this.host.persistence.getId(job.conversationId);
        if (bound?.sessionId !== sessionId || bound.backend !== backendId || (bound.accountId ?? 'default') !== fromAccountId) {
          throw new Error('委派会话绑定已变化，请重新续接');
        }
        this.checkResumeAccount(runner, fromAccountId);
        this.checkResumeAccount(runner, toAccountId, '目标');
        this.checkUse(job, backendId, fromAccountId);
        this.checkUse(job, backendId, toAccountId, true);
      };
      checkBinding();
      let mig: MigrateResult;
      try {
        const move = { sessionId, cwd: rec.cwd || ctx.cwd, fromAccountId, toAccountId };
        mig = runner.migrate ? await runner.migrate({ ...move, taskId: job.conversationId, parentSessionId: this.o.sessionId })
          : await this.migrateFn(backendId, move);
      } catch {
        throw new Error('委派会话迁移失败，请重新续接');
      }
      checkBinding();
      if (mig.ok) {
        try {
          runner.forgetSession?.(toAccountId, mig.sessionId);
        } catch { /* 缓存清理失败不影响续接 */ }
        checkBinding();
        const updated: DelegateIdRecord = {
          ...rec,
          backend: backendId,
          group,
          accountId: toAccountId,
          sessionId: mig.sessionId,
        };
        this.host.persistence.saveIdRecord(job.conversationId, updated);
        this.transferSlot(job, backendId, toAccountId, group, ctx);
        return {
          rec: updated,
          prompt: preservePrompt ? currentPrompt : continuationPrompt(reasonLabel),
          isNewSession: false,
          note: `账号 ${fromAccountId} ${reasonLabel}，已切换到账号 ${toAccountId} 续接`,
        };
      }
      // 迁移失败兜底：在新账号新开会话，附前一会话已完成工作摘要
      const fallbackPrompt = await buildMigrationFallbackPrompt(this.o, job, originalPrompt, currentPrompt);
      checkBinding();
      const resetRec = this.resetBackendSession(job, backendId, group, toAccountId);
      this.transferSlot(job, backendId, toAccountId, group, ctx);
      return {
        rec: resetRec,
        prompt: fallbackPrompt,
        isNewSession: true,
        note: `账号 ${fromAccountId} ${reasonLabel}，会话迁移失败${mig.reason === '源文件不存在' ? '（源文件不存在）' : ''}，已兜底在账号 ${toAccountId} 新开会话继续`,
      };
    }
    const updated: DelegateIdRecord = {
      backend: backendId,
      group,
      accountId: toAccountId,
      agent: rec?.agent ?? job.agent.name,
      cwd: rec?.cwd ?? ctx.cwd,
      createdAt: rec?.createdAt ?? job.startedAt,
      ...((rec?.toolUseId ?? job.toolUseId) ? { toolUseId: rec?.toolUseId ?? job.toolUseId } : {}),
    };
    this.host.persistence.saveIdRecord(job.conversationId, updated);
    this.transferSlot(job, backendId, toAccountId, group, ctx);
    return {
      rec: updated,
      prompt: currentPrompt,
      isNewSession: true,
      note: `账号 ${fromAccountId} ${reasonLabel}，已切换到账号 ${toAccountId} 重试`,
    };
  }

  updateRoutedAccount(
    routed: DelegateRouteChoice | null,
    agentName: string,
    nextAcc: string,
    route: SubagentRoute | null,
    deps: RouteDeps | undefined,
  ): DelegateRouteChoice | null {
    if (!routed) return null;
    const effectiveRoute = routed.route ?? route;
    if (!effectiveRoute) return { ...routed, accountId: nextAcc };
    const nextModel = effectiveRoute.model;
    const nextDefaults: BackendDefaults = routed.defaults.agents?.[agentName]
      ? {
          ...routed.defaults,
          agents: {
            ...routed.defaults.agents,
            [agentName]: { ...routed.defaults.agents[agentName]!, model: nextModel },
          },
        }
      : { ...routed.defaults, model: nextModel };
    return { ...routed, accountId: nextAcc, defaults: nextDefaults };
  }
}

async function buildMigrationFallbackPrompt(o: RoutingOptions, job: Job, originalPrompt: string, currentPrompt: string): Promise<string> {
  let entries: Json[] | null = null;
  try {
    entries = (await o.readRecord?.(job.toolUseId)) ?? null;
  } catch {
    entries = null;
  }
  const summary = extractTranscriptSummary(entries, {
    extraFiles: [...job.filesChanged],
    extraText: fullPartial(job),
  });
  const baseTask = originalPrompt.trim() || currentPrompt.trim();
  const extraFollowUp =
    currentPrompt.trim() && currentPrompt.trim() !== baseTask && currentPrompt.trim() !== RESTART_RESUME_PROMPT
      ? `\n\n当前指令：\n${currentPrompt.trim()}`
      : '';
  if (!summary) {
    return `${baseTask}${extraFollowUp}\n\n（注：原账号会话迁移失败，已在新账号兜底新开会话；请先检查当前工作区进度再继续完成原任务。）`;
  }
  return (
    `${baseTask}${extraFollowUp}\n\n` +
    `[前一会话已完成工作的摘要（会话迁移失败兜底，已在新账号新开会话）]\n${summary}\n\n` +
    `请先检查当前工作区进度，避免重复已完成步骤，从中断处继续完成上述任务。`
  );
}
