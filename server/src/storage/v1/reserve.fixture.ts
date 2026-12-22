import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import {Storage} from './core.ts'

// Commits FULL rows into a reserved WAL, acknowledges them, then waits to be killed.
const root=process.argv[2],from=Number(process.argv[3])
const db=new Storage(root,1,undefined,{usage:2<<20})
await db.start()
const s=db.store('usage')
assert.equal((await s.write([{sql:'CREATE TABLE IF NOT EXISTS r(k INTEGER PRIMARY KEY,body TEXT)'}],{id:'r'+from})).status,'committed')
for(let k=from;k<from+20;k++)assert.equal((await s.write([{sql:'INSERT INTO r VALUES(?,?)',params:[k,'x'.repeat(20000)]}],{id:'row'+k})).status,'committed')
fs.writeFileSync(path.join(root,'ack'+from),'')
await new Promise(()=>{})
