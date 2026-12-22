import {archiveOperationId,inspectTarget,ArchivePump,underPressure,jobRef,type ArchiveJob,type ArchiveProof,type ArchiveAdapter,type BodyCheck} from './archive.ts'
import type {DataStore,Step} from './core.ts'
import type {BatchStore} from './batch.ts'
import {Partitions,partitionKey} from './partitions.ts'
import type {ArchiveTasks,PartitionAccess,TierPorts} from './tier-contract.ts'
export type * from './tier-contract.ts'
export {enqueueStep,jobRef,fencedCopy,type ArchiveJob,type ArchiveProof,archiveOperationId,commitWithArchive,initializeArchive,stageArchive,ArchivePump} from './archive.ts'
export {Partitions,type InstancePin,type TargetBinding,type RecoveryGuard} from './partitions.ts'
export {mockStore} from './mock.ts'

function ports(pool:PartitionAccess,tasks:ArchiveTasks,recover:(key:string)=>Promise<void>,
 pressure:(store:DataStore)=>Promise<boolean>):TierPorts{
 const active=new Set<string>()
 // Shared budget per adapter, not an unbounded map of partition names.
 let budget=1
 return {partitions:pool,tasks,receipts:{
  async commit(ref,steps){
   const id=archiveOperationId(ref)
   if(!steps.length||steps.length>64||steps.some(s=>s.group))throw Error('invalid archive plan')
   const plan=structuredClone(steps)
   if(pool instanceof Partitions)return pool.copy<import('./core.ts').Result>(ref.partition,id,
    s=>s.write(plan,{priority:4,durability:'full',id}),()=>({status:'conflict',rows:[]}))
   return pool.use(ref.partition,s=>s.write(plan,{priority:4,durability:'full',id}),true)
  },
  async reconcile(ref,verify,checkBody){
   const operationId=archiveOperationId(ref)
   const copy={...ref},query=structuredClone(verify)
   try{return await pool.use(copy.partition,s=>inspectTarget(s,copy,query,checkBody))}
   catch{return {operationId,status:'unknown'}}
  }
 },care:{recover,async maintain(key,plan,signal){
  partitionKey(key)
  if(signal?.aborted)return {status:'cancelled',rows:[]}
  if(active.has(key)||active.size>=8)return {status:'overloaded',rows:[]}
  active.add(key)
  const start=performance.now()
  try{
   return await pool.use(key,async store=>{
    const busy=await pressure(store)
    const limit=busy?1:budget
    const batch=await plan(limit)
    if(!batch)return null
    if(!batch.id||batch.id.length>400||!batch.steps.length||batch.steps.length>limit||batch.steps.some(x=>x.group))throw Error('maintenance limit')
    const result=await store.write(batch.steps,{id:`tier:maint:${batch.id}`,priority:4,durability:'full',signal,timeoutMs:5000})
    budget=busy||performance.now()-start>40||!['committed','duplicate'].includes(result.status)?1:Math.min(8,limit+1)
    return result
   })
  }finally{active.delete(key)}
 }}}
}
export function tierPorts(source:DataStore,pool:Partitions,adapter:ArchiveAdapter):TierPorts{
 return ports(pool,new ArchivePump(source,pool,adapter),key=>pool.recover(key),underPressure)
}
// Evidence for the caller, never an authority to delete. The pump independently rechecks it.
export async function lookupProof(receipts:TierPorts['receipts'],job:ArchiveJob,verify:Step,checkBody?:BodyCheck):Promise<ArchiveProof|'unknown'|'conflict'>{
 const {id,key,revision,digest}=job
 const state=await receipts.reconcile(jobRef(job),verify,checkBody)
 if(state.status!=='verified')return state.status
 return Object.freeze({id,key,revision,digest,operationId:state.operationId})
}

// Inject an interpreter per key and deterministic resumable task slices. No SQL parser,
// file creation or timer. Reuse the same fixture object to simulate process restart.
export interface MockTierState {
 stores:Map<string,BatchStore>
 pending:Array<(signal?:AbortSignal)=>Promise<void>>
}
export function mockTier(factory:(key:string)=>BatchStore,state:MockTierState={stores:new Map(),pending:[]},limit=3):TierPorts{
 if(!Number.isInteger(limit)||limit<1||limit>8)throw Error('partition limit')
 const refs=new Map<string,number>()
 const access:PartitionAccess={async use(key,fn,create=false){
  partitionKey(key)
  const count=refs.get(key)??0
  if((!count&&refs.size>=limit)||count>=128)throw Error('partition overloaded')
  if(!state.stores.has(key)&&create)state.stores.set(key,factory(key))
  const store=state.stores.get(key)
  if(!store)throw Error('partition absent')
  refs.set(key,count+1)
  try{return await fn(store)}finally{
   const remaining=refs.get(key)!-1
   if(remaining)refs.set(key,remaining);else refs.delete(key)
  }
 }}
 let running=false
 return ports(access,{
  async status(){return {pending:state.pending.length,oldest:state.pending.length?0:null,ready:state.pending.length}},
  async tick(signal){
   if(running)throw Error('archive busy')
   const result={completed:0,failed:0,nextBatch:1}
   if(!state.pending.length||signal?.aborted)return result
   running=true
   try{await state.pending[0](signal);if(!signal?.aborted){state.pending.shift();result.completed++}}
   catch{result.failed++}finally{running=false}
   return result
  }
 },async key=>{
  if(refs.has(key))throw Error('partition busy')
  await access.use(key,async()=>{})
 },async()=>false)
}
