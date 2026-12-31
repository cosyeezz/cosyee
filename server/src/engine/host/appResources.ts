import { engineTools, canonicalCosyeeToolName, isLockedTool, SKILL_MODES, type SkillMode } from '@cosyee/shared';
import { reportPrompt } from '../../claude/runnerTypes.js';
import { appDelegateContext } from './appToolsDelegate.js';
import {
  agentTools,
  NATIVE_SUBAGENT_TOOLS,
  ORGANIZE_DECISION_TOOL,
  RECORD_DECISION_TOOL,
  REQUEST_COMPACTION_TOOL,
} from '../../delegate/mcp.js';
import { notesLocation } from '../../notes/prompts.js';
import { SEARCH_TOOL_SPEC } from '../../toolResults/index.js';
import { recordPolicyAssembly } from '../../promptEngineering/receiptTrace.js';
import { delivery } from '../../promptEngineering/units/delivery.js';
import { execution } from '../../promptEngineering/units/execution.js';
import { composeToolCatalog } from '../../promptEngineering/toolCatalog.js';
import { adapterPolicy } from '../adapters/declarations.js';
import { agentRegistration } from '../shared/agentToolNames.js';
import { guidanceTemplate, readToolOverrides, reportInvalidToolOverride, type ToolOverridesSnapshot } from '../../delegate/texts.js';
import { readGlobalInjection } from '../../hello/global.js';
import { composeMainPrompt } from '../../systemPrompt/runtime.js';
import { vaultTools } from '../../vault/mcp.js';
import { fault, type CapabilityToolSpec, type ResourceRequest } from '../contract.js';
import { isAcpEngine } from '../types.js';
import { bridgeId, defaultCosyeeTools } from '../resources/catalog.js';
import { hostToolPolicy, toolAllowed, toolCategory } from '../resources/tools.js';
import { AGENT_HOST_TOOL_NAMES, HOST_DEFINITION_TOOL_NAMES, HOSTED_KIT_TOOL_NAMES, hostToolCanonicalName } from '../tools/registry.js';
import type { LocalResources } from '../resources/application.js';
import type { AppToolContext } from './appTools.js';
import type { StartInputs } from './mainEngine.js';
import { searchTool } from '../../capabilities/bridge.js';

function eligibleRoles(c: AppToolContext, r: ResourceRequest) {
  const { init } = c;
  if (!init.delegateJobs || r.spec.persistence === 'ephemeral' || r.spec.origin.source !== 'user') return [];
  const ctx = appDelegateContext(init, c.config?.() ?? init.config);
  return init.delegateJobs.eligibleAgents?.({ ...ctx, readOnly: r.policy?.readOnly }) ?? [];
}

/** 委派由宿主接管，各引擎自带的子代理工具一律禁用。 */
export function nativeSubagentTools(engine: string): readonly string[] {
  // 三家 ACP 引擎由各自的驱动封禁，名称不经过这里。
  if (isAcpEngine(engine)) return [];
  return engineTools(engine).route === 'sdk' ? NATIVE_SUBAGENT_TOOLS : ['spawn_agent', 'send_input', 'resume_agent', 'wait_agent', 'close_agent'];
}

export function denyList(c: AppToolContext, flags?: Record<string, unknown>) {
  const permissions = flags?.permissions;
  const deny = permissions && typeof permissions === 'object' && 'deny' in permissions ? permissions.deny : [];
  if (!Array.isArray(deny) || !deny.every(n => typeof n === 'string')) throw fault('INVALID_ARGUMENT', '工具限制格式不合法');
  return [...deny, ...(c.deny?.() ?? [])].map(canonicalCosyeeToolName).filter(n => !isLockedTool(n, c.engine));
}

export function liveDeny(c: AppToolContext) {
  // Manager 提供按引擎计算的实时列表；不要为每次工具调用同步扫描技能目录。
  return c.deny ? c.deny() : denyList(c, c.init.flagSettings?.());
}

/** 只在启动时读一次、运行中可能被改的内容，用来判断压缩后要不要重建 */
export function startInputs(c: Pick<AppToolContext, 'engine' | 'init' | 'deny'>): StartInputs {
  const { init } = c;
  return {
    deny: [...new Set((c.deny?.() ?? []).map(canonicalCosyeeToolName))].sort(),
    agents: [...new Set(init.disabledAgents?.() ?? [])].sort(),
    prompt: JSON.stringify([
      guidanceTemplate(), readGlobalInjection('main'), init.executionMode?.() ?? 'standard',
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

const HOSTED_KIT_TOOL_SET: ReadonlySet<string> = new Set(HOSTED_KIT_TOOL_NAMES);
const HOST_DEFINITION_TOOL_SET: ReadonlySet<string> = new Set(HOST_DEFINITION_TOOL_NAMES);

export function definitions(
  c: AppToolContext,
  r: ResourceRequest,
  recall = false,
  overrides?: ToolOverridesSnapshot,
  roles = eligibleRoles(c, r),
): CapabilityToolSpec[] {
  const { init } = c;
  if (r.spec.persistence === 'ephemeral' || r.spec.origin.source !== 'user') return [];
  const snap = overrides ?? readToolOverrides();
  const ov = snap.overrides;
  type RawDef = { name: string; description: string; inputSchema: Record<string, unknown> };
  const available = new Map<string, RawDef>();
  const add = (d: RawDef) => {
    if (!HOST_DEFINITION_TOOL_SET.has(d.name)) {
      throw new Error(`appResources.definitions: tool "${d.name}" is not registered in HOST_DEFINITION_TOOL_NAMES`);
    }
    available.set(d.name, d);
  };
  if (init.capabilities) add(searchTool);
  if (init.delegateJobs || init.sessionSend) {
    const modes = { delegate: !!init.delegateJobs, independent: !!init.sessionSend && !r.policy?.readOnly };
    for (const t of agentTools(roles, modes)) add(t);
  }
  if (init.decisions || init.decisionStore) add(RECORD_DECISION_TOOL);
  if (init.decisions) add(ORGANIZE_DECISION_TOOL);
  if (init.decisions && c.requestCompaction) add(REQUEST_COMPACTION_TOOL);
  if (recall) add(SEARCH_TOOL_SPEC);
  if (init.vaultDeps) {
    for (const t of vaultTools({ ...init.vaultDeps, sessionId: init.sessionId, immediate: false })) {
      add(t.def as RawDef);
    }
  }
  const defs = HOST_DEFINITION_TOOL_NAMES.flatMap((name) => {
    const d = available.get(name);
    return d ? [d] : [];
  });
  // 非 Claude 驱动拦截卡片；按引擎目录排除原生工具（例如 Agy 自带提问），名单从登记表派生。
  const kit = engineTools(c.engine).route !== 'sdk' ? defaultCosyeeTools(r).filter(t => HOSTED_KIT_TOOL_SET.has(t.name)) : [];
  const catalog = toolDefinitions(c.engine, 'host', [...kit, ...defs.map(d => ({ name: d.name, description: d.description,
    inputSchema: d.inputSchema, category: toolCategory(d.name) }))], ov);
  for (const { name, reason } of catalog.diagnostics) {
    if (reason === 'invalid-override' || reason === 'invalid-legacy-override') reportInvalidToolOverride(name, [reason], snap.source);
  }
  return catalog.definitions;
}

function toolDefinitions(engine: AppToolContext['engine'], scope: 'host' | 'hub', defs: CapabilityToolSpec[], legacyOverrides?: Record<string, unknown>) {
  const prefix = adapterPolicy(engine)?.prompt?.prefix;
  const registered = defs.filter(({ name }) => !AGENT_HOST_TOOL_NAMES.some(n => n === name) || agentRegistration(engine, name));
  const tools = Object.fromEntries(registered.map(({ name }) => [name,
    agentRegistration(engine, name) ?? (prefix === undefined ? hostToolCanonicalName(name) : prefix + name)]));
  return composeToolCatalog(registered, { scope, audience: 'main', tools, legacyOverrides });
}

export interface AppResourceContext extends AppToolContext {
  /** 仅确认普通会话时返回 null；已登记但无授权返回 []，身份未知必须抛错。 */
  hubRoleTools?(sessionId: string): readonly CapabilityToolSpec[] | null;
}

export function appResources(
  c: AppResourceContext,
  r: ResourceRequest,
  recall = false,
  overrides?: ToolOverridesSnapshot,
): LocalResources {
  const { init, engine } = c;
  if (r.accountId !== c.accountId || r.type !== engine || r.cwd !== init.cwd || r.spec.origin.source !== 'user') {
    throw fault('SESSION_CLOSED', '会话资源归属不符');
  }
  // 不接受通过恢复记录新增的命令、服务或开启项。
  if (r.policy?.mcp?.add?.length || Object.values(r.policy?.skills ?? {}).some(mode => mode !== 'off')) {
    throw fault('UNSUPPORTED', '请通过应用修改技能或 MCP 配置');
  }
  const flags = init.flagSettings?.();
  if (c.hubRoleTools) {
    if (!init.sessionId) throw fault('SESSION_CLOSED', '会话资源归属不符');
    const role = c.hubRoleTools(init.sessionId);
    if (role !== null) {
      if (!Array.isArray(role) || r.sessionId !== init.sessionId || r.spec.sessionId !== init.sessionId) {
        throw fault('SESSION_CLOSED', '无法确认管家会话身份');
      }
      // 空覆盖不会关闭磁盘发现；解析器在绑定前已取得 discovery，不能在这里替换请求。
      const { skills, externalMcp, accountConfig } = r.spec.policy.discovery;
      if (skills || externalMcp || accountConfig) throw fault('UNSUPPORTED', '管家会话须关闭技能和外部 MCP 发现');
      const tools = hostToolPolicy(r.spec, r.policy?.tools, denyList(c, flags), nativeSubagentTools(engine));
      const removed = r.policy?.mcp?.remove;
      const defs: CapabilityToolSpec[] = removed?.includes('cosyee') ? [] : role.filter((t: CapabilityToolSpec) =>
        (/^hub_[a-zA-Z0-9_]+$/.test(t.name) || (!!init.delegateJobs && AGENT_HOST_TOOL_NAMES.some(name => name === t.name))) && toolAllowed(tools, bridgeId(t.name), t.category, false, t.name));
      return {
        configDir: init.account?.dir ?? null, definitions: toolDefinitions(engine, 'hub', defs).definitions, controlledMentions: true,
        policy: { tools: { ...tools, only: defs.map(t => bridgeId(t.name)) }, readOnly: r.policy?.readOnly,
          skills: {}, mcp: { remove: removed } },
        prompt: () => '',
      };
    }
  }
  const configured = skillModes(flags?.skillOverrides);
  const skills = { ...(init.capabilities?.effectiveSkills(configured) ?? configured), ...r.policy?.skills };
  const deny = denyList(c, flags);
  const ephemeral = r.spec.persistence === 'ephemeral';
  const tools = hostToolPolicy(r.spec, r.policy?.tools, deny, nativeSubagentTools(engine));
  const pluginDir = init.pluginDir?.();
  const agents = eligibleRoles(c, r);
  const allowed = (name: string) => !r.policy?.mcp?.remove?.includes('cosyee') &&
    local.definitions.some(t => t.name === name && toolAllowed(tools, name, t.category));
  // prompt 在能力偏好和 SDK 登记过滤之后执行，读取同一份最终清单。
  const local: LocalResources = {
    configDir: init.account?.dir ?? null, pluginDir, definitions: definitions(c, r, recall, overrides, agents),
    controlledMentions: !!init.capabilities,
    policy: { tools, skills, mcp: r.policy?.mcp },
    prompt: registration => {
      if (ephemeral) return '';
      const notes = init.decisions && init.decisionStore && allowed('record_decision')
        ? init.decisionStore.notes.prepare(init.sessionId, init.cwd) : undefined;
      const executionMode = r.spec.origin.source === 'user' ? init.executionMode?.() : undefined;
      const { text: prompt, segments } = composeMainPrompt({
        engine,
        ephemeral,
        executionMode,
        toolsPolicy: tools,
        toolAllowed: allowed,
        agentBinding: registration,
        notesDir: notes?.dir,
        agents,
        disabledAgents: init.disabledAgents?.(),
        peer: init.peerPrompt?.() ?? '',
        caveman: init.cavemanLevel?.() ?? null,
        evolveEnabled: init.evolve?.enabled ?? true,
        cwd: init.cwd,
        configDir: init.account?.dir ?? undefined,
        pluginDir: pluginDir ?? undefined,
        skillOverrides: skills,
        capabilities: init.capabilities,
      });
      if (segments.some(s => s.id === 'main:delivery')) recordPolicyAssembly(r, {
        delivery: delivery.version, ultra: execution.version,
        strategy: segments.some(s => s.id === 'main:ultra') ? 'included' : executionMode === 'ultra' ? 'unavailable' : 'standard',
      });
      return notes ? `${prompt}\n\n${notesLocation(notes.file.replace(/\\/g, '/'))}` : prompt;
    },
  };
  return local;
}
