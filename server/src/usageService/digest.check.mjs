import assert from 'node:assert/strict'
import crypto,{createHash} from 'node:crypto'
import {syncBuiltinESMExports} from 'node:module'
import {join} from 'node:path'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,day,digest} from './ledger.ts'
import {archiveFixture} from './archivefixture.mjs'

// Counts and bytes only, no duration: which hashing calls one submitted request makes
// on the main thread, and that every digest equals the previous implementation.
const baseline=process.argv[2]==='baseline',original=createHash
const old=s=>original('sha256').update(s).digest('hex')
const samples=['','a','usage','中文与 emoji 😀','\u0000','\ud800','x\udc00y','\ud83d',JSON.stringify({a:[1,'二',null]}),'é'.repeat(70000),'z'.repeat(1<<20)]
for(let i=0;i<2000;i++)samples.push('row'+i,JSON.stringify({i,text:String.fromCharCode(i*31%65536)}))
for(const s of samples)assert.equal(digest(s),old(s))
assert.equal(digest('abc'),'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
for(const bad of [undefined,null,1,{}])assert.throws(()=>digest(bad),{code:'ERR_INVALID_ARG_TYPE'})

const stores=[],calls={object:0,oneShot:0};let ledger
const event=i=>({v:1,eventId:'e'+i,logicalId:'l'+i,attempt:1,revision:1,requestId:'r'+i,source:'pi',identity:'local',grain:'request',occurredAt:Date.now()-2*day+i,execution:{machine:'m',node:'n',account:'a',accountType:'pi',engine:'pi',purpose:'main',session:'s'+(i%100),model:'fixture'},status:'success',raw:{output:5},normalizer:'pi1',measures:{output:{value:5,quality:'reported'}}})
const saved={createHash:crypto.createHash,hash:crypto.hash}
try{
 const open=async name=>{const s=new Store(new Metrics());await s.open(join(process.cwd(),name+'.db'),1);stores.push(s);return s}
 const db={hot:await open('hot'),summary:await open('summary'),cold:async k=>open('cold-'+k)}
 ledger=new Ledger(db,()=>({estimate:null,version:'test',lines:[],formula:'none',warnings:[]}),{enabled:false,archiveGate:archiveFixture(db)})
 await ledger.start()
 crypto.createHash=(...a)=>{calls.object++;return saved.createHash(...a)}
 crypto.hash=(...a)=>{calls.oneShot++;return saved.hash(...a)}
 syncBuiltinESMExports()
 // Read the counters before yielding, so background work cannot contribute.
 const n=100,jobs=Array.from({length:n},(_,i)=>ledger.submit(event(i))),sync={...calls}
 assert((await Promise.all(jobs)).every(s=>s==='committed'))
 console.log(JSON.stringify({requests:n,hashObjects:sync.object,oneShot:sync.oneShot,perRequest:{hashObjects:sync.object/n,oneShot:sync.oneShot/n}}))
 if(!baseline){assert.equal(sync.oneShot,4*n);assert.equal(sync.object,n)} // the remaining one is TaskQueue's
 else assert.equal(sync.oneShot,0)
}finally{
 Object.assign(crypto,saved);syncBuiltinESMExports()
 await ledger?.stop().catch(()=>{});for(const s of stores)await s.close().catch(()=>{})
}
