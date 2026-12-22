import {monthly} from './partitions.ts'
import type {DataStore} from '../storage/v1/index.ts'
import {randomUUID} from 'node:crypto'
import {canonical,type Detail,type Execution,type Filter,type Health,type UsageQuery} from './v1.ts'
import {read,day,digest,type Ledger} from './ledger.ts'
export type Access=Readonly<{revision:string;allows:(execution:Execution)=>boolean;monitor:boolean;export:boolean}>
type Cursor={filter:string;revision:string;t:number;k:string;expires:number;watermark:number;maxRow:number;cutoff:number}
import {accumulator,type SummaryQuery,type SummaryFilter} from './summary.ts'
export type InstanceHealth =
 | Readonly<{coverage:'restricted'|'unavailable';warnings:readonly string[]}>
 | Readonly<Health & {coverage:'complete'|'lagging'|'partial';at:number;archiveBacklog:number;dead:number;queuePending:number;summaryPending:number;issueCounts:Readonly<Record<string,number>>}>
export interface HealthReader {snapshot():Promise<InstanceHealth>}
export class Queries implements UsageQuery,SummaryQuery,HealthReader {
 private cursors=new Map<string,Cursor>()
 private ledger:Ledger;private authorize:()=>Promise<Access>
 constructor(ledger:Ledger,authorize:()=>Promise<Access>){this.ledger=ledger;this.authorize=authorize}
 async snapshot():Promise<InstanceHealth>{
  try{
   const access=await this.authorize()
   if(access.monitor){
    const sample=await this.measure(),current=await this.authorize()
    if(current.monitor&&current.revision===access.revision)return sample
   }
   return {coverage:'restricted',warnings:['restricted']}
  }catch{return {coverage:'unavailable',warnings:['health unavailable']}}
 }
 private async recheck(start:Access,scopes:Iterable<Execution>,health?:Health,exporting=false){
  const current=await this.authorize()
  if(current.revision!==start.revision||(exporting&&!current.export)||(health&&health.coverage!=='unknown'&&!current.monitor))throw Error('permission changed')
  for(const scope of scopes)if(!current.allows(scope))throw Error('permission changed')
 }
 private async health(access:Access):Promise<Health>{
  if(!access.monitor)return {coverage:'unknown',updatedAt:null,backlog:0,oldestAt:null,warnings:['restricted']}
  const {coverage,archiveBacklog,backlog,oldestAt,updatedAt,warnings}=await this.measure()
  return {coverage,archiveBacklog,backlog,oldestAt,updatedAt,warnings}
 }
 private async measure(){
  const {queue,db,failure}=this.ledger
  const b=await queue.backlog()
  // One reader round trip for all three independent hot diagnostics. Keep the
  // queue contract separate and never reuse a previous subject's health result.
  const data=await db.hot.read([
   {sql:'SELECT count(*) AS n,min(queued) AS oldest,(SELECT max(changed) FROM head) AS updated FROM pending'},
   {sql:'SELECT reason,count(*) n FROM issues GROUP BY reason ORDER BY reason'},
   {sql:'SELECT count(*) archiveBacklog FROM detail WHERE t<=?',params:[Date.now()-day]}
  ])
  if(data.status!=='committed')throw Error(data.status)
  const [[p],issues,[{archiveBacklog}]]=data.rows
  const issueCounts:Record<string,number>=Object.fromEntries(issues.map(r=>[r.reason,Number(r.n)]))
  const warnings=[...(b.dead?['dead']:[]),...(failure?['summary unavailable']:[]),...Object.keys(issueCounts),...(p.oldest&&Date.now()-p.oldest>5000?['delayed']:[])]
  if(this.ledger.maintenance?.failure)warnings.push('archive unavailable')
  if(archiveBacklog)warnings.push('archive pending, hot copy readable')
  const coverage:'partial'|'lagging'|'complete'=b.dead||failure||issues.length?'partial':p.n+b.pending?'lagging':'complete'
  return {coverage,issueCounts,at:Date.now(),queuePending:b.pending,summaryPending:Number(p.n),dead:b.dead,archiveBacklog,backlog:p.n+b.pending+b.dead,oldestAt:p.oldest,updatedAt:p.updated,warnings}
 }
 async summary(filter:SummaryFilter,signal?:AbortSignal){
  const access=await this.authorize(),db=this.ledger.db.summary
  // Restart the whole scan, never merge buckets from different commits.
  scan:for(let attempt=0;attempt<3;attempt++){
   const a=accumulator(filter),scopes:string[]=[]
   signal?.throwIfAborted()
   const [{seq}]=await read(db,'SELECT seq FROM aggregateWatermark')
   let bucket=''
   for(;;){
    signal?.throwIfAborted()
    const rows=await read(db,`SELECT bucket,json_group_object(metric,CAST(n AS TEXT)) amounts,
     (SELECT seq FROM aggregateWatermark) watermark FROM totals WHERE bucket>? GROUP BY bucket ORDER BY bucket LIMIT 512`,bucket)
    if(rows.length&&seq!==rows[0].watermark)continue scan
    for(const row of rows){
     bucket=row.bucket
     const b=JSON.parse(bucket)
     if(!access.allows(b))continue
     scopes.push(bucket)
     for(const [metric,n] of Object.entries<string>(JSON.parse(row.amounts)))a.push(b,metric,n)
    }
    if(rows.length<512)break
   }
   const health=await this.health(access)
   signal?.throwIfAborted()
   if((await read(db,'SELECT seq FROM aggregateWatermark'))[0].seq!==seq)continue
   await this.recheck(access,(function*(){for(const key of scopes)yield JSON.parse(key)})(),health)
   signal?.throwIfAborted()
   return a.finish(health)
  }
  throw Error('summary changed')
 }
 private async fetch(heads:any[],signal?:AbortSignal){
  const groups=new Map<string,any[]>(),found=new Map<string,Detail>()
  for(const row of heads){const list=groups.get(row.location)??[];list.push(row);groups.set(row.location,list)}
  for(const [location,list] of groups){
   signal?.throwIfAborted()
   const load=(db:DataStore)=>read(db,`SELECT k,body,h FROM detail WHERE k IN (SELECT value FROM json_each(?))`,JSON.stringify(list.map(r=>r.k)))
   const rows=location==='hot'?await load(this.ledger.db.hot):await monthly(this.ledger.db,location,load)
   const expected=new Map(list.map(r=>[r.k,r.h]))
   for(const r of rows){if(expected.get(r.k)!==r.h||digest(r.body)!==r.h)throw Error('snapshot changed');found.set(r.k,JSON.parse(r.body))}
  }
  return heads.map(r=>{const d=found.get(r.k);if(!d)throw Error('snapshot changed');return d})
 }
 async page(filter:Filter,signal?:AbortSignal){
  const {cursor,limit=40,from=0,until=Number.MAX_SAFE_INTEGER,status,...dimensions}=filter
  if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(from)||!Number.isSafeInteger(until)||until<=from)throw Error('invalid page')
  const access=await this.authorize(),now=Date.now(),binding=canonical({...filter,cursor:undefined}),hot=this.ledger.db.hot
  for(const [id,c] of this.cursors)if(c.expires<=now)this.cursors.delete(id)
  const previous=cursor?this.cursors.get(cursor):undefined
  if(cursor&&(!previous||previous.filter!==binding||previous.revision!==access.revision))throw Error('invalid cursor')
  const [{seq:watermark,last}]=await read(hot,'SELECT seq,(SELECT coalesce(max(rowid),0) FROM head) last FROM snapshot')
  const maxRow=previous?.maxRow??last,cutoff=previous?.cutoff??Math.max(from,now-90*day)
  if(previous&&previous.watermark!==watermark)throw Error('snapshot changed')
  let t=previous?.t??until,k=previous?.k??'',more=true
  const items:Detail[]=[]
  while(more&&items.length<limit){
   signal?.throwIfAborted()
   const heads=await read(hot,`SELECT k,t,h,location FROM head WHERE (t,k)<(?,?) AND t>=? AND rowid<=? AND location<>'expired' ORDER BY t DESC,k DESC LIMIT 64`,t,k,cutoff,maxRow)
   let details:Detail[]
   try{details=await this.fetch(heads,signal)}catch(error){
    signal?.throwIfAborted();if((error as Error).message==='snapshot changed')throw error
    return {items:[],next:undefined,health:{coverage:'unavailable' as const,updatedAt:null,backlog:0,oldestAt:null,warnings:['partition unavailable']}}
   }
   let i=0
   for(;i<heads.length&&items.length<limit;i++){
    t=heads[i].t;k=heads[i].k
    const d=details[i],e=d.event
    if(access.allows(e.execution)&&(!status||status===e.status)&&Object.entries(dimensions).every(([name,value])=>value===undefined||e.execution[name as keyof Execution]===value))items.push(d)
   }
   more=i<heads.length||heads.length===64
  }
  const health=await this.health(access)
  if((await read(hot,'SELECT seq FROM snapshot'))[0].seq!==watermark)throw Error('snapshot changed')
  await this.recheck(access,items.map(d=>d.event.execution),health)
  const next=more?randomUUID():undefined
  if(next){if(this.cursors.size>=512)this.cursors.delete(this.cursors.keys().next().value!);this.cursors.set(next,{filter:binding,revision:access.revision,t,k,expires:previous?.expires??now+60000,watermark,maxRow,cutoff})}
  return {items,next,health}
 }
 async detail(requestId:string){
  const access=await this.authorize()
  const heads=await read(this.ledger.db.hot,`SELECT k,h,location FROM head WHERE request=? AND location<>'expired' AND t>=? LIMIT 65`,requestId,Date.now()-90*day)
  if(heads.length>64)return null // Never infer uniqueness from a truncated collision set.
  const allowed=(await this.fetch(heads)).filter(d=>access.allows(d.event.execution))
  await this.recheck(access,allowed.map(d=>d.event.execution))
  return allowed.length===1?allowed[0]:null
 }
 async *exportJson(filter:Filter,signal?:AbortSignal){
  // No externally visible prefix: a failed page invalidates the entire attempt.
  const access=await this.authorize();if(!access.export)throw Error('denied')
  const initial={...filter}
  for(let attempt=0;attempt<3;attempt++){
   signal?.throwIfAborted()
   const [{seq}]=await read(this.ledger.db.hot,'SELECT seq FROM snapshot')
   const rows:string[]=[],scopes:Execution[]=[]
   let cursor=initial.cursor,bytes=2
   try{
    do{
     const page=await this.page({...initial,cursor},signal)
     if(cursor&&cursor!==initial.cursor)this.cursors.delete(cursor)
     cursor=page.next
     if(page.health.coverage==='unavailable')throw Error('partition unavailable')
     await this.recheck(access,page.items.map(d=>d.event.execution),page.health,true)
     for(const {event:e,price} of page.items){
      const row=canonical({occurredAt:e.occurredAt,status:e.status,grain:e.grain,engine:e.execution.engine,model:e.execution.model,measures:e.measures,actual:e.actual,price})
      bytes+=Buffer.byteLength(row)+(rows.length?1:0)+Buffer.byteLength(canonical(e.execution))
      if(bytes>32*1024*1024||rows.length>=50000)throw Error('export too large; narrow filter')
      rows.push(row);scopes.push(e.execution)
     }
    }while(cursor)
    if((await read(this.ledger.db.hot,'SELECT seq FROM snapshot'))[0].seq!==seq)throw Error('snapshot changed')
    await this.recheck(access,scopes,undefined,true)
    signal?.throwIfAborted()
   }catch(error){
    signal?.throwIfAborted()
    if(initial.cursor||attempt===2||!(error instanceof Error)||error.message!=='snapshot changed')throw error
    continue
   }finally{if(cursor&&cursor!==initial.cursor)this.cursors.delete(cursor)}
   yield '['+rows.join(',')+']'
   return
  }
 }
}
