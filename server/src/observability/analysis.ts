import type { Observation } from '../../../shared/src/observability/v1/index.ts'
import { createDiagnostics } from './diagnostics.ts'
import type { Scope } from './diagnostics.ts'
import type { Alert } from './alerts.ts'
import { createQuery } from './query.ts'
import type { Grant, Principal } from './query.ts'

export type AnalysisOptions={scope:Scope;workload?:{size:string;concurrency:string;version:string}}
export type Action={op:'ack'|'mute';id:string;period?:'hour'|'today'}|{op:'list';cursor?:string}|{op:'expand'|'preview'|'export'|'diagnose';id:string;selection?:number[];confirmed?:boolean}
export type AnalysisRequest={principal:Principal;grant:Grant;action:Action}

// Lives in the single aggregation worker. The host supplies a freshly resolved grant.
export function createAnalysis(options:AnalysisOptions,restored?:{rows:readonly Alert[];seq:number}){
  let pending=false, futureRejected=0
  const source=createDiagnostics({...options,restored,notify:()=>{pending=true}})
  function collect(batch:Observation[]){
    for(const record of batch){
      if(record.at>Date.now()+1000){futureRejected++;continue}
      source.tryRecord(record)
    }
  }
  function request({principal,grant,action}:AnalysisRequest){
    const query=createQuery(source,()=>grant)
    if(action.op==='list')return query.list(principal,action.cursor)
    switch(action.op){
      case 'ack':case 'mute':return query.respond(principal,action.id,action.op,action.period)
      case 'expand':return query.expand(principal,action.id)
      case 'preview':return query.preview(principal,action.id,action.selection)
      case 'export':return query.export(principal,action.id,action.selection)
      case 'diagnose':return query.analyse(principal,action.id,action.selection??[],action.confirmed===true)
      default:throw Error('unknown action')
    }
  }
  function takeNotice(){const result=pending;pending=false;return result}
  return {collect,request,takeNotice,alerts:()=>source.snapshot().alerts,get futureRejected(){return futureRejected}}
}