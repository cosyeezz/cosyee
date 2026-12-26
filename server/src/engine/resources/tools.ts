// 驱动可直接使用的纯策略函数，不引用宿主目录或业务实现。
import { canonicalCosyeeToolName, isHostBlockedTool, isLockedTool, tunedDenyList,
  type DelegateTuning, type DelegateTuningPolicy, type EngineToolPermission, type PermissionMode,
  type ToolCategory, type ToolPolicy } from '@cosyee/shared';
import type { SessionSpec } from '../spec.js';

const categories = new Map<string, ToolCategory>();
for (const [category, names] of Object.entries({
  ask: ['AskUserQuestion', 'ask_question', 'ask_user', 'user-questions', 'request_user_input', 'confirm_intent', 'vault_request_secret'],
  plan: ['EnterPlanMode', 'ExitPlanMode', 'enter_plan_mode', 'exit_plan_mode', 'plan-mode', 'submit_plan', 'update_plan'],
  read: ['Read', 'Glob', 'Grep', 'read', 'grep', 'ls', 'find', 'read_file', 'view_file', 'view_image',
    'list_directory', 'list_resources', 'read_resource', 'grep_search', 'find_by_name', 'fs_read', 'tool-fs-search'],
  edit: ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'write', 'edit', 'write_file', 'edit_file', 'write_to_file',
    'replace_file_content', 'multi_replace_file_content', 'apply_patch', 'fs_write', 'tool-fs'],
  shell: ['Bash', 'PowerShell', 'bash', 'powershell', 'shell', 'shell_command', 'exec_command', 'write_stdin',
    'run_command', 'execute_bash', 'tool-bash', 'tool-pwsh'],
  web: ['WebSearch', 'WebFetch', 'search_web', 'web_search', 'web_fetch', 'tool-web'],
  agent: ['Agent', 'Task', 'invoke_subagent', 'define_subagent', 'manage_subagents', 'swarm', 'send_message',
    'spawn_agent', 'delegate', 'delegate_send', 'delegate_stop', 'delegate_result', 'delegate_agents'],
  task: ['TodoWrite', 'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList', 'TaskStop', 'TaskOutput', 'manage_task',
    'schedule', 'update_steps', 'tool-jobs'],
})) {
  for (const name of names) categories.set(name, category);
}

export function toolCategory(id: string): ToolCategory {
  const canonical = canonicalCosyeeToolName(id);
  // Kiro 的原生提问；外部 MCP 的同名工具不是它，仍归其他。
  if (canonical === 'ask_user_question') return 'ask';
  const name = canonical.replace(/^mcp__[^]+?__/, '');
  return categories.get(name) ?? 'other';
}

// unattended 已纳入契约 ToolPolicy；保留别名供解析器、夹具与驱动共用。
export type EffectiveToolPolicy = ToolPolicy;
export type PolicyView = Omit<ToolPolicy, 'disable'> & { disable?: readonly string[] };

/** 白名单和无人值守先圈定范围，按名和类别禁用只对未锁定的工具生效。 */
export function toolDenial(
  policy: PolicyView, id: string, category: ToolCategory = toolCategory(id), locked = isLockedTool(id), bare?: string,
) {
  const canonical = canonicalCosyeeToolName(id);
  const matches = (name: string) => canonicalCosyeeToolName(name) === canonical;
  if (policy.only && !policy.only.some(matches)) return 'outside-only';
  if (policy.unattended && (category === 'ask' || category === 'plan')) return 'unattended';
  if (locked) return;
  if (policy.disableCategories?.includes(category)) return 'disabled-category';
  if (policy.disable?.some(matches) || (bare && policy.disable?.includes(bare))) return 'disabled';
  if (canonical.startsWith('mcp__cosyee__delegate_') &&
      policy.disable?.some(n => canonicalCosyeeToolName(n) === 'mcp__cosyee__delegate')) return 'delegate-disabled';
}

export function toolAllowed(...input: Parameters<typeof toolDenial>) {
  return toolDenial(...input) === undefined;
}

export function effectivePolicy(policy: ToolPolicy, unattended?: boolean): ToolPolicy {
  return unattended && !policy.unattended ? { ...policy, unattended: true } : policy;
}

export function hostToolPolicy(spec: SessionSpec, policy: ToolPolicy | undefined,
  deny: readonly string[], nativeAgents: readonly string[]): ToolPolicy {
  const disable = [...new Set([...deny, ...(policy?.disable ?? []).map(canonicalCosyeeToolName), ...nativeAgents])];
  return { ...policy, disable, only: spec.persistence === 'ephemeral' ? [] : policy?.only?.map(canonicalCosyeeToolName),
    unattended: !spec.policy.interactive || policy?.unattended };
}

export function claudeDelegateTools(nativeAgents: readonly string[], defaults: readonly string[], tuning: DelegateTuning,
  tools?: readonly string[], disallowed?: readonly string[]): ToolPolicy {
  const raw = (tools ?? []).map(t => t.trim()).filter(Boolean);
  const only = raw.length && !raw.includes('*') ? [...new Set(raw.filter(t => !t.startsWith('mcp__'))
    .map(t => t.replace(/\(.*$/, '').trim()).filter(Boolean))] : undefined;
  const disable = [...new Set([...nativeAgents, ...tunedDenyList(defaults, 'claude', tuning),
    ...(disallowed ?? []).map(t => t.trim()).filter(Boolean)])];
  return { only, disable, unattended: true };
}

export function normalizeTuning(tuning?: DelegateTuningPolicy): DelegateTuningPolicy | undefined {
  if (!tuning) return undefined;
  const deny = tuning.deny?.length ? [...tuning.deny] : undefined;
  const allow = tuning.allow?.length ? [...tuning.allow] : undefined;
  if (!deny && !allow) return undefined;
  return { ...(deny ? { deny } : {}), ...(allow ? { allow } : {}) };
}

export function sessionToolPolicy(policy: ToolPolicy, spec: SessionSpec): ToolPolicy {
  const tools = { ...policy };
  if (!spec.policy.interactive) {
    tools.unattended = true;
    tools.disableCategories = [...new Set<ToolCategory>([...(tools.disableCategories ?? []), 'ask', 'plan'])];
  }
  if (spec.persistence === 'ephemeral') tools.only ??= [];
  return tools;
}

export function permittedInMode(mode: PermissionMode | undefined, permission: EngineToolPermission) {
  return !(mode === 'plan' && permission === 'write');
}

export function planBridgeBlocked(planning: boolean, category: ToolCategory) {
  return planning && (category === 'edit' || category === 'shell');
}

export function externalReadOnly(hint: unknown, legacy?: unknown) {
  return hint === true || legacy === true;
}

const bridgeKit = new Set(['Skill', 'EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion']);
export function bridgeTool(id: string) {
  const canonical = canonicalCosyeeToolName(id);
  return canonical.startsWith('mcp__') || bridgeKit.has(canonical);
}

export function nativeDisabled(engine: string, names?: readonly string[]) {
  return (names ?? []).filter(id => !bridgeTool(id) && !isLockedTool(id, engine));
}

export function tunedExclusions(engine: string, defaults: readonly string[], tunable: ReadonlySet<string>, tuning?: DelegateTuningPolicy) {
  const base = defaults.filter(id => !tunable.has(id) || isLockedTool(id, engine) || !tuning?.allow?.includes(id));
  return [...new Set([...base, ...nativeDisabled(engine, tuning?.deny)])];
}

export function tunedWhitelist(engine: string, defaults: readonly string[], known: ReadonlySet<string>, tuning?: DelegateTuningPolicy) {
  const added = tuning?.allow?.filter(id => known.has(id) && !isHostBlockedTool(id, engine) && toolCategory(id) !== 'ask') ?? [];
  const policy = { disable: tuning?.deny };
  return [...new Set([...defaults, ...added])].filter(id => toolAllowed(policy, id, toolCategory(id), isLockedTool(id, engine)));
}

/** Codex 按功能而非单工具配置，底线开关由进程池单独控制。 */
export function tunedFeatures(defaults: readonly string[], fixed: ReadonlySet<string>,
  featureTools: ReadonlyMap<string, readonly string[]>, tuning?: DelegateTuningPolicy) {
  const allow = new Set(tuning?.allow?.filter(f => defaults.includes(f) && !fixed.has(f)));
  return [...new Set([...defaults, ...(tuning?.deny ?? [])])].filter(f =>
    /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/.test(f) && !allow.has(f) &&
    f !== 'hooks' && f !== 'multi_agent_v2' && !f.startsWith('multi_agent_v2.') &&
    !featureTools.get(f)?.some(id => isLockedTool(id, 'codex')));
}

/** 只读任务在宿主侧按 edit 类别拦截工具；是否拦截由会话属性决定。 */
export function blockEditForReadOnly(
  readOnly: boolean | undefined,
  spec: Pick<SessionSpec, 'policy'>,
): boolean {
  return readOnly === true && spec.policy.hostReadOnlyGuard;
}
