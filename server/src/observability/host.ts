import { randomUUID } from 'node:crypto';
import { noop, validId, type MetricsSink } from '../../../shared/src/observability/v1/index.ts';
import type { Action } from './analysis.ts';
import { isRange, type HistoryRequest } from './history.ts';

export let observe: MetricsSink = noop;
export type ObservabilityHost = Awaited<ReturnType<typeof openObservability>>;

// 不传监控库路径时只用内存。
export async function openObservability(file?: string) {
  const { createObservability } = await import('./service.ts');
  if (observe !== noop) throw Error('observability already open');
  const scope = { account: 'local', node: 'local', session: 'local' };
  const principal = { ...scope, subject: randomUUID() };
  const app = createObservability({
    scope, services: ['Runtime'], auto: true, store: file ? { file } : undefined,
    resolve: subject => subject === principal.subject ? {
      ...principal, expiresAt: Date.now() + 30_000, revoked: false,
      purposes: ['query', 'expand', 'export', 'diagnose', 'ack', 'mute'],
    } : undefined,
  });
  observe = app.sink;
  cancelRequest = beginCancel;
  // 每 30 秒一格，同一格只记一次。进程卡住时没有心跳，表现为覆盖率下降，不会误记为正常。
  const beat = () => {
    const now = Date.now();
    app.observe('Runtime', now, true);
    app.beat(now);
  };
  beat();
  const heartbeat = setInterval(beat, 10_000).unref();
  return {
    sink: app.sink,
    overview: (cursor?: number) => {
      beat();
      return app.overview(principal, cursor);
    },
    history: (request: HistoryRequest) => app.history(principal, request),
    action: (action: Action) => app.action(principal, action),
    async close() {
      clearInterval(heartbeat);
      if (observe === app.sink) {
        observe = noop;
        cancelRequest = undefined;
        accepted = undefined;
      }
      await app.close();
    },
  };
}

type SpanName = 'session.create' | 'session.switch' | 'delegate.queue' | 'delegate.execute' |
  'tool.execute' | 'skill.load' | 'context.compress' | 'usage.persist' | 'push.queue' | 'runtime.cancelAccepted';

// 观测记录只允许挂载无敏感信息的随机标识（不接受 sessionId，维持既有隐私边界）。
export type SpanIds = { operationId?: string; turnId?: string };

function pickIds(ids?: SpanIds): Record<string, string> | undefined {
  if (!ids) return undefined;
  const out: Record<string, string> = {};
  if (ids.operationId !== undefined && validId(ids.operationId)) out.operationId = ids.operationId;
  if (ids.turnId !== undefined && validId(ids.turnId)) out.turnId = ids.turnId;
  return Object.keys(out).length ? out : undefined;
}

// 同一执行器的同一轮只认首次成功回执。失败不占名额；传入合法编号时随记录写入。
let accepted: WeakMap<object, string | number> | undefined;
export let cancelRequest: typeof beginCancel | undefined;
function beginCancel(ids?: SpanIds) {
  const end = beginSpan('runtime.cancelAccepted', ids);
  if (!end) return;
  return (owner: object, turn: string | number) => {
    if (accepted?.get(owner) === turn) return;
    (accepted ??= new WeakMap()).set(owner, turn);
    end('accepted');
  };
}

export function missingPrice() {
  if (observe !== noop) observe.tryRecord({ kind: 'event', name: 'usage.missingPrice', at: Date.now(), status: 'missing' });
}

export function beginSpan(name: SpanName, ids?: SpanIds) {
  if (observe === noop) return;
  const sink = observe, start = performance.now(), picked = pickIds(ids);
  return (status = 'ok') => {
    sink.tryRecord({ kind: 'span', name, at: Date.now(), durationMs: performance.now() - start, status, ...(picked && { ids: picked }) });
  };
}

// 每个 runner 只在当前回合进行中持有时钟与回合编号，结束即清，不保留消息或事件。
export function turnObserver(initialIds?: SpanIds) {
  if (observe === noop) return;
  const sink = observe;
  let start: number | undefined, output = false;
  let currentIds: Record<string, string> | undefined;
  let pendingIds = pickIds(initialIds);
  let native: ReturnType<typeof beginSpan>;
  return {
    nativeStart() { native ??= beginSpan('context.compress', currentIds); },
    nativeBoundary() { native?.(); native = undefined; },
    nativeReset() { native = undefined; },
    start(ids?: SpanIds) {
      if (start !== undefined) return;
      start = performance.now();
      output = false;
      currentIds = pickIds(ids) ?? pendingIds;
      pendingIds = undefined;
      sink.tryRecord({ kind: 'event', name: 'runtime.accept', at: Date.now(), status: 'accepted', ...(currentIds && { ids: currentIds }) });
    },
    event(event: unknown) {
      if (output || start === undefined) return;
      const e = event as { type?: string; parent_tool_use_id?: string; event?: { type?: string } } | null;
      if (e?.parent_tool_use_id || !(e?.type === 'assistant' || (e?.type === 'stream_event' &&
        (e.event?.type === 'content_block_start' || e.event?.type === 'content_block_delta')))) return;
      output = true;
      sink.tryRecord({ kind: 'metric', name: 'experience.firstOutput', at: Date.now(), value: performance.now() - start, ...(currentIds && { ids: currentIds }) });
    },
    end(info?: { ok: boolean; interrupted: boolean }) {
      native = undefined;
      if (start === undefined) {
        currentIds = undefined;
        pendingIds = undefined;
        return;
      }
      const status = info?.interrupted ? 'cancelled' : info?.ok ? 'ok' : 'error';
      const ids = currentIds;
      currentIds = undefined;
      pendingIds = undefined;
      start = undefined;
      sink.tryRecord({ kind: 'event', name: 'runtime.terminated', at: Date.now(), status, ...(ids && { ids }) });
    },
  };
}

export function validHistory(value: unknown): value is HistoryRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { range, metric } = value as Record<string, unknown>;
  return Object.keys(value).every(k => k === 'range' || k === 'metric') && isRange(range) &&
    (metric === undefined || (typeof metric === 'string' && metric.length <= 64));
}

const incident = (id: unknown) => typeof id === 'string' && /^D[1-9]\d{0,15}$/.test(id);
export function validAction(value: unknown): value is Action {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { op, id, cursor, period, selection, confirmed } = value as Record<string, unknown>;
  const only = (...keys: string[]) => Object.keys(value).every(k => k === 'op' || keys.includes(k));
  if (op === 'list') return only('cursor') && (cursor === undefined || incident(cursor));
  if (!incident(id)) return false;
  switch (op) {
    case 'ack': case 'expand': return only('id');
    case 'mute': return only('id', 'period') && (period === 'hour' || period === 'today');
    case 'preview': case 'export': case 'diagnose':
      return (op === 'diagnose' ? only('id', 'selection', 'confirmed') && confirmed === true : only('id', 'selection')) &&
        (selection === undefined || (Array.isArray(selection) && selection.length <= 128 &&
          selection.every(n => Number.isSafeInteger(n) && n >= 0 && n < 128)));
    default: return false;
  }
}
