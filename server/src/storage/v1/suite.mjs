import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {Worker} from 'node:worker_threads'
import path from 'node:path'
import fs from 'node:fs'
const root=process.env.TEMP
assert.equal(globalThis.storageGuard,root)
assert.throws(()=>new DatabaseSync(path.dirname(root)))
assert.throws(()=>new Worker('throw 1',{eval:true}))
console.log('guard OK',process.versions.sqlite)
const mode=process.argv[2]
if(mode==='wave')await (await import('./wave.test.ts')).waveTest(root)
else if(mode==='batch')await (await import('./batch.test.ts')).batchTest(root)
else if(mode==='inject'&&process.argv[3]==='batch')await (await import('./batch.test.ts')).batchFaults(root)
else if(mode==='catchup')await (await import('./catchup.test.ts')).catchup(root)
else if(mode==='tierContracts')await (await import('./tier.test.ts')).testTier(root)
else if(['archive','archiveCrash','archiveRecover'].includes(mode)){
 const cut=process.argv[3]??''
 assert(mode==='archive'?cut==='':['staged','copied','verified','proved','cleaned'].includes(cut))
 await (await import('./archive.test.ts')).archiveTest(root,mode,cut)
}else if(mode==='inject'){
 const {Storage}=await import('./core.ts')
 for(const code of [13,10,5,901,900]){
  const db=new Storage(root)
  await db.start()
  try{
   const s=db.store('sessions')
   fs.writeFileSync(path.join(root,'fail-next'),String(code))
   const r=await s.write([{sql:'CREATE TABLE IF NOT EXISTS x(v)'},{sql:'INSERT INTO x VALUES(?)',params:[code]}],{id:String(code)})
   assert.equal(r.status,'unknown')
   assert.equal((await db.store('usage').read([{sql:'SELECT 1'}])).status,'committed')
  }finally{await db.close()}
  await db.start()
  try{
   const s=db.store('sessions')
   assert.equal((await s.lookup(String(code))).status,code===900?'committed':'unknown')
   const rows=await s.read([{sql:"SELECT name FROM sqlite_master WHERE name='x'"}])
   assert.equal(rows.rows[0].length,Number(code===900))
   if(code===900)assert.deepEqual((await s.read([{sql:'SELECT * FROM x'}])).rows[0],[{v:900}])
  }finally{await db.close()}
  console.log('injected',code,'reconciled')
 }
}else if(mode==='crash'||mode==='recover'||mode==='contend'){
 const {Storage}=await import('./core.ts')
 const {Metrics}=await import('./metrics.ts')
 const metrics=new Metrics(128),db=new Storage(root,1,metrics)
 if(mode==='contend'){
  await assert.rejects(db.start(),/store unavailable/)
  console.log('second owner denied')
 }else{
 await db.start()
 const s=db.store('sessions')
 if(mode==='crash'){
  assert.equal((await s.write([{sql:'CREATE TABLE proof(k PRIMARY KEY)'},{sql:'INSERT INTO proof VALUES(1)'}],{id:'proof'})).status,'committed')
  const {FileStore}=await import('./files.ts')
  const empty=async()=>false
  const files=await FileStore.open(root,{references:{usage:empty,sessions:empty,global:empty}})
  const token=await files.put([Buffer.from('ack')])
  // Leave a NORMAL tail with no subsequent checkpoint, FULL commit or close before SIGKILL.
  const wal=path.join(root,'sessions.db-wal'),before=fs.statSync(wal).size
  assert.equal((await s.write([{sql:'INSERT INTO proof VALUES(2)'}],{id:'tail',durability:'normal'})).status,'committed')
  assert(fs.statSync(wal).size>before)
  fs.writeFileSync(path.join(root,'ack'),token.id)
  await new Promise(()=>{})
 }else{
  try{
   assert(metrics.pull().some(e=>e.name==='barrierMs'&&e.value>=0))
   assert.equal((await s.lookup('tail')).status,'committed')
   assert.deepEqual((await s.lookupBatch(['tail'])).items,[{id:'tail',status:'committed'}])
   console.log('killed NORMAL tail found after open barrier')
   assert.equal((await s.lookup('proof')).status,'committed')
   assert.equal((await s.read([{sql:'SELECT * FROM proof'}])).rows[0][0].k,1)
   const {FileStore}=await import('./files.ts')
   const empty=async()=>false
   const files=await FileStore.open(root,{references:{usage:empty,sessions:empty,global:empty}})
   assert.equal((await files.read(fs.readFileSync(path.join(root,'ack'),'utf8'),()=>{})).bytes,3)
   await files.close()
   console.log('FULL and file recovered')
  }finally{await db.close()}
 }
 }
}else if(mode==='backlog')await (await import('./backlog.ts')).backlog(root)
else if(mode==='tierProfile')await (await import('./isolation.ts')).tierProfile(root)
else if(mode==='profile')await (await import('./isolation.ts')).profile(root,process.argv[3])
else if(mode==='isolation')await (await import('./isolation.ts')).isolation(root,process.argv[3]||'tiny')
else if(mode==='bench')await (await import('./bench.ts')).bench(root,process.argv[3]||'smoke')
else if(mode==='sources'){
 const {Metrics}=await import('./metrics.ts')
 const {Storage}=await import('./core.ts')
 const metrics=new Metrics(128)
 const db=new Storage(root,1,metrics)
 await db.start()
 try{
  const s=db.store('sessions')
  assert.equal((await s.write([{sql:'CREATE TABLE probe(i INTEGER)'}],{id:'seed'})).status,'committed')
  const snapshot=await s.sample()
  await db.reopen('sessions')
  const events=metrics.pull()
  assert.equal(metrics.dropped,0)
  assert.deepEqual(metrics.pull(),[])
  for(const [name,value] of Object.entries({throughput:1,wal:snapshot.wal,fileBytes:snapshot.fileBytes,oldestWaitMs:0,recovery:1})){
   assert.deepEqual(events.filter(e=>e.name===name),[{name,value,ids:{}}])
  }
  console.log(JSON.stringify({events}))
 }finally{await db.close()}
}
else if(mode!=='guard'){
 const {Storage}=await import('./core.ts')
 const db=new Storage(root)
 await db.start()
 try{
 const s=db.store('sessions')
 await (await import('./contract.test.ts')).test(s)
 await (await import('./fault.test.ts')).test(s)
 const steps=[{sql:'CREATE TABLE example(k PRIMARY KEY,v)'},{sql:'INSERT INTO example VALUES(1,1)'}]
 assert.equal((await s.write(steps,{id:'a'})).status,'committed')
 assert.equal((await s.write(steps,{id:'a'})).status,'duplicate')
 assert.equal((await s.write([],{id:'a'})).status,'conflict')
 assert.equal((await s.write([{sql:'UPDATE example SET v=2'},{sql:'DELETE FROM example WHERE v=1',expect:1}],{id:'b'})).status,'conflict')
 assert.equal((await s.read([{sql:'SELECT v FROM example'}])).rows[0][0].v,1)
 if(mode==='all'){
  assert.equal((await db.store('global').reclaim()).status,'committed')
  const {TaskQueue,initializeTasks,stageEvent,reconcileEvent}=await import('./tasks.ts')
  const source=db.store('global')
  const target=new TaskQueue(db.store('usage'),'handoff')
  await initializeTasks(source)
  assert.equal((await source.write([stageEvent('handoff','remote',12)],{id:'origin'})).status,'committed')
  assert.equal(await reconcileEvent(source,target,'remote'),'pending')
  await target.enqueue('remote',12)
  // Simulate a lost reply and reconnect before the source receives the proof.
  assert.equal(await target.enqueue('remote',12),'duplicate')
  assert.equal(await target.enqueue('remote',15),'conflict')
  await target.start()
  try{
   const deadline=Date.now()+5000
   while((await target.receipt('remote'))?.state!=='done'){
    assert(Date.now()<deadline)
    await new Promise(r=>setTimeout(r,20))
   }
   assert.equal(await reconcileEvent(source,target,'remote'),'committed')
   assert.equal(await reconcileEvent(source,target,'remote'),'duplicate')
  }finally{await target.stop()}
  const owned=path.join(root,'candidate-copy.db')
  await source.backup(owned)
  await source.backup(owned)
  const rotated=path.join(root,'rotated.db')
  await source.backup(rotated)
  await assert.rejects(source.backup(owned)) // Only the most recent target is replaceable.
  await source.backup(rotated)
  const foreign=path.join(root,'unowned.bin')
  fs.writeFileSync(foreign,'untouched',{flag:'wx'})
  await assert.rejects(source.backup(foreign))
  assert.equal(fs.readFileSync(foreign,'utf8'),'untouched')
  assert(!fs.readdirSync(root).some(x=>x.endsWith('.part')))
  const old=db.store('global')
  const fresh=await db.reopen('global')
  await assert.rejects(fresh.backup(rotated))
  await fresh.backup(path.join(root,'fresh.db'))
  assert.equal((await old.read([])).status,'closed')
  assert.equal((await fresh.read([{sql:'SELECT 1'}])).status,'committed')
 }
 if(mode==='all')for(const m of ['metrics','tasks','files','maintenance']){
 console.log(m)
 const dir=path.join(root,m);fs.mkdirSync(dir)
 await (await import('./'+m+'.test.ts')).test(dir,s)
 }
 }finally{await db.close()}
 console.log('passed',mode)
}
