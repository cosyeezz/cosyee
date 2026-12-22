import assert from 'node:assert/strict'
import {join} from 'node:path'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,day,commit,read,digest} from './ledger.ts'
import {copyBatch} from './coldbatch.ts'
import {archiveFixture} from './archivefixture.mjs'
import {coldBatchFixture} from './coldbatchfixture.mjs'

// The cold side is a simulation (see coldbatchfixture.mjs). These cases check the Usage
// adapter against the interface it asks for, not any Storage behaviour. Counts, no durations.
const stores=[],ledgers=[],fixtures=[],owner=digest('synthetic'),t=Date.now()-2*day,month=new Date(t).toISOString().slice(0,7)
const keyOf=i=>digest('row'+i),idOf=i=>`cold:fenced:${month}:${keyOf(i)}:1`,bodyOf=i=>JSON.stringify({i})
const insert='INSERT INTO detail SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM usage_expired WHERE k=? AND v>=?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,h=excluded.h,body=excluded.body WHERE detail.v<excluded.v'
const entryOf=(i,body=bodyOf(i))=>({id:idOf(i),steps:[{sql:insert,params:[keyOf(i),t+i%100,1,digest(body),body,keyOf(i),1],expect:1}]})
const range=(from,n=8)=>Array.from({length:n},(_,j)=>from+j)
const tables=[{sql:'CREATE TABLE IF NOT EXISTS detail(k TEXT PRIMARY KEY,t INTEGER,v INTEGER,h TEXT,body TEXT)'},{sql:'CREATE TABLE IF NOT EXISTS usage_expired(k TEXT PRIMARY KEY,v INTEGER NOT NULL)'}]
async function open(name){const s=new Store(new Metrics());await s.open(join(process.cwd(),name+'.db'),1);stores.push(s);return s}
function simulate(name,options){const f=coldBatchFixture(join(process.cwd(),name+'-sim.db'),options);fixtures.push(f);return f}
async function until(test,label){for(let i=0;i<1000;i++){if(await test())return;await new Promise(r=>setTimeout(r,2))}throw Error('not reached: '+label)}
const settle=async()=>{for(let i=0;i<20;i++)await new Promise(r=>setImmediate(r))}
async function make(name,{batch=true}={}){
 const hot=await open(name+'-hot'),summary=await open(name+'-summary'),sim=batch?simulate(name):undefined,cold=sim?.store??await open(name+'-cold')
 const db={hot,summary,cold:async()=>cold},gate=archiveFixture(db),c={}
 if(sim)gate.coldBatch=store=>{assert.equal(store,cold);assert(gate.held);return sim.port}
 const ledger=new Ledger(db,()=>({estimate:null,lines:[],formula:'none',version:'test',warnings:[]}),{enabled:false,archiveGate:gate})
 ledgers.push(ledger);await ledger.start();await gate.decide(owner,1,true)
 const reset=()=>{Object.assign(c,{claim:0,finish:0,release:0,sourceFull:0,coldFull:0,coldSchema:0});if(sim)Object.assign(sim.state,{writeCalls:0,executed:0,limitRejects:0,lookupCalls:0,settledCalls:0,schemaWrites:0,reads:0,itemsSubmitted:0})}
 reset()
 const save=hot.write.bind(hot)
 hot.write=async(steps,opt)=>{
  const has=s=>steps.some(x=>x.sql.startsWith(s))
  const type=has('UPDATE head SET location=?')?'finish':has('INSERT INTO archive SELECT')?'claim':has('UPDATE archive SET expires=0')?'release':null
  if(type){c[type]++;assert(gate.held);assert.equal(opt.durability,'full')}
  const r=await save(steps,opt)
  if(type&&r.status==='committed')c.sourceFull++
  return r
 }
 if(!sim){const write=cold.write.bind(cold);cold.write=(steps,opt)=>{assert.equal(opt.durability,'full');c[opt.id.startsWith('cold:')?'coldFull':'coldSchema']++;return write(steps,opt)}}
 const seed=from=>commit(hot,range(from).flatMap(i=>[
  {sql:`INSERT INTO head VALUES(?,?,?,?,?,1,'test','hot',0,'r')`,params:[keyOf(i),t+i%100,1,digest(bodyOf(i)),owner]},
  {sql:'INSERT INTO detail VALUES(?,?,?,?,?)',params:[keyOf(i),t+i%100,1,digest(bodyOf(i)),bodyOf(i)]}]))
 // Rows still served from hot, with no proof that could release them.
 const intact=async n=>{
  assert.equal((await read(hot,"SELECT count(*) n FROM head JOIN detail USING(k,t,v,h) WHERE location='hot'"))[0].n,n)
  assert.equal((await read(hot,'SELECT count(*) n FROM archive WHERE proof IS NOT NULL AND k IN (SELECT k FROM detail)'))[0].n,0)
 }
 const copies=()=>sim.count('SELECT count(*) n FROM detail'),receipts=()=>sim.count('SELECT count(*) n FROM sim_batch_receipts')
 const prepare=async(...steps)=>{assert.equal((await sim.store.write([...tables,...steps],{durability:'full'})).status,'committed')}
 return {hot,gate,ledger,c,sim,reset,seed,intact,copies,receipts,prepare}
}
const picked=(x,...names)=>Object.fromEntries(names.map(n=>[n,x.sim.state[n]]))
try{
 // 0. FULL per protected slice of 8 rows, schema creation excluded: 10 on the row path, 3 here.
 {
  const old=await make('rowpath',{batch:false}),x=await make('count')
  for(const [slice,from] of [[1,0],[2,8]]){
   await old.seed(from);old.reset();assert.equal(await old.ledger.archive(),8);await old.intact(0)
   assert.equal(old.c.sourceFull,2);assert.equal(old.c.coldFull,8)
   await x.seed(from);x.reset();assert.equal(await x.ledger.archive(),8);await x.intact(0)
   assert.deepEqual(x.c,{claim:1,finish:1,release:0,sourceFull:2,coldFull:0,coldSchema:0})
   assert.deepEqual(picked(x,'writeCalls','executed','lookupCalls','settledCalls','schemaWrites','reads','itemsSubmitted'),{writeCalls:1,executed:1,lookupCalls:1,settledCalls:0,schemaWrites:slice===1?1:0,reads:1,itemsSubmitted:8})
   assert.deepEqual(x.sim.state.lastLookupIds,range(from).map(idOf))
   console.log(JSON.stringify({slice,rows:8,rowPathFull:old.c.sourceFull+old.c.coldFull,batchPathFull:x.c.sourceFull+x.sim.state.executed,coldSide:'simulated'}))
  }
  assert.equal(x.copies(),16)
 }
 // 1. After a reopen every original ID is found one by one.
 {
  const x=await make('reopen');await x.seed(100);assert.equal(await x.ledger.archive(),8)
  x.sim.close();const again=simulate('reopen'),ids=range(100).map(idOf)
  assert.deepEqual(await again.port.lookupBatch(ids),{status:'ok',rows:Array(8).fill('committed')})
  for(const id of ids)assert.deepEqual((await again.port.lookupBatch([id])).rows,['committed'])
  assert.deepEqual((await again.port.lookupBatch([idOf(999)])).rows,['unknown'])
  assert.equal(again.count('SELECT count(*) n FROM detail'),8);console.log('1 reopen: 8 original IDs found')
 }
 // 2. The fifth row conflicts: nothing of the eight remains, the culprit is named.
 {
  const x=await make('conflict'),blocked=keyOf(204);await x.seed(200)
  await x.prepare({sql:'INSERT INTO detail VALUES(?,?,2,?,?)',params:[blocked,t,'newer','newer']});x.reset()
  await assert.rejects(x.ledger.archive(),e=>e.message==='cold batch conflict: '+idOf(204))
  assert.equal(x.copies(),1);assert.equal(x.receipts(),0)
  assert.deepEqual(x.sim.state.lastItems.map(i=>i.status),range(0).map(i=>i===4?'conflict':'notRun'))
  assert.equal(x.sim.state.lookupCalls,0);assert.equal(x.c.release,1);assert.equal(x.c.finish,0);assert(!x.gate.held);await x.intact(8)
  await x.sim.store.write([{sql:'DELETE FROM detail WHERE k=?',params:[blocked],expect:1}],{durability:'full'})
  assert.equal(await x.ledger.archive(),8);assert.equal(x.copies(),8);await x.intact(0)
  console.log('2 fifth row conflicts: 0 of 8 kept, original ID reported, 8 hot; retry moves 8')
 }
 // 3. Lost reply: the same eight IDs are looked up, never written again.
 {
  const x=await make('lost');await x.seed(300);x.reset();x.sim.state.loseReply=true
  assert.equal(await x.ledger.archive(),8);assert.equal(x.c.finish,1);assert.equal(x.copies(),8);await x.intact(0)
  assert.deepEqual(picked(x,'writeCalls','lookupCalls','settledCalls'),{writeCalls:1,lookupCalls:1,settledCalls:0})
  console.log('3 lost reply: 1 write, 1 lookup, 8 found')
 }
 // 4. Three rows already committed one by one, then the whole slice is delivered.
 {
  const x=await make('partial');await x.seed(400);await x.prepare()
  for(const i of range(401,3))assert.equal((await x.sim.port.writeBatch([entryOf(i)],{durability:'full'})).status,'committed')
  assert.equal(x.copies(),3);x.reset();assert.equal(await x.ledger.archive(),8)
  assert.deepEqual(x.sim.state.lastItems.map(i=>i.status),range(400).map(i=>i>400&&i<404?'duplicate':'committed'))
  assert.equal(x.sim.state.writeCalls,1);assert.equal(x.c.finish,1);assert.equal(x.copies(),8);assert.equal(x.receipts(),8);await x.intact(0)
  console.log('4 three committed earlier: 3 duplicate, 5 committed, 8 copies')
 }
 // 5. Same original ID with other content: the whole batch rolls back.
 {
  const x=await make('digest');await x.seed(500);await x.prepare()
  assert.equal((await x.sim.port.writeBatch([entryOf(503,'other')],{durability:'full'})).status,'committed');x.reset()
  await assert.rejects(x.ledger.archive(),e=>e.message==='cold batch conflict: '+idOf(503))
  assert.equal(x.copies(),1);assert.equal(x.sim.count("SELECT count(*) n FROM detail WHERE body='other'"),1);assert.equal(x.receipts(),1)
  assert.equal(x.c.release,1);assert.equal(x.c.finish,0);await x.intact(8);console.log('5 same ID, other content: all rolled back, 8 hot')
 }
 // 6a. A failed lookup and a missing ID both hold everything, even after a committed reply.
 {
  const x=await make('held');await x.seed(600);x.reset();const s=x.sim.state;s.failLookups=1
  let done=false;const run=x.ledger.archive().finally(()=>{done=true});run.catch(()=>{})
  for(const [n,hide] of [[1,range(600)],[2,[605]],[3,[]]]){
   await until(()=>s.settledCalls===n,'hold '+n);await settle()
   assert(!done&&x.gate.held);assert.equal(x.c.release+x.c.finish,0);assert.equal(s.writeCalls,1);assert.equal(s.lookupCalls,n);await x.intact(8)
   s.hideIds=new Set(hide.map(idOf));assert.equal(x.sim.notify(),1)
  }
  assert.equal(await run,8);assert.equal(s.writeCalls,1);assert.equal(s.lookupCalls,4);assert.equal(x.c.finish,1);await x.intact(0)
  console.log('6a failed lookup, all missing, one missing: held each time, released on 8 found, no rewrite')
 }
 // 6b. Missing and closed is the only absence that releases the leases.
 {
  const x=await make('closed');await x.seed(650);x.reset();Object.assign(x.sim.state,{dropWrites:true,closed:true})
  await assert.rejects(x.ledger.archive(),e=>e.message.startsWith('cold batch closed')&&range(650).every(i=>e.message.includes(idOf(i))))
  assert.equal(x.sim.state.settledCalls,0);assert.equal(x.c.release,1);assert.equal(x.c.finish,0);assert.equal(x.copies(),0);await x.intact(8)
  console.log('6b missing and closed: released, 8 hot')
 }
 // 7. Revoked between the cold commit and the source finish. As on the row path, a refused
 // finish leaves the lease to expire instead of clearing it.
 {
  const x=await make('revoke');await x.seed(700);x.reset();x.sim.hooks.afterCommit=()=>x.gate.decide(owner,2,false)
  await assert.rejects(x.ledger.archive(),/^Error: conflict$/)
  assert.equal(x.copies(),8);assert.equal(x.c.finish,1);assert.equal(x.c.sourceFull,1);assert.equal(x.c.release,0);assert(!x.gate.held);await x.intact(8)
  console.log('7 revoked after cold commit: finish refused, 8 hot, no proof')
 }
 // 8. Over the limit: refused before execution, halved, and a single oversized row fails.
 {
  const size=rows=>Buffer.byteLength(JSON.stringify(rows.map(i=>entryOf(i))))
  const x=await make('split');await x.seed(800);x.reset();x.sim.state.limitBytes=Math.max(size(range(800,4)),size(range(804,4)))
  assert.equal(await x.ledger.archive(),8);assert.equal(x.copies(),8);assert.equal(x.c.finish,1);await x.intact(0)
  assert.deepEqual(picked(x,'writeCalls','limitRejects','executed','lookupCalls'),{writeCalls:3,limitRejects:1,executed:2,lookupCalls:2})
  const y=await make('oversized');await y.seed(820);y.reset();y.sim.state.limitBytes=10
  await assert.rejects(y.ledger.archive(),/cold batch limit/)
  assert.deepEqual(picked(y,'writeCalls','executed','lookupCalls'),{writeCalls:4,executed:0,lookupCalls:0})
  assert.equal(y.c.release,1);assert.equal(y.copies(),0);await y.intact(8)
  // Halves are separate commits: the first may stay when the second fails, and a retry finds it.
  const z=await make('halves');await z.seed(840);await z.prepare({sql:'INSERT INTO detail VALUES(?,?,2,?,?)',params:[keyOf(846),t,'newer','newer']})
  z.reset();z.sim.state.limitBytes=Math.max(size(range(840,4)),size(range(844,4)))
  await assert.rejects(z.ledger.archive(),e=>e.message==='cold batch conflict: '+idOf(846))
  assert.equal(z.receipts(),4);assert.equal(z.c.release,1);assert.equal(z.c.finish,0);await z.intact(8)
  await z.sim.store.write([{sql:'DELETE FROM detail WHERE k=?',params:[keyOf(846)],expect:1}],{durability:'full'})
  assert.equal(await z.ledger.archive(),8);assert.equal(z.receipts(),8);await z.intact(0)
  console.log('8 limit: 8 split into 4+4; single oversized row fails; a kept half is a duplicate on retry')
 }
 // Adapter alone: definite refusals never look up, a thrown write is ambiguous, a dead
 // notification channel keeps the caller pinned.
 {
  const one=[entryOf(900)];let looked=0
  const port=(write,rows,settled)=>({writeBatch:write,async lookupBatch(){looked++;return {status:'ok',rows}},settled})
  for(const status of ['rolledBack','restricted','cancelled','closed','timeout','overloaded'])
   await assert.rejects(copyBatch(port(async()=>({status}),[]),one),new RegExp('cold batch '+status))
  assert.equal(looked,0)
  await copyBatch(port(async()=>{throw Error('lost')},['committed']),one);assert.equal(looked,1)
  let ended=false;void copyBatch(port(async()=>({status:'committed'}),['unknown'],async()=>{throw Error('dead')}),one).finally(()=>{ended=true})
  await settle();assert(!ended);assert.equal(looked,2);console.log('adapter: refusals, thrown write and dead channel')
 }
}finally{for(const l of ledgers)await l.stop().catch(()=>{});for(const f of fixtures)try{f.close()}catch{};for(const s of stores)await s.close().catch(()=>{})}
