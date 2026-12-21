import { projectObservation, registry, storageCoverage } from '../../../shared/src/observability/v1/index.ts'
import type { MetricsSink, MetricsSource } from '../../../shared/src/observability/v1/index.ts'

export interface StorageBuffer {
  readonly dropped: number
  pull(limit: number): readonly { name: string; value: number; ids: Record<string, string> }[]
}
const owners = new WeakMap<StorageBuffer, StorageSource>()
let generation = 0

// Register only application buffers. Storage v1 has neither role nor emission timestamp:
// 'at' is pull time. Never subscribe the observability store's own buffer.
export function storageSource(buffer: StorageBuffer, now: () => number = Date.now): StorageSource {
  let source = owners.get(buffer)
  if (!source) {
    source = new StorageSource(buffer, now)
    owners.set(buffer, source)
  }
  return source
}

class StorageSource implements MetricsSource {
  readonly generation = ++generation
  #buffer: StorageBuffer
  #now: () => number
  #sinks = new Set<MetricsSink>()
  #busy = false
  #previous = 0
  constructor(buffer: StorageBuffer, now: () => number) {
    this.#buffer = buffer
    this.#now = now
  }
  subscribe(sink: MetricsSink) {
    if (this.#sinks.has(sink)) throw Error('duplicate subscription')
    if (this.#sinks.size >= 8) throw Error('subscriber limit')
    this.#sinks.add(sink)
    let live = true
    return () => {
      if (live) this.#sinks.delete(sink)
      live = false
    }
  }
  drain(limit = 128) {
    const report = { generation: this.generation, pulled: 0, sourceDropped: 0, unsupported: 0, invalid: 0, deliveryDropped: 0, failed: false }
    if (this.#busy || !this.#sinks.size || !Number.isSafeInteger(limit) || limit <= 0) return report
    this.#busy = true
    try {
      const at = this.#now()
      const cumulative = this.#buffer.dropped
      if (!Number.isFinite(at) || at < 0 || !Number.isSafeInteger(cumulative) || cumulative < this.#previous) {
        report.failed = true
        return report
      }
      // Includes invalid names/IDs and overflow; cannot distinguish them in frozen v1.
      report.sourceDropped = cumulative - this.#previous
      this.#previous = cumulative
      const sinks = [...this.#sinks]
      const batch = this.#buffer.pull(Math.min(limit, 128))
      report.pulled = batch.length
      for (const sample of batch) {
        const name = sample.name
        if (!Object.hasOwn(storageCoverage, name) || storageCoverage[name as keyof typeof storageCoverage] !== 'emitted') {
          report.unsupported++
          continue
        }
        const key = `storage.${name}`
        const record = projectObservation({ kind: 'metric', name: key, value: sample.value, at, source: 'storage',
          ids: { ...sample.ids, generationId: String(this.generation) }, unit: registry[key]!.unit })
        if (!record) { report.invalid++; continue }
        Object.freeze(record.ids)
        Object.freeze(record)
        for (const sink of sinks) {
          try {
            if (!this.#sinks.has(sink) || sink.tryRecord(record) !== true) report.deliveryDropped++
          } catch { report.deliveryDropped++ }
        }
      }
    } catch { report.failed = true } finally { this.#busy = false }
    return report
  }
}
