// 按工具名判断类别，以及哪些结果不截短。
import { canonicalCosyeeToolName } from '@cosyee/shared';
import type { ToolKind } from './cut.js';

/** 子代理报告和技能说明要整份进上下文 */
const WHOLE = new Set(['skill', 'task', 'agent', 'agentresult', 'taskoutput', 'invoke_subagent', 'spawn_agent', 'wait_agent', 'subagent']);

const kinds: readonly (readonly [ToolKind, RegExp])[] = [
  ['web', /web|fetch|browser|url/],
  ['command', /bash|shell|pwsh|terminal|command|execute|^exec|^run_|write_stdin|manage_task/],
  ['search', /grep|glob|search|find|list_dir|list_files|^ls$/],
  ['read', /read|view|^cat$|open_file/],
];

/** Cosyee 自带工具（含隐私库）、技能和子代理报告返回 null */
export function toolKind(name: string): ToolKind | null {
  const canonical = canonicalCosyeeToolName(name);
  if (canonical.startsWith('mcp__cosyee__')) return null;
  const bare = canonical.toLowerCase();
  if (WHOLE.has(bare)) return null;
  if (/^mcp_/.test(bare) || bare === 'call_mcp_tool') return 'mcp';
  return kinds.find(([, rule]) => rule.test(bare))?.[0] ?? 'other';
}
