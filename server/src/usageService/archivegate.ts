import type {DataStore,Step} from '../storage/v1/index.ts'
import type {ColdBatchPort} from './coldbatch.ts'

type Target=Readonly<{instance:string;directoryToken:string;coldOwner:string;generation:string;fileIdentity:string;restoreWatermark:number;authorizationFloor:number;state:'ready';operationId:string}>
type Ref=Readonly<{k:string;t:number;v:number;h:string;month:string;id:string;owner:string}>
type Scope=Readonly<{source:string;owner:string;policy:string}>
type Decision=Scope&Readonly<{command:string;previous:number;revision:number;allowed:boolean}>
export interface ArchiveGate {
 readonly source:string
 readonly policy:string
 connect(publish:(decision:Decision)=>Promise<void>):()=>void
 current(scope:Scope):Promise<number|undefined>
 // Attest the actual store and exclude replacement, restore, competing writes
 // and retirement until run settles, including source FULL commit/lookup.
 withTarget(ref:Ref,run:(store:DataStore,target:Target)=>Promise<void>):Promise<void>
 // Isolated prototype only. The provider must protect every ref until the final decision.
 // Wait for a signal to recheck, never treat this signal as the decision itself.
 waitCold?(originalId:string):Promise<void>
 holdUnknown?(attemptId:string,decision:string):Promise<void>
 withBatch?(refs:readonly Ref[],run:(store:DataStore,targets:readonly Target[],attemptId:string)=>Promise<void>):Promise<void>
 // Optional atomic batch write for the attested store. Absent: one FULL per original ID.
 coldBatch?(store:DataStore):ColdBatchPort|undefined
}
export const gateSchema=[
 `CREATE TABLE IF NOT EXISTS usage_archive_access(scope TEXT PRIMARY KEY,allowed INTEGER NOT NULL,revision INTEGER NOT NULL)`,
 `CREATE TABLE IF NOT EXISTS usage_archive_pending(slot INTEGER PRIMARY KEY,command TEXT NOT NULL)`,
 `CREATE TABLE IF NOT EXISTS usage_archive_binding(k TEXT PRIMARY KEY,v INTEGER NOT NULL,h TEXT NOT NULL,month TEXT NOT NULL,proof TEXT NOT NULL,target TEXT NOT NULL,scope TEXT NOT NULL,revision INTEGER NOT NULL)`]
const clear=`NOT EXISTS(SELECT 1 FROM usage_archive_pending)`
const token=(s:string)=>typeof s==='string'&&s.trim().length>0&&s.length<=256
export function scopeKey({source,owner,policy}:Scope){
 if(![source,owner,policy].every(token))throw Error('invalid archive scope')
 return JSON.stringify([source,owner,policy])
}
// A single durable inbox bounds outstanding commands. A lost response leaves
// cleanup blocked across restarts until the host replays the identical command.
export class ArchiveChannel {
 private busy=false
 private disconnect?:()=>void
 private hot:DataStore
 constructor(hot:DataStore){this.hot=hot}
 start(gate:ArchiveGate){this.disconnect=gate.connect(command=>this.publish(command))}
 stop(){this.disconnect?.();this.disconnect=undefined}
 get ready(){return !!this.disconnect&&!this.busy}
 private async publish(decision:Decision){
  if(!this.ready)throw Error('archive channel unavailable')
  const {command,previous,revision,allowed}=decision,scope=scopeKey(decision)
  if(!token(command)||!Number.isSafeInteger(previous)||previous<0||!Number.isSafeInteger(revision)||revision<=previous||typeof allowed!=='boolean')throw Error('invalid archive command')
  const id=`usage:access:${command}`,value=JSON.stringify([scope,previous,revision,allowed])
  const envelope=JSON.stringify([command,value])
  this.busy=true
  try{
   const send=async(suffix:string,steps:Step[])=>{
    const operation=suffix?`usage:access-${suffix}:${command}`:id
    let r=await this.hot.write(steps,{id:operation,durability:'full',priority:2})
    if(r.status==='unknown')r=await this.hot.lookup(operation)
    if(r.status!=='committed'&&r.status!=='duplicate')throw Error(r.status)
    return r
   }
   const receipt=await this.hot.lookup(id)
   if(receipt.status==='committed'){
    if(receipt.rows[1]?.[0]?.value!==value)throw Error('conflict')
   }else{
    if(receipt.status!=='unknown')throw Error(receipt.status)
    await send('prepare',[{sql:`INSERT INTO usage_archive_pending SELECT 1,? WHERE ${clear} AND COALESCE((SELECT revision FROM usage_archive_access WHERE scope=?),0)=?`,params:[envelope,scope,previous],expect:1}])
    const result=await send('',[
     {sql:`INSERT INTO usage_archive_access SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM usage_archive_pending WHERE slot=1 AND command=?) AND COALESCE((SELECT revision FROM usage_archive_access WHERE scope=?),0)=?
      ON CONFLICT(scope) DO UPDATE SET allowed=excluded.allowed,revision=excluded.revision`,params:[scope,Number(allowed),revision,envelope,scope,previous],expect:1},
     {sql:'SELECT ? AS value',params:[value]}])
    if(result.rows[1]?.[0]?.value!==value)throw Error('conflict')
   }
   await send('ack',[{sql:'DELETE FROM usage_archive_pending WHERE slot=1 AND command=?',params:[envelope],expect:1}])
  }finally{this.busy=false}
 }
}
const now=`CAST(unixepoch('subsec')*1000 AS INTEGER)`
export function archiveFence(ref:Ref,target:Target,scope:string,revision:number,owner:string,leaseMs:number,clock:number,body:string){
 const {k,t,v,h,month,id}=ref
 const tokens=[target.instance,target.directoryToken,target.coldOwner,target.generation,target.fileIdentity]
 if(!tokens.every(token)||target.directoryToken!==target.coldOwner||target.operationId!==id||target.state!=='ready'||
    !Number.isSafeInteger(target.restoreWatermark)||target.restoreWatermark<1||!Number.isSafeInteger(target.authorizationFloor)||
    target.authorizationFloor<1||target.authorizationFloor>revision)throw Error('archive evidence unavailable')
 const binding=JSON.stringify([...tokens,target.restoreWatermark])
 const access=`${clear} AND EXISTS(SELECT 1 FROM usage_archive_access WHERE scope=? AND allowed=1 AND revision=?)`
 const source=`EXISTS(SELECT 1 FROM head JOIN detail USING(k,t,v,h) WHERE k=? AND t=? AND v=? AND h=? AND owner=? AND location='hot') AND NOT EXISTS(SELECT 1 FROM pending WHERE k=?)`
 const claim:Step[]=[
  {sql:`INSERT INTO archive SELECT ?,?,?,?,NULL,?,${now}+? WHERE ${source} AND ${access}
   ON CONFLICT(k) DO UPDATE SET v=excluded.v,h=excluded.h,month=excluded.month,proof=NULL,owner=excluded.owner,expires=excluded.expires
   WHERE archive.v<excluded.v OR (archive.v=excluded.v AND archive.h=excluded.h AND archive.month=excluded.month AND (archive.proof IS NULL OR archive.proof=?) AND archive.expires<=?
    AND EXISTS(SELECT 1 FROM usage_archive_binding b WHERE b.k=archive.k AND b.v=archive.v))`,
   params:[k,v,h,month,owner,leaseMs,k,t,v,h,ref.owner,k,scope,revision,id,clock],expect:1},
  // Pin before first copy. Even reauthorization cannot rebind this revision.
  {sql:`INSERT INTO usage_archive_binding VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,h=excluded.h,month=excluded.month,proof=excluded.proof,target=excluded.target,scope=excluded.scope,revision=excluded.revision
   WHERE v<excluded.v OR (v=excluded.v AND h=excluded.h AND month=excluded.month AND proof=excluded.proof AND target=excluded.target AND scope=excluded.scope)`,params:[k,v,h,month,id,binding,scope,revision],expect:1}]
 const prove:Step={sql:`UPDATE archive SET proof=? WHERE k=? AND v=? AND h=? AND month=? AND owner=? AND expires>${now} AND ${access}`,params:[id,k,v,h,month,owner,scope,revision],expect:1}
 // Evaluate at execution, not when the lease/plan is created. Either table fences the entire source.
 const legacyOnly=`NOT EXISTS(SELECT 1 FROM main.sqlite_master WHERE name COLLATE NOCASE IN ('usage_source_attempt','usage_source_decision'))`
 const finish:Step[]=[
  {sql:`UPDATE head SET location=? WHERE k=? AND t=? AND v=? AND h=? AND owner=? AND location='hot'
   AND ${legacyOnly} AND NOT EXISTS(SELECT 1 FROM pending WHERE k=?) AND ${access}
   AND EXISTS(SELECT 1 FROM archive JOIN usage_archive_binding USING(k,v,h,month,proof)
    WHERE k=? AND v=? AND h=? AND month=? AND proof=? AND owner=? AND expires>${now} AND target=? AND scope=? AND revision=?)`,
   params:[month,k,t,v,h,ref.owner,k,scope,revision,k,v,h,month,id,owner,binding,scope,revision],expect:1},
  {sql:`DELETE FROM detail WHERE k=? AND t=? AND v=? AND h=? AND body=? AND ${legacyOnly}`,params:[k,t,v,h,body],expect:1}]
 return {claim,prove,finish}
}
