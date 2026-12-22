import {randomUUID} from 'node:crypto'
import {Denied,type Filter,type Query,type Totals,type Page,type Row,type Detail,type UsagePort,type Task} from '../../../web/src/usageService/port.ts'
import {day,read,key,type Ledger} from './ledger.ts'
import {Queries,type Access} from './query.ts'
import {canonical,fields,type Detail as Source,type Execution} from './v1.ts'
import {project,type Bucket,type Totals as Metrics} from './summary.ts'
import {performanceOf} from './normalize.ts'

// One instance per authenticated principal. The scope check is separate from row ACLs:
// an empty result cannot establish permission to query a machine or account.
export type ViewAccess=Access & {scope:(filter:Readonly<Filter>)=>boolean}
const size=10, cap=100
function safe(n:bigint){return n>=0n&&n<=BigInt(Number.MAX_SAFE_INTEGER)?Number(n):null}
function total(m:Metrics):Totals {
 const requests=Number(m.count??0)
 const known=(k:string)=>requests>0&&Number(m[k+'.known'])===requests&&m[k]!=null?safe(BigInt(m[k])):null
 const amounts:NonNullable<Totals['amounts']>=[]
 for(const [k,nano] of Object.entries(m)){
  const match=/^(actual|estimate):([A-Z]{3})$/.exec(k),count=Number(m[k+'.known'])
  if(match&&count>0)amounts.push({kind:match[1] as 'actual'|'estimate',currency:match[2],nano,count})
 }
 const usd=(kind:string)=>{
  const a=amounts.filter(v=>v.kind===kind)
  if(a.length!==1||a[0].currency!=='USD')return null
  const n=BigInt(a[0].nano)
  return n%1000n===0n?safe(n/1000n):null
 }
 const credits=known('credits')
 return {requests,input:known('input'),ordinary:known('ordinary'),read:known('read'),write:known('write'),output:known('output'),
  credits:credits===null?null:credits/1e6,amounts,estimate:usd('estimate'),reported:usd('actual'),
  reportedCount:amounts.reduce((n,v)=>n+(v.kind==='actual'?v.count:0),0),missing:Number(m.missingEstimate??0),risks:Number(m.risk??0)}
}
function add(target:Metrics,m:Metrics){for(const [k,n] of Object.entries(m))target[k]=String(BigInt(target[k]??0)+BigInt(n))}
function slot(map:Map<string,Metrics>,name:string){
 let m=map.get(name)
 if(!m){if(map.size>=5000)throw Error('narrow grouping scope');m={};map.set(name,m)}
 return m
}
function matches(x:Execution,f:Filter){
 return x.machine===f.machine&&(f.allAccounts||x.account===f.account)&&
  (!f.session||x.session===f.session||!!(f.descendants&&x.session&&x.parent===f.session))&&
  (['task','engine','purpose','model'] as const).every(k=>f[k]===undefined||x[k]===f[k])
}
const risky=(status:string)=>status==='failed'||status==='cancelled'||status==='unknown'
const risk=(d:Source)=>risky(d.event.status)||!d.price.estimate
// A UTC day is the finest recoverable historical unit. Never extrapolate intraday values.
async function aggregate(ledger:Ledger,f:Filter,access:Access,until:number,signal:AbortSignal,scopes:Set<string>){
 const start=until-f.days,earliest=start-f.days
 const current:Metrics={},previous:Metrics={},own:Metrics={}
 const dimensions=['account','session','model','purpose'] as const
 const maps=dimensions.map(()=>new Map<string,Metrics>())
 const tasks=new Map<string,{name:string;session:string;parent?:string;m:Metrics;models:Map<string,Metrics>}>()
 const children=new Set<string>(),days=new Map<string,Metrics>()
 let modelGroups=0,sessionlessRequests=0
 let mixed=false,truncated=false
 function consume(b:Bucket,m:Metrics){
  if(!Number(m.count)||b.grain!=='request'||b.day<earliest||b.day>=until||!matches(b,f)||!access.allows(b))return
  const n=risky(b.status)?Number(m.count):Number(m.missingEstimate??0)
  if(f.risk&&!n)return
  if(f.risk&&n!==Number(m.count))throw Error('mixed risk bucket')
  // Historical and comparison buckets may have no corresponding visible detail row.
  scopes.add(canonical(b))
  m.risk=String(n)
  add(slot(days,String(b.day)),m)
  if(b.day<start){add(previous,m);return}
  add(current,m)
  if(!b.session)sessionlessRequests+=Number(m.count)
  if(!f.session||b.session===f.session)add(own,m)
  if(b.session&&b.parent&&b.parent!==b.session&&(!f.session||b.parent===f.session))children.add(b.session)
  dimensions.forEach((dim,i)=>{const name=b[dim];if(name)add(slot(maps[i],name),m)})
  const id=canonical([b.session,b.task,b.parent])
  let task=tasks.get(id)
  if(!task){
   if(tasks.size>=5000)throw Error('narrow task scope')
   task={name:b.task??'未标注任务',session:b.session??'无独立会话',parent:b.parent,m:{},models:new Map()};tasks.set(id,task)
  }
  const model=b.model??'未知模型'
  if(!task.models.has(model)&&++modelGroups>5000)throw Error('narrow model scope')
  add(task.m,m);add(slot(task.models,model),m)
 }
 // Scan each aggregate bucket once. Only a risk-only query needs the per-request
 // summary projections for mixed buckets; never read historical detail bodies.
 let bucket='',metric='',m:Metrics={}
 for(;;){
  signal.throwIfAborted()
  const rows=await read(ledger.db.summary,`SELECT bucket,metric,CAST(n AS TEXT) n FROM totals WHERE (bucket,metric)>(?,?) ORDER BY bucket,metric LIMIT 512`,bucket,metric)
  for(const r of rows){
   if(bucket!==r.bucket){if(bucket)flush();bucket=r.bucket;m={}}
   metric=r.metric;m[metric]=r.n
  }
  if(rows.length<512)break
 }
 if(bucket)flush()
 function flush(){
  const b:Bucket=JSON.parse(bucket)
  if(f.risk&&!risky(b.status)&&Number(m.missingEstimate)>0&&Number(m.missingEstimate)<Number(m.count)){
   if(b.grain==='request'&&b.day>=earliest&&b.day<until&&matches(b,f)&&access.allows(b))mixed=true
   return
  }
  consume(b,m)
 }
 if(mixed){
  let last=''
  for(;;){
   signal.throwIfAborted()
   const rows=await read(ledger.db.summary,`SELECT a.k,a.bucket,a.amounts FROM applied a WHERE a.k>?
    AND json_extract(a.amounts,'$.missingEstimate')='1' AND EXISTS(
     SELECT 1 FROM totals t JOIN totals c USING(bucket) WHERE t.bucket=a.bucket AND t.metric='missingEstimate' AND c.metric='count' AND t.n<c.n)
    ORDER BY a.k LIMIT 256`,last)
   for(const r of rows){last=r.k;const b:Bucket=JSON.parse(r.bucket);if(!risky(b.status))consume(b,JSON.parse(r.amounts))}
   if(rows.length<256)break
  }
 }
 function rank(map:Map<string,Metrics>){
  if(map.size>cap)truncated=true
  return [...map].sort((a,b)=>Number(b[1].count)-Number(a[1].count)).slice(0,cap).map(([name,m])=>({name,totals:total(m)}))
 }
 const [accounts,sessions,models,purposes]=maps.map(rank)
 if(tasks.size>cap)truncated=true
 const taskRows:Task[]=[...tasks.values()].sort((a,b)=>Number(b.m.count)-Number(a.m.count)).slice(0,cap)
  .map(t=>({name:t.name,session:t.session,parent:t.parent,totals:total(t.m),models:rank(t.models)}))
 const trend=Array.from({length:f.days},(_,i)=>({label:new Date((start+i)*day).toISOString().slice(5,10),
  current:total(days.get(String(start+i))??{}),previous:total(days.get(String(earliest+i))??{})}))
 return {accounts,sessions,sessionlessRequests:Number.isSafeInteger(sessionlessRequests)?sessionlessRequests:undefined,models,purposes,tasks:taskRows,children:children.size,totals:total(current),own:total(own),previous:total(previous),trend,truncated}
}
function row(d:Source):Row {
 const e=d.event,x=e.execution,t=total(project(d).amounts),clock=e.timings?.find(v=>v.scope==='request')
 return {id:key(e),time:new Date(e.occurredAt).toISOString(),machine:x.machine,account:x.account,session:x.session,task:x.task??'未标注任务',
  engine:x.engine,purpose:x.purpose,model:x.model??'未知模型',status:e.status,estimate:t.estimate,amounts:t.amounts,
  durationMs:clock?performanceOf(clock).totalMs:null,warnings:[...(risky(e.status)?[e.status]:[]),...(!d.price.estimate?['无估算']:[]),...d.price.warnings]}
}
function receipt(d:Source):Detail {
 const e=d.event,x=e.execution,clock=e.timings?.find(v=>v.scope==='request')
 const basis={reported:'实报',derived:'精确推导',allocated:'分摊',estimated:'估算',unknown:'未知'} as const
 const timing:Detail['timing']=[]
 for(const [i,t] of (e.timings??[]).entries())for(const [name,value] of Object.entries(t.ms)){
  if(name!=='token'||t.at==='provider')timing.push([`${i+1} ${t.at}/${t.scope}/${name}`,value])
 }
 // 账本来源的事件不在 raw 里重复 measures 已有的实报数。
 const same=e.source==='ledger'
 const measures:Detail['measures']=fields.map(name=>{
  const v=e.measures[name]
  return {name,rawKey:name,raw:e.raw[name]??(same&&v?.quality==='reported'?v.value:null),value:v?.value??null,unit:name==='credits'?'credits':'token',basis:basis[v?.quality??'unknown'],rule:v&&v.value!==null?v.rule??'—':'未知'}
 })
 for(const [rawKey,raw] of Object.entries(e.raw))if(!fields.some(k=>k===rawKey))measures.push({name:`原报 ${rawKey}`,rawKey,raw,value:null,unit:'原报单位未标注',basis:'未知',rule:'无字段映射'})
 return {...row(d),identity:[['来源',e.source],['事件',e.eventId],['请求',e.requestId],['逻辑调用',e.logicalId],['尝试',String(e.attempt)],['配置模型',x.configuredModel??'未知'],['轮次',x.turn??'未知']],
  normalization:e.normalizer,measures,reported:total(project(d).amounts).reported,priceVersion:d.price.version,
  formula:[d.price.formula,...d.price.lines].join(' · '),timing,observation:clock?`${clock.at} · ${clock.scope} · ms`:'未知',
  speed:clock?performanceOf(clock,e.measures.output?.value??undefined).observedTokensPerSecond:null}
}

type Position={cursor?:string;offset:number}
type Snapshot={scopes:Set<string>;binding:string;revision:string;monitor:boolean;expires:number;until:number;stamp:string;data:Page;queries:Queries;starts:Map<number,Position>;seen:Map<number,string>}
export function createUsagePort(ledger:Ledger,authorize:()=>Promise<ViewAccess>):UsagePort {
 const cache=new Map<string,Snapshot>()
 async function stamp(){
  const [hot]=await read(ledger.db.hot,'SELECT seq,(SELECT coalesce(max(rowid),0) FROM head) last FROM snapshot')
  const [summary]=await read(ledger.db.summary,'SELECT seq FROM aggregateWatermark')
  return canonical([hot.seq,hot.last,summary.seq])
 }
 async function execute(input:Query,signal:AbortSignal,op:'query'|'detail'|'export',id?:string){
  signal.throwIfAborted()
  const q=structuredClone(input),f=Object.freeze(q.filter),binding=canonical(f),now=Date.now()
  if(!Number.isSafeInteger(q.page)||q.page<1||!f.machine||!f.account||![1,7,30,90,180,365,730].includes(f.days)||
    Object.keys(f).some(k=>!['machine','account','session','days','task','engine','purpose','model','allAccounts','descendants','risk'].includes(k))||
    [f.machine,f.account,f.session,f.task,f.engine,f.purpose,f.model].some(v=>v!==undefined&&(typeof v!=='string'||!v.trim()||v.length>160))||
    ['allAccounts','descendants','risk'].some(k=>f[k as keyof Filter]!==undefined&&typeof f[k as keyof Filter]!=='boolean'))throw new Denied()
  for(const [token,s] of cache)if(s.expires<=now)cache.delete(token)
  let s=q.snapshot===undefined?undefined:cache.get(q.snapshot)
  if(!s&&(q.snapshot!==undefined||q.page!==1||op!=='query'))throw new Denied()
  const initial=await authorize(),revision=initial.revision,monitor=initial.monitor
  async function checked(){
   const a=await authorize();signal.throwIfAborted()
   if(a.revision!==revision||a.monitor!==monitor||!a.scope(f)||(op==='export'&&!a.export))throw new Denied()
   return a
  }
  const access=await checked()
  if(s&&(s.binding!==binding||s.revision!==revision||s.monitor!==monitor||!s.starts.has(q.page)||(op!=='query'&&!s.seen.has(q.page))))throw new Denied()
  const mark=await stamp(),until=s?.until??Math.floor(now/day)+1
  if(s&&s.stamp!==mark)throw Error('snapshot changed')
  if(!s){
   // Queries owns opaque cursors. Keep it with its snapshot, never retain the first caller's signal.
   const queries=new Queries(ledger,async()=>{
    const a=await authorize()
    if(a.revision!==revision||a.monitor!==monitor||!a.scope(f))throw new Denied()
    return {...a,allows:(x:Execution)=>matches(x,f)&&a.allows(x)}
   })
   const scopes=new Set<string>()
   const stats=await aggregate(ledger,f,access,until,signal,scopes)
   const health=await queries.snapshot()
   const measured='at' in health?health:null
   const notices=['风险：失败、取消、未知状态或无估算；无估算不等于缺价。','金额分币种列示；$ 仅显示可精确表示的单币种美元。']
   if(f.days>90)notices.push('请求明细只保留近 90 天，更早的只有汇总。')
   if(stats.truncated)notices.push('分组仅列前 100 项')
   if(health.coverage!=='complete')notices.push('仅显示已汇总部分，明细可能不同步。')
   const token=randomUUID()
   // Health.updatedAt is max(head.changed), not a summary publication timestamp.
   const data:Page={...stats,snapshot:token,updated:null,
    coverage:health.coverage,notices,utcDays:true,delayMs:null,backlog:measured?.backlog??null,archiveBacklog:measured?.archiveBacklog??null,
    rows:[],pageSize:size,detailCount:null}
   s={scopes,binding,revision,monitor,queries,stamp:mark,until,expires:now+60000,data,starts:new Map([[1,{offset:0}]]),seen:new Map()}
  }
  let {cursor,offset}=s.starts.get(q.page)!,next:Position|undefined
  const items:Source[]=[]
  // Keep the underlying limit fixed (part of the Queries cursor binding). Look ahead
  // one matching request, since turn records and reconciliation rows never count.
  do{
   await checked()
   const page=await s.queries.page({from:(until-f.days)*day,until:until*day,limit:32,cursor},signal)
   if(page.health.coverage==='unavailable')throw Error('partition unavailable')
   for(let i=offset;i<page.items.length;i++){
    const d=page.items[i]
    if(d.event.grain!=='request'||(f.risk&&!risk(d)))continue
    if(items.length===size){next={cursor,offset:i};break}
    items.push(d)
   }
   offset=0;cursor=page.next
  }while(cursor&&!next&&!(op!=='query'&&items.length===size))
  if(await stamp()!==mark)throw Error('snapshot changed')
  const final=await checked()
  if(Date.now()>=s.expires||items.some(d=>!final.allows(d.event.execution)))throw new Denied()
  if(op==='query')for(const scope of s.scopes)if(!final.allows(JSON.parse(scope)))throw new Denied()
  const ids=canonical(items.map(d=>key(d.event)))
  if(s.seen.has(q.page)&&s.seen.get(q.page)!==ids)throw new Denied()
  if(op==='detail'){
   const found=items.find(d=>key(d.event)===id)
   if(!found)throw new Denied()
   return {detail:receipt(found)}
  }
  if(op==='export')return {json:canonical({version:1,rows:items.map(d=>{
   const {occurredAt,status,execution,measures,actual}=d.event
   return {occurredAt,status,engine:execution.engine,model:execution.model,measures,actual,estimate:d.price.estimate,version:d.price.version}
  })})}
  if(s.seen.size>=512&&!s.seen.has(q.page))throw Error('narrow page range')
  s.seen.set(q.page,ids)
  if(next)s.starts.set(q.page+1,next)
  if(q.snapshot!==undefined&&cache.get(q.snapshot)!==s)throw new Denied()
  if(!cache.has(s.data.snapshot)&&cache.size>=8)cache.delete(cache.keys().next().value!)
  cache.set(s.data.snapshot,s)
  return {page:structuredClone({...s.data,rows:items.map(row),hasNext:!!next})}
 }
 return {
  async query(q,signal){return (await execute(q,signal,'query')).page!},
  async detail(q,id,signal){return (await execute(q,signal,'detail',id)).detail!},
  async exportPage(q,signal){return (await execute(q,signal,'export')).json!},
 }
}
