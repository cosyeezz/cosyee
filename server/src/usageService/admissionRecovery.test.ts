import assert from 'node:assert/strict'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {test} from 'vitest'
import {Metrics,Store} from '../storage/v1/index.ts'
import {archiveFixture} from './archive.fixture.ts'
import {usageDirectory} from './directory.fixture.ts'
import {day,digest,key,Ledger,read} from './ledger.ts'

// These two local request keys share 033747, not the rest of the digest.
function pair(){
 const occurredAt=Date.now()-2*day
 return [501,5888].map((id,i)=>({v:1 as const,eventId:'e'+id,logicalId:'l'+id,attempt:1,revision:1,
  requestId:'r'+id,source:'pi',identity:'local' as const,grain:'request' as const,occurredAt,
  execution:{machine:'m',node:'n',account:'a',accountType:'pi',engine:'pi',purpose:'main',session:'s'+id},
  status:'success' as const,raw:{output:3+i},normalizer:'pi1',measures:{output:{value:3+i,quality:'reported' as const}}}))
}
const oldTable='CREATE TABLE IF NOT EXISTS admission(k TEXT PRIMARY KEY,v INTEGER,fingerprint TEXT,owner TEXT)'
const index='CREATE INDEX IF NOT EXISTS admission_prefix '
type Mode='normal'|'legacy'|'rollback'|'lost-reply'
async function open(root:string,mode:Mode='normal'){
 const stores:Store[]=[]
 async function store(name:string){
  const s=new Store(new Metrics());stores.push(s);await s.open(join(root,name+'.db'),1);return s
 }
 const hot=await store('hot'),summary=await store('summary'),cold=await store('cold')
 const db={hot,summary,cold:async()=>cold}
 const ledger=new Ledger(db,()=>({estimate:null,lines:[],formula:'none',version:'test',warnings:[]}),{archiveGate:archiveFixture(db)})
 const write=hot.write.bind(hot)
 if(mode!=='normal')hot.write=async(steps,options)=>{
  if(mode==='legacy'&&options.id.startsWith('usage:admit:')){
   const oldFence='INSERT INTO admission VALUES(sha256_hex(?),?,sha256_hex(?),sha256_hex(?)) ON CONFLICT(k) DO UPDATE SET v=excluded.v,fingerprint=excluded.fingerprint WHERE admission.v<excluded.v AND admission.owner=excluded.owner'
   return write(steps.map(s=>s.sql.startsWith('INSERT INTO admission(')?{...s,sql:oldFence}:s),options)
  }
  if(!steps.some(s=>s.sql.startsWith(index)))return write(steps,options)
  if(mode==='legacy'){
   // Reproduce the previous schema and its original operation ID, not a
   // marker claiming that the current schema has already been installed.
   const prior=steps.filter(s=>!s.sql.startsWith(index)).map(s=>s.sql.startsWith('CREATE TABLE IF NOT EXISTS admission(')?{sql:oldTable}:s)
   return write(prior,{...options,id:'usage:schema:'+digest(prior.map(s=>s.sql).join('|'))})
  }
  if(mode==='rollback'){
   const r=await write([...steps,{sql:'UPDATE admission SET v=v WHERE 0',expect:1}],options)
   assert.equal(r.status,'conflict');return r
  }
  const r=await write(steps,options);assert.equal(r.status,'committed')
  throw Error('lost schema reply')
 }
 return {ledger,hot,summary,cold,async close(){try{await ledger.stop()}finally{for(const s of stores)await s.close()}}}
}
type Books=Awaited<ReturnType<typeof open>>
async function settle({ledger,hot}:Books){
 for(let i=0;i<200;i++){
  const q=await ledger.queue.backlog();assert.equal(q.dead,0)
  if(!q.pending&&!(await read(hot,'SELECT 1 FROM pending LIMIT 1')).length)return
  await wait(20)
 }
 assert.fail('queue or summary not drained')
}
async function verify(books:Books,events:ReturnType<typeof pair>,archived:boolean,receipts:number){
 const {ledger,hot,summary,cold}=books
 for(const alternate of [false,true]){
  const results=await Promise.all(events.map(e=>ledger.submit(alternate?{...e,eventId:e.eventId+'.replay'}:e)))
  assert.deepEqual(results,['duplicate','duplicate'])
 }
 assert.equal((await read(hot,'SELECT count(*) n FROM tq_receipt'))[0].n,receipts)
 assert.equal((await read(hot,'SELECT count(*) n FROM admission'))[0].n,2)
 assert.equal((await read(hot,'SELECT count(*) n FROM head'))[0].n,2)
 assert.equal((await read(summary,'SELECT count(*) n FROM applied'))[0].n,2)
 assert.equal((await read(summary,"SELECT sum(n) n FROM totals WHERE metric='count'"))[0].n,2)
 assert.equal((await read(summary,"SELECT sum(n) n FROM totals WHERE metric='output'"))[0].n,events.reduce((n,e)=>n+e.raw.output,0))
 if(archived)assert.equal((await read(hot,'SELECT count(*) n FROM detail'))[0].n,0)
 const rows=await read(archived?cold:hot,'SELECT k,v,h,body FROM detail');assert.equal(rows.length,2)
 for(const event of events){
  const k=key(event),row=rows.find(r=>r.k===k);assert(row)
  assert.equal(row.v,event.revision);assert.equal(digest(row.body),row.h)
  assert.deepEqual(JSON.parse(row.body).event,event)
  assert.equal((await read(hot,'SELECT v FROM admission WHERE k=?',k))[0].v,event.revision)
  assert.equal((await read(summary,'SELECT h FROM applied WHERE k=?',k))[0].h,row.h)
 }
}

for(const legacy of [false,true])test(legacy?'旧主键表升级事务回滚、提交丢回包后重启仍按完整键去重':'同索引前缀两笔独立落账，重启及归档前后各自去重',async({onTestFinished})=>{
 const root=usageDirectory(onTestFinished),events=pair(),keys=events.map(key)
 assert.notEqual(keys[0],keys[1]);assert.deepEqual(keys.map(k=>k.slice(0,6)),['033747','033747'])
 let receipts=2
 async function phase(mode:Mode,run:(books:Books)=>Promise<void>){
  const books=await open(root,mode)
  try{await run(books)}finally{await books.close()}
 }
 await phase(legacy?'legacy':'normal',async b=>{
  await b.ledger.start()
  if(legacy){
   // Seed with the previous single-request UPSERT before installing the index.
   for(const e of events)assert.equal(await b.ledger.submit(e),'committed')
  }else assert.deepEqual(await Promise.all(events.map(e=>b.ledger.submit(e))),['committed','committed'])
  await settle(b)
  if(!legacy)await verify(b,events,false,receipts)
 })
 if(legacy)for(const mode of ['rollback','lost-reply'] as const)await phase(mode,async b=>{
  await assert.rejects(b.ledger.start(),mode==='rollback'?/conflict/:/lost schema reply/)
  assert.equal((await read(b.hot,"SELECT count(*) n FROM sqlite_schema WHERE name='admission_prefix'"))[0].n,mode==='rollback'?0:1)
  assert.equal((await read(b.hot,'SELECT count(*) n FROM admission WHERE v=1'))[0].n,2)
 })
 await phase('normal',async b=>{
  await b.ledger.start()
  const indexes=await read(b.hot,"SELECT name,sql FROM sqlite_schema WHERE type='index' AND tbl_name='admission'")
  assert.equal(indexes.filter(r=>r.name==='admission_prefix').length,1)
  assert.equal(indexes.some(r=>r.name==='sqlite_autoindex_admission_1'),legacy)
  await verify(b,events,false,receipts)
  if(legacy){
   events[0]={...events[0],eventId:'new.revision',revision:2,raw:{output:8},measures:{output:{value:8,quality:'reported'}}}
   assert.equal(await b.ledger.submit(events[0]),'committed');receipts++
   await settle(b);await verify(b,events,false,receipts)
  }
  assert.equal(await b.ledger.archive(),2);await verify(b,events,true,receipts)
 })
 await phase('normal',async b=>{
  await b.ledger.start();await verify(b,events,true,receipts);assert.equal(await b.ledger.archive(),0)
 })
},30000)
