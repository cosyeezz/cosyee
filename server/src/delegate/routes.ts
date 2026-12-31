// 委派路线：每个代理类型由哪个账号类型（group，唯一决定 backend）、用什么模型执行（SubagentConfig.delegate）。
// 这里只做纯计算：给定配置与后端集合，算出候选账号顺序、某个类型实际走哪条路线、委派整体能不能生效。
import { backendMcpTransports } from './mcpSync.js';
import {
  backendForGroup, delegatePolicy, isDelegateBackendId,
  DELEGATE_LABELS,
  type DelegateAccountGroup,
  type DelegateBackendId,
  type DelegateModelList,
  type Effort,
  type SubagentAvailability,
  type SubagentConfig,
  type SubagentRoute,
  type SubagentRouteStep,
  type SubagentState,
} from '@cosyee/shared';
import type { BackendDefaults, DelegateBackend } from './backend.js';
import { delegateQuota, type QuotaBlock, type QuotaRouteRef } from './quota.js';

const LABEL: Record<string, string> = DELEGATE_LABELS;
const GROUP_LABEL: Record<DelegateAccountGroup, string> = { ...DELEGATE_LABELS, api: 'API', kiro: 'Kiro' };

export interface RouteDeps {
  backendFor(id: string): DelegateBackend | null;
  /** 某账号类型下当前账号 id 列表（按列表顺序）；不传时退回单账号 'default'（兼容旧测试） */
  accountsForGroup?(group: DelegateAccountGroup): readonly string[];
  /** 某账号类型的默认委派账号 id；没设返回 null / undefined */
  defaultAccountForGroup?(group: DelegateAccountGroup): string | null | undefined;
  directoryReady?(backend: DelegateBackendId, id: string): Promise<void> | undefined;
  /** 路线 / 账号是不是因额度用完暂时不能用（默认查进程内的额度记忆 delegateQuota；测试可注入） */
  quota?(route: QuotaRouteRef): QuotaBlock | null;
  /** 读某后端某账号的已缓存模型列表（默认调 backend.cachedModels?.(accountId)；测试可注入） */
  cachedModels?(backend: DelegateBackendId, accountId: string): DelegateModelList | null;
}

const defaultRoutes: { deps: RouteDeps }[] = [];

/** 未显式传 deps 时使用最近仍有效的注册。按注册而非对象身份撤销，null 清空所有旧注册。 */
export function setDefaultRouteDeps(deps: RouteDeps | null): () => void {
  if (!deps) {
    defaultRoutes.length = 0;
    return () => {};
  }
  const entry = { deps };
  defaultRoutes.push(entry);
  return () => {
    const index = defaultRoutes.indexOf(entry);
    if (index >= 0) defaultRoutes.splice(index, 1);
  };
}

function checkQuota(ref: QuotaRouteRef, deps: RouteDeps): QuotaBlock | null {
  try {
    return deps.quota ? deps.quota(ref) : delegateQuota.check(ref);
  } catch {
    return null;
  }
}

interface AccountCandidatesOptions {
  /** 额度池（如 'gemini' / 'third-party' / 'opus' / 'sonnet'）；指定时按该池 + 整账号判断是否额度用完 */
  pool?: string | null;
  /** 路线模型（未指定 pool 时用于推算额度池） */
  model?: string | null;
  /** 指定优先账号 id（由服务端内部路线 pinAccount 传入）：可用时排到候选首位 */
  pinAccount?: string | null;
  /** 可选注入依赖；不传时使用 setDefaultRouteDeps 注册的进程默认依赖 */
  deps?: RouteDeps;
}

/**
 * 返回某账号类型下当前可用（已登录）的候选账号 id：
 * - 顺序：默认账号 → 其余账号按列表顺序（没设默认 = 列表第一个当默认）；
 * - quota.ts 记录为额度用完（对给定 pool 或整账号）的账号挪到末尾（不剔除），组内保持原顺序。
 */
export function accountCandidates(group: DelegateAccountGroup, opts?: AccountCandidatesOptions): string[] {
  const deps = opts?.deps ?? defaultRoutes.at(-1)?.deps;
  if (!deps) return [];
  const backendId = backendForGroup(group);
  const backend = deps.backendFor(backendId);
  if (!backend) return [];

  const isUsable = (id: string): boolean => {
    if (backend.accountAvailability) return backend.accountAvailability(id).ok;
    if (backend.availability) return backend.availability().ok;
    return backend.available();
  };

  const defId = deps.defaultAccountForGroup?.(group) ?? null;
  const preferred = opts?.pinAccount || defId;
  if (preferred && deps.directoryReady?.(backendId, preferred)) return [];
  const rawIds: readonly string[] = deps.accountsForGroup ? deps.accountsForGroup(group) : ['default'];
  const available: string[] = [];
  const seen = new Set<string>();
  for (const id of rawIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (isUsable(id)) available.push(id);
  }
  if (!available.length) return [];

  let ordered = available;
  if (defId) {
    const idx = available.indexOf(defId);
    if (idx > 0) {
      ordered = [defId, ...available.slice(0, idx), ...available.slice(idx + 1)];
    }
  }

  const okList: string[] = [];
  const exhaustedList: string[] = [];
  for (const id of ordered) {
    const ref: QuotaRouteRef = {
      backend: backendId,
      accountId: id,
      ...(opts?.pool ? { pool: opts.pool } : { model: opts?.model ?? null }),
    };
    if (checkQuota(ref, deps)) exhaustedList.push(id);
    else okList.push(id);
  }
  const result = [...okList, ...exhaustedList];
  const pin = opts?.pinAccount;
  if (pin) {
    const idx = result.indexOf(pin);
    if (idx > 0) return [pin, ...result.slice(0, idx), ...result.slice(idx + 1)];
  }
  return result;
}

/** 目录缺失时保留原值交给引擎；不能把目录不匹配翻译成「未指定」。 */
export function accountModelError(route: SubagentRoute, accountId: string, deps?: RouteDeps): string | null {
  if (!route.model && !route.effort) return null;
  const d = deps ?? defaultRoutes.at(-1)?.deps;
  const list = d?.cachedModels ? d.cachedModels(route.backend, accountId) : d?.backendFor(route.backend)?.cachedModels?.(accountId);
  if (!list) return null;
  const model = route.model ? list.models.find(m => m.value === route.model)
    : list.models.find(m => m.isDefault) ?? list.models.find(m => m.value === list.current?.model) ?? list.models[0];
  if (!model) return `账号 ${accountId} 不支持模型 ${route.model ?? '默认模型'}，请重新选择完整模型 ID`;
  if (route.effort && !model.efforts.includes(route.effort)) return `账号 ${accountId} 的模型 ${model.value} 不支持强度 ${route.effort}`;
  return null;
}

export function modelForAccount(route: SubagentRoute, accountId: string, deps?: RouteDeps): string | null {
  return accountModelError(route, accountId, deps) ? null : route.model;
}

function routeAccounts(route: SubagentRoute, deps: RouteDeps): string[] {
  const ids = accountCandidates(route.group, { model: route.model, pinAccount: route.pinAccount, deps });
  return route.pinAccount ? ids.filter(id => id === route.pinAccount) : ids;
}

/** 额度已知用完时的原因：仅当该类型下全部候选账号都额度用完才返回 QuotaBlock；只要还有一个没用完就返回 null */
function routeQuotaBlock(route: SubagentRoute | null | undefined, deps: RouteDeps): QuotaBlock | null {
  if (!route) return null;
  const candidates = routeAccounts(route, deps);
  if (!candidates.length) return null;
  const blocks: QuotaBlock[] = [];
  for (const accountId of candidates) {
    if (accountModelError(route, accountId, deps)) continue;
    const q = checkQuota({ backend: route.backend, accountId, model: route.model }, deps);
    if (!q) return null;
    blocks.push(q);
  }
  // 全部候选都用完：取最早重置的那个（那之后该类型就会恢复可用）；未知重置时间的排最后
  if (!blocks.length) return null;
  return blocks.reduce((best, b) => ((b.resetsAt ?? Infinity) < (best.resetsAt ?? Infinity) ? b : best));
}

/**
 * 类型自己的路线现在该不该走：先看后端 / 账号可用（routeAvailability），再看额度（全部候选账号都用完且没到重置时间就不走）。
 * 额度只用来决定「类型自己的路线 → 默认路线」：默认路线、账号列表、委派整体的可用性不看额度
 * （默认路线额度用完也没别的可退，照样跑、照样报错）。
 */
function stepOwnAvailability(route: SubagentRoute | null | undefined, deps: RouteDeps): SubagentAvailability {
  const a = stepAvailability(route, deps);
  if (!a.ok) return a;
  const q = routeQuotaBlock(route, deps);
  return q ? { ok: false, reason: q.reason } : a;
}

/** 路线（含备选链）里任一类型现在能走（看额度）= ok；都不能时给主类型的原因 */
export function ownRouteAvailability(route: SubagentRoute | null | undefined, deps: RouteDeps): SubagentAvailability {
  return chainAvailability(route, deps, stepOwnAvailability);
}

/** 路线（含备选链）里任一类型有可用账号 = ok（不看额度）；都不能时给主类型的原因 */
export function routeAvailability(route: SubagentRoute | null | undefined, deps: RouteDeps): SubagentAvailability {
  return chainAvailability(route, deps, stepAvailability);
}

function chainAvailability(
  route: SubagentRoute | null | undefined,
  deps: RouteDeps,
  check: (r: SubagentRoute | null | undefined, deps: RouteDeps) => SubagentAvailability,
): SubagentAvailability {
  if (!route) return check(route, deps);
  const chain = routeChain(route);
  if (chain.length === 1) return check(route, deps);
  const reasons: string[] = [];
  for (const step of chain) {
    const a = check(step, deps);
    if (a.ok) return a;
    reasons.push(`${groupLabel(step.group)}：${a.reason ?? '路线不可用'}`);
  }
  return { ok: false, reason: reasons.join('；') };
}

/** 账号类型的显示名（给通知 / 提示用） */
export function groupLabel(group: DelegateAccountGroup): string {
  return GROUP_LABEL[group] ?? group;
}

/** 备选项展开成普通路线：backend 由 group 推出，不带备选 */
function expandStep(step: SubagentRouteStep): SubagentRoute {
  return { backend: backendForGroup(step.group), group: step.group, model: step.model, effort: step.effort };
}

/** 路线展开成有序的单步路线：主类型（去掉 fallbacks）→ 备选 1 → 备选 2…；同一 group 只保留第一次出现 */
export function routeChain(route: SubagentRoute): SubagentRoute[] {
  const { fallbacks, ...rest } = route;
  const main: SubagentRoute = fallbacks === undefined ? route : rest;
  const out: SubagentRoute[] = [main];
  const seen = new Set<DelegateAccountGroup>([main.group]);
  for (const step of fallbacks ?? []) {
    if (seen.has(step.group)) continue;
    seen.add(step.group);
    out.push(expandStep(step));
  }
  return out;
}

function stepAvailability(route: SubagentRoute | null | undefined, deps: RouteDeps): SubagentAvailability {
  if (!route) return { ok: false, reason: '还没有选择委派账号' };
  const backend = deps.backendFor(route.backend);
  if (!backend) return { ok: false, reason: `${LABEL[route.backend] ?? route.backend} 委派不可用` };
  const reasons: string[] = [];
  for (const id of routeAccounts(route, deps)) {
    const reason = accountModelError(route, id, deps);
    if (!reason) return { ok: true };
    reasons.push(reason);
  }
  if (reasons.length) return { ok: false, reason: reasons.join('；') };
  if (!deps.accountsForGroup && backend.accountAvailability) return backend.accountAvailability('default');
  if (backend.availability) {
    const ba = backend.availability();
    if (!ba.ok) return ba;
  } else if (!backend.available()) {
    return { ok: false, reason: `${backend.label} 不可用` };
  }
  return { ok: false, reason: `${GROUP_LABEL[route.group] ?? LABEL[route.backend] ?? route.group} 没有已登录账号` };
}

/** 委派整体能否生效：看默认路线（类型自己的路线不可用时都要退回它） */
export function delegateAvailability(cfg: SubagentConfig, deps: RouteDeps): SubagentAvailability {
  return routeAvailability(cfg.delegate.default, deps);
}

interface ResolvedRoute {
  backend: DelegateBackend;
  /** 实际选中的那一步（单步路线，不带 fallbacks） */
  route: SubagentRoute;
  /** 本次首选账号 id（= accountCandidates(route.group) 第一个） */
  accountId: string;
  /** true = 该类型自己配置了路线（且可用）；false = 跟随默认路线 */
  own: boolean;
  /** 自己的路线不可用、退回默认路线的原因 */
  fallbackReason?: string;
  /** 退回默认路线时，原来配置的那条路线 */
  fallbackFrom?: SubagentRoute;
  /** 选中的是链里第几项（0 = 主类型）；0 时不给 */
  chainIndex?: number;
  /** 链里排在选中项前面、因不可用被跳过的类型与原因 */
  chainSkipped?: { group: DelegateAccountGroup; reason: string }[];
}

interface ChainPick {
  index: number;
  route: SubagentRoute;
  backend: DelegateBackend;
  accountId: string;
  skipped: { group: DelegateAccountGroup; reason: string }[];
}

function accountOf(step: SubagentRoute, deps: RouteDeps): string | undefined {
  return routeAccounts(step, deps).find(id => !accountModelError(step, id, deps));
}

/**
 * 在链里取第一个可走的类型。quotaAware = 看额度（类型自己的路线）；
 * 默认路线先按看额度挑，全都用完时退回不看额度、取第一个有账号的（默认路线额度用完也没别的可退，照样跑）。
 * exclude = 已经没能开始的类型。
 */
function pickFromChain(route: SubagentRoute, deps: RouteDeps, quotaAware: boolean, exclude?: ReadonlySet<DelegateAccountGroup>): ChainPick | null {
  const chain = routeChain(route);
  const passes = quotaAware ? [stepOwnAvailability] : [stepOwnAvailability, stepAvailability];
  let skipped: ChainPick['skipped'] = [];
  for (const check of passes) {
    skipped = [];
    for (let i = 0; i < chain.length; i++) {
      const step = chain[i]!;
      if (exclude?.has(step.group)) {
        skipped.push({ group: step.group, reason: '没能开始' });
        continue;
      }
      const a = check(step, deps);
      const backend = deps.backendFor(step.backend);
      const accountId = a.ok && backend ? accountOf(step, deps) : undefined;
      if (a.ok && backend && accountId) return { index: i, route: step, backend, accountId, skipped };
      skipped.push({ group: step.group, reason: a.reason ?? '路线不可用' });
    }
  }
  return null;
}

/**
 * 某个代理类型实际走的路线：自己的路线（链里第一个可用类型）> 默认路线（链里第一个可用类型）> null（委派不可用）。
 */
export function resolveRoute(cfg: SubagentConfig, agentName: string, deps: RouteDeps): ResolvedRoute | null {
  const ownRoute = cfg.delegate.agents?.[agentName];
  let fallbackReason: string | undefined;
  if (ownRoute) {
    const p = pickFromChain(ownRoute, deps, true);
    if (p) {
      return {
        backend: p.backend,
        route: p.route,
        accountId: p.accountId,
        own: true,
        ...(p.index > 0 ? { chainIndex: p.index, chainSkipped: p.skipped } : {}),
      };
    }
    if (routeChain(ownRoute).some(step => step.model || step.effort)) return null;
    fallbackReason = ownRouteAvailability(ownRoute, deps).reason ?? '路线不可用';
  }
  const def = cfg.delegate.default;
  const p = def ? pickFromChain(def, deps, false) : null;
  if (!def || !p) return null;
  return {
    backend: p.backend,
    route: p.route,
    accountId: p.accountId,
    own: false,
    ...(p.index > 0 ? { chainIndex: p.index, chainSkipped: p.skipped } : {}),
    ...(fallbackReason && ownRoute ? { fallbackReason, fallbackFrom: ownRoute.fallbacks === undefined ? ownRoute : routeChain(ownRoute)[0]! } : {}),
  };
}

interface FallbackRoute extends ResolvedRoute {
  accountDefault: false;
  kind: 'chain' | 'default';
}

interface FallbackOptions {
  /** 这次一开始就因额度 / 未登录跳过了自己的路线、跑的是默认路线 */
  onDefault?: boolean;
  /** 已经没能开始的类型（own = 在类型自己的路线里，否则在默认路线里）；不传 = 把当前 resolveRoute 选中的当作刚失败的 */
  failed?: { group: DelegateAccountGroup; own: boolean }[];
  /** 已经从自己的路线改走过默认路线：不再有「自己的路线 → 默认路线」与「账号默认模型」，只剩默认路线链里的下一个类型 */
  afterDefault?: boolean;
}

/**
 * 委派还没开始（没有模型输出 / 工具调用）就失败时换什么重跑，按顺序：
 * 1. 类型自己的路线链里，还没失败且可用的下一个类型（kind = chain）；
 * 2. 默认路线链里第一个还没失败且可用的类型（走的是自己的路线时 kind = default，已经在默认路线上时 kind = chain）；
 * 指定模型或强度的自有链不隐式转默认路线；永不合成账号默认模型。
 * 和刚失败的是不是同一个由调用方按实际用的后端 / 账号 / 模型比较。
 * 自己的路线刚因额度用完失败时额度记忆已经记下、resolveRoute 会判它不可用，这时仍按「跑的是自己的路线」算；
 * opts.onDefault = 这次一开始就因额度跳过了自己的路线、跑的是默认路线（由委派任务告知）。
 */
export function fallbackRoute(cfg: SubagentConfig, agentName: string, deps: RouteDeps, opts: FallbackOptions = {}): FallbackRoute | null {
  const ownRoute = cfg.delegate.agents?.[agentName];
  const def = cfg.delegate.default;
  let failed = opts.failed;
  if (!failed) {
    const r = resolveRoute(cfg, agentName, deps);
    if (!r) return null;
    const ranOwn = r.own || (!opts.onDefault && !!ownRoute && !!r.fallbackFrom && routeAvailability(ownRoute, deps).ok);
    failed = [{ group: r.route.group, own: ranOwn }];
  }
  // 已跳过的项不会在后面的尝试失败时被重新插到队首。
  const throughLast = (route: SubagentRoute, own: boolean) => {
    const chain = routeChain(route);
    const last = failed.filter(f => f.own === own).at(-1);
    const index = chain.findIndex(step => step.group === last?.group);
    return new Set(chain.slice(0, index + 1).map(step => step.group));
  };
  const ranDefault = !!opts.onDefault || !!opts.afterDefault || failed.some((f) => !f.own);

  if (ownRoute && !ranDefault && !opts.afterDefault) {
    const failedOwn = throughLast(ownRoute, true);
    const p = pickFromChain(ownRoute, deps, true, failedOwn);
    if (p) return { backend: p.backend, route: p.route, accountId: p.accountId, own: true, accountDefault: false, kind: 'chain', chainIndex: p.index,
      chainSkipped: p.skipped.filter(s => !failedOwn.has(s.group)) };
    if (routeChain(ownRoute).some(step => step.model || step.effort)) return null;
  }
  if (def) {
    const failedDef = throughLast(def, false);
    const p = pickFromChain(def, deps, false, failedDef);
    if (p) {
      return {
        backend: p.backend,
        route: p.route,
        accountId: p.accountId,
        own: false,
        accountDefault: false,
        kind: ranDefault ? 'chain' : 'default',
        chainSkipped: p.skipped.filter(s => !failedDef.has(s.group)),
        ...(p.index > 0 ? { chainIndex: p.index } : {}),
      };
    }
  }
  return null;
}

/**
 * 路线链里 afterGroup 之后下一个现在可用的类型（有可用账号且额度没被回避）；没有返回 null。
 * 链选取：类型自己的路线链里有 afterGroup 就用它，否则用默认路线链。
 * hasChain 表示所在的链是否配了备选（只有一个类型 = false）。
 */
export function nextChainGroup(
  cfg: SubagentConfig,
  agentName: string,
  afterGroup: DelegateAccountGroup,
  deps: RouteDeps,
): { hasChain: boolean; next: { group: DelegateAccountGroup; label: string } | null } {
  const own = cfg.delegate.agents?.[agentName];
  const ownChain = own ? routeChain(own) : null;
  const chain = ownChain?.some((c) => c.group === afterGroup) ? ownChain : cfg.delegate.default ? routeChain(cfg.delegate.default) : [];
  const idx = chain.findIndex((c) => c.group === afterGroup);
  if (idx < 0) return { hasChain: false, next: null };
  for (const step of chain.slice(idx + 1)) {
    if (stepOwnAvailability(step, deps).ok && deps.backendFor(step.backend) && accountOf(step, deps)) {
      return { hasChain: true, next: { group: step.group, label: groupLabel(step.group) } };
    }
  }
  return { hasChain: chain.length > 1, next: null };
}

/** 各类型自己的路线不可用、改用默认路线的原因（给界面显示） */
export function routeFallbacks(cfg: SubagentConfig, deps: RouteDeps): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, route] of Object.entries(cfg.delegate.agents ?? {})) {
    const a = ownRouteAvailability(route, deps);
    if (!a.ok) out[name] = a.reason ?? '路线不可用';
  }
  return out;
}

/**
 * 某账号类型有已登录且未停用的候选账号，但这些候选全部因运行环境（dsh 的 Node 版本）被筛掉时，返回版本原因。
 * 其它原因（未登录、停用、没有账号）不在这里透出，界面仍按普通的无可用账号处理。
 */
function filteredGroupReason(group: DelegateAccountGroup, deps: RouteDeps): string | undefined {
  if (group !== 'dsh' || !deps.accountsForGroup) return undefined;
  const raw = [...new Set(deps.accountsForGroup(group).filter(Boolean))];
  if (raw.length === 0) return undefined;
  const backend = deps.backendFor(backendForGroup(group));
  if (!backend) return undefined;
  let reason: string | undefined;
  if (backend.availability) {
    // 后端整体可用性一次检查；有可用账号时不会走到这里（accountCandidates 已非空）
    const ba = backend.availability();
    if (ba.ok) return undefined;
    reason = ba.reason;
  }
  for (const id of raw) {
    const a = backend.accountAvailability?.(id);
    if (a?.ok) return undefined;
    if (reason === undefined && a && !a.ok && a.reason) reason = a.reason;
  }
  if (!backend.availability && !backend.accountAvailability && backend.available()) return undefined;
  return reason?.startsWith('DeepSeek Harness 需要 Node.js ') ? reason : undefined;
}

/**
 * 配置里每条路线现在能不能用（账号登录状态 + 全部候选账号的额度窗口，只读本地状态、不发请求）。
 * key：默认路线 'default'（没选也给，原因是还没选账号），类型自己的路线 `agent:<类型名>`。
 * 另有 `group:<账号类型>`：该类型有合格候选账号但因运行环境（如 dsh 的 Node 版本）全部被筛掉时，给出该组不可用的简短原因。
 * 和 delegateAvailability 不同，默认路线这里也看额度：只用于界面提示，不影响实际走哪条路线。
 * mcp = false 表示该后端的子代理用不了 MCP（原生读取也算支持），其它后端不给。
 */
export function routeStatus(cfg: SubagentConfig, deps: RouteDeps): NonNullable<SubagentState['routeStatus']> {
  const one = (route: SubagentRoute | null) => {
    const a = ownRouteAvailability(route, deps);
    // 路线带备选：按生效的那一项判断 mcp，并告诉界面生效的是第几项
    const active = route && route.fallbacks?.length ? pickFromChain(route, deps, true) : null;
    const eff = active?.route ?? route;
    return {
      ...a,
      ...(eff && backendMcpTransports(eff.backend).length === 0 ? { mcp: false } : {}),
      ...(active && active.index > 0 ? { chainIndex: active.index } : {}),
    };
  };
  const out: NonNullable<SubagentState['routeStatus']> = { default: one(cfg.delegate.default) };
  for (const [name, route] of Object.entries(cfg.delegate.agents ?? {})) out[`agent:${name}`] = one(route);
  const dshReason = filteredGroupReason('dsh', deps);
  if (dshReason) out['group:dsh'] = { ok: false, reason: dshReason };
  return out;
}

/** 配置里所有路线用到的后端 id（去重，默认路线在前） */
export function routeBackendIds(cfg: SubagentConfig): string[] {
  const ids: string[] = [];
  const add = (r: SubagentRoute | null | undefined) => {
    if (!r) return;
    for (const step of routeChain(r)) if (!ids.includes(step.backend)) ids.push(step.backend);
  };
  add(cfg.delegate.default);
  for (const r of Object.values(cfg.delegate.agents ?? {})) add(r);
  return ids;
}

/**
 * 把路线换成后端认的默认值：
 * - 类型自己的路线：放进 agents[类型名]，优先于智能体定义里的 model / effort；
 * - 跟随默认：放在 model / effort，排在智能体定义之后。
 * 选路后仍保留配置原值，派发前重新核验目录；Pi 显式模型由引擎校验。
 * Claude 后端另带主会话当前的模型 / 强度（路线为 null 时跟随主会话）。
 */
export function routeDefaults(
  r: ResolvedRoute,
  agentName: string,
  parent: { model?: string | null; effort?: Effort | null },
  deps?: RouteDeps,
): BackendDefaults {
  const model = r.route.model;
  const out: BackendDefaults = r.own
    ? { model: null, effort: null, agents: { [agentName]: { model, effort: r.route.effort } } }
    : { model, effort: r.route.effort };
  if (isDelegateBackendId(r.backend.id) && delegatePolicy(r.backend.id).inheritParent) {
    out.parentModel = parent.model ?? null;
    out.parentEffort = parent.effort ?? null;
  }
  return out;
}
