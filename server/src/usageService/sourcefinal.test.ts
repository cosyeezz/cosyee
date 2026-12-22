// 未接入 Ledger；启用前需持久绑定源库并约束所有写入者。
import {test} from 'vitest'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,commit,read,digest,day} from './ledger.ts'
import {archiveFixture} from './archive.fixture.ts'
import {archiveFence} from './archivegate.ts'
import {sourceProof,sourceCommandText} from './sourceproof.ts'
import {bindSource,finalizePositive,finalizeNegative,reconcileSource,sourceFinalityLimits} from './sourcefinal.ts'
import {usageDirectory} from './directory.fixture.ts'

test('源绑定、正负决定、冲突、竞态与重开', async ({onTestFinished}) => {
  const root = usageDirectory(onTestFinished)
  const opened=new Set<Store>()
  let fileSeq=0
  async function open(name:string){
   const store=new Store(new Metrics())
   await store.open(join(root,name+'.db'),1)
   opened.add(store);return store
  }
  async function close(store:Store){if(opened.delete(store))await store.close()}
  const tables=[
   `CREATE TABLE IF NOT EXISTS head(k TEXT PRIMARY KEY,t INTEGER,v INTEGER,h TEXT,owner TEXT,quality INTEGER,source TEXT,location TEXT,changed INTEGER,request TEXT)`,
   `CREATE TABLE IF NOT EXISTS detail(k TEXT PRIMARY KEY,t INTEGER,v INTEGER,h TEXT,body TEXT)`,
   `CREATE TABLE IF NOT EXISTS pending(k TEXT PRIMARY KEY,v INTEGER,h TEXT,queued INTEGER)`,
   `CREATE TABLE IF NOT EXISTS usage_archive_access(scope TEXT PRIMARY KEY,allowed INTEGER NOT NULL,revision INTEGER NOT NULL)`,
   `CREATE TABLE IF NOT EXISTS usage_archive_pending(slot INTEGER PRIMARY KEY,command TEXT NOT NULL)`,
   `CREATE TABLE IF NOT EXISTS archive(k TEXT PRIMARY KEY,v INTEGER,h TEXT,month TEXT,proof TEXT,owner TEXT,expires INTEGER)`,
   `CREATE TABLE IF NOT EXISTS usage_archive_binding(k TEXT PRIMARY KEY,v INTEGER NOT NULL,h TEXT NOT NULL,month TEXT NOT NULL,proof TEXT NOT NULL,target TEXT NOT NULL,scope TEXT NOT NULL,revision INTEGER NOT NULL)`
  ]
  async function fresh(name:string){
   const id=name+'-'+(++fileSeq),hot=await open(id)
   await commit(hot,tables.map(sql=>({sql})),'test:schema:'+id,4)
   return {hot,name:id}
  }
  function makeCommand(i:number,overrides={}){
   const key=digest('row'+i),body=JSON.stringify({i}),h=digest(body),t=Date.now()-2*day
   const month=new Date(t).toISOString().slice(0,7),partition='m'+month.replace('-','')
   const dataOwner=digest('owner'+i),scope=JSON.stringify(['source',dataOwner,'policy-'+i])
   const command={partition,token:'tok-'+i,owner:'tok-'+i,generation:'gen-'+i,device:'1',inode:String(i+2),watermark:1,scope,
    operationId:`cold:fenced:${month}:${key}:1`,key,revision:1,digest:h,policyRevision:2,policyId:'policy-id-'+i,attemptId:'attempt-'+i}
   return {command:{...command,...overrides},body,t,month,dataOwner,key,h}
  }
  function targetOf(command:any){
   return {instance:command.partition,directoryToken:command.token,coldOwner:command.owner,generation:command.generation,
    fileIdentity:`${command.device}:${command.inode}`,restoreWatermark:command.watermark,authorizationFloor:1,state:'ready',operationId:command.operationId}
  }
  async function seedLease(hot:any,row:any,leaseOwner='lease-'+row.command.attemptId,clock=Date.now()){
   const {command,body,t,month,dataOwner,key,h}=row
   await commit(hot,[
    {sql:'INSERT INTO head VALUES(?,?,?,?,?,1,\'test\',\'hot\',0,\'r\')',params:[key,t,command.revision,h,dataOwner]},
    {sql:'INSERT INTO detail VALUES(?,?,?,?,?)',params:[key,t,command.revision,h,body]},
    {sql:'INSERT INTO usage_archive_access VALUES(?,?,?) ON CONFLICT(scope) DO UPDATE SET allowed=excluded.allowed,revision=excluded.revision',params:[command.scope,1,command.policyRevision]}
   ])
   const target=targetOf(command),ref={k:key,t,v:command.revision,h,month,id:command.operationId,owner:dataOwner}
   const fence=archiveFence(ref,target as Parameters<typeof archiveFence>[1],command.scope,command.policyRevision,leaseOwner,30000,clock,body)
   await commit(hot,fence.claim,'test:claim:'+command.attemptId,4)
   await commit(hot,[fence.prove],'test:prove:'+command.attemptId,4)
   return {leaseOwner,target,ref,fence,body}
  }
  const state=async(hot:any,key:string,attempt:any)=>({
   head:(await read(hot,'SELECT location,owner,v,h FROM head WHERE k=?',key))[0],
   detail:await read(hot,'SELECT v,h,body FROM detail WHERE k=?',key),
   decision:await read(hot,'SELECT command_digest,outcome,decision FROM usage_source_decision WHERE attempt_id=?',attempt)
  })
  const decisionCount=async(hot:any,attempt:any)=>(await read(hot,'SELECT count(*) n FROM usage_source_decision WHERE attempt_id=?',attempt))[0].n

  try{
   // 1. Attempt binding persists across reopen; conflicting command cannot overwrite it.
   {
    const {hot,name}=await fresh('bind')
    const r=makeCommand(1),bound=await bindSource(hot,r.command)
    assert(bound.id.startsWith('usage:source-bind:')&&bound.id.length<512)
    assert.equal(bound.status,'committed')
    assert.equal(bound.command,sourceCommandText(r.command))
    assert.equal(await decisionCount(hot,r.command.attemptId),0)
    const duplicate=await bindSource(hot,r.command)
    assert.equal(duplicate.status,'duplicate');assert.equal(duplicate.digest,bound.digest)
    await assert.rejects(bindSource(hot,{...r.command,policyId:'other-policy'}),/conflict/)
    const rows=await read(hot,'SELECT attempt_id,command,digest FROM usage_source_attempt')
    assert.equal(rows.length,1);assert.equal(rows[0].command,bound.command)
    // A lost bind response is recovered by independent lookup, never resubmitted.
    const r2=makeCommand(2),real=hot.write.bind(hot);let dropped=false
    hot.write=async(steps,opt)=>{const result=await real(steps,opt);if(!dropped&&opt.id.startsWith('usage:source-bind:')){dropped=true;assert.equal(result.status,'committed');return {status:'unknown' as const,rows:[]}}return result}
    const recovered=await bindSource(hot,r2.command);hot.write=real
    assert.equal(dropped,true);assert.equal(recovered.status,'committed')
    const receipt=await hot.lookup(bound.id)
    assert.equal(receipt.status,'committed');assert.deepEqual(receipt.rows.at(-1)![0],{attempt_id:r.command.attemptId,command:bound.command,digest:bound.digest})
    await close(hot);const reopened=await open(name)
    const rec=await reconcileSource(reopened,r.command)
    assert.equal(rec.state,'pending');assert.equal(rec.binding,'exact');assert.equal(rec.receipt,false)
    assert.equal((await reopened.lookup(sourceProof(r.command).id)).status,'unknown')

    await close(reopened)
   }
   // 2. Positive source FULL rechecks all conditions and atomically moves, deletes and writes full decision.
   {
    const {hot,name}=await fresh('positive'),r=makeCommand(3)
    const lease=await seedLease(hot,r)
    await bindSource(hot,r.command)
    const writes:any[]=[],real=hot.write.bind(hot)
    hot.write=async(steps,opt)=>{writes.push({steps,opt});return real(steps,opt)}
    const done=await finalizePositive(hot,{command:r.command,leaseOwner:lease.leaseOwner,body:r.body})
    hot.write=real
    assert.equal(done.outcome,'positive');assert.equal(writes.length,1)
    assert.equal(writes[0].opt.durability,'full');assert.equal(writes[0].opt.id,sourceProof(r.command).id)
    const sql=writes[0].steps.map((s:any)=>s.sql).join('\n')
    for(const check of ['usage_source_decision','usage_source_attempt','usage_archive_access','usage_archive_pending','pending','usage_archive_binding','UPDATE head SET location=?','DELETE FROM detail'])assert(sql.includes(check),check)
    const s=await state(hot,r.key,r.command.attemptId)
    assert.equal(s.head.location,r.month);assert.equal(s.detail.length,0);assert.equal(s.decision[0].outcome,'positive')
    const receipt=await hot.lookup(done.id),row=receipt.rows.at(-1)![0]
    assert.equal(receipt.status,'committed');assert.equal(Object.keys(row).length,18)
    assert.equal(row.outcome,'positive');assert.equal(row.decision,done.decision);assert.equal(row.attemptId,r.command.attemptId)
    for(const [field,value] of Object.entries(r.command))assert.equal(row[field],value,field)
    const again=await finalizePositive(hot,{command:r.command,leaseOwner:lease.leaseOwner,body:r.body})
    assert.equal(again.decision,done.decision)
    await close(hot);const reopened=await open(name)
    const rec=await reconcileSource(reopened,r.command)
    assert.equal(rec.state,'positive',JSON.stringify(rec));assert.equal(rec.binding,'exact');assert.equal(rec.receipt,true)
    assert.equal(rec.source.location,r.month);assert.equal(rec.source.detail,0);assert.deepEqual(rec.issues,[])

    await close(reopened)
   }
   // 3. Negative decision atomically excludes late positive; late positive does not move or delete.
   {
    const {hot,name}=await fresh('negative-first'),r=makeCommand(4)
    const lease=await seedLease(hot,r);await bindSource(hot,r.command)
    const neg=await finalizeNegative(hot,{command:r.command,reason:'attempt-abandoned'})
    assert.equal(neg.outcome,'negative');assert.notEqual(neg.id,sourceProof(r.command).id)
    let s=await state(hot,r.key,r.command.attemptId)
    assert.equal(s.head.location,'hot');assert.equal(s.detail.length,1);assert.equal(s.detail[0].body,r.body);assert.equal(s.decision[0].outcome,'negative')
    assert.equal((await hot.lookup(sourceProof(r.command).id)).status,'unknown')
    await assert.rejects(finalizePositive(hot,{command:r.command,leaseOwner:lease.leaseOwner,body:r.body}),/conflict/)
    s=await state(hot,r.key,r.command.attemptId)
    assert.equal(s.head.location,'hot');assert.equal(s.detail.length,1);assert.equal(s.decision[0].outcome,'negative')
    assert.equal((await hot.lookup(sourceProof(r.command).id)).status,'unknown')
    const again=await finalizeNegative(hot,{command:r.command,reason:'attempt-abandoned'})
    assert.equal(again.decision,neg.decision)
    await close(hot);const reopened=await open(name)
    const rec=await reconcileSource(reopened,r.command)
    assert.equal(rec.state,'negative');assert.equal(rec.receipt,true);assert.equal(rec.source.location,'hot');assert.equal(rec.source.detail,1)
    assert.deepEqual(rec.issues,[])

    await close(reopened)
   }
   // 4. Positive first; negative cannot overwrite, and missing receipt is never treated as negative.
   {
    const {hot,name}=await fresh('positive-first'),r=makeCommand(5)
    const lease=await seedLease(hot,r);await bindSource(hot,r.command)
    const pos=await finalizePositive(hot,{command:r.command,leaseOwner:lease.leaseOwner,body:r.body})
    await assert.rejects(finalizeNegative(hot,{command:r.command,reason:'late-negative'}),/conflict/)
    const s=await state(hot,r.key,r.command.attemptId)
    assert.equal(s.head.location,r.month);assert.equal(s.detail.length,0);assert.equal(s.decision[0].outcome,'positive')
    const negId='usage:source-negative:'+digest(JSON.stringify(['usage-source-negative-v1',r.command.attemptId]))
    assert.equal((await hot.lookup(negId)).status,'unknown')
    const noReceipt={transaction:hot.transaction.bind(hot),write:hot.write.bind(hot),read:hot.read.bind(hot),lookup:async (id:string)=>id===pos.id||id===negId?{status:'unknown' as const,rows:[]}:hot.lookup(id)}
    const rec=await reconcileSource(noReceipt,r.command)
    assert.equal(rec.state,'unresolved');assert.equal(rec.receipt,false)
    assert(rec.issues.some(x=>x.includes('receipt missing')),JSON.stringify(rec.issues))

    await close(hot)
   }
   // 5. Every source FULL guard fails closed: no decision, hot row frozen; restore permits the same attempt.
   {
    const {hot}=await fresh('guards')
    const cases=[
     {label:'permission revoked',break:(ctx:any)=>commit(hot,[{sql:'UPDATE usage_archive_access SET allowed=0 WHERE scope=?',params:[ctx.cmd.scope]}]),restore:(ctx:any)=>commit(hot,[{sql:'UPDATE usage_archive_access SET allowed=1 WHERE scope=?',params:[ctx.cmd.scope]}])},
     {label:'permission revision moved',break:(ctx:any)=>commit(hot,[{sql:'UPDATE usage_archive_access SET revision=99 WHERE scope=?',params:[ctx.cmd.scope]}]),restore:(ctx:any)=>commit(hot,[{sql:'UPDATE usage_archive_access SET revision=? WHERE scope=?',params:[ctx.cmd.policyRevision,ctx.cmd.scope]}])},
     {label:'auth command pending',break:()=>commit(hot,[{sql:"INSERT INTO usage_archive_pending VALUES(1,'cmd')"}]),restore:()=>commit(hot,[{sql:'DELETE FROM usage_archive_pending'}])},
     {label:'summary task pending',break:(ctx:any)=>commit(hot,[{sql:'INSERT INTO pending VALUES(?,?,?,0)',params:[ctx.k,1,ctx.h]}]),restore:(ctx:any)=>commit(hot,[{sql:'DELETE FROM pending WHERE k=?',params:[ctx.k]}])},
     {label:'lease expired',break:(ctx:any)=>commit(hot,[{sql:'UPDATE archive SET expires=0 WHERE k=?',params:[ctx.k]}]),restore:(ctx:any)=>commit(hot,[{sql:'UPDATE archive SET expires=? WHERE k=?',params:[Date.now()+30000,ctx.k]}])},
     {label:'lease owner mismatch',break:(ctx:any)=>commit(hot,[{sql:"UPDATE archive SET owner='other' WHERE k=?",params:[ctx.k]}]),restore:(ctx:any)=>commit(hot,[{sql:'UPDATE archive SET owner=? WHERE k=?',params:[ctx.leaseOwner,ctx.k]}])},
     {label:'archive proof mismatch',break:(ctx:any)=>commit(hot,[{sql:"UPDATE archive SET proof='other' WHERE k=?",params:[ctx.k]}]),restore:(ctx:any)=>commit(hot,[{sql:'UPDATE archive SET proof=? WHERE k=?',params:[ctx.cmd.operationId,ctx.k]}])},
     {label:'binding target mismatch',break:(ctx:any)=>commit(hot,[{sql:"UPDATE usage_archive_binding SET target='other' WHERE k=?",params:[ctx.k]}]),restore:(ctx:any)=>commit(hot,[{sql:'UPDATE usage_archive_binding SET target=? WHERE k=?',params:[ctx.target,ctx.k]}])},
     {label:'binding scope mismatch',break:(ctx:any)=>commit(hot,[{sql:"UPDATE usage_archive_binding SET scope='other' WHERE k=?",params:[ctx.k]}]),restore:(ctx:any)=>commit(hot,[{sql:'UPDATE usage_archive_binding SET scope=? WHERE k=?',params:[ctx.cmd.scope,ctx.k]}])},
     {label:'binding revision mismatch',break:(ctx:any)=>commit(hot,[{sql:'UPDATE usage_archive_binding SET revision=99 WHERE k=?',params:[ctx.k]}]),restore:(ctx:any)=>commit(hot,[{sql:'UPDATE usage_archive_binding SET revision=? WHERE k=?',params:[ctx.cmd.policyRevision,ctx.k]}])},
     {label:'source location changed',break:(ctx:any)=>commit(hot,[{sql:"UPDATE head SET location='elsewhere' WHERE k=?",params:[ctx.k]}]),restore:(ctx:any)=>commit(hot,[{sql:"UPDATE head SET location='hot' WHERE k=?",params:[ctx.k]}])},
     {label:'source owner mismatch',break:(ctx:any)=>commit(hot,[{sql:"UPDATE head SET owner='other' WHERE k=?",params:[ctx.k]}]),restore:(ctx:any)=>commit(hot,[{sql:'UPDATE head SET owner=? WHERE k=?',params:[ctx.dataOwner,ctx.k]}])},
     {label:'source detail body mismatch',break:(ctx:any)=>commit(hot,[{sql:"UPDATE detail SET body='tampered' WHERE k=?",params:[ctx.k]}]),restore:(ctx:any)=>commit(hot,[{sql:'UPDATE detail SET body=? WHERE k=?',params:[ctx.body,ctx.k]}])}
    ]
    let idx=10
    for(const item of cases){
     const r=makeCommand(idx++),lease=await seedLease(hot,r);await bindSource(hot,r.command)
     const bound=await read(hot,'SELECT target FROM usage_archive_binding WHERE k=?',r.key)
     const ctx={cmd:r.command,k:r.key,h:r.h,body:r.body,dataOwner:r.dataOwner,leaseOwner:lease.leaseOwner,target:bound[0].target}
     await item.break(ctx)
     await assert.rejects(finalizePositive(hot,{command:r.command,leaseOwner:lease.leaseOwner,body:r.body}),/conflict/,item.label)
     let s=await state(hot,r.key,r.command.attemptId)
     assert.equal(s.decision.length,0,item.label)
     assert.equal(s.head.location==='hot'||s.head.location==='elsewhere',true,item.label)
     assert.equal(s.detail.length,1,item.label)
     assert.equal((await hot.lookup(sourceProof(r.command).id)).status,'unknown',item.label)
     const pending=await reconcileSource(hot,r.command)
     assert.equal(pending.state,'pending',item.label);assert.equal(pending.receipt,false,item.label)
     await item.restore(ctx)
     const done=await finalizePositive(hot,{command:r.command,leaseOwner:lease.leaseOwner,body:r.body})
     assert.equal(done.outcome,'positive',item.label)
     s=await state(hot,r.key,r.command.attemptId)
     assert.equal(s.head.location,r.month,item.label);assert.equal(s.detail.length,0,item.label);assert.equal(s.decision[0].outcome,'positive',item.label)
    }
    // unbound attempt: no binding, no decision, then explicit bind allows the same attempt
    {
     const r=makeCommand(idx++),lease=await seedLease(hot,r)
     await assert.rejects(finalizePositive(hot,{command:r.command,leaseOwner:lease.leaseOwner,body:r.body}),/conflict/)
     assert.equal(await decisionCount(hot,r.command.attemptId),0)
     assert.equal((await read(hot,'SELECT location FROM head WHERE k=?',r.key))[0].location,'hot')
     await bindSource(hot,r.command)
     assert.equal((await finalizePositive(hot,{command:r.command,leaseOwner:lease.leaseOwner,body:r.body})).outcome,'positive')
    }

   }
   // 6. Lost final reply recovers through independent lookups; missing receipt stays unresolved.
   {
    const {hot,name}=await fresh('lost'),r=makeCommand(40)
    const lease=await seedLease(hot,r);await bindSource(hot,r.command)
    const id=sourceProof(r.command).id,real=hot.write.bind(hot);let writes=0,unknowns=0
    hot.write=async(steps,opt)=>{
     if(opt.id===id)writes++
     const result=await real(steps,opt)
     if(opt.id===id&&unknowns++===0){assert.equal(result.status,'committed');return {status:'unknown' as const,rows:[]}}
     return result
    }
    const done=await finalizePositive(hot,{command:r.command,leaseOwner:lease.leaseOwner,body:r.body})
    hot.write=real
    assert.equal(writes,1);assert.equal(done.outcome,'positive')
    await close(hot);const reopened=await open(name)
    const rec=await reconcileSource(reopened,r.command)
    assert.equal(rec.state,'positive');assert.equal(rec.receipt,true);assert.equal(rec.source.location,r.month)
    // A negative decision whose receipt cannot be read is unresolved, never accepted from lookup absence.
    const {hot:nHot,name:nName}=await fresh('neg-missing-receipt'),n=makeCommand(41)
    await seedLease(nHot,n);await bindSource(nHot,n.command)
    const neg=await finalizeNegative(nHot,{command:n.command,reason:'expired-lease'})
    const missingNeg={transaction:nHot.transaction.bind(nHot),write:nHot.write.bind(nHot),read:nHot.read.bind(nHot),lookup:async (id:string)=>id===neg.id?{status:'unknown' as const,rows:[]}:nHot.lookup(id)}
    const nrec=await reconcileSource(missingNeg,n.command)
    assert.equal(nrec.state,'unresolved');assert.equal(nrec.receipt,false)
    assert(nrec.issues.some(x=>x.includes('negative receipt missing')),JSON.stringify(nrec.issues))
    await close(nHot);const nReopened=await open(nName)
    assert.equal((await reconcileSource(nReopened,n.command)).state,'negative')
    await close(nReopened);await close(reopened)

   }
   // 7. Legacy counterexample is frozen separately. Construct both plans before activation.
   {
    const {hot,name}=await fresh('legacy'),r=makeCommand(50),other=makeCommand(51)
    const {fence}=await seedLease(hot,r),unbound=await seedLease(hot,other)
    assert.deepEqual(await read(hot,"SELECT name FROM sqlite_master WHERE name LIKE 'usage_source_%'"),[])
    await bindSource(hot,r.command)
    async function denied(store:Store,row:any,plan:any,label:string){
     const before=await state(store,row.key,row.command.attemptId),id='test:legacy:'+label
     await assert.rejects(commit(store,plan,id,4),/conflict/)
     assert.equal((await store.lookup(id)).status,'unknown')
     assert.deepEqual(await state(store,row.key,row.command.attemptId),before)
    }
    await denied(hot,r,fence.finish,'pending')
    await denied(hot,other,unbound.fence.finish,'unbound')
    await denied(hot,r,[fence.finish[1]],'delete-only')
    assert.equal((await reconcileSource(hot,r.command)).state,'pending')
    await finalizeNegative(hot,{command:r.command,reason:'abandoned'})
    await denied(hot,r,fence.finish,'late')
    await close(hot);const reopened=await open(name)
    await denied(reopened,r,fence.finish,'reopen')
    const rec=await reconcileSource(reopened,r.command)
    assert.equal(rec.state,'negative');assert.deepEqual(rec.source,{location:'hot',detail:1})
    assert(sourceFinalityLimits.some(x=>x.includes('same source DB')))
    await commit(reopened,[{sql:'UPDATE head SET location=? WHERE k=?',params:[r.month,r.key]}])
    assert.equal((await reconcileSource(reopened,r.command)).state,'unresolved')

    await close(reopened)
   }
   for(const reverse of [false,true]){
    const {hot,name}=await fresh('race'),r=makeCommand(reverse?61:60),lease=await seedLease(hot,r)
    await bindSource(hot,r.command)
    const jobs=[()=>finalizePositive(hot,{command:r.command,leaseOwner:lease.leaseOwner,body:r.body}),()=>finalizeNegative(hot,{command:r.command,reason:'race'})]
    if(reverse)jobs.reverse()
    const results=await Promise.allSettled(jobs.map(start=>start()))
    assert.equal(results.filter(x=>x.status==='fulfilled').length,1)
    assert.match(String(results.find(x=>x.status==='rejected')!.reason),/conflict/)
    const win=results.find(x=>x.status==='fulfilled')!.value,positive=win.outcome==='positive'
    const s=await state(hot,r.key,r.command.attemptId)
    assert.equal(s.decision.length,1);assert.equal(s.decision[0].decision,win.decision)
    assert.equal(s.head.location,positive?r.month:'hot');assert.equal(s.detail.length,positive?0:1)
    const receipt=(await hot.lookup(win.id)).rows.at(-1)![0]
    assert.equal(receipt.decision,win.decision);assert.equal(Object.keys(receipt).length,18)
    for(const [k,v] of Object.entries(r.command))assert.equal(receipt[k],v)
    await close(hot);const reopened=await open(name)
    await assert.rejects(commit(reopened,lease.fence.finish,'test:race:late',4),/conflict/)
    const rec=await reconcileSource(reopened,r.command)
    assert.equal(rec.state,win.outcome);assert.equal(rec.receipt,true);assert.deepEqual(rec.issues,[])
    assert.deepEqual(await state(reopened,r.key,r.command.attemptId),s)

    await close(reopened)
   }
   for(const mode of ['single','cross','group']){
    const hot=await open(mode),summary=await open(mode+'-summary'),cold=await open(mode+'-cold')
    const db={hot,summary,cold:async()=>cold},gate=archiveFixture(db),owner=digest('synthetic')
    const ledger=new Ledger(db,()=>({estimate:null,lines:[],formula:'none',version:'test',warnings:[]}),{enabled:false,archiveGate:gate})
    try{
     await ledger.start();await gate.decide(owner,1,true)
     const rows=mode==='single'?1:2,stamp=Date.now()-2*day
     for(let i=0;i<rows;i++){
      const {key,h,body}=makeCommand(70+i),t=stamp-(mode==='cross'?i*40*day:0)
      await commit(hot,[{sql:`INSERT INTO head VALUES(?,?,?,?,?,1,'test','hot',0,'r')`,params:[key,t,1,h,owner]},{sql:'INSERT INTO detail VALUES(?,?,?,?,?)',params:[key,t,1,h,body]}])
     }
     await bindSource(hot,makeCommand(80).command)
     const write=hot.write.bind(hot);let finishes=0
     hot.write=async(steps,opt)=>{
      const n=steps.filter(x=>x.sql.startsWith('UPDATE head SET location=')).length
      const result=await write(steps,opt)
      if(n){assert.equal(n,mode==='group'?2:1);assert.equal(result.status,'conflict');finishes++}
      return result
     }
     await assert.rejects(ledger.archive(),/conflict/);assert.equal(finishes,1)
     assert.equal((await read(hot,"SELECT count(*) n FROM head JOIN detail USING(k,t,v,h) WHERE location='hot'"))[0].n,rows)
     assert.deepEqual(await read(hot,'SELECT * FROM usage_source_decision'),[])
     if(mode==='group')assert.deepEqual(await read(hot,'SELECT * FROM archive WHERE proof IS NOT NULL'),[])

    }finally{await ledger.stop();for(const store of [hot,summary,cold])await close(store)}
   }

  }finally{
   for(const store of [...opened])try{await close(store)}catch{}
  }
}, 30000)
