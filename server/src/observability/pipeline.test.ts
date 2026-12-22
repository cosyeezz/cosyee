import { it } from 'vitest'
import type { Observation } from '../../../shared/src/observability/v1/index.ts'
import assert from 'node:assert/strict'
import { createPipeline } from './pipeline.ts'
import { metric, scenario } from './pipeline.fixture.ts'
import { accumulate, merge, summarize } from './aggregate.ts'
import { pressure, tiers } from './persistence.ts'

it('聚合与压力', () => {
  const group = (list:number[]) => list.reduce<ReturnType<typeof accumulate>|undefined>((a, v) => accumulate(a, metric(v)), undefined)!
  const combined = merge(group([1, 2, 3]), group([100]))
  assert.deepEqual(combined, group([1, 2, 3, 100]))
  assert.equal(summarize(combined).mean, 26.5)
  assert.equal(summarize(combined).p95, 100)
  assert.equal(summarize(combined).p50, 2)
  assert.throws(() => merge(combined, {...combined, bounds:[1]}))
  assert.deepEqual([79,80,95,100].map(n => pressure(n,100)), ['normal','compact','stop-normal','memory'])
  assert.equal(tiers.length, 4)
})

it('管道准入和窗口', async () => {
  const at=Date.now()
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
    await new Promise<void>(r=>setImmediate(r))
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
    assert(!p.tryRecord({kind:'metric',at,get name():string{throw Error()}}))
    const r=metric(1,{prompt:'secret',ids:{traceId:'one'}})
    assert(p.tryRecord(r)); r.ids!.traceId='two'
    const page=await p.snapshot({view:'records'})
    assert.equal(page.records[0].ids!.traceId,'one')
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
  let active!:ReturnType<typeof createPipeline>
  const batches:{records:readonly Observation[];seq:number}[]=[]
  await scenario({onBatch(records,seq){
    batches.push({records,seq})
    assert(!active.tryRecord(metric(1)))
    throw Error('diagnostic offline')
  }},async p=>{
    active=p
    const labels={platform:'web',visibility:'hidden'}
    const ids={traceId:'trace1',spanId:'span1'}
    const span:Observation={kind:'span',name:'session.create',at,labels,ids,status:'ok',durationMs:2}
    for(const r of [span,{kind:'log' as const,source:'runtime',name:'runtime.log',at,ids:{referenceId:'ref'}},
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
  await scenario({coalesceMs:1000},async p=>{
    assert(p.tryRecord(metric(1)))
    assert(p.tryRecord(metric(500)))
    await new Promise<void>(resolve=>setImmediate(resolve))
    assert.equal(p.stats().inFlight,1)
    await p.flush()
    assert.equal(p.stats().priorityConfirmed,1)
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
}, 30000)

it('采集确认', async () => {
  await scenario({}, async p => {
    for(let i=0;i<400;i++) assert(p.tryRecord(metric(1)))
    await p.flush()
    const s=p.stats()
    assert.equal(s.accepted,400)
    assert.equal(s.confirmed,s.accepted)
    assert.equal(s.pending+s.dropped+s.lost+s.futureRejected+s.restarts,0)
  })
})
