import assert from 'node:assert/strict'
import {join} from 'node:path'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,day,commit,read,digest} from './ledger.ts'
import {Queries} from './query.ts'
import {canonical,content} from './v1.ts'
import {maintenancePause} from './partitions.ts'
import {archiveFixture} from './archivefixture.mjs'
const stores=[]
async function open(name){const s=new Store(new Metrics());await s.open(join(process.cwd(),name+'.db'),1);stores.push(s);return s}
const hot=await open('hot'),summary=await open('summary'),cold=await open('cold')
let count={},fault=false,lose=false,original,authorityWrites=0,authCommits=0,authChecks=0,committed=0
const db={hot,summary,cold:async()=>{count.borrow++;return cold}},gate=archiveFixture(db)
const ledger=new Ledger(db,()=>({estimate:null,lines:[],formula:'none',version:'test',warnings:[]}),{enabled:false,archiveGate:gate})
const owner=digest('synthetic'),t=Date.now()-day*2,month=new Date(t).toISOString().slice(0,7)
const ids=new Set(),save=hot.write.bind(hot)
const reset=()=>{count={borrow:0,claim:0,prove:0,finish:0,schema:0,copy:0,receipt:0,verify:0,access:0};ids.clear()}
async function seed(n,distinct=false){const steps=[];for(let i=0;i<8;i++){
 const k=digest('row'+(n+i)),body=JSON.stringify({i:n+i}),h=digest(body)
 steps.push({sql:`INSERT INTO head VALUES(?,?,?,?,?,1,'test','hot',0,'r')`,params:[k,t,1,h,distinct==='same'?digest('fresh'):distinct?digest('owner'+i):owner]},{sql:'INSERT INTO detail VALUES(?,?,?,?,?)',params:[k,t,1,h,body]})
 }await commit(hot,steps);reset()}
try{
 await ledger.start();await gate.decide(owner,1,true)
 hot.write=async(steps,opt)=>{
  const type=steps.some(s=>s.sql.startsWith('UPDATE head SET location=?'))?'finish':steps.some(s=>s.sql.startsWith('UPDATE archive SET proof='))?'prove':steps.some(s=>s.sql.startsWith('INSERT INTO archive SELECT'))?'claim':null
  if(type){count[type]++;assert(gate.held);assert.equal(opt.durability,'full')}
  if(type==='finish')assert.equal(steps.filter(s=>s.sql.startsWith('UPDATE archive SET proof=')).length,8)
  if(type==='finish'&&fault){fault=false;const last=steps.filter(s=>s.sql.startsWith('UPDATE head SET location=?')).at(-1);await commit(hot,[{sql:'INSERT INTO pending VALUES(?,1,?,?)',params:[last.params[1],'bad',t]}])}
  if(opt.id.startsWith('usage:access'))authorityWrites++
  const reply=await save(steps,opt)
  if(reply.status==='committed'&&type)committed++
  if(reply.status==='committed'&&opt.id.startsWith('usage:access'))authCommits++
  if(type==='finish'&&lose){lose=false;original=opt.id;assert.equal(reply.status,'committed');return {status:'unknown',rows:[]}}
  return reply
 }
 const write=cold.write.bind(cold),lookup=cold.lookup.bind(cold),verify=cold.read.bind(cold),access=hot.read.bind(hot)
 cold.write=(steps,opt)=>{assert(gate.held);assert.equal(opt.durability,'full');if(opt.id.startsWith('cold:')){count.copy++;ids.add(opt.id);assert.equal(opt.id,`cold:fenced:${month}:${steps[0].params[0]}:1`)}else count.schema++;return write(steps,opt)}
 cold.lookup=id=>{assert(ids.has(id));count.receipt++;return lookup(id)}
 cold.read=(steps,...a)=>{count.verify++;return verify(steps,...a)}
 hot.read=(steps,...a)=>{if(steps[0].sql.includes('SELECT 1 FROM usage_archive_access')){count.access++;authChecks+=steps.length};return access(steps,...a)}
 await seed(0);assert.equal(await ledger.archive(),8);assert.equal(ids.size,8);assert.equal(count.receipt,8)
 assert.equal((await read(hot,'SELECT count(*) n FROM detail'))[0].n,0);assert(!gate.held)
 console.log('eight rows, preauthorized, structural counts',JSON.stringify(count))
 if(process.argv[2]==='baseline')assert.equal(count.finish,8)
 else{
  assert.deepEqual(count,{borrow:1,claim:1,prove:0,finish:1,schema:1,copy:8,receipt:8,verify:1,access:1})
  await seed(8);fault=true;await assert.rejects(ledger.archive(),/conflict/)
  assert.equal((await read(hot,'SELECT count(*) n FROM detail'))[0].n,8)
  assert.equal((await read(hot,"SELECT count(*) n FROM head WHERE location='hot'"))[0].n,8)
  assert.equal((await read(hot,'SELECT count(*) n FROM archive JOIN detail USING(k) WHERE proof IS NULL'))[0].n,8)
  assert(!gate.held);console.log('last-row pending rolled back all proofs, locations and deletes')
  await commit(hot,[{sql:'DELETE FROM pending'},{sql:'UPDATE archive SET expires=0'}])
  reset();lose=true
  const running=ledger.archive()
  for(let n=0;n<500&&!gate.reconcile;n++)await new Promise(resolve=>setTimeout(resolve,5))
  assert(gate.reconcile&&gate.held);const real=hot.lookup.bind(hot)
  hot.lookup=async id=>{assert.equal(id,original);return {status:'unknown',rows:[]}}
  assert.equal(await gate.reconcile(),false);assert(gate.held)
  hot.lookup=async id=>{assert.equal(id,original);return {status:'committed',rows:[[{decision:'stale'}]]}}
  assert.equal(await gate.reconcile(),false);assert(gate.held)
  hot.lookup=async id=>{assert.equal(id,original);return real(id)}
  assert.equal(await gate.reconcile(),true);assert.equal(await running,8);assert(!gate.held);assert.equal(count.finish,1);hot.lookup=real
  console.log('lost reply: missing and stale evidence held; exact hot receipt released without resubmission')
  for(const distinct of [true,'same']){
   await seed(distinct===true?16:24,distinct);authorityWrites=authCommits=authChecks=committed=0
   assert.equal(await ledger.archive(),8)
   assert.equal(authorityWrites,distinct===true?24:3);assert.equal(authCommits,authorityWrites);assert.equal(authChecks,distinct===true?8:1);assert.equal(committed,2)
   console.log(distinct===true?'8 distinct scopes':'8 one fresh scope',JSON.stringify({...count,authorityWrites,authCommits,authChecks,sourceCommits:committed,walSync:null}))
  }
  await seed(32)
  const normal=cold.write,normalLookup=cold.lookup
  let lostId,missing=true
  cold.write=async(steps,opt)=>{const result=await normal(steps,opt);if(!lostId&&opt.id.startsWith('cold:')){lostId=opt.id;assert.equal(result.status,'committed');return {status:'unknown',rows:[]}}return result}
  cold.lookup=id=>{if(missing){assert.equal(id,lostId);missing=false;return Promise.resolve({status:'unknown',rows:[]})}return normalLookup(id)}
  const archiving=ledger.archive()
  for(let n=0;n<500&&!gate.recheckCold;n++)await new Promise(resolve=>setTimeout(resolve,5))
  assert(gate.held&&gate.recheckCold);assert.equal(count.copy,2);assert.equal(count.finish,0);assert.equal(gate.recheckCold('wrong'),false)
  assert.equal(gate.recheckCold(lostId),true);assert.equal(await archiving,8);assert.equal(count.copy,8);assert(!gate.held)
  console.log('cold reply lost: original ID rechecked while pinned, 8 copies for 8 rows, no resubmit')
  assert.equal(maintenancePause(50,true),100);assert.equal(maintenancePause(50,false),450);assert.equal(maintenancePause(1,true),100)
  const schema=await read(hot,"SELECT type FROM sqlite_schema WHERE tbl_name='staging'")
  assert.deepEqual(schema.map(x=>x.type),['table']);console.log('fresh staging: table only, no separate rowid index')
  const plans=[];hot.write=(steps,opt)=>{if(opt.id.startsWith('usage:admit:'))plans.push({steps,opt});return save(steps,opt)}
  const events=Array.from({length:8},(_,i)=>({v:1,eventId:'e'+i,logicalId:'l'+i,attempt:1,revision:1,requestId:'r'+i,source:'pi',identity:'provider',provider:{namespace:'test',key:'key'+i},grain:'request',occurredAt:t,execution:{machine:'m',node:'n',account:'a',accountType:'pi',engine:'pi',purpose:'main'},status:'success',raw:{output:3,input:1},normalizer:'pi1',measures:{output:{value:3,quality:'reported'}}}))
  const expected=events.map(e=>[canonical(e),digest(content(e))]);const pending=events.map(e=>ledger.submit(e));events[0].raw.output=999
  assert.deepEqual(await Promise.all(pending),Array(8).fill('committed'));assert.equal(plans.length,1);assert.equal(plans[0].opt.durability,'full')
  const {steps}=plans[0];assert.equal(steps.length,4)
  for(let i=0;i<8;i++){assert.equal(steps[3].params[i*3+2],expected[i][0]);assert.equal(steps[2].params[i*4+2],expected[i][1])}
  console.log('8 provider events, immutable canonical bodies and fingerprints, 1 FULL, 4 SQL')
  const q=new Queries(ledger,async()=>({revision:1,allows:()=>true,monitor:true,export:true}))
  let diagnostics=0;hot.read=(steps,...a)=>{if(steps.some(s=>s.sql.includes('archiveBacklog'))){assert.equal(steps.length,3);diagnostics++}return access(steps,...a)}
  assert.notEqual((await q.snapshot()).coverage,'unavailable');assert.equal(diagnostics,1);console.log('three health diagnostics, one reader call, queue separate')
 }
}finally{await ledger.stop();for(const s of stores)await s.close()}
