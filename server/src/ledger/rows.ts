// 旧用量账本的行解析与保留时长。
import type { LedgerAccountKind, LedgerBackend, LedgerLayer, LedgerWindowKind } from '@cosyee/shared';
import type { LedgerRequest, LedgerSnapshot } from './sink.js';

export const RETENTION_DAYS = 180;
export const RETENTION_MS = RETENTION_DAYS * 24 * 3600_000;

export function requestFromRow(row: Record<string, unknown>): LedgerRequest {
  return {
    backend: row.backend as LedgerBackend,
    id: String(row.id),
    at: Number(row.at),
    account: String(row.account),
    accountKind: row.account_kind as LedgerAccountKind,
    session: row.session == null ? null : String(row.session),
    layer: row.layer as LedgerLayer,
    agent: row.agent == null ? null : String(row.agent),
    toolUseId: row.tool_use_id == null ? null : String(row.tool_use_id),
    model: row.model == null ? null : String(row.model),
    effort: row.effort == null ? null : String(row.effort),
    input: Number(row.input),
    create5m: Number(row.create5m),
    create1h: Number(row.create1h),
    read: Number(row.read),
    output: Number(row.output),
    reasoning: Number(row.reasoning),
    fast: Number(row.fast) !== 0,
    usGeo: Number(row.us_geo) !== 0,
    estimated: Number(row.estimated) !== 0,
    allocated: Number(row.allocated) !== 0,
    ...(Number(row.credits) > 0 ? { credits: Number(row.credits) } : {}),
  };
}

export function snapshotFromRow(row: Record<string, unknown>): LedgerSnapshot {
  return {
    backend: row.backend as LedgerBackend,
    account: String(row.account),
    accountKind: row.account_kind as LedgerAccountKind,
    kind: row.kind as LedgerWindowKind,
    group: row.grp === null || row.grp === undefined ? null : String(row.grp),
    at: Number(row.at),
    percent: Number(row.percent),
    resetsAt: row.resets_at === null || row.resets_at === undefined ? null : Number(row.resets_at),
    windowMs: row.window_ms === null || row.window_ms === undefined ? null : Number(row.window_ms),
    source: row.source === 'event' ? 'event' : 'probe',
    used: row.used === null || row.used === undefined ? null : Number(row.used),
    limit: row.limit === null || row.limit === undefined ? null : Number(row.limit),
  };
}
