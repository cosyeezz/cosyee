import assert from 'node:assert/strict'
import {setTimeout as sleep} from 'node:timers/promises'
import {createPipeline} from './pipeline.ts'

assert(process.permission && globalThis.observationGuard && globalThis.observationGuard===process.env.TEMP,
  'use run.cjs longsoak.test.mjs')
const minute=60_000, duration=24*60*minute, interval=5000
const metric=()=>({kind:'metric',name:'experience.gap',value:50,at:Date.now()})
const local=createPipeline({storage:'temporary',capacity:64})
const start=performance.now(), initialRss=process.memoryUsage.rss()
let baselineDisk, previousDisk, samples=0, missedTicks=0, recovery, probeError

// A separate worker and temporary store: only the first batch should be lost.
async function probeRestart(){
  const p=createPipeline({storage:'temporary',capacity:4,batchSize:1,timeoutMs:10_000,faults:{crashes:1}})
  try{
    assert(p.tryRecord(metric()))
    await p.flush()
    const crash=p.stats()
    assert.equal(crash.restarts,1)
    assert.equal(crash.lost,1)
    const fresh={kind:'event',name:'runtime.heartbeat',at:Date.now()}
    assert(p.tryRecord(fresh))
    const {records,stats}=await p.snapshot({view:'records',limit:1})
    console.log(JSON.stringify({type:'restart',at:new Date(),crash,stats}))
    assert.equal(stats.workers,2)
    assert.equal(stats.restarts,1)
    assert.equal(stats.dropped,1)
    assert.equal(stats.confirmed,1)
    assert.equal(stats.committedInputs,1)
    assert.equal(stats.persistenceHealth,'healthy')
    assert.equal(records[0]?.at,fresh.at)
  }finally{await p.close()}
}

async function checkpoint(type,elapsed){
  const queue=local.stats()
  const {series,stats}=await local.snapshot({name:'experience.gap'})
  const rssBytes=process.memoryUsage.rss()
  baselineDisk??=stats.diskBytes
  previousDisk??=stats.diskBytes
  console.log(JSON.stringify({type,at:new Date(),elapsedMs:Math.round(elapsed),samples,missedTicks,
    rssBytes,rssGrowthBytes:rssBytes-initialRss,simulatedOffline:type!=='start',
    queue:{pending:queue.pending,bytes:queue.bytes,inFlight:queue.inFlight},
    diskGrowthBytes:stats.diskBytes-baselineDisk,diskDeltaBytes:stats.diskBytes-previousDisk,...stats}))
  previousDisk=stats.diskBytes
  assert.equal(stats.restarts,0)
  assert.equal(stats.dropped,0)
  assert.equal(stats.futureRejected,0)
  assert.equal(stats.pending,0)
  assert.equal(stats.confirmed,stats.accepted)
  assert.equal(stats.committedInputs,stats.accepted)
  assert.equal(stats.persistenceHealth,'healthy')
  assert.equal(series[0]?.count,samples)
  assert.equal(missedTicks,0,'local sampling stalled')
  if(probeError)throw probeError
}

try{
  // Only synthetic link state changes. The guard blocks real networking throughout.
  assert(local.tryRecord(metric()))
  samples++
  await checkpoint('start',0)
  assert(local.tryRecord({kind:'event',name:'network.reconnect',status:'timeout',at:Date.now()}))
  let next=interval, report=minute
  while(true){
    await sleep(Math.max(0,next-(performance.now()-start)))
    const elapsed=performance.now()-start
    if(elapsed<next)continue
    const skipped=Math.floor((elapsed-next)/interval)
    missedTicks+=skipped
    next+=(skipped+1)*interval // Never replay a backlog in a burst.
    assert(local.tryRecord(metric()))
    samples++
    if(elapsed>=report){
      await checkpoint(elapsed>=duration?'finish':'minute',elapsed)
      if(elapsed>=duration)break
      report+=minute
      if(!recovery)recovery=probeRestart().catch(error=>{probeError=error})
    }
  }
  assert(recovery)
}finally{
  await Promise.all([local.close(),recovery])
}
