import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {type DataStore,type Step} from './core.ts'
import {type ArchiveRef,type Partitions,archiveOperationId,tierPorts,stageArchive,fencedCopy} from './tier.ts'
import {requireCommit} from './partitions.ts'

export async function conditions(source:DataStore,pool:Partitions){
 const hash=(s:string)=>createHash('sha256').update(s).digest('hex')
 const ref:ArchiveRef={key:'accounting',revision:2,digest:hash('correct'),partition:'m202604'}
 const args=[ref.key,ref.revision,ref.digest]
 const when={sql:'SELECT 1 FROM head WHERE k=? AND rev=? AND digest=? AND expired=0',params:args}
 const write=async(id:string,...steps:Step[])=>requireCommit(await source.write(steps,{id,durability:'full'}))
 const read=async(sql:string)=>requireCommit(await source.read([{sql}]))[0]
 await write('setup',{sql:'CREATE TABLE head(k TEXT PRIMARY KEY,rev INTEGER,digest TEXT,expired INTEGER,location TEXT,pending INTEGER)'},
  {sql:'CREATE TABLE authority(id INTEGER PRIMARY KEY,epoch INTEGER,allowed INTEGER)'},{sql:'INSERT INTO authority VALUES(1,1,1)'},
  {sql:'CREATE TABLE detail(k TEXT PRIMARY KEY,rev INTEGER,digest TEXT)'},stageArchive(ref,0,when))
 assert.equal((await read('SELECT * FROM storage_archive')).length,0)
 const put={sql:'INSERT INTO cold VALUES(?,?,?,?)',params:[...args,'correct'],expect:1}
 const verify={sql:'SELECT k,rev,digest,body FROM cold WHERE k=? AND rev=?',params:args.slice(0,2)}
 const expire={sql:'UPDATE head SET expired=expired WHERE k=? AND rev=? AND digest=? AND expired=1',params:args}
 const coldDelete={sql:'DELETE FROM cold WHERE k=? AND rev=? AND digest=?',params:args}
 const alerts:string[]=[]
 let expired=false,wrong=true,epoch=1
 let disrupt:(()=>Promise<unknown>)|undefined
 const ports=tierPorts(source,pool,{
  alert(_,msg){alerts.push(msg)},
  async plan(r){
   if(expired){
    const params=[r.key,r.revision,r.digest]
    return {expired:{...expire,params},coldDelete:{...coldDelete,params}}
   }
   let checks=0
   return {write:fencedCopy(r,[put]),verify,authorize:{sql:'UPDATE authority SET epoch=epoch WHERE id=1 AND epoch=? AND allowed=1',params:[epoch]},
    async checkBody(row){
     if(++checks===2&&disrupt)await disrupt()
     return hash(String(row.body))===r.digest
    },
    remove:[{sql:"UPDATE head SET location='cold' WHERE k=? AND rev=? AND digest=? AND expired=0 AND pending=0",params:args},
     {sql:'DELETE FROM detail WHERE k=? AND rev=? AND digest=?',params:wrong?[ref.key,1,ref.digest]:args}]}
  }
 })
 const cold=async(id:string,step:Step)=>pool.use(ref.partition,async db=>requireCommit(await db.write([step],{id,durability:'full'})),true)
 await cold('schema',{sql:'CREATE TABLE cold(k TEXT,rev INTEGER,digest TEXT,body TEXT,PRIMARY KEY(k,rev))'})
 await write('stage',{sql:"INSERT INTO head VALUES(?,?,?,0,'hot',0)",params:args},{sql:'INSERT INTO detail VALUES(?,?,?)',params:args},stageArchive(ref,0,when))
 await write('same',stageArchive(ref,0,when))
 const collision=await source.write([{sql:'UPDATE head SET pending=1'},stageArchive({...ref,digest:'other'},0,when)],{id:'collision',durability:'full'})
 assert.ok(['conflict','rolledBack'].includes(collision.status),collision.status)
 assert.equal((await read('SELECT pending FROM head'))[0].pending,0)
 assert.equal((await ports.receipts.commit(ref,fencedCopy(ref,[put]))).status,'committed')
 await cold('damage',{sql:"UPDATE cold SET body='changed'"})
 assert.equal((await ports.tasks.tick()).failed,1)
 assert.equal(alerts[0],'cold verification mismatch')
 assert.equal((await read('SELECT * FROM storage_archive_proof')).length,0)
 await cold('repair',{sql:"UPDATE cold SET body='correct'"});await sleep(300)
 assert.equal((await ports.tasks.tick()).failed,1)
 assert.equal((await read('SELECT location FROM head'))[0].location,'hot')
 assert.equal((await read('SELECT * FROM detail')).length,1)
 assert.equal((await read('SELECT * FROM storage_archive_proof')).length,1)
 wrong=false;await sleep(550)
 const retry=async(id:string,change:()=>Promise<unknown>)=>{
  disrupt=change
  assert.equal((await ports.tasks.tick()).failed,1,id)
  disrupt=undefined
  assert.equal((await read('SELECT location FROM head'))[0].location,'hot')
  assert.equal((await read('SELECT * FROM detail')).length,1)
  assert.equal((await ports.tasks.status()).pending,1)
  await write('due:'+id,{sql:'UPDATE storage_archive SET due=0'})
 }
 await retry('revoked',()=>write('revoke',{sql:'UPDATE authority SET allowed=0,epoch=2'}))
 await write('regrant',{sql:'UPDATE authority SET allowed=1,epoch=3'})
 epoch=3
 await retry('expired holder',()=>write('elapsed',{sql:'UPDATE storage_archive SET expires=0'}))
 await retry('new holder',()=>write('replace',{sql:"UPDATE storage_archive SET claim='replacement',expires=0"}))
 assert.equal((await read('SELECT claim FROM storage_archive'))[0].claim,'replacement')
 const generation=await pool.use(ref.partition,async db=>(await pool.instance(ref.partition,db)).generation)
 await retry('changed generation',()=>cold('replace-generation',{sql:"UPDATE storage_partition_generation SET generation='replacement'"}))
 await cold('reset-generation',{sql:'UPDATE storage_partition_generation SET generation=?',params:[generation]})
 assert.equal((await ports.tasks.tick()).completed,1)
 console.log('revoked authority, expired and replaced holder, generation drift retained hot OK')
 assert.equal((await read('SELECT location FROM head'))[0].location,'cold')
 assert.equal((await read('SELECT * FROM detail')).length,0)
 expired=true
 const late={...ref,key:'late'}
 await write('expire',{sql:'UPDATE head SET expired=1'},stageArchive(ref,0),stageArchive(late,0,when))
 assert.equal((await ports.tasks.status()).pending,1)
 assert.equal((await ports.tasks.tick()).completed,1)
 const count=()=>pool.use(ref.partition,async db=>requireCommit(await db.read([{sql:'SELECT * FROM cold'}]))[0].length)
 assert.equal(await count(),0)
 // Catalog expiry takes precedence even over an existing historical receipt.
 assert.equal((await ports.receipts.commit(ref,fencedCopy(ref,[put]))).status,'conflict')
 const blocked=await pool.use(ref.partition,db=>db.write(fencedCopy(ref,[put]),{id:'late-operation',durability:'full'}))
 assert.equal(blocked.status,'conflict');assert.equal(await count(),0)
 const lateArgs=[late.key,late.revision,late.digest]
 await write('before-late',{sql:"INSERT INTO head VALUES(?,?,?,1,'hot',0)",params:lateArgs},stageArchive(late,0))
 assert.equal((await ports.tasks.tick()).completed,1)
 await pool.recover(late.partition)
 const lateWrite=fencedCopy(late,[{...put,params:[...lateArgs,'correct']}])
 assert.equal((await ports.receipts.commit(late,lateWrite)).status,'conflict')
 assert.equal(await count(),0)
 // Pause an admitted copy after both catalog checks. Expiry must fence it in cold.
 const race={...ref,key:'racing'}
 const raceArgs=[race.key,race.revision,race.digest]
 await write('racing',{sql:"INSERT INTO head VALUES(?,?,?,1,'hot',0)",params:raceArgs},stageArchive(race,0))
 let resume!:()=>void,admitted!:()=>void
 const gate=new Promise<void>(resolve=>{resume=resolve})
 const entered=new Promise<void>(resolve=>{admitted=resolve})
 const delayed=pool.copy(race.partition,archiveOperationId(race),async db=>{
  admitted();await gate
  return (await db.write(fencedCopy(race,[{...put,params:[...raceArgs,'correct']}]),{id:archiveOperationId(race),durability:'full'})).status
 },()=>{throw Error('unexpected early rejection')})
 await Promise.race([entered,delayed])
 try{assert.equal((await ports.tasks.tick()).completed,1)}finally{resume()}
 assert.equal(await delayed,'conflict');assert.equal(await count(),0)
 const absent={...ref,key:'never',partition:'m202605'}
 await write('expire-absent',{sql:"INSERT INTO head VALUES(?,?,?,1,'hot',0)",params:[absent.key,absent.revision,absent.digest]},stageArchive(absent,0))
 assert.equal((await ports.tasks.tick()).completed,1)
 assert.equal((await ports.tasks.status()).pending,0)
 assert.equal((await ports.receipts.commit(absent,fencedCopy(absent,[put]))).status,'conflict')
 assert.ok(!(await pool.list()).some(x=>x.k===absent.partition))
 console.log('conditional stage, collision rollback, body mismatch, atomic cleanup, expiry fence OK')
 return absent
}
