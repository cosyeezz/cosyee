import assert from 'node:assert/strict'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {Store,Metrics} from '../storage/v1/index.ts'
import {archiveFixture} from './archivefixture.mjs'
import {Ledger,day,read,commit} from './ledger.ts'
import {Queries} from './query.ts'
const event={v:1,eventId:'evt1',logicalId:'call',attempt:1,revision:1,requestId:'r1',source:'pi',identity:'local',grain:'request',occurredAt:Date.now()-2*day,execution:{machine:'m',node:'n',account:'a',accountType:'pi',engine:'pi',purpose:'main',session:'main'},status:'success',raw:{output:5},normalizer:'pi1',measures:{output:{value:5,quality:'reported'}}}
const month=new Date(event.occurredAt).toISOString().slice(0,7)
let claims=0
let handles=[],released=0,leases=0,ledger,hot,cold,summary,unknown=false,lookup=0,blockCleanup=false
async function open(name){const db=new Store(new Metrics());await db.open(join(process.cwd(),name+'.db'),1);handles.push(db);return db}
async function boot(enabled=false){
 hot=await open('hot');cold=await open(month);summary=await open('summary')
 const send=cold.write.bind(cold),find=cold.lookup.bind(cold),save=hot.write.bind(hot)
 cold.write=async(s,o)=>{const result=await send(s,o);if(unknown&&o.id.startsWith('cold:')){unknown=false;return {status:'unknown',rows:[]}}return result}
 cold.lookup=async id=>{lookup++;return find(id)}
 hot.write=async(s,o)=>{
  if(blockCleanup&&s.some(x=>x.sql.startsWith('UPDATE head SET location=?')))return {status:'closed',rows:[]}
  const result=await save(s,o)
  if(o.id.startsWith('tq:claim:')&&result.status==='committed'){
   const proof=await hot.lookup(o.id)
   for(const row of proof.rows[1]){assert.match(Buffer.from(row.value).toString(),/^[a-f0-9]{64}$/);claims++}
  }
  return result
 }
 const db={hot,summary,cold:async()=>{throw Error('unleased access')},async acquire(m){assert.equal(m,month);leases++;return {store:cold,async release(){released++}}}}
 ledger=new Ledger(db,()=>({estimate:null,version:'test',lines:[],formula:'none',warnings:[]}),{enabled,idleMs:100,leaseMs:500,archiveGate:archiveFixture(db)})
 await ledger.start()
}
async function close(){await ledger.stop();for(const h of handles)await h.close();handles=[]}
async function until(f){for(let i=0;i<250;i++){if(await f())return;await wait(20)}throw Error('timeout')}
async function settle(){await until(async()=>!(await ledger.queue.backlog()).pending);await ledger.flush()}
try{
 await boot();assert.equal(await ledger.submit(event),'committed');await settle()
 unknown=true;blockCleanup=true;await assert.rejects(ledger.archive(),/closed/);assert.equal(lookup,2) // unknown-write reconciliation, then independent proof lookup
 assert.equal((await read(hot,'SELECT * FROM detail')).length,1);assert.equal((await read(cold,'SELECT * FROM detail')).length,1)
 const [a]=await read(hot,'SELECT * FROM archive');assert(a.proof)
 await commit(hot,[{sql:'UPDATE archive SET expires=?',params:[Date.now()+60000]}]);await close()
 blockCleanup=false;await boot();assert.equal(await ledger.archive(),0)
 assert.equal(await ledger.archive(Date.now()+61000),1)
 assert.equal((await read(hot,'SELECT * FROM detail')).length,0)
 const q=new Queries(ledger,async()=>({revision:'1',allows:()=>true,monitor:true,export:true}))
 assert.equal((await q.page({})).items.length,1);assert.equal((await q.summary({})).total.output,'5')
 await assert.rejects(commit(cold,[{sql:'DELETE FROM detail'}],a.proof),/conflict/)
 await close();await boot(true)
 await ledger.submit({...event,eventId:'evt2',revision:2,raw:{output:2},measures:{output:{value:2,quality:'reported'}}});await settle()
 await until(async()=>!!(await read(cold,'SELECT 1 FROM detail WHERE v=2')).length)
 assert.equal((await read(summary,`SELECT n FROM totals WHERE metric='output'`))[0].n,2)
 assert(claims>=2);assert.equal((await read(hot,'SELECT count(*) n FROM staging'))[0].n,0)
 console.log('injected unknown commit, cleanup failure, lease expiry, database reopen, duplicate proof, background archive and correction passed')
}finally{await close();assert.equal(leases,released)}
