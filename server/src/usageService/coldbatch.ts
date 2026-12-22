import type {Partitions} from './partitions.ts'

type DataStore=Partitions['hot']
type Step=Parameters<DataStore['write']>[0][number]

type Status=Awaited<ReturnType<DataStore['write']>>['status']
export type ColdEntry={id:string;steps:Step[]}
/** Seam for an all-or-nothing multi-ID cold commit. Storage v1 has no such call; only a simulation exists. */
export type ColdBatchPort={
 // One FULL transaction. 'limit' means refused before execution.
 writeBatch(entries:readonly ColdEntry[],options:{durability:'full';priority?:number}):Promise<{status:Status;items?:{id:string;status:'committed'|'duplicate'|'conflict'|'notRun'}[]}>
 // 'failed' says nothing about any ID. closed: no listed ID that is missing can still commit.
 lookupBatch(ids:readonly string[]):Promise<{status:'ok'|'failed';rows:('committed'|'unknown')[];closed?:boolean}>
 // Resolves when the listed IDs are worth looking up again. Never proof by itself.
 settled(ids:readonly string[]):Promise<unknown>
}
export type ColdBatchTrace=<T>(stage:'coldFull'|'lookup',run:()=>Promise<T>)=>Promise<T>
const untraced:ColdBatchTrace=(_,run)=>run()
// Every one of these means the batch left nothing behind.
const refused=new Set<string>(['conflict','rolledBack','restricted','cancelled','closed','timeout','overloaded'])
/** Resolves only when every original ID was found by lookup; throws only when none of the
 * unresolved IDs can still commit. An ambiguous batch is never written again. */
export async function copyBatch(port:ColdBatchPort,entries:readonly ColdEntry[],trace:ColdBatchTrace=untraced):Promise<void>{
 const reply=await trace('coldFull',async()=>port.writeBatch(entries,{durability:'full',priority:4})).catch(()=>undefined)
 const status=reply?.status
 if(status==='limit'){
  if(entries.length<2)throw Error('cold batch limit')
  const mid=entries.length>>1
  await copyBatch(port,entries.slice(0,mid),trace)
  return copyBatch(port,entries.slice(mid),trace)
 }
 if(status==='conflict')throw Error(`cold batch conflict: ${reply?.items?.find(x=>x.status==='conflict')?.id}`)
 if(status&&refused.has(status))throw Error('cold batch '+status)
 // A committed reply is not enough either: the source is only released on looked-up IDs.
 const ids=entries.map(e=>e.id)
 for(;;){
  const found=await trace('lookup',async()=>port.lookupBatch(ids)).catch(()=>undefined)
  if(found?.status==='ok'&&found.rows.length===ids.length){
   const missing=ids.filter((_,i)=>found.rows[i]!=='committed')
   if(!missing.length)return
   if(found.closed===true)throw Error('cold batch closed without '+missing.join(','))
  }
  try{await port.settled(ids)}catch{await new Promise<never>(()=>{})}
 }
}
