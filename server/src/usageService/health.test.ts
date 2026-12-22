import {test} from 'vitest'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,day,commit} from './ledger.ts'
import {Queries} from './query.ts'
import {usageDirectory} from './directory.fixture.ts'

test('健康、身份冲突、翻页和撤权', async ({onTestFinished}) => {
  const root = usageDirectory(onTestFinished)
  const stores:Store[]=[]
  async function open(name:string){const s=new Store(new Metrics());await s.open(join(root,name+'.db'),1);stores.push(s);return s}
  const hot=await open('hot'),summary=await open('summary')
  const ledger=new Ledger({hot,summary,cold:async()=>{throw Error('unexpected')}},()=>({version:'fixture',formula:'none',estimate:null,lines:[],warnings:[]}),{enabled:false})
  const access={monitor:true,revision:'a',export:false,allows:(_x:any)=>true}
  const q=new Queries(ledger,async()=>({...access}))
  const e:any={v:1 as const,eventId:'one',requestId:'main_1',logicalId:'logical',attempt:1,revision:1,occurredAt:Date.now()-2*day,source:'pi',identity:'provider' as const,provider:{namespace:'p:a',key:'id'},grain:'request' as const,execution:{machine:'m',node:'n',engine:'pi',account:'a',accountType:'local',purpose:'test'},status:'failed',raw:{},measures:{},normalizer:'pi1'}
  async function settle(){for(let i=0;i<200;i++){if(!(await ledger.queue.backlog()).pending){await ledger.flush();return}await wait(25)}throw Error('timeout')}
  try{
   await ledger.start()
   const backlog=ledger.queue.backlog.bind(ledger.queue)
   ledger.queue.backlog=async()=>({pending:3,dead:1,ready:1})
   const partial=await q.snapshot();assert.equal(partial.coverage,'partial');assert.equal(partial.dead,1);assert.equal(partial.backlog,4);assert.equal(partial.oldestAt,null);assert.equal(partial.updatedAt,null);assert(partial.warnings.includes('dead'))
   ledger.queue.backlog=async()=>{throw Error('private')};assert.deepEqual(await q.snapshot(),{coverage:'unavailable',warnings:['health unavailable']})
   access.monitor=false;assert.deepEqual(await q.snapshot(),{coverage:'restricted',warnings:['restricted']});access.monitor=true
   ledger.queue.backlog=async()=>{access.monitor=false;return backlog()};assert.equal((await q.snapshot()).coverage,'restricted');access.monitor=true;ledger.queue.backlog=backlog
   assert.equal(await ledger.submit(e),'committed');assert.equal(await ledger.submit({...e,eventId:'alias',requestId:'alias',source:'other'}),'duplicate')
   const retry={...e,eventId:'retry',requestId:'main_2',attempt:2,provider:{...e.provider,key:'retry'}}
   assert.equal(await ledger.submit(retry),'committed');await settle()
   assert.equal((await q.detail('main_1'))!.event.eventId,'one');assert.equal(await q.detail('alias'),null);assert.equal((await q.detail('main_2'))!.event.attempt,2)
   // Revoke on final authorization, without a revision change or mutation of the initial grant.
   for(const [call,last] of [[(x:any)=>x.page({}),2],[(x:any)=>x.summary({}),2],[(x:any)=>x.detail('main_1'),2],[(x:any)=>x.exportJson({}).next(),4]] as const){
    for(const revoked of [ {allows:()=>false}, ...(last===4?[{export:false}]:[]) ]){
     let checks=0
     const racing=new Queries(ledger,async()=>({...access,export:true,...(++checks===last?revoked:{})}))
     await assert.rejects(call(racing),/permission changed/)
    }
   }
   for(const call of [(x:any)=>x.page({}),(x:any)=>x.summary({})]){
    let checks=0
    await assert.rejects(call(new Queries(ledger,async()=>({...access,monitor:++checks===1}))),/permission changed/)
   }
   const before=Date.now(),s=await q.snapshot();assert('at' in s);assert(s.at>=before&&s.at<=Date.now());assert.equal(s.archiveBacklog,2);assert.equal(s.backlog,0);assert.equal(s.coverage,'complete');assert(s.updatedAt!>e.occurredAt);assert(!JSON.stringify(s).includes('main_1'))
   assert.equal(await ledger.submit({...e,eventId:'collision',execution:{...e.execution,account:'b'},provider:{namespace:'p:b',key:'id'}}),'committed');await settle()
   assert.equal(await q.detail('main_1'),null);access.allows=(x:any)=>x.account==='a';assert.equal((await q.detail('main_1'))!.event.eventId,'one');access.allows=()=>false;assert.equal(await q.detail('main_1'),null)
   await ledger.expire(Date.now()+91*day);access.allows=()=>true;assert.equal(await q.detail('main_2'),null)

   // Force a real commit between bucket pages. No rows from a discarded scan may survive.
   const scopes=Array.from({length:513},(_,i)=>JSON.stringify({...e.execution,session:`scope${i}`,grain:'request' as const,day:1,status:'failed'}))
   await commit(summary,[...scopes.map(bucket=>({sql:"INSERT INTO totals VALUES(?,'count',1)",params:[bucket]})),{sql:'UPDATE aggregateWatermark SET seq=seq+1'}])
   const original=summary.read.bind(summary);let firstPages=0,remaining=1
   summary.read=async(steps,...args)=>{
    const result=await original(steps,...args)
    if(steps[0].sql.includes('GROUP BY bucket')&&steps[0].params![0]===''){
     firstPages++
     if(remaining-->0)await commit(summary,[{sql:"UPDATE totals SET n=n+1 WHERE metric='count' AND bucket=?",params:[scopes[0]]},{sql:'UPDATE aggregateWatermark SET seq=seq+1'}])
    }
    return result
   }
   assert.equal((await q.summary({})).total.count,'517');assert.equal(firstPages,2)
   remaining=10;firstPages=0;await assert.rejects(q.summary({}),/summary changed/);assert.equal(firstPages,3)
   summary.read=original
   let checks=0
   const narrowed=new Queries(ledger,async()=>({...access,allows:++checks===1?()=>true:x=>x.session!=='scope99'}))
   await assert.rejects(narrowed.summary({}),/permission changed/)

  }finally{await ledger.stop();for(const s of stores)await s.close()}
}, 30000)
