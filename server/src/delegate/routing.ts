import {
  type AccountFamily, type DelegateAccountGroup, type DelegateBackendId, type LedgerAccountKind, type LedgerBackend,
  type SubagentRoute, delegatePolicy, delegateRouteOf, EFFORTS, familyForBackend, familyForGroup, isDelegateAccountGroup,
  isDelegateBackendId, isDelegateEffort,
} from '@cosyee/shared';
import type { Json } from '../engine/shared/jsonLines.js';
import { emitEvents } from './updates.js';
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
import { accountCandidates, groupLabel, modelForAccount, type RouteDeps } from './routes.js';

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
  pauseIfDraining(job: Job, gen: Gen): boolean;
}

interface SlotRequest {
  acquired: AcquiredSlot | null;
  wait(signal: AbortSignal, changed: (note: string) => void): Promise<AcquiredSlot | null>;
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

export function checkRequestedAccount(gen: Gen, id: string): void {
  if (gen.requestedAccountId && gen.requestedAccountId !== id) throw new Error('委派账号不可用，请重新选择账号');
}

export class DelegateRouting {
  private readonly limiter: WorkspaceLimiter;
  private readonly migrateFn: NonNullable<RoutingOptions['migrate']>;
  private readonly heldSlots = new WeakMap<Job, HeldSlot>();

  constructor(private readonly o: RoutingOptions, private readonly host: RoutingHost) {
    this.limiter = o.limiter ?? delegateLimiter;
    this.migrateFn = o.migrate ?? migrateSession;
  }

  slotCounts(family: string, id: string) {
    const key = accountLimiterKey(family, id);
    const running = this.limiter.runningCount(key);
    return { running, waiting: this.limiter.waitingCount(key), retiring: this.limiter.activeCount(key) - running };
  }

  routeAccountIds(ctx: DelegateCtx, route: SubagentRoute): Set<string> {
    const deps = ctx.routeDeps ?? this.o.routeDeps;
    const ids = deps?.accountsForGroup?.(route.group) ?? ['default'];
    return new Set(ids.filter(id => id && (!route.pinAccount || id === route.pinAccount)));
  }

  /** 列表和执行共用校验。只读取本地登录状态、模型缓存和额度记忆。 */
  selectAccount(
    ctx: DelegateCtx, agent: DelegateAgent, choice: DelegateRouteChoice | null, id: string, ids?: Set<string>,
  ): DelegateRouteChoice | { error: string; quota?: boolean } {
    if (agent.remote || choice?.backend.id === 'remote') return { error: '远端委派不支持 account_id' };
    if (!choice?.route) return { error: '当前没有可用的本地委派路线' };
    const { route, backend } = choice;
    if (!(ids ?? this.routeAccountIds(ctx, route)).has(id)) {
      return { error: `该账号不在当前 ${groupLabel(route.group)} 路线内，请用 delegate_agents 查看可选账号` };
    }
    const availability = backend.accountAvailability?.(id) ?? backend.availability?.() ?? { ok: backend.available() };
    if (!availability.ok) return { error: availability.reason || '账号未登录或不可用' };
    const deps = this.effectiveRouteDeps(ctx, this.o.quota ?? delegateQuota);
    const selected = this.updateRoutedAccount(choice, agent.name, id, route, deps)!;
    const accountDefaults = selected.defaults.agents?.[agent.name] ?? selected.defaults;
    if (route.model && !accountDefaults.model) return { error: `账号不支持模型 ${route.model}` };
    const model = runDefaults(agent, backend.id, selected.defaults, false).resolvedDefaults?.model ?? null;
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

  newBinding(ctx: DelegateCtx, route: DelegateRouteChoice | null, rec: DelegateIdRecord | undefined,
    requested?: string, attach?: Job): NonNullable<Gen['binding']> {
    if (attach) {
      const backend = ctx.backend.id === 'remote' ? ctx.backend : ctx.backendFor?.('remote');
      if (backend?.id !== 'remote' || !backend.available()) throw new Error('接回委派的远端后端不可用');
      const accountId = attach.agent.remote?.machine.trim() || (rec?.backend === 'remote' && rec.accountId?.trim());
      if (!accountId) throw new Error('接回远端委派缺少机器名');
      if (rec && (rec.accountId !== accountId || rec.backend !== backend.id)) {
        this.host.persistence.saveIdRecord(attach.conversationId, { ...rec, backend: backend.id, accountId });
      }
      return { backend, accountId };
    }
    const backend = route?.backend ?? ctx.backend;
    if (backend.id === 'remote') return { backend, accountId: route?.accountId?.trim() ?? '' };
    const parent = runPolicy(backend.id)?.parentAccount ? ctx.account?.id : undefined;
    const selected = requested ?? route?.accountId ?? parent;
    const group = this.inferGroup(backend.id, selected, route?.group ?? route?.route?.group);
    const previous = group && rec?.backend === backend.id && rec.group === group ? rec.accountId : undefined;
    const accountId = selected ?? previous;
    // 未指定账号且不管理账号租约时，default 只是名额键，后端自行解析默认账号。
    return { backend, group, accountId: accountId ?? 'default', implicit: !accountId && !this.o.useAccount };
  }

  private bindingGuard(job: Job, expected: DelegateIdRecord | null | undefined) {
    // 既检查原地变更，也识别两次登记后又换回原值的情况。
    const { sessionId, backend, group, accountId } = expected ?? {};
    return () => {
      const bound = this.host.persistence.getId(job.conversationId);
      if (bound !== (expected ?? undefined) || bound?.sessionId !== sessionId || bound?.backend !== backend ||
          bound?.group !== group || bound?.accountId !== accountId) throw new Error('委派会话绑定已变化，请重新续接');
    };
  }

  requestSlot(job: Job, gen: Gen, rec0: DelegateIdRecord | null, remoteMachine?: string): SlotRequest {
    const checkBinding = this.bindingGuard(job, rec0);
    if (remoteMachine) {
      const key = remoteLimiterKey(remoteMachine);
      const limit = this.limiter.limit;
      return this.request(job.conversationId, [key], () => limit, counts => QUEUED_NOTE_REMOTE(remoteMachine, counts), checkBinding);
    }
    const ctx = job.ctx;
    const isResume = !gen.attach && !!rec0?.sessionId;
    const routed0 = !isResume && gen.hasInitialRouted ? (gen.initialRouted ?? null) : null;
    const backendId = isResume ? rec0.backend ?? gen.backendId : gen.binding!.backend.id;
    const initialAccountId = isResume ? rec0.accountId ?? 'default' : gen.binding!.accountId;
    const group = isResume ? this.inferGroup(backendId, initialAccountId, rec0.group) : gen.binding!.group;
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
    } else if (group && deps) {
      const routeModel = currentRoute?.model ?? null;
      const pool = routePool(backendId, routeModel);
      candidates = accountCandidates(group, { pool, model: routeModel, deps }).filter((id) => {
        if (currentRoute?.model && modelForAccount(currentRoute, id, deps) === null) return false;
        return true;
      });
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
    return this.request(job.conversationId, keys, limitOf, counts => {
      const label = group ? groupLabel(group) : backendId;
      return gen.requestedAccountId
        ? `排队中：指定账号 ${gen.requestedAccountId} 已达同时运行上限（${counts}）`
        : QUEUED_NOTE_ACCOUNT(label, counts);
    }, slot => {
      checkBinding();
      const acquiredAccountId = accountByKey.get(slot.key) ?? initialAccountId;
      if (this.o.useAccount && backendId !== 'remote') {
        const actual = familyForBackend(backendId);
        if (!actual || actual !== family) throw new Error('委派账号类型不匹配');
        slot.account = { family: actual, id: acquiredAccountId };
        slot.use = this.acquireUse(slot.account);
      }
      if (isResume || acquiredAccountId === initialAccountId) return;
      gen.binding = { backend: gen.binding!.backend, accountId: acquiredAccountId, group };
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
          emitEvents(this.o, [ev]);
        }
      }
    });
  }

  private request(
    owner: string, keys: string[], limitOf: (key: string) => number, queuedNote: (counts: string) => string, activate?: SlotRequest['activate'],
  ): SlotRequest {
    return {
      acquired: this.limiter.tryAcquireAny(keys, limitOf, owner),
      wait: (signal, changed) => {
        return this.limiter.acquireAny(keys, signal, limitOf, owner, ({ running, retiring, waiting, position }) => {
          const counts = `${running} 个在运行` + (retiring ? `，${retiring} 个退场中` : '');
          const queue = keys.length === 1 ? `排队 ${waiting}，位次 ${position}` : `最快位次 ${position}`;
          changed(queuedNote(`${counts}，${queue}`));
        });
      },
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
      this.host.persistence.saveIdRecord(job.conversationId, {
        ...cur, sessionId: backendSessionId, ...(nextAcc && { accountId: nextAcc }),
        ...(nextBackend && { backend: nextBackend }), ...(nextGroup && { group: nextGroup }),
      });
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
      held.release();
      held.target?.use.release();
      held.use?.release();
      if (this.heldSlots.get(job) === held) this.heldSlots.delete(job);
    };
  }

  releaseAfterGrace(job: Job, delayMs: number): void {
    // 后端不理会取消、一直不返回时名额也不能永远占着：宽限一段时间后代为归还（归还是幂等的）
    const held = this.heldSlots.get(job);
    if (held) {
      this.heldSlots.delete(job);
      if (delayMs <= 0) return held.release();
      this.limiter.retire(held.key, held.release);
      const t = setTimeout(held.release, delayMs);
      t.unref?.();
    }
  }

  private slotFamily(backendId: string, group?: DelegateAccountGroup): string {
    if (group) return familyForGroup(group);
    return familyForBackend(backendId) ?? backendId;
  }

  slotLimitFor(ctx: DelegateCtx | null | undefined, family: string, accountId: string): number {
    return ctx?.maxRuns?.(family, accountId) ?? this.limiter.limit;
  }

  // 旧请求已经结束。先还旧名额再按 FIFO 等目标，互换不死锁；两端目录租约保留到复核完成。
  private async transferSlot(
    job: Job, gen: Gen,
    backend: DelegateBackend,
    accountId: string,
    group: DelegateAccountGroup | undefined,
    ctx: DelegateCtx, prepare: () => DelegateIdRecord,
  ): Promise<DelegateIdRecord> {
    const backendId = backend.id;
    const checkBinding = this.bindingGuard(job, this.host.persistence.getId(job.conversationId));
    const bind = () => {
      const record = prepare();
      const previous = gen.binding;
      // 保存时可能同步回调；仅在尚未提交就抛错时恢复原绑定。
      gen.binding = { backend, accountId, group: record.group };
      try {
        this.host.persistence.saveIdRecord(job.conversationId, record);
      } catch (e) {
        if (this.host.persistence.getId(job.conversationId) !== record) gen.binding = previous;
        throw e;
      }
      return record;
    };
    if (backendId === 'remote') return bind();
    const held = this.heldSlots.get(job);
    if (!held || !this.host.live(job, gen)) throw new Error('已取消');
    const family = this.slotFamily(backendId, group);
    const nextKey = accountLimiterKey(family, accountId);
    if (held.key === nextKey) return bind();
    const target = held.target;
    if (this.o.useAccount && (target?.account.family !== family || target.account.id !== accountId)) {
      throw new Error('目标委派账号不可用');
    }
    if (this.host.pauseIfDraining(job, gen)) throw new Error('已取消');
    held.release();
    // 与退避重试一样，排空立即暂停；仍受原运行超时约束。
    const ac = job.retryAbort = new AbortController();
    let slot: AcquiredSlot | null;
    try {
      slot = await this.limiter.acquireAny([nextKey], ac.signal,
        () => this.slotLimitFor(ctx, family, accountId), job.conversationId);
    } finally {
      if (job.retryAbort === ac) job.retryAbort = null;
    }
    if (!slot || !this.host.live(job, gen) || this.heldSlots.get(job) !== held) {
      slot?.release();
      throw new Error('已取消');
    }
    let record: DelegateIdRecord;
    try {
      if (target) this.checkUse(job, backendId, accountId, true);
      checkBinding();
      record = bind();
    } catch (e) {
      slot.release();
      throw e;
    }
    held.release = slot.release;
    held.key = nextKey;
    held.use?.release();
    held.account = target?.account;
    held.use = target?.use;
    delete held.target;
    return record;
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
    if (role === '目标' && !(status?.ok ?? runner.availability?.().ok ?? runner.available())) {
      throw new Error('目标委派账号不可用');
    }
    return status;
  }

  retrySession(job: Job, gen: Gen, ctx: DelegateCtx, runner: DelegateBackend, rec: DelegateIdRecord | null) {
    const id = (rec?.sessionId ? rec.accountId : gen.binding?.accountId) ?? 'default';
    checkRequestedAccount(gen, id);
    if (!rec?.sessionId) {
      try {
        const status = this.checkResumeAccount(runner, id);
        if (status?.ok ?? runner.availability?.().ok ?? runner.available()) return;
      } catch { /* 无会话时停用、移除也可改选候选账号 */ }
      return 'unavailable' as const;
    }
    this.checkResumeAccount(runner, id);
    const group = this.inferGroup(runner.id, id, rec.group);
    const key = accountLimiterKey(this.slotFamily(runner.id, group), id);
    if (this.heldSlots.get(job)?.key === key) return;
    // 后端已在目标账号登记会话，只转移占用和名额，不再迁移会话。
    this.holdTarget(job, runner.id, id, group);
    return this.transferSlot(job, gen, runner, id, group, ctx, () => {
      this.checkResumeAccount(runner, id);
      return rec;
    });
  }

  async switchFallback(job: Job, gen: Gen, ctx: DelegateCtx, fb: DelegateRouteChoice): Promise<DelegateIdRecord> {
    this.holdTarget(job, fb.backend.id, fb.accountId, fb.group);
    return this.transferSlot(job, gen, fb.backend, fb.accountId, fb.group, ctx,
      () => {
        this.checkResumeAccount(fb.backend, fb.accountId, '目标');
        return this.resetBackendSession(job, fb.backend.id, fb.group, fb.accountId);
      });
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
      if (!mig.ok && mig.reason === '委派不存在') throw new Error(mig.reason);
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
        await this.transferSlot(job, params.gen, runner, toAccountId, group, ctx, () => {
          checkBinding();
          return updated;
        });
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
      const resetRec = await this.transferSlot(job, params.gen, runner, toAccountId, group, ctx, () => {
        checkBinding();
        return this.resetBackendSession(job, backendId, group, toAccountId);
      });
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
    await this.transferSlot(job, params.gen, runner, toAccountId, group, ctx, () => {
      this.checkResumeAccount(runner, toAccountId, '目标');
      return updated;
    });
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
    const nextModel = modelForAccount(effectiveRoute, nextAcc, deps);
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
