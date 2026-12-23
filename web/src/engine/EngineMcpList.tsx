import { useCallback, useEffect, useRef } from 'react';
import type { EngineMcpInfo, EngineScopeQuery, EngineType } from '@cosyee/shared';
import { Row, Stack, StatusDot, Text } from '../ui/kit';
import { engineApi } from './client';
import { LoadFailure, NotRunning } from './LoadFailure';
import { useEngineQuery } from './queries';
import './engine.css';

const states: Record<EngineMcpInfo['state'], [string, 'ok' | 'warn' | 'danger' | 'muted']> = {
  connected: ['已连接', 'ok'], connecting: ['连接中', 'warn'], failed: ['连接失败', 'danger'],
  disabled: ['已停用', 'muted'], 'needs-auth': ['需登录', 'warn'], unknown: ['状态未知', 'muted'],
};

/** 只读：服务器的开关仍由原 MCP 小节管理。 */
export function EngineMcpList({ type, scope, refreshKey }: {
  type: EngineType; scope: EngineScopeQuery; refreshKey?: string | number;
}) {
  const { machine, accountId, sessionId, cwd } = scope;
  const load = useCallback((signal: AbortSignal) =>
    engineApi.mcp(type, { machine, accountId, sessionId, cwd }, signal), [type, machine, accountId, sessionId, cwd]);
  const { data, error, closed, missing, reload } = useEngineQuery(load);
  // 同一作用域内刷新：旧列表留到新结果返回，避免闪空。换作用域时查询本身会重发，不再多发一次。
  const last = useRef({ load, refreshKey });
  useEffect(() => {
    const changed = last.current.load === load && last.current.refreshKey !== refreshKey;
    last.current = { load, refreshKey };
    if (changed) reload();
  }, [load, refreshKey, reload]);
  if (missing) return null;
  if (sessionId && closed) return <NotRunning message="会话未启动或已结束，暂无 MCP 状态" refresh={reload} />;
  if (error) return <LoadFailure label="MCP 服务器" message={error} retry={reload} />;
  // 应用自带的服务器不在这里列，与原 MCP 小节一致
  const servers = data?.filter((server) => server.source !== 'cosyee');
  if (!servers?.length) return !sessionId && data ? <Text variant="caption" tone="muted">暂无 MCP 服务器</Text> : null;
  return (
    <Stack gap="2" aria-label="MCP 服务器" role="group" className="engine-wrap">
      <Text variant="caption" tone="muted">MCP 服务器</Text>
      {servers.map((server) => {
        const [label, tone] = states[server.state] ?? states.unknown;
        return (
          <div key={`${server.source}:${server.name}`}>
            <Row gap="2" align="center">
              <StatusDot tone={tone} />
              <Text variant="caption">{server.name} · {label} · {server.toolIds.length} 个工具</Text>
            </Row>
            {server.error && <Text variant="caption" tone="muted">{server.error}</Text>}
          </div>
        );
      })}
    </Stack>
  );
}
