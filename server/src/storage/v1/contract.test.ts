import assert from 'node:assert/strict'
import {mockStore} from './mock.ts'
import type {DataStore,Step} from './core.ts'

import {it} from './storage.fixture.ts'
it('store contract',async({db})=>test(db.store('sessions')))
async function test(real:DataStore){
 const mock=mockStore({v:0},(draft,step)=>{
  if(step.sql.startsWith('UPDATE')){
   if(draft.v!==step.params![1])throw Error('conflict')
   draft.v=step.params![0]
  }
  return step.sql.startsWith('SELECT')?[{v:draft.v}]:[]
 })
 for(const s of [mock,real]){
  const version=(v:number,expected:number):Step=>({sql:'UPDATE fixture SET v=? WHERE v=?',params:[v,expected],expect:1})
  const read=[{sql:'SELECT v FROM fixture'}]
  assert.equal((await s.write([{sql:'CREATE TABLE fixture(v)'},{sql:'INSERT INTO fixture VALUES(0)'}],{id:'fixture'})).status,'committed')
  const plan:import('./core.ts').Transaction={mode:'rootOnly',steps:[version(1,0),...read]}
  await s.transaction(plan,{id:'dropped'})
  assert.equal((await s.lookup('dropped')).rows[1][0].v,1)
  assert.equal((await s.transaction(plan,{id:'dropped'})).status,'duplicate')
  assert.equal((await s.write([version(3,1)],{id:'dropped'})).status,'conflict')
  assert.equal((await s.write([version(2,1),version(3,1)],{id:'failed'})).status,'conflict')
  assert.equal((await s.read(read)).rows[0][0].v,1)
  for(const mode of ['rootOnly','savepoint','join'] as const){
   const group:Step={sql:'',group:{mode,onError:'continue',steps:[version(2,1),version(3,1)]}}
   const r=await s.transaction({steps:[group],mode:'rootOnly'},{id:mode})
   assert.equal(r.status,mode==='rootOnly'?'restricted':'committed')
   assert.equal((await s.read(read)).rows[0][0].v,mode==='join'?2:1)
  }
  assert.equal((await s.read(read,{signal:AbortSignal.abort()})).status,'cancelled')
  assert.equal((await s.read(read,{timeoutMs:0})).status,'timeout')
 }
}
