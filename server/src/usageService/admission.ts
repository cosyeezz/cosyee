import {randomUUID} from 'node:crypto'
import type {DataStore,Step} from '../storage/v1/index.ts'
type Outcome=Awaited<ReturnType<DataStore['write']>>
export type Timings={queue:number[];build:number[];batch:number[];full:number[];lookup:number[];size:number[];statements:number[]}
type Entry={steps:Step[];at:number;resolve:(value:Outcome)=>void}
// Only combine the two frozen queue inserts and two independent Usage inserts.
// Preserve row order per table; require every expected row or split after rollback.
const insert=/^(INSERT (?:OR IGNORE )?INTO (?:tq_receipt|tq_pending|admission|staging)\b.*? VALUES)(\(.+?\))( ON CONFLICT.*)?$/i
// Materialize the full keys once on the writer. The prefix index only selects
// candidates. A missing full key yields NULL, allocating the next rowid.
const prefix='INSERT INTO admission(rowid,k,v,fingerprint,owner) WITH incoming(k,v,f,o) AS MATERIALIZED (VALUES'
const row='(sha256_hex(?),?,sha256_hex(?),sha256_hex(?))'
const suffix=`)
 SELECT a.rowid,i.k,i.v,i.f,i.o FROM incoming i LEFT JOIN admission a
 ON substr(a.k,1,6)=substr(i.k,1,6) AND a.k=i.k WHERE true
 ON CONFLICT(rowid) DO UPDATE SET v=excluded.v,fingerprint=excluded.fingerprint
 WHERE admission.k=excluded.k AND admission.v<excluded.v AND admission.owner=excluded.owner`
export const fenceSql=prefix+row+suffix
function raw(batch:Entry[]){return batch.flatMap(x=>x.steps)}
function planner(){
 // Keep only the last SQL shape and expansion, never steps or event parameters.
 let shape:{sql:string;prefix:string;values:string;suffix:string}[]=[],expanded:string[]=[]
 let size=0
 return (batch:Entry[]):Step[]=>{
  const first=batch[0].steps,n=batch.length
  if(n===1)return first.slice()
  if(first.length!==4)return raw(batch)
  for(let i=0;i<4;i++){
   const sql=first[i].sql
   if(shape[i]?.sql===sql)continue
   if(i===2&&sql===fenceSql){shape[i]={sql,prefix,values:row,suffix};size=0;continue}
   const match=insert.exec(sql)
   if(!match)return raw(batch)
   shape[i]={sql,prefix:match[1],values:match[2],suffix:match[3]??''}
   size=0
  }
  if(size!==n){
   expanded=shape.map(s=>s.prefix+s.values+(','+s.values).repeat(n-1)+s.suffix)
   size=n
  }
  // A multi-row VALUES can materialize all rowid lookups before any insert.
  // Execute repeated requests one at a time inside this same transaction.
  if(shape[2].sql===fenceSql){
   const keys=new Set(batch.map(item=>item.steps[2]?.params?.[0]))
   if(keys.size!==n)return raw(batch)
  }
  const out=expanded.map((sql,i)=>({sql,params:[] as any[],expect:first[i].expect===undefined?undefined:n}))
  for(let j=0;j<n;j++){
   const steps=batch[j].steps
   if(steps.length!==4)return raw(batch)
   for(let i=0;i<4;i++){
    const step=steps[i]
    if(step.group||step.sql!==shape[i].sql||step.expect!==first[i].expect)return raw(batch)
    const params=step.params,target=out[i].params
    if(params)for(let k=0;k<params.length;k++)target.push(params[k])
   }
  }
  return out
 }
}
/** Batch only producer transactions. A failed comparison rolls the whole group back;
 * retry smaller groups in order so one duplicate cannot reject unrelated requests. */
export function admissionWriter(store:DataStore,metrics?:Timings){
 const pending:Entry[]=[],plan=planner()
 let scheduled=false
 async function commit(batch:Entry[]):Promise<void>{
  const id='usage:admit:'+randomUUID()
  try{
   const start=metrics?performance.now():0,steps=plan(batch),sent=metrics?performance.now():0
   metrics?.build.push(sent-start);metrics?.size.push(batch.length);metrics?.statements.push(steps.length)
   let r=await store.write(steps,{id,durability:'full'})
   metrics?.full.push(performance.now()-sent)
   if(r.status==='unknown'){
    const at=performance.now();r=await store.lookup(id);metrics?.lookup.push(performance.now()-at)
   }
   if(batch.length>1&&(r.status==='conflict'||r.status==='rolledBack'||r.status==='limit')){
    const mid=batch.length>>1
    await commit(batch.slice(0,mid));await commit(batch.slice(mid));return
   }
   for(const item of batch)item.resolve(r)
  }catch{for(const item of batch)item.resolve({status:'unknown',rows:[]})}
 }
 async function drain(){
  while(pending.length){
   // Reserve space for queue SQL, parameters and fence metadata below the storage limit.
   let bytes=0,count=0
   for(const {steps} of pending){
    // The fence carries the event text once more, to be hashed by the storage thread.
    const body=steps.at(-1)?.params?.[2]
    bytes+=8192+(typeof body==='string'?body.length*4:96000)
    if(bytes>1800000||count===100)break
    count++
   }
   const group=pending.splice(0,Math.max(1,count))
   if(metrics){
    const at=performance.now()
    for(const item of group)metrics.batch.push(at-item.at)
   }
   await commit(group)
  }
  scheduled=false
 }
 return (steps:Step[])=>new Promise<Outcome>(resolve=>{
  pending.push({steps,resolve,at:metrics?performance.now():0})
  if(!scheduled){scheduled=true;queueMicrotask(()=>void drain())}
 })
}
