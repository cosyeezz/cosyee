import { it } from 'vitest'
import type { Observation } from '../../../shared/src/observability/v1/index.ts'
import assert from 'node:assert/strict'
import { createDiagnostics, createDiagnosticsDemo, compareWeeks, verifyChange } from './diagnostics.ts'
import { createAlerts } from './alerts.ts'
import { buildTrace } from './trace.ts'
import { createQuery, InvalidRequest } from './query.ts'

it('诊断和证据授权', () => {
  const w = 300000
  const group = { platform:'web', scenario:'switch', size:'small', concurrency:'1', version:'1' }
  const metric = (at:number,value:number,name='switch'):Observation => ({kind:'metric',name,at,value,labels:group})
  const d = createDiagnostics()
  assert.equal(d.tryRecord(null as unknown as Observation),false)
  assert.equal(d.tryRecord({...metric(0,0),get labels():never{throw Error()}}),false)
  assert.equal(d.tryRecord(metric(0,NaN)),false)
  for(let i=0;i<4;i++) for(let j=0;j<100;j++) assert(d.tryRecord(metric(i*w+j,i?151:100)))
  d.advance(4*w)
  assert.equal(d.snapshot().alerts[0].rule,'regression')
  assert.equal(d.tryRecord(metric(1,1)),false)
  const point = { group:'A', samples:100, p95:100, version:'1', start:0, end:w }
  assert(compareWeeks([100,120,130,150].map((p95,i)=>({...point,p95,start:i*2016*w,end:(i+1)*2016*w}))))
  assert.equal(verifyChange(point,{...point,start:w,end:2*w,samples:99}).result,'insufficient')
  assert.equal(verifyChange(point,{...point,start:w,end:2*w,p95:90}).result,'improved')
  const a = createAlerts()
  const key = a.raise('cli','severe',0,3).id
  a.ack(key); a.mute(key,1,'hour'); a.raise('cli','urgent',2,4)
  assert.equal(a.snapshot().alerts[0].persistent,true)
  for(const i of [1,2,4,5]) a.health('cli',i*w,true)
  assert.equal(a.snapshot().alerts[0].recoveredAt,undefined)
  a.health('cli',6*w,true);a.raise('cli','severe',7*w,3)
  assert.equal(a.snapshot().alerts.at(-1)!.previous,key)
  const storm=createAlerts()
  for(const rule of ['cli','disk','queue','block'] as const) storm.raise(rule,'severe',0,1)
  assert.equal(storm.snapshot().notifications.length,3)
  assert.equal(storm.snapshot().merged,1)
  const trace=buildTrace([{id:'b',parent:'a',clock:'x',at:5,durationMs:10},{id:'a',clock:'x',at:0,durationMs:10},{id:'c',parent:'b',clock:'y',at:1,durationMs:3}])
  assert.equal(trace.lanes[0].criticalMs,15)
  assert.equal(trace.criticalMs,null)
  assert.equal(buildTrace([{id:'b',parent:'missing',clock:'x',at:5,durationMs:10}]).criticalMs,null)
  const scope={account:'a',node:'n',session:'s'}
  const e=createDiagnostics({scope})
  const rich = {...metric(0,5,'cpu'),message:'SECRET'}
  assert(e.tryRecord(rich))
  assert(e.tryRecord({...metric(1000,501,'block'),labels:{visibility:'visible'},ids:{session:'SECRET'}}))
  assert(e.tryRecord(metric(2000,6,'cpu')))
  let now=3000, revoked=false
  const q=createQuery(e,()=>({subject:'u',...scope,expiresAt:1e10,revoked,purposes:['query','expand','export','diagnose']}),()=>now)
  const ctx={subject:'u',...scope}
  const ref=q.list(ctx).rows[0].id
  assert.equal(q.preview(ctx,ref).evidence.length,0)
  assert.equal(q.expand(ctx,ref).length,3)
  assert(!JSON.stringify(q.export(ctx,ref,[0,1])).includes('SECRET'))
  assert.equal(Object.keys(q.analyse(ctx,ref,[0],true).report).length,7)
  assert.throws(()=>q.analyse(ctx,ref,[],false))
  assert.throws(()=>q.execute('restart'))
  for(const field of Object.keys(ctx)) assert.throws(()=>q.list({...ctx,[field]:'other'}))
  revoked=true
  assert.throws(()=>q.expand(ctx,ref));assert.throws(()=>q.export(ctx,ref));assert.throws(()=>q.analyse(ctx,ref,[],true))
  revoked=false;now=31*86400000
  for(const id of [ref,'D999']){
    assert.throws(()=>q.expand(ctx,id),InvalidRequest)
    assert.throws(()=>q.preview(ctx,id),InvalidRequest)
  }
  assert(createDiagnosticsDemo().alerts.length)
  const b=createDiagnostics()
  for(let i=0;i<300;i++) b.tryRecord(metric(Math.floor(i/100)*w,200,'storage.queueWait'))
  b.advance(3*w)
  assert.equal(b.snapshot().alerts[0].rule,'queue')
  for(let i=0;i<3;i++) b.tryRecord({kind:'event',name:'cli.exit',status:'abnormal',at:3*w})
  b.tryRecord(metric(3*w,1,'disk.free'))
  b.tryRecord({...metric(3*w,1,'storage.write'),status:'error'})
  assert.deepEqual(b.snapshot().alerts.map(x=>x.level),['warning','severe','urgent'])
  assert.equal(e.tryRecord({...metric(3100,1,'cpu'),ids:{sessionId:'other'}}),false)
  const restricted=createQuery(e,()=>({...ctx,expiresAt:5000,revoked:false,purposes:['query']}),()=>4000)
  assert.throws(()=>restricted.preview(ctx,ref,[0]))
  assert.throws(()=>restricted.export(ctx,ref))
  assert.throws(()=>restricted.analyse(ctx,ref,[],true))
  assert.equal(createDiagnostics({enabled:false}).tryRecord(metric(0,1)),false)
  assert.equal(compareWeeks([]),null)
  const x=createDiagnostics()
  for(let i=0;i<5000;i++) x.tryRecord(metric(i,1,'queue'))
  assert.equal(x.snapshot().rejected,904)
  assert.equal(buildTrace([{id:'a',parent:'a',clock:'x',at:0,durationMs:1}]).incomplete,true)
})

it('通知回调收到实际保留的等级', () => {
  const seen:string[]=[],a=createAlerts('s',level=>seen.push(level))
  a.raise('cli','urgent',0,4)
  a.raise('cli','attention',600000,1)
  assert.equal(a.snapshot().alerts[0].level,'urgent')
  assert.deepEqual(seen,['urgent','urgent'])
})
