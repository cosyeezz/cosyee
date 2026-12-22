import { it } from 'vitest'
import type { Observation, TraceEnvelope } from '../../../shared/src/observability/v1/index.ts'
import assert from 'node:assert/strict'
import { noop, MockSink, validateObservation, projectObservation, registry, moduleExamples, simulateChain, storageCoverage } from '../../../shared/src/observability/v1/index.ts'
import { storageSource } from './storage.ts'
class Metrics {
  dropped = 0
  queue: {name:string;value:number;ids:Record<string,string>}[] = []
  constructor(private capacity = 0) {}
  tryEmit(name:string, value:number, ids = {}) {
    if (!this.capacity) return
    if (!Object.hasOwn(storageCoverage, name) || this.queue.length >= this.capacity) this.dropped++
    else this.queue.push({ name, value, ids })
  }
  pull(limit:number) { return this.queue.splice(0, limit) }
}

it('契约与单消费者', () => {
  let touched = false
  assert.equal(noop.tryRecord({ kind:'metric', at:0, get name() { touched = true; return 'storage.read' } }), false)
  assert.equal(touched, false)
  const metric: Observation = { kind: 'metric', name: 'storage.read', at: 0, value: 8 }
  assert.ok(validateObservation(metric))
  assert.ok(validateObservation({ kind:'span', name:'session.switch', durationMs:2, at:0 }))
  assert.equal(validateObservation({ kind:'log', name:'runtime.log', at:0, ids:{referenceId:'ref'} }), false)
  assert.equal(validateObservation({ kind:'event', name:'driver.exit', at:0 }), false)
  for (const change of [{ labels: { sessionId: 'abc' } }, { labels: { platform: 'abc' } }, { ids: { command: 'x' } }, { value: NaN }, { value: undefined }, { kind: 'log' }, { name: 'toString' }, { unit: 'bytes' }, { status: 'private' }]) {
    assert.equal(validateObservation({ ...metric, ...change }), false)
  }
  const frame = { ...metric, name:'experience.visibleFrame' }
  const group = { platform:'desktop', precision:'estimated', visibility:'visible', approval:'none', playback:'live' }
  assert.equal(JSON.stringify(projectObservation({ ...frame, labels:group })!.labels),
    JSON.stringify(projectObservation({ ...frame, labels:Object.fromEntries(Object.entries(group).reverse()) })!.labels))
  assert.deepEqual(projectObservation({ ...frame, labels:{} }), projectObservation(frame))
  assert.equal(validateObservation({ ...frame, labels:{platform:'my-machine'} }),false)
  assert.equal(validateObservation({ ...frame, labels:{sessionId:'s'} }),false)
  assert.equal(validateObservation({ ...frame, ids:{sessionId:'s'.repeat(129)} }),false)
  assert.equal(validateObservation({ ...frame, ids:{sessionId:'s'} }),true)
  const mock = new MockSink({ capacity: 1, now: () => 42, faults: ['drop', 'throw'] })
  assert.equal(mock.tryRecord(metric), false)
  assert.equal(mock.tryRecord(metric), false)
  const rich = { ...metric, payload: 'excluded' }
  assert.ok(mock.tryRecord(rich))
  assert.equal(mock.tryRecord(metric), false)
  assert.equal(mock.dropped, 3)
  assert.deepEqual(mock.pull(), [metric])
  assert.equal(mock.now(), 42)
  for (const record of moduleExamples()) {
    assert.ok(registry[record.name])
    assert.ok(validateObservation(record), record.name)
  }
  for (const suffix of ['accepted','cancel','switchInteractive','longTask','history','terminated','approvalResume','toolResult','scroll','firstOutput','cancelAccepted']) {
    const name = `experience.${suffix}`
    assert.equal(registry[name].aggregation, 'histogram')
    assert.ok(validateObservation({ kind:'metric', name, at:0, unit:'ms', value:2 }))
  }
  for (const name of ['driver.exit', 'runtime.heartbeat']) assert.ok(validateObservation({ kind:'event', name, at:0, status:'error' }))
  const disk = { kind:'metric', name:'resource.diskFreePercent', at:0, value:1, unit:'percent' }
  assert.equal(registry[disk.name].aggregation, 'gauge')
  assert.ok(validateObservation(disk))
  assert.equal(validateObservation({ ...disk, value:101 }), false)
  const chain = new MockSink()
  simulateChain(chain, 100)
  const records = chain.pull() as (Observation & {context?:TraceEnvelope})[]
  assert.ok(records.length >= 10)
  assert.equal(chain.dropped, 0)
  const retry = records.find(r => r.context?.attempt === 2)
  assert.ok(retry?.context?.links?.[0])
  assert.ok(retry.context.links[0].spanId)
  assert.equal(retry.context.clockDomain, 'server')
  assert.equal(validateObservation({ ...retry, context: { ...retry.context, traceId:'other' } }), false)
  assert.equal(validateObservation({ ...retry, context: { ...retry.context, attempt:0 } }), false)
  assert.equal(simulateChain({ tryRecord(){ throw Error('offline') } }).dropped, records.length)
  assert.equal(validateObservation({ ...retry, context: { ...retry.context, links: Array(9).fill({}) } }), false)
  assert.equal(new Set(records.map(r => r.ids!.traceId)).size, 1)
  assert.equal(Object.values(storageCoverage).filter(c => c === 'emitted').length, 8)
  assert.equal(Object.keys(storageCoverage).length, 20)
  for (const [name, coverage] of Object.entries(storageCoverage)) {
    assert.equal(validateObservation({ ...metric, name:'storage.'+name }), coverage==='emitted')
  }
  assert.equal(registry['storage.lock'].aggregation,'counter')
  assert.equal(registry['storage.queueDepth'].aggregation,'gauge')
  const buffer = new Metrics(2)
  const source = storageSource(buffer, () => 77)
  assert.equal(storageSource(buffer), source)
  buffer.tryEmit('queueWait', 7, { sessionId: 's' })
  buffer.tryEmit('write', 4)
  buffer.tryEmit('read', 6)
  buffer.tryEmit('lookup', 1)
  assert.equal(source.drain().pulled, 0)
  const receiver = new MockSink()
  const off = source.subscribe(receiver)
  assert.throws(() => source.subscribe(receiver))
  const stop = source.subscribe({ tryRecord() { throw Error('offline') } })
  const first = source.drain(1)
  assert.equal(first.pulled, 1)
  assert.equal(first.sourceDropped, 2)
  assert.equal(first.deliveryDropped, 1)
  stop()
  assert.equal(source.drain().sourceDropped, 0)
  assert.deepEqual(receiver.pull().map(r => [r.name, r.at, r.ids!.sessionId]), [['storage.queueWait', 77, 's'], ['storage.write', 77, undefined]])
  buffer.tryEmit('wal', 1)
  assert.equal(source.drain().unsupported, 1)
  off()
  assert.notEqual(storageSource(new Metrics()).generation, source.generation)
  const full = new Metrics(160)
  for (let i=0; i<160; i++) full.tryEmit('lock',1)
  const bounded = storageSource(full)
  let calls = 0
  bounded.subscribe({ tryRecord(r) {
    calls++
    assert.ok(Object.isFrozen(r.ids))
    assert.equal(bounded.drain().pulled,0)
    return true
  } })
  bounded.subscribe(noop)
  const report = bounded.drain(999)
  assert.equal(report.pulled,128)
  assert.equal(report.deliveryDropped,128)
  assert.equal(calls,128)
  assert.equal(bounded.drain().pulled,32)
  const failed = storageSource({ dropped:0, pull(){throw Error('failed')} })
  failed.subscribe(noop)
  assert.equal(failed.drain().failed,true)
})
