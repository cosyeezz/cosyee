// 本机启动配置与协议转换由能力层处理；这里仅判断委派后端的授权范围。
import { delegatePolicy, isDelegateBackendId } from '@cosyee/shared';
import { readDelegateSources, type SyncedMcp } from '../capabilities/delegateSource.js';

export type { SyncedMcp };
type McpTransport = SyncedMcp['type'];

export function readMainMcpServers(o: { cwd: string; accountDir: string | null; env?: NodeJS.ProcessEnv; backendId?: string }): SyncedMcp[] {
  // 技能依赖预检也不能把本机配置当作远端的可用能力。
  if (o.backendId === 'remote') return [];
  return readDelegateSources(o);
}

/** server 名在工具名里的写法（mcp__<名字>__工具） */
function mcpToolName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_');
}

/** 各后端能接收哪些类型的 MCP；ACP 的 http / sse 还要看 initialize 的声明。 */
export function backendMcpTransports(backendId: string): 'native' | readonly McpTransport[] {
  // 跨机只使用对端自己的配置。即便将来支持相同协议，也不转发任何本机启动参数。
  if (backendId === 'remote') return [];
  return isDelegateBackendId(backendId) ? delegatePolicy(backendId).mcp : [];
}

/** 本次委派要显式传给后端的 MCP；Claude（native）与不支持的后端返回空 */
export function mcpServersFor(backendId: string, servers: readonly SyncedMcp[]): SyncedMcp[] {
  const t = backendMcpTransports(backendId);
  if (t === 'native') return [];
  return servers.filter((s) => t.includes(s.type));
}

/** 子代理在该后端上能用的 MCP server 名（工具名写法）；backendId 不传 = 不按后端过滤 */
export function availableMcpNames(servers: readonly SyncedMcp[], backendId?: string): Set<string> {
  const t = backendId === undefined ? 'native' : backendMcpTransports(backendId);
  return new Set(servers.filter((s) => t === 'native' || t.includes(s.type)).map((s) => mcpToolName(s.name)));
}
