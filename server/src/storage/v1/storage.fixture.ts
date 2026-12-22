import {mkdtempSync} from 'node:fs'
import {rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'vitest'
import {Storage} from './core.ts'

export const it=test.extend<{root:string,db:Storage}>({
 root:async({},use)=>{
  const root=mkdtempSync(join(tmpdir(),'storage-'))
  try{await use(root)}finally{await rm(root,{recursive:true,force:true,maxRetries:3})}
 },
 db:async({root},use)=>{
  const db=new Storage(root)
  try{await db.start();await use(db)}finally{await db.close()}
 }
})
