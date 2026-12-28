import { DEFAULT_SUBAGENTS, isAccountFamily, DEFAULT_DELEGATE_MAX_RUNS, filterDisabledToolsForEngine } from '@cosyee/shared';
import type { RunnerInit } from '../../claude/runner.js';
import { baseClaudeHome } from '../../paths.js';
import { sessionSendOkText, SESSION_SEND_TOOL } from '../../collab/sessionMsg.js';
import { RECORD_DECISION_TOOL, REQUEST_COMPACTION_TOOL } from '../../delegate/mcp.js';
import { resolveAgent } from '../../delegate/agents.js';
import { sharedAgyBackend } from '../../delegate/agyAcp.js';
import { type DelegateJobs } from '../../delegate/jobs.js';
import {
  delegateAvailability,
  fallbackRoute,
  nextChainGroup,
  resolveRoute,
  routeDefaults,
  type RouteDeps,
} from '../../delegate/routes.js';
import { unavailableDelegateBackend, routeUnavailableReason } from '../kit/delegateContext.js';
import { bridgePromptParts } from '../../systemPrompt/runtime.js';
import { joinPromptSegments, visibleSkills, type SkillScope } from '../../systemPrompt/assemble.js';
import type { EngineCore } from '../kit/core.js';
import { engineRpc, registerEngineMcp } from '../kit/mcpBridge.js';
import { ccTool } from '../kit/toolNames.js';
import { decisionText } from '../kit/tools.js';
import type { Json } from '../../transcript.js';

export function bridge(core: EngineCore, init: RunnerInit, jobs: DelegateJobs, deny: () => string[], peer: string,
  gate?: () => string | undefined) {
  const deps: RouteDeps = {
    backendFor: id => init.delegateBackends
      ? init.delegateBackends[id as keyof typeof init.delegateBackends] ?? null
      : id === 'agy' ? sharedAgyBackend() : null,
    accountsForGroup: group => init.delegateAccounts?.().filter(a => a.group === group).map(a => a.id) ?? ['default'],
    defaultAccountForGroup: group => init.delegateDefaultAccounts?.()[group],
  };
  const scope = () => ({
    cwd: init.cwd, configDir: baseClaudeHome(), disabled: init.disabledAgents?.() ?? [],
  });
  const skills = (): SkillScope => ({
    cwd: init.cwd, configDir: baseClaudeHome(), pluginDir: init.pluginDir?.() ?? undefined,
    skillOverrides: init.flagSettings?.().skillOverrides as SkillScope['skillOverrides'],
  });
  const effectiveDeny = () => filterDisabledToolsForEngine(deny(), 'agy');
  // agy 使用固定内置 ask_question（ACP elicitation），宿主桥不暴露 AskUserQuestion。
  const bridgeDisabled = () => [...effectiveDeny(), 'AskUserQuestion'];
  const reply = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], isError });
  const permissionMode = core.config.permissionMode ?? 'auto';
  const buildAppend = () => joinPromptSegments(bridgePromptParts({
    ...skills(), engine: 'agy', peer: init.peerPrompt?.() ?? peer, permissionMode,
    disabledTools: effectiveDeny(), disabledAgents: scope().disabled, caveman: init.cavemanLevel?.() ?? null,
  }));
  const append = buildAppend();
  const names = visibleSkills(skills()).map(s => s.name);
  const bootProfile = {
    disabledTools: bridgeDisabled(),
    disabledAgents: [...scope().disabled],
  };
  const registration = registerEngineMcp(core.sessionId, {
    vaultDeps: init.vaultDeps,
    naming: 'bare', exposureEngine: 'agy',
    immediate: true, jobs, skills, intentTools: true, gate,
    bootProfile,
    profile: () => ({ disabledTools: bridgeDisabled(), disabledAgents: [...scope().disabled] }),
    host: {
      openCard: card => core.openCard(card),
      async enterPlanMode() {
        core.setConfig({ ...core.config, permissionMode: 'plan' });
        init.hooks.onMode?.('plan');
      },
    },
    ctx: () => {
      const cfg = init.subagents?.() ?? DEFAULT_SUBAGENTS;
      const def = resolveRoute(cfg, '', deps);
      const noRouteReason = delegateAvailability(cfg, deps).reason ?? '没有可用的委派路线';
      const backend = def?.backend ?? unavailableDelegateBackend(noRouteReason);
      const parent = core.config;
      return {
        cwd: init.cwd, agents: scope(), readOnly: parent.permissionMode === 'plan',
        backend, backendFor: deps.backendFor, routeDeps: deps,
        defaults: def ? routeDefaults(def, '', parent, deps) : null,
        route: name => {
          const agent = resolveAgent(scope(), name);
          if (!('error' in agent) && agent.remote?.machine) {
            const remote = deps.backendFor('remote');
            return remote && { backend: remote, accountId: agent.remote.machine, defaults: { model: null, effort: null } };
          }
          const r = resolveRoute(cfg, name, deps);
          return r && { ...r, group: r.route.group, defaults: routeDefaults(r, name, parent, deps) };
        },
        routeUnavailableReason: agentName => routeUnavailableReason(cfg, deps, agentName),
        fallbackRoute: (name, opts) => {
          const r = fallbackRoute(cfg, name, deps, opts);
          return r && { ...r, group: r.route.group, defaults: routeDefaults(r, name, parent, deps) };
        },
        chainInfo: (name, group) => nextChainGroup(cfg, name, group, deps),
        maxRuns: (family, id) => isAccountFamily(family) ? init.accountMaxRuns?.(family, id) ?? DEFAULT_DELEGATE_MAX_RUNS : DEFAULT_DELEGATE_MAX_RUNS,
      };
    },
    extra: [
      { def: SESSION_SEND_TOOL, call: async args => {
        const r = await init.sessionSend?.(init.sessionId, args ?? {});
        return r?.ok ? reply(sessionSendOkText(r)) : reply(r?.error ?? '会话间消息暂不可用', true);
      } },
      { def: RECORD_DECISION_TOOL, call: async args => {
        const all = typeof args?.all === 'string';
        const result = core.recordDecision(String((all ? args?.all : args?.text) ?? ''), all);
        return result.ok ? reply(decisionText(result.count, all)) : reply(result.error, true);
      } },
      { def: REQUEST_COMPACTION_TOOL, call: async args => {
        const focus = typeof args?.focus === 'string' ? args.focus : '';
        core.requestCompaction();
        if (init.compression) return reply(init.compression.request(focus));
        init.advisor?.request(focus);
        return reply('Compaction requested.');
      } },
    ],
  });
  return {
    ...registration,
    append,
    promptPermissionMode: permissionMode,
    currentAppend: buildAppend,
    names,
    async tools() {
      const reply = await engineRpc(registration.token, async () => ({ method: 'tools/list', id: 1 }));
      const list = (reply.body as Json)?.result?.tools;
      return Array.isArray(list) ? list.map((t: Json) => ccTool('agy', t.name, {}, true).name) : [];
    },
  };
}
