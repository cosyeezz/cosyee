import { it, vi } from 'vitest'
import type { Observation, TraceEnvelope } from '../../../shared/src/observability/v1/index.ts'
import assert from 'node:assert/strict'
import { createPipeline } from './pipeline.ts'
import { metric, scenario } from './pipeline.fixture.ts'
import { accumulate, merge, summarize } from './aggregate.ts'
import { tiers } from './retention.ts'

it('聚合与时间分级', () => {
  const group = (list:number[]) => list.reduce<ReturnType<typeof accumulate>|undefined>((a, v) => accumulate(a, metric(v)), undefined)!
  const combined = merge(group([1, 2, 3]), group([100]))
  assert.deepEqual(combined, group([1, 2, 3, 100]))
  assert.equal(summarize(combined).mean, 26.5)
  assert.equal(summarize(combined).p95, 100)
  assert.equal(summarize(combined).p50, 2)
  assert.throws(() => merge(combined, {...combined, bounds:[1]}))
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

it.each([256,128,117])('大记录分批和分页 %i', async count => {
  // 两轮完整明细超过默认缓冲，分页测试显式使用允许的上限。
  await scenario({batchSize:count,ringBytes:8*1024**2},async p=>{
    for(let pass=1;pass<=2;pass++){
      for(let i=0;i<count;i++)assert(p.tryRecord(largeSpan(i)))
      await p.flush()
      const s=p.stats()
      assert.equal(s.priorityConfirmed,pass*count)
      assert.equal(s.memoryProcessed,s.confirmed)
      assert.equal(s.evicted,0)
      for(const view of ['windows','records'] as const){
        const seen=new Set()
        const total=count*(view==='windows'?4:pass)
        for(let cursor=0;cursor<total;cursor+=50){
          const page=await p.snapshot({view,cursor,limit:50})
          assert.equal(page[view].length,Math.min(50,total-cursor))
          assert.equal(page.nextCursor,cursor+50<total?cursor+50:null)
          if(view==='windows'){
            for(const row of page.windows){assert.equal(row.count,pass);assert.equal(row.sum,501*pass)}
          }else for(const row of page.records){
            seen.add(row.ids!.spanId)
            assert.equal((row.context as TraceEnvelope).links?.length,8)
          }
        }
        if(view==='records')assert.equal(seen.size,count)
      }
    }
  })
})

it('重叠窗口', async () => {
  await scenario({},async p=>{
    const labels=largeSpan(0).labels
    for(let i=0;i<256;i++)assert(p.tryRecord({...largeSpan(i),labels,name:'session.create'}))
    const page=await p.snapshot({view:'windows'})
    assert.equal(page.stats.memoryProcessed,256)
    assert.equal(page.windows.length,4)
    for(const row of page.windows){assert.equal(row.count,256);assert.equal(row.sum,501*256)}
  })
})

it('重复序列合并后继续采集', async () => {
  await scenario({},async p=>{
    for(let i=0;i<256;i++)assert(p.tryRecord(largeSpan(i%128)))
    const page=await p.snapshot()
    assert.equal(page.stats.confirmed,256)
    assert.equal(page.series.length,50)
    assert(page.series.every(row=>row.count===2))
    assert(p.tryRecord(largeSpan(0)))
    await p.flush()
    assert.equal(p.stats().memoryProcessed,257)
  })
})

it('两次重启', async () => {
  await scenario({faults:{crashes:2}},async p=>{
    for(let i=1;i<=3;i++){
      assert(p.tryRecord(largeSpan(i)));await p.flush()
      assert.equal(p.stats().priorityLost,Math.min(i,2))
    }
    assert.equal(p.stats().restarts,2)
    assert.equal(p.stats().priorityConfirmed,1)
    assert.equal(p.stats().memoryProcessed,1)
    assert.equal((await p.snapshot({view:'records'})).records.length,1)
  })
})

it.each([[11*60_000,'running'],[1000,'open']] as const)('线程每次存活 %i 毫秒后连续失败五次', async (alive,state) => {
  let skew=0
  const real=performance.now.bind(performance),clock=vi.spyOn(performance,'now').mockImplementation(()=>real()+skew)
  try{
    await scenario({faults:{crashes:5}},async p=>{
      for(let i=0;i<5;i++){
        p.tryRecord(metric(1))
        // 线程启动后再推进时间。
        while(p.stats().state==='running' && p.stats().workers<=i)await new Promise(resolve=>setTimeout(resolve,5))
        skew+=alive
        await p.flush()
      }
      assert.equal(p.stats().state,state)
      if(state==='running'){
        assert(p.tryRecord(metric(1)));await p.flush()
        assert.equal(p.stats().restarts,5)
        assert.equal(p.stats().confirmed,1)
      }
    })
  }finally{clock.mockRestore()}
}, 30000)

it('事件与指标', async () => {
  await scenario({},async p=>{
    const at=Date.now()
    const event:Observation={kind:'event',name:'runtime.start',at,status:'started'}
    assert(p.tryRecord(event))
    for(const value of [1,100]){assert(p.tryRecord(metric(value,{at})));await p.flush()}
    const page=await p.snapshot({view:'windows',windowMs:10000})
    assert.equal(page.windows[0].count,2)
    assert.equal(page.windows[0].sum,101)
    assert.deepEqual((await p.snapshot({view:'records',name:event.name})).records,[event])
    const records=(await p.snapshot({view:'records'})).records
    assert.deepEqual(records.map(r=>r.kind),['event','metric','metric'])
    assert.deepEqual(records.slice(1).map(r=>r.value),[1,100])
    const span:Observation={kind:'span',name:'tool.execute',at,durationMs:501,ids:{traceId:'t0',spanId:'s1'}}
    assert(p.tryRecord(span))
    const spans=(await p.snapshot({view:'records',name:span.name})).records
    assert.deepEqual(spans.map(r=>r.ids),[span.ids])
  })
})

it('普通和优先指标批增量', async () => {
  await scenario({batchSize:128},async p=>{
    for(const value of [2,3]){
      assert(p.tryRecord(metric(value)));assert(p.tryRecord(metric(501)))
      await p.flush()
    }
    const page=await p.snapshot({view:'windows'})
    assert.equal(page.stats.memoryProcessed,4)
    assert.equal(page.windows.length,4)
    for(const row of page.windows){assert.equal(row.count,4);assert.equal(row.sum,1007)}
  })
})

it('跨批增量', async () => {
  await scenario({batchSize:2},async p=>{
    for(const value of [2,3,5]){assert(p.tryRecord(metric(value)));await p.flush()}
    const page=await p.snapshot({view:'windows'})
    assert.equal(page.stats.memoryProcessed,3)
    assert.equal(page.windows.length,4)
    for(const w of page.windows){assert.equal(w.count,3);assert.equal(w.sum,10)}
  })
})

it('崩溃后恢复', async () => {
  await scenario({capacity:4,batchSize:1,timeoutMs:10_000,faults:{crashes:1}},async p=>{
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
    assert.equal(stats.memoryProcessed,1)
    assert.deepEqual(records,[fresh])
  })
})

it('离线采集', async () => {
  await scenario({capacity:64},async local=>{
    for(const samples of [1,2]){
      if(samples===2)assert(local.tryRecord({kind:'event',name:'network.reconnect',status:'timeout',at:Date.now()}))
      assert(local.tryRecord(metric(50)))
      const {series,stats}=await local.snapshot({name:'experience.gap'})
      assert.equal(stats.restarts,0)
      assert.equal(stats.dropped,0)
      assert.equal(stats.futureRejected,0)
      assert.equal(stats.pending,0)
      assert.equal(stats.confirmed,stats.accepted)
      assert.equal(stats.memoryProcessed,stats.accepted)
      assert.equal(series[0]?.count,samples)
    }
  })
})

it('优先明细保留', async () => {
  await scenario({},async p=>{
    const slow=largeSpan(0), failed={...largeSpan(1),durationMs:1,status:'failed'}
    assert(p.tryRecord(slow))
    assert(p.tryRecord(failed))
    const {records,stats}=await p.snapshot({view:'records'})
    assert.equal(stats.priorityConfirmed,2)
    assert.equal(stats.priorityRejected+stats.priorityLost,0)
    assert.deepEqual(records.map(r=>[r.ids,r.status,r.durationMs]),[slow,failed].map(r=>[r.ids,r.status,r.durationMs]))
    assert((await p.snapshot({view:'windows'})).windows.length>0)
  })
})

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
