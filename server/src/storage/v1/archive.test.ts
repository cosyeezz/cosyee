import './faults.fixture.ts'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {it} from './storage.fixture.ts'
import {archiveTest} from './archive.fixture.ts'

it('archive protocol',async({root})=>archiveTest(root,'archive',''))

it('archive recovery',async({root})=>{
 const entry=fileURLToPath(new URL('./archive-crash.fixture.ts',import.meta.url))
 const cuts=['staged','copied','verified','proved','cleaned']
 for(const cut of cuts){
  const child=spawnSync(process.execPath,[entry,root,cut],{stdio:'inherit',windowsHide:true,timeout:15000})
  if(child.error)throw child.error
  assert.equal(child.status,77,cut)
 }
 // All leases age together before recovery; do not change the persisted deadlines.
 for(const cut of cuts)await archiveTest(root,'archiveRecover',cut)
},120000)
