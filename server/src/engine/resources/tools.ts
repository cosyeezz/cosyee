// 驱动可直接使用的纯策略函数，不引用宿主目录或业务实现。
import { canonicalCosyeeToolName, isLockedTool, type ToolCategory, type ToolPolicy } from '@cosyee/shared';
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
  const name = canonicalCosyeeToolName(id).replace(/^mcp__[^]+?__/, '');
  return categories.get(name) ?? 'other';
}

// unattended 已纳入契约 ToolPolicy；保留别名供解析器、夹具与驱动共用。
export type EffectiveToolPolicy = ToolPolicy;

/** 白名单和无人值守先圈定范围，按名和类别禁用只对未锁定的工具生效。 */
export function toolAllowed(
  policy: EffectiveToolPolicy, id: string, category: ToolCategory = toolCategory(id), locked = isLockedTool(id),
): boolean {
  const canonical = canonicalCosyeeToolName(id);
  const matches = (name: string) => canonicalCosyeeToolName(name) === canonical;
  if (policy.only && !policy.only.some(matches)) return false;
  if (policy.unattended && (category === 'ask' || category === 'plan')) return false;
  if (locked) return true;
  if (policy.disableCategories?.includes(category) || policy.disable?.some(matches)) return false;
  return !canonical.startsWith('mcp__cosyee__delegate_')
    || !policy.disable?.some(n => canonicalCosyeeToolName(n) === 'mcp__cosyee__delegate');
}

/** 只读任务在宿主侧按 edit 类别拦截工具；Claude 任务池沿用原约定不额外拦截。 */
export function blockEditForReadOnly(
  readOnly: boolean | undefined,
  spec: Pick<SessionSpec, 'account' | 'launch'>,
): boolean {
  return readOnly === true && !(spec.account.type === 'claude' && spec.launch.pool === 'task');
}
