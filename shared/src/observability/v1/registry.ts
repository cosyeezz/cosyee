import type { Observation, TraceEnvelope } from './index.ts'

// Frozen Storage v1: accepted by Metrics.tryEmit does not imply emitted by Store.send.
export const storageCoverage = Object.freeze({
  queueWait: 'emitted', read: 'emitted', write: 'emitted', transaction: 'emitted',
  checkpoint: 'emitted', queueDepth: 'emitted', lock: 'emitted', rejected: 'emitted',
  oldestWaitMs: 'declared', throughput: 'declared', retry: 'declared', wal: 'declared',
  fileBytes: 'declared', freeBytes: 'declared', cache: 'declared', task: 'declared',
  recovery: 'declared', worker: 'declared', eventLoopDelayMs: 'declared', eventLoopUtilization: 'declared',
} as const)

const dimensions = Object.freeze({
  platform: Object.freeze(['desktop', 'web', 'mobile']), visibility: Object.freeze(['visible', 'hidden']),
  playback: Object.freeze(['live', 'replay']), approval: Object.freeze(['waiting', 'none']),
  precision: Object.freeze(['measured', 'estimated', 'derived']),
})
const dimensionOrder = Object.keys(dimensions)
const none = Object.freeze({})
type Domains = Readonly<Record<string, readonly string[]>>
export type Registration = Readonly<{
  version: 1; name: string; owner: string; kind: Observation['kind']; source: string
  unit: 'ms' | 'count' | 'state' | 'reference' | 'percent'; labels: Domains
  aggregation: 'counter' | 'gauge' | 'histogram' | 'index'; windowMs: number
  permission: 'local-summary' | 'scoped-detail'
  recovery: 'drop-and-count'; coverage: 'emitted' | 'simulation'
}>
const entries: Record<string, Registration> = Object.create(null)
function register(name: string, kind: Observation['kind'], aggregation: Registration['aggregation']) {
  const owner = name.split('.')[0]!
  const storage = owner === 'storage'
  entries[name] = Object.freeze({ version: 1, name, owner, kind, source: owner,
    unit: name === 'resource.diskFreePercent' ? 'percent' : kind === 'event' ? 'state' : kind === 'log' ? 'reference' : aggregation === 'histogram' ? 'ms' : 'count',
    labels: storage || kind === 'log' ? none : dimensions, aggregation,
    windowMs: kind === 'metric' ? 10000 : 0,
    permission: kind === 'metric' ? 'local-summary' : 'scoped-detail', recovery: 'drop-and-count',
    coverage: storage ? 'emitted' : 'simulation' })
}
for (const [name, coverage] of Object.entries(storageCoverage)) {
  if (coverage === 'emitted') register(`storage.${name}`, 'metric', name === 'queueDepth' ? 'gauge' :
    name === 'lock' || name === 'rejected' ? 'counter' : 'histogram')
}
for (const name of ['mailbox.backlog', 'usage.backlog', 'context.budget']) register(name, 'metric', 'gauge')
register('resource.diskFreePercent', 'metric', 'gauge')
register('network.rtt', 'metric', 'histogram')
for (const suffix of ['accepted', 'cancel', 'switchInteractive', 'longTask', 'history', 'terminated', 'approvalResume',
  'toolResult', 'scroll', 'firstOutput', 'cancelAccepted', 'firstBody', 'visibleFrame', 'gap']) {
  register(`experience.${suffix}`, 'metric', 'histogram')
}
for (const name of ['session.create', 'session.switch', 'delegate.queue', 'delegate.execute', 'tool.execute', 'skill.load', 'context.compress', 'usage.persist', 'runtime.process', 'runtime.cancelAccepted', 'push.queue', 'client.render']) register(name, 'span', 'histogram')
for (const name of [
  'driver.exit', 'runtime.heartbeat', 'session.conflict',
  'driver.firstResponse', 'driver.thinking', 'driver.body', 'driver.reconnect', 'driver.receive',
  'mailbox.receipt', 'delegate.cancel', 'delegate.notify', 'tool.register', 'tool.authorize', 'skill.discover',
  'decision.fallback', 'prompt.version', 'context.restore', 'network.reconnect',
  'client.send', 'client.receive', 'client.commit', 'client.visible', 'cli.output',
]) register(name, 'event', 'index')
for (const name of ['runtime.start', 'runtime.stop', 'runtime.accept', 'runtime.terminated', 'usage.missingPrice']) register(name, 'event', 'counter')
register('runtime.log', 'log', 'index')
export const registry: Readonly<Record<string, Registration>> = Object.freeze(entries)

const idKeys = new Set(['machineId', 'instanceId', 'sessionId', 'operationId', 'turnId', 'requestId', 'taskId', 'messageId',
  'traceId', 'spanId', 'parentSpanId', 'workerId', 'chunkId', 'versionId', 'referenceId', 'generationId'])
const statuses = new Set(['ok', 'error', 'cancelled', 'accepted', 'terminated', 'waiting', 'started', 'stopped', 'retry', 'conflict', 'denied', 'missing',
  'failed', 'failure', 'timeout', 'slow', 'warning', 'critical', 'severe', 'urgent', 'rejected'])
export const validId = (s: unknown): s is string => typeof s === 'string' && s.length <= 128 && /^[A-Za-z0-9_-]+$/.test(s)
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
function fields(map: unknown, domains?: Domains) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return
  const proto = Object.getPrototypeOf(map)
  if (proto !== null && proto !== Object.prototype) return
  const result: Record<string, string> = {}
  let count = 0
  for (const key in map) {
    if (++count > 16 || key.length > 32) return
    const value = Object.getOwnPropertyDescriptor(map, key)?.value
    if (!validId(value) || (domains ? !Object.hasOwn(domains, key) || !domains[key]!.includes(value) : !idKeys.has(key))) return
    result[key] = value
  }
  // seriesKey serializes labels: producers must not split a series by insertion order.
  if (domains && count > 1) {
    const canonical: Record<string, string> = {}
    for (const key of dimensionOrder) if (Object.hasOwn(result, key)) canonical[key] = result[key]!
    return canonical
  }
  return result
}

function envelope(raw: unknown, ids: Record<string, string>): TraceEnvelope | undefined {
  if (!raw || typeof raw !== 'object') return
  const { traceId, spanId, parentSpanId, clockDomain, links, attempt, sequence } = raw as TraceEnvelope
  if (traceId !== ids.traceId || spanId !== ids.spanId || !validId(clockDomain)) return
  const context: TraceEnvelope = { traceId, spanId, clockDomain }
  if (parentSpanId !== undefined) {
    if (!validId(parentSpanId) || parentSpanId === spanId || (ids.parentSpanId && ids.parentSpanId !== parentSpanId)) return
    context.parentSpanId = parentSpanId
  }
  if (attempt !== undefined) {
    if (!Number.isSafeInteger(attempt) || attempt < 1) return
    context.attempt = attempt
  }
  if (sequence !== undefined) {
    if (!Number.isSafeInteger(sequence) || sequence < 0) return
    context.sequence = sequence
  }
  if (links !== undefined) {
    if (!Array.isArray(links) || links.length > 8) return
    const clean = []
    for (let i = 0; i < links.length; i++) {
      const { traceId, spanId } = links[i]!
      if (!validId(traceId) || !validId(spanId)) return
      clean.push({ traceId, spanId })
    }
    context.links = clean
  }
  return context
}

// Projection, not a type cast: never retain extensions, mutable producer maps or log text.
export function projectObservation(raw: unknown): Observation | undefined {
  try {
    if (!raw || typeof raw !== 'object') return
    const { name, kind, at, source, unit, status, value, durationMs, labels, ids } = raw as Observation
    if (typeof name !== 'string' || name.length > 64 || !positive(at)) return
    const spec = registry[name]
    if (!spec || kind !== spec.kind || (source !== undefined && source !== spec.source) || (unit !== undefined && unit !== spec.unit)) return
    if (status !== undefined && (typeof status !== 'string' || status.length > 16 || !statuses.has(status))) return
    if (kind === 'metric' ? !positive(value) : value !== undefined) return
    if (kind === 'span' ? !positive(durationMs) : durationMs !== undefined) return
    if (kind === 'event' && !status) return
    if (spec.unit === 'percent' && value! > 100) return
    const result: Observation = { kind, name, at }
    if (labels !== undefined) {
      const clean = fields(labels, spec.labels)
      if (!clean) return
      // 空标签与没有标签是同一条序列。
      if (Object.keys(clean).length) result.labels = clean
    }
    if (ids !== undefined && !(result.ids = fields(ids))) return
    if (kind === 'log' && (!result.ids?.referenceId || source !== spec.source)) return
    if (kind === 'span') {
      // Unlinked duration samples are valid for aggregation only, not a Trace.Span.
      const context = (raw as Observation).context
      if (context !== undefined) {
        if (!result.ids?.traceId || !result.ids.spanId) return
        result.context = envelope(context, result.ids)
        if (!result.context) return
      }
    }
    if (value !== undefined) result.value = value
    if (durationMs !== undefined) result.durationMs = durationMs
    if (status !== undefined) result.status = status
    if (source !== undefined) result.source = source
    if (unit !== undefined) result.unit = unit
    return result
  } catch { return }
}
export function validateObservation(raw: unknown): raw is Observation { return projectObservation(raw) !== undefined }
