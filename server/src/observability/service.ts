import { createPipeline } from './pipeline.ts'
import { storageSource } from './storage.ts'
import type { StorageBuffer } from './storage.ts'
import { createHealth, describe, healthRows } from './health.ts'
import { sampleLocal } from './resources.ts'
import { Scheduler } from './collectors.ts'
import { InvalidRequest, type Grant, type Principal } from './query.ts'
import type { Action, AnalysisOptions } from './analysis.ts'
import type { History, HistoryRequest, Persistence } from './history.ts'
import type { MetricsSink } from '../../../shared/src/observability/v1/index.ts'

type Options = AnalysisOptions & {
  services: readonly string[]
  resolve:(subject:string)=>Grant|undefined
  buffer?:StorageBuffer
  enabled?:boolean
  auto?:boolean
  onNotice?:()=>void
  store?:{file:string;diskBytes?:number}
}

// One node instance bound to a trusted visibility boundary. Never instantiate per Session.
// Only sink is for producers. Keep administration and the policy resolver in the host.
export function createObservability(options:Options) {
  const scope=Object.freeze({...options.scope})
  const enabled=options.enabled!==false
  const health=createHealth(options.services)
  const pipe=createPipeline({enabled,onNotice:()=>{
    if(stopped)return
    scheduler.boost('system',Date.now(),'alert')
    // Invalidation only. Fetch the alert itself through the authorized query.
    options.onNotice?.()
  },coalesceMs:750,history:options.store && {...options.store,started:Date.now()},analysis:{scope,workload:options.workload}})
  let stopped=false, sourceLoss=0, deliveryLoss=0, denied=0
  let local:ReturnType<typeof sampleLocal>|undefined, sampledAt=0
  const sink:MetricsSink={tryRecord(record){
    try {
      if(stopped || !enabled)return false
      if((record.ids?.sessionId && record.ids.sessionId!==scope.session) ||
        (record.ids?.machineId && record.ids.machineId!==scope.node)){denied++;return false}
      return pipe.tryRecord(record)
    } catch {denied++;return false}
  }}
  const storage=enabled && options.buffer ? storageSource(options.buffer):undefined
  const unsubscribe=storage?.subscribe(sink)
  const scheduler=new Scheduler({system:now=>{local=sampleLocal();sampledAt=now}})
  function tick(){
    if(stopped || !enabled)return
    const stats=pipe.stats()
    scheduler.tick(Date.now(),stats.pending>=2048 || stats.state!=='running')
    const batch=storage?.drain()
    if(batch){
      sourceLoss+=batch.sourceDropped
      deliveryLoss+=batch.deliveryDropped+batch.invalid+batch.unsupported+Number(batch.failed)
    }
  }
  const timer=enabled && options.auto ? setInterval(tick,storage?250:5000).unref():undefined
  // 工作线程一次只处理一个查询；界面会同时查概览和告警，这里排队，避免后到的报 busy。
  let turn:Promise<unknown>=Promise.resolve()
  function snapshot(query:Parameters<typeof pipe.snapshot>[0]){
    const next=turn.then(()=>pipe.snapshot(query))
    turn=next.catch(()=>{})
    return next
  }
  function authorize(ctx:Principal,action?:Action) {
    const grant=options.resolve(ctx.subject)
    const purpose=action?.op==='ack' || action?.op==='mute' || action?.op==='export' || action?.op==='diagnose' || action?.op==='expand'?action.op:'query'
    if(stopped || !enabled || !grant || !ctx.subject || grant.subject!==ctx.subject || grant.revoked!==false ||
      !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt<=Date.now() ||
      !grant.purposes.includes(purpose) ||
      (action && 'selection' in action && action.selection?.length && !grant.purposes.includes('expand')) ||
      !(['node','account','session'] as const).every(k=>scope[k] && scope[k]===ctx[k] && grant[k]===scope[k]))throw Error('denied')
    return grant
  }
  async function action(principal:Principal,action:Action) {
    if('selection' in action && (action.selection?.length??0)>128)throw new InvalidRequest('invalid selection')
    const grant=authorize(principal,action)
    const page=await snapshot({analysis:{principal,grant,action}})
    authorize(principal,action)
    if(page.denied)throw Error('denied')
    if(page.invalid)throw Error('invalid request')
    if(page.result===undefined) {
      if(action.op==='list' && !pipe.stats().accepted)return {rows:[]}
      throw Error('unavailable')
    }
    return page.result
  }
  async function overview(ctx:Principal,cursor=0){
    authorize(ctx)
    const page=await snapshot({cursor})
    authorize(ctx)
    const now=Date.now()
    return {health:health.read(now), rows:healthRows(page.series,now),next:page.nextCursor,
      resources:local && now-sampledAt<=15000?structuredClone(local):undefined,sampledAt,stats:stats(),persistence:persistence(page.persistence)}
  }
  // 只在工作线程没有答复时补状态：线程已停或未接监控库。
  function persistence(reported?:Persistence):Persistence{
    return reported??{state:options.store?'degraded':'off',reason:options.store?'worker':undefined,bytes:0,limitBytes:0,windowMs:0,lost:0}
  }
  async function history(ctx:Principal,{range,metric}:HistoryRequest){
    authorize(ctx)
    if(metric!==undefined && !describe(metric))throw Error('invalid request')
    const page=await snapshot({history:{range,metric}})
    authorize(ctx)
    const result=page.result as ReturnType<History['query']>|undefined
    if(!result)throw Error('unavailable')
    const {names,slots,...rest}=result
    const count=metric!==undefined && describe(metric)!.unit==='count'
    return {...rest,
      metrics:names.flatMap(id=>{const shown=describe(id);return shown?[{id,...shown}]:[]}),
      slots:count?slots?.map(({start,state,n})=>({start,state,n})):slots}
  }
  function stats(){return {...pipe.stats(),sourceLoss,deliveryLoss,denied,collectorErrors:scheduler.failed}}
  async function close(){
    stopped=true;clearInterval(timer);unsubscribe?.();scheduler.stop();await pipe.close()
  }
  return {sink,action,overview,history,stats,close,tick,observe:health.observe,beat:pipe.beat,boost:scheduler.boost.bind(scheduler)}
}