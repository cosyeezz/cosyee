import assert from 'node:assert/strict'
import { join } from 'node:path'
import { rename, writeFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { Storage } from './core.ts'
import { ArchivePump, initializeArchive, stageArchive, commitWithArchive, type ArchiveRef, type ArchivePhase } from './archive.ts'
import { Partitions, requireCommit } from './partitions.ts'

// Offline protocol fixture, not Usage billing SQL or a cross-library pagination implementation.
export async function archiveTest(root:string,mode:string,cut:string){
 const dir=join(root,cut||'fixture')
 let onPhase:(phase:ArchivePhase)=>void=()=>{}
 const db=new Storage(dir)
 await db.start()
 class InjectPool extends Partitions{
  override copy<T>(key:string,op:string,run:(s:import('./core.ts').Store)=>Promise<T>,blocked:()=>T){
   return super.copy(key,op,async s=>{
    const write=s.write.bind(s)
    s.write=async(steps,opts)=>{
     if(opts.id===op&&failFull){failFull=false;await writeFile(join(dir,'cold','fail-next'),'13')}
     const result=await write(steps,opts)
     if(opts.id===op&&result.status==='committed')onPhase('copied')
     return result
    }
    try{return await run(s)}finally{s.write=write}
   },blocked)
  }
 }
 const source=db.store('usage'), pool=new InjectPool(join(dir,'cold'),db.store('global'),1)
 const write=source.write.bind(source)
 source.write=async(steps,opts)=>{
  const result=await write(steps,opts)
  if(result.status==='committed'){
   if(opts.id.startsWith('archive:proof:'))onPhase('proved')
   if(opts.id.startsWith('archive:clean:'))onPhase('cleaned')
  }
  return result
 }
 const ref={key:'request',revision:1,digest:'old',partition:'m202601'}
 const corrected={...ref,revision:2,digest:'new'}
 const alerts:string[]=[]
 const stage=async(r:ArchiveRef)=>commitWithArchive(source,[
  {sql:'INSERT INTO heads VALUES(?,?) ON CONFLICT(k) DO UPDATE SET rev=excluded.rev WHERE rev<excluded.rev',params:[r.key,r.revision],expect:1},
  {sql:'INSERT INTO hot VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET rev=excluded.rev,digest=excluded.digest WHERE rev<excluded.rev',params:[r.key,r.revision,r.digest],expect:1}
 ],r,0,`hot:${r.revision}`)
 const hot=async()=>requireCommit(await source.read([{sql:'SELECT * FROM hot'}]))[0]
 let failFull=false,wrong=false,correct=false
 const pump=new ArchivePump(source,pool,{
  alert(_,reason){alerts.push(reason)},
  async plan(r){
   const args=[r.key,r.revision,r.digest]
   if(correct){correct=false;requireCommit(await stage(corrected))}
   else if(requireCommit(await source.read([{sql:'SELECT rev FROM heads WHERE k=?',params:[r.key]}]))[0][0]?.rev>r.revision)return {superseded:{sql:'UPDATE heads SET rev=rev WHERE k=? AND rev>?',params:[r.key,r.revision]}}
   return {write:[{sql:'CREATE TABLE IF NOT EXISTS cold(k TEXT,rev INTEGER,digest TEXT,PRIMARY KEY(k,rev))'},
    {sql:'INSERT INTO cold VALUES(?,?,?)',params:args,expect:1}],
    verify:{sql:'SELECT k,rev,digest FROM cold WHERE k=? AND rev=?',params:[r.key,wrong?0:r.revision]},
    checkBody:row=>{
     if(row.digest!==r.digest)return false
     onPhase('verified');return true
    },
    authorize:{sql:'UPDATE heads SET rev=rev WHERE k=? AND rev=?',params:[r.key,r.revision]},
    remove:{sql:'DELETE FROM hot WHERE k=? AND rev=? AND digest=?',params:args}}
  }
 })
 try{
  await pool.start();await initializeArchive(source)
  requireCommit(await source.write([{sql:'CREATE TABLE hot(k TEXT PRIMARY KEY,rev INTEGER,digest TEXT)'},{sql:'CREATE TABLE heads(k TEXT PRIMARY KEY,rev INTEGER)'}],{id:'hot:schema'}))
  if(mode!=='archiveRecover'){
   requireCommit(await stage(ref));assert.equal((await stage(ref)).status,'duplicate')
   assert.equal((await source.write([stageArchive({...ref,digest:'changed'},0)],{id:'conflict'})).status,'conflict')
  }
  if(mode==='archiveCrash'){
   if(cut==='staged')process.exit(77)
   onPhase=phase=>{if(phase===cut)process.exit(77)}
   await pump.tick();assert.fail('crash point not reached')
  }
  if(mode==='archiveRecover'){
   const end=Date.now()+36000
   while((await pump.status()).pending&&Date.now()<end){
    await pump.tick();if((await pump.status()).pending)await sleep(250)
   }
   assert.equal((await pump.status()).pending,0)
   assert.equal((await hot()).length,0)
   const rows=await pool.use(ref.partition,async s=>requireCommit(await s.read([{sql:'SELECT * FROM cold'}]))[0])
   assert.deepEqual(rows,[{k:'request',rev:1,digest:'old'}])
   assert.equal(requireCommit(await source.read([{sql:'SELECT * FROM storage_archive_proof'}]))[0].length,1)
   console.log('recovered',cut);return
  }
  await assert.rejects(pool.use('../bad',async()=>{}))
  await assert.rejects(pool.use('absent',async()=>{}))
  await pool.use(ref.partition,async s=>{
   await pool.use(ref.partition,async other=>assert.equal(s,other))
   await assert.rejects(pool.use('another',async()=>{},true),/overloaded/)
  },true)
  failFull=true
  assert.equal((await pump.tick()).failed,1)
  assert.match(alerts[0],/:13$/);assert.equal((await hot()).length,1)
  await sleep(300)
  const cancel=new AbortController()
  onPhase=phase=>{if(phase==='verified')cancel.abort()}
  assert.equal((await pump.tick(cancel.signal)).failed,0)
  onPhase=()=>{}
  assert.equal(alerts.length,1);assert.equal((await hot()).length,1)
  wrong=true
  assert.equal((await pump.tick()).failed,1)
  assert.equal((await hot()).length,1);assert.equal(alerts[1],'cold verification mismatch')
  await sleep(550);wrong=false;correct=true
  assert.equal((await pump.tick()).failed,1)
  assert.equal((await hot())[0].rev,2)
  await sleep(1100)
  for(let n=0;n<4&&(await pump.status()).pending;n++)await pump.tick()
  assert.equal((await pump.status()).pending,0);assert.equal((await hot()).length,0)
  await pool.use('m202602',async()=>{},true)
  assert.equal((await pool.list()).length,2)
  await pool.use(ref.partition,async s=>{
   const rows=requireCommit(await s.read([{sql:'SELECT rev FROM cold ORDER BY rev'}]))[0]
   assert.deepEqual(rows,[{rev:1},{rev:2}])
  })
  const file=join(dir,'cold','part-m202602.db')
  await rename(file,file+'.offline')
  await assert.rejects(pool.use('m202602',async()=>{},true),/missing/)
  console.log('archive fixture passed',alerts)
 }finally{await pool.close();await db.close()}
}
