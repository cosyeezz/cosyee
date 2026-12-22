import {it} from './storage.fixture.ts'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import type {Storage,Step,Result} from './core.ts'
import {FileStore} from './files.ts'
import {Partitions,requireCommit} from './partitions.ts'
import {ArchivePump,initializeArchive,stageArchive} from './archive.ts'

function checkSample(rows: any[][], key: number) {
  assert.equal(rows[0]?.length, 1)
  assert.equal(rows[0][0].k, key)
}

function checkProgress(reads: number, writes: number, persisted: number) {
  assert.ok(reads > 0 && writes > 0, 'no mixed workload progress')
  assert.equal(persisted, writes, 'commits differ from persisted increments')
}

const roles = ['sessions', 'usage', 'global'] as const

it('mixed reads and writes',async({db:storage})=>{
 const config={keys:32}
    const stores = roles.map(role => storage.store(role))
    for (const [i, store] of stores.entries()) {
      const ddl = await store.write([{ sql: 'CREATE TABLE bench_data(k INTEGER PRIMARY KEY, n INTEGER NOT NULL, body TEXT NOT NULL)' }], { id: `bench:${i}:ddl` })
      assert.equal(ddl.status, 'committed')
      for (let k = 0; k < config.keys; k += 32) {
        const values = Array.from({ length: 32 }, (_, j) => `(${k + j},0,?)`)
        const seed = await store.write([{
          sql: `INSERT INTO bench_data VALUES ${values.join(',')}`,
          params: Array(32).fill('x'.repeat(256)), expect: 32,
        }], { id: `bench:${i}:seed:${k}`, durability: 'normal' })
        assert.equal(seed.status, 'committed')
      }
    }

 for(const [i,store] of stores.entries()){
  let reads=0,writes=0
  for(let round=0;round<10;round++){
        const write = round % 5 < 2
        const key = (round * 7919) % config.keys
        const options = { priority: Math.floor(round / 5) % 5, sessionId: `s${key % 64}` }
        const result = write
          ? await stores[i].write([{ sql: 'UPDATE bench_data SET n=n+1 WHERE k=?', params: [key], expect: 1 }],
              { ...options, id: `bench:${i}:update:${round}`, durability: round % 5 === 0 ? 'full' : 'normal' })
          : await stores[i].read([{ sql: 'SELECT k,n,body FROM bench_data WHERE k=?', params: [key] }], options)
          assert.ok(result.status === 'committed' || result.status === 'duplicate', `unexpected status: ${result.status}`)
          if (!write) checkSample(result.rows, key)
   if(write)writes++;else reads++
  }
  const verify=await store.read([{sql:'SELECT SUM(n) AS total FROM bench_data'}])
  assert.equal(verify.status,'committed')
  checkProgress(reads,writes,verify.rows[0][0].total)
 }
})

function committed(result: Result) {
  assert.equal(result.status, 'committed')
  return result.rows
}

const pages = [
  { sql: 'SELECT id,title FROM history ORDER BY touched DESC,id DESC LIMIT 30' },
  { sql: 'SELECT seq,body FROM messages WHERE sid=1 ORDER BY seq DESC LIMIT 50' },
]

async function seed(storage: Storage, size: {history:number,messages:number,usage:number}) {
  const sessions = storage.store('sessions')
  const usage = storage.store('usage')
  const series = 'WITH RECURSIVE numbers(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM numbers WHERE x<?) '
  committed(await sessions.write([
    { sql: 'CREATE TABLE history(id INTEGER PRIMARY KEY,touched INTEGER,title TEXT,ack INTEGER DEFAULT 0)' },
    { sql: series + "INSERT INTO history(id,touched,title) SELECT x,x,'room'||x FROM numbers", params: [size.history], expect: size.history },
    { sql: 'CREATE INDEX recent_rooms ON history(touched DESC,id DESC)' },
    { sql: 'CREATE TABLE messages(sid INTEGER,seq INTEGER,body TEXT,PRIMARY KEY(sid,seq)) WITHOUT ROWID' },
    { sql: series + 'INSERT INTO messages SELECT 1,x,? FROM numbers', params: [size.messages, 'm'.repeat(256)], expect: size.messages },
    { sql: 'CREATE TABLE stream(id INTEGER PRIMARY KEY,body TEXT)' },
  ], { id: 'seed', durability: 'normal' }))
  committed(await usage.write([
    { sql: 'CREATE TABLE meter(id INTEGER PRIMARY KEY,tenant INTEGER,units INTEGER)' },
    { sql: 'CREATE TABLE expired(id INTEGER PRIMARY KEY)' },
  ], { id: 'schema', durability: 'normal' }))
  for (let offset = 0; offset < size.usage; offset += 256) {
    committed(await usage.write([{
      sql: series + 'INSERT INTO meter SELECT x+?,x%64,x%127 FROM numbers', params: [256, offset], expect: 256,
    }], { id: `meter:${offset}`, durability: 'normal' }))
  }
  await usage.checkpoint()
  const plans = committed(await sessions.read(pages.map(step => ({ sql: 'EXPLAIN QUERY PLAN ' + step.sql }))))
  assert.match(plans[0].map(row => row.detail).join(), /recent_rooms/)
  assert.match(plans[1].map(row => row.detail).join(), /SEARCH messages USING PRIMARY KEY/)
}

it('indexed pages and archive',async({root,db})=>{
 const size={history:60,messages:100,usage:256}
 await seed(db,size)
 const sessions=db.store('sessions'),usage=db.store('usage')
 const rows=committed(await sessions.read(pages,{priority:0,batchable:true}))
 assert.equal(rows[0].length,30);assert.equal(rows[1].length,50);assert.equal(rows[1][0].seq,size.messages)
 committed(await sessions.write([{sql:'UPDATE history SET ack=ack+1 WHERE id=1',expect:1}],{id:'ack',priority:0,batchable:true}))
 assert(committed(await sessions.read([{sql:'SELECT ack FROM history WHERE id=?',params:[1]}]))[0].length>0)
 const groups=committed(await usage.read([{sql:'SELECT tenant,SUM(units) FROM meter WHERE id>? AND id<=? GROUP BY tenant',params:[0,10000]}]))
 assert.equal(groups[0].length,64)
 committed(await usage.write([{sql:'INSERT INTO expired SELECT id FROM meter ORDER BY id LIMIT 128',expect:128},{sql:'DELETE FROM expired WHERE id IN (SELECT id FROM expired LIMIT 128)',expect:128}],{id:'clean'}))
 committed(await sessions.write([{sql:'INSERT OR REPLACE INTO stream VALUES(?,?)',params:[0,'s'.repeat(2048)],expect:1}],{priority:4,durability:'normal',id:'stream',joinFullTail:true}))
 const empty=async()=>false
 const files=await FileStore.open(root,{references:{sessions:empty,usage:empty,global:empty}})
 try{await files.put([Buffer.alloc(1024)])}finally{await files.close()}
 await sessions.backup(join(root,'online.db'));await sessions.checkpoint()
 await archive(db,root)
})

async function archive(storage:Storage,dir:string){
 const hot=storage.store('usage'),pool=new Partitions(join(dir,'cold'),storage.store('global'),2)
 const months=['m202601','m202602']
 const total=8
 try{
  await pool.start();await initializeArchive(hot)
  const steps:Step[]=[{sql:'CREATE TABLE pending_detail(k TEXT PRIMARY KEY,rev INTEGER,digest TEXT)'}]
  for(let n=0;n<total;n++){
   const ref={key:`key${n}`,revision:1,partition:months[n%2],digest:`value${n}`}
   steps.push({sql:'INSERT INTO pending_detail VALUES(?,1,?)',params:[ref.key,ref.digest]},stageArchive(ref,0))
  }
  requireCommit(await hot.write(steps,{id:'tier:seed',durability:'full'}))
  for(const key of months)await pool.use(key,async s=>{
   requireCommit(await s.write([{sql:'CREATE TABLE detail(k TEXT,rev INTEGER,digest TEXT,PRIMARY KEY(k,rev))'}],{id:'tier:schema',durability:'full'}))
  },true)
  const errors:string[]=[]
  const pump=new ArchivePump(hot,pool,{
   alert(_,reason){errors.push(reason)},
   async plan(r){
    const args=[r.key,r.revision,r.digest]
    return {write:[{sql:'INSERT INTO detail VALUES(?,?,?)',params:args,expect:1}],
     verify:{sql:'SELECT k,rev,digest FROM detail WHERE k=?',params:[r.key]},
     authorize:{sql:'UPDATE pending_detail SET rev=rev WHERE k=? AND rev=? AND digest=?',params:args},checkBody:row=>row.digest===r.digest,
     remove:{sql:'DELETE FROM pending_detail WHERE k=? AND rev=? AND digest=?',params:args}}
   }
  })
  const archive=async()=>{
   const tick=await pump.tick();assert.deepEqual(errors,[]);return tick.completed
  }
  {
   const rows=requireCommit(await hot.read([{sql:'SELECT id,tenant,units FROM meter WHERE id>? ORDER BY id LIMIT 128',params:[0]}],{priority:3}))[0]
   assert.equal(rows.length,128);assert.ok(JSON.stringify(rows).length>128)
  }
  {
   const pending=(await pump.status()).pending
   let left=pending
   while(left>0){const n=await archive();assert.ok(n>0);left-=n}
   assert.equal((await pump.status()).pending,0)
   assert.equal(requireCommit(await hot.read([{sql:'SELECT count(*) n FROM pending_detail'}]))[0][0].n,0)
   const seen=new Set<string>()
   for(const key of months)await pool.use(key,async s=>{
    const rows=requireCommit(await s.read([{sql:'SELECT * FROM detail'}]))[0]
    for(const row of rows){
     const n=Number(row.k.slice(3));assert.equal(months[n%2],key);assert.equal(row.digest,`value${n}`);assert.equal(row.rev,1);seen.add(row.k)
    }
   })
   assert.equal(seen.size,total)
  }
 }finally{await pool.close()}
}
