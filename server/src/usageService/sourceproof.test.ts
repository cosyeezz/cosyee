// 未接入 Ledger；启用前需可信的原始预留记录及可持久查询的凭据。
import {test} from 'vitest'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {Store,Metrics} from '../storage/v1/index.ts'
import {sourceProof} from './sourceproof.ts'
import {usageDirectory} from './directory.fixture.ts'

test('源凭据重开、字段篡改与缺失', async ({onTestFinished}) => {
  const root = usageDirectory(onTestFinished)
  const key='a'.repeat(64),scope=JSON.stringify(['source','b'.repeat(64),'policy'])
  const command={partition:'m202601',token:'token',owner:'token',generation:'gen',device:'1',inode:'2',watermark:1,scope,
   operationId:`cold:fenced:2026-01:${key}:1`,key,revision:1,digest:'c'.repeat(64),policyRevision:2,policyId:'p'.repeat(600),attemptId:'a'.repeat(700)}
  const proof=sourceProof(command),file=join(root,'sourceproof.db')
  const open=async()=>{const store=new Store(new Metrics());await store.open(file,1);return store}
  let hot=await open()
  try{
   assert(proof.id.length<512)
   assert.equal(await proof.lookup(hot),undefined)
   const full={id:proof.id,durability:'full' as const}
   const result=await hot.write([{sql:'CREATE TABLE sample(x INTEGER)'},{sql:'INSERT INTO sample VALUES(1)',expect:1},proof.step()],full)
   assert.equal(result.status,'committed')
   // Ignore the successful reply: only the original reservation survives reopening.
   await hot.close();hot=await open()
   const restored=sourceProof({...command})
   assert.equal(restored.id,proof.id)
   assert.deepEqual(await restored.lookup(hot),{...command,status:'committed'})
   assert.equal(await sourceProof({...command,policyId:'different'}).lookup(hot),undefined)
   for(const k of Object.keys(command) as (keyof typeof command)[]){
    const row:Record<string,unknown>={...command,[k]:typeof command[k]==='number'?command[k]+1:command[k]+'!'}
    const port:any={lookup:async (id:string)=>{assert.equal(id,proof.id);return {status:'committed',rows:[[row]]}}}
    assert.equal(await proof.lookup(port),undefined,k)
    delete row[k];assert.equal(await proof.lookup(port),undefined,k)
   }
   for(const status of ['closed','timeout','unknown','rolledBack','duplicate'])assert.equal(await proof.lookup({lookup:async()=>({status,rows:[[command]]} as any)}),undefined)
   assert.equal(await proof.lookup({lookup:async()=>{throw Error('offline')}}),undefined)
   const aborted=sourceProof({...command,attemptId:'another'})
   const rollback=await hot.write([{sql:'UPDATE sample SET x=2 WHERE x=3',expect:1},aborted.step()],{...full,id:aborted.id})
   assert.equal(rollback.status,'conflict')
   assert.equal(await aborted.lookup(hot),undefined)
   assert.throws(()=>sourceProof({...command,partition:'m202602'}))
   assert.throws(()=>sourceProof({...command,watermark:0}))

  }finally{await hot.close()}
}, 30000)
