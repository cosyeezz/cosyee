import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalCosyeeToolName, isLockedTool, SKILL_MODES, type SkillMode, type ToolPolicy } from '@cosyee/shared';
import { reportPrompt, type RunnerInit } from '../../claude/runnerTypes.js';
import { SESSION_SEND_TOOL } from '../../collab/sessionMsg.js';
import { listAgents } from '../../delegate/agents.js';
import { CONFIRM_INTENT_TOOL, DELEGATE_TOOLS, delegateTool, NATIVE_SUBAGENT_TOOLS,
  RECORD_DECISION_TOOL, REQUEST_COMPACTION_TOOL } from '../../delegate/mcp.js';
import { notesPrompt, RECORD_NOTE_TOOL } from '../../notes/index.js';
import { SEARCH_TOOL_SPEC } from '../../toolResults/index.js';
import { guidanceTemplate } from '../../delegate/texts.js';
import { readGlobalInjection } from '../../hello/global.js';
import { baseClaudeHome } from '../../paths.js';
import { assembleMainPrompt, enabledDelegateCoreAgents, joinPromptSegments } from '../../systemPrompt/assemble.js';
import { vaultTools } from '../../vault/mcp.js';
import { fault, type CosyeeToolSpec, type ResourceRequest } from '../contract.js';
import { isAcpEngine } from '../types.js';
import { defaultCosyeeTools } from '../resources/catalog.js';
import { toolAllowed, toolCategory } from '../resources/tools.js';
import type { LocalResources } from '../resources/application.js';
import type { AppToolContext } from './appTools.js';
import type { StartInputs } from './mainEngine.js';
import { discoveryPrompt, searchTool } from '../../capabilities/bridge.js';

export function agentScope(init: RunnerInit) {
  return { cwd: init.cwd, configDir: init.account?.dir ?? baseClaudeHome(), disabled: init.disabledAgents?.() ?? [] };
}

/** Codex 和 Pi 自己不读（或读不全）CLAUDE.md，由宿主附在提示词后面。 */
function claudeMemory(engine: string, cwd: string): string[] {
  if (engine !== 'codex' && engine !== 'pi') return [];
  return [join(baseClaudeHome(), 'CLAUDE.md'), join(cwd, 'CLAUDE.md'), join(cwd, '.claude', 'CLAUDE.md')].flatMap(file => {
    try { return [readFileSync(file, 'utf8')]; } catch { return []; }
  });
}

/** 委派由宿主接管，各引擎自带的子代理工具一律禁用。 */
export function nativeSubagentTools(engine: string): readonly string[] {
  // 三家 ACP 引擎由各自的驱动封禁，名称不经过这里。
  if (isAcpEngine(engine)) return [];
  return engine === 'claude' ? NATIVE_SUBAGENT_TOOLS : ['spawn_agent', 'send_input', 'resume_agent', 'wait_agent', 'close_agent'];
}

export function denyList(c: AppToolContext, flags?: Record<string, unknown>) {
  const permissions = flags?.permissions;
  const deny = permissions && typeof permissions === 'object' && 'deny' in permissions ? permissions.deny : [];
  if (!Array.isArray(deny) || !deny.every(n => typeof n === 'string')) throw fault('INVALID_ARGUMENT', '工具限制格式不合法');
  return [...deny, ...(c.deny?.() ?? [])].map(canonicalCosyeeToolName).filter(n => !isLockedTool(n, c.engine));
}

export function liveDeny(c: AppToolContext) {
  // Manager 提供按引擎计算的实时列表；不要为每次工具调用同步扫描技能目录。
  return denyList(c, c.deny ? undefined : c.init.flagSettings?.());
}

/** 只在启动时读一次、运行中可能被改的内容，用来判断压缩后要不要重建 */
export function startInputs(c: Pick<AppToolContext, 'engine' | 'init' | 'deny'>): StartInputs {
  const { init } = c;
  return {
    deny: [...new Set((c.deny?.() ?? []).map(canonicalCosyeeToolName))].sort(),
    agents: [...new Set(init.disabledAgents?.() ?? [])].sort(),
    prompt: JSON.stringify([
      guidanceTemplate(), readGlobalInjection('main'),
      init.cavemanLevel?.() ?? '', init.peerPrompt?.() ?? '', reportPrompt(init.evolve?.enabled ?? true),
    ]),
  };
}

function skillModes(value: unknown): Record<string, SkillMode> {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fault('INVALID_ARGUMENT', '技能配置不合法');
  const entries = Object.entries(value).map(([key, v]) => {
    const mode = SKILL_MODES.find(m => m === v);
    if (!mode) throw fault('INVALID_ARGUMENT', '技能模式不合法');
    return [key, mode] as const;
  });
  return Object.fromEntries(entries);
}

export function definitions(c: AppToolContext, r: ResourceRequest, recall = false): CosyeeToolSpec[] {
  const { init } = c;
  if (r.ephemeral || r.kind !== 'chat') return [];
  const defs = [
    ...(init.capabilities ? [searchTool] : []),
    ...(init.delegateJobs ? [delegateTool(listAgents(agentScope(init))), ...DELEGATE_TOOLS.slice(1)] : []),
    ...(init.sessionSend ? [SESSION_SEND_TOOL] : []),
    ...(init.decisions ? [RECORD_NOTE_TOOL] : init.decisionStore ? [RECORD_DECISION_TOOL] : []),
    ...(init.decisions && c.requestCompaction ? [REQUEST_COMPACTION_TOOL] : []),
    ...(recall ? [SEARCH_TOOL_SPEC] : []),
    ...(c.intent ? [CONFIRM_INTENT_TOOL] : []),
    ...(init.vaultDeps ? vaultTools({ ...init.vaultDeps, sessionId: init.sessionId, immediate: false }).map(t => t.def) : []),
  ];
  // 非 Claude 驱动拦截卡片；按引擎目录排除原生工具（例如 Agy 自带提问）。
  const kit = c.engine !== 'claude' ? defaultCosyeeTools(r).filter(t =>
    ['Skill', 'EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion'].includes(t.name)) : [];
  return [...kit, ...defs.map(d => ({ name: d.name, description: d.description, inputSchema: d.inputSchema,
    category: toolCategory(d.name) }))];
}

export function appResources(c: AppToolContext, r: ResourceRequest, recall = false): LocalResources {
  const { init, engine } = c;
  if (r.accountId !== c.accountId || r.type !== engine || r.cwd !== init.cwd || r.kind !== 'chat') {
    throw fault('SESSION_CLOSED', '会话资源归属不符');
  }
  // 不接受通过恢复记录新增的命令、服务或开启项。
  if (r.policy?.mcp?.add?.length || Object.values(r.policy?.skills ?? {}).some(mode => mode !== 'off')) {
    throw fault('UNSUPPORTED', '请通过应用修改技能或 MCP 配置');
  }
  const flags = init.flagSettings?.();
  const configured = skillModes(flags?.skillOverrides);
  const skills = { ...(init.capabilities?.effectiveSkills(configured) ?? configured), ...r.policy?.skills };
  const deny = denyList(c, flags);
  const policy = r.policy?.tools;
  const disable = [...new Set([...deny, ...(policy?.disable ?? []).map(canonicalCosyeeToolName),
    ...nativeSubagentTools(engine)])];
  const tools: ToolPolicy = { ...policy, disable, only: r.ephemeral ? [] : policy?.only?.map(canonicalCosyeeToolName),
    unattended: r.unattended || policy?.unattended };
  const defs = definitions(c, r, recall);
  const pluginDir = init.pluginDir?.();
  const allowed = (name: string) => !r.policy?.mcp?.remove?.includes('cosyee') &&
    defs.some(t => t.name === name && toolAllowed(tools, name, t.category));
  // Agy 由权限模式决定是否讲计划流程，其他引擎能调用进入计划的工具就要讲。
  const planPrompt = () => {
    const mode = r.permissionMode ?? (c.config?.() ?? init.config).permissionMode;
    c.onPromptMode?.(mode);
    return engine === 'agy' ? mode === 'plan' : toolAllowed(tools, 'EnterPlanMode', 'plan');
  };
  return {
    configDir: init.account?.dir ?? null, pluginDir, definitions: defs,
    controlledMentions: !!init.capabilities,
    policy: { tools, skills, mcp: r.policy?.mcp },
    prompt: () => r.ephemeral ? '' : [joinPromptSegments(assembleMainPrompt({
      engine, planMode: planPrompt(),
      intentTools: allowed('confirm_intent') && allowed('record_decision'),
      notesPrompt: allowed('record_decision') && init.decisions && init.decisionStore
        ? notesPrompt(init.decisionStore.notes.prepare(init.sessionId, init.cwd).dir) : undefined,
      delegate: allowed('delegate') ? { enabled: enabledDelegateCoreAgents(init.disabledAgents?.()), template: guidanceTemplate() } : null,
      global: readGlobalInjection('main'), caveman: init.cavemanLevel?.() ?? null,
      peer: init.peerPrompt?.() ?? '', report: reportPrompt(init.evolve?.enabled ?? true),
      cwd: init.cwd, configDir: init.account?.dir ?? undefined, pluginDir: pluginDir ?? undefined, skillOverrides: skills,
    }).filter(s => s.id !== 'main:skills')),
      init.capabilities && discoveryPrompt(init.capabilities, allowed(searchTool.name)),
      ...claudeMemory(engine, init.cwd),
    ].filter(Boolean).join('\n\n'),
  };
}
