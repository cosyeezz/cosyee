import assert from 'node:assert/strict'
import { createPipeline } from './pipeline.ts'
import { accumulate, merge, summarize } from './aggregate.ts'
import { pressure, tiers } from './persistence.ts'

assert(globalThis.observationGuard && process.permission,'use run.cjs pipeline.test.mjs')
const at = Date.now()
const metric = (value, extra = {}) => ({kind:'metric', name:'experience.gap', value, at, ...extra})
const group = list => list.reduce((a, v) => accumulate(a, metric(v)), undefined)
const combined = merge(group([1, 2, 3]), group([100]))
assert.deepEqual(combined, group([1, 2, 3, 100]))
assert.equal(summarize(combined).mean, 26.5)
assert.equal(summarize(combined).p95, 100)
assert.equal(summarize(combined).p50, 2)
assert.throws(() => merge(combined, {...combined, bounds:[1]}))
assert.deepEqual([79,80,95,100].map(n => pressure(n,100)), ['normal','compact','stop-normal','memory'])
assert.equal(tiers.length, 4)

async function scenario(options, run) {
  const p = createPipeline(options)
  try { await run(p) } finally { await p.close() }
  assert.equal(p.tryRecord(metric(1)), false)
  await p.close()
}
await scenario({capacity:10},async p=>{
  for(let i=0;i<8;i++) assert(p.tryRecord(metric(2)))
  assert(!p.tryRecord(metric(999,{name:'usage.backlog'})))
  assert(!p.tryRecord(metric(499)))
  assert(p.tryRecord(metric(500)))
  assert(p.tryRecord(metric(1,{status:'error'})))
  assert(!p.tryRecord(metric(600)))
  await p.flush()
  const s=p.stats()
  assert.equal(s.priorityAccepted,2)
  assert.equal(s.priorityConfirmed,2)
  assert.equal(s.priorityRejected,1)
  assert.equal(s.overflow,3)
  assert.equal((await p.snapshot()).series[0].failed,1)
})
await scenario({maxBytes:1280},async p=>{
  for(let i=0;i<4;i++)assert(p.tryRecord(metric(1)))
  assert(p.tryRecord({kind:'span',name:'tool.execute',at,durationMs:500}))
  assert(!p.tryRecord(metric(1,{status:'error'})))
  assert.equal(p.stats().priorityRejected,1)
})
await scenario({faults:{crashes:1}},async p=>{
  assert(p.tryRecord(metric(999)))
  await p.flush()
  assert.equal(p.stats().priorityLost,1)
  assert.equal(p.stats().priorityConfirmed,0)
})
await scenario({capacity:1000,normalRate:1}, async p=>{
  for(let i=0;i<256;i++)assert(p.tryRecord(metric(1)))
  assert(!p.tryRecord(metric(2000,{name:'usage.backlog'})))
  assert(p.tryRecord(metric(500)))
  assert(p.tryRecord(metric(1,{status:'error'})))
  await p.flush()
  assert.equal(p.stats().filtered,1)
  assert.equal(p.stats().priorityConfirmed,2)
})
await scenario({enabled:false}, async p => {
  assert.equal(p.tryRecord(metric(1)), false)
  assert.equal(p.stats().workers, 0)
})
await scenario({capacity:10, batchSize:2, faults:{delayMs:20}}, async p => {
  for (let i=0;i<8;i++) assert(p.tryRecord(metric(i)))
  assert(!p.tryRecord(metric(9)))
  assert(p.tryRecord(metric(10,{status:'error'})))
  assert(p.tryRecord(metric(11,{status:'error'})))
  assert(!p.tryRecord(metric(12,{status:'error'})))
  await new Promise(r=>setImmediate(r))
  assert.equal(p.stats().inFlight,2)
  assert.equal(p.stats().pending,10)
  await p.flush()
  assert.equal(p.stats().pending,0)
  assert.equal(p.stats().dropped,2)
  const {series:[s]} = await p.snapshot()
  assert.equal(s.count,10)
  assert.equal(s.failed,2)
  assert.equal((await p.snapshot({view:'windows'})).windows.length,4)
})
await scenario({maxBytes:512, seriesLimit:2}, async p=>{
  assert(!p.tryRecord(metric(NaN)))
  assert(!p.tryRecord(metric(1,{labels:{prompt:'secret'}})))
  assert(!p.tryRecord(metric(1,{source:'observability'})))
  assert(!p.tryRecord({get name(){throw Error()}}))
  const r=metric(1,{prompt:'secret',ids:{traceId:'one'}})
  assert(p.tryRecord(r)); r.ids.traceId='two'
  const page=await p.snapshot({view:'records'})
  assert.equal(page.records[0].ids.traceId,'one')
  assert(!JSON.stringify(page).includes('secret'))
  for(let i=0;i<3;i++){p.tryRecord(metric(1,{name:['storage.read','storage.write','network.rtt'][i]}));await p.flush()}
  assert.equal((await p.snapshot()).series.length,2)
  assert(p.stats().evicted>0)
})
await scenario({faults:{crashes:4}},async p=>{
  for(let i=0;i<4;i++) {assert(p.tryRecord(metric(i)));await p.flush()}
  assert.equal(p.stats().restarts,3)
  assert.equal(p.stats().lost,4)
  assert.equal(p.stats().state,'open')
  assert(!p.tryRecord(metric(5)))
})
for(const fault of ['write','full','bad']) await scenario({faults:{[fault]:true}},async p=>{
  assert(p.tryRecord(metric(5)))
  const page=await p.snapshot()
  assert.equal(page.stats.storage,'memory')
  assert.equal(page.stats.storageFailures,1)
  assert.equal(page.series[0].count,1)
})
let active
const batches=[]
await scenario({onBatch(records,seq){
  batches.push({records,seq})
  assert(!active.tryRecord(metric(1)))
  throw Error('diagnostic offline')
}},async p=>{
  active=p
  const labels={platform:'web',visibility:'hidden'}
  const ids={traceId:'trace1',spanId:'span1'}
  const span={kind:'span',name:'session.create',at,labels,ids,status:'ok',durationMs:2}
  for(const r of [span,{kind:'log',source:'runtime',name:'runtime.log',at,ids:{referenceId:'ref'}},
    metric(1,{labels}),metric(2,{labels:{visibility:'hidden',platform:'web'},source:'experience',unit:'ms'})]) assert(p.tryRecord(r))
  const page=await p.snapshot({view:'records',limit:2})
  assert.equal(page.nextCursor,2)
  assert.equal((await p.snapshot({view:'records',cursor:2})).records.length,2)
  assert.equal((await p.snapshot({name:'experience.gap'})).series[0].count,2)
  assert.equal(page.stats.callbackErrors,1)
  assert.equal(page.stats.dropped,1)
  assert.deepEqual(batches[0].records[0],span)
})
await scenario({ringBytes:256},async p=>{
  for(let i=0;i<10000;i++) p.tryRecord(metric(i%500))
  assert(p.stats().bytes<=2*1024**2)
  assert.equal(p.stats().pending,3276)
  await p.flush()
  assert.equal(p.stats().confirmed+p.stats().dropped,10000)
  assert(p.stats().ringBytes<=256)
})
await scenario({},async p=>{
  assert(p.tryRecord(metric(1,{at:at-2*86400000})))
  assert.deepEqual((await p.snapshot({view:'windows'})).windows.map(w=>w.windowMs),[60000,3600000,86400000])
})
function largeSpan(i){
  const keys='machine instance session operation turn request task message trace span parentSpan worker chunk version reference generation'.split(' ')
  const ids=Object.fromEntries(keys.map(k=>[k+'Id',(k+i).padEnd(128,'x')]))
  const {traceId,spanId,parentSpanId}=ids
  const context={traceId,spanId,parentSpanId,clockDomain:traceId,sequence:Number.MAX_SAFE_INTEGER,attempt:Number.MAX_SAFE_INTEGER,
    links:Array.from({length:8},()=>({traceId,spanId}))}
  const labels={platform:['desktop','mobile','web'][i%3],visibility:['visible','hidden'][Math.floor(i/3)%2],
    playback:['replay','live'][Math.floor(i/6)%2],approval:['waiting','none'][Math.floor(i/12)%2],precision:['estimated','derived','measured'][Math.floor(i/24)%3]}
  return {kind:'span',name:['delegate.execute','context.compress','runtime.process','session.create'][Math.floor(i/72)],at,ids,context,labels,status:'ok',durationMs:501}
}
if(process.argv.includes('temporary')) for(const batchSize of [256,128,117])await scenario({storage:'temporary',batchSize},async p=>{
  for(let pass=1;pass<=2;pass++){
    for(let i=0;i<batchSize;i++)assert(p.tryRecord(largeSpan(i)))
    await p.flush()
    const s=p.stats()
    console.log('large spans',batchSize,pass,s.storage,s.storageFailures,s.maxRequestBytes,s.writeSplits)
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
    for(const view of ['windows','records']){
      const seen=new Set()
      let cursor=0,n=0
      do{
        const page=await p.snapshot({view,cursor,limit:50})
        for(const row of page[view]){
          n++
          if(view==='windows'){assert.equal(row.count,pass);assert.equal(row.sum,501*pass)}
          else {seen.add(row.ids.spanId);assert.equal(row.context.links.length,8)}
        }
        cursor=page.nextCursor
      }while(cursor!==null)
      assert.equal(n,batchSize*(view==='windows'?4:pass))
      if(view==='records')assert.equal(seen.size,batchSize)
    }
    assert.equal(p.stats().storageFailures,0)
  }
})
if(process.argv.includes('temporary')){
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
  const ordinary={kind:'event',name:'runtime.start',at,status:'started'}
  let initialBytes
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
    assert.equal(page.records[0].ids.spanId,largeSpan(1).ids.spanId)
    assert.equal(page.records.length,1)
  })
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
  await scenario({storage:'temporary',faults:{crashes:2}},async p=>{
    for(let i=1;i<=3;i++){
      assert(p.tryRecord(largeSpan(i)));await p.flush()
      assert.equal(p.stats().priorityLost,Math.min(i,2))
    }
    assert.equal(p.stats().priorityConfirmed,1)
    assert.equal(p.stats().committedDetails,1)
    assert.equal((await p.snapshot({view:'records'})).records.length,1)
  })
}
await scenario({coalesceMs:1000},async p=>{
  assert(p.tryRecord(metric(1)))
  assert(p.tryRecord(metric(500)))
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(p.stats().inFlight,1)
  await p.flush()
  assert.equal(p.stats().priorityConfirmed,1)
})
if(process.argv.includes('temporary')) await scenario({storage:'temporary'},async p=>{
  const event={kind:'event',name:'runtime.start',at,status:'started'}
  assert(p.tryRecord(event))
  for(const value of [1,100]){assert(p.tryRecord(metric(value)));await p.flush()}
  const page=await p.snapshot({view:'windows',windowMs:10000})
  assert.equal(page.stats.storage,'temporary')
  assert(page.stats.diskBytes>0)
  assert.equal(page.windows[0].count,2)
  assert.deepEqual((await p.snapshot({view:'records'})).records,[event])
  const span={kind:'span',name:'tool.execute',at,durationMs:501,ids:{traceId:'t0',spanId:'s1'}}
  assert(p.tryRecord(span))
  await p.flush()
  assert.equal(p.stats().sampledOut,0)
  assert.equal(p.stats().storage,'temporary')
  console.log('Storage v1 bytes before final batch',page.stats.diskBytes)
})
await scenario({coalesceMs:750},async p=>{
  const start=performance.now()
  for(const value of [3,7,11])assert(p.tryRecord(metric(value)))
  assert.equal(p.stats().workers,0)
  await new Promise(resolve=>setTimeout(resolve,950))
  await p.flush()
  assert.equal(p.stats().sequence,1)
  assert(performance.now()-start>=700)
})
await scenario({},async p=>{
  const t=Math.floor(Date.now()/60000)*60000-60000
  for(const [offset,value] of [[0,1],[1,3],[12000,9]])assert(p.tryRecord(metric(value,{at:t+offset})))
  const ten=(await p.snapshot({view:'windows',windowMs:10000})).windows
  const minute=(await p.snapshot({view:'windows',windowMs:60000})).windows
  assert.deepEqual(ten.map(x=>x.count),[2,1])
  assert.equal(minute[0].sum,13)
  assert.equal(minute[0].count,3)
  assert.equal(minute[0].p95,9)
})
console.log('pipeline checks passed')
