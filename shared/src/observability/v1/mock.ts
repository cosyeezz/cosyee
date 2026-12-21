import type { MetricsSink, Observation, TraceEnvelope } from './index.ts'
import { projectObservation, registry } from './registry.ts'

type Fault = 'drop' | 'throw' | 'pass'
export class MockSink implements MetricsSink {
  readonly now: () => number
  dropped = 0
  #capacity: number
  #records: Observation[] = []
  #faults: readonly Fault[]
  #step = 0
  constructor({ capacity = 128, now = () => 0, faults = [] }: { capacity?: number; now?: () => number; faults?: readonly Fault[] } = {}) {
    this.#capacity = Number.isSafeInteger(capacity) ? Math.max(0, Math.min(4096, capacity)) : 0
    this.#faults = faults.slice(0, 4096)
    this.now = now
  }
  tryRecord(record: Observation): boolean {
    try {
      const fault = this.#faults[this.#step++]
      if (fault === 'throw') throw Error('scripted fault')
      if (fault !== 'drop' && this.#records.length < this.#capacity) {
        const safe = projectObservation(record)
        if (safe) { this.#records.push(safe); return true }
      }
    } catch { /* synchronous failure stays local */ }
    this.dropped++
    return false
  }
  pull(limit = this.#capacity) {
    return this.#records.splice(0, Number.isSafeInteger(limit) && limit > 0 ? limit : 0)
  }
}

// Synthetic identities only. No prompt content, tool data, Usage amounts or log text.
function example(name: string, at: number, i: number): Observation {
  const { kind, source, unit } = registry[name]!
  const ids: Record<string, string> = { machineId: 'node', instanceId: 'instance', sessionId: 'session',
    operationId: 'operation', turnId: 'turn', traceId: 'trace', requestId: 'request' }
  if (source === 'delegate') ids.taskId = 'task'
  if (source === 'mailbox') ids.messageId = 'message'
  if (name === 'prompt.version') ids.versionId = 'v1'
  if (kind === 'log') ids.referenceId = 'ref'
  const record: Observation = { kind, name, at, ids, source, unit }
  if (kind === 'span') {
    ids.spanId = `span${i}`
    record.context = { traceId: ids.traceId!, spanId: ids.spanId, clockDomain: 'server', attempt: 1 } satisfies TraceEnvelope
    record.durationMs = 1
  }
  if (kind === 'metric') record.value = 1
  if (kind === 'event') record.status = name === 'session.conflict' ? 'conflict' : name === 'usage.missingPrice' ? 'missing' : 'ok'
  if (name === 'experience.visibleFrame') record.labels = { precision: 'estimated' }
  return record
}
export function moduleExamples(start = 0): Observation[] {
  return Object.values(registry).filter(spec => spec.coverage === 'simulation').map(({ name }, i) => example(name, start + i, i))
}

// Relative fixture times are aligned by construction, not evidence of real clock sync.
export function simulateChain(sink: MetricsSink, start = 0) {
  const steps = ['client.send', 'runtime.accept', 'driver.firstResponse', 'driver.thinking', 'cli.output',
    'driver.receive', 'driver.body', 'runtime.process', 'push.queue', 'push.queue', 'client.receive',
    'client.render', 'client.commit', 'client.visible', 'experience.visibleFrame']
  let accepted = 0
  for (const [i, name] of steps.entries()) {
    const record = example(name, start + i, i)
    if (i >= 4) record.ids!.chunkId = '1'
    if (name === 'experience.visibleFrame') record.value = i - 1
    if (name === 'client.render') (record.context as TraceEnvelope).clockDomain = 'web'
    if (name === 'push.queue') {
      const context = record.context as TraceEnvelope
      if (i === 8) record.status = 'error'
      else {
        context.attempt = 2
        context.links = [{ traceId: context.traceId, spanId: `span${i - 1}` }]
      }
    }
    try { if (sink.tryRecord(record)) accepted++ } catch { /* simulated producer continues */ }
  }
  return { accepted, dropped: steps.length - accepted }
}
