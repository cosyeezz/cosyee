import type {SliceTrace,Stage} from './diagnostics.ts'
import {randomUUID} from 'node:crypto'
import type {DataStore} from '../storage/v1/index.ts'
import {archiveFence,scopeKey,type ArchiveGate,type ArchiveChannel} from './archivegate.ts'
import {commit,digest,ensureSchema} from './ledger.ts'
import {copyBatch} from './coldbatch.ts'

type Row={k:string;t:number;v:number;h:string;body:string;dataOwner:string}
// Same protected month only. Neither the source transaction nor a lease spans a pool switch.
export async function archiveGroup(hot:DataStore,gate:ArchiveGate,channel:ArchiveChannel,rows:Row[],month:string,clock:number,leaseMs:number,schema:string[],trace?:SliceTrace){
 const measure=<T>(stage:Stage,run:()=>Promise<T>)=>trace?trace.time(stage,run):run()
 if(!gate.withBatch||!gate.holdUnknown||!gate.waitCold||rows.length>16||!channel.ready)return 0
 const revisions=new Map<string,number|undefined>()
 const entries=[]
 for(const {k,t,v,h,body,dataOwner} of rows){
  const identity=Object.freeze({source:gate.source,owner:dataOwner,policy:gate.policy}),scope=scopeKey(identity)
  if(!revisions.has(scope))revisions.set(scope,await measure('authority',()=>gate.current(identity)))
  const revision=revisions.get(scope)
  if(!revision||revision<1||!Number.isSafeInteger(revision))continue
  const ref=Object.freeze({k,t,v,h,month,id:`cold:fenced:${month}:${k}:${v}`,owner:dataOwner})
  entries.push({ref,scope,revision,body,owner:randomUUID()})
 }
 if(!entries.length||!channel.ready)return 0
 // Scope keys include the complete data owner. Never pool two owners' rights.
 const checks=[...new Map(entries.map(e=>[e.scope,e])).values()]
 const access=await hot.read(checks.map(({scope,revision})=>({sql:'SELECT 1 FROM usage_archive_access WHERE scope=? AND revision=? AND allowed=1',params:[scope,revision]})))
 if(access.status!=='committed')throw Error(access.status)
 const allowed=new Set(checks.filter((_,i)=>access.rows[i]?.length===1).map(e=>e.scope))
 const items=entries.filter(e=>allowed.has(e.scope))
 trace?.skip('no-authority',rows.length-items.length)
 if(!items.length||!channel.ready)return 0
 let moved=0
 await gate.withBatch(Object.freeze(items.map(x=>x.ref)),async(cold,targets,attemptId)=>{
  if(targets.length!==items.length||!attemptId||Buffer.byteLength(attemptId)>256)throw Error('archive evidence unavailable')
  const plans=items.map(({ref,scope,revision,owner,body},i)=>archiveFence(ref,targets[i],scope,revision,owner,leaseMs,clock,body))
  await measure('claimFull',()=>commit(hot,plans.flatMap(p=>p.claim),randomUUID(),4))
  try{
   await ensureSchema(cold,schema,4)
   const port=gate.coldBatch?.(cold)
   if(port){
    // Same rows, original IDs and SQL as below, but one FULL and one lookup for the slice.
    const batch=items.map(({ref:{k,t,v,h,id},body})=>({id,steps:[{sql:'INSERT INTO detail SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM usage_expired WHERE k=? AND v>=?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,h=excluded.h,body=excluded.body WHERE detail.v<excluded.v',params:[k,t,v,h,body,k,v],expect:1}]}))
    await measure('coldSpan',()=>copyBatch(port,batch,measure))
   }else{
   // Two rows relay on the single cold writer: while one original ID is looked up, the
   // next row is already queued. Each row keeps its own FULL, original ID and lookup.
   let next=0,stop=false,failure:Error|undefined
   const unresolved:string[]=[]
   const find=async(id:string)=>(await measure('lookup',async()=>cold.lookup(id)).catch(()=>undefined))?.status==='committed'
   const relay=async()=>{
    while(!stop&&next<items.length){
     const {ref:{k,t,v,h,id},body}=items[next++]
     const copy=await measure('coldFull',async()=>cold.write([{sql:'INSERT INTO detail SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM usage_expired WHERE k=? AND v>=?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,h=excluded.h,body=excluded.body WHERE detail.v<excluded.v',params:[k,t,v,h,body,k,v],expect:1}],{id,durability:'full',priority:4})).catch(()=>undefined)
     if(copy?.status==='conflict'||copy?.status==='rolledBack'){stop=true;failure??=Error(copy.status)}
     else if(!await find(id)){
      stop=true
      if(copy?.status==='committed'||copy?.status==='duplicate')failure??=Error('archive receipt unavailable')
      else unresolved.push(id)
     }
    }
   }
   await measure('coldSpan',async()=>{
    do{
     stop=false
     // Both settle before any lease can be released or the borrowed pool returned.
     await Promise.all([relay(),relay()])
     // No write retry and no second pool borrow. One wait at a time; the notification
     // only wakes a lookup. Resolve every ambiguous ID before reporting a failure.
     for(const id of unresolved.splice(0))do{
      try{await gate.waitCold!(id)}catch{await new Promise<never>(()=>{})}
     }while(!await find(id))
    }while(!failure&&next<items.length)
   })
   if(failure)throw failure
   }
   const copies=await measure('verify',()=>cold.read(items.map(({ref:{k,t,v,h}})=>({sql:'SELECT body FROM detail WHERE k=? AND t=? AND v=? AND h=? LIMIT 2',params:[k,t,v,h]}))))
   if(copies.status!=='committed'||items.some(({body,ref},i)=>copies.rows[i]?.length!==1||copies.rows[i][0].body!==body||digest(body)!==ref.h))throw Error('archive mismatch')
   if(!channel.ready)throw Error('archive command unresolved')
  }catch(error){
   await commit(hot,items.map(({ref,owner})=>({sql:'UPDATE archive SET expires=0 WHERE k=? AND owner=?',params:[ref.k,owner]})),randomUUID(),4)
   throw error
  }
  // The isolated provider holds the whole batch. Never retry, clear leases or return
  // from the protected callback on an ambiguous final write. No production adapter.
  const decision=JSON.stringify([attemptId,items.map(({ref,scope,revision,owner},i)=>[ref,scope,revision,owner,targets[i]])])
  // Prove under the same lease and transaction as the final CAS. A stale
  // pending row rolls back all proofs, location changes and detail deletions.
  const finish=[...plans.map(p=>p.prove),...plans.flatMap(p=>p.finish)]
  finish.push({sql:'SELECT ? AS decision',params:[decision]})
  let result=await measure('finishFull',async()=>hot.write(finish,{id:attemptId,durability:'full',priority:4})).catch(()=>undefined)
  if(result?.status==='conflict'||result?.status==='rolledBack')throw Error(result.status)
  while(result?.status!=='committed'||result.rows?.at(-1)?.length!==1||result.rows.at(-1)?.[0]?.decision!==decision){
   // A provider notification is not proof. Independently check the original hot
   // receipt and keep the callback pinned even if the notification channel dies.
   try{await gate.holdUnknown!(attemptId,decision)}catch{await new Promise<never>(()=>{})}
   try{result=await hot.lookup(attemptId)}catch{result=undefined}
  }
  moved=items.length
 })
 return moved
}
