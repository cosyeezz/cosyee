import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Storage, type Step } from './core.ts'
import { ArchivePump, fencedCopy, initializeArchive, stageArchive, type ArchivePlan } from './archive.ts'
import { Partitions, requireCommit } from './partitions.ts'

// Synthetic immutable ledger only. This does not exercise production Usage or billing.
const months=['m202601','m202602','m202603']
const seed=32, pauseMs=5, timeoutMs=60000, observeMs=1000
const digest=(body:string)=>createHash('sha256').update(body).digest('hex')
function request(n:number){
 const key=`req:${n}`,partition=months[n%months.length]
 const body=JSON.stringify({key,partition,output:5})
 return {body,ref:{key,partition,revision:1,digest:digest(body)}}
}
function distribution(values:number[]){
 values.sort((a,b)=>a-b)
 const at=(p:number)=>values[Math.ceil(values.length*p)-1]??null
 return {p50:at(.5),p95:at(.95),p99:at(.99),max:at(1)}
}

async function arm(root:string,name:string,enabled:boolean,seconds:number){
 const dir=await mkdtemp(join(root,`catchup-${name}-`))
 const db=new Storage(dir)
 await db.start()
 const hot=db.store('usage'),pool=new Partitions(join(dir,'cold'),db.store('global'),3)
 const planned={write:40*seconds,page:20*seconds,summary:15*seconds,export:2*seconds,sample:4*seconds}
 const total=seed+planned.write
 const errors:string[]=[]
 const note=(e:unknown)=>{if(errors.length<8)errors.push(String(e))}
 const background={ticks:0,completed:0,failed:0,tickErrors:0,alerts:0}
 const pump=new ArchivePump(hot,pool,{
  alert(_,reason){background.alerts++;note(reason)},
  async plan(r):Promise<ArchivePlan & {authorize:Step}>{
   const args=[r.key,r.revision,r.digest]
   const [row]=requireCommit(await hot.read([{sql:'SELECT body FROM detail WHERE k=? AND rev=? AND digest=?',params:args}],{priority:4}))[0]
   assert.ok(row&&digest(row.body)===r.digest)
   return {
    authorize:{sql:'UPDATE ledger SET allowed=allowed WHERE k=? AND rev=? AND digest=? AND part=? AND allowed=1',params:[...args,r.partition],expect:1},
    write:fencedCopy(r,[{sql:'INSERT INTO detail VALUES(?,?,?,?)',params:[...args,row.body],expect:1}]),
    verify:{sql:'SELECT k,rev,digest,body FROM detail WHERE k=? AND rev=?',params:[r.key,r.revision]},
    checkBody:(cold,ref)=>typeof cold.body==='string'&&digest(cold.body)===ref.digest,
    remove:{sql:'DELETE FROM detail WHERE k=? AND rev=? AND digest=?',params:args,expect:1}
   }
  }
 })
 async function write(n:number){
  const {ref,body}=request(n)
  requireCommit(await hot.write([
   {sql:'INSERT INTO ledger VALUES(?,?,?,1,?,5,1)',params:[n,ref.key,ref.partition,ref.digest],expect:1},
   {sql:'INSERT INTO detail VALUES(?,1,?,?)',params:[ref.key,ref.digest,body],expect:1},
   stageArchive(ref,Date.now())
  ],{id:`stage:${n}`,priority:1,durability:'full'}))
 }
 const peak={pending:0,ready:0,oldestDueWaitMs:0,leased:0,backoff:0}
 async function sample(){
  const row=requireCommit(await hot.read([{sql:`WITH clock(t) AS (SELECT CAST(unixepoch('subsec')*1000 AS INTEGER))
   SELECT count(*) pending,count(CASE WHEN due<=t AND expires<=t THEN 1 END) ready,
    coalesce(max(CASE WHEN due<=t AND expires<=t THEN t-due END),0) oldestDueWaitMs,
    count(CASE WHEN expires>t THEN 1 END) leased,count(CASE WHEN expires<=t AND due>t AND attempt>0 THEN 1 END) backoff
   FROM storage_archive CROSS JOIN clock`}],{priority:4}))[0][0] as typeof peak
  for(const key of Object.keys(peak) as (keyof typeof peak)[])peak[key]=Math.max(peak[key],row[key])
  return row
 }
 async function page(i:number,json:boolean){
  const limit=json?128:16
  const expected=seed+Math.floor(i*planned.write/(json?planned.export:planned.page))
  const cursor=i*limit%Math.max(1,expected-limit+1)
  const rows=requireCommit(await hot.read([{sql:'SELECT n,k,part,output FROM ledger WHERE n>=? ORDER BY n LIMIT ?',params:[cursor,limit]}],{priority:json?3:1}))[0]
  assert.ok(rows.length&&rows.every(r=>r.output===5))
  if(json)assert.ok(JSON.stringify(rows).length>2)
 }
 async function summary(){
  const rows=requireCommit(await hot.read([{sql:'SELECT part,count(*) n,sum(output) units FROM ledger GROUP BY part'}],{priority:2}))[0]
  assert.equal(rows.length,months.length)
  for(const row of rows)assert.equal(row.units,5*row.n)
 }
 const stop=new AbortController()
 async function wake(){
  while(!stop.signal.aborted){
   try{
    const tick=await pump.tick(stop.signal)
    background.ticks++;background.completed+=tick.completed;background.failed+=tick.failed
   }catch(e){background.tickErrors++;note(e)}
   if(!stop.signal.aborted)await sleep(pauseMs)
  }
 }
 let waking:Promise<void>|undefined
 const report:Record<string,unknown>={fixture:'synthetic-catchup',name,dir,enabled,seconds,seed,planned,pauseMs,timeoutMs,observeMs,background,peak,errors,timedOut:false,passed:false}
 try{
  await pool.start();await initializeArchive(hot)
  const detail={sql:'CREATE TABLE detail(k TEXT,rev INTEGER,digest TEXT,body TEXT,PRIMARY KEY(k,rev))'}
  requireCommit(await hot.write([{sql:'CREATE TABLE ledger(n INTEGER PRIMARY KEY,k TEXT UNIQUE,part TEXT,rev INTEGER,digest TEXT,output INTEGER,allowed INTEGER)'},detail],{id:'fixture:schema',durability:'full'}))
  for(const month of months)await pool.use(month,async cold=>{
   requireCommit(await cold.write([detail],{id:'fixture:schema',durability:'full'}))
  },true)
  for(let i=0;i<seed;i++)await write(i)
  report.initial=await sample()
  const actions={write:(i:number)=>write(seed+i),page:(i:number)=>page(i,false),summary,export:(i:number)=>page(i,true),sample}
  const start=performance.now(),end=start+seconds*1000
  if(enabled)waking=wake()
  // Absolute deadlines: arrivals never wait for earlier requests to finish.
  const results=await Promise.all((Object.keys(actions) as (keyof typeof actions)[]).map(async key=>{
   const count=planned[key],pending:Promise<void>[]=[],latency:number[]=[],lag:number[]=[]
   let success=0,failed=0,timeouts=0,arrivedInWindow=0,completedInWindow=0,last=start
   for(let i=0;i<count;i++){
    const due=start+i*seconds*1000/count
    while(performance.now()<due)await sleep(due-performance.now())
    const sent=performance.now();lag.push(sent-due)
    if(sent<end)arrivedInWindow++
    pending.push((async()=>{
     try{await actions[key](i);success++;if(performance.now()<end)completedInWindow++}
     catch(e){failed++;if(String(e).includes('storage:timeout:'))timeouts++;note(e)}
     finally{last=performance.now();latency.push(last-sent)}
    })())
   }
   await Promise.all(pending)
   return [key,{success,failed,timeouts,arrivedInWindow,completedInWindow,arrivalPerSec:arrivedInWindow/seconds,completionPerSec:completedInWindow/seconds,
    successRatio:success/count,elapsedMs:last-start,latencyMs:distribution(latency),arrivalLagMs:distribution(lag)}] as const
  }))
  while(performance.now()<end)await sleep(end-performance.now())
  const stopped=performance.now()
  report.operations=Object.fromEntries(results);report.foregroundMs=stopped-start
  let remaining=await sample()
  report.atStop=remaining
  let zeroMs:number|null=null,rebound=false
  // Observer only: the same timer and unmodified pump budget run across the cutoff.
  if(enabled){
   for(;;){
    const elapsed=performance.now()-stopped
    if(zeroMs===null&&elapsed>timeoutMs){report.timedOut=true;break}
    if(!remaining.pending)zeroMs??=elapsed
    else if(zeroMs!==null){rebound=true;break}
    if(zeroMs!==null&&elapsed-zeroMs>=observeMs)break
    await sleep(100);remaining=await sample()
   }
   stop.abort();await waking
  }
  Object.assign(report,{zeroMs,rebound,final:remaining,postStreamMs:performance.now()-stopped})
  assert.equal(report.timedOut,false,'automatic catch-up timed out')
  assert.equal(rebound,false)
  assert.equal(remaining.pending,enabled?0:total)
  const seen=new Set<string>(),verified:Record<string,{unique:number,output:number}>={}
  for(const month of months){
   const ledger=requireCommit(await hot.read([{sql:'SELECT n,k,digest,output FROM ledger WHERE part=? ORDER BY n',params:[month]}]))[0]
   const cold=await pool.use(month,async s=>requireCommit(await s.read([{sql:'SELECT * FROM detail'}]))[0])
   assert.equal(cold.length,enabled?ledger.length:0)
   const rows=enabled?cold:requireCommit(await hot.read([{sql:'SELECT d.* FROM detail d JOIN ledger l ON l.k=d.k WHERE l.part=?',params:[month]}]))[0]
   const byKey=new Map(rows.map(r=>[r.k,r] as const))
   assert.equal(rows.length,ledger.length)
   let output=0
   for(const row of ledger){
    const {ref,body}=request(row.n)
    assert.ok(Number.isInteger(row.n)&&row.n>=0&&row.n<total&&!seen.has(row.k))
    assert.equal(ref.partition,month);assert.equal(row.k,ref.key);assert.equal(row.digest,ref.digest);assert.equal(row.output,5)
    assert.deepEqual(byKey.get(row.k),{k:ref.key,rev:1,digest:ref.digest,body})
    seen.add(row.k);output+=row.output
   }
   verified[month]={unique:ledger.length,output}
  }
  assert.equal(requireCommit(await hot.read([{sql:'SELECT count(*) n FROM detail'}]))[0][0].n,enabled?0:total)
  assert.equal(seen.size,total)
  const output=Object.values(verified).reduce((sum,m)=>sum+m.output,0)
  assert.equal(output,total*5)
  report.verified={months:verified,unique:seen.size,output}
  assert.deepEqual(errors,[])
  report.passed=true
 }catch(e){report.failure=String(e);throw e}
 finally{
  stop.abort();await waking
  console.log(JSON.stringify(report))
  try{await pool.close()}finally{await db.close()}
 }
}

export async function catchup(root:string){
 for(const [i,enabled] of [false,true,true,false].entries())await arm(root,`${i+1}-${enabled?'on':'off'}`,enabled,8)
 await arm(root,'5-sustained',true,24)
}
