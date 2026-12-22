import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readdir,rename} from 'node:fs/promises'
import {it} from './storage.fixture.ts'
import {Storage} from './core.ts'
import {fencedCopy,tierPorts,Partitions,initializeArchive} from './tier.ts'
import {conditions} from './conditions.fixture.ts'

it('archive conditions',async({root,db})=>{
 const source=db.store('usage')
 const pool=new Partitions(join(root,'cold'),db.store('global'),1)
 try{
  await pool.start();await initializeArchive(source)
  const absent=await conditions(source,pool)
  const revisit=new Partitions(join(root,'cold'),db.store('global'),1)
  await revisit.start()
  try{
   const reopened=tierPorts(source,revisit,{async plan(){throw Error('unexpected')},alert(){}})
   const save=(key:string,revision:number)=>{
    const r={...absent,key,revision}
    return reopened.receipts.commit(r,fencedCopy(r,[{sql:'CREATE TABLE IF NOT EXISTS items(k TEXT,rev INTEGER)'},{sql:'INSERT INTO items VALUES(?,?)',params:[key,revision]}]))
   }
   assert.equal((await save(absent.key,absent.revision)).status,'conflict')
   assert.ok(!(await readdir(join(root,'cold'))).some(n=>n.includes(absent.partition)))
   assert.equal((await save('other',2)).status,'committed')
   assert.equal((await save(absent.key,3)).status,'committed')
   assert.equal((await save(absent.key,2)).status,'conflict')
  }finally{await revisit.close()}
  const path=join(root,'cold',`part-${absent.partition}.db`)
  const expiry=()=>pool.expire(absent.partition,'fixture:missing','digest',async()=>{})
  await rename(path,path+'.held')
  try{
   await assert.rejects(expiry(),/ENOENT/)
   assert.ok(!(await readdir(join(root,'cold'))).includes(`part-${absent.partition}.db`))
  }finally{await rename(path+'.held',path)}
  await expiry()
  // Independently provision the same logical month, then substitute its file while both handles are closed.
  await pool.use('swapout',async()=>{},true)
  const otherRoot=join(root,'replacement')
  const other=new Storage(otherRoot)
  await other.start()
  const replacement=new Partitions(join(otherRoot,'cold'),other.store('global'),1)
  try{await replacement.start();await replacement.use(absent.partition,async()=>{},true)}finally{await replacement.close();await other.close()}
  const alternate=join(otherRoot,'cold',`part-${absent.partition}.db`)
  await rename(path,path+'.held');await rename(alternate,path)
  try{await assert.rejects(pool.use(absent.partition,async()=>{},true),/identity mismatch/)}
  finally{await rename(path,alternate);await rename(path+'.held',path)}
  await pool.use(absent.partition,async s=>{await pool.instance(absent.partition,s)})
 }finally{await pool.close()}
})
