import {batchOutcome,checkIds,refuseBatch,type BatchStore} from './batch.ts'
import type {Result,Options,WriteOptions,Transaction,Step} from './core.ts'
import {isDeepStrictEqual} from 'node:util'

// Repository tests supply a deterministic interpreter for their own steps.
export function mockStore<T>(seed:T,apply:(draft:T,step:Step)=>any[]):BatchStore{
 let state=structuredClone(seed)
 const receipts=new Map<string,{steps:Step[],durability:string,rows:any[][]}>()
 function perform(steps:Step[],opts:Options={},id?:string):Result{
  if(opts.signal?.aborted)return {status:'cancelled',rows:[]}
  if((opts.timeoutMs??1)<=0)return {status:'timeout',rows:[]}
  const durability=opts.durability??'full'
  const old=id?receipts.get(id):undefined
  if(old)return old.durability===durability&&isDeepStrictEqual(steps,old.steps)?
   {status:'duplicate',rows:structuredClone(old.rows)}:{status:'conflict',rows:[]}
  if(id!==undefined&&(!id||id.length>512))throw Error('invalid operation id')
  if(steps.length>4096)return {status:'limit',rows:[]}
  let draft=structuredClone(state)
  try{
   function interpret(step:Step):any[]{
    if(!step.group)return apply(draft,structuredClone(step))
    const {mode,steps,onError}=step.group
    if(!['join','savepoint'].includes(mode)||!id)throw Error('restricted')
    const saved=structuredClone(draft)
    try{return [{status:'committed',rows:steps.map(interpret)}]}
    catch(e){
     if(!(e instanceof Error)||e.message!=='conflict'||onError!=='continue')throw e
     if(mode==='savepoint')draft=saved
     return [{status:'conflict'}]
    }
   }
   const rows=steps.map(interpret)
   const copy=structuredClone(rows)
   if(id){receipts.set(id,{steps:structuredClone(steps),durability,rows:copy});state=draft}
   return {status:'committed',rows:structuredClone(copy)}
  }catch(e){return {status:e instanceof Error&&e.message==='restricted'?'restricted':e instanceof Error&&e.message==='conflict'?'conflict':'rolledBack',rows:[]}}
 }
 const run=async(steps:Step[],opts?:Options,id?:string)=>perform(steps,opts,id)
 return {
  read:(steps,o)=>run(steps,o),
  write:(steps,o:WriteOptions)=>run(steps,o,o.id),
  transaction:(plan:Transaction,o)=>plan.mode!==undefined&&plan.mode!=='rootOnly'?Promise.resolve({status:'restricted',rows:[]}):run(plan.steps,o,o.id),
  async lookup(id){const item=receipts.get(id);return item?{status:'committed',rows:structuredClone(item.rows)}:{status:'unknown',rows:[]}},
  async writeBatch(items,opts={}){
   const ids=items.map(i=>i.id)
   checkIds(ids)
   const refused=refuseBatch(items)??(items.reduce((n,i)=>n+i.steps.length,0)>4096?'limit':opts.signal?.aborted?'cancelled':(opts.timeoutMs??1)<=0?'timeout':undefined)
   if(refused)return batchOutcome(ids,{status:refused})
   const before=state,results:Result[]=[]
   for(const [failed,{id,steps}] of items.entries()){
    const r=perform(steps,{},id)
    if(r.status!=='committed'&&r.status!=='duplicate'){
     state=before
     results.forEach((x,i)=>{if(x.status==='committed')receipts.delete(ids[i])})
     return batchOutcome(ids,{status:r.status,failed})
    }
    results.push(r)
   }
   const fullCommits=results.some(r=>r.status==='committed')?1:0
   return batchOutcome(ids,{status:'committed',items:results,timing:{queueMs:0,execMs:0,commitMs:0,fullCommits}})
  },
  async lookupBatch(ids,{settle=false}={}){
   checkIds(ids)
   if(ids.length>16)throw Error('batch limit')
   return {status:'ok',settled:settle,items:ids.map(id=>({id,status:receipts.has(id)?'committed':'unknown'}))}
  }
 }
}
