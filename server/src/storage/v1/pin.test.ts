import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {it} from './storage.fixture.ts'
import {requireCommit, type InstancePin, type RecoveryGuard, Partitions} from './partitions.ts'
import type {DataStore} from './core.ts'

// Test authority only: deliberately outside the database set, not durable across process loss.
it('recovery pin',async({root,db})=>{
 const pool=new Partitions(join(root,'cold'),db.store('global'),1)
 try{await pool.start();await pinTest(pool,db.store('usage'))}finally{await pool.close()}
})
async function pinTest(pool:Partitions,source:DataStore){
 const partition='m203001',body='fixture',digest=createHash('sha256').update(body).digest('hex')
 const target={operationId:'cold:fenced:2030-01:row:1',key:'row',revision:1,digest}
 const pin=await pool.use(partition,async cold=>{
  requireCommit(await cold.write([{sql:'CREATE TABLE sample(k TEXT, rev INTEGER, digest TEXT, body TEXT)'},
   {sql:'INSERT INTO sample VALUES(?,?,?,?)',params:['row',1,digest,body],expect:1}],{id:target.operationId,durability:'full'}))
  return {partition,...await pool.instance(partition,cold),watermark:7}
 },true)
 requireCommit(await source.write([{sql:'CREATE TABLE pin_hot(k TEXT PRIMARY KEY)'},{sql:"INSERT INTO pin_hot VALUES('row')"}],{id:'pin:hot',durability:'full'}))
 let current=pin,active=false,calls=0
 const replace=(next:InstancePin)=>{if(active)throw Error('guard busy');current=next}
 const guard:RecoveryGuard={async withPinned(_key,run){
  if(active)throw Error('guard busy')
  active=true
  try{return await run(current)}finally{active=false}
 }}
 const verify={sql:'SELECT k,rev,digest,body FROM sample WHERE k=?',params:['row']}
 const check=(value:unknown)=>typeof value==='string'&&createHash('sha256').update(value).digest('hex')===digest
 const attempt=(expected=pin,binding=target,query=verify)=>pool.withReceipt(guard,expected,binding,query,check,async proof=>{
  calls++
  assert(active&&Object.isFrozen(proof));assert.deepEqual(proof,{...pin,...target})
  await assert.rejects(pool.recover(partition),/busy/)
  assert.throws(()=>replace({...pin,watermark:8}),/guard busy/)
  return proof.operationId
 })
 replace({...pin,watermark:8})
 await assert.rejects(attempt(),/stale recovery pin/)
 await assert.rejects(attempt({...pin,watermark:0}),/invalid receipt/)
 // Even a matching caller and coordinator cannot substitute another physical target.
 for(const different of [{inode:'999999999999999999999'},{generation:'foreign'},{token:'foreign',owner:'foreign'}]){
  replace({...pin,...different,watermark:8})
  await assert.rejects(attempt(current),/partition binding mismatch/)
 }
 replace(pin)
 await assert.rejects(attempt(pin,{...target,operationId:'missing'}),/unknown target receipt/)
 await assert.rejects(attempt(pin,target,{...verify,sql:"SELECT k,rev,digest,'altered' AS body FROM sample WHERE k=?"}),/target body mismatch/)
 await assert.rejects(attempt(pin,target,{...verify,sql:verify.sql+' UNION ALL SELECT * FROM sample'}),/target body mismatch/)
 assert.equal(calls,0)
 assert.equal(requireCommit(await source.read([{sql:'SELECT k FROM pin_hot'}]))[0].length,1)
 const reopening=pool.recover(partition)
 await assert.rejects(pool.recover(partition),/busy/)
 await reopening
 assert.equal(await attempt(),target.operationId)
 assert.equal(calls,1);assert(!active)
 console.log('pin: stale external watermark, wrong inode/generation/owner, missing receipt, body mismatch, duplicate rows retained hot; exclusive recheck and reopen OK')
}
