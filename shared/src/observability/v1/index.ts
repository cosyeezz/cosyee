// v1: ignore unknown optional fields on read; project only registered fields on ingress.
// Changes to required fields, units, semantics or bucket boundaries require a new major.
export const version = 1 as const
export type Observation = {
  kind: 'metric' | 'span' | 'event' | 'log'
  name: string
  at: number
  value?: number
  labels?: Record<string, string>
  ids?: Record<string, string>
  durationMs?: number
  status?: string
  source?: string
  unit?: string
  [key: string]: unknown
}
export interface MetricsSink { tryRecord(record: Observation): boolean }
export interface MetricsSource { subscribe(sink: MetricsSink): () => void }
export const noop: MetricsSink = Object.freeze({ tryRecord: () => false })

export type Precision = 'measured' | 'derived' | 'estimated'
export type Missing = 'unknown' | 'unsupported' | 'unauthorized' | 'failed' | 'offline' | 'expired'
export type Reading = { state: Precision; value: number } | { state: Missing; value?: never }
export type Capability = { field: string; state: 'supported' | Missing; scope: string }
export interface ResourceCollector {
  capabilities(): readonly Capability[]
  collect(): Promise<Readonly<Record<string, Reading>>>
}
export type SpanLink = { traceId: string; spanId: string }
export type TraceEnvelope = SpanLink & { parentSpanId?: string; links?: readonly SpanLink[]; clockDomain: string; attempt?: number; sequence?: number }
export type Span = Observation & { kind: 'span'; ids: Record<string, string> & SpanLink; durationMs: number; context: TraceEnvelope }
export type Trace = { traceId: string; spans: readonly Span[]; truncated: boolean }

export * from './registry.ts'
export * from './mock.ts'
