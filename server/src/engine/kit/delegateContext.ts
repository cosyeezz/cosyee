import { DEFAULT_SUBAGENTS, DEFAULT_DELEGATE_MAX_RUNS, isAccountFamily, type SubagentConfig } from '@cosyee/shared';
import type { RunnerInit } from '../../claude/runner.js';
import { sharedAgyBackend } from '../../delegate/acp.js';
import { resolveAgent } from '../../delegate/agents.js';
import type { DelegateBackend } from '../../delegate/backend.js';
import { type DelegateCtx } from '../../delegate/jobs.js';
import {
  delegateAvailability,
  fallbackRoute,
  nextChainGroup,
  ownRouteAvailability,
  resolveRoute,
  routeAvailability,
  routeDefaults,
  type RouteDeps,
} from '../../delegate/routes.js';
import { baseClaudeHome } from '../../paths.js';
import type { EngineCore } from './core.js';

/** 新建派发无可用路线时给主代理的具体原因（与 Claude 主会话文案保持一致）。 */
export function routeUnavailableReason(cfg: SubagentConfig, deps: RouteDeps, agentName: string): string {
  const own = cfg.delegate.agents?.[agentName];
  const def = cfg.delegate.default;
  const defReason = def
    ? routeAvailability(def, deps).reason ?? '默认路线不可用'
    : '还没有选择默认委派账号';
  if (!own) return `未配置该角色的单独路线，默认路线不可用：${defReason}`;
  const ownReason = ownRouteAvailability(own, deps).reason ?? '路线不可用';
  return `该角色的单独路线不可用：${ownReason}${def ? `；默认路线也不可用：${defReason}` : `；且${defReason}`}`;
}

/** 无可用路线时的占位后端：只让只读管理与已有任务照常走 ctx，不会被当作实际派发后端。 */
export function unavailableDelegateBackend(reason: string): DelegateBackend {
  const fail = () => {
    throw new Error(`No delegate backend is available: ${reason}`);
  };
  return {
    id: 'unavailable' as DelegateBackend['id'],
    label: '委派',
    available: () => false,
    availability: () => ({ ok: false, reason }),
    models: async () => fail(),
    cachedModels: () => null,
    run: async () => fail(),
  };
}

export function delegateContext(init: RunnerInit, engine: EngineCore): DelegateCtx {
  const backends = init.delegateBackends ?? { agy: sharedAgyBackend() };
  const deps: RouteDeps = {
    backendFor: id => backends[id as keyof typeof backends] ?? null,
    accountsForGroup: group => init.delegateAccounts?.().filter(a => a.group === group).map(a => a.id) ?? ['default'],
    defaultAccountForGroup: group => init.delegateDefaultAccounts?.()[group] ?? null,
  };
  const cfg = init.subagents?.() ?? DEFAULT_SUBAGENTS;
  const def = resolveRoute(cfg, '', deps);
  const noRouteReason = delegateAvailability(cfg, deps).reason ?? '没有可用的委派路线';
  const agents = { configDir: baseClaudeHome(), cwd: init.cwd, disabled: init.disabledAgents?.() ?? [] };
  const parent = engine.config;
  return {
    cwd: init.cwd, agents, readOnly: parent.permissionMode === 'plan',
    backend: def?.backend ?? unavailableDelegateBackend(noRouteReason),
    backendFor: deps.backendFor, routeDeps: deps,
    maxRuns: init.accountMaxRuns ? (family, id) =>
      isAccountFamily(family) ? init.accountMaxRuns!(family, id) : DEFAULT_DELEGATE_MAX_RUNS : undefined,
    defaults: def ? routeDefaults(def, '', parent, deps) : null,
    route(name) {
      const agent = resolveAgent(agents, name);
      if (!('error' in agent) && agent.remote?.machine) {
        const backend = deps.backendFor('remote');
        return backend && { backend, accountId: agent.remote.machine, defaults: { model: null, effort: null } };
      }
      const r = resolveRoute(cfg, name, deps);
      return r && { ...r, group: r.route.group, defaults: routeDefaults(r, name, parent, deps) };
    },
    routeUnavailableReason: agentName => routeUnavailableReason(cfg, deps, agentName),
    fallbackRoute(name, opts) {
      const r = fallbackRoute(cfg, name, deps, opts);
      return r && { ...r, group: r.route.group, defaults: routeDefaults(r, name, parent, deps), fallbackKind: r.kind };
    },
    chainInfo: (name, group) => nextChainGroup(cfg, name, group, deps),
  };
}
