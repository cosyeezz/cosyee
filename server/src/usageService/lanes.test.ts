import {test} from 'vitest'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,day,commit,read} from './ledger.ts'
import {admissionWriter} from './admission.ts'
import {archiveFixture} from './archive.fixture.ts'
import {usageDirectory} from './directory.fixture.ts'

test('受理持久性、排空与写入顺序', async ({onTestFinished}) => {
  const root = usageDirectory(onTestFinished)
  // Order and count only. How many background writes stand before each producer
  // commit on the single hot write lane; nothing here is a duration.
  const rounds=1,batches=2,width=100
  const stores:Store[]=[],ledgers=[],epoch=Date.now()-2*day
  async function open(name:string){const s=new Store(new Metrics());await s.open(join(root,name+'.db'),1);stores.push(s);return s}
  function kind(steps:any,id:string){
   if(id.startsWith('usage:admit:'))return 'admit'
   if(id.startsWith('tq:'))return id.split(':')[1]
   return steps[0].sql.startsWith('DELETE FROM pending')?'summaryAck':'archive'
  }
  const event=(i:number)=>({v:1 as const,eventId:'e'+i,logicalId:'l'+i,attempt:1,revision:1,requestId:'r'+i,source:'pi',identity:'local' as const,grain:'request' as const,occurredAt:epoch+i,execution:{machine:'m',node:'n',account:'a',accountType:'pi',engine:'pi',purpose:'main',session:'s'+(i%100),model:'fixture'},status:'success' as const,raw:{output:5},normalizer:'pi1',measures:{output:{value:5,quality:'reported' as const}}})
  try{
   for(let round=0;round<rounds;round++){
    const hot=await open(round+'-hot'),summary=await open(round+'-summary'),colds=new Map()
    const db={hot,summary,cold:async (k:any)=>{if(!colds.has(k))colds.set(k,await open(round+'-cold-'+k));return colds.get(k)}}
    const save=hot.write.bind(hot)
    let admits=0
    hot.write=async(steps,opt)=>{
     if(kind(steps,opt.id)==='admit'){assert.equal(opt.durability,'full');admits++}
     return save(steps,opt)
    }
    const ledger=new Ledger(db,()=>({estimate:null,version:'test',lines:[],formula:'none',warnings:[]}),{enabled:true,idleMs:100,batch:8,archiveGate:archiveFixture(db)})
    ledgers.push(ledger);await ledger.start();admits=0
    for(let b=0;b<batches;b++){
     const got=await Promise.all(Array.from({length:width},(_,j)=>ledger.submit(event(b*width+j))))
     assert(got.every(s=>s==='committed'));await pause(0)
    }
    assert.equal(admits,batches)
    // Every request must still reach head, with nothing left queued.
    for(let i=0;;i++){
     const left=(await ledger.queue.backlog()).pending+(await read(hot,'SELECT count(*) n FROM pending'))[0].n
     if(!left)break
     assert(i<2400,'background did not drain');await pause(25)
    }
    assert.equal((await read(hot,'SELECT count(*) n FROM head'))[0].n,batches*width)
    await ledger.stop()
   }
   // Fixed order: background 1 is already on the worker, background 2 is queued, then a producer commit.
   {
    const db=await open('order');await commit(db,[{sql:'CREATE TABLE t(x)'}],'schema')
    const order:string[]=[],put=(id:string)=>db.write([{sql:'INSERT INTO t VALUES(1)'}],{id,durability:'full'}).then(r=>{assert.equal(r.status,'committed');order.push(id)})
    const submit=admissionWriter(db)
    const first=put('background-1');await new Promise(r=>setImmediate(r))
    const second=put('background-2'),admit=submit([{sql:'INSERT INTO t VALUES(2)',expect:1}]).then(r=>{assert.equal(r.status,'committed');order.push('admission')})
    await Promise.all([first,second,admit])

    assert.deepEqual(order,['background-1','background-2','admission'])
   }
  }finally{for(const l of ledgers)await l.stop().catch(()=>{});for(const s of stores)await s.close().catch(()=>{})}
}, 30000)
