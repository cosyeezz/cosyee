import { expect, it } from 'vitest';
import { toolKind } from './kind.js';

it.each([
  ['command', ['Bash', 'execute_pwsh', 'pwsh', 'bash', 'run_command', 'execute_bash', 'PowerShell']],
  ['read', ['Read', 'read_file', 'view_file', 'read']],
  ['search', ['Grep', 'Glob', 'grep_search', 'find_by_name', 'list_dir']],
  ['web', ['WebFetch', 'WebSearch', 'read_url_content', 'web_fetch']],
  ['mcp', ['call_mcp_tool', 'mcp__server__tool']],
  [null, ['mcp__cosyee__tool_result_search', 'Skill', 'Task', 'invoke_subagent']],
] as const)('工具分类：%s', (kind, names) => {
  expect(names.map(name => [name, toolKind(name)])).toEqual(names.map(name => [name, kind]));
});
