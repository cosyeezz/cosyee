import {archiveGroup} from './archivegroup.ts'
import {ArchiveChannel,archiveFence,gateSchema,scopeKey,type ArchiveGate} from './archivegate.ts'
import {labelText,modelName} from './model.ts'
import {factOf} from './event.ts'
import {factSchema,factStep} from './facts.ts'
import {admissionWriter,type Timings} from './admission.ts'
import {hash as sha,randomUUID} from 'node:crypto'
import {TaskQueue,type DataStore,type Step} from '../storage/v1/index.ts'
import {project} from './summary.ts'
import {encode,type Encoded} from './encode.ts'
import {authority,requestKey,canonical,fields,type Acceptance,type UsageEvent,type UsageSink,type PriceEvidence} from './v1.ts'
export const day=86400000
// One-shot SHA-256: same bytes as createHash().update().digest(), without a Hash object per call.
export function digest(s:string){return sha('sha256',s,'hex')}
export async function read(db:DataStore,sql:string,...params:any[]){
 const r=await db.read([{sql,params}]);if(r.status!=='committed')throw Error(r.status);return r.rows[0]
}
export async function commit(db:DataStore,steps:Step[],id:string=randomUUID(),priority=2){
 let r=await db.write(steps,{id,durability:'full',priority});if(r.status==='unknown')r=await db.lookup(id)
 if(!['committed','duplicate'].includes(r.status))throw Error(r.status)
}
const base=[`CREATE TABLE IF NOT EXISTS detail(k TEXT PRIMARY KEY,t INTEGER,v INTEGER,h TEXT,body TEXT)`,`CREATE INDEX IF NOT EXISTS bytime ON detail(t,k)`]
const expiryTable='CREATE TABLE IF NOT EXISTS usage_expired(k TEXT PRIMARY KEY,v INTEGER NOT NULL)'
const coldSchema=[...base,expiryTable]
const hotSchema=[...base,...gateSchema,
 `CREATE TABLE IF NOT EXISTS admission(k TEXT PRIMARY KEY,v INTEGER,fingerprint TEXT,owner TEXT)`,
 `CREATE TABLE IF NOT EXISTS staging(id TEXT PRIMARY KEY,hash TEXT,body TEXT)`,
 `CREATE TABLE IF NOT EXISTS head(k TEXT PRIMARY KEY,t INTEGER,v INTEGER,h TEXT,owner TEXT,quality INTEGER,source TEXT,location TEXT,changed INTEGER,request TEXT)`,
 `CREATE INDEX IF NOT EXISTS requestkey ON head(request)`,
 `CREATE INDEX IF NOT EXISTS latestchange ON head(changed)`,
 `CREATE TABLE IF NOT EXISTS snapshot(seq INTEGER)`,
 `INSERT INTO snapshot SELECT 0 WHERE NOT EXISTS(SELECT 1 FROM snapshot)`,
 `CREATE INDEX IF NOT EXISTS ordered ON head(t,k)`,
 `CREATE TABLE IF NOT EXISTS pending(k TEXT PRIMARY KEY,v INTEGER,h TEXT,queued INTEGER)`,
 `CREATE TABLE IF NOT EXISTS issues(event TEXT PRIMARY KEY,reason TEXT)`,
 `CREATE TABLE IF NOT EXISTS archive(k TEXT PRIMARY KEY,v INTEGER,h TEXT,month TEXT,proof TEXT,owner TEXT,expires INTEGER)`,
 `CREATE TABLE IF NOT EXISTS evidence(event TEXT PRIMARY KEY,k TEXT,t INTEGER,h TEXT)`,
 `CREATE INDEX IF NOT EXISTS history ON evidence(t,k)`]
const summarySchema=[`CREATE TABLE IF NOT EXISTS aggregateWatermark(seq INTEGER)`,
 `INSERT INTO aggregateWatermark SELECT 0 WHERE NOT EXISTS(SELECT 1 FROM aggregateWatermark)`,
 `CREATE TABLE IF NOT EXISTS applied(k TEXT PRIMARY KEY,v INTEGER,h TEXT,bucket TEXT,amounts TEXT)`,
 `CREATE TABLE IF NOT EXISTS totals(bucket TEXT,metric TEXT,n INTEGER CHECK(typeof(n)='integer'),PRIMARY KEY(bucket,metric))`,
 ...factSchema]
// Prepared schemas are immutable per store instance; a reopened store is a new instance.
const preparedSchemas=new WeakMap<DataStore,Set<string>>()
export async function ensureSchema(db:DataStore,sql:string[],priority=2){
 const key=digest(sql.join('|')),seen=preparedSchemas.get(db)
 if(seen?.has(key))return
 await commit(db,sql.map(sql=>({sql})),`usage:schema:${key}`,priority)
 if(seen)seen.add(key);else preparedSchemas.set(db,new Set([key]))
}
import {monthly,Maintenance,type MaintenanceOptions,type Partitions} from './partitions.ts'
import type {SliceTrace,Stage} from './diagnostics.ts'
export type {Partitions} from './partitions.ts'
// Only internal constant field lists are cached, never event data.
const fieldSets=new Map<string,Set<string>>()
const measureFields=fields.join(' ')
// Only plain JSON parsed from our bounded immutable snapshot enters this walk.
// Avoid invoking a JS JSON replacer on every scalar, including every token count.
function ordered(value:any):any{
 if(value===null||typeof value!=='object')return value
 if(Array.isArray(value))return value.map(ordered)
 const result:Record<string,unknown>={}
 for(const name of Object.keys(value).sort()){
  if(name==='__proto__')throw Error('invalid field')
  result[name]=ordered(value[name])
 }
 return result
}
function safe(obj:any,allowed:string){
 if(!obj||typeof obj!=='object'||Array.isArray(obj))return false
 let names=fieldSets.get(allowed)
 if(!names){names=new Set(allowed.split(' '));fieldSets.set(allowed,names)}
 return Object.keys(obj).every(k=>names.has(k))
}
const identifier=(s:any)=>typeof s==='string'&&/^[\w.:/@+-]{1,160}$/.test(s)&&!/^sk-|^bearer/i.test(s)
const numeric=(n:any)=>Number.isFinite(n)&&n>=0&&n<=Number.MAX_SAFE_INTEGER
export function valid(e:UsageEvent){
 if(!safe(e,'v eventId requestId logicalId attempt revision occurredAt source identity provider grain execution status errorCode raw measures normalizer timings actual')||e.v!==1)return false
 const x=e.execution
 if(!safe(x,'machine node engine account accountType purpose session parent task turn operation tool agent relatedSession configuredModel model effort tier region')||![x.machine,x.node,x.engine,x.account,x.accountType,x.purpose,e.eventId,e.requestId,e.logicalId,e.source,e.normalizer,e.errorCode??'none'].every(identifier))return false
 if(!Object.entries(x).every(([k,v])=>k==='model'||k==='configuredModel'?modelName(v):k==='agent'?labelText(v):identifier(v)))return false
 if(![e.attempt,e.revision,e.occurredAt].every(n=>Number.isSafeInteger(n)&&n>0)||e.occurredAt>8640000000000000)return false
 if(!['request','turn','reconciliation'].includes(e.grain)||!['sent','success','failed','cancelled','unknown'].includes(e.status))return false
 if(e.identity==='provider'?(!safe(e.provider,'namespace key')||!identifier(e.provider?.namespace)||!identifier(e.provider?.key)):e.identity!=='local'||e.provider!==undefined)return false
 if(!e.raw||Array.isArray(e.raw)||typeof e.raw!=='object'||!Object.entries(e.raw).every(([k,v])=>/^[a-zA-Z][\w.]{0,63}$/.test(k)&&numeric(v)))return false
 if(!safe(e.measures,measureFields)||!Object.values(e.measures).every(m=>safe(m,'value quality rule')&&(!('rule' in m)||identifier(m.rule))&&(m.quality==='unknown'?m.value===null:['reported','derived','allocated','estimated'].includes(m.quality)&&numeric(m.value))))return false
 if(e.actual&&(!safe(e.actual,'amount currency')||!/^\d{1,8}(\.\d{1,9})?$/.test(e.actual.amount)||!(/^[A-Z]{3}$/.test(e.actual.currency))))return false
 return !e.timings||Array.isArray(e.timings)&&e.timings.every(t=>safe(t,'at scope ms')&&['provider','driver','host','ui'].includes(t.at)&&['request','tool','turn'].includes(t.scope)&&safe(t.ms,'queued prepared sent response thinking token text last end received maxGap')&&Object.values(t.ms).every(numeric))
}
export function key(e:UsageEvent){return digest(requestKey(e))}
const now=`CAST(unixepoch('subsec')*1000 AS INTEGER)`
export class Ledger implements UsageSink {
 db:Partitions;queue:TaskQueue;price:(e:UsageEvent)=>PriceEvidence
 private timer?:ReturnType<typeof setTimeout>;private active?:Promise<void>;failure?:string
 private ready=false
 private readonly group:ReturnType<typeof admissionWriter>
 // Background work steps aside for producer bursts, never longer than this per round.
 private burst=0
 private async yieldTo(signal?:AbortSignal){
  const end=performance.now()+400
  while(!signal?.aborted){
   const at=performance.now(),wait=this.inflight>=16?10:this.burst+15-at
   if(wait<=0||at>=end)return
   await new Promise<void>(resolve=>setTimeout(resolve,Math.min(wait,end-at)))
  }
 }
 readonly maintenance?:Maintenance
 private leaseMs:number
 private readonly gate?:ArchiveGate
 private readonly channel:ArchiveChannel
 private timings?:Timings
 constructor(db:Partitions,price:(e:UsageEvent)=>PriceEvidence,options:MaintenanceOptions={},timings?:Timings){
  this.gate=options.archiveGate
  this.channel=new ArchiveChannel(db.hot)
  this.timings=timings
  this.leaseMs=options.leaseMs??30000
  if(!Number.isInteger(this.leaseMs)||this.leaseMs<100||this.leaseMs>300000)throw Error('invalid archive lease')
  // Expiry can delete hot detail even without an archive gate. Never start it by default.
  if(options.enabled===true)this.maintenance=new Maintenance(async (size,trace,grouped)=>{
   const clock=Date.now()
   const pressure=trace?await trace.time('queueCheck',()=>this.queue.backlog()):await this.queue.backlog()
   if(trace){trace.sample.queuePending=pressure.pending;trace.sample.queueReady=pressure.ready;trace.sample.queueDead=pressure.dead;await this.traceDue(trace,clock)}
   if(pressure.pending>32||this.inflight>=32){trace?.skip('queue-pressure');if(trace)await this.traceRemaining(trace,clock);return 0}
   const expired=trace?await trace.time('expiry',()=>this.expire(clock,size,trace)):await this.expire(clock,size)
   if(trace)await this.traceRemaining(trace,clock)
   if(expired){if(trace){trace.sample.expired=expired;trace.skip('expired-first')}return expired}
   return await this.archive(clock,size,trace,grouped)
  },options)
  this.db=db;this.price=price
  const hot=db.hot
  this.group=admissionWriter(hot,timings)
  this.queue=new TaskQueue(hot,'usage.v1',{batch:32,scanMs:500,yieldTo:signal=>this.yieldTo(signal),handle:async(hash,id,signal)=>{
   // Claims are retained by Storage. Only an opaque digest may appear in their result.
   const [row]=await read(hot,'SELECT body FROM staging WHERE id=? AND hash=?',id,hash)
   signal.throwIfAborted()
   if(!row||digest(row.body)!==hash)throw Error('staging mismatch')
   const event=JSON.parse(row.body)
   if(event.eventId!==id)throw Error('staging identity mismatch')
   return [...this.steps(event),{sql:'DELETE FROM staging WHERE id=? AND hash=?',params:[id,hash],expect:1}]
  }})
 }
 async start(){await ensureSchema(this.db.hot,hotSchema);await ensureSchema(this.db.summary,summarySchema);await this.queue.start();if(this.gate)this.channel.start(this.gate);this.ready=true;this.factsReady=this.rebuildFacts();this.tick();this.maintenance?.start()}
 private tick(delay=150){
  this.timer=setTimeout(()=>{
   let next=150
   this.active=this.yieldTo().then(()=>this.flush()).then(n=>{this.failure=undefined;if(n===64)next=5},()=>{this.failure='summary unavailable'}).finally(()=>{if(this.timer)this.tick(next)})
  },delay);this.timer.unref()
 }
 // Readers of the per-request projection wait for this. Only databases older than the projection have work here.
 factsReady:Promise<void>=Promise.resolve()
 private async rebuildFacts(){
  const {hot,summary}=this.db
  while(!this.closing)try{
   const [state]=await read(summary,'SELECT cursor,done FROM facts_state')
   if(state.done)return
   await this.yieldTo()
   const rows=await read(hot,'SELECT k,v,body FROM detail WHERE k>? ORDER BY k LIMIT 256',state.cursor)
   const facts=rows.flatMap(({k,v,body}:any)=>{const fact=factOf(JSON.parse(body).event);return fact?[{k,v,fact}]:[]})
   await commit(summary,[...(facts.length?[factStep(facts)]:[]),{sql:'UPDATE facts_state SET cursor=?,done=?',params:[rows.at(-1)?.k??state.cursor,rows.length<256?1:0]}],undefined,4)
  }catch{await new Promise<void>(resolve=>{setTimeout(resolve,1000).unref()})}
 }
 private inflight=0
 private waiting:Array<()=>void>=[]
 private drained?:()=>void
 private closing=false
 async stop(){
  this.closing=true
  clearTimeout(this.timer);this.timer=undefined
  await this.maintenance?.stop()
  this.channel.stop()
  if(this.inflight)await new Promise<void>(resolve=>{this.drained=resolve})
  await this.queue.stop();await this.active;await this.factsReady
 }
 async submit(event:UsageEvent):Promise<Acceptance>{
  if(!this.ready||this.closing||this.inflight+this.waiting.length>=192)return 'overloaded'
  let text=encode(event)
  if(!text)try{
   let body=JSON.stringify(event)
   if(Buffer.byteLength(body)>24000)return 'rejected'
   event=JSON.parse(body);if(!valid(event))return 'rejected'
   event=ordered(event);body=JSON.stringify(event)
   text={body,fingerprint:JSON.stringify(event.identity==='provider'?{...event,eventId:undefined,source:undefined,requestId:undefined}:{...event,eventId:undefined}),request:requestKey(event),owner:authority(event)}
  }catch{return 'rejected'}
  // The caller may mutate its object while this request waits for a slot.
  const {eventId,revision}=event
  // Keep the overall bound at 192; let a 100-way burst share one FULL commit.
  if(this.closing||this.inflight+this.waiting.length>=192)return 'overloaded'
  const at=this.timings?performance.now():0
  if(this.inflight>=100)await new Promise<void>(resume=>this.waiting.push(resume))
  else this.inflight++
  this.timings?.queue.push(performance.now()-at)
  try{return await this.admit(eventId,revision,text)}finally{
   const next=this.waiting.shift()
   if(next)next()
   else{
    if(--this.inflight===15)this.burst=performance.now()
    if(this.inflight===0)this.drained?.()
   }
  }
 }
 private async admit(eventId:string,v:number,{body,fingerprint:print,request,owner:who}:Encoded):Promise<Acceptance>{
  // submit already parsed canonical JSON. Omitting observer-only fields preserves
  // canonical order recursively, without a second sorted traversal of every measure.
  // The storage thread hashes the three keys; here they are needed only to explain a conflict.
  const hot=this.db.hot
  // Attach the request fence to the queue write, not a separate preflight commit.
  const fence:Step={sql:`INSERT INTO admission VALUES(sha256_hex(?),?,sha256_hex(?),sha256_hex(?)) ON CONFLICT(k) DO UPDATE SET v=excluded.v,fingerprint=excluded.fingerprint WHERE admission.v<excluded.v AND admission.owner=excluded.owner`,params:[request,v,print,who],expect:1}
  const hash=digest(body),stage:Step={sql:'INSERT INTO staging VALUES(?,?,?)',params:[eventId,hash,body],expect:1}
  const receiptDigest=()=>digest(JSON.stringify(['usage.v1',eventId,hash]))
  const {status:s}=await this.group([...this.queue.prepare(eventId,hash),fence,stage])
  if(s==='committed'||s==='duplicate')this.queue.notify()
  const lookup=async()=>{const t=performance.now();try{return await this.queue.receipt(eventId)}finally{this.timings?.lookup.push(performance.now()-t)}}
  if(s==='conflict'){
   const receipt=await lookup()
   if(receipt)return receipt.digest===receiptDigest()?'duplicate':'conflict'
   const [a]=await read(hot,'SELECT * FROM admission WHERE k=?',digest(request))
   return a&&((v===a.v&&a.fingerprint===digest(print))||(v<a.v&&a.owner===digest(who)))?'duplicate':'conflict'
  }
  if(s==='unknown'){const proof=await lookup();return !proof?'unknown':proof.digest===receiptDigest()?'committed':'conflict'}
  return s==='committed'||s==='duplicate'||s==='overloaded'?s:'rejected'
 }
 async receipt(id:string):Promise<Acceptance>{return await this.queue.receipt(id)?'committed':'unknown'}
 private steps(e:UsageEvent):Step[]{
  const k=key(e),t=e.occurredAt,v=e.revision,body=canonical({event:e,price:this.price(e)}),h=digest(body),x=e.execution
  const owner=digest(JSON.stringify([x.machine,x.accountType,x.account,x.session,x.node,x.engine,x.task,e.logicalId,e.attempt]))
  const q=e.actual?4:Math.max(0,...Object.values(e.measures).map(m=>['unknown','estimated','allocated','derived','reported'].indexOf(m.quality)))
  // SQL compares against the previous step in this same transaction, never a stale pre-read.
  return [
   {sql:`INSERT OR IGNORE INTO issues SELECT ?, 'expired-correction' FROM head WHERE k=? AND location='expired' AND v<?`,params:[digest(e.eventId),k,v]},
   {sql:`INSERT INTO evidence SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM head WHERE k=? AND location='expired')`,params:[e.eventId,k,t,h,k]},
   {sql:`INSERT OR IGNORE INTO issues SELECT ?, 'conflict' FROM head WHERE k=? AND location<>'expired' AND (t<>? OR owner<>? OR source<>? OR (v=? AND h<>?) OR (v<? AND quality>?))`,params:[digest(e.eventId),k,t,owner,e.source,v,h,v,q]},
   {sql:`UPDATE snapshot SET seq=seq+1 WHERE EXISTS(SELECT 1 FROM head WHERE k=? AND v<? AND location<>'expired')`,params:[k,v]},
   {sql:`INSERT INTO head VALUES(?,?,?,?,?,?,?,'hot',${now},?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,h=excluded.h,quality=excluded.quality,location='hot',changed=excluded.changed WHERE head.t=excluded.t AND head.owner=excluded.owner AND head.source=excluded.source AND head.v<excluded.v AND head.quality<=excluded.quality AND head.location<>'expired'`,params:[k,t,v,h,owner,q,e.source,e.requestId]},
   {sql:`INSERT OR REPLACE INTO detail SELECT k,t,v,h,? FROM head WHERE k=? AND h=? AND location='hot'`,params:[body,k,h]},
   {sql:`INSERT OR REPLACE INTO pending SELECT k,v,h,${now} FROM head WHERE k=? AND h=? AND location='hot'`,params:[k,h]}
  ]
 }
 async flush(){
  const {hot,summary}=this.db
  const rows=await read(hot,'SELECT d.* FROM pending p JOIN detail d USING(k,v,h) ORDER BY p.queued LIMIT 64')
  if(!rows.length)return
  const steps:Step[]=[],acks:Step[]=[],facts:Parameters<typeof factStep>[0][number][]=[]
  for(const {k,v,h,body} of rows){
   const detail=JSON.parse(body),{bucket,amounts}=project(detail),encoded=canonical(amounts),fact=factOf(detail.event)
   if(fact)facts.push({k,v,fact})
   for(const [sign,source,params] of [['-',`SELECT bucket,amounts FROM applied WHERE k=? AND v<?`,[k,v]],['',`SELECT ? bucket,? amounts WHERE NOT EXISTS(SELECT 1 FROM applied WHERE k=? AND v>=?)`,[bucket,encoded,k,v]]] as const){
    steps.push({sql:`INSERT INTO totals SELECT bucket,j.key,${sign}CAST(j.value AS INTEGER) FROM (${source}),json_each(amounts) j WHERE true ON CONFLICT(bucket,metric) DO UPDATE SET n=n+excluded.n`,params:[...params]})
   }
   steps.push({sql:`INSERT INTO applied VALUES(?,?,?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,h=excluded.h,bucket=excluded.bucket,amounts=excluded.amounts WHERE applied.v<excluded.v`,params:[k,v,h,bucket,encoded]})
   acks.push({sql:'DELETE FROM pending WHERE k=? AND v=? AND h=?',params:[k,v,h]})
  }
  if(facts.length)steps.push(factStep(facts))
  steps.push({sql:'UPDATE aggregateWatermark SET seq=seq+1'})
  await commit(summary,steps,'aggregate:'+digest(canonical(acks)))
  await commit(hot,acks)
  return rows.length
 }
 private expiryAfter?:[number,string]
 async expire(clock=Date.now(),limit=16,trace?:SliceTrace){
  const {hot}=this.db,cutoff=clock-90*day
  // Rotate past an unavailable partition even when it fills an entire slice.
  // The cursor is a scheduling hint only; wrap and retry without recording false success.
  const scan=(after?:[number,string])=>read(hot,`SELECT k,t,v,location FROM head WHERE t<? ${after?'AND (t,k)>(?,?)':''} AND location<>'expired' AND NOT EXISTS(SELECT 1 FROM pending WHERE pending.k=head.k) ORDER BY t,k LIMIT ?`,cutoff,...(after??[]),limit)
  let batch=await scan(this.expiryAfter)
  if(!batch.length&&this.expiryAfter){trace?.rescan();batch=await scan()}
  this.expiryAfter=undefined
  let failure:Error|undefined
  for(const {k,v,t,location} of batch){
   const month=new Date(t).toISOString().slice(0,7)
   const [proof]=await read(hot,'SELECT 1 FROM archive WHERE k=?',k)
   if(proof||location!=='hot')try{
    await monthly(this.db,month,async db=>{
     // Keep only opaque identity/version. A delayed copy must observe the fence
     // in the same target transaction as its insert, including after a restart.
     await commit(db,[{sql:expiryTable},
      {sql:'INSERT INTO usage_expired VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=max(v,excluded.v)',params:[k,v]},
      {sql:'DELETE FROM detail WHERE k=? AND v<=?',params:[k,v]}],randomUUID(),4)
    })
   }catch(error){
    failure??=error instanceof Error?error:Error('cold expiry unavailable')
    this.expiryAfter=[t,k];trace?.retry();continue
   }
   await commit(hot,[{sql:'UPDATE snapshot SET seq=seq+1'},{sql:`UPDATE head SET location='expired',request=NULL WHERE k=? AND v=? AND (?=1 OR NOT EXISTS(SELECT 1 FROM archive WHERE k=?))`,params:[k,v,proof||location!=='hot'?1:0,k],expect:1},{sql:'DELETE FROM detail WHERE k=?',params:[k]},{sql:'DELETE FROM archive WHERE k=?',params:[k]},{sql:'DELETE FROM usage_archive_binding WHERE k=?',params:[k]},{sql:'DELETE FROM evidence WHERE k=?',params:[k]}])
  }
  if(failure)throw failure
  return batch.length
 }
 private async traceDue(trace:SliceTrace,clock:number){
  const due=await trace.time('dueScan',()=>read(this.db.hot,`SELECT strftime('%Y-%m',t/1000,'unixepoch') month,count(*) n,min(t) oldest FROM detail WHERE t<=? GROUP BY month`,clock-day))
  trace.sample.due=due.reduce((n,r)=>n+Number(r.n),0)
  trace.sample.oldestDueMs=due.length?clock-day-Math.min(...due.map(r=>Number(r.oldest))):null
  trace.sample.partitionWaitMs=Object.fromEntries(due.map(r=>[r.month,clock-day-Number(r.oldest)]))
 }
 private async traceRemaining(trace:SliceTrace,clock:number){
  const [row]=await trace.time('remainingScan',()=>read(this.db.hot,'SELECT count(*) n,min(t) oldest FROM detail WHERE t<=?',clock-day))
  trace.sample.remainingDue=Number(row.n)
  trace.sample.remainingOldestMs=row.oldest==null?null:clock-day-Number(row.oldest)
 }
 async archive(clock=Date.now(),limit=8,trace?:SliceTrace,grouped?:()=>void){
  try{return await this.archiveWork(clock,limit,trace,grouped)}
  finally{if(trace)await this.traceRemaining(trace,clock)}
 }
 private async archiveWork(clock:number,limit:number,trace?:SliceTrace,grouped?:()=>void){
  const {hot}=this.db
  if(!Number.isInteger(limit)||limit<1||limit>16)throw Error('invalid batch')
  const gate=this.gate
  if(!gate||!this.channel.ready){trace?.skip('no-authority');return 0}
  let archived=0
  if(trace){
   if(trace.sample.due===null)await this.traceDue(trace,clock)
   if(!trace.sample.due)trace.skip('no-due')
  }
  const select=()=>read(hot,`SELECT detail.*,(SELECT owner FROM head WHERE head.k=detail.k) AS dataOwner FROM detail WHERE t<=? AND NOT EXISTS(SELECT 1 FROM usage_archive_pending) AND NOT EXISTS(SELECT 1 FROM pending WHERE pending.k=detail.k) AND NOT EXISTS(SELECT 1 FROM archive a WHERE a.k=detail.k AND a.v=detail.v AND a.expires>?) ORDER BY t,k LIMIT ?`,clock-day,clock,limit)
  const batch=trace?await trace.time('select',select):await select()
  if(trace)trace.sample.selected=batch.length
  if(gate.withBatch&&batch.length>1){
   // Never span two protected stores. Keep singletons on the original provider path.
   const firstMonth=new Date(batch[0].t).toISOString().slice(0,7)
   const same=batch.filter(row=>new Date(row.t).toISOString().slice(0,7)===firstMonth)
   if(same.length===batch.length){
    // A batch provider without complete unknown protection never falls back to
    // the legacy per-row release path.
    if(!gate.holdUnknown||!gate.waitCold){trace?.skip('unprotected',batch.length);return 0}
    const moved=await archiveGroup(hot,gate,this.channel,same,firstMonth,clock,this.leaseMs,coldSchema,trace)
    if(trace)trace.move(moved)
    if(moved===limit)grouped?.()
    return moved
   }
  }
  // Per-slice revision cache only; every claim/finish still checks its own access revision.
  const measure=<T>(stage:Stage,run:()=>Promise<T>)=>trace?trace.time(stage,run):run()
  const revisions=new Map<string,number>()
  for(const {k,t,v,h,body,dataOwner} of batch){
   const month=new Date(t).toISOString().slice(0,7),id=`cold:fenced:${month}:${k}:${v}`,owner=randomUUID()
   const identity=Object.freeze({source:gate.source,owner:dataOwner,policy:gate.policy}),scope=scopeKey(identity)
   let revision=revisions.get(scope)
   if(revision===undefined){const current=await measure('authority',()=>gate.current(identity));if(current&&Number.isSafeInteger(current)&&current>0)revisions.set(scope,current);revision=current}
   if(!revision||!Number.isSafeInteger(revision)||revision<1||!this.channel.ready){trace?.skip('no-authority');continue}
   if(!(await read(hot,'SELECT 1 FROM usage_archive_access WHERE scope=? AND revision=? AND allowed=1',scope,revision)).length){trace?.skip('no-authority');continue}
   const ref=Object.freeze({k,t,v,h,month,id,owner:dataOwner})
   await measure('targetEnter',()=>gate.withTarget(ref,async(cold,target)=>{
    const {claim,prove,finish}=archiveFence(ref,target,scope,revision!,owner,this.leaseMs,clock,body)
    await measure('claimFull',()=>commit(hot,claim,randomUUID(),4))
    try{
     await ensureSchema(cold,coldSchema)
     await measure('coldFull',()=>commit(cold,[{sql:`INSERT INTO detail SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM usage_expired WHERE k=? AND v>=?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,h=excluded.h,body=excluded.body WHERE detail.v<excluded.v`,params:[k,t,v,h,body,k,v],expect:1}],id,4))
     if((await measure('lookup',()=>cold.lookup(id))).status!=='committed')throw Error('archive receipt unavailable')
     const copies=await measure('verify',()=>read(cold,'SELECT body FROM detail WHERE k=? AND t=? AND v=? AND h=? LIMIT 2',k,t,v,h))
     if(copies.length!==1||digest(copies[0].body)!==h||copies[0].body!==body)throw Error('archive mismatch')
     await measure('proofFull',()=>commit(hot,[prove],randomUUID(),4))
     if(!this.channel.ready)throw Error('archive command unresolved')
     await measure('finishFull',()=>commit(hot,finish,randomUUID(),4))
     archived++;trace?.move(1)
    }catch(error){
     await commit(hot,[{sql:'UPDATE archive SET expires=0 WHERE k=? AND owner=?',params:[k,owner]}],randomUUID(),4)
     throw error
    }
   }))
  }
  return archived
 }
}
