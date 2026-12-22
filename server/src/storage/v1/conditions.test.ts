import {join} from 'node:path'
import {it} from './storage.fixture.ts'
import {Partitions,initializeArchive} from './tier.ts'
import {conditions} from './conditions.fixture.ts'

it('archive conditions',async({root,db})=>{
 const pool=new Partitions(join(root,'cold'),db.store('global'),1)
 try{
  await pool.start()
  await initializeArchive(db.store('usage'))
  await conditions(db.store('usage'),pool)
 }finally{await pool.close()}
})
