import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import {Storage} from './core.ts'
import {Metrics} from './metrics.ts'
import {it} from './storage.fixture.ts'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {fileURLToPath} from 'node:url'
import {setTimeout as sleep} from 'node:timers/promises'

it('WAL recovery',async({root})=>{
 const child=spawn(process.execPath,[fileURLToPath(new URL('./wal.fixture.ts',import.meta.url)),root],{stdio:'inherit',windowsHide:true})
 const exited=once(child,'exit')
 try{
  const deadline=Date.now()+12000
  while(!fs.existsSync(path.join(root,'ack'))){
   assert(child.exitCode===null&&Date.now()<deadline,'missing WAL acknowledgement')
   await Promise.race([sleep(50),exited])
  }
  const contender=new Storage(root)
  try{await assert.rejects(contender.start(),/store unavailable/)}finally{await contender.close()}
 }finally{child.kill('SIGKILL');await exited}
 const metrics=new Metrics(128),db=new Storage(root,1,metrics)
 await db.start()
 const s=db.store('sessions')
  try{
   assert(metrics.pull().some(e=>e.name==='barrierMs'&&e.value>=0))
   assert.equal((await s.lookup('tail')).status,'committed')
   assert.deepEqual((await s.lookupBatch(['tail'])).items,[{id:'tail',status:'committed'}])
   console.log('killed NORMAL tail found after open barrier')
   assert.equal((await s.lookup('proof')).status,'committed')
   assert.equal((await s.read([{sql:'SELECT * FROM proof'}])).rows[0][0].k,1)
   const {FileStore}=await import('./files.ts')
   const empty=async()=>false
   const files=await FileStore.open(root,{references:{usage:empty,sessions:empty,global:empty}})
   assert.equal((await files.read(fs.readFileSync(path.join(root,'ack'),'utf8'),()=>{})).bytes,3)
   await files.close()
   console.log('FULL and file recovered')
  }finally{await db.close()}
},30000)
