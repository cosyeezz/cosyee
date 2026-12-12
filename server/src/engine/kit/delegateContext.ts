import { DEFAULT_SUBAGENTS, DEFAULT_DELEGATE_MAX_RUNS, isAccountFamily } from '@cosyee/shared';
import type { RunnerInit } from '../../claude/runner.js';
import { sharedAgyBackend } from '../../delegate/acp.js';
import { resolveAgent } from '../../delegate/agents.js';
import { type DelegateCtx } from '../../delegate/jobs.js';
import { resolveRoute, routeDefaults, fallbackRoute, nextChainGroup, type RouteDeps } from '../../delegate/routes.js';
import { baseClaudeHome } from '../../paths.js';
import type { EngineCore } from './core.js';

export function delegateContext(init: RunnerInit, engine: EngineCore): DelegateCtx {
  const backends = init.delegateBackends ?? { agy: sharedAgyBackend() };
  const deps: RouteDeps = {
    backendFor: id => backends[id as keyof typeof backends] ?? null,
    accountsForGroup: group => init.delegateAccounts?.().filter(a => a.group === group).map(a => a.id) ?? ['default'],
    defaultAccountForGroup: group => init.delegateDefaultAccounts?.()[group] ?? null,
  };
  const cfg = init.subagents?.() ?? DEFAULT_SUBAGENTS;
  const def = resolveRoute(cfg, '', deps);
  const agents = { configDir: baseClaudeHome(), cwd: init.cwd, disabled: init.disabledAgents?.('delegate') ?? [] };
  const parent = engine.config;
  return {
    cwd: init.cwd, agents, readOnly: parent.permissionMode === 'plan',
    backend: def?.backend ?? Object.values(backends).find(b => b) ?? sharedAgyBackend(),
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
    fallbackRoute(name, opts) {
      const r = fallbackRoute(cfg, name, deps, opts);
      return r && { ...r, group: r.route.group, defaults: routeDefaults(r, name, parent, deps), fallbackKind: r.kind };
    },
    chainInfo: (name, group) => nextChainGroup(cfg, name, group, deps),
  };
}
