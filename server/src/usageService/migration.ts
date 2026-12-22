// Not connected to the host; require offline writer exclusion and verified recovery before enabling migration.
import type {DatabaseSync} from 'node:sqlite'
import {setTimeout as wait} from 'node:timers/promises'
import {canonical,type UsageEvent} from './v1.ts'
import {digest,read,type Ledger} from './ledger.ts'

export function manifest(db:DatabaseSync){
 if(db.prepare('PRAGMA integrity_check').get()?.integrity_check!=='ok')throw Error('integrity')
 let hash='legacy-fixture:1',requests=0,snapshots=0
 for(const row of db.prepare('SELECT * FROM requests ORDER BY backend,id').iterate()){
  hash=digest(hash+canonical(row));requests++
 }
 for(const row of db.prepare('SELECT * FROM snapshots ORDER BY rowid').iterate()){
  hash=digest(hash+canonical(row));snapshots++
 }
 return {hash,requests,snapshots}
}
type Manifest=ReturnType<typeof manifest>
type Row={backend:string,id:string,at:number,session:string|null,account:string,account_kind:string,layer:string,input:number,read:number,create5m:number,create1h:number,output:number,reasoning:number,estimated:number,allocated:number}
export function translate(r:Row,revision:number):UsageEvent|string{
 // Only the fixture's main requests have independently confirmed execution identity.
 if(r.backend!=='claude'||r.layer!=='main'||r.session!=='fixture-session')return 'unverified-session'
 if(r.account!=='fixture-account'||r.account_kind!=='subscription')return 'unverified-account'
 const requestId='legacy:'+digest(canonical([r.backend,r.id]))
 const quality=r.estimated?(r.allocated?'allocated':'estimated'):'reported'
 const write=r.create5m+r.create1h
 const raw={input:r.input,read:r.read,create5m:r.create5m,create1h:r.create1h,output:r.output,reasoning:r.reasoning}
 const values={ordinary:r.input,input:r.input+r.read+write,miss:r.input+write,write,write5m:r.create5m,write1h:r.create1h,read:r.read,output:r.output,reasoning:r.reasoning}
 return {v:1,eventId:requestId+':'+revision,requestId,logicalId:requestId,attempt:1,revision,occurredAt:r.at,
  identity:'local',source:'fixture-legacy',grain:'request',status:'unknown',normalizer:'fixture:1',raw,
  execution:{machine:'fixture',node:'fixture',engine:r.backend,account:r.account,accountType:r.account_kind,session:r.session,purpose:r.layer},
  measures:Object.fromEntries(Object.entries(values).map(([k,value])=>[k,{value,quality}]))}
}
export async function drain(ledger:Ledger){
 const {hot}=ledger.db
 for(let i=0;i<500;i++){
  const q=await ledger.queue.backlog()
  if(q.dead||ledger.failure||(await read(hot,'SELECT 1 FROM issues LIMIT 1')).length)throw Error('ledger fault')
  if(!q.pending){
   await ledger.flush()
   if(!(await read(hot,'SELECT 1 FROM pending LIMIT 1')).length)return
  }
  await wait(10)
 }
 throw Error('drain timeout')
}

// One immutable image per epoch. Cursor and row fingerprints advance together only after drain.
export async function importImage(source:DatabaseSync,state:DatabaseSync,ledger:Ledger,proof:Manifest,epoch:number,interruptAfter?:number){
 if(canonical(manifest(source))!==canonical(proof))throw Error('backup mismatch')
 state.exec(`CREATE TABLE IF NOT EXISTS cursor(epoch INTEGER,hash TEXT,b TEXT,id TEXT,done INTEGER);
 CREATE TABLE IF NOT EXISTS seen(b TEXT,id TEXT,h TEXT,v INTEGER,review TEXT,PRIMARY KEY(b,id))`)
 const last=state.prepare('SELECT * FROM cursor').get()
 if(epoch!==(last?.epoch??0)){
  if(epoch!==Number(last?.epoch??0)+1||(last&&!last.done))throw Error('incomplete epoch')
  state.prepare('INSERT OR REPLACE INTO cursor(rowid,epoch,hash,b,id,done) VALUES(1,?,?,\'\',\'\',0)').run(epoch,proof.hash)
 }else if(last?.hash!==proof.hash)throw Error('image changed')
 const page=source.prepare('SELECT * FROM requests WHERE (backend,id)>(?,?) ORDER BY backend,id LIMIT 24')
 const find=state.prepare('SELECT * FROM seen WHERE b=? AND id=?')
 const save=state.prepare('INSERT OR REPLACE INTO seen VALUES(?,?,?,?,?)')
 let submitted=0,duplicates=0,unchanged=0
 for(;;){
  const cursor=state.prepare('SELECT b,id FROM cursor').get()!
  const rows=page.all(cursor.b,cursor.id) as Row[]
  if(!rows.length)break
  const updates=[]
  for(const r of rows){
   const old=find.get(r.backend,r.id),hash=digest(canonical(r))
   if(old?.h===hash){unchanged++;continue}
   const revision=Number(old?.v??0)+1,event=translate(r,revision)
   const review=typeof event==='string'?event:null
   if(old&&old.review!==review)throw Error('ownership changed')
   if(typeof event!=='string'){
    const result=await ledger.submit(event)
    if(result==='duplicate')duplicates++
    else if(result!=='committed')throw Error(result)
    if(++submitted===interruptAfter)throw Error('interrupted')
   }
   updates.push([r.backend,r.id,hash,revision,review])
  }
  await drain(ledger)
  state.exec('BEGIN IMMEDIATE')
  try{
   for(const update of updates)save.run(...update)
   const end=rows.at(-1)!
   state.prepare('UPDATE cursor SET b=?,id=?').run(end.backend,end.id)
   state.exec('COMMIT')
  }catch(error){state.exec('ROLLBACK');throw error}
 }
 if(state.prepare('SELECT count(*) n FROM seen').get()?.n!==proof.requests)throw Error('source deletion')
 state.exec('UPDATE cursor SET done=1')
 return {submitted,duplicates,unchanged}
}
