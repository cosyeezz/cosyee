import { engineTools, canonicalCosyeeToolName, isLockedTool, SKILL_MODES, type SkillMode } from '@cosyee/shared';
import { reportPrompt, type RunnerInit } from '../../claude/runnerTypes.js';
import { SESSION_SEND_TOOL } from '../../collab/sessionMsg.js';
import { listAgents } from '../../delegate/agents.js';
import {
  AGENT_LIST_PLACEHOLDER,
  applyToolOverride,
  CONFIRM_INTENT_TOOL,
  DELEGATE_TOOL_BASE,
  DELEGATE_TOOLS,
  delegateTool,
  NATIVE_SUBAGENT_TOOLS,
  RECORD_DECISION_TOOL,
  REQUEST_COMPACTION_TOOL,
} from '../../delegate/mcp.js';
import { notesLocation } from '../../notes/prompts.js';
import { SEARCH_TOOL_SPEC } from '../../toolResults/index.js';
import { guidanceTemplate, readToolOverrides, type ToolOverridesSnapshot } from '../../delegate/texts.js';
import { readGlobalInjection } from '../../hello/global.js';
import { baseClaudeHome } from '../../paths.js';
import { composeMainPrompt } from '../../systemPrompt/runtime.js';
import { vaultTools } from '../../vault/mcp.js';
import { fault, type CosyeeToolSpec, type ResourceRequest } from '../contract.js';
import { isAcpEngine } from '../types.js';
import { bridgeId, defaultCosyeeTools } from '../resources/catalog.js';
import { hostToolPolicy, toolAllowed, toolCategory } from '../resources/tools.js';
import { HOST_DEFINITION_TOOL_NAMES, HOSTED_KIT_TOOL_NAMES } from '../tools/registry.js';
import type { LocalResources } from '../resources/application.js';
import type { AppToolContext } from './appTools.js';
import type { StartInputs } from './mainEngine.js';
import { searchTool } from '../../capabilities/bridge.js';

export function agentScope(init: RunnerInit) {
  return { cwd: init.cwd, configDir: init.account?.dir ?? baseClaudeHome(), disabled: init.disabledAgents?.() ?? [] };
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

const HOSTED_KIT_TOOL_SET: ReadonlySet<string> = new Set(HOSTED_KIT_TOOL_NAMES);
const HOST_DEFINITION_TOOL_SET: ReadonlySet<string> = new Set(HOST_DEFINITION_TOOL_NAMES);

export function definitions(
  c: AppToolContext,
  r: ResourceRequest,
  recall = false,
  overrides?: ToolOverridesSnapshot,
): CosyeeToolSpec[] {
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
  if (init.delegateJobs) {
    add(
      delegateTool(
        listAgents(agentScope(init)),
        applyToolOverride(DELEGATE_TOOL_BASE, ov, { placeholders: [AGENT_LIST_PLACEHOLDER], source: snap.source }),
      ),
    );
    for (const t of DELEGATE_TOOLS.slice(1)) add(applyToolOverride(t, ov, { source: snap.source }));
  }
  if (init.sessionSend) add(SESSION_SEND_TOOL);
  if (init.decisions || init.decisionStore) add(RECORD_DECISION_TOOL);
  if (init.decisions && c.requestCompaction) add(applyToolOverride(REQUEST_COMPACTION_TOOL, ov, { source: snap.source }));
  if (recall) add(SEARCH_TOOL_SPEC);
  if (c.intent) add(CONFIRM_INTENT_TOOL);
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
  return [...kit, ...defs.map(d => ({ name: d.name, description: d.description, inputSchema: d.inputSchema,
    category: toolCategory(d.name) }))];
}

export interface AppResourceContext extends AppToolContext {
  /** 仅确认普通会话时返回 null；已登记但无授权返回 []，身份未知必须抛错。 */
  hubRoleTools?(sessionId: string): readonly CosyeeToolSpec[] | null;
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
      const defs: CosyeeToolSpec[] = removed?.includes('cosyee') ? [] : role.filter((t: CosyeeToolSpec) =>
        (/^hub_[a-zA-Z0-9_]+$/.test(t.name) || (!!init.delegateJobs && /^delegate(?:_send|_result|_stop)?$/.test(t.name))) && toolAllowed(tools, bridgeId(t.name), t.category, false, t.name));
      return {
        configDir: init.account?.dir ?? null, definitions: defs, controlledMentions: true,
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
  const allowed = (name: string) => !r.policy?.mcp?.remove?.includes('cosyee') &&
    local.definitions.some(t => t.name === name && toolAllowed(tools, name, t.category));
  // prompt 在能力偏好和 SDK 登记过滤之后执行，读取同一份最终清单。
  const local: LocalResources = {
    configDir: init.account?.dir ?? null, pluginDir, definitions: definitions(c, r, recall, overrides),
    controlledMentions: !!init.capabilities,
    policy: { tools, skills, mcp: r.policy?.mcp },
    prompt: () => {
      if (ephemeral) return '';
      const mode = r.permissionMode ?? (c.config?.() ?? init.config).permissionMode;
      c.onPromptMode?.(mode);
      const notes = init.decisions && init.decisionStore && allowed('record_decision')
        ? init.decisionStore.notes.prepare(init.sessionId, init.cwd) : undefined;
      const prompt = composeMainPrompt({
        engine,
        ephemeral,
        permissionMode: mode,
        toolsPolicy: tools,
        toolAllowed: allowed,
        notesDir: notes?.dir,
        disabledAgents: init.disabledAgents?.(),
        peer: init.peerPrompt?.() ?? '',
        caveman: init.cavemanLevel?.() ?? null,
        evolveEnabled: init.evolve?.enabled ?? true,
        cwd: init.cwd,
        configDir: init.account?.dir ?? undefined,
        pluginDir: pluginDir ?? undefined,
        skillOverrides: skills,
        capabilities: init.capabilities,
      }).text;
      return notes ? `${prompt}\n\n${notesLocation(notes.file.replace(/\\/g, '/'))}` : prompt;
    },
  };
  return local;
}
