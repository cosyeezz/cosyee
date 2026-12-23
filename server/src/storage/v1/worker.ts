import {parentPort, workerData} from 'node:worker_threads'
import {DatabaseSync,backup} from 'node:sqlite'
import {serialize,deserialize} from 'node:v8'
import {lstatSync,renameSync,unlinkSync,linkSync,openSync,closeSync,fsyncSync,fstatSync,writeSync} from 'node:fs'
import {randomUUID,createHash,hash} from 'node:crypto'
import type {Step} from './core.ts'
const {file,reader,reserve=0}=workerData
if(process.env.TEST_CANDIDATE_SNAPSHOT && (globalThis as any).storageGuard!==process.env.TEMP)throw Error('missing guard')
const port=parentPort!
const lock=reader?null:new DatabaseSync(file+'.owner')
lock?.exec('BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS owner(x)')
// Hold the owner lock across the barrier. Only a fresh open may have no WAL.
function flushWal(opening=false){
 const start=performance.now()
 let fd:number
 try{fd=openSync(file+'-wal','r+')}
 catch(e:any){if(opening&&e.code==='ENOENT')return;throw e}
 try{fsyncSync(fd)}finally{closeSync(fd)}
 return performance.now()-start
}
const barrierMs=reader?undefined:flushWal(true)
const db=new DatabaseSync(file,{readOnly:reader})
db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=50; PRAGMA temp_store=MEMORY')
if(reader) db.exec('PRAGMA query_only=ON')
else db.exec('PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE IF NOT EXISTS _storage_ops(id TEXT PRIMARY KEY,digest TEXT NOT NULL,result BLOB NOT NULL)')
// Keep the active index pages of a high-volume writer resident across bursts.
if(!reader&&reserve>0)db.exec('PRAGMA cache_size=-16384')
// Digests of long texts can be computed here instead of on the caller's thread.
if(!reader)db.function('sha256_hex',{deterministic:true},(text:any)=>hash('sha256',text as string,'hex'))
// This cache is local to one connection. Never retain unbounded generated SQL.
const prepared=new Map<string,ReturnType<DatabaseSync['prepare']>>()
function prepare(sql:string){
 if(sql.length>8192)return db.prepare(sql)
 let stmt=prepared.get(sql)
 if(!stmt){
  stmt=db.prepare(sql)
  if(prepared.size>=128)prepared.delete(prepared.keys().next().value!)
  prepared.set(sql,stmt)
 }
 return stmt
}
port.postMessage({ready:true,barrierMs})
// A growing WAL makes every FULL commit also flush file metadata. Append zeros once so commits overwrite
// allocated space instead. Recovery stops at the first zero frame. Only this thread writes the WAL, and
// only bytes past the current end are touched. Any failure just leaves the WAL growing as before.
function reserveWal(bytes:number){
 let fd:number
 try{fd=openSync(file+'-wal','r+')}catch{return}
 try{
  const zeros=Buffer.alloc(1<<20)
  for(let at=fstatSync(fd).size;at<bytes;)at+=writeSync(fd,zeros,0,Math.min(zeros.length,bytes-at),at)
  fsyncSync(fd)
 }catch{}finally{closeSync(fd)}
}
if(!reader&&reserve>0)reserveWal(reserve)
function execute(steps:Step[],deadline:number,cancel:Int32Array,depth=0,budget={bytes:0}):any[][]{
 if(depth>8)throw Error('limit')
 const rows:any[][]=[]
 
 function check(){
  if(Atomics.load(cancel,0)) throw Error('cancelled')
  if(Date.now()>deadline) throw Error('timeout')
 }
 for(const step of steps){
  check()
  if(step.group){
   const {mode,steps,onError}=step.group
   if(!['join','savepoint'].includes(mode)||reader)throw Error('restricted')
   if(mode==='savepoint')db.exec('SAVEPOINT nested')
   try{
    rows.push([{status:'committed',rows:execute(steps,deadline,cancel,depth+1,budget)}])
    if(mode==='savepoint')db.exec('RELEASE nested')
   }catch(err:any){
    if(mode==='savepoint')db.exec('ROLLBACK TO nested; RELEASE nested')
    if(onError!=='continue'||err.message!=='conflict')throw err
    rows.push([{status:'conflict'}])
   }
   continue
  }
  if(!/^\s*(SELECT|WITH|INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|EXPLAIN)\b/i.test(step.sql)||/;\s*\S|\b_storage_ops\b/i.test(step.sql))throw Error('restricted')
  const stmt=prepare(step.sql)
  if(/^\s*(?:UPDATE|INSERT|DELETE|REPLACE)\b/i.test(step.sql)&&! /\bRETURNING\b/i.test(step.sql)){
   const {changes}=stmt.run(...step.params??[])
   if(step.expect!==undefined&&Number(changes)!==step.expect)throw Error('conflict')
   rows.push([])
   continue
  }
  const values=[]
  for(const row of stmt.iterate(...step.params??[])){
   if(!(values.length%32))check()
   budget.bytes+=32
   for(const k in row){
    const v=row[k]
    budget.bytes+=k.length*2+(typeof v==='string'?v.length*2:v instanceof Uint8Array?v.byteLength:16)
   }
   if(budget.bytes>4194304||values.length>=10000) throw Error('limit')
   values.push(row)
  }
  if(step.expect!==undefined&&prepare('SELECT changes() AS n').get()?.n!==step.expect)throw Error('conflict')
  rows.push(values)
 }
 check()
 return rows
}
function canonical(step:Step):unknown{
 if(step.group)return [step.group.mode,step.group.onError??null,step.group.steps.map(canonical)]
 return [step.sql,step.expect??null,(step.params??[]).map(v=>
   typeof v==='bigint'?['int',String(v)]:v instanceof Uint8Array?['bytes',Buffer.from(v).toString('base64')]:v)]
}
function perform(m:any,budget?:{bytes:number}){
 const digest=reader?'':createHash('sha256').update(JSON.stringify([m.steps.map(canonical),m.durability??'full'])).digest('hex')
 const previous=reader?null:prepare('SELECT digest,result FROM _storage_ops WHERE id=?').get(m.id)
 if(previous)return (previous.digest===digest||previous.digest===createHash('sha256').update(serialize([m.steps,m.durability??'full'])).digest('hex'))?{status:'duplicate',rows:deserialize(previous.result as Uint8Array)}:{status:'conflict',rows:[]}
 const rows=execute(m.steps,m.deadline,new Int32Array(m.cancel),0,budget)
 if(!reader)prepare('INSERT INTO _storage_ops VALUES(?,?,?)').run(m.id,digest,serialize(rows))
 return {status:'committed',rows}
}
let lastPublished:{path:string,ino:bigint,dev:bigint}|undefined
async function publishBackup(path:string,deadline:number){
 if(process.env.TEST_CANDIDATE_SNAPSHOT)(globalThis as any).checkStoragePath(path)
 const tmp=path+'.'+randomUUID()+'.part'
 if(process.env.TEST_CANDIDATE_SNAPSHOT)(globalThis as any).checkStoragePath(tmp)
 closeSync(openSync(tmp,'wx',0o600))
 let moved=false
 try{
  await backup(db,tmp,{rate:512,progress:()=>{
   if(Date.now()>deadline)throw Error('timeout')
  }})
  if(Date.now()>deadline)throw Error('timeout')
  const {dev,ino}=lstatSync(tmp,{bigint:true})
  const previous=lstatSync(path,{bigint:true,throwIfNoEntry:false})
  if(previous){
   if(!previous.isFile()||previous.nlink!==1n||lastPublished?.path!==path||
      previous.ino!==lastPublished.ino||previous.dev!==lastPublished.dev)throw Error('unowned target')
   renameSync(tmp,path)
   moved=true
  }else linkSync(tmp,path)
  lastPublished={path,dev,ino}
 }finally{if(!moved)unlinkSync(tmp)}
}
let commits=0
port.on('message',async m=>{
 const entered=performance.now();let commit=0,commitStart=0
 let begun=false,committing=false
 const full=!reader&&m.durability!=='normal'
 let out:any,failed:number|undefined,stored=false
 try{
  if(m.kind==='close'){
   db.close();lock?.close();port.postMessage({status:'committed'});port.close();return
  }
  if(m.kind==='backup'){
   // Pin the read snapshot so an active writer cannot force endless restarts.
   db.exec('BEGIN')
   try{
    db.exec('SELECT count(*) FROM sqlite_master')
    await publishBackup(m.path,m.deadline)
   }finally{db.exec('ROLLBACK')}
  }
  else if(m.kind==='checkpoint'){
   db.exec('PRAGMA wal_checkpoint(PASSIVE)')
  }
  else if(m.kind==='reclaim'){
   const free=()=>Number(prepare('PRAGMA freelist_count').get()?.freelist_count)
   const before=free()
   if(before>0)db.exec('PRAGMA incremental_vacuum(32)')
   out={rows:[[{before,after:free()}]]}
  }
  else if(m.kind==='lookup'){
   const entry=prepare('SELECT result FROM _storage_ops WHERE id=?').get(m.id)
   // Receipts have no durability column. Cover even legacy NORMAL commits.
   out=entry?{status:'committed',barrierMs:flushWal(),rows:deserialize(entry.result as Uint8Array)}:{status:'unknown'}
  }
  else if(m.kind==='lookupBatch'){
   // One statement, so a concurrent batch is seen completely or not at all.
   const rows=prepare('SELECT id FROM _storage_ops WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(m.ids))
   out={found:rows.map(r=>r.id),barrierMs:!reader&&rows.length?flushWal():undefined}
  }else{
   if(full)db.exec('PRAGMA synchronous=FULL')
   db.exec(reader?'BEGIN':'BEGIN IMMEDIATE');begun=true
   if(m.kind==='writeBatch'){
    const budget={bytes:0},items:any[]=[]
    for(const [i,{id,steps}] of m.items.entries()){
     try{
      const r=perform({id,steps,deadline:m.deadline,cancel:m.cancel},budget)
      if(r.status==='conflict')throw Error('conflict')
      items.push(r)
     }catch(e:any){
      if(!['cancelled','timeout'].includes(e.message))failed=i
      throw e
     }
    }
    out={status:'committed',items}
   }
   else if(m.batch?.length===1)out=perform(m.batch[0])
   else if(m.batch){
    out={status:'committed',batch:m.batch.map((op:any)=>{
     db.exec('SAVEPOINT member')
     try{
      const r=perform(op)
      db.exec('RELEASE member')
      return r
     }catch(e:any){
      db.exec('ROLLBACK TO member; RELEASE member')
      return {status:['timeout','cancelled','conflict','limit','restricted'].includes(e.message)?e.message:'rolledBack',rows:[],code:e.errcode}
     }
    })}
   }else out=perform(m)
   committing=true;commitStart=performance.now();db.exec('COMMIT');commit=performance.now()-commitStart;begun=false
   if(m.timing)stored=full&&(out.items??out.batch??[out]).some((r:any)=>r.status==='committed')
   if(!reader)commits++
  }
 }catch(e:any){
  
  if(begun)db.exec('ROLLBACK')
  out={status:committing?'unknown':['conflict','cancelled','timeout','limit','restricted'].includes(e.message)?e.message:'rolledBack',code:e.errcode,...(failed!==undefined&&{failed})}
 }finally{
  if(full&&(m.kind==='write'||m.kind==='writeBatch'))db.exec('PRAGMA synchronous=NORMAL')
 }
 if(m.timing)out={...out,timing:{execMs:(commitStart||performance.now())-entered,commitMs:commit,fullCommits:+stored}}
 port.postMessage({rows:[],...out,status:out?.status??'committed'})
 // The commit is already durable; its caller need not wait for page copying.
 // Smaller slices reduce stalls and growth beyond the reserved WAL. A busy
 // or failed passive checkpoint leaves the WAL intact until the next attempt.
 if(commits>=(reserve>0?96:256)){commits=0;try{db.exec('PRAGMA wal_checkpoint(PASSIVE)')}catch{}}
})
