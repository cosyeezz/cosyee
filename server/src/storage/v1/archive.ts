import { createHash, randomUUID } from 'node:crypto'
import type { DataStore, Step, Result, Options } from './core.ts'
import { partitionKey, Partitions, requireCommit } from './partitions.ts'

export type ArchiveRef=Readonly<{key:string,revision:number,digest:string,partition:string}>
export type ArchiveJob=Readonly<{id:string,key:string,revision:number,digest:string,dueAt:number}>
export type ArchiveProof=Readonly<Omit<ArchiveJob,'dueAt'>&{operationId:string}>
export function jobRef(job:ArchiveJob):ArchiveRef{
 return {key:job.id,partition:job.key,revision:job.revision,digest:job.digest}
}
export function enqueueStep(job:ArchiveJob,when?:Step){return stageArchive(jobRef(job),job.dueAt,when)}
export async function underPressure(store:DataStore){
 const probe=store as DataStore&{sample?:()=>Promise<{wal:number,queues:{oldestWaitMs:number}[]}>}
 if(!probe.sample)return true // frozen v1: no sampling capability; one item per slice
 const {queues,wal}=await probe.sample()
 return wal>64*1024*1024||queues.some(q=>q.oldestWaitMs>2)
}
export type BodyCheck=(row:Readonly<Record<string,unknown>>,ref:ArchiveRef)=>boolean|Promise<boolean>
export type ArchivePlan={write:Step[],verify:Step,remove:Step|Step[],authorize:Step,checkBody:BodyCheck}
export type ExpiredPlan={expired:Step,coldDelete:Step}
export type ArchivePhase='copied'|'verified'|'proved'|'cleaned'
export interface ArchiveAdapter {
 // Reconstruct the immutable version or prove a newer one was staged atomically.
 plan(ref:ArchiveRef):Promise<ArchivePlan|{superseded:Step}|ExpiredPlan>
 alert(ref:ArchiveRef,reason:string):void
}
const low={priority:4,durability:'full'} as const
const hash=(...parts:unknown[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const identity=(r:ArchiveRef)=>hash(r.key,r.revision)
export function archiveOperationId(ref:ArchiveRef){
 stageArchive(ref,0)
 return `archive:copy:${identity(ref)}`
}
export async function inspectTarget(cold:DataStore,ref:ArchiveRef,verify:Step,checkBody?:BodyCheck){
 if(verify.group||!/^\s*SELECT\b/i.test(verify.sql))throw Error('archive verification SELECT required')
 const operationId=archiveOperationId(ref)
 const receipt=await cold.lookup(operationId)
 if(receipt.status!=='committed')return {operationId,status:'unknown' as const}
 const result=await cold.read([verify],low)
 if(result.status!=='committed')return {operationId,status:'unknown' as const}
 const rows=result.rows[0]
 const match=rows.length===1&&rows[0].k===ref.key&&rows[0].rev===ref.revision&&rows[0].digest===ref.digest
 if(match&&checkBody){
  try{if(await checkBody(rows[0],ref)!==true)return {operationId,status:'conflict' as const}}
  catch{throw Error('cold content check failed')}
 }
 return {operationId,status:match?'verified' as const:'conflict' as const}
}
const now="CAST(unixepoch('subsec')*1000 AS INTEGER)"
export async function initializeArchive(source:DataStore){
 requireCommit(await source.write([
  {sql:`CREATE TABLE IF NOT EXISTS storage_archive(id TEXT PRIMARY KEY,k TEXT NOT NULL,rev INTEGER NOT NULL,digest TEXT NOT NULL,part TEXT NOT NULL,due INTEGER NOT NULL,attempt INTEGER NOT NULL DEFAULT 0,claim TEXT,expires INTEGER NOT NULL DEFAULT 0,proof TEXT)`},
  {sql:'CREATE TABLE IF NOT EXISTS storage_archive_proof(id TEXT PRIMARY KEY,part TEXT NOT NULL,digest TEXT NOT NULL,proof TEXT NOT NULL)'},
  {sql:'CREATE INDEX IF NOT EXISTS storage_archive_due ON storage_archive(due,id)'},
  {sql:'CREATE TABLE IF NOT EXISTS storage_archive_binding(id TEXT PRIMARY KEY,part TEXT NOT NULL,token TEXT NOT NULL,generation TEXT NOT NULL,op TEXT NOT NULL,digest TEXT NOT NULL)'}
 ],{...low,id:'archive:schema:2'}))
}
// Append this step to the same FULL transaction as the source version.
export function stageArchive(r:ArchiveRef,due:number,when?:Step):Step{
 if(!Number.isSafeInteger(due)||due<0||!Number.isSafeInteger(r.revision)||r.revision<1||
    typeof r.key!=='string'||!r.key.length||r.key.length>2048||typeof r.digest!=='string'||!r.digest.length||r.digest.length>256)throw Error('invalid archive reference')
 if(when){
  if(when.group||when.expect!==undefined||!/^\s*SELECT\b/i.test(when.sql)||/;|--|\/\*/.test(when.sql))throw Error('archive condition SELECT required')
  const id=identity(r),part=partitionKey(r.partition)
  // Zero changes are allowed for a false predicate or an identical job only.
  // A different digest/partition collides with the primary key and aborts the root write.
  return {sql:`INSERT INTO storage_archive(id,k,rev,digest,part,due)
   SELECT ?,?,?,?,?,? WHERE EXISTS (${when.sql}) AND NOT EXISTS
   (SELECT 1 FROM storage_archive WHERE id=? AND digest=? AND part=?)`,
   params:[id,r.key,r.revision,r.digest,part,due,...(when.params??[]),id,r.digest,part]}
 }
 return {sql:`INSERT INTO storage_archive(id,k,rev,digest,part,due) VALUES(?,?,?,?,?,?)
  ON CONFLICT(id) DO UPDATE SET id=excluded.id WHERE digest=excluded.digest AND part=excluded.part`,
  params:[identity(r),r.key,r.revision,r.digest,partitionKey(r.partition),due],expect:1}
}
export function commitWithArchive(source:DataStore,steps:Step[],ref:ArchiveRef,due:number,id:string,options:Options={}){
 return source.transaction({steps:[...steps,stageArchive(ref,due)]},{...options,id,durability:'full'})
}
async function checked(store:DataStore,id:string,steps:Step[]){
 const result=await store.write(steps,{...low,id})
 if(result.status!=='unknown')return requireCommit(result)
 // Never infer absence from an unavailable lookup. A later lease retries the same logical copy.
 const proof=await store.lookup(id)
 if(proof.status!=='committed')throw Error(`unresolved commit:${result.code??'unknown'}`)
 return proof.rows
}
function conditional(step:Step){
 if(step.group||!/^\s*(DELETE|UPDATE)\b/i.test(step.sql)||/\bRETURNING\b/i.test(step.sql))throw Error('conditional mutation required')
 return {...step,expect:1}
}
// Opt-in from the first copy. Every writer for this identity must use the same guard.
function targetFence(ref:ArchiveRef,expired:boolean):Step[]{
 archiveOperationId(ref)
 return [{sql:'CREATE TABLE IF NOT EXISTS storage_archive_target(id TEXT PRIMARY KEY,digest TEXT NOT NULL,expired INTEGER NOT NULL)'},
  {sql:`INSERT INTO storage_archive_target VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET expired=excluded.expired
   WHERE digest=excluded.digest AND expired<=excluded.expired`,params:[identity(ref),ref.digest,Number(expired)],expect:1}]
}
export function fencedCopy(ref:ArchiveRef,steps:Step[]):Step[]{
 if(!steps.length||steps.length>62||steps.some(s=>s.group))throw Error('invalid fenced copy')
 return [...targetFence(ref,false),...steps]
}
export class ArchivePump {
 private source:DataStore
 private partitions:Partitions
 private adapter:ArchiveAdapter
 private running=false
 private batch=1
 constructor(source:DataStore,partitions:Partitions,adapter:ArchiveAdapter){
  this.source=source;this.partitions=partitions;this.adapter=adapter
 }
 async status(){
  return requireCommit(await this.source.read([{sql:`SELECT COUNT(*) pending,MIN(due) oldest,COUNT(CASE WHEN due<=${now} AND expires<=${now} THEN 1 END) ready FROM storage_archive`}],low))[0][0]
 }
 // Caller supplies wakeups and periodic scans. Bound one slice, never a permanent loop.
 async tick(signal?:AbortSignal){
  if(this.running)throw Error('archive busy')
  this.running=true
  let completed=0,failed=0
  const start=performance.now()
  try{
   const pressure=await underPressure(this.source)
   if(pressure)this.batch=1
   for(let i=0;i<this.batch&&!signal?.aborted;i++){
    if(i&&performance.now()-start>40)break
    const head=requireCommit(await this.source.read([{sql:`SELECT id,k,rev,digest,part,attempt FROM storage_archive WHERE due<=${now} AND expires<=${now} ORDER BY due,id LIMIT 1`}],low))[0][0]
    if(!head)break
    const ref:ArchiveRef=Object.freeze({key:head.k,revision:head.rev,digest:head.digest,partition:head.part})
    if(head.id!==identity(ref))throw Error('archive identity mismatch')
    const claim=randomUUID()
    const acquired=await this.source.write([{sql:`UPDATE storage_archive SET claim=?,expires=${now}+30000 WHERE id=? AND expires<=${now} AND due<=${now}`,params:[claim,head.id],expect:1}],{...low,id:`archive:claim:${claim}`})
    if(acquired.status==='conflict')continue
    requireCommit(acquired)
    try{
     await this.move(ref,claim,signal);completed++
    }catch(e){
     if(signal?.aborted){
      await checked(this.source,`archive:release:${claim}`,[{sql:'UPDATE storage_archive SET expires=0,claim=NULL WHERE id=? AND claim=?',params:[head.id,claim],expect:1}])
      break
     }
     failed++
     try{this.adapter.alert(ref,e instanceof Error?e.message:'archive unavailable')}catch{}
     const delay=Math.min(60000,250*2**Math.min(head.attempt,8))
     const retry=await this.source.write([{sql:`UPDATE storage_archive SET attempt=attempt+1,due=${now}+?,expires=0,claim=NULL WHERE id=? AND claim=?`,params:[delay,head.id,claim],expect:1}],{...low,id:`archive:retry:${claim}`})
     if(retry.status!=='conflict')requireCommit(retry)
     break
    }
   }
   this.batch=pressure||failed||performance.now()-start>40?1:Math.min(8,this.batch+1)
   return {completed,failed,nextBatch:this.batch}
  }finally{this.running=false}
 }
 private async move(ref:ArchiveRef,claim:string,signal?:AbortSignal){
  const id=identity(ref)
  const plan=await this.adapter.plan(ref)
  const fence:Step={sql:`DELETE FROM storage_archive WHERE id=? AND claim=? AND expires>${now}`,params:[id,claim],expect:1}
  const phase=(name:ArchivePhase)=>{
   if(process.env.TEST_CANDIDATE_SNAPSHOT)(globalThis as any).__archivePhase?.(name)
   if(name!=='cleaned'&&signal?.aborted)throw Error('cancelled')
  }
  if(signal?.aborted)throw Error('cancelled')
  if('expired' in plan){
   // Business must already have an irreversible same-version expiry marker. Confirm it
   // under this lease before touching cold data. Never delete hot detail in this branch.
   if(!/^\s*UPDATE\b/i.test(plan.expired.sql)||!/^\s*DELETE\b/i.test(plan.coldDelete.sql))throw Error('expiry fence required')
   const marker=structuredClone(conditional(plan.expired))
   const purge:Step=structuredClone(conditional(plan.coldDelete))
   delete purge.expect // zero rows is valid when the delayed copy has not arrived
   await checked(this.source,`archive:expire-check:${claim}`,[marker,{sql:`UPDATE storage_archive SET id=id WHERE id=? AND claim=? AND expires>${now}`,params:[id,claim],expect:1}])
   await this.partitions.expire(ref.partition,archiveOperationId(ref),ref.digest,async cold=>{
    const op=`archive:expire:${id}`
    await checked(cold,op,[...targetFence(ref,true),purge])
    const rows=requireCommit(await cold.read([{sql:'SELECT digest FROM storage_archive_target WHERE id=? AND expired=1',params:[id]}],low))[0]
    if(rows.length!==1||rows[0].digest!==ref.digest)throw Error('expiry fence missing')
   })
   if(signal?.aborted)throw Error('cancelled')
   await checked(this.source,`archive:expire-ack:${claim}`,[marker,fence])
   return
  }
  if('superseded' in plan){
   // The business fence must prove a newer durable version exists; never delete source here.
   if(!/^\s*UPDATE\b/i.test(plan.superseded.sql))throw Error('supersession fence required')
   await checked(this.source,`archive:superseded:${claim}`,[conditional(plan.superseded),fence]);return
  }
  const op=archiveOperationId(ref)
  if(!plan.write.length||plan.write.length>64||plan.write.some(s=>s.group)||plan.verify.group||!/^\s*SELECT\b/i.test(plan.verify.sql))throw Error('invalid archive plan')
  if(!plan.authorize||!/^\s*UPDATE\b/i.test(plan.authorize.sql)||typeof plan.checkBody!=='function')throw Error('archive authority and body check required')
  const authorize=structuredClone(conditional(plan.authorize))
  const verify=structuredClone(plan.verify),checkBody=plan.checkBody
  const mutations=Array.isArray(plan.remove)?plan.remove:[plan.remove]
  if(!mutations.length||mutations.length>8)throw Error('archive cleanup limit')
  const remove=structuredClone(mutations.map(conditional))
  await this.partitions.copy(ref.partition,op,async cold=>{
   const {token,generation}=await this.partitions.instance(ref.partition,cold)
   const binding=[id,ref.partition,token,generation,op,ref.digest]
   await checked(this.source,`archive:pin:${claim}`,[
    {sql:`INSERT INTO storage_archive_binding VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET id=excluded.id WHERE part=excluded.part AND token=excluded.token AND generation=excluded.generation AND op=excluded.op AND digest=excluded.digest`,params:binding,expect:1},
    {sql:`UPDATE storage_archive SET id=id WHERE id=? AND claim=? AND expires>${now} AND part=? AND digest=?`,params:[id,claim,ref.partition,ref.digest],expect:1},authorize])
   const prior:Result=await cold.lookup(op)
   if(prior.status!=='committed'&&prior.status!=='unknown')throw Error('cold unavailable')
   // The same ID and canonical plan are required even after a positive lookup.
   await checked(cold,op,plan.write)
   phase('copied')
   const state=await inspectTarget(cold,ref,verify,checkBody)
   if(state.status==='unknown')throw Error('cold unavailable')
   if(state.status!=='verified')throw Error('cold verification mismatch')
   phase('verified')
   const proof=hash(...binding)
   await checked(this.source,`archive:proof:${claim}`,[
    {sql:`INSERT INTO storage_archive_proof VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET id=excluded.id WHERE part=excluded.part AND digest=excluded.digest AND proof=excluded.proof`,params:[id,ref.partition,ref.digest,proof],expect:1},
    {sql:`UPDATE storage_archive SET proof=? WHERE id=? AND claim=? AND expires>${now} AND (proof IS NULL OR proof=?)`,params:[proof,id,claim,proof],expect:1}])
   phase('proved')
   const final=await inspectTarget(cold,ref,verify,checkBody)
   if(final.status!=='verified')throw Error('cold verification changed')
   const current=await this.partitions.instance(ref.partition,cold)
   if(current.token!==token||current.generation!==generation)throw Error('partition changed')
   if(signal?.aborted)throw Error('cancelled')
   await checked(this.source,`archive:clean:${claim}`,[authorize,...remove,{...fence,sql:fence.sql+` AND proof=? AND k=? AND rev=? AND digest=? AND part=?
    AND EXISTS(SELECT 1 FROM storage_archive_proof WHERE id=? AND part=? AND digest=? AND proof=?)
    AND EXISTS(SELECT 1 FROM storage_archive_binding WHERE id=? AND part=? AND token=? AND generation=? AND op=? AND digest=?)`,
    params:[id,claim,proof,ref.key,ref.revision,ref.digest,ref.partition,id,ref.partition,ref.digest,proof,...binding]}])
   phase('cleaned')
  },()=>{throw Error('archive expired')})
 }
}
