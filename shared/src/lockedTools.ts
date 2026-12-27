import { engineTools } from './protocol.ts';

// 工具锁定、固定内置、宿主永久封禁、名称归一化与引擎适用性表。
// 锁定工具在界面上不能停用，服务端拒绝停用并在读取旧配置时清掉。

/** Cosyee 宿主桥裸名工具（统一归一化为裸名） */
const COSYEE_KIT_BARE_TOOLS = new Set([
  'Skill',
  'EnterPlanMode',
  'ExitPlanMode',
  'AskUserQuestion',
]);

/** Cosyee 宿主桥 MCP 工具裸名（统一归一化为 mcp__cosyee__<x>） */
const COSYEE_BRIDGE_BARE_TOOLS = new Set([
  'AgentList', 'AgentStart', 'AgentAppend', 'AgentCancel', 'AgentResult',
  'CapabilitySearch',
  'confirm_intent',
  'record_decision',
  'session_send',
  'tool_result_search',
  'vault_save',
  'vault_search',
  'vault_get',
  'vault_request_secret',
  'delegate',
  'delegate_send',
  'delegate_stop',
  'delegate_result',
  'delegate_agents',
  'request_compaction',
]);

const COSYEE_PREFIX_RE = /^(?:mcp__cosyee__|mcp_cosyee_|cosyee__|cosyee[.:/])+/;

/**
 * 归一化 Cosyee 桥工具名：
 * - `mcp_cosyee_<x>` 或桥裸名（confirm_intent / vault_* / delegate* / request_compaction 等）→ `mcp__cosyee__<x>`
 * - `Skill / EnterPlanMode / ExitPlanMode / AskUserQuestion`（及带 Cosyee 前缀的形式）→ 裸名
 * - 其余原生工具或外部 MCP（`mcp__<other>__<tool>`）原样返回
 */
export function canonicalCosyeeToolName(name: string): string {
  const bare = name.replace(COSYEE_PREFIX_RE, '');
  if (COSYEE_KIT_BARE_TOOLS.has(bare)) return bare;
  if (COSYEE_BRIDGE_BARE_TOOLS.has(bare) || bare !== name) {
    return `mcp__cosyee__${bare}`;
  }
  return name;
}

/** 委派从属辅助工具（归一化名，跟随 delegate 锁定） */
const DELEGATE_AUX_CANONICAL = new Set([
  'mcp__cosyee__delegate_send',
  'mcp__cosyee__delegate_stop',
  'mcp__cosyee__delegate_result',
  'mcp__cosyee__delegate_agents',
]);

/** 全引擎通用的宿主桥锁定工具（归一化名） */
export const COMMON_LOCKED_BRIDGE_TOOLS: readonly string[] = [
  'Skill',
  'ExitPlanMode',
  'mcp__cosyee__delegate',
  'mcp__cosyee__delegate_send',
  'mcp__cosyee__delegate_stop',
  'mcp__cosyee__delegate_result',
  'mcp__cosyee__delegate_agents',
  'mcp__cosyee__request_compaction',
];

/** 保留向后兼容的 Claude 锁定工具清单 */
export const LOCKED_TOOLS: readonly string[] = [
  'Bash',
  'PowerShell',
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'Skill',
  'ToolSearch',
  'Monitor',
  'TaskStop',
  'WebFetch',
  'WebSearch',
  'ExitPlanMode',
  'mcp__cosyee__delegate',
  'mcp__cosyee__request_compaction',
];

/** 各引擎核心干活必需的锁定原生工具 */
export const LOCKED_TOOLS_BY_ENGINE: Readonly<Record<string, readonly string[]>> = {
  claude: LOCKED_TOOLS,
  agy: [
    'read_file',
    'write_file',
    'edit_file',
    'run_command',
    'manage_task',
    'search_web',
    // 兼容历史/别名工具名
    'view_file',
    'write_to_file',
    'replace_file_content',
    'multi_replace_file_content',
    'grep_search',
    'find_by_name',
  ],
  pi: ['tool_search', 'read', 'write', 'edit', 'bash', 'powershell', 'grep', 'find'],
  codex: ['exec_command', 'write_stdin', 'apply_patch', 'web_search', 'view_image'],
};

/** 各引擎 CLI 闭源固定内置工具（不可停用，isLockedTool 与 isFixedBuiltinTool 均返回 true） */
export const FIXED_BUILTIN_TOOLS_BY_ENGINE: Readonly<Record<string, readonly string[]>> = {
  agy: [
    'ask_question',
    'update_steps',
    'schedule',
    'list_resources',
    'read_resource',
    'generate_image',
    'call_mcp_tool',
  ],
};

/** 宿主永久封禁的原生工具（不允许开启也不作为用户可切换开关） */
export const HOST_BLOCKED_TOOLS_BY_ENGINE: Readonly<Record<string, readonly string[]>> = {
  agy: [
    'invoke_subagent',
    'define_subagent',
    'manage_subagents',
    'send_message',
    'swarm',
    'run_workflow',
    'enter_plan_mode',
    'exit_plan_mode',
    'submit_plan',
  ],
};

export const HOST_BLOCKED_TOOLS: readonly string[] = Object.values(HOST_BLOCKED_TOOLS_BY_ENGINE).flat();

/** 全引擎通用的可选宿主桥工具（归一化名） */
const UNIVERSAL_OPTIONAL_BRIDGE_TOOLS = new Set([
  'EnterPlanMode',
  'mcp__cosyee__confirm_intent',
  'mcp__cosyee__record_decision',
  'mcp__cosyee__session_send',
  'mcp__cosyee__vault_save',
  'mcp__cosyee__vault_search',
  'mcp__cosyee__vault_get',
  'mcp__cosyee__vault_request_secret',
]);

const COMMON_LOCKED_SET = new Set(COMMON_LOCKED_BRIDGE_TOOLS);
const LOCKED_SETS_BY_ENGINE = new Map<string, Set<string>>();
const FIXED_SETS_BY_ENGINE = new Map<string, Set<string>>();
const BLOCKED_SETS_BY_ENGINE = new Map<string, Set<string>>();
const ALL_LOCKED_SET = new Set<string>(COMMON_LOCKED_BRIDGE_TOOLS);
const ALL_FIXED_SET = new Set<string>();
const ALL_BLOCKED_SET = new Set<string>();
const NON_CLAUDE_NATIVE_SET = new Set<string>(['ls']);

for (const [eng, list] of Object.entries(LOCKED_TOOLS_BY_ENGINE)) {
  const s = new Set(list.map(canonicalCosyeeToolName));
  LOCKED_SETS_BY_ENGINE.set(eng, s);
  for (const n of s) {
    ALL_LOCKED_SET.add(n);
    if (engineTools(eng).route !== 'sdk') NON_CLAUDE_NATIVE_SET.add(n);
  }
}

for (const [eng, list] of Object.entries(FIXED_BUILTIN_TOOLS_BY_ENGINE)) {
  const s = new Set(list.map(canonicalCosyeeToolName));
  FIXED_SETS_BY_ENGINE.set(eng, s);
  for (const n of s) {
    ALL_FIXED_SET.add(n);
    ALL_LOCKED_SET.add(n);
    if (engineTools(eng).route !== 'sdk') NON_CLAUDE_NATIVE_SET.add(n);
  }
}

for (const [eng, list] of Object.entries(HOST_BLOCKED_TOOLS_BY_ENGINE)) {
  const s = new Set(list.map(canonicalCosyeeToolName));
  BLOCKED_SETS_BY_ENGINE.set(eng, s);
  for (const n of s) {
    ALL_BLOCKED_SET.add(n);
    if (engineTools(eng).route !== 'sdk') NON_CLAUDE_NATIVE_SET.add(n);
  }
}

/** 判断工具是否为 CLI 闭源固定内置工具 */
export function isFixedBuiltinTool(name: string, engine?: string): boolean {
  const canon = canonicalCosyeeToolName(name);
  if (engine) return FIXED_SETS_BY_ENGINE.get(engine)?.has(canon) ?? false;
  return ALL_FIXED_SET.has(canon);
}

/** 判断工具是否为宿主永久封禁原生工具 */
export function isHostBlockedTool(name: string, engine?: string): boolean {
  const canon = canonicalCosyeeToolName(name);
  if (engine) return BLOCKED_SETS_BY_ENGINE.get(engine)?.has(canon) ?? false;
  return ALL_BLOCKED_SET.has(canon);
}

/** 判断工具是否为锁定工具（不可停用）；不传 engine 时覆盖所有引擎的锁定工具 */
export function isLockedTool(name: string, engine?: string): boolean {
  const canon = canonicalCosyeeToolName(name);
  if (COMMON_LOCKED_SET.has(canon)) return true;
  if (engine) {
    return (
      (LOCKED_SETS_BY_ENGINE.get(engine)?.has(canon) ?? false) ||
      (FIXED_SETS_BY_ENGINE.get(engine)?.has(canon) ?? false)
    );
  }
  return ALL_LOCKED_SET.has(canon);
}

/**
 * 判断一个工具名是否可作为指定引擎的有效可停用/可管理项：
 * - 锁定工具与宿主永久封禁工具均不可出现在有效 disabledTools 中（返回 false）
 * - 通用可选宿主桥工具对所有引擎适用；AskUserQuestion 对 agy 不适用（使用固定内置 ask_question）
 * - ls 仅对 pi 适用
 * - 外部 MCP（mcp__<server>__<tool>，server !== 'cosyee'）在 knownTools 包含或 claude/codex 无 knownTools 时适用
 * - Claude 特有内置工具仅对 claude（或 knownTools 明确包含时）适用
 */
export function isToolApplicableToEngine(
  name: string,
  engine: string,
  knownTools?: ReadonlySet<string>,
): boolean {
  const canon = canonicalCosyeeToolName(name);
  if (isLockedTool(canon, engine) || isHostBlockedTool(canon, engine)) return false;
  if (UNIVERSAL_OPTIONAL_BRIDGE_TOOLS.has(canon)) return true;
  if (canon === 'AskUserQuestion') return !FIXED_SETS_BY_ENGINE.get(engine)?.has('ask_question');
  if (canon === 'ls') return engineTools(engine).optionalLs;

  if (canon.startsWith('mcp__cosyee__')) return true;

  if (canon.startsWith('mcp__')) {
    if (knownTools) return knownTools.has(canon) || knownTools.has(name);
    return engineTools(engine).unknownMcp;
  }

  if (knownTools && (knownTools.has(canon) || knownTools.has(name))) return true;
  if (NON_CLAUDE_NATIVE_SET.has(canon)) return false;
  return engineTools(engine).route === 'sdk';
}

/**
 * 按目标引擎归一化、去重并过滤 disabledTools：
 * 剔除锁定工具、宿主永久封禁工具、委派辅助工具以及不适用于该引擎的跨引擎无关项。
 */
export function filterDisabledToolsForEngine(
  disabled: readonly string[],
  engine: string,
  knownTools?: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of disabled) {
    if (typeof raw !== 'string' || !raw) continue;
    const canon = canonicalCosyeeToolName(raw);
    if (seen.has(canon)) continue;
    if (isLockedTool(canon, engine) || isHostBlockedTool(canon, engine)) continue;
    if (DELEGATE_AUX_CANONICAL.has(canon)) continue;
    if (!isToolApplicableToEngine(canon, engine, knownTools)) continue;
    seen.add(canon);
    out.push(canon);
  }
  return out;
}
