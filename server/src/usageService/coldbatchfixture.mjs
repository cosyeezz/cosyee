// 模拟，不是 Storage 实现，不能作为清热依据。
// SIMULATION ONLY. Not a Storage implementation and never evidence for removing hot rows.
// Atomicity and durability here come from this file's own SQLite database and its own
// receipt table; they say nothing about what a future Storage batch call would guarantee.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'

const sha=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function coldBatchFixture(file,options={}){
 assert.equal(globalThis.observationGuard,process.cwd())
 const db=new DatabaseSync(file)
 db.exec('PRAGMA journal_mode=WAL');db.exec('PRAGMA synchronous=FULL')
 db.exec('CREATE TABLE IF NOT EXISTS sim_batch_receipts(id TEXT PRIMARY KEY,digest TEXT NOT NULL,state TEXT NOT NULL) WITHOUT ROWID')
 const state={limitBytes:Infinity,dropWrites:false,loseReply:false,failLookups:0,hideIds:new Set(),closed:false,
  writeCalls:0,executed:0,limitRejects:0,lookupCalls:0,settledCalls:0,schemaWrites:0,reads:0,itemsSubmitted:0,lastItems:null,lastLookupIds:null,...options}
 const hooks={afterCommit:null}
 let waiters=[]
 const run=steps=>steps.map(({sql,params=[],expect})=>{
  const rows=db.prepare(sql).all(...params)
  if(expect!==undefined&&db.prepare('SELECT changes() n').get().n!==expect)throw Error('conflict')
  return rows
 })
 function transaction(work){
  db.exec('BEGIN IMMEDIATE')
  try{const value=work();db.exec('COMMIT');return value}
  catch(error){db.exec('ROLLBACK');throw error}
 }
 const failed=error=>error.message==='conflict'?'conflict':'rolledBack'
 // Just enough of a store for schema creation, seeding and the verify read.
 const store={
  async write(steps,{durability}){
   assert.equal(durability,'full');state.schemaWrites++
   try{return {status:'committed',rows:transaction(()=>run(steps))}}catch(error){return {status:failed(error),rows:[]}}
  },
  async read(steps){state.reads++;return {status:'committed',rows:run(steps)}},
  async lookup(){throw Error('single lookup is not part of the simulation')},
  async transaction(){throw Error('transaction is not part of the simulation')}
 }
 const port={
  async writeBatch(entries,{durability}){
   assert.equal(durability,'full');state.writeCalls++;state.itemsSubmitted+=entries.length
   const items=entries.map(({id})=>({id,status:'notRun'})),reply=status=>{state.lastItems=items;return {status,items}}
   if(Buffer.byteLength(JSON.stringify(entries))>state.limitBytes){state.limitRejects++;return reply('limit')}
   if(state.dropWrites)return {status:'unknown'}
   const undo=status=>{for(const item of items)if(item.status!=='conflict')item.status='notRun';return reply(status)}
   let at=0
   try{
    transaction(()=>{
     for(;at<entries.length;at++){
      const {id,steps}=entries[at],digest=sha([id,steps,durability])
      const seen=db.prepare('SELECT digest FROM sim_batch_receipts WHERE id=?').get(id)
      if(seen&&seen.digest!==digest)throw Error('conflict')
      if(!seen){run(steps);db.prepare("INSERT INTO sim_batch_receipts VALUES(?,?,'committed')").run(id,digest)}
      items[at].status=seen?'duplicate':'committed'
     }
    })
   }catch(error){
    const status=failed(error);if(status==='conflict')items[at].status='conflict'
    return undo(status)
   }
   state.executed++;await hooks.afterCommit?.()
   if(state.loseReply){state.lastItems=items;return {status:'unknown'}}
   return reply(items.every(x=>x.status==='duplicate')?'duplicate':'committed')
  },
  async lookupBatch(ids){
   state.lookupCalls++;state.lastLookupIds=[...ids]
   if(state.failLookups>0){state.failLookups--;return {status:'failed',rows:[]}}
   const find=db.prepare('SELECT state FROM sim_batch_receipts WHERE id=?')
   const rows=ids.map(id=>!state.hideIds.has(id)&&find.get(id)?.state==='committed'?'committed':'unknown')
   return {status:'ok',rows,...(state.closed?{closed:true}:{})}
  },
  settled(){state.settledCalls++;return new Promise(resolve=>waiters.push(resolve))}
 }
 return {store,port,state,hooks,
  notify(){const wake=waiters;waiters=[];for(const resolve of wake)resolve();return wake.length},
  count(sql,...params){return db.prepare(sql).get(...params).n},
  close(){db.close()}}
}
