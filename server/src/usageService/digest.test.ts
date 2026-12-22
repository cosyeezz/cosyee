import {test,vi} from 'vitest'
import assert from 'node:assert/strict'
import {createHash,hash} from 'node:crypto'
import {join} from 'node:path'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,day,digest,read} from './ledger.ts'
import {encode} from './encode.ts'
import {content,requestKey} from './v1.ts'
import {archiveFixture} from './archive.fixture.ts'
import {usageDirectory} from './directory.fixture.ts'

vi.mock('node:crypto', async original => {
  const crypto = await original<typeof import('node:crypto')>()
  return {...crypto,createHash:vi.fn(crypto.createHash),hash:vi.fn(crypto.hash)}
})

test('摘要兼容、非法输入和受理哈希次数', async ({onTestFinished}) => {
  const root = usageDirectory(onTestFinished)
  // Counts and bytes only, no duration: which hashing calls one submitted request makes
  // on the main thread, and that every digest equals the previous implementation.
  const old=(s:any)=>createHash('sha256').update(s).digest('hex')
  const samples=['','a','usage','中文与 emoji 😀','\u0000','\ud800','x\udc00y','\ud83d',JSON.stringify({a:[1,'二',null]}),'é'.repeat(70000),'z'.repeat(1<<20)]
  for(let i=0;i<2000;i++)samples.push('row'+i,JSON.stringify({i,text:String.fromCharCode(i*31%65536)}))
  for(const s of samples)assert.equal(digest(s),old(s))
  assert.equal(digest('abc'),'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  for(const bad of [undefined,null,1,{}])assert.throws(()=>digest(bad as string),{code:'ERR_INVALID_ARG_TYPE'})

  const stores:Store[]=[];let ledger:Ledger|undefined
  const event=(i:number)=>({v:1 as const,eventId:'e'+i,logicalId:'l'+i,attempt:1,revision:1,requestId:'r'+i,source:'pi',identity:'local' as const,grain:'request' as const,occurredAt:Date.now()-2*day+i,execution:{machine:'m',node:'n',account:'a',accountType:'pi',engine:'pi',purpose:'main',session:'s'+(i%100),model:'fixture'},status:'success' as const,raw:{output:5},normalizer:'pi1',measures:{output:{value:5,quality:'reported' as const}}})
  try{
   const open=async (name:string)=>{const s=new Store(new Metrics());await s.open(join(root,name+'.db'),1);stores.push(s);return s}
   const db={hot:await open('hot'),summary:await open('summary'),cold:async (k:any)=>open('cold-'+k)}
   ledger=new Ledger(db,()=>({estimate:null,version:'test',lines:[],formula:'none',warnings:[]}),{enabled:false,archiveGate:archiveFixture(db)})
   await ledger.start()
   const object=vi.mocked(createHash).mockClear(),oneShot=vi.mocked(hash).mockClear()
   // Read the counters before yielding, so background work cannot contribute.
   const n=4,events=Array.from({length:n},(_,i)=>event(i)),jobs=events.map(e=>ledger!.submit(e))
   const sync={oneShot:oneShot.mock.calls.length,object:object.mock.calls.length}
   assert((await Promise.all(jobs)).every(s=>s==='committed'))

   // One for the stored body and one in TaskQueue, none of them through a Hash object.
   assert.equal(sync.oneShot,2*n);assert.equal(sync.object,0)
   // The storage thread hashes the admission keys to the same values.
   const rows=await read(ledger.db.hot,'SELECT k,fingerprint,owner FROM admission')
   const order=(a:any,b:any)=>a.k<b.k?-1:1
   assert.deepEqual(rows.map((x:any)=>({...x})).sort(order),events.map(e=>({k:old(requestKey(e)),fingerprint:old(content(e)),owner:old(encode(e)!.owner)})).sort(order))

  }finally{
   vi.clearAllMocks()
   await ledger?.stop().catch(()=>{});for(const s of stores)await s.close().catch(()=>{})
  }
}, 30000)
