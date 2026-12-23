import { useState } from 'react';
import type { CapabilityDecl, EngineSessionView, EngineType } from '@cosyee/shared';
import { SegmentedControl, Stack, Text } from '../ui/kit';
import { canUse, EgressStatus, EngineCapabilities } from './EngineDisplay';
import { EngineMcpList } from './EngineMcpList';
import { EngineResourcePanel } from './EngineResourcePanel';
import { LoadFailure } from './LoadFailure';
import type { useEngineSession } from './queries';
import './engine.css';

type SessionQuery = Pick<ReturnType<typeof useEngineSession>, 'data' | 'error' | 'missing' | 'reload'>;

const scopeOf = ({ info }: EngineSessionView) =>
  ({ accountId: info.account.accountId, sessionId: info.sessionId, cwd: info.cwd });

/** 上下文面板「本会话」里的出口与能力。旧会话没有对应记录（404）时整块不显示。 */
export function EngineSessionPanel({ session, showMcp, refreshKey }: {
  session: SessionQuery; showMcp?: boolean; refreshKey?: string | number;
}) {
  const { data, error, missing, reload } = session;
  if (missing) return null;
  if (error) return <div className="engine-session"><LoadFailure message={error} retry={reload} /></div>;
  if (!data) return null;
  return (
    <Stack gap="3" className="engine-session">
      <EgressStatus egress={data.info.egress} />
      <EngineCapabilities capabilities={data.capabilities} />
      {showMcp && <EngineMcpList type={data.info.account.type} scope={scopeOf(data)} refreshKey={refreshKey} />}
    </Stack>
  );
}

const scopes = [{ value: 'session', label: '仅此会话' }, { value: 'default', label: '引擎默认' }] as const;

/** 默认范围不沿用会话账号，由服务端校验工作空间并解析引擎默认账号。 */
export function EngineResources({ type, capabilities, view, onSaved, defaultCwd, defaultPolicyWritable }: {
  type: EngineType;
  /** 引擎目录声明的能力，用于引擎默认设置 */
  capabilities: readonly CapabilityDecl[];
  view?: EngineSessionView;
  defaultCwd?: string;
  /** 仅已支持引擎默认策略写入的宿主启用。 */
  defaultPolicyWritable?: boolean;
  /** 会话策略已改：重新读取会话，切换范围后不会显示旧值 */
  onSaved?: () => void;
}) {
  const [picked, setPicked] = useState<typeof scopes[number]['value']>('session');
  const scope = view ? picked : 'default';
  return (
    <Stack gap="3">
      {view
        ? <SegmentedControl size="sm" aria-label="策略生效范围" items={scopes} value={scope} onChange={setPicked} />
        : <Text variant="caption" tone="muted">{defaultPolicyWritable ? '引擎默认设置，对之后的会话生效' : '引擎默认清单（只读）'}</Text>}
      {view && scope === 'session' ? (
        <EngineResourcePanel
          type={view.info.account.type} capabilities={view.capabilities} scope={scopeOf(view)}
          sessionPolicy={view.info.resources} onSessionPolicyChange={onSaved}
        />
      ) : !defaultCwd?.trim() ? <Text variant="caption" tone="muted">请选择工作空间后查看引擎默认清单</Text> : (
        <>
          {view && !defaultPolicyWritable && <Text variant="caption" tone="muted">引擎默认清单（只读）</Text>}
          <EngineResourcePanel type={type} capabilities={capabilities} scope={{ cwd: defaultCwd }} listOnly={!defaultPolicyWritable} />
          {canUse(capabilities, 'mcp') && <EngineMcpList type={type} scope={{ cwd: defaultCwd }} />}
        </>
      )}
    </Stack>
  );
}
