import {test} from 'vitest'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,day,commit,read,digest} from './ledger.ts'
import {SliceTrace} from './diagnostics.ts'
import {archiveFixture} from './archive.fixture.ts'
import {usageDirectory} from './directory.fixture.ts'

test('同月与跨月、保护缺失和积压让行', async ({onTestFinished}) => {
  const root = usageDirectory(onTestFinished)
  const handles:Store[]=[],ledgers:Ledger[]=[]
  let traceSeq=0
  async function open(name:string){const s=new Store(new Metrics());await s.open(join(root,name+'.db'),1);handles.push(s);return s}
  async function make(name:string,{enabled=false,leaseMs=30000,trace=false}={}){
   const hot=await open(name+'-hot'),summary=await open(name+'-summary'),cold=await open(name+'-cold')
   const db={hot,summary,cold:async()=>cold}
   const g=archiveFixture(db)
   const slices:any[]=[]
   const options:any={enabled,leaseMs,idleMs:100,batch:8,archiveGate:g}
   if(trace)options.onSlice=(s:any)=>slices.push(s)
   const ledger=new Ledger(db,()=>({estimate:null,lines:[],formula:'none',version:'test',warnings:[]}),options)
   ledgers.push(ledger)
   await ledger.start()
   return {hot,summary,cold,db,gate:g,ledger,slices}
  }
  const owner=digest('synthetic')
  function trace(limit=8){return new SliceTrace('boundary:'+(++traceSeq),0,0,performance.now(),limit)}
  async function seed(hot:any,{n=8,offset=0,t=Date.now()-2*day,ownerOf=(_i:number)=>owner}={}){
   const steps=[]
   for(let i=0;i<n;i++){
    const k=digest('row'+(offset+i)),body=JSON.stringify({i:offset+i}),h=digest(body)
    steps.push({sql:`INSERT INTO head VALUES(?,?,?,?,?,1,'test','hot',0,'r')`,params:[k,t,1,h,ownerOf(i)]},
     {sql:'INSERT INTO detail VALUES(?,?,?,?,?)',params:[k,t,1,h,body]})
   }
   await commit(hot,steps)
  }
  const ids=(keys:any)=>keys.map((k:any)=>digest('row'+k))
  try{
   // 1. Same-month batch uses protected group path; cold schema is prepared once per store.
   {
    const {hot,cold,gate,ledger}=await make('batch')
    await gate.decide(owner,1,true);await seed(hot,{n:8,offset:0})
    const save=hot.write.bind(hot),copy=cold.write.bind(cold),find=cold.lookup.bind(cold),check=cold.read.bind(cold)
    let count:any,resetIds
    const reset=()=>{count={claim:0,finish:0,copy:0,schema:0,receipt:0,verify:0};resetIds=[]}
    reset()
    hot.write=async(steps,opt)=>{
     const type=steps.some(s=>s.sql.startsWith('UPDATE head SET location=?'))?'finish':steps.some(s=>s.sql.startsWith('INSERT INTO archive SELECT'))?'claim':null
     if(type){count[type]++;assert(gate.held);assert.equal(opt.durability,'full')}
     return save(steps,opt)
    }
    cold.write=async(steps,opt)=>{assert(gate.held);assert.equal(opt.durability,'full');if(opt.id.startsWith('cold:')){count.copy++;resetIds.push(opt.id)}else count.schema++;return copy(steps,opt)}
    cold.lookup=async id=>{count.receipt++;return find(id)}
    cold.read=async(...a)=>{if(a[0][0].sql.includes('FROM detail'))count.verify++;return check(...a)}
    const first=trace()
    assert.equal(await ledger.archive(Date.now(),8,first),8)
    assert.deepEqual(count,{claim:1,finish:1,copy:8,schema:1,receipt:8,verify:1})
    assert.equal(first.sample.moved,8);assert.equal(first.sample.selected,8);assert.equal(first.sample.processed,0)
    assert.equal(first.sample.due,8);assert.equal(first.sample.remainingDue,0);assert.equal(first.sample.remainingOldestMs,null)
    assert(first.sample.oldestDueMs!>=0&&first.sample.partitionWaitMs&&Object.keys(first.sample.partitionWaitMs).length===1)
    assert.equal(first.sample.stages.claimFull!.calls,1);assert.equal(first.sample.stages.finishFull!.calls,1)
    assert.equal(first.sample.stages.coldFull!.calls,8);assert.equal(first.sample.stages.lookup!.calls,8);assert.equal(first.sample.stages.verify!.calls,1)
    assert.equal(first.sample.mainLoop,null) // filled only by the maintenance tracer finish
    assert.deepEqual(first.sample.skipped,{})
    assert.equal(new Set(resetIds).size,8);assert(resetIds!.every((id:string)=>id.startsWith('cold:fenced:')))
    await seed(hot,{n:8,offset:8});reset()
    const second=trace()
    assert.equal(await ledger.archive(Date.now(),8,second),8)
    assert.equal(count.schema,0);assert.equal(count.copy,8);assert.equal(count.receipt,8);assert.equal(count.verify,1)
    assert.equal(second.sample.moved,8);assert.equal(second.sample.remainingDue,0)
    assert.equal((await read(cold,'SELECT count(*) n FROM detail'))[0].n,16)
    assert.equal((await read(hot,'SELECT count(*) n FROM detail'))[0].n,0)
    hot.write=save;cold.write=copy;cold.lookup=find;cold.read=check
    await ledger.stop()
   }
   // 2. A batch provider missing complete unknown protection never falls back to legacy release.
   for(const missing of ['holdUnknown','waitCold']){
    const {hot,ledger,gate}=await make('incomplete-'+missing)
    await seed(hot,{n:8,offset:20})
    gate[missing]=undefined
    let withBatch=0,writes=0
    const batch=gate.withBatch.bind(gate)
    gate.withBatch=(refs:any,run:any)=>{withBatch++;return batch(refs,run)}
    const save=hot.write.bind(hot)
    hot.write=async(steps,opt)=>{if(opt.id.startsWith('usage:archive')||steps.some(s=>s.sql.includes('archive')))writes++;return save(steps,opt)}
    const t=trace()
    assert.equal(await ledger.archive(Date.now(),8,t),0)
    assert.equal(withBatch,0);assert.equal(writes,0)
    assert.equal(t.sample.skipped.unprotected,8);assert.equal(t.sample.moved,0)
    assert.equal((await read(hot,'SELECT count(*) n FROM detail'))[0].n,8)
    assert.equal((await read(hot,"SELECT count(*) n FROM archive"))[0].n,0)
    assert.equal((await read(hot,"SELECT count(*) n FROM head WHERE location='hot'"))[0].n,8)
    hot.write=save
    await ledger.stop()
   }

   // 3. Single row and cross-month batches stay on the legacy per-row path with per-slice revision reuse.
   {
    const {hot,cold,gate,ledger}=await make('legacy')
    await gate.decide(owner,1,true)
    let withBatch=0,currentCalls=0
    const batch=gate.withBatch.bind(gate),current=gate.current.bind(gate)
    gate.withBatch=(refs:any,run:any)=>{withBatch++;return batch(refs,run)}
    gate.current=async (scope:any)=>{currentCalls++;return current(scope)}
    await seed(hot,{n:1,offset:40})
    const one=trace(1)
    assert.equal(await ledger.archive(Date.now(),1,one),1)
    assert.equal(withBatch,0);assert.equal(one.sample.moved,1);assert.equal(one.sample.skipped.unprotected??0,0)
    assert.equal((await read(hot,'SELECT count(*) n FROM detail'))[0].n,0)
    // Two rows in distinct UTC months for one owner: legacy path, revision resolved once.
    const now=new Date(),base=Date.UTC(now.getUTCFullYear(),now.getUTCMonth()-1,5),prev=Date.UTC(now.getUTCFullYear(),now.getUTCMonth()-2,5)
    assert(base<=Date.now()-day&&prev<base)
    await seed(hot,{n:2,offset:50,t:prev});await seed(hot,{n:2,offset:52,t:base})
    currentCalls=0
    const cross=trace(8)
    assert.equal(await ledger.archive(Date.now(),8,cross),4)
    assert.equal(withBatch,0);assert.equal(currentCalls,1);assert.equal(cross.sample.moved,4)
    assert.equal((await read(hot,'SELECT count(*) n FROM detail'))[0].n,0)
    assert.equal((await read(cold,'SELECT count(*) n FROM detail'))[0].n,5)
    // Same month with one legacy row under missing revision reports no-authority.
    await seed(hot,{n:1,offset:60})
    const saved=gate.current;gate.current=async()=>undefined
    const none=trace(1)
    assert.equal(await ledger.archive(Date.now(),1,none),0)
    assert.equal(none.sample.skipped['no-authority'],1)
    gate.current=saved
    assert.equal(await ledger.archive(Date.now(),1),1)
    // Legacy path releases its lease on an unresolved cold write; batch path does not.
    await seed(hot,{n:1,offset:61})
    const target=digest('row61')
    const cw=cold.write.bind(cold)
    cold.write=async()=>({status:'unknown',rows:[]})
    try{await assert.rejects(ledger.archive(Date.now(),1),/unknown/)}finally{cold.write=cw}
    const [arch]=await read(hot,'SELECT expires FROM archive WHERE k=?',target)
    assert.equal(arch.expires,0)
    assert.equal((await read(hot,"SELECT count(*) n FROM head WHERE location='hot'"))[0].n,1)
    assert.equal(await ledger.archive(Date.now(),1),1)
    await ledger.stop()

   }
   // 4. Queue pressure yields; trace reports cutoff backlog curve and moved counts.
   {
    const {hot,gate,ledger,slices}=await make('pressure',{enabled:true,trace:true})
    await ledger.maintenance!.stop();await gate.decide(owner,1,true)
    await seed(hot,{n:1,offset:70})
    await commit(hot,Array.from({length:33},(_,i)=>({sql:`INSERT INTO tq_pending(business,id,value,due) VALUES('usage.v1',?,0,CAST(unixepoch('subsec')*1000 AS INTEGER)+60000)`,params:['q'+i]})))
    ledger.maintenance!.start()
    for(let i=0;i<150&&!slices.some(s=>s.skipped['queue-pressure']);i++)await wait(20)
    const skipped=slices.find(s=>s.skipped['queue-pressure'])
    assert(skipped);assert.equal(skipped.moved,0);assert.equal(skipped.processed,0)
    assert(skipped.queuePending>=33);assert.equal(skipped.queueDead,0);assert.equal(skipped.due,1)
    assert.equal(skipped.remainingDue,1);assert(skipped.oldestDueMs>=0)
    assert.equal((await read(hot,"SELECT count(*) n FROM head WHERE location='hot'"))[0].n,1)
    await commit(hot,[{sql:"DELETE FROM tq_pending WHERE business='usage.v1'"}])
    for(let i=0;i<150&&!slices.some(s=>s.moved===1);i++)await wait(20)
    const moved=slices.find(s=>s.moved===1)
    assert(moved);assert.equal(moved.processed,1);assert.equal(moved.remainingDue,0);assert.equal(moved.remainingOldestMs,null)
    assert(skipped.mainLoop&&Number.isFinite(skipped.mainLoop.utilization));assert(moved.mainLoop&&Number.isFinite(moved.mainLoop.utilization))
    assert(moved.mainLoop.activeMs>=0&&moved.mainLoop.idleMs>=0)
    assert(moved.stages.coldFull.calls>=1&&moved.stages.finishFull.calls>=1)
    await ledger.stop()

   }
  }finally{for(const l of ledgers)await l.stop().catch(()=>{});for(const s of handles)await s.close().catch(()=>{})}
}, 30000)
