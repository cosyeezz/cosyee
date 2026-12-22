import { it } from 'vitest'
import type { Observation, TraceEnvelope } from '../../../shared/src/observability/v1/index.ts'
import assert from 'node:assert/strict'
import { createPipeline } from './pipeline.ts'
import { metric, scenario } from './pipeline.fixture.ts'

// 同一批及其重放必须落到相同的十秒窗口。
const spanTime = Date.now()
function largeSpan(i:number):Observation{
  const keys='machine instance session operation turn request task message trace span parentSpan worker chunk version reference generation'.split(' ')
  const ids=Object.fromEntries(keys.map(k=>[k+'Id',(k+i).padEnd(128,'x')]))
  const {traceId,spanId,parentSpanId}=ids
  const context={traceId,spanId,parentSpanId,clockDomain:traceId,sequence:Number.MAX_SAFE_INTEGER,attempt:Number.MAX_SAFE_INTEGER,
    links:Array.from({length:8},()=>({traceId,spanId}))}
  const labels={platform:['desktop','mobile','web'][i%3],visibility:['visible','hidden'][Math.floor(i/3)%2],
    playback:['replay','live'][Math.floor(i/6)%2],approval:['waiting','none'][Math.floor(i/12)%2],precision:['estimated','derived','measured'][Math.floor(i/24)%3]}
  return {kind:'span',name:['delegate.execute','context.compress','runtime.process','session.create'][Math.floor(i/72)],at:spanTime,ids,context,labels,status:'ok',durationMs:501}
}

it.each([256,128,117])('大记录分批 %i', async batchSize => {
  await scenario({storage:'temporary',batchSize},async p=>{
    for(let pass=1;pass<=2;pass++){
      for(let i=0;i<batchSize;i++)assert(p.tryRecord(largeSpan(i)))
      await p.flush()
      const s=p.stats()
      assert.equal(s.storage,'temporary')
      assert.equal(s.priorityConfirmed,pass*batchSize)
      assert.equal(s.memoryProcessed,s.confirmed)
      assert.equal(s.committedInputs,s.confirmed)
      assert.equal(s.persistenceUnconfirmed,0)
      assert.equal(s.persistenceHealth,'healthy')
      assert.equal(s.committedDetails,s.confirmed)
      assert(s.maxRequestBytes<=2097152)
      if(batchSize===117){assert(s.maxRequestBytes>2050000);assert.equal(s.writeSplits,0)}
      else assert(s.writeSplits>=pass)
      for(const view of ['windows','records'] as const){
        const seen=new Set()
        let cursor:number|null=0,n=0
        do{
          const page:Awaited<ReturnType<typeof p.snapshot>>=await p.snapshot({view,cursor,limit:50})
          n+=page[view].length
          if(view==='windows'){
            for(const row of page.windows){assert.equal(row.count,pass);assert.equal(row.sum,501*pass)}
          }else for(const row of page.records){
            seen.add(row.ids!.spanId)
            assert.equal((row.context as TraceEnvelope).links?.length,8)
          }
          cursor=page.nextCursor
        }while(cursor!==null)
        assert.equal(n,batchSize*(view==='windows'?4:pass))
        if(view==='records')assert.equal(seen.size,batchSize)
      }
      assert.equal(p.stats().storageFailures,0)
    }
  })
}, 30000)

it('重叠窗口', async () => {
  await scenario({storage:'temporary'},async p=>{
    for(let i=0;i<256;i++){
      const span=largeSpan(i)
      span.labels=largeSpan(0).labels;span.name='session.create'
      assert(p.tryRecord(span))
    }
    const page=await p.snapshot({view:'windows'})
    assert(page.stats.writeSplits>0)
    assert.equal(page.stats.storage,'temporary')
    assert.equal(page.stats.committedDetails,256)
    assert.equal(page.windows.length,4)
    for(const row of page.windows){assert.equal(row.count,256);assert.equal(row.sum,501*256)}
  })
})

it('压力跳写', async () => {
  const at=Date.now()
  const ordinary:Observation={kind:'event',name:'runtime.start',at,status:'started'}
  let initialBytes=0
  await scenario({storage:'temporary'},async p=>{
    assert(p.tryRecord(ordinary));await p.flush()
    initialBytes=p.stats().diskBytes
    assert(initialBytes>0)
  })
  // Calibrate against the guarded DB's schema footprint, never fill a real disk.
  await scenario({storage:'temporary',diskBytes:Math.ceil(initialBytes/.97)},async p=>{
    assert(p.tryRecord(ordinary));assert(p.tryRecord(largeSpan(1)))
    const page=await p.snapshot({view:'records'})
    assert.equal(page.stats.pressure,'stop-normal')
    assert.equal(page.stats.skippedWrites,1)
    assert.equal(page.stats.persistenceUnconfirmed,1)
    assert.equal(page.stats.persistenceHealth,'partial')
    assert.equal(page.stats.committedDetails,1)
    assert.equal(page.records[0].ids!.spanId,largeSpan(1).ids!.spanId)
    assert.equal(page.records.length,1)
  })
})

it('部分提交', async () => {
  await scenario({storage:'temporary',faults:{failWriteAt:2}},async p=>{
    for(let i=0;i<256;i++)assert(p.tryRecord(largeSpan(i%128)))
    const page=await p.snapshot()
    assert.equal(page.stats.storageFailures,1)
    assert.equal(page.stats.confirmed,256)
    assert.equal(page.stats.committedDetails,64)
    assert.equal(page.stats.committedInputs,64)
    assert.equal(page.stats.persistenceUnconfirmed,192)
    assert.equal(page.stats.persistenceHealth,'degraded')
    assert.equal(page.stats.writeTransactions,1)
    assert.equal(page.series.length,50)
    assert(page.series.every(row=>row.count===2))
    assert(p.tryRecord(largeSpan(0)))
    await p.flush()
    assert.equal(p.stats().committedInputs,64)
    assert.equal(p.stats().memoryProcessed,257)
    assert.equal(p.stats().persistenceUnconfirmed,193)
    assert.equal(p.stats().persistenceHealth,'degraded')
  })
})

it('两次重启', async () => {
  await scenario({storage:'temporary',faults:{crashes:2}},async p=>{
    for(let i=1;i<=3;i++){
      assert(p.tryRecord(largeSpan(i)));await p.flush()
      assert.equal(p.stats().priorityLost,Math.min(i,2))
    }
    assert.equal(p.stats().priorityConfirmed,1)
    assert.equal(p.stats().committedDetails,1)
    assert.equal((await p.snapshot({view:'records'})).records.length,1)
  })
})

it('事件与指标', async () => {
  const at=Date.now()
  await scenario({storage:'temporary'},async p=>{
    const event:Observation={kind:'event',name:'runtime.start',at,status:'started'}
    assert(p.tryRecord(event))
    for(const value of [1,100]){assert(p.tryRecord(metric(value)));await p.flush()}
    const page=await p.snapshot({view:'windows',windowMs:10000})
    assert.equal(page.stats.storage,'temporary')
    assert(page.stats.diskBytes>0)
    assert.equal(page.windows[0].count,2)
    assert.deepEqual((await p.snapshot({view:'records'})).records,[event])
    const span:Observation={kind:'span',name:'tool.execute',at,durationMs:501,ids:{traceId:'t0',spanId:'s1'}}
    assert(p.tryRecord(span))
    await p.flush()
    assert.equal(p.stats().sampledOut,0)
    assert.equal(p.stats().storage,'temporary')
  })
})

it('压力下批增量', async () => {
  const at=Date.now(), record:Observation={kind:'metric',name:'experience.gap',value:3,at}
  // Disk must receive only batch deltas, including when ordinary writes are skipped.
  let initialBytes:number|undefined
  for(const pressure of [0,97]){
    const disk=createPipeline({storage:'temporary',batchSize:128,...(pressure?{diskBytes:Math.ceil(initialBytes!/.97)}:{})})
    try{
      for(const value of [2,3]){
        assert(disk.tryRecord({...record,value}));assert(disk.tryRecord({...record,value:501}))
        if(!pressure){await disk.flush();initialBytes??=disk.stats().diskBytes;assert(initialBytes>0)}
      }
      const page=await disk.snapshot({view:'windows'})
      assert.equal(page.stats.storage,'temporary');assert.equal(page.stats.memoryProcessed,4)
      if(pressure)assert.equal(page.stats.pressure,'stop-normal')
      assert.equal(page.stats.committedInputs,pressure?2:4);assert.equal(page.windows.length,4)
      for(const row of page.windows){assert.equal(row.count,pressure?2:4);assert.equal(row.sum,pressure?1002:1007)}
    }finally{await disk.close()}
  }
})

it('跨批增量', async () => {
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
})

it('崩溃后恢复', async () => {
    const p=createPipeline({storage:'temporary',capacity:4,batchSize:1,timeoutMs:10_000,faults:{crashes:1}})
    try{
      assert(p.tryRecord(metric(50)))
      await p.flush()
      const crash=p.stats()
      assert.equal(crash.restarts,1)
      assert.equal(crash.lost,1)
      const fresh:Observation={status:'ok',kind:'event',name:'runtime.heartbeat',at:Date.now()}
      assert(p.tryRecord(fresh))
      const {records,stats}=await p.snapshot({view:'records',limit:1})
      assert.equal(stats.workers,2)
      assert.equal(stats.restarts,1)
      assert.equal(stats.dropped,1)
      assert.equal(stats.confirmed,1)
      assert.equal(stats.committedInputs,1)
      assert.equal(stats.persistenceHealth,'healthy')
      assert.equal(records[0]?.at,fresh.at)
    }finally{await p.close()}
})

it('离线采集', async () => {
  await scenario({storage:'temporary',capacity:64},async local=>{
    for(const samples of [1,2]){
      if(samples===2)assert(local.tryRecord({kind:'event',name:'network.reconnect',status:'timeout',at:Date.now()}))
      assert(local.tryRecord(metric(50)))
      const {series,stats}=await local.snapshot({name:'experience.gap'})
      assert.equal(stats.restarts,0)
      assert.equal(stats.dropped,0)
      assert.equal(stats.futureRejected,0)
      assert.equal(stats.pending,0)
      assert.equal(stats.confirmed,stats.accepted)
      assert.equal(stats.committedInputs,stats.accepted)
      assert.equal(stats.persistenceHealth,'healthy')
      assert.equal(series[0]?.count,samples)
    }
  })
})

it.each([true,false])('优先明细和写入失败 %s', async write => {
  await scenario({storage:'temporary',faults:{write}},async p=>{
    assert(p.tryRecord(largeSpan(0)))
    assert(p.tryRecord({...largeSpan(1),durationMs:1,status:'failed'}))
    await p.flush()
    const s=p.stats()
    assert.equal(s.storage,write?'memory':'temporary')
    assert.equal(s.storageFailures,write?1:0)
    assert.equal(s.committedInputs,write?0:s.confirmed)
    if(!write){
      assert(s.committedPriorityDetails>=2-s.priorityRejected-s.priorityLost)
      assert((await p.snapshot({view:'windows'})).windows.length>0)
    }
  })
})
