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
  const widths=[16,100]
  const stores:Store[]=[],ledgers=[],epoch=Date.now()-2*day
  async function open(name:string){const s=new Store(new Metrics());await s.open(join(root,name+'.db'),1);stores.push(s);return s}
  const event=(i:number)=>({v:1 as const,eventId:'e'+i,logicalId:'l'+i,attempt:1,revision:1,requestId:'r'+i,source:'pi',identity:'local' as const,grain:'request' as const,occurredAt:epoch+i,execution:{machine:'m',node:'n',account:'a',accountType:'pi',engine:'pi',purpose:'main',session:'s'+(i%100),model:'fixture'},status:'success' as const,raw:{output:5},normalizer:'pi1',measures:{output:{value:5,quality:'reported' as const}}})
  try{
   {
    const hot=await open('hot'),summary=await open('summary'),colds=new Map()
    const db={hot,summary,cold:async (k:string)=>{if(!colds.has(k))colds.set(k,await open('cold-'+k));return colds.get(k)}}
    const save=hot.write.bind(hot)
    const attempts:{size:number,status:string}[]=[]
    hot.write=async(steps,opt)=>{
     if(!opt.id.startsWith('usage:admit:'))return save(steps,opt)
     assert.equal(opt.durability,'full')
     const result=await save(steps,opt)
     attempts.push({size:steps[0].expect!,status:result.status})
     return result
    }
    const ledger=new Ledger(db,()=>({estimate:null,version:'test',lines:[],formula:'none',warnings:[]}),{enabled:true,idleMs:100,batch:8,archiveGate:archiveFixture(db)})
    ledgers.push(ledger);await ledger.start()
    let submitted=0
    for(const width of widths){
     attempts.length=0
     const got=await Promise.all(Array.from({length:width},(_,j)=>ledger.submit(event(submitted+j))))
     assert(got.every(s=>s==='committed'))
     // Storage budgets the backing buffer of each queue value, not just its slice.
     // One admission per group; only an explicit limit permits two ordered halves.
     function checkGroup(size:number){
      const first=attempts.shift()!
      assert.equal(first.size,size)
      if(first.status==='limit' && size>16){
       checkGroup(size>>1);checkGroup(size-(size>>1))
      }else assert.equal(first.status,'committed')
     }
     checkGroup(width)
     assert.deepEqual(attempts,[])
     submitted+=width
    }
    // Every request must still reach head, with nothing left queued.
    for(let i=0;;i++){
     const left=(await ledger.queue.backlog()).pending+(await read(hot,'SELECT count(*) n FROM pending'))[0].n
     if(!left)break
     assert(i<2400,'background did not drain');await pause(25)
    }
    assert.equal((await read(hot,'SELECT count(*) n FROM head'))[0].n,submitted)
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
