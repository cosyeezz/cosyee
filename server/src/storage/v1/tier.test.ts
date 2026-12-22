import './faults.fixture.ts'
import {it} from './storage.fixture.ts'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {writeFile,readdir,rename} from 'node:fs/promises'
import {Storage} from './core.ts'
import {fencedCopy,enqueueStep,lookupProof,tierPorts,mockTier,mockStore,Partitions,initializeArchive,type TierPorts,type MockTierState} from './tier.ts'

const create={sql:'CREATE TABLE detail(k TEXT PRIMARY KEY,rev INTEGER,digest TEXT)'}
const insert={sql:'INSERT INTO detail VALUES(?,?,?)',params:['r',1,'d'],expect:1}
const verify={sql:'SELECT k,rev,digest FROM detail WHERE k=?',params:['r']}
const remove={sql:'DELETE FROM detail WHERE k=? AND rev=? AND digest=?',params:['r',1,'d'],expect:1}
const ref={key:'r',revision:1,digest:'d',partition:'m202601'}
async function contract(p:TierPorts,root?:string){
 const key=ref.partition
 assert.equal((await p.receipts.reconcile(ref,verify)).status,'unknown')
 await assert.rejects(p.care.recover(key))
 await p.partitions.use(key,async s=>{
  assert.equal((await s.write([create],{id:'schema'})).status,'committed')
  await assert.rejects(p.care.recover(key),/busy/)
  await assert.rejects(p.partitions.use('m202602',async()=>{},true),/overloaded/)
 },true)
 if(root)inject=true
 const first=await p.receipts.commit(ref,[insert])
 assert.equal(first.status,root?'unknown':'committed')
 await p.care.recover(key)
 assert.equal((await p.receipts.reconcile(ref,verify)).status,'verified')
 assert.equal((await p.receipts.commit(ref,[insert])).status,'duplicate')
 assert.equal((await p.receipts.commit(ref,[{...insert,params:['r',1,'other']}])).status,'conflict')
 assert.equal((await p.receipts.reconcile({...ref,digest:'other'},verify)).status,'conflict')
 await p.partitions.use('m202602',async()=>{},true)
 await p.care.recover(key)
 assert.equal((await p.receipts.reconcile(ref,verify)).status,'verified')
 const cancel=new AbortController();cancel.abort()
 assert.equal((await p.care.maintain(key,async()=>({id:'expire',steps:[remove]}),cancel.signal))?.status,'cancelled')
 await assert.rejects(p.care.maintain(key,async limit=>({id:'too-many',steps:Array(limit+1).fill(remove)})),/limit/)
 assert.equal((await p.care.maintain(key,async()=>({id:'expire',steps:[remove]})))?.status,'committed')
 assert.equal((await p.receipts.reconcile(ref,verify)).status,'conflict') // receipt alone never authorizes hot deletion
 assert.equal((await p.tasks.status()).pending,0)
 console.log(root?'real: lost ack reconciled':'mock: committed','duplicate/conflict, rotation, expiry OK')
}
let inject=false
it('tier contracts',async({root})=>testTier(root))
async function testTier(root:string){
 const state:MockTierState={stores:new Map(),pending:[]}
 const mock=()=>mockTier(()=>mockStore({present:false},(draft,step)=>{
  if(step.sql===create.sql)return []
  if(step.sql===verify.sql)return draft.present?[{k:'r',rev:1,digest:'d'}]:[]
  if(step.sql===insert.sql&&!draft.present)draft.present=true
  else if(step.sql===remove.sql&&draft.present)draft.present=false
  else throw Error('conflict')
  return []
 }),state,1)
 await contract(mock())
 let calls=0
 state.pending.push(async()=>{if(++calls===1)throw Error('offline')})
 assert.equal((await mock().tasks.tick()).failed,1)
 assert.equal((await mock().tasks.tick()).completed,1)
 const db=new Storage(root)
 await db.start()
 class InjectPool extends Partitions{
  override copy<T>(key:string,op:string,run:(s:import('./core.ts').Store)=>Promise<T>,blocked:()=>T){
   return super.copy(key,op,async s=>{
    if(inject){inject=false;await writeFile(join(root,'cold','fail-next'),'900')}
    return run(s)
   },blocked)
  }
 }
 const pool=new InjectPool(join(root,'cold'),db.store('global'),1)
 try{
  await pool.start();await initializeArchive(db.store('usage'))
  const source=db.store('usage')
  const ports=tierPorts(source,pool,{async plan(){throw Error('unexpected task')},alert(){}})
  const absent=await (await import('./conditions.fixture.ts')).conditions(source,pool)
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
   console.log('no-create expiry, pool reopen, other identity and newer revision OK')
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
  console.log('registered missing and same-name replacement rejected; original restored OK')
  await contract(ports,root)
  const job={id:'r',key:'m202603',revision:1,digest:'d',dueAt:0}
  await assert.rejects(pool.acquire(job.key,'read'),/absent/)
  assert.ok(!(await pool.list()).some(x=>x.k===job.key))
  const writer=await pool.acquire(job.key,'write')
  try{assert.equal((await writer.store.write([create],{id:'schema'})).status,'committed')}finally{await writer.release()}
  const reader=await pool.acquire(job.key,'read')
  try{assert.equal((await reader.store.write([insert],{id:'deny'})).status,'restricted')}finally{await reader.release()}
  await reader.release();assert.equal((await reader.store.read([verify])).status,'closed')
  assert.equal((await source.write([enqueueStep(job)],{id:'stage-job',durability:'full'})).status,'committed')
  assert.equal((await ports.tasks.status()).ready,1)
  assert.equal(await lookupProof(ports.receipts,job,verify),'unknown')
  assert.equal((await ports.receipts.commit({...ref,partition:job.key},[insert])).status,'committed')
  const proof=await lookupProof(ports.receipts,job,verify)
  assert.ok(typeof proof==='object');assert.deepEqual({...proof,operationId:undefined},{id:'r',key:job.key,revision:1,digest:'d',operationId:undefined})
  assert.equal(await lookupProof(ports.receipts,{...job,digest:'changed'},verify),'conflict')
  console.log('read absent/no create, release, stage, proof binding OK')
 }finally{await pool.close();await db.close()}
}
