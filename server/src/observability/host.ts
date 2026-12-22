import { randomUUID } from 'node:crypto';
import { noop, type MetricsSink } from '../../../shared/src/observability/v1/index.ts';
import type { Action } from './analysis.ts';

export let observe: MetricsSink = noop;
export type ObservabilityHost = Awaited<ReturnType<typeof openObservability>>;

export async function openObservability() {
  const { createObservability } = await import('./service.ts');
  if (observe !== noop) throw Error('observability already open');
  const scope = { account: 'local', node: 'local', session: 'local' };
  const principal = { ...scope, subject: randomUUID() };
  const app = createObservability({
    scope, services: ['Runtime'], storage: 'memory', auto: true,
    resolve: subject => subject === principal.subject ? {
      ...principal, expiresAt: Date.now() + 30_000, revoked: false,
      purposes: ['query', 'expand', 'export', 'diagnose', 'ack', 'mute'],
    } : undefined,
  });
  observe = app.sink;
  return {
    sink: app.sink,
    overview: (cursor?: number) => app.overview(principal, cursor),
    action: (action: Action) => app.action(principal, action),
    async close() {
      if (observe === app.sink) observe = noop;
      await app.close();
    },
  };
}

type SpanName = 'session.create' | 'session.switch' | 'delegate.queue' | 'delegate.execute' |
  'tool.execute' | 'skill.load' | 'context.compress' | 'usage.persist' | 'push.queue';

export function missingPrice() {
  if (observe !== noop) observe.tryRecord({ kind: 'event', name: 'usage.missingPrice', at: Date.now(), status: 'missing' });
}

export function beginSpan(name: SpanName) {
  if (observe === noop) return;
  const sink = observe, start = performance.now();
  return (status = 'ok') => {
    sink.tryRecord({ kind: 'span', name, at: Date.now(), durationMs: performance.now() - start, status });
  };
}

// 每个 runner 只保留当前轮的时钟，不保留标识、消息或事件。
export function turnObserver() {
  if (observe === noop) return;
  const sink = observe;
  let start: number | undefined, output = false;
  return {
    start() {
      if (start !== undefined) return;
      start = performance.now();
      output = false;
      sink.tryRecord({ kind: 'event', name: 'runtime.accept', at: Date.now(), status: 'accepted' });
    },
    event(event: unknown) {
      if (output || start === undefined) return;
      const e = event as { type?: string; parent_tool_use_id?: string; event?: { type?: string } } | null;
      if (e?.parent_tool_use_id || !(e?.type === 'assistant' || (e?.type === 'stream_event' &&
        (e.event?.type === 'content_block_start' || e.event?.type === 'content_block_delta')))) return;
      output = true;
      sink.tryRecord({ kind: 'metric', name: 'experience.firstOutput', at: Date.now(), value: performance.now() - start });
    },
    end(info?: { ok: boolean; interrupted: boolean }) {
      if (start === undefined) return;
      const status = info?.interrupted ? 'cancelled' : info?.ok ? 'ok' : 'error';
      sink.tryRecord({ kind: 'event', name: 'runtime.terminated', at: Date.now(), status });
      start = undefined;
    },
  };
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
