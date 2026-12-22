import {test} from 'vitest'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,day,commit,read,digest} from './ledger.ts'
import {SliceTrace} from './diagnostics.ts'
import {archiveFixture} from './archive.fixture.ts'
import {usageDirectory} from './directory.fixture.ts'

test('多域隔离、撤权、租约及过期重试', async ({onTestFinished}) => {
  const root = usageDirectory(onTestFinished)
  const handles:Store[]=[],ledgers:Ledger[]=[]
  let traceSeq=0
  async function open(name:string){const s=new Store(new Metrics());await s.open(join(root,name+'.db'),1);handles.push(s);return s}
  async function make(name:string,{leaseMs=30000}={}){
   const hot=await open(name+'-hot'),summary=await open(name+'-summary'),cold=await open(name+'-cold')
   const db={hot,summary,cold:async()=>cold}
   const gate=archiveFixture(db)
   const ledger=new Ledger(db,()=>({estimate:null,lines:[],formula:'none',version:'test',warnings:[]}),{enabled:false,leaseMs,archiveGate:gate})
   ledgers.push(ledger);await ledger.start()
   return {hot,summary,cold,db,gate,ledger}
  }
  function trace(limit=8){return new SliceTrace('scope:'+(++traceSeq),0,0,performance.now(),limit)}
  async function seed(hot:any,{n,offset,t,owners}:any){
   const steps=[]
   for(let i=0;i<n;i++){
    const k=digest('row'+(offset+i)),body=JSON.stringify({i:offset+i}),h=digest(body)
    const owner=owners?owners[i]:digest('ownerA')
    steps.push({sql:`INSERT INTO head VALUES(?,?,?,?,?,1,'test','hot',0,'r')`,params:[k,t,1,h,owner]},
     {sql:'INSERT INTO detail VALUES(?,?,?,?,?)',params:[k,t,1,h,body]})
   }
   await commit(hot,steps)
  }
  try{
   // 1. Multi-scope same source/policy: allow, deny, regrant, revoke per complete data owner.
   {
    const {hot,cold,gate,ledger}=await make('scopes')
    const A=digest('ownerA'),B=digest('ownerB'),t=Date.now()-2*day
    await gate.decide(A,1,true);await gate.decide(B,1,false)
    await seed(hot,{n:4,offset:0,t,owners:[A,A,B,B]})
    const t1=trace()
    assert.equal(await ledger.archive(Date.now(),8,t1),2)
    assert.equal(t1.sample.moved,2);assert.equal(t1.sample.skipped['no-authority'],2)
    assert.equal((await read(hot,"SELECT count(*) n FROM detail d JOIN head h USING(k) WHERE h.owner=? ",A))[0].n,0)
    assert.equal((await read(hot,"SELECT count(*) n FROM detail d JOIN head h USING(k) WHERE h.owner=?",B))[0].n,2)
    await gate.decide(B,2,true)
    const t2=trace()
    assert.equal(await ledger.archive(Date.now(),8,t2),2)
    assert.equal(t2.sample.moved,2);assert.equal(t2.sample.skipped['no-authority']??0,0)
    assert.equal((await read(hot,'SELECT count(*) n FROM detail'))[0].n,0)
    assert.equal((await read(cold,'SELECT count(*) n FROM detail'))[0].n,4)
    await gate.decide(A,2,false)
    await seed(hot,{n:1,offset:4,t,owners:[A]})
    const t3=trace()
    assert.equal(await ledger.archive(Date.now(),8,t3),0)
    assert.equal(t3.sample.skipped['no-authority'],1)
    assert.equal((await read(hot,'SELECT count(*) n FROM detail'))[0].n,1)
    await gate.decide(A,3,true)
    const t4=trace()
    assert.equal(await ledger.archive(Date.now(),8,t4),1)
    assert.equal(t4.sample.moved,1);assert.equal((await read(cold,'SELECT count(*) n FROM detail'))[0].n,5)
    await ledger.stop()

   }
   // 2. Revocation racing the batch finish rolls back all proofs/locations/deletes; regrant retries same IDs.
   {
    const leaseMs=1000
    const {hot,cold,gate,ledger}=await make('revoke-race',{leaseMs})
    const t=Date.now()-2*day
    await gate.decide(digest('ownerA'),1,true)
    await seed(hot,{n:8,offset:20,t})
    const save=hot.write.bind(hot)
    let revoked=false
    hot.write=async(steps,opt)=>{
     if(!revoked&&steps.some(s=>s.sql.startsWith('UPDATE head SET location=?'))){revoked=true;await gate.decide(digest('ownerA'),2,false)}
     return save(steps,opt)
    }
    try{await assert.rejects(ledger.archive(Date.now(),8),/conflict/)}finally{hot.write=save}
    assert(revoked);assert(!gate.held)
    assert.equal((await read(hot,'SELECT count(*) n FROM detail'))[0].n,8)
    assert.equal((await read(hot,"SELECT count(*) n FROM head WHERE location='hot'"))[0].n,8)
    assert.equal((await read(hot,'SELECT count(*) n FROM archive WHERE proof IS NOT NULL'))[0].n,0)
    assert.equal((await read(hot,'SELECT count(*) n FROM archive WHERE expires>?',Date.now()))[0].n,8)
    assert.equal((await read(cold,'SELECT count(*) n FROM detail'))[0].n,8)
    await gate.decide(digest('ownerA'),3,true)
    assert.equal(await ledger.archive(Date.now(),8),0) // unproven leases stay pinned until expiry
    const t2=trace()
    assert.equal(await ledger.archive(Date.now()+leaseMs+1,8,t2),8)
    assert.equal(t2.sample.moved,8)
    assert.equal((await read(hot,'SELECT count(*) n FROM detail'))[0].n,0)
    assert.equal((await read(cold,'SELECT count(*) n FROM detail'))[0].n,8)
    await ledger.stop()

   }
   // 3. Lease expiry during batch finish rolls back everything; retry succeeds.
   {
    const {hot,cold,gate,ledger}=await make('lease',{leaseMs:300})
    const t=Date.now()-2*day
    await gate.decide(digest('ownerA'),1,true)
    await seed(hot,{n:8,offset:40,t})
    const save=hot.write.bind(hot)
    let delayed=false
    hot.write=async(steps,opt)=>{
     if(!delayed&&steps.some(s=>s.sql.startsWith('UPDATE head SET location=?'))){delayed=true;await wait(360)}
     return save(steps,opt)
    }
    try{await assert.rejects(ledger.archive(Date.now(),8),/conflict/)}finally{hot.write=save}
    assert(delayed);assert(!gate.held)
    assert.equal((await read(hot,'SELECT count(*) n FROM detail'))[0].n,8)
    assert.equal((await read(hot,"SELECT count(*) n FROM head WHERE location='hot'"))[0].n,8)
    assert.equal((await read(hot,'SELECT count(*) n FROM archive WHERE proof IS NOT NULL'))[0].n,0)
    assert.equal((await read(hot,'SELECT count(*) n FROM archive WHERE expires>0'))[0].n,8)
    assert.equal((await read(cold,'SELECT count(*) n FROM detail'))[0].n,8)
    assert.equal(await ledger.archive(Date.now(),8),8)
    assert.equal((await read(hot,'SELECT count(*) n FROM detail'))[0].n,0)
    await ledger.stop()

   }
   // 4. Expire rotates past a failing partition, records retry/rescan, then clears after recovery.
   {
    let failing=true
    const {hot,cold,ledger}=await make('expire')
    const db=ledger.db,realCold=db.cold
    db.cold=async m=>{if(failing)throw Error('partition unavailable');return realCold!(m)}
    await commit(cold,[{sql:'CREATE TABLE detail(k TEXT PRIMARY KEY,t INTEGER,v INTEGER,h TEXT,body TEXT)'}])
    const clock=Date.now(),tOld=clock-91*day,k=digest('old-row'),h=digest('old-body')
    await commit(hot,[{sql:`INSERT INTO head VALUES(?,?,?,?,?,1,'test','cold',0,'r')`,params:[k,tOld,1,h,digest('ownerA')]},
     {sql:'INSERT INTO detail VALUES(?,?,?,?,?)',params:[k,tOld,1,h,'old-body']}])
    const e1=trace(1)
    await assert.rejects(ledger.expire(clock,1,e1),/partition unavailable/)
    assert.equal(e1.sample.retries,1);assert.equal(e1.sample.rescans,0)
    assert.equal((await read(hot,"SELECT location FROM head WHERE k=?",k))[0].location,'cold')
    const e2=trace(1)
    await assert.rejects(ledger.expire(clock,1,e2),/partition unavailable/)
    assert.equal(e2.sample.retries,1);assert.equal(e2.sample.rescans,1)
    failing=false
    const e3=trace(1)
    assert.equal(await ledger.expire(clock,1,e3),1)
    assert.equal(e3.sample.retries,0);assert.equal(e3.sample.rescans,1)
    assert.equal(e3.sample.selected,null)
    assert.equal((await read(hot,"SELECT location FROM head WHERE k=?",k))[0].location,'expired')
    assert.equal((await read(hot,'SELECT count(*) n FROM detail'))[0].n,0)
    await ledger.stop()

   }
  }finally{for(const l of ledgers)await l.stop().catch(()=>{});for(const s of handles)await s.close().catch(()=>{})}
}, 30000)
