import { DEFAULT_SUBAGENTS, DEFAULT_DELEGATE_MAX_RUNS, isAccountFamily, type SessionConfig } from '@cosyee/shared';
import type { RunnerInit } from '../../claude/runnerTypes.js';
import { resolveAgent } from '../../delegate/agents.js';
import type { DelegateCtx } from '../../delegate/jobTypes.js';
import { delegateAvailability, fallbackRoute, nextChainGroup, resolveRoute, routeDefaults, type RouteDeps } from '../../delegate/routes.js';
import { routeUnavailableReason, unavailableDelegateBackend } from '../kit/routeReason.js';
import { baseClaudeHome } from '../../paths.js';

type DelegateInputs = Pick<RunnerInit, 'cwd' | 'account' | 'disabledAgents' | 'delegateBackends' | 'delegateAccounts' | 'delegateDefaultAccounts' | 'subagents' | 'accountMaxRuns'>;

export function agentScope(init: DelegateInputs) {
  return { cwd: init.cwd, configDir: init.account?.dir ?? baseClaudeHome(), disabled: init.disabledAgents?.() ?? [] };
}

// 只从当前注册的 Manager 取路线，不自己拼一份。
export function appDelegateContext(init: DelegateInputs, parent: SessionConfig): DelegateCtx & { routeUnavailableReason(name: string): string } {
  const backends = init.delegateBackends ?? {};
  const deps: RouteDeps = {
    backendFor: id => backends[id as keyof typeof backends] ?? null,
    accountsForGroup: group => init.delegateAccounts?.().filter(a => a.group === group).map(a => a.id) ?? [],
    defaultAccountForGroup: group => init.delegateDefaultAccounts?.()[group] ?? null,
  };
  const cfg = init.subagents?.() ?? DEFAULT_SUBAGENTS;
  const def = resolveRoute(cfg, '', deps);
  const agents = agentScope(init);
  return {
    cwd: init.cwd, agents, account: init.account,
    backend: def?.backend ?? unavailableDelegateBackend(delegateAvailability(cfg, deps).reason ?? '没有可用的委派路线'),
    backendFor: deps.backendFor, routeDeps: deps,
    maxRuns: init.accountMaxRuns ? (family, id) =>
      isAccountFamily(family) ? init.accountMaxRuns!(family, id) : DEFAULT_DELEGATE_MAX_RUNS : undefined,
    defaults: def ? routeDefaults(def, '', parent, deps) : null,
    route(name) {
      const agent = resolveAgent(agents, name);
      if ('error' in agent) return null;
      if (agent.remote?.machine) {
        const backend = deps.backendFor('remote');
        return backend && { backend, accountId: agent.remote.machine, defaults: { model: null, effort: null } };
      }
      const r = resolveRoute(cfg, name, deps);
      return r && { ...r, group: r.route.group, defaults: routeDefaults(r, name, parent, deps) };
    },
    routeUnavailableReason: name => routeUnavailableReason(cfg, deps, name),
    fallbackRoute(name, opts) {
      const r = fallbackRoute(cfg, name, deps, opts);
      return r && { ...r, group: r.route.group, defaults: routeDefaults(r, name, parent, deps), fallbackKind: r.kind };
    },
    chainInfo: (name, group) => nextChainGroup(cfg, name, group, deps),
  };
}
