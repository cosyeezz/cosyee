// Not connected to Ledger; require trusted original reservations and durable receipt lookup before activation.
import {createHash} from 'node:crypto'
import type {DataStore,Step} from '../storage/v1/index.ts'

// The trusted host supplies the original reservation,
// never a command reconstructed from a lookup response or current cold row.
export const keys=['partition','token','owner','generation','device','inode','watermark','scope','operationId','key','revision','digest','policyRevision','policyId','attemptId'] as const
type Field=typeof keys[number]
export type SourceCommand=Readonly<{[K in Field]:K extends 'watermark'|'revision'|'policyRevision'?number:string}>
export function sourceCommandText(c:SourceCommand){return JSON.stringify(keys.map(k=>[k,c[k]]))}
const text=(x:unknown)=>typeof x==='string'&&x.trim().length>0
const hex=/^[a-f0-9]{64}$/
export function sourceProof(original:SourceCommand){
 const c=Object.freeze({...original})
 if(Object.keys(c).length!==keys.length||!keys.every(k=>Object.hasOwn(c,k)&&
   (k==='watermark'||k==='revision'||k==='policyRevision'?Number.isSafeInteger(c[k])&&c[k]>0:text(c[k]))))throw Error('invalid source command')
 const parts=JSON.parse(c.scope)
 const month=c.partition.slice(1,5)+'-'+c.partition.slice(5)
 if(!Array.isArray(parts)||parts.length!==3||!parts.every(text)||JSON.stringify(parts)!==c.scope||
    !/^m\d{4}(0[1-9]|1[0-2])$/.test(c.partition)||c.token!==c.owner||c.inode==='0'||
    !hex.test(c.key)||!hex.test(c.digest)||c.operationId!==`cold:fenced:${month}:${c.key}:${c.revision}`)throw Error('invalid source binding')
 const id='usage:source:'+createHash('sha256').update(JSON.stringify(['usage-source-v2',c.attemptId])).digest('hex')
 // Must be the last step of the same FULL as the conditional source change.
 const step=():Step=>({sql:`SELECT ${keys.map(k=>`? AS "${k}"`).join(',')}`,params:keys.map(k=>c[k])})
 async function lookup(hot:Pick<DataStore,'lookup'>){
  try{
   const r=await hot.lookup(id)
   if(r.status!=='committed')return undefined
   const rows=r.rows.at(-1),row=rows?.[0]
   if(rows?.length!==1||!row||Object.keys(row).length!==keys.length||!keys.every(k=>Object.hasOwn(row,k)&&row[k]===c[k]))return undefined
   return Object.freeze({...c,status:'committed' as const})
  }catch{return undefined}
 }
 return Object.freeze({id,step,lookup})
}
