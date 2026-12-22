import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import {Storage} from './core.ts'

const root=process.argv[2]
const db=new Storage(root)
await db.start()
const s=db.store('sessions')
assert.equal((await s.write([{sql:'CREATE TABLE proof(k PRIMARY KEY)'},{sql:'INSERT INTO proof VALUES(1)'}],{id:'proof'})).status,'committed')
const {FileStore}=await import('./files.ts')
const empty=async()=>false
const files=await FileStore.open(root,{references:{usage:empty,sessions:empty,global:empty}})
const token=await files.put([Buffer.from('ack')])
// Leave a NORMAL tail with no subsequent checkpoint, FULL commit or close before SIGKILL.
const wal=path.join(root,'sessions.db-wal'),before=fs.statSync(wal).size
assert.equal((await s.write([{sql:'INSERT INTO proof VALUES(2)'}],{id:'tail',durability:'normal'})).status,'committed')
assert(fs.statSync(wal).size>before)
fs.writeFileSync(path.join(root,'ack'),token.id)
await new Promise(()=>{})
