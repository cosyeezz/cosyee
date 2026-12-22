import {
  canonicalCosyeeToolName, type EngineToolPermission, type ToolDriverCapabilities, type ToolPolicy,
} from '@cosyee/shared';
import { fault, type CosyeeToolSpec } from '../contract.js';
import { eagerBridgeTool } from '../kit/catalog.js';
import { EngineTools, type ToolDefinition, type ToolScope } from './session.js';

export const claudeSdk: ToolDriverCapabilities = {
  registration: 'sdk-mcp', discovery: 'driver', update: 'next-start', visibility: 'unknown', callId: 'optional',
};

// 仅宿主声明的工具可获得 read/control。委派仍通过原有的只读角色与续接检查。
const permissions = new Map<string, EngineToolPermission>([
  ['AgentList','read'], ['AgentStart','write'], ['AgentAppend','write'], ['AgentCancel','write'], ['AgentResult','read'],
  ['CapabilitySearch', 'read'],
  ['delegate', 'control'], ['delegate_send', 'control'], ['delegate_stop', 'control'],
  ['delegate_result', 'read'], ['delegate_agents', 'read'],
  ['request_compaction', 'control'], ['confirm_intent', 'control'], ['record_decision', 'control'],
  ['EnterPlanMode', 'control'], ['ExitPlanMode', 'control'], ['AskUserQuestion', 'control'],
  ['session_send', 'write'], ['vault_save', 'write'], ['vault_get', 'read'], ['vault_search', 'read'],
  ['vault_request_secret', 'control'], ['tool_result_search', 'read'],
]);
const mainOnly = new Set(['AgentList', 'AgentStart', 'AgentAppend', 'AgentCancel', 'AgentResult', 'CapabilitySearch', 'confirm_intent', 'record_decision', 'request_compaction']);

export function hostedPermission(name: string) { return permissions.get(name); }

export function hostedName(name: string): string | undefined {
  const bare = canonicalCosyeeToolName(name).replace(/^mcp__cosyee__/, '');
  return permissions.has(bare) ? bare : undefined;
}

export function hostedDefinition(spec: CosyeeToolSpec): ToolDefinition {
  const name = hostedName(spec.name);
  if (!name || (name !== spec.name && canonicalCosyeeToolName(name) !== spec.name)) {
    throw fault('INVALID_ARGUMENT', '未知宿主工具或非规范名称');
  }
  return {
    name, category: spec.category, description: spec.description, inputSchema: spec.inputSchema,
    source: 'cosyee', mode: eagerBridgeTool(name) ? 'resident' : 'deferred',
    permission: permissions.get(name)!, mainOnly: mainOnly.has(name),
  };
}

/**
 * 按启动时允许的最大集合注册。实时权限、计划模式和调用角色在每次执行时另行检查。
 * 注册结果只给驱动。没有上下文回执时不据此推断模型是否已看到定义。
 */
export function hostRegistrations(
  scope: ToolScope, driver: ToolDriverCapabilities, definitions: readonly ToolDefinition[],
  policy: ToolPolicy, removedServers?: readonly string[],
) {
  const boot = new EngineTools({ scope, driver, current: () => ({ ...scope, policy, removedServers }) }, definitions);
  try {
    return boot.registrations().map(({ id, exposure }) => ({
      id, exposure, definition: exposure === 'withheld' ? undefined : boot.definition(id),
    }));
  } finally {
    boot.close();
  }
}
