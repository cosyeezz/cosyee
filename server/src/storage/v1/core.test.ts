import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import {Storage} from './core.ts'
import {Metrics} from './metrics.ts'
import {it} from './storage.fixture.ts'

it('metric sources',async({root})=>{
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
})

it('writes and handoff',async({root,db})=>{
 const s=db.store('sessions')
 const steps=[{sql:'CREATE TABLE example(k PRIMARY KEY,v)'},{sql:'INSERT INTO example VALUES(1,1)'}]
 assert.equal((await s.write(steps,{id:'a'})).status,'committed')
 assert.equal((await s.write(steps,{id:'a'})).status,'duplicate')
 assert.equal((await s.write([],{id:'a'})).status,'conflict')
 assert.equal((await s.write([{sql:'UPDATE example SET v=2'},{sql:'DELETE FROM example WHERE v=1',expect:1}],{id:'b'})).status,'conflict')
 assert.equal((await s.read([{sql:'SELECT v FROM example'}])).rows[0][0].v,1)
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
})
