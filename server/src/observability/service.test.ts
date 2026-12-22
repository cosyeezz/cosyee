import { it } from 'vitest'
import type { Observation } from '../../../shared/src/observability/v1/index.ts'
import assert from 'node:assert/strict'
import {createObservability} from './service.ts'
import {simulateChain} from '../../../shared/src/observability/v1/index.ts'

it('服务授权和告警', async () => {
  const scope={node:'node',account:'account',session:'test'}
  const ctx={...scope,subject:'operator'}
  let revoked=false
  const resolve=()=>({...ctx,revoked,expiresAt:Date.now()+60000,purposes:['ack','mute','query','expand','diagnose','export'] as const})
  let notices=0
  const app=createObservability({onNotice:()=>{notices++},scope,resolve,services:['Web','Storage'],workload:{version:'1',size:'small',concurrency:'1'}})
  const at=Date.now()-1000
  try {
    assert(!app.sink.tryRecord({kind:'metric',name:'storage.read',ids:{sessionId:'wrong'},value:10,at}))
    const put=(name:string,kind:Observation['kind'],value?:number,status?:string)=>assert(app.sink.tryRecord({name,at,kind,value,status,labels:name==='experience.longTask'?{visibility:'visible'}:undefined}))
    put('experience.longTask','metric',600)
    put('runtime.heartbeat','event',undefined,'ok')
    for(let i=0;i<3;i++)put('driver.exit','event',undefined,'error')
    put('resource.diskFreePercent','metric',1)
    put('storage.write','metric',100,'error')
    put('experience.accepted','metric',10)
    const list = async () => await app.action(ctx,{op:'list'}) as {rows:{id:string;rule:string;acknowledged:boolean;silentUntil:number}[]}
    const {rows}=await list()
    assert.equal(notices,1)
    assert.deepEqual(rows.map(x=>x.rule),['disk','cli','block'])
    const id=rows[0].id
    await app.action(ctx,{op:'ack',id})
    await app.action(ctx,{op:'mute',id,period:'hour'})
    const updated=(await list()).rows[0]
    assert(updated.acknowledged && updated.silentUntil>Date.now())
    const evidence=await app.action(ctx,{op:'expand',id}) as unknown[]
    const report=await app.action(ctx,{op:'diagnose',id,selection:evidence.map((_,i)=>i),confirmed:true}) as {report:{directEvidence:unknown[]}}
    assert.equal(report.report.directEvidence.length,2)
    const { InvalidRequest } = await import('./query.ts')
    await assert.rejects(app.action(ctx,{op:'diagnose',id,selection:Array(129).fill(0),confirmed:true}),InvalidRequest)
    await assert.rejects(app.action(ctx,{op:'diagnose',id}))
    await assert.rejects(app.action({...ctx,node:'other'},{op:'list'}))
    assert((await app.overview(ctx)).rows.some(x=>x.metric==='ack'))
    assert(app.sink.tryRecord({kind:'metric',name:'storage.read',at:Date.now()+60000,value:1}))
    await app.overview(ctx)
    assert.equal(app.stats().futureRejected,1)
    const running=app.action(ctx,{op:'expand',id})
    revoked=true
    await assert.rejects(running)
    await assert.rejects(app.overview(ctx))
    revoked=false
    for(let i=0;i<2000;i++)app.sink.tryRecord({name:'experience.gap',kind:'metric',at,value:10})
    assert.equal(app.stats().filtered,0)
    assert.equal(app.stats().overflow,0)
    put('driver.exit','event',undefined,'error')
  } finally { await app.close() }
  assert.equal(simulateChain(app.sink,Date.now()).accepted,0)
})
