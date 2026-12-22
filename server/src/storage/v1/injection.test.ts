import './faults.fixture.ts'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import {Storage} from './core.ts'
import {it} from './storage.fixture.ts'

it('commit failures',async({root})=>{
 for(const code of [13,10,5,901,900]){
  const db=new Storage(root)
  await db.start()
  try{
   const s=db.store('sessions')
   fs.writeFileSync(path.join(root,'fail-next'),String(code))
   const r=await s.write([{sql:'CREATE TABLE IF NOT EXISTS x(v)'},{sql:'INSERT INTO x VALUES(?)',params:[code]}],{id:String(code)})
   assert.equal(r.status,'unknown')
   assert.equal((await db.store('usage').read([{sql:'SELECT 1'}])).status,'committed')
  }finally{await db.close()}
  await db.start()
  try{
   const s=db.store('sessions')
   assert.equal((await s.lookup(String(code))).status,code===900?'committed':'unknown')
   const rows=await s.read([{sql:"SELECT name FROM sqlite_master WHERE name='x'"}])
   assert.equal(rows.rows[0].length,Number(code===900))
   if(code===900)assert.deepEqual((await s.read([{sql:'SELECT * FROM x'}])).rows[0],[{v:900}])
  }finally{await db.close()}
  console.log('injected',code,'reconciled')
 }
})
