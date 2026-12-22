import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {fileURLToPath} from 'node:url'
import {setTimeout as sleep} from 'node:timers/promises'
import {Storage} from './core.ts'
import {it} from './storage.fixture.ts'

const reserved=2<<20
const open=async(root:string)=>{const db=new Storage(root,1,undefined,{usage:reserved});await db.start();return db}
const rows=async(db:Storage)=>(await db.store('usage').read([{sql:'SELECT k,length(body) n FROM r ORDER BY k'}])).rows[0]
const expected=(n:number)=>Array.from({length:n},(_,k)=>({k,n:20000}))

it('预留的写入日志：强杀后已确认的写入都在，写满后继续增长',async({root})=>{
 const wal=path.join(root,'usage.db-wal')
 // The second and third runs recover a WAL that still ends in zeros, then outgrow the reservation.
 for(const from of [0,20,40]){
  const child=spawn(process.execPath,[fileURLToPath(new URL('./reserve.fixture.ts',import.meta.url)),root,String(from)],{stdio:'inherit',windowsHide:true})
  const exited=once(child,'exit')
  try{
   const deadline=Date.now()+12000
   while(!fs.existsSync(path.join(root,'ack'+from))){
    assert(child.exitCode===null&&Date.now()<deadline,'missing acknowledgement')
    await Promise.race([sleep(20),exited])
   }
  }finally{child.kill('SIGKILL');await exited}
  assert(fs.statSync(wal).size>=reserved)
 }
 for(let round=0;round<2;round++){
  const db=await open(root)
  try{
   assert.deepEqual(await rows(db),expected(60+round*150))
   assert.deepEqual((await db.store('usage').read([{sql:"SELECT * FROM pragma_integrity_check"}])).rows[0],[{integrity_check:'ok'}])
   if(!round)for(let k=60;k<210;k++)assert.equal((await db.store('usage').write([{sql:'INSERT INTO r VALUES(?,?)',params:[k,'x'.repeat(20000)]}],{id:'row'+k})).status,'committed')
   if(!round)assert(fs.statSync(wal).size>reserved)
  }finally{await db.close()}
  assert.equal(fs.existsSync(wal),false)
 }
},40000)

it('不要求预留的库不占额外空间',async({root})=>{
 const db=await open(root)
 try{
  assert.equal((await db.store('usage').read([{sql:'SELECT 1'}])).status,'committed')
  await db.store('usage').write([{sql:'CREATE TABLE t(v)'}],{id:'t'})
  assert.equal(fs.statSync(path.join(root,'usage.db-wal')).size,reserved)
  assert(fs.statSync(path.join(root,'sessions.db-wal')).size<65536)
 }finally{await db.close()}
},20000)
