import assert from 'node:assert/strict'
import {join} from 'node:path'
import type {Storage,Step} from './core.ts'
import {Partitions,requireCommit} from './partitions.ts'
import {ArchivePump,initializeArchive,stageArchive} from './archive.ts'

// Fixed fixture for isolating archive cost; no billing semantics or live providers.
export async function archiveLoad(storage:Storage,dir:string){
 const hot=storage.store('usage'),pool=new Partitions(join(dir,'cold'),storage.store('global'),2)
 const months=['m202601','m202602']
 const total=128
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
  return {archive,close:()=>pool.close(),async exportPage(n:number){
   const rows=requireCommit(await hot.read([{sql:'SELECT id,tenant,units FROM meter WHERE id>? ORDER BY id LIMIT 128',params:[(n*128)%9000000]}],{priority:3}))[0]
   assert.equal(rows.length,128);assert.ok(JSON.stringify(rows).length>128)
  },async drain(){
   const pending=(await pump.status()).pending,start=performance.now()
   let left=pending
   while(left>0){const n=await archive();assert.ok(n>0&&performance.now()-start<60000);left-=n}
   const drainMs=performance.now()-start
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
   return {pending,drainMs,verified:seen.size}
  }}
 }catch(error){await pool.close();throw error}
}
