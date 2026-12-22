export type Quality='reported'|'derived'|'allocated'|'estimated'|'unknown'
export const fields=['input','ordinary','read','write','write5m','write1h','miss','output','reasoning','audioIn','audioOut','imageIn','imageOut','credits'] as const
export type Field=typeof fields[number]
export type Value=Readonly<{value:number;quality:Exclude<Quality,'unknown'>;rule?:string}|{value:null;quality:'unknown'}>
export type Measures=Readonly<Partial<Record<Field,Value>>>
export type Timing=Readonly<{at:'provider'|'driver'|'host'|'ui';scope:'request'|'tool'|'turn';ms:Readonly<Partial<Record<'queued'|'prepared'|'sent'|'response'|'thinking'|'token'|'text'|'last'|'end'|'received'|'maxGap',number>>>}>
export type Money=Readonly<{amount:string;currency:string}>
export type Execution=Readonly<{machine:string;node:string;engine:string;account:string;accountType:string;purpose:string;session?:string;parent?:string;task?:string;turn?:string;operation?:string;tool?:string;agent?:string;relatedSession?:string;configuredModel?:string;model?:string;effort?:string;tier?:string;region?:string}>
export type UsageEvent=Readonly<{
 v:1;eventId:string;requestId:string;logicalId:string;attempt:number;revision:number;occurredAt:number;source:string;
 identity:'provider'|'local';provider?:Readonly<{namespace:string;key:string}>;grain:'request'|'turn'|'reconciliation';
 execution:Execution;status:'sent'|'success'|'failed'|'cancelled'|'unknown';errorCode?:string;
 raw:Readonly<Record<string,number>>;measures:Measures;normalizer:string;timings?:readonly Timing[];actual?:Money
}>
export type Envelope=Readonly<{messageId:string;event:UsageEvent}>
export type Acceptance='committed'|'duplicate'|'conflict'|'unknown'|'overloaded'|'rejected'|'disabled'
export interface UsageSink {submit(event:UsageEvent):Promise<Acceptance>; receipt(eventId:string):Promise<Acceptance>}
export type Filter=Readonly<Partial<Execution>&{from?:number;until?:number;status?:UsageEvent['status'];cursor?:string;limit?:number}>
export type Health=Readonly<{coverage?:'complete'|'lagging'|'partial'|'unavailable'|'unknown';archiveBacklog?:number;updatedAt:number|null;backlog:number;oldestAt:number|null;warnings:readonly string[]}>
export type PriceEvidence=Readonly<{version:string;formula:string;lines:readonly string[];estimate:Money|null;warnings:readonly string[]}>
export type Detail=Readonly<{event:UsageEvent;price:PriceEvidence}>
/** Bind one authenticated principal on the server; reauthorize each operation. */
export interface UsageQuery {
 page(filter:Filter,signal?:AbortSignal):Promise<{items:readonly Detail[];next?:string;health:Health}>
 detail(requestId:string):Promise<Detail|null>
 exportJson(filter:Filter,signal?:AbortSignal):AsyncIterable<string>
}
export const noop:UsageSink={async submit(){return 'disabled'},async receipt(){return 'disabled'}}
// Array order is semantic; primitive array serialization equals canonical form.
export function requestKey(e:UsageEvent){
 const x=e.execution
 return JSON.stringify(e.identity==='provider'?[e.grain,'provider',e.provider?.namespace,e.provider?.key]:[e.grain,'local',x.machine,x.accountType,x.account,e.requestId])
}
export function content(e:UsageEvent){
 return canonical({...e,eventId:undefined,...(e.identity==='provider'?{source:undefined,requestId:undefined}:{})})
}
export function authority(e:UsageEvent){
 const x=e.execution
 return JSON.stringify([e.source,e.occurredAt,x.machine,x.accountType,x.account,x.session,x.node,x.engine,x.task,e.logicalId,e.attempt])
}
export function hasIdentity(e:UsageEvent){
 return e.identity==='provider'?!!e.provider&&[e.provider.namespace,e.provider.key].every(s=>typeof s==='string'&&s.trim().length>0):e.identity==='local'&&e.provider===undefined
}
export function mockSink():UsageSink {
 const events=new Map<string,string>(),heads=new Map<string,UsageEvent>()
 return {async submit(event){
  if(!hasIdentity(event)||!Number.isSafeInteger(event.revision)||event.revision<1)return 'rejected'
  const body=canonical(event),old=events.get(event.eventId)
  if(old!==undefined)return old===body?'duplicate':'conflict'
  const k=requestKey(event),head=heads.get(k)
  if(head){
   if(event.revision===head.revision)return content(event)===content(head)?'duplicate':'conflict'
   if(authority(event)!==authority(head))return 'conflict'
   if(event.revision<head.revision)return 'duplicate'
  }
  events.set(event.eventId,body);heads.set(k,structuredClone(event));return 'committed'
 },async receipt(id){return events.has(id)?'committed':'unknown'}}
}
// Sort object keys recursively without a per-scalar replacer or prototype mutation.
function sorted(value:any):any{
 if(value===null||typeof value!=='object')return value
 if(Array.isArray(value)){
  const out=new Array(value.length)
  for(let i=0;i<value.length;i++)out[i]=sorted(value[i])
  return out
 }
 const out:Record<string,unknown>=Object.create(null),keys=Object.keys(value).sort()
 for(const k of keys)out[k]=sorted(value[k])
 return out
}
export function canonical(value:unknown):string {
 return JSON.stringify(sorted(value))
}
