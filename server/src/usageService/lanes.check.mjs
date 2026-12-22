import assert from 'node:assert/strict'
import {join} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,day,commit,read} from './ledger.ts'
import {admissionWriter} from './admission.ts'
import {archiveFixture} from './archivefixture.mjs'

// Order and count only. How many background writes stand before each producer
// commit on the single hot write lane; nothing here is a duration.
const rounds=3,batches=20,width=100
const stores=[],ledgers=[],epoch=Date.now()-2*day
async function open(name){const s=new Store(new Metrics());await s.open(join(process.cwd(),name+'.db'),1);stores.push(s);return s}
function kind(steps,id){
 if(id.startsWith('usage:admit:'))return 'admit'
 if(id.startsWith('tq:'))return id.split(':')[1]
 return steps[0].sql.startsWith('DELETE FROM pending')?'summaryAck':'archive'
}
const event=i=>({v:1,eventId:'e'+i,logicalId:'l'+i,attempt:1,revision:1,requestId:'r'+i,source:'pi',identity:'local',grain:'request',occurredAt:epoch+i,execution:{machine:'m',node:'n',account:'a',accountType:'pi',engine:'pi',purpose:'main',session:'s'+(i%100),model:'fixture'},status:'success',raw:{output:5},normalizer:'pi1',measures:{output:{value:5,quality:'reported'}}})
const tally=(o,k)=>{o[k]=(o[k]??0)+1}
try{
 for(let round=0;round<rounds;round++){
  const hot=await open(round+'-hot'),summary=await open(round+'-summary'),colds=new Map()
  const db={hot,summary,cold:async k=>{if(!colds.has(k))colds.set(k,await open(round+'-cold-'+k));return colds.get(k)}}
  const save=hot.write.bind(hot),open_=new Set(),admits=[]
  hot.write=async(steps,opt)=>{
   const job={kind:kind(steps,opt.id),ahead:[],passed:0}
   if(job.kind==='admit'){assert.equal(opt.durability,'full');job.ahead=[...open_].filter(x=>x.kind!=='admit');admits.push(job)}
   open_.add(job)
   try{return await save(steps,opt)}finally{
    open_.delete(job);job.done=true
    if(job.kind==='admit')job.passed=job.ahead.filter(x=>x.done).length
   }
  }
  const ledger=new Ledger(db,()=>({estimate:null,version:'test',lines:[],formula:'none',warnings:[]}),{enabled:true,idleMs:100,batch:8,archiveGate:archiveFixture(db)})
  ledgers.push(ledger);await ledger.start();admits.length=0
  for(let b=0;b<batches;b++){
   const got=await Promise.all(Array.from({length:width},(_,j)=>ledger.submit(event(b*width+j))))
   assert(got.every(s=>s==='committed'));await pause(0)
  }
  assert.equal(admits.length,batches)
  // Every request must still reach head, with nothing left queued.
  for(let i=0;;i++){
   const left=(await ledger.queue.backlog()).pending+(await read(hot,'SELECT count(*) n FROM pending'))[0].n
   if(!left)break
   assert(i<2400,'background did not drain');await pause(25)
  }
  assert.equal((await read(hot,'SELECT count(*) n FROM head'))[0].n,batches*width)
  const ahead={},served={},behind={}
  for(const a of admits){tally(ahead,a.ahead.length);tally(served,a.passed);for(const x of a.ahead.slice(1))tally(behind,x.kind)}
  const queued=admits.filter(a=>a.ahead.length>=2).length
  console.log(JSON.stringify({round,batches,aheadAtSubmit:ahead,servedBefore:served,queuedAhead:queued,queuedPercent:100*queued/batches,queuedKinds:behind}))
  await ledger.stop()
 }
 // Fixed order: background 1 is already on the worker, background 2 is queued, then a producer commit.
 {
  const db=await open('order');await commit(db,[{sql:'CREATE TABLE t(x)'}],'schema')
  const order=[],put=id=>db.write([{sql:'INSERT INTO t VALUES(1)'}],{id,durability:'full'}).then(r=>{assert.equal(r.status,'committed');order.push(id)})
  const submit=admissionWriter(db)
  const first=put('background-1');await new Promise(r=>setImmediate(r))
  const second=put('background-2'),admit=submit([{sql:'INSERT INTO t VALUES(2)',expect:1}]).then(r=>{assert.equal(r.status,'committed');order.push('admission')})
  await Promise.all([first,second,admit])
  console.log(JSON.stringify({controlledOrder:order}))
  assert.deepEqual(order,['background-1','background-2','admission'])
 }
}finally{for(const l of ledgers)await l.stop().catch(()=>{});for(const s of stores)await s.close().catch(()=>{})}
