// 委派路线：每个代理类型由哪个后端的哪个账号、用什么模型执行（SubagentConfig.delegate）。
// 这里只做纯计算：给定配置与后端集合，算出某个类型实际走哪条路线、委派模式整体能不能生效。
import type { Effort, SubagentAvailability, SubagentConfig, SubagentRoute, SubagentState } from '@cosyee/shared';
import type { BackendDefaults, DelegateBackend } from './backend.js';
import { delegateQuota, type QuotaBlock, type QuotaRouteRef } from './quota.js';

const LABEL: Record<string, string> = { claude: 'Claude', agy: 'Antigravity', codex: 'Codex', codebuddy: 'CodeBuddy', dsh: 'DeepSeek', pi: 'Pi', kirocli: 'Kiro CLI' };

export interface RouteDeps {
  backendFor(id: string): DelegateBackend | null;
  /** 路线是不是因额度用完暂时不能用（默认查进程内的额度记忆 delegateQuota；测试可注入） */
  quota?(route: QuotaRouteRef): QuotaBlock | null;
}

/** 额度已知用完时的原因（没有记录 / 已到重置时间返回 null） */
export function routeQuotaBlock(route: SubagentRoute | null | undefined, deps: RouteDeps): QuotaBlock | null {
  if (!route) return null;
  try {
    return deps.quota ? deps.quota(route) : delegateQuota.check(route);
  } catch {
    return null;
  }
}

/**
 * 类型自己的路线现在该不该走：先看后端 / 账号可用（routeAvailability），再看额度（已知用完且没到重置时间就不走）。
 * 额度只用来决定「类型自己的路线 → 默认路线」：默认路线、账号列表、委派模式整体的可用性不看额度
 * （默认路线额度用完也没别的可退，照样跑、照样报错）。
 */
export function ownRouteAvailability(route: SubagentRoute | null | undefined, deps: RouteDeps): SubagentAvailability {
  const a = routeAvailability(route, deps);
  if (!a.ok) return a;
  const q = routeQuotaBlock(route, deps);
  return q ? { ok: false, reason: q.reason } : a;
}

/** 一条路线现在能不能用：后端已安装、账号存在且已登录（不起进程不联网） */
export function routeAvailability(route: SubagentRoute | null | undefined, deps: RouteDeps): SubagentAvailability {
  if (!route) return { ok: false, reason: '还没有选择委派账号' };
  const backend = deps.backendFor(route.backend);
  if (!backend) return { ok: false, reason: `${LABEL[route.backend] ?? route.backend} 委派不可用` };
  if (backend.accountAvailability) return backend.accountAvailability(route.accountId);
  if (backend.availability) return backend.availability();
  return backend.available() ? { ok: true } : { ok: false, reason: `${backend.label} 不可用` };
}

/** 委派模式整体能否生效：看默认路线（类型自己的路线不可用时都要退回它） */
export function delegateAvailability(cfg: SubagentConfig, deps: RouteDeps): SubagentAvailability {
  return routeAvailability(cfg.delegate.default, deps);
}

export interface ResolvedRoute {
  backend: DelegateBackend;
  route: SubagentRoute;
  /** true = 该类型自己配置了路线（且可用）；false = 跟随默认路线 */
  own: boolean;
  /** 自己的路线不可用、退回默认路线的原因 */
  fallbackReason?: string;
  /** 退回默认路线时，原来配置的那条路线 */
  fallbackFrom?: SubagentRoute;
}

/**
 * 某个代理类型实际走的路线：自己的路线（可用）> 默认路线（可用）> null（委派不可用）。
 */
export function resolveRoute(cfg: SubagentConfig, agentName: string, deps: RouteDeps): ResolvedRoute | null {
  const ownRoute = cfg.delegate.agents?.[agentName];
  let fallbackReason: string | undefined;
  if (ownRoute) {
    const a = ownRouteAvailability(ownRoute, deps);
    const backend = deps.backendFor(ownRoute.backend);
    if (a.ok && backend) return { backend, route: ownRoute, own: true };
    fallbackReason = a.reason ?? '路线不可用';
  }
  const def = cfg.delegate.default;
  const a = routeAvailability(def, deps);
  const backend = def ? deps.backendFor(def.backend) : null;
  if (!def || !a.ok || !backend) return null;
  return { backend, route: def, own: false, ...(fallbackReason && ownRoute ? { fallbackReason, fallbackFrom: ownRoute } : {}) };
}

export interface FallbackRoute extends ResolvedRoute {
  /** true = 同一后端同一账号，改用账号自己的默认模型（不传模型）；false = 改走默认路线 */
  accountDefault: boolean;
}

/**
 * 委派还没开始（没有模型输出 / 工具调用）就失败时换什么重跑：
 * - 走的是类型自己的路线 → 默认路线（不可用则 null）；
 * - 本来就走默认路线 → 同后端同账号、模型改为账号默认（route.model = null）。
 * 和刚失败的是不是同一个由调用方按实际用的后端 / 账号 / 模型比较。
 * 自己的路线刚因额度用完失败时额度记忆已经记下、resolveRoute 会判它不可用，这时仍按「跑的是自己的路线」算；
 * opts.onDefault = 这次一开始就因额度跳过了自己的路线、跑的是默认路线（由委派任务告知）。
 */
export function fallbackRoute(cfg: SubagentConfig, agentName: string, deps: RouteDeps, opts: { onDefault?: boolean } = {}): FallbackRoute | null {
  const r = resolveRoute(cfg, agentName, deps);
  if (!r) return null;
  const ownRoute = cfg.delegate.agents?.[agentName];
  const ranOwn = r.own || (!opts.onDefault && !!ownRoute && !!r.fallbackFrom && routeAvailability(ownRoute, deps).ok);
  if (ranOwn) {
    const def = cfg.delegate.default;
    const backend = def ? deps.backendFor(def.backend) : null;
    if (!def || !backend || !routeAvailability(def, deps).ok) return null;
    return { backend, route: def, own: false, accountDefault: false };
  }
  return { ...r, route: { ...r.route, model: null }, accountDefault: true };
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
 * 配置里每条路线现在能不能用（账号登录状态 + 按路线模型归池的额度窗口，只读本地状态、不发请求）。
 * key：默认路线 'default'（没选也给，原因是还没选账号），类型自己的路线 `agent:<类型名>`。
 * 和 delegateAvailability 不同，默认路线这里也看额度：只用于界面提示，不影响实际走哪条路线。
 * mcp = false 表示该后端的子代理用不了 MCP（目前只有 agy），其它后端不给。
 */
export function routeStatus(cfg: SubagentConfig, deps: RouteDeps): NonNullable<SubagentState['routeStatus']> {
  const one = (route: SubagentRoute | null) => ({
    ...ownRouteAvailability(route, deps),
    ...(route?.backend === 'agy' ? { mcp: false } : {}),
  });
  const out: NonNullable<SubagentState['routeStatus']> = { default: one(cfg.delegate.default) };
  for (const [name, route] of Object.entries(cfg.delegate.agents ?? {})) out[`agent:${name}`] = one(route);
  return out;
}

/** 配置里所有路线用到的后端 id（去重，默认路线在前） */
export function routeBackendIds(cfg: SubagentConfig): string[] {
  const ids: string[] = [];
  const add = (r: SubagentRoute | null | undefined) => {
    if (r && !ids.includes(r.backend)) ids.push(r.backend);
  };
  add(cfg.delegate.default);
  for (const r of Object.values(cfg.delegate.agents ?? {})) add(r);
  return ids;
}

/**
 * 把路线换成后端认的默认值：
 * - 类型自己的路线：放进 agents[类型名]，优先于智能体定义里的 model / effort；
 * - 跟随默认：放在 model / effort，排在智能体定义之后。
 * Claude 后端另带主会话当前的模型 / 强度（路线为 null 时跟随主会话）。
 */
export function routeDefaults(
  r: ResolvedRoute,
  agentName: string,
  parent: { model?: string | null; effort?: Effort | null },
): BackendDefaults {
  const claude = r.backend.id === 'claude';
  const out: BackendDefaults = r.own
    ? { model: null, effort: null, agents: { [agentName]: { model: r.route.model, effort: r.route.effort } } }
    : { model: r.route.model, effort: r.route.effort };
  if (claude) {
    out.parentModel = parent.model ?? null;
    out.parentEffort = parent.effort ?? null;
  }
  return out;
}
