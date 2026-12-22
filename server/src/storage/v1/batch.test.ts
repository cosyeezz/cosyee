import './faults.fixture.ts'
import {it} from './storage.fixture.ts'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {createRequire} from 'node:module'
import {Storage,type Step,type Store} from './core.ts'
import type {BatchItem,BatchStore} from './batch.ts'
import {mockStore} from './mock.ts'
import {Metrics} from './metrics.ts'
import {Partitions} from './partitions.ts'

// Vitest 2 resolves the prefix-only built-in as a package on static import.
const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

// Includes multiple real worker restarts and WAL image checks.
it('batch contract',async({root})=>batchTest(root),60000)
it('batch faults',async({root})=>batchFaults(root))

const create:Step={sql:'CREATE TABLE cold(k TEXT PRIMARY KEY,v INTEGER)'}
const all:Step={sql:'SELECT k,v FROM cold ORDER BY k'}
const put=(k:string,v=1):Step=>({sql:'INSERT INTO cold SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM cold WHERE k=?)',params:[k,v,k],expect:1})
const group=(prefix:string,n=8):BatchItem[]=>Array.from({length:n},(_,i)=>({id:prefix+i,steps:[put(prefix+i)]}))
const ids=(items:BatchItem[])=>items.map(i=>i.id)
const states=(r:{items:{status:string}[]})=>r.items.map(i=>i.status)
const every=(n:number,status:string)=>Array(n).fill(status)
const rows=async(s:BatchStore,prefix:string)=>(await s.read([all])).rows[0].filter(r=>r.k.startsWith(prefix)).length
// Usage writes one cold row at a time exactly like this today.
const single={durability:'full',priority:4} as const
// Runs for a few hundred milliseconds, so cancellation and settling overlap execution.
const slow=(n=3_000_000):Step=>({sql:'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<?) SELECT count(*) AS n FROM c',params:[n]})
const writer=(s:Store)=>(s as any).lanes[0].worker
const reader=(s:Store)=>(s as any).lanes[1].worker

async function contract(s:BatchStore){
 assert.equal((await s.write([create],{id:'schema'})).status,'committed')

 const first=group('a')
 first[7].steps.push(all) // Later items see earlier ones in the same transaction.
 const done=await s.writeBatch(first,{priority:4})
 assert.equal(done.status,'committed')
 assert.equal(done.failedId,undefined)
 assert.deepEqual(done.items.map(i=>i.id),ids(first))
 assert.deepEqual(states(done),every(8,'committed'))
 assert.equal(done.items[7].rows[1].length,8)
 assert.equal(done.timing?.fullCommits,1)
 const found=await s.lookupBatch(ids(first))
 assert.deepEqual([found.status,found.settled,states(found)],['ok',false,every(8,'committed')])
 for(const {id} of first)assert.equal((await s.lookup(id)).status,'committed')
 assert.deepEqual((await s.lookup('a7')).rows,done.items[7].rows)

 // A lost reply is retried whole: every item is a duplicate and nothing is stored.
 const again=await s.writeBatch(first)
 assert.deepEqual([again.status,states(again),again.timing?.fullCommits],['committed',every(8,'duplicate'),0])
 assert.deepEqual(again.items[7].rows,done.items[7].rows)

 // The fifth item conflicts, so none of the eight is applied.
 const conflict=group('b')
 conflict[4].steps=[put('a0')]
 const denied=await s.writeBatch(conflict)
 assert.deepEqual([denied.status,denied.failedId],['conflict','b4'])
 assert.deepEqual(states(denied),[...every(4,'notApplied'),'conflict',...every(3,'notApplied')])
 assert.equal(await rows(s,'b'),0)
 assert.deepEqual(states(await s.lookupBatch(ids(conflict),{settle:true})),every(8,'unknown'))

 // Three items were already committed one by one, in Usage's current form.
 const mixed=group('c')
 for(const {id,steps} of mixed.slice(0,3))assert.equal((await s.write(steps,{...single,id})).status,'committed')
 assert.deepEqual(states(await s.writeBatch(mixed)),[...every(3,'duplicate'),...every(5,'committed')])
 assert.equal(await rows(s,'c'),8)
 assert.equal((await s.write(mixed[6].steps,{...single,id:'c6'})).status,'duplicate')

 // The same ID with other content rolls back the new items but not earlier commits.
 const changed=[...group('d',2),{id:'c1',steps:[put('c1',2)]},{id:'d2',steps:[put('d2')]}]
 const differs=await s.writeBatch(changed)
 assert.deepEqual([differs.status,differs.failedId,states(differs)],['conflict','c1',['notApplied','notApplied','conflict','notApplied']])
 assert.deepEqual(states(await s.lookupBatch(ids(changed))),['unknown','unknown','committed','unknown'])

 // An item that already committed is also only notApplied when a later one fails.
 const retry=await s.writeBatch([mixed[0],{id:'d3',steps:[put('a0')]}])
 assert.deepEqual(states(retry),['notApplied','conflict'])
 assert.equal((await s.lookup('c0')).status,'committed')

 // Limits are decided before anything is applied.
 const refused=async(items:BatchItem[],status:string)=>{
  const r=await s.writeBatch(items)
  assert.deepEqual([r.status,r.failedId,states(r)],[status,undefined,every(items.length,'notApplied')])
  if(items.length<=16)assert.deepEqual(states(await s.lookupBatch(ids(items))),every(items.length,'unknown'))
 }
 await refused(group('e',17),'limit')
 assert.equal(await rows(s,'e'),0)
 await refused(Array.from({length:16},(_,i)=>({id:'f'+i,steps:Array(257).fill(all)})),'limit')
 await refused([...group('g',1),{id:'g1',steps:[{sql:'',group:{mode:'join',steps:[put('g1')]}}]}],'restricted')
 assert.equal((await s.writeBatch(group('h',16))).status,'committed')

 await assert.rejects(s.writeBatch([]),/empty batch/)
 await assert.rejects(s.writeBatch([...group('i',1),...group('i',1)]),/repeated operation id/)
 await assert.rejects(s.writeBatch([{id:'',steps:[all]}]),/invalid operation id/)
 await assert.rejects(s.writeBatch([{id:'x'.repeat(513),steps:[all]}]),/invalid operation id/)
 await assert.rejects(s.lookupBatch([]),/empty batch/)
 await assert.rejects(s.lookupBatch(['a0','a0']),/repeated operation id/)
 await assert.rejects(s.lookupBatch(ids(group('e',17))),/batch limit/)

 const aborted=await s.writeBatch(group('j',2),{signal:AbortSignal.abort()})
 assert.deepEqual([aborted.status,aborted.failedId,states(aborted)],['cancelled',undefined,every(2,'notApplied')])
 assert.equal((await s.writeBatch(group('j',2),{timeoutMs:0})).status,'timeout')
 assert.deepEqual(states(await s.lookupBatch(ids(group('j',2)),{settle:true})),every(2,'unknown'))
}

async function limits(s:Store){
 const big=await s.writeBatch([{id:'big0',steps:[put('big0')]},{id:'big1',steps:[put('x'.repeat(1_100_000))]}])
 assert.deepEqual([big.status,states(big)],['limit',every(2,'notApplied')])
 // The result budget belongs to the batch, not to each item.
 const wide=(i:number):BatchItem=>({id:'wide'+i,steps:[put('wide'+i),{sql:"SELECT printf('%.*c',800000,'x') AS body"}]})
 const over=await s.writeBatch([0,1,2,3].map(wide))
 assert.deepEqual([over.status,over.failedId],['limit','wide2'])
 assert.equal(await rows(s,'wide'),0)
 // An SQL error names its item too, and the connection stays usable.
 const broken=await s.writeBatch([...group('k',1),{id:'k1',steps:[{sql:'INSERT INTO missing VALUES(1)'}]}])
 assert.deepEqual([broken.status,broken.failedId,states(broken)],['rolledBack','k1',['notApplied','rolledBack']])
 assert.equal((await s.writeBatch(group('k'))).status,'committed')
 // Callers may reuse their arrays as soon as the call returns.
 const items=group('m',2),pending=s.writeBatch(items)
 items[0].steps[0].params![0]='changed';items[1].steps.length=0;items.length=0
 assert.deepEqual((await pending).items.map(i=>[i.id,i.status]),[['m0','committed'],['m1','committed']])
 assert.equal(await rows(s,'m'),2)
}

async function cancelling(s:Store){
 const items=group('n',3);items[1].steps.push(slow(20_000_000))
 const abort=new AbortController(),started=performance.now()
 const running=s.writeBatch(items,{signal:abort.signal})
 setTimeout(()=>abort.abort(),20)
 const r=await running
 assert(performance.now()-started>20)
 assert.deepEqual([r.status,r.failedId,states(r)],['cancelled',undefined,every(3,'notApplied')])
 assert(r.timing!.execMs>0) // It really had started.
 const late=await s.writeBatch(items,{timeoutMs:30})
 assert.deepEqual([late.status,late.failedId,states(late)],['timeout',undefined,every(3,'notApplied')])
 assert.deepEqual(states(await s.lookupBatch(ids(items),{settle:true})),every(3,'unknown'))
 assert.equal(await rows(s,'n'),0)
 // Too late to cancel: the real result is reported.
 const after=new AbortController(),committed=await s.writeBatch(group('n',3),{signal:after.signal})
 after.abort()
 assert.equal(committed.status,'committed')
}

async function settling(s:Store){
 const running=group('o');running[0].steps.push(slow())
 let ended=0
 const first=s.writeBatch(running).then(r=>{ended++;return r})
 const lone=s.write([put('lone')],{...single,id:'lone'}).then(r=>{ended++;return r})
 await s.read([{sql:'SELECT 1'}],{priority:0}) // Foreground activity defers what follows.
 const deferred=s.writeBatch(group('p'),{priority:4}).then(r=>{ended++;return r})
 const names=[...ids(running),...ids(group('p',7)),'lone']
 const early=await s.lookupBatch(names)
 assert.deepEqual([early.settled,states(early)],[false,every(16,'unknown')])
 assert.equal(ended,0)
 const settled=await s.lookupBatch(names,{settle:true})
 assert.equal(ended,3)
 assert.deepEqual([settled.status,settled.settled,states(settled)],['ok',true,every(16,'committed')])
 assert.deepEqual([(await first).status,(await lone).status,(await deferred).status],['committed','committed','committed'])
}

async function timing(s:Store){
 const batch=(await s.writeBatch(group('q'))).timing!
 for(const name of ['queueMs','execMs','commitMs'] as const)assert(Number.isFinite(batch[name])&&batch[name]>=0,name)
 assert(batch.commitMs>0)
 const plain=await s.write([put('r0')],{id:'r0'})
 assert(!('timing' in plain))
 assert.equal((await s.write([put('r1')],{id:'r1',timing:true})).timing?.fullCommits,1)
 assert.equal((await s.write([put('r1')],{id:'r1',timing:true})).timing?.fullCommits,0)
 assert.equal((await s.write([put('r2')],{id:'r2',timing:true,durability:'normal'})).timing?.fullCommits,0)
 const merged=await Promise.all([0,1,2].map(i=>s.write([put('s'+i)],{id:'s'+i,batchable:true,priority:0,timing:i>0})))
 assert.deepEqual(merged.map(r=>r.status),every(3,'committed'))
 assert(!('timing' in merged[0]))
 // Both name the same physical commit, so their costs must not be added.
 assert.equal(merged[1].timing!.commitMs,merged[2].timing!.commitMs)
 assert(merged[1].timing!.queueMs>=merged[2].timing!.queueMs)
}

async function threadLoss(db:Storage){
 let s=db.store('sessions')
 await reader(s).terminate()
 const names=ids(group('a'))
 assert.deepEqual(await s.lookupBatch(names),{status:'unavailable',settled:false,items:[]})
 assert.deepEqual(states(await s.lookupBatch(names,{settle:true})),every(8,'committed'))
 s=await db.reopen('sessions')

 // The writer dies while the batch executes and no reply ever arrives.
 const items=group('t');items[7].steps.push(slow(20_000_000))
 const lost=s.writeBatch(items)
 setTimeout(()=>writer(s).terminate(),30)
 const r=await lost
 assert.deepEqual([r.status,r.failedId,r.timing,states(r)],['unknown',undefined,undefined,every(8,'unknown')])
 assert.deepEqual(await s.lookupBatch(ids(items),{settle:true}),{status:'unavailable',settled:false,items:[]})
 const still=await s.lookupBatch([...names,'t0'])
 assert.deepEqual(still,{status:'unavailable',settled:false,items:[]})
 assert.equal((await s.lookup(names[0])).status,'unknown')
 assert.equal((await s.writeBatch(items)).status,'unknown')
 s=await db.reopen('sessions')
 const settled=await s.lookupBatch(ids(items),{settle:true})
 assert.deepEqual([settled.settled,states(settled)],[true,every(8,'unknown')])
 items[7].steps.pop()
 assert.deepEqual(states(await s.writeBatch(items)),every(8,'committed'))
 await s.close()
 assert.deepEqual(await s.lookupBatch(names),{status:'unavailable',settled:false,items:[]})
 const closed=await s.writeBatch(group('u',2))
 assert.deepEqual([closed.status,states(closed)],['closed',every(2,'notApplied')])
 s=await db.reopen('sessions')
 assert.equal((await s.lookupBatch(names)).status,'ok')
}

// The hot row stays unless the holder still owns the lease in the hot database's own
// transaction. A cold receipt grants nothing.
async function borrowed(root:string,db:Storage){
 const hot=db.store('usage'),pool=new Partitions(path.join(root,'cold'),db.store('global'),1)
 await pool.start()
 try{
  assert.equal((await hot.write([{sql:'CREATE TABLE hot(k TEXT PRIMARY KEY)'},{sql:'CREATE TABLE lease(owner TEXT)'},
   {sql:"INSERT INTO lease VALUES('me')"},...ids(group('v')).map(k=>({sql:'INSERT INTO hot VALUES(?)',params:[k]}))],{id:'hot'})).status,'committed')
  const month='m202601',items=group('v')
  const finish=()=>hot.write([{sql:"UPDATE lease SET owner=owner WHERE owner='me'",expect:1},{sql:'DELETE FROM hot',expect:8}],{id:'finish'})
  const left=async()=>(await hot.read([{sql:'SELECT count(*) AS n FROM hot'}])).rows[0][0].n
  await pool.use(month,async s=>{
   assert.equal((await s.write([create],{id:'schema'})).status,'committed')
   assert.deepEqual(states(await s.writeBatch(items,{priority:4})),every(8,'committed'))
   assert.equal((await hot.write([{sql:"UPDATE lease SET owner='other'"}],{id:'revoke'})).status,'committed')
   assert.equal((await finish()).status,'conflict')
   assert.equal(await left(),8)
   assert.deepEqual(states(await s.lookupBatch(ids(items),{settle:true})),every(8,'committed'))
  },true)
  const write=await pool.acquire(month,'write')
  assert.deepEqual(states(await write.store.writeBatch(items)),every(8,'duplicate'))
  const running=write.store.writeBatch(group('w',2))
  await write.release() // Waits for the batch it accepted.
  assert.equal((await running).status,'committed')
  assert.equal((await write.store.writeBatch(group('x',2))).status,'closed')
  assert.equal((await write.store.lookupBatch(ids(items))).status,'unavailable')
  const read=await pool.acquire(month,'read')
  const refused=await read.store.writeBatch(group('x',2))
  assert.deepEqual([refused.status,states(refused)],['restricted',every(2,'notApplied')])
  assert.deepEqual(states(await read.store.lookupBatch(ids(group('w',2)))),every(2,'committed'))
  await read.release()
 }finally{await pool.close()}
}

// Can reopening show a receipt whose log tail was never flushed? The images are byte copies of
// a live store, as a killed process would leave it; "powerless" also loses the last commit.
// SQLite syncs the whole log on a FULL commit, so a FULL commit before ready covers old frames.
// node:sqlite cannot count syncs: this proves the FULL commit happens, not the flush itself.
async function reopening(root:string,db:Storage){
 const file=path.join(root,'sessions.db'),live=db.store('sessions')
 assert.equal((await live.writeBatch(group('y0'))).status,'committed')
 const before=fs.statSync(file+'-wal').size
 assert.equal((await live.writeBatch(group('y1'))).status,'committed')
 const original=fs.readFileSync(file+'-wal'),frame=original.readUInt32BE(8)+24
 assert(original.length>before)
 const image=(name:string,size=original.length)=>{
  const dir=path.join(root,name);fs.mkdirSync(dir)
  fs.copyFileSync(file,path.join(dir,'sessions.db'))
  fs.writeFileSync(path.join(dir,'sessions.db-wal'),original.subarray(0,size),{flag:'wx'})
  return path.join(dir,'sessions.db')
 }
 // Returns the frames opening added, after checking that the old ones were left alone.
 const added=(copy:string,size=original.length)=>{
  const wal=fs.readFileSync(copy+'-wal')
  assert(wal.subarray(0,size).equals(original.subarray(0,size)))
  return Array.from({length:(wal.length-size)/frame},(_,i)=>[wal.readUInt32BE(size+i*frame),wal.readUInt32BE(size+i*frame+4)>0])
 }
 const look=async(copy:string,size?:number)=>{
  const store=new Storage(path.dirname(copy));await store.start()
  try{
   assert.deepEqual(added(copy,size),[[1,true]]) // One commit, page 1 only, before ready.
   const s=store.store('sessions')
   const seen=states(await s.lookupBatch([...ids(group('y0')),...ids(group('y1'))],{settle:true}))
   assert.equal((await s.lookup('y10')).status,seen[8])
   return seen
  }finally{await store.close()}
 }
 assert.deepEqual(await look(image('killed')),every(16,'committed'))
 assert.deepEqual(await look(image('powerless',before),before),[...every(8,'committed'),...every(8,'unknown')])
 // The commit comes from the first writer PRAGMA, while the connection is still FULL.
 const raw=image('raw'),probe=new DatabaseSync(raw)
 try{
  assert.equal(probe.prepare('SELECT count(*) AS n FROM _storage_ops').get()?.n!==0,true)
  assert.deepEqual(added(raw),[]) // Reading recovers the log without writing to it.
  assert.equal(probe.prepare('PRAGMA synchronous').get()?.synchronous,2)
  probe.exec('PRAGMA auto_vacuum=INCREMENTAL')
  assert.deepEqual(added(raw),[[1,true]])
 }finally{probe.close()}
 // A database not created by Storage has no such commit, so nothing covers its tail.
 const foreign=path.join(root,'foreign.db'),old=new DatabaseSync(foreign)
 try{
  old.exec('PRAGMA journal_mode=WAL; CREATE TABLE x(v)')
  const size=fs.statSync(foreign+'-wal').size
  old.exec('PRAGMA auto_vacuum=INCREMENTAL')
  assert.equal(fs.statSync(foreign+'-wal').size,size)
 }finally{old.close()}
 console.log('reopening: FULL commit precedes ready for Storage files; none for foreign files; power loss not tested')
}

async function batchTest(root:string){
 await contract(mockStore(new Map<string,number>(),(draft,step)=>{
  if(step.sql===create.sql)return []
  if(step.sql===all.sql)return [...draft].sort().map(([k,v])=>({k,v}))
  const [k,v]=step.params!
  if(step.sql!==put('').sql||draft.has(k))throw Error('conflict')
  draft.set(k,v)
  return []
 }))
 console.log('mock contract OK')
 const db=new Storage(root)
 await db.start()
 try{
  await contract(db.store('sessions'))
  await db.reopen('sessions')
  const s=db.store('sessions')
  for(const settle of [false,true])assert.deepEqual(states(await s.lookupBatch(ids(group('a')),{settle})),every(8,'committed'))
  for(const id of ids(group('a')))assert.equal((await s.lookup(id)).status,'committed')
  assert.equal(await rows(s,'b'),0)
  console.log('real contract and reopen OK')
  for(const [name,run] of Object.entries({limits,cancelling,settling,timing})){await run(s);console.log(name,'OK')}
  await threadLoss(db);console.log('threadLoss OK')
  await borrowed(root,db);console.log('borrowed OK')
  await reopening(root,db)
 }finally{await db.close()}
 console.log('passed batch')
}

async function barriers(root:string){
 const metrics=new Metrics(128),db=new Storage(path.join(root,'flush'),1,metrics)
 let flag=path.join(root,'flush','fail-flush')
 const fail=()=>fs.writeFileSync(flag,'EIO',{flag:'wx'})
 await db.start()
 try{
  const s=db.store('sessions')
  assert.equal((await s.write([create],{id:'normal',durability:'normal'})).status,'committed')
  metrics.pull()
  const settle=()=>s.lookupBatch(['normal'],{settle:true})
  fail()
  assert.deepEqual(await settle(),{status:'unavailable',settled:false,items:[]})
  fail()
  assert.equal((await s.lookup('normal')).status,'unknown')
  assert.deepEqual(states(await settle()),['committed'])
  assert.equal(metrics.pull().filter(e=>e.name==='barrierMs'&&e.value>=0).length,1)
  const copy=path.join(root,'flush-copy');fs.mkdirSync(copy)
  for(const suffix of ['','-wal'])fs.copyFileSync(path.join(root,'flush','sessions.db'+suffix),path.join(copy,'global.db'+suffix))
  flag=path.join(copy,'fail-flush')
  const next=new Storage(copy)
  fail()
  try{
   await assert.rejects(next.start(),/store unavailable/)
   assert(!fs.existsSync(flag))
   assert.throws(()=>next.store('global'),/unknown store/)
   await next.start()
   assert.equal((await next.store('global').lookup('normal')).status,'committed')
  }finally{await next.close()}
 }finally{await db.close()}
 console.log('NORMAL settle and injected flush failures OK')
}

async function batchFaults(root:string){
 await barriers(root)
 const db=new Storage(root)
 await db.start()
 try{
  assert.equal((await db.store('sessions').write([create],{id:'schema'})).status,'committed')
  for(const code of [13,10,5,901,900]){
   let s=db.store('sessions')
   const items=group(`z${code}-`),names=ids(items),stored=code===900
   const alone=items.slice(0,3)
   for(const {id,steps} of alone)assert.equal((await s.write(steps,{...single,id})).status,'committed')
   fs.writeFileSync(path.join(root,'fail-next'),String(code))
   const r=await s.writeBatch(items)
   assert.deepEqual([r.status,r.failedId,states(r)],['unknown',undefined,every(8,'unknown')])
   const expected=[...every(3,'committed'),...every(5,stored?'committed':'unknown')]
   const seen=await s.lookupBatch(names)
   if(code>=900){
    assert.deepEqual(seen,{status:'unavailable',settled:false,items:[]})
    for(const id of names)assert.equal((await s.lookup(id)).status,'unknown')
   }else assert.deepEqual([seen.status,seen.settled,states(seen)],['ok',false,expected])
   const settled=await s.lookupBatch(names,{settle:true})
   if(code>=900){
    assert.deepEqual(settled,{status:'unavailable',settled:false,items:[]})
    s=await db.reopen('sessions')
   }else assert.equal(settled.settled,true) // The writer survived and rolled back.
   const final=await s.lookupBatch(names,{settle:true})
   assert.deepEqual([final.status,final.settled,states(final)],['ok',true,expected])
   for(const [i,id] of names.entries())assert.equal((await s.lookup(id)).status,expected[i])
   assert.equal(await rows(s,`z${code}-`),stored?8:3)
   assert.deepEqual(states(await s.writeBatch(items)),[...every(3,'duplicate'),...every(5,stored?'duplicate':'committed')])
   assert.equal(await rows(s,`z${code}-`),8)
   console.log('batch injected',code,'reconciled')
  }
 }finally{await db.close()}
 // Every receipt survives a clean restart.
 const next=new Storage(root)
 await next.start()
 try{for(const code of [13,10,5,901,900])assert.deepEqual(states(await next.store('sessions').lookupBatch(ids(group(`z${code}-`)))),every(8,'committed'))}
 finally{await next.close()}
 console.log('passed inject batch')
}
