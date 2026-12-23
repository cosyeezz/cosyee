import {canonical,fields,mockSink,requestKey,type Detail,type Execution,type Filter,type Health} from './v1.ts'
export type Dimension='day'|'machine'|'account'|'session'|'task'|'engine'|'model'|'purpose'|'status'
export type SummaryFilter=Omit<Filter,'cursor'|'limit'>&{descendants?:boolean;rankBy?:string;top?:number}
/** All totals are integer strings. Monetary units: nano-currency, credits: microcredits. Absent = unknown. */
export type Totals=Record<string,string>
export type Bucket=Execution&{day:number;status:string;grain:string}
export type Summary={total:Totals;own:Totals;children:number;groups:Record<Dimension,{key:string|null;totals:Totals}[]>;health:Health}
export interface SummaryQuery {summary(filter:SummaryFilter,signal?:AbortSignal):Promise<Summary>}
export function project(d:Detail){
 const e=d.event,x=e.execution
 const bucket=canonical({day:Math.floor(e.occurredAt/86400000),...x,operation:undefined,turn:undefined,tool:undefined,agent:undefined,status:e.status,grain:e.grain})
 const amounts:Totals={count:'1'}
 if(e.grain==='request'){
  for(const field of fields){const m=e.measures[field];if(m&&m.value!==null){amounts[field]=String(Math.round(m.value*(field==='credits'?1e6:1)));amounts[field+'.known']='1'}}
  for(const [type,m] of [['actual',e.actual],['estimate',d.price.estimate]] as const)if(m){const [a,b='']=m.amount.split('.');amounts[type+':'+m.currency]=(BigInt(a)*1000000000n+BigInt((b+'000000000').slice(0,9))).toString();amounts[type+':'+m.currency+'.known']='1'}
  if(!d.price.estimate)amounts.missingEstimate='1'
  if(e.attempt>1)amounts.retry='1'
 }
 return {bucket,amounts}
}
export function accumulator(filter:SummaryFilter){
 const {from=0,until=8640000000000000,session,descendants,rankBy='count',top=100,...where}=filter
 if(from%86400000||until%86400000||until<=from||!Number.isInteger(top)||top<1||top>1000||filter.tool||filter.agent||filter.turn||filter.operation)throw Error('expected UTC day range and supported dimensions')
 const dimensions:Dimension[]=['day','machine','account','session','task','engine','model','purpose','status']
 const groups=new Map(dimensions.map(name=>[name,new Map<string|null,Totals>()]))
 const total:Totals={},own:Totals={},children=new Set<string>()
 function add(t:Totals,metric:string,value:string){t[metric]=(BigInt(t[metric]??'0')+BigInt(value)).toString()}
 return {push(b:Bucket,metric:string,value:string){
  if(b.grain!=='request'||b.day<from/86400000||b.day>=until/86400000||Object.entries(where).some(([k,v])=>v!==undefined&&b[k as keyof Bucket]!==v))return
  const self=!session||session===b.session
  if(!self&&(!descendants||!b.session||b.parent!==session))return
  add(total,metric,value);if(self)add(own,metric,value);else if(metric==='count'&&BigInt(value)>0)children.add(canonical([b.machine,b.session]))
  for(const [dim,map] of groups){const key=b[dim]==null?null:String(b[dim]);let row=map.get(key);if(!row){row={};map.set(key,row)}add(row,metric,value)}
 },finish(health:Health):Summary{
  const output={} as Summary['groups']
  for(const [name,map] of groups){
   const rows=[...map].map(([key,totals])=>({key,totals})).filter(r=>BigInt(r.totals.count??'0')>0n)
   output[name]=name==='day'?rows.sort((a,b)=>Number(a.key)-Number(b.key)):rows.sort((a,b)=>Number(BigInt(b.totals[rankBy]??'0')-BigInt(a.totals[rankBy]??'0'))||String(a.key).localeCompare(String(b.key))).slice(0,top)
  }
  return {total,own,children:children.size,groups:output,health}
 }}
}
export function mockSummary(details:readonly Detail[]):SummaryQuery{
 return {async summary(filter,signal){
  const sink=mockSink(),heads=new Map<string,Detail>(),a=accumulator(filter)
  for(const d of details){signal?.throwIfAborted();const result=await sink.submit(d.event);if(result==='committed')heads.set(requestKey(d.event),d);else if(result!=='duplicate')throw Error(result)}
  for(const d of heads.values()){const {bucket,amounts}=project(d);for(const [m,n] of Object.entries(amounts))a.push(JSON.parse(bucket),m,n)}
  return a.finish({coverage:'complete',updatedAt:null,backlog:0,oldestAt:null,warnings:[]})
 }}
}
