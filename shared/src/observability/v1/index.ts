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
export type HealthStatus = { health: 'healthy' | 'degraded' | 'critical' | 'unknown'; availability: Reading; coverage: Reading; at: number }
export type Capability = { field: string; state: 'supported' | Missing; scope: string }
export interface ResourceCollector {
  capabilities(): readonly Capability[]
  collect(): Promise<Readonly<Record<string, Reading>>>
}
export type SpanLink = { traceId: string; spanId: string }
export type TraceEnvelope = SpanLink & { parentSpanId?: string; links?: readonly SpanLink[]; clockDomain: string; attempt?: number; sequence?: number }
export type Span = Observation & { kind: 'span'; ids: Record<string, string> & SpanLink; durationMs: number; context: TraceEnvelope }
export type Trace = { traceId: string; spans: readonly Span[]; truncated: boolean }
export type Event = Observation & { kind: 'event'; status: string }
export type EvidenceReference = { id: string; source: string; expiresAt: number; relation: 'confirmed' | 'correlated' | 'missing' }
export type Diagnostic = { code: string; at: number; evidence: readonly EvidenceReference[]; truncated: boolean }
export type Alert = { fingerprint: string; level: 'attention' | 'warning' | 'severe' | 'urgent'; state: 'active' | 'acknowledged' | 'recovered'; diagnostic: Diagnostic; mutedUntil?: number }
export type QueryScope = { subject: string; account: string; node: string; session?: string; purpose: 'query' | 'expand' | 'export' | 'diagnose'; expiresAt: number }
export type PageQuery = Readonly<{ from: number; to: number; cursor?: string; limit?: number; ids?: Readonly<Record<string, string>> }>
export type Page<T> = { rows: readonly T[]; next?: string; truncated: boolean }
export interface ObservationQuery { query(scope: QueryScope, query: PageQuery): Promise<Page<Observation>> }
export interface ObservationStore { append(records: readonly Observation[]): Promise<void>; read(query: PageQuery): Promise<Page<Observation>>; close(): Promise<void> }
export type Batch = { instance: string; generation: string; sequence: number; records: readonly Observation[]; sampled: number; filtered: number; dropped: number }
export type Distribution = { bounds: readonly number[]; counts: readonly number[]; count: number; sum: number; min: number; max: number; success: number; failure: number; sampleRate: number }

export * from './registry.ts'
export * from './mock.ts'
