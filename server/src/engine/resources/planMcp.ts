import { externalReadOnly } from './tools.js';

/** 计划模式下外部 MCP 默认拒绝，只放行服务自己声明为只读的工具。四个主会话引擎共用这一条规则。 */
export const PLAN_MCP_DENIED = '计划模式下只能使用声明为只读的外部 MCP 工具，请先退出计划模式。';

/** 只认明确的 true；没有声明、拿不到声明都按会改动处理。Claude 的状态接口把字段写成 readOnly。 */
export function declaredReadOnly(tool: unknown) {
  const hints = (tool as { annotations?: { readOnlyHint?: unknown; readOnly?: unknown } | null } | null | undefined)?.annotations;
  return externalReadOnly(hints?.readOnlyHint, hints?.readOnly);
}
