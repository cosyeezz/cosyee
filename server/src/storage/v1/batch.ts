import type {DataStore,Options,Result,Step} from './core.ts'

export type BatchItem={id:string,steps:Step[]}
// Always FULL. Durability, merging and tail joining are deliberately not selectable.
export type BatchOptions=Pick<Options,'priority'|'timeoutMs'|'signal'|'sessionId'|'traceId'|'spanId'>
// fullCommits counts confirmed FULL commits that stored something, not WAL xSync calls.
export type Timing={queueMs:number,execMs:number,commitMs:number,fullCommits:0|1}
export type BatchItemResult={id:string,status:Result['status']|'notApplied',rows:any[][],code?:number}
export type BatchResult={status:Result['status'],failedId?:string,items:BatchItemResult[],code?:number,timing?:Timing}
export type BatchLookup={status:'ok'|'unavailable',settled:boolean,items:{id:string,status:'committed'|'unknown'}[]}
export interface BatchStore extends DataStore {
 // All items commit in one transaction or none do.
 writeBatch(items:BatchItem[],options?:BatchOptions):Promise<BatchResult>
 // With settle, an unknown ID can no longer be committed by any earlier write.
 lookupBatch(ids:string[],options?:{settle?:boolean}):Promise<BatchLookup>
}
export type BatchReply={status:Result['status'],items?:{status:Result['status'],rows:any[][]}[],failed?:number,code?:number,timing?:Timing}

export function checkId(id:string){
 if(typeof id!=='string'||!id||id.length>512||/[\u0000\uD800-\uDFFF]/u.test(id))throw Error('invalid operation id')
}
export function checkIds(ids:string[]){
 if(!ids.length)throw Error('empty batch')
 ids.forEach(checkId)
 if(new Set(ids).size!==ids.length)throw Error('repeated operation id')
}
// Rejections decided before anything is queued.
export function refuseBatch(items:BatchItem[]):'limit'|'restricted'|undefined{
 if(items.length>16)return 'limit'
 if(items.some(i=>i.steps.some(s=>s.group)))return 'restricted'
}
// notApplied means this batch stored nothing for the ID. An earlier write may still have.
export function batchOutcome(ids:string[],{status,items,failed,code,timing}:BatchReply):BatchResult{
 const known=failed!==undefined&&status!=='unknown'
 return {status,...(known&&{failedId:ids[failed]}),...(code!==undefined&&{code}),...(timing&&{timing}),
  items:ids.map((id,i)=>items?{id,...items[i]}:
   status==='unknown'?{id,status,rows:[]}:
   known&&i===failed?{id,status,rows:[],...(code!==undefined&&{code})}:{id,status:'notApplied',rows:[]})}
}
