// 锁定工具：模型干活的最小必需集合，界面上不能停用，服务端也拒绝停用并在读取旧配置时清掉。
// 委派辅助工具（delegate_send / stop / result / agents）跟随 delegate，不在此列。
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
  'mcp__cosyee__report_issue',
];

const LOCKED_SET = new Set(LOCKED_TOOLS);

export function isLockedTool(name: string): boolean {
  return LOCKED_SET.has(name);
}
