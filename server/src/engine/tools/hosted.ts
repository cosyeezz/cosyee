import {
  canonicalCosyeeToolName, type EngineToolPermission, type ToolDriverCapabilities, type ToolPolicy,
} from '@cosyee/shared';
import { fault, type CapabilityToolSpec } from '../contract.js';
import { eagerBridgeTool } from '../kit/catalog.js';
import { HOST_TOOLS } from './registry.js';
import { EngineTools, type ToolDefinition, type ToolScope } from './session.js';

export const claudeSdk: ToolDriverCapabilities = {
  registration: 'sdk-mcp', discovery: 'driver', update: 'next-start', visibility: 'unknown', callId: 'optional',
};

// 仅宿主声明的工具可获得 read/control/write；从统一登记表派生。
const permissions = new Map<string, EngineToolPermission>(
  HOST_TOOLS.filter((t): t is typeof t & { permission: EngineToolPermission } => t.permission !== undefined)
    .map((t) => [t.name, t.permission]),
);
const mainOnly = new Set(HOST_TOOLS.filter((t) => t.mainOnly).map((t) => t.name));

export function hostedPermission(name: string) { return permissions.get(name); }

export function hostedName(name: string): string | undefined {
  const bare = canonicalCosyeeToolName(name).replace(/^mcp__cosyee__/, '');
  return permissions.has(bare) ? bare : undefined;
}

export function hostedDefinition(spec: CapabilityToolSpec): ToolDefinition {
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
 * 按启动时允许的最大集合注册。实时权限和调用角色在每次执行时另行检查。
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
