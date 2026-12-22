import {test} from 'vitest'
import assert from 'node:assert/strict'
import {admissionWriter} from './admission.ts'

test('批量受理 SQL、拆分、冲突与未知重试', async () => {
  const templates=[
   ['INSERT OR IGNORE INTO tq_receipt VALUES',"(?,?,?,'pending',NULL)",''],
   ['INSERT INTO tq_pending(business,id,value,due) VALUES',"(?,?,?,CAST(unixepoch('subsec') * 1000 AS INTEGER))",''],
   ['INSERT INTO admission VALUES','(?,?,?,?)',' ON CONFLICT(k) DO UPDATE SET v=excluded.v,fingerprint=excluded.fingerprint WHERE admission.v<excluded.v AND admission.owner=excluded.owner'],
   ['INSERT INTO staging VALUES','(?,?,?)','']
  ]
  function entry(id:string){
   const params:(string|number|Buffer)[][]=[['usage.v1',id,'digest'+id],['usage.v1',id,Buffer.from(id)],['key'+id,1,'fp'+id,'owner'],[id,'hash'+id,JSON.stringify({id})]]
   return templates.map((parts,i)=>({sql:parts.join(''),params:params[i],...(i===1?{}:{expect:1})}))
  }
  function fixture(...statuses:any[]){
   const writes:any[]=[],lookups:any[]=[]
   const submit=admissionWriter({
    async write(steps,options){writes.push({steps,options});return {status:statuses.shift()??'committed',rows:[]}},
    async lookup(id){lookups.push(id);return {status:statuses.shift()??'unknown',rows:[]}},
    async read(){throw Error('unexpected read')},
    async transaction(){throw Error('unexpected transaction')}
   })
   return {writes,lookups,async send(batch:any){
    const results=await Promise.all(batch.map(submit))
    for(const {options} of writes)assert.equal(options.durability,'full')
    return results.map(r=>r.status)
   }}
  }
  const f=fixture()
  for(const ids of [['a','b','c'],['d','e','f'],['g','h']]){
   const batch=ids.map(entry)
   assert.deepEqual(await f.send(batch),ids.map(()=>'committed'))
   const {steps}=f.writes.at(-1)
   assert.deepEqual(steps,templates.map(([prefix,row,suffix],i)=>({
    sql:prefix+ids.map(()=>row).join(',')+suffix,params:batch.flatMap(x=>x[i].params),expect:i===1?undefined:ids.length
   })))

  }
  assert.equal(f.writes.length,3)
  assert.equal(f.writes[0].steps[0].params[1],'a')
  for(const change of [(s:any)=>s.pop(),(s:any)=>s[0].expect=undefined,(s:any)=>s[1].group={mode:'join',steps:[]},(s:any)=>s[3].sql='SELECT 1']){
   const batch=[entry('i'),entry('j')]
   change(batch[1]);await f.send(batch)
   assert.deepEqual(f.writes.at(-1).steps,batch.flat())
  }
  const changed=[entry('k'),entry('l')]
  for(const steps of changed)steps[3].sql='INSERT INTO staging(id,hash,body) VALUES(?,?,?)'
  await f.send(changed)
  assert.equal(f.writes.at(-1).steps[3].sql,'INSERT INTO staging(id,hash,body) VALUES(?,?,?),(?,?,?)')
  for(const status of ['conflict','rolledBack','limit']){
   const retry=fixture(status,'conflict','committed'),batch=[entry('m'),entry('n')]
   assert.deepEqual(await retry.send(batch),['conflict','committed'])
   assert.deepEqual(retry.writes.slice(1).map(w=>w.steps),batch)
   assert.equal(new Set(retry.writes.map(w=>w.options.id)).size,3)
  }
  for(const status of ['unknown','committed']){
   const uncertain=fixture('unknown',status)
   assert.deepEqual(await uncertain.send([entry('o'),entry('p')]),[status,status])
   assert.equal(uncertain.writes.length,1)
   assert.deepEqual(uncertain.lookups,[uncertain.writes[0].options.id])
  }
})
