import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { it } from 'vitest'
import type { MetricsSink, Observation } from '../../../shared/src/observability/v1/index.ts'
import { createPipeline } from './pipeline.ts'
import { createTrace, linkTrace } from './trace.fixture.ts'

// 两条交错的流：每条一次切换和八个内容块。关联用接收序号，不记录业务标识。
async function stream(sink?: MetricsSink, trace?: ReturnType<typeof createTrace>) {
  let accepted = 0, attempts = 0
  async function interaction(id:number) {
    const slot = trace?.slots[id]
    function emit(record:Observation) {
      if (!sink || !slot) return
      const start = performance.now()
      attempts++
      assert(sink.tryRecord(record))
      const end = performance.now()
      slot.ordinals.set([++accepted, start, end], slot.used)
      slot.used += 3
      slot.recordMs += end - start
    }
    if (slot) slot.start = slot.scanStart = performance.now()
    let state = id, text = ''
    for (const item of [0,31,62]) state += item
    if (slot) slot.scanEnd = performance.now()
    emit({kind:'span', name:'session.switch', at:Date.now(), durationMs:id ? 1 : 501,
      status:id ? 'failed' : 'ok', ids:{traceId:`t${id}`, spanId:`s${id}`}})
    for (let seq=0; seq<8; seq++) {
      const queued = performance.now()
      await setImmediate()
      const now = performance.now()
      if (slot) {
        slot.ticks.set([queued,now], slot.tickCount)
        slot.tickCount += 2
      }
      text += String(state + seq)
      emit({kind:'metric', name:seq ? 'experience.gap' : 'experience.firstBody', at:Date.now(), value:1})
      for (let tool=0; tool<8; tool++) state = Math.imul(state ^ tool,31) >>> 0
    }
    if (slot) slot.end = performance.now()
    return text.length + state
  }
  const results = await Promise.all([interaction(0), interaction(1)])
  if (trace) trace.size = results.length
  return {accepted, attempts, checksum:(results[0]+results[1]) >>> 0}
}

it('追踪关联', async () => {
  const trace = createTrace(2)
  const pipeline = createPipeline({timing:trace.timing,batchSize:4})
  try {
    const plain = await stream()
    const result = await stream(pipeline, trace)
    await pipeline.flush()
    assert.equal(result.checksum,plain.checksum)
    assert.equal(plain.attempts,0)
    assert.equal(result.accepted,18)
    const s = pipeline.stats()
    assert.equal(s.confirmed,18)
    assert.equal(s.overflow,s.capacityRejected+s.reserveRejected+s.byteRejected)
    assert.equal(s.reserveRejected,s.reserveBothInFlight+s.reserveSlotAvailable)
    assert.equal(result.attempts-result.accepted,s.overflow+s.filtered+s.invalid)
    assert.equal(s.priorityConfirmed+s.priorityLost,s.priorityAccepted)
    assert.equal(s.priorityAccepted+s.priorityRejected,2)
    assert.equal(s.memoryProcessed,s.confirmed)
    assert(s.priorityRejected<=s.overflow)
    assert.equal(s.pending+s.invalid+s.restarts,0)
    assert((await pipeline.snapshot()).series.length>0)
    assert.equal(s.dropped,result.attempts-result.accepted+s.lost)
    assert.equal(s.confirmed+s.lost,result.accepted)
    const report = linkTrace(trace)
    assert.equal(report.unmapped,0)
    assert.equal(report.invalid,0)
    assert.equal(report.requests.length,2)
    for (const row of report.requests) {
      assert.equal(row.ticks.length,8)
      assert(row.start<=row.scanStart && row.scanEnd<=row.first && row.first<=row.end)
      assert(row.batches.length>0)
    }
    for (const batch of report.timing.batches) {
      assert(batch.send<=batch.posted && batch.posted<=batch.ack)
      assert.equal(batch.worker.length,5)
      assert.deepEqual(batch.worker,[...batch.worker].sort((a,b)=>a-b))
    }
    assert(!JSON.stringify(report).includes('traceId'))
    trace.timing.size=0
    assert.equal(linkTrace(trace).unmapped,18)
  } finally { await pipeline.close() }
})
