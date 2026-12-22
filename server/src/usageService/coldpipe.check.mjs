import assert from 'node:assert/strict'
import {join} from 'node:path'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,day,commit,read,digest} from './ledger.ts'
import {archiveFixture} from './archivefixture.mjs'

// Structural counts only. Request, commit and hand-off numbers are not durations.
const baseline=process.argv[2]==='baseline'
const stores=[],ledgers=[],owner=digest('synthetic'),t=Date.now()-2*day,month=new Date(t).toISOString().slice(0,7)
const keyOf=i=>digest('row'+i),idOf=i=>`cold:fenced:${month}:${keyOf(i)}:1`
async function open(name){const s=new Store(new Metrics());await s.open(join(process.cwd(),name+'.db'),1);stores.push(s);return s}
async function until(test,label){for(let i=0;i<1000;i++){if(await test())return;await new Promise(r=>setTimeout(r,2))}throw Error('not reached: '+label)}
const settle=async()=>{for(let i=0;i<20;i++)await new Promise(r=>setImmediate(r))}
async function make(name){
 const hot=await open(name+'-hot'),summary=await open(name+'-summary'),cold=await open(name+'-cold')
 const db={hot,summary,cold:async()=>cold},gate=archiveFixture(db)
 const ledger=new Ledger(db,()=>({estimate:null,lines:[],formula:'none',version:'test',warnings:[]}),{enabled:false,archiveGate:gate})
 ledgers.push(ledger);await ledger.start();await gate.decide(owner,1,true)
 const save=hot.write.bind(hot),write=cold.write.bind(cold),lookup=cold.lookup.bind(cold),verify=cold.read.bind(cold)
 const hook={write:null,lookup:null},c={},ids=[],found=[]
 let open_=0
 const reset=()=>{Object.assign(c,{claim:0,prove:0,finish:0,release:0,schema:0,write:0,lookup:0,verify:0,sourceCommits:0,coldCommits:0,coldReplies:0,idleHandoffs:0,maxWrites:0});ids.length=found.length=0}
 reset()
 hot.write=async(steps,opt)=>{
  const has=s=>steps.some(x=>x.sql.startsWith(s))
  const type=has('UPDATE head SET location=?')?'finish':has('UPDATE archive SET proof=')?'prove':has('INSERT INTO archive SELECT')?'claim':has('UPDATE archive SET expires=0')?'release':null
  if(type){c[type]++;assert(gate.held);assert.equal(opt.durability,'full')}
  const r=await save(steps,opt);if(type&&r.status==='committed')c.sourceCommits++;return r
 }
 cold.write=async(steps,opt)=>{
  assert(gate.held);assert.equal(opt.durability,'full')
  if(!opt.id.startsWith('cold:')){c.schema++;return write(steps,opt)}
  if(c.write&&!open_)c.idleHandoffs++
  c.write++;ids.push(opt.id);open_++;c.maxWrites=Math.max(c.maxWrites,open_)
  try{const r=await(hook.write?hook.write(steps,opt,write):write(steps,opt));if(r.status==='committed')c.coldCommits++;return r}
  finally{open_--;c.coldReplies++}
 }
 cold.lookup=async id=>{c.lookup++;try{const r=await(hook.lookup?hook.lookup(id,lookup):lookup(id));if(r.status==='committed')found.push(id);return r}finally{c.coldReplies++}}
 cold.read=(...a)=>{c.verify++;return verify(...a)}
 const seed=(from,n=8)=>commit(hot,Array.from({length:n},(_,j)=>{const i=from+j,k=keyOf(i),body=JSON.stringify({i}),h=digest(body);return [
  {sql:`INSERT INTO head VALUES(?,?,?,?,?,1,'test','hot',0,'r')`,params:[k,t+j,1,h,owner]},{sql:'INSERT INTO detail VALUES(?,?,?,?,?)',params:[k,t+j,1,h,body]}]}).flat())
 const intact=async n=>{
  assert.equal((await read(hot,"SELECT count(*) n FROM head JOIN detail USING(k,t,v,h) WHERE location='hot'"))[0].n,n)
  assert.equal((await read(hot,'SELECT count(*) n FROM archive WHERE proof IS NOT NULL AND k IN (SELECT k FROM detail)'))[0].n,0)
 }
 return {hot,cold,gate,ledger,c,ids,found,hook,seed,intact,reset}
}
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r});return {promise,resolve}}
const expected=from=>Array.from({length:8},(_,i)=>idOf(from+i)).sort()
try{
 {
  const x=await make('count')
  for(const slice of ['first','steady']){
   const from=slice==='first'?0:8
   await x.seed(from);x.reset();assert.equal(await x.ledger.archive(),8)
   assert.deepEqual([...x.ids].sort(),expected(from));assert.deepEqual([...x.found].sort(),expected(from));await x.intact(0)
   const {idleHandoffs,maxWrites,...same}=x.c
   assert.deepEqual(same,{claim:1,prove:0,finish:1,release:0,schema:slice==='first'?1:0,write:8,lookup:8,verify:1,sourceCommits:2,coldCommits:8,coldReplies:16})
   if(baseline){assert.equal(idleHandoffs,7);assert.equal(maxWrites,1)}
   else{assert.equal(maxWrites,2);assert(idleHandoffs<7)}
   console.log((baseline?'baseline ':'relay ')+slice,JSON.stringify(x.c))
  }
 }
 if(!baseline){
  // Fixed reply order: a write reply is withheld until its successor is queued.
  {
   const x=await make('ordered');await x.seed(100);x.reset()
   x.hook.write=async(s,o,w)=>{const n=x.c.write,r=await w(s,o);await until(()=>x.c.write>n||x.c.write===8,'successor');return r}
   assert.equal(await x.ledger.archive(),8);assert.equal(x.c.idleHandoffs,0);assert.equal(x.c.maxWrites,2)
   assert.equal(x.c.write,8);assert.equal(x.c.lookup,8);console.log('relay controlled order',JSON.stringify(x.c))
  }
  // Conflict while a sibling is in flight: no release before it settles, no further rows.
  {
   const x=await make('conflict');await x.seed(200);x.reset();const slow=deferred()
   x.hook.write=async(s,o,w)=>{if(o.id===idOf(200))return {status:'conflict',rows:[]};await slow.promise;return w(s,o)}
   let done=false;const run=x.ledger.archive().finally(()=>{done=true});run.catch(()=>{})
   await until(()=>x.c.write===2&&x.c.coldReplies===1,'conflict reply');await settle()
   assert(!done&&x.gate.held);assert.equal(x.c.release,0)
   slow.resolve();await assert.rejects(run,/conflict/)
   assert.equal(x.c.write,2);assert.equal(x.c.release,1);assert.equal(x.c.finish,0);assert(!x.gate.held);await x.intact(8)
   x.hook.write=null;assert.equal(await x.ledger.archive(),8);await x.intact(0)
   console.log('conflict: sibling settled before release, no new rows, 8 hot, retry moves 8')
  }
  // Both replies lost: one waitCold at a time, original IDs only, then the remaining rows continue.
  {
   const x=await make('unknown');await x.seed(300);x.reset();const lost=new Set([idOf(300),idOf(301)]),hidden=new Set(lost)
   const waits=[],wait=x.gate.waitCold;let active=0
   x.gate.waitCold=async id=>{assert.equal(active++,0);waits.push(id);try{await wait(id)}finally{active--}}
   x.hook.write=async(s,o,w)=>{const r=await w(s,o);return lost.has(o.id)?{status:'unknown',rows:[]}:r}
   x.hook.lookup=(id,l)=>hidden.has(id)?Promise.resolve({status:'unknown',rows:[]}):l(id)
   const run=x.ledger.archive();run.catch(()=>{})
   for(let n=1;n<=2;n++){
    await until(()=>waits.length===n&&x.gate.recheckCold,'wait '+n);const id=waits[n-1]
    assert(x.gate.held);assert.equal(x.c.write,2);assert.equal(x.c.release+x.c.finish,0)
    if(n===1){x.gate.recheckCold(id);await until(()=>waits.length===2&&x.gate.recheckCold,'signal is not proof');assert.equal(waits[1],id);waits.pop()}
    hidden.delete(id);assert(x.gate.recheckCold(id))
   }
   assert.equal(await run,8);assert.equal(new Set(waits).size,2);assert.equal(x.c.write,8);assert.deepEqual([...x.ids].sort(),expected(300));await x.intact(0)
   console.log('two lost replies: serial waits, no resubmit, 8 writes for 8 rows')
  }
  // Conflict plus lost reply: the ambiguity is resolved before the error releases leases.
  {
   const x=await make('both');await x.seed(400);x.reset();let hide=true
   x.hook.write=async(s,o,w)=>{if(o.id===idOf(400))return {status:'conflict',rows:[]};await w(s,o);return {status:'unknown',rows:[]}}
   x.hook.lookup=(id,l)=>hide?Promise.resolve({status:'unknown',rows:[]}):l(id)
   let done=false;const run=x.ledger.archive().finally(()=>{done=true});run.catch(()=>{})
   await until(()=>x.gate.recheckCold,'unknown sibling');await settle()
   assert(!done&&x.gate.held);assert.equal(x.c.release,0)
   hide=false;assert(x.gate.recheckCold(idOf(401)));await assert.rejects(run,/conflict/)
   assert.equal(x.c.write,2);assert.equal(x.c.release,1);assert.equal(x.c.finish,0);await x.intact(8)
   console.log('conflict with unknown sibling: held until original ID is found, then released')
  }
  // A committed write without its receipt still fails closed.
  {
   const x=await make('receipt');await x.seed(500);x.reset()
   x.hook.lookup=(id,l)=>id===idOf(500)?Promise.resolve({status:'unknown',rows:[]}):l(id)
   await assert.rejects(x.ledger.archive(),/archive receipt unavailable/)
   assert.equal(x.c.release,1);assert.equal(x.c.finish,0);await x.intact(8)
   console.log('missing receipt after commit: fail closed, 8 hot')
  }
  // Revocation during cold copying is caught by the final source FULL.
  {
   const x=await make('revoke');await x.seed(600);x.reset();let revoked=false
   x.hook.write=async(s,o,w)=>{if(!revoked){revoked=true;await x.gate.decide(owner,2,false)}return w(s,o)}
   await assert.rejects(x.ledger.archive(),/conflict/)
   assert.equal(x.c.write,8);assert.equal(x.c.finish,1);assert.equal(x.c.sourceCommits,1);await x.intact(8)
   console.log('revoked during copy: final FULL conflict, 8 hot and no proof')
  }
 }
}finally{for(const l of ledgers)await l.stop().catch(()=>{});for(const s of stores)await s.close().catch(()=>{})}
