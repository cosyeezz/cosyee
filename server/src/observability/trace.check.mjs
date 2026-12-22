import assert from 'node:assert/strict'
import {createPipeline} from './pipeline.ts'
import {createTrace,linkTrace} from './trace-fixture.mjs'
import {stream} from './bench-fixtures.mjs'
assert(globalThis.observationGuard && process.permission)
const fixture={history:3,concurrency:2,scenario:'foreground-tools'}
const trace=createTrace()
const pipeline=createPipeline({timing:trace.timing,batchSize:4})
try {
  const plain=(await stream(fixture,2,null,false,0))()
  const result=(await stream({...fixture,trace},2,pipeline,false,0))()
  await pipeline.flush()
  assert.equal(result.checksum,plain.checksum)
  assert.equal(result.accepted,18)
  assert.equal(pipeline.stats().confirmed,18)
  const report=linkTrace(trace)
  assert.equal(report.unmapped,0)
  assert.equal(report.invalid,0)
  assert.equal(report.requests.length,2)
  for(const row of report.requests){
    assert.equal(row.ticks.length,8)
    assert(row.start<=row.scanStart && row.scanEnd<=row.first && row.first<=row.end)
    assert(row.batches.length>0)
  }
  for(const batch of report.timing.batches){
    assert(batch.send<=batch.posted && batch.posted<=batch.ack)
    assert.equal(batch.worker.length,5)
    assert.deepEqual(batch.worker,[...batch.worker].sort((a,b)=>a-b))
  }
  assert(!JSON.stringify(report).includes('traceId'))
  trace.timing.size=0
  assert.equal(linkTrace(trace).unmapped,18)
}finally{await pipeline.close()}

// Two overlapping logical batches must not re-apply the previous in-memory total.
const disk=createPipeline({storage:'temporary',batchSize:2})
try {
  const at=Date.now()
  for(const value of [2,3,5]){
    assert(disk.tryRecord({kind:'metric',name:'experience.gap',value,at}))
    await disk.flush()
  }
  const page=await disk.snapshot({view:'windows'})
  assert.equal(page.stats.storage,'temporary')
  assert.equal(page.stats.committedInputs,3)
  assert.equal(page.windows.length,4)
  for(const w of page.windows){assert.equal(w.count,3);assert.equal(w.sum,10)}
}finally{await disk.close()}
