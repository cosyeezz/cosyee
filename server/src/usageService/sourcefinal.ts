import {createHash} from 'node:crypto'
import type {DataStore,Result,Step} from '../storage/v1/index.ts'
import {keys as sourceKeys,sourceCommandText,sourceProof,type SourceCommand} from './sourceproof.ts'

// Isolated formal source-finality candidate. It is not imported by Ledger or any
// production entry. Only fresh synthetic stores and explicit test doubles are used.
const sha=(s:string)=>createHash('sha256').update(s).digest('hex')
const token=(x:unknown)=>typeof x==='string'&&x.trim().length>0&&x.length<=256
const now=`CAST(unixepoch('subsec')*1000 AS INTEGER)`
const outcomeSchema=`CREATE TABLE IF NOT EXISTS usage_source_decision(attempt_id TEXT PRIMARY KEY,command_digest TEXT NOT NULL,outcome TEXT NOT NULL,decision TEXT NOT NULL) WITHOUT ROWID`
const bindSchema=`CREATE TABLE IF NOT EXISTS usage_source_attempt(attempt_id TEXT PRIMARY KEY,command TEXT NOT NULL,digest TEXT NOT NULL) WITHOUT ROWID`
const prepared=new WeakSet<DataStore>()
const bindId=(attemptId:string)=>'usage:source-bind:'+sha(JSON.stringify(['usage-source-bind-v1',attemptId]))
const negativeId=(attemptId:string)=>'usage:source-negative:'+sha(JSON.stringify(['usage-source-negative-v1',attemptId]))
const sourceId=(command:SourceCommand)=>sourceProof(command).id
const monthOf=(c:SourceCommand)=>c.partition.slice(1,5)+'-'+c.partition.slice(5)
const targetBinding=(c:SourceCommand)=>JSON.stringify([c.partition,c.token,c.owner,c.generation,`${c.device}:${c.inode}`,c.watermark])
const commandDigest=(text:string)=>sha(text)
const bodyDigest=(body:string)=>createHash('sha256').update(body).digest('hex')
const makeDecision=(command:SourceCommand,outcome:'positive'|'negative',detail:string)=>JSON.stringify(['usage-source-decision-v1',outcome,sourceKeys.map(k=>command[k]),detail])
type DecisionRow=Readonly<Record<string,unknown>>
const decisionStep=(command:SourceCommand,outcome:'positive'|'negative',detail:string,decision:string):Step=>({
 sql:`SELECT ${sourceKeys.map(k=>`? AS "${k}"`).join(',')},? AS outcome,? AS detail,? AS decision`,
 params:[...sourceKeys.map(k=>command[k]),outcome,detail,decision]
})
function sameBindRow(row:unknown,attemptId:string,command:string,digest:string){
 if(!row||typeof row!=='object'||Array.isArray(row))return false
 const r=row as Record<string,unknown>,names=Object.keys(r)
 return names.length===3&&r.attempt_id===attemptId&&r.command===command&&r.digest===digest
}
function sameDecisionRow(row:unknown,command:SourceCommand,outcome:'positive'|'negative',detail:string,decision:string){
 if(!row||typeof row!=='object'||Array.isArray(row))return false
 const r=row as DecisionRow,names=Object.keys(r)
 if(names.length!==sourceKeys.length+3)return false
 for(const k of sourceKeys)if(r[k]!==command[k])return false
 return r.outcome===outcome&&r.detail===detail&&r.decision===decision
}
function validDecisionText(command:SourceCommand,outcome:unknown,detail:unknown,decision:unknown){
 if((outcome!=='positive'&&outcome!=='negative')||!token(detail)||typeof decision!=='string')return false
 return decision===makeDecision(command,outcome,detail as string)
}
async function ensureSchema(hot:DataStore){
 if(prepared.has(hot))return
 let r=await hot.write([{sql:bindSchema},{sql:outcomeSchema}],{id:'usage:source-schema:v1',durability:'full',priority:4})
 if(r.status==='unknown')r=await hot.lookup('usage:source-schema:v1')
 if(r.status!=='committed'&&r.status!=='duplicate')throw Error('source schema unavailable')
 prepared.add(hot)
}
function fail(result:Result){
 if(result.status==='conflict')throw Error('conflict')
 if(result.status==='unknown')throw Error('unresolved source decision')
 throw Error('unresolved source decision: '+result.status)
}
async function writeDecision(hot:DataStore,steps:Step[],id:string){
 let r=await hot.write(steps,{id,durability:'full',priority:4})
 if(r.status==='unknown')r=await hot.lookup(id)
 if(r.status!=='committed'&&r.status!=='duplicate')fail(r)
 return r
}
export type SourceBinding=Readonly<{attemptId:string;command:string;digest:string;id:string;status:'committed'|'duplicate'}>
export async function bindSource(hot:DataStore,original:SourceCommand):Promise<SourceBinding>{
 sourceProof(original)
 await ensureSchema(hot)
 const attemptId=original.attemptId,command=sourceCommandText(original),digest=commandDigest(command),id=bindId(attemptId)
 const steps:Step[]=[
  {sql:'INSERT INTO usage_source_attempt VALUES(?,?,?)',params:[attemptId,command,digest],expect:1},
  {sql:'SELECT ? AS attempt_id,? AS command,? AS digest',params:[attemptId,command,digest]}
 ]
 let r=await hot.write(steps,{id,durability:'full',priority:4})
 if(r.status==='unknown')r=await hot.lookup(id)
 if(r.status==='committed'||r.status==='duplicate'){
  const row=r.rows?.at(-1)?.[0]
  if(!sameBindRow(row,attemptId,command,digest))throw Error('unresolved source binding')
  return {attemptId,command,digest,id,status:r.status}
 }
 if(r.status==='conflict')throw Error('conflict')
 throw Error('unresolved source binding')
}
export type SourceDecision=Readonly<{attemptId:string;outcome:'positive'|'negative';detail:string;decision:string;id:string}>
export async function finalizePositive(hot:DataStore,input:{command:SourceCommand;leaseOwner:string;body:string;detail?:string}):Promise<SourceDecision>{
 const {command,leaseOwner,body}=input,detail=input.detail??'positive'
 sourceProof(command)
 if(!token(leaseOwner))throw Error('invalid source lease')
 if(typeof body!=='string'||bodyDigest(body)!==command.digest)throw Error('invalid source body')
 if(!token(detail))throw Error('invalid source decision')
 await ensureSchema(hot)
 const commandText=sourceCommandText(command),cd=commandDigest(commandText),attemptId=command.attemptId
 const decision=makeDecision(command,'positive',detail),id=sourceId(command)
 const parts=JSON.parse(command.scope) as string[],dataOwner=parts[1],month=monthOf(command),target=targetBinding(command)
 const access=`NOT EXISTS(SELECT 1 FROM usage_archive_pending) AND EXISTS(SELECT 1 FROM usage_archive_access WHERE scope=? AND allowed=1 AND revision=?)`
 const steps:Step[]=[
  {sql:`INSERT INTO usage_source_decision(attempt_id,command_digest,outcome,decision)
   SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM usage_source_attempt WHERE attempt_id=? AND command=? AND digest=?)
   AND NOT EXISTS(SELECT 1 FROM usage_source_decision WHERE attempt_id=?)`,
   params:[attemptId,cd,'positive',decision,attemptId,commandText,cd,attemptId],expect:1},
  {sql:`UPDATE head SET location=?
   WHERE k=? AND v=? AND h=? AND owner=? AND location='hot'
   AND NOT EXISTS(SELECT 1 FROM pending WHERE k=?) AND ${access}
   AND EXISTS(SELECT 1 FROM archive a JOIN usage_archive_binding b
    ON b.k=a.k AND b.v=a.v AND b.h=a.h AND b.month=a.month AND b.proof=a.proof
    WHERE a.k=? AND a.v=? AND a.h=? AND a.month=? AND a.proof=? AND a.owner=? AND a.expires>${now}
    AND b.target=? AND b.scope=? AND b.revision=?)`,
   params:[month,command.key,command.revision,command.digest,dataOwner,command.key,command.scope,command.policyRevision,
    command.key,command.revision,command.digest,month,command.operationId,leaseOwner,target,command.scope,command.policyRevision],expect:1},
  {sql:`DELETE FROM detail WHERE k=? AND v=? AND h=? AND body=?
   AND EXISTS(SELECT 1 FROM usage_source_decision WHERE attempt_id=? AND command_digest=? AND outcome='positive' AND decision=?)`,
   params:[command.key,command.revision,command.digest,body,attemptId,cd,decision],expect:1},
  decisionStep(command,'positive',detail,decision)
 ]
 const r=await writeDecision(hot,steps,id),row=r.rows?.at(-1)?.[0]
 if(!sameDecisionRow(row,command,'positive',detail,decision))throw Error('unresolved source decision')
 return {attemptId,outcome:'positive',detail,decision,id}
}
export async function finalizeNegative(hot:DataStore,input:{command:SourceCommand;reason:string}):Promise<SourceDecision>{
 const {command,reason}=input
 sourceProof(command)
 if(!token(reason))throw Error('invalid source reason')
 await ensureSchema(hot)
 const commandText=sourceCommandText(command),cd=commandDigest(commandText),attemptId=command.attemptId
 const decision=makeDecision(command,'negative',reason),id=negativeId(attemptId)
 const steps:Step[]=[
  {sql:`INSERT INTO usage_source_decision(attempt_id,command_digest,outcome,decision)
   SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM usage_source_attempt WHERE attempt_id=? AND command=? AND digest=?)
   AND NOT EXISTS(SELECT 1 FROM usage_source_decision WHERE attempt_id=?)`,
   params:[attemptId,cd,'negative',decision,attemptId,commandText,cd,attemptId],expect:1},
  decisionStep(command,'negative',reason,decision)
 ]
 const r=await writeDecision(hot,steps,id),row=r.rows?.at(-1)?.[0]
 if(!sameDecisionRow(row,command,'negative',reason,decision))throw Error('unresolved source decision')
 return {attemptId,outcome:'negative',detail:reason,decision,id}
}
async function lookupRow(hot:Pick<DataStore,'lookup'>,id:string){
 try{
  const r=await hot.lookup(id)
  if(r.status!=='committed')return {status:r.status}
  const rows=r.rows,last=rows?.at(-1)
  if(!Array.isArray(last)||last.length!==1)return {status:'mismatch'}
  return {status:'committed',row:last[0]}
 }catch{return {status:'unknown'}}
}
export type ReconcileResult=Readonly<{state:'positive'|'negative'|'pending'|'unresolved';binding:'exact'|'missing'|'mismatch';receipt:boolean;decision?:SourceDecision;source:{location?:string;detail:number};issues:readonly string[]}>
export async function reconcileSource(hot:DataStore,original:SourceCommand):Promise<ReconcileResult>{
 sourceProof(original)
 const attemptId=original.attemptId,commandText=sourceCommandText(original),cd=commandDigest(commandText)
 const issues:string[]=[]
 const br=await hot.read([{sql:'SELECT command,digest FROM usage_source_attempt WHERE attempt_id=?',params:[attemptId]}]).catch(()=>undefined)
 const brow=br?.status==='committed'?br.rows[0]?.[0]:undefined
 let binding:'exact'|'missing'|'mismatch'='missing'
 if(brow)binding=brow.command===commandText&&brow.digest===cd?'exact':'mismatch'
 else issues.push('binding missing')
 if(br?.status!=='committed')issues.push('binding unreadable')
 const bindRec=await lookupRow(hot,bindId(attemptId))
 if(bindRec.status==='committed'&&sameBindRow(bindRec.row,attemptId,commandText,cd)){}
 else issues.push('binding receipt '+(bindRec.status==='committed'?'mismatch':bindRec.status))
 const drLookup=await lookupRow(hot,sourceId(original)),nrLookup=await lookupRow(hot,negativeId(attemptId))
 const parseReceipt=(rec:typeof drLookup)=>{
  if(rec.status!=='committed')return undefined
  const row=rec.row as Record<string,unknown>
  if(!row||typeof row!=='object'||Array.isArray(row))return undefined
  if(Object.keys(row).length!==sourceKeys.length+3)return undefined
  if(!sourceKeys.every(k=>row[k]===original[k]))return undefined
  if(!validDecisionText(original,row.outcome,row.detail,row.decision))return undefined
  return {outcome:row.outcome as 'positive'|'negative',detail:row.detail as string,decision:row.decision as string}
 }
 const pos=parseReceipt(drLookup),neg=parseReceipt(nrLookup)
 const table=await hot.read([{sql:'SELECT command_digest,outcome,decision FROM usage_source_decision WHERE attempt_id=?',params:[attemptId]}]).catch(()=>undefined)
 const drow=table?.status==='committed'?table.rows[0]?.[0]:undefined
 if(table?.status!=='committed')issues.push('decision unreadable')
 const hr=await hot.read([{sql:'SELECT location FROM head WHERE k=?',params:[original.key]}]).catch(()=>undefined)
 const detailRead=await hot.read([{sql:'SELECT count(*) n FROM detail WHERE k=?',params:[original.key]}]).catch(()=>undefined)
 const source={
  ...(hr?.status==='committed'&&hr.rows[0]?.[0]?.location!==undefined?{location:String(hr.rows[0][0].location)}:{}),
  detail:detailRead?.status==='committed'?Number(detailRead.rows[0]?.[0]?.n??0):-1
 }
 const base={binding,receipt:false,source,issues}
 if(!drow){
  if(pos||neg||drLookup.status==='committed'||nrLookup.status==='committed'){
   issues.push('decision missing for receipt')
   return {...base,state:'unresolved' as const}
  }
  if(binding==='exact'&&issues.length===0)return {...base,state:'pending' as const}
  return {...base,state:'unresolved' as const}
 }
 const outcome=drow.outcome,decision=drow.decision
 if(drow.command_digest!==cd)issues.push('decision command digest mismatch')
 if((outcome!=='positive'&&outcome!=='negative')||typeof decision!=='string')issues.push('decision malformed')
 let detail:string|undefined
 try{
  const parsed=JSON.parse(decision)
  if(!Array.isArray(parsed)||parsed.length!==4||parsed[0]!=='usage-source-decision-v1'||parsed[1]!==outcome||
     !Array.isArray(parsed[2])||parsed[2].length!==sourceKeys.length||parsed[2].some((v,i)=>v!==original[sourceKeys[i]])||
     !token(parsed[3])||decision!==makeDecision(original,outcome,parsed[3]))issues.push('decision payload mismatch')
  else detail=parsed[3]
 }catch{issues.push('decision malformed')}
 if(outcome==='positive'){
  if(source.location!==monthOf(original)||source.detail!==0)issues.push('positive source mismatch')
  if(!pos||pos.outcome!==outcome||pos.decision!==decision)issues.push('positive receipt missing or mismatch')
  if(nrLookup.status==='committed')issues.push('conflicting negative receipt')
  if(drLookup.status==='committed'&&!pos)issues.push('positive receipt malformed')
 }else if(outcome==='negative'){
  if(source.location!=='hot'||source.detail!==1)issues.push('negative source mismatch')
  if(!neg||neg.outcome!==outcome||neg.decision!==decision)issues.push('negative receipt missing or mismatch')
  if(drLookup.status==='committed')issues.push('conflicting positive receipt')
 }
 if(issues.length||detail===undefined||(outcome!=='positive'&&outcome!=='negative'))return {...base,receipt:false,state:'unresolved' as const}
 const id=outcome==='positive'?sourceId(original):negativeId(attemptId)
 return {...base,state:outcome,receipt:true,decision:{attemptId,outcome,detail,decision,id}}
}
export const sourceFinalityLimits=Object.freeze([
 'same source DB only: participating decisions and R13 guarded finish, not pre-R13 SQL or foreign writers',
 'no atomic cross-store cold proof check inside source FULL; cold proof is pinned by trusted gate before finalize',
 'usage_archive_access has scope/allowed/revision only; policyId is bound but cannot be checked against a host policy registry',
 'no cross-process, database-copy or restore/swap fencing beyond frozen Storage v1 ownership',
 'single 15-field source command attempt only; batch multi-command attempt not implemented',
 'unknown lookup is never treated as a negative decision'
])
