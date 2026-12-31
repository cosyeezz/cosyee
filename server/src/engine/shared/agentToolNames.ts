/** 宿主与适配器共用的工具裸名；不要让客体宿主依赖应用侧工具注册表。 */
export const AGENT_HOST_TOOL_NAMES = ['AgentList', 'AgentStart', 'AgentAppend', 'AgentCancel', 'AgentResult'] as const;

// 驱动登记的模型可见名称与内部权限 ID 分开。仅已声明接线方式的引擎可用，不猜默认前缀。
const wire = new Map<string, string>([
  ['claude', 'mcp__cosyee__'], ['codex', 'mcp__cosyee__'], ['agy', 'mcp_cosyee_'], ['pi', ''],
  ['codebuddy', 'mcp__cosyee__'], ['dsh', 'mcp__cosyee__'], ['kirocli', 'mcp__cosyee__'],
]);
export type AgentBinding = {
  version: string;
  entries: { logical: string; actual?: string; available: boolean }[];
};

/** 每次绑定独立生成，重启、换绑不得复用上一次驱动的回调。 */
export function bindAgentTools(engine: string, definitions: readonly { name: string }[], version: string): AgentBinding {
  const names = definitions.map(d => d.name);
  const entries = AGENT_HOST_TOOL_NAMES.map(logical => {
    const actual = agentRegistration(engine, logical);
    const available = !!actual && names.filter(n => n === logical).length === 1 &&
      (actual === logical || !names.includes(actual));
    return { logical, actual, available };
  });
  return { version, entries };
}

export function agentRegistration(engine: string, name: string): string | undefined {
  const prefix = wire.get(engine);
  return prefix !== undefined && AGENT_HOST_TOOL_NAMES.some(n => n === name) ? prefix + name : undefined;
}
