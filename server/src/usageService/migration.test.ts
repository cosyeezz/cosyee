// 未接入宿主；启用前需离线排除并发写入并验证恢复流程。
import {test} from 'vitest'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {join} from 'node:path'
import {readFileSync} from 'node:fs'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,day,read} from './ledger.ts'
import {manifest,importImage,translate,drain} from './migration.ts'
import {archiveFixture} from './archive.fixture.ts'
import {usageDirectory} from './directory.fixture.ts'

test('合成离线导入、中断续传与回退', async ({onTestFinished}) => {
  const {DatabaseSync,backup} = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const root = usageDirectory(onTestFinished)
  const stores=new Map(),files:any[]=[]
  async function open(name:string){
   if(!stores.has(name)){
    const db=new Store(new Metrics());await db.open(join(root,name+'.db'),1);stores.set(name,db)
   }
   return stores.get(name)
  }
  function sqlite(name:string,readOnly=false){
   const db=new DatabaseSync(join(root,name),{readOnly});files.push(db);return db
  }
  const clock=Date.UTC(2026,11,21,12)
  const old=sqlite('synthetic.db')
  let state=sqlite('progress.db')
  const db={hot:await open('hot'),summary:await open('summary'),cold:open}
  const ledger=new Ledger(db,()=>({version:'fixture',formula:'none',estimate:null,lines:[],warnings:['missing']}),{enabled:false,archiveGate:archiveFixture(db)})
  async function image(name:string){
   const proof=manifest(old)
   await backup(old,join(root,name))
   const copy=sqlite(name,true)
   assert.deepEqual(manifest(copy),proof)
   return {copy,proof}
  }
  // Independent SQL recalculation; compare every day, not only the grand total.
  async function reconcile(){
   await drain(ledger)
   const expected=old.prepare(`SELECT at/${day} d,count(*) n,sum(input+create5m+create1h+read) i,sum(output) o,
   sum(read) cached,sum(create5m+create1h) written,sum(reasoning) reasoning FROM requests
   WHERE backend='claude' AND layer='main' AND session='fixture-session' AND account='fixture-account' AND account_kind='subscription'
   GROUP BY d ORDER BY d`).all()
   const actual=await read(db.summary,`SELECT json_extract(bucket,'$.day') d,
   sum(n) FILTER(WHERE metric='count') n,sum(n) FILTER(WHERE metric='input') i,sum(n) FILTER(WHERE metric='output') o,
   sum(n) FILTER(WHERE metric='read') cached,sum(n) FILTER(WHERE metric='write') written,sum(n) FILTER(WHERE metric='reasoning') reasoning
   FROM totals GROUP BY d ORDER BY d`)
   assert.deepEqual(actual.map(x=>({...x})),expected.map(x=>({...x})))
   return expected.reduce((a:any,r:any)=>({requests:a.requests+r.n,input:a.input+r.i,output:a.output+r.o}),{requests:0,input:0,output:0})
  }
  try{
   // Reuse only the static DDL, never initialize the legacy scheduler or store.
   const text=readFileSync(new URL('../ledger/store.ts',import.meta.url),'utf8')
   const ddl=text.match(/const SCHEMA_SQL = `([^`]+)`;/)?.[1]
   assert(ddl&&!ddl.includes('${'));old.exec(ddl)
   const insert=`INSERT INTO requests(backend,id,at,account,account_kind,session,layer,input,create5m,create1h,read,output,reasoning,estimated)
   VALUES('claude',?,?,?,'subscription',?,?,10,2,1,3,?,1,?)`
   let add=old.prepare(insert)
   let writer='old'
   const queue:any[]=[]
   function enqueue(id:string,age:any,output=5,layer='main',account='fixture-account',estimated=0){
    assert.equal(writer,'old');queue.push([id,clock-age*day,account,'fixture-session',layer,output,estimated])
   }
   function flush(){assert.equal(writer,'old');while(queue.length)add.run(...queue.shift())}
   for(let age=0;age<180;age++)enqueue('day'+age,age,age===40?50:5,'main','fixture-account',age===40?1:0)
   enqueue('parent',2,5,'delegate');enqueue('missing',2,5,'main','');flush()
   old.exec(`INSERT INTO snapshots(backend,account,account_kind,kind,at,percent,source) VALUES('claude','fixture-account','subscription','weekly',${clock},40,'probe')`)
   await ledger.start()
   const base=await image('base.db')
   assert.equal(base.proof.requests,182);assert.equal(base.proof.snapshots,1)
   await backup(old,join(root,'damaged.db'))
   const damaged=sqlite('damaged.db');damaged.exec('UPDATE snapshots SET percent=41')
   await assert.rejects(importImage(damaged,state,ledger,base.proof,1),/backup mismatch/)
   const load=(stop?:any)=>importImage(base.copy,state,ledger,base.proof,1,stop)
   await assert.rejects(load(31),/interrupted/)
   state.close();state=sqlite('progress.db')
   assert.equal(state.prepare('SELECT count(*) n FROM seen').get()!.n,24)
   await assert.rejects(importImage(base.copy,state,ledger,base.proof,2),/incomplete epoch/)
   const resumed=await load();assert.equal(resumed.duplicates,7)
   assert.equal((await load()).submitted,0)
   assert.deepEqual(state.prepare('SELECT review FROM seen WHERE review IS NOT NULL ORDER BY review').all().map(x=>x.review),['unverified-account','unverified-session'])
   assert.deepEqual(await reconcile(),{requests:180,input:2880,output:945})
   // An in-place correction has no new timestamp or rowid. The queued insert ties the old maximum at.
   old.exec(`UPDATE requests SET output=3,estimated=0 WHERE id='day40'`)
   enqueue('after',0,8)
   function freeze(){assert.equal(writer,'old');assert.equal(queue.length,0);writer='paused'}
   assert.throws(freeze);flush();freeze();assert.throws(()=>enqueue('blocked',0))
   const final=await image('final.db')
   await assert.rejects(importImage(final.copy,state,ledger,final.proof,1),/image changed/)
   const delta=await importImage(final.copy,state,ledger,final.proof,2)
   assert.deepEqual(delta,{submitted:2,duplicates:0,unchanged:181})
   const totals=await reconcile();assert.deepEqual(totals,{requests:181,input:2896,output:906})
   let expired=0,cold=0
   while(true){const n=await ledger.expire(clock,16);if(!n)break;expired+=n}
   while(true){const n=await ledger.archive(clock,16);if(!n)break;cold+=n}
   assert.equal(expired,89);assert.equal(cold,90)
   assert.deepEqual(await reconcile(),totals)
   assert.deepEqual(manifest(old),final.proof)
   assert.equal(state.prepare('SELECT done FROM cursor WHERE epoch=2 AND hash=?').get(final.proof.hash)!.done,1)
   assert.equal(writer,'paused');writer='new';assert.throws(()=>enqueue('blocked',0))
   // Journal the single synthetic post-switch request for replay before reopening old admission.
   const row={...old.prepare("SELECT * FROM requests WHERE id='day0'").get(),id:'post',output:9}
   state.exec('CREATE TABLE replay(id TEXT PRIMARY KEY,body TEXT)')
   async function send(){
    assert.equal(writer,'new')
    state.prepare('INSERT INTO replay VALUES(?,?)').run(row.id,JSON.stringify(row))
    assert.equal(await ledger.submit(translate(row as Parameters<typeof translate>[0],1) as import('./v1.ts').UsageEvent),'committed')
   }
   await send();writer='paused';await drain(ledger);await assert.rejects(send())
   assert.equal((await read(db.summary,"SELECT sum(n) n FROM totals WHERE metric='output'"))[0].n,915)
   await backup(final.copy,join(root,'restored.db'))
   const restored=sqlite('restored.db');assert.deepEqual(manifest(restored),final.proof)
   const replay=restored.prepare(`INSERT INTO requests VALUES(${Object.keys(row).map(()=>'?').join(',')}) ON CONFLICT(backend,id) DO NOTHING`)
   const saved=JSON.parse(state.prepare('SELECT body FROM replay').get()!.body as string)
   assert.equal(await ledger.receipt((translate(saved,1) as import('./v1.ts').UsageEvent).eventId),'committed')
   for(const changes of [1,0])assert.equal(replay.run(...Object.values<string|number>(saved)).changes,changes)
   assert.deepEqual({...restored.prepare("SELECT * FROM requests WHERE id='post'").get()},row)
   assert.equal(manifest(restored).requests,184)
   assert.deepEqual(manifest(old),final.proof);assert.deepEqual(manifest(base.copy),base.proof)
   add=restored.prepare(insert);writer='old';await assert.rejects(send())
   enqueue('resumed',0);flush();assert.equal(manifest(restored).requests,185)

  }finally{
   await ledger.stop();for(const store of stores.values())await store.close();for(const file of files)if(file.isOpen)file.close()
  }
}, 30000)
