import {test} from 'vitest'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,commit} from './ledger.ts'
import {Queries} from './query.ts'
import {usageDirectory} from './directory.fixture.ts'

test('跨页导出、水位、撤权与取消', async ({onTestFinished}) => {
  const root = usageDirectory(onTestFinished)
  const hot=new Store(new Metrics()),summary=new Store(new Metrics())
  await hot.open(join(root,'hot.db'),1);await summary.open(join(root,'summary.db'),1)
  const ledger=new Ledger({hot,summary,cold:async()=>{throw Error('unexpected')}},()=>({version:'fixture',formula:'none',estimate:null,lines:[],warnings:[]}),{enabled:false})
  const time=Date.now()-1000
  const event=(i:number,v=1)=>({v:1 as const,eventId:`event_${i}_${v}`,requestId:`req_${i}`,logicalId:`logical_${i}`,attempt:1,revision:v,occurredAt:time+i,source:'pi',identity:'local' as const,grain:'request' as const,execution:{machine:'m',node:'n',engine:'pi',account:'a',accountType:'local',purpose:'test',session:`s${i}`},status:'success' as const,raw:{},measures:{},normalizer:'pi1'})
  async function settle(){for(let i=0;i<200;i++){if(!(await ledger.queue.backlog()).pending)return;await wait(20)}throw Error('timeout')}
  let revoke=false,first=0,after:(page:any)=>Promise<void>=async()=>{}
  const q=new Queries(ledger,async()=>({revision:'r',monitor:true,export:true,allows:x=>!revoke||x.session!=='s3'}))
  const page=q.page.bind(q)
  q.page=async(...args)=>{const p=await page(...args);if(!args[0].cursor)first++;await after(p);return p}
  try{
   await ledger.start()
   for(let i=1;i<=3;i++)assert.equal(await ledger.submit(event(i)),'committed')
   await settle()
   after=async()=>{after=async()=>{};assert.equal(await ledger.submit({...event(3,2),status:'failed'}),'committed');await settle()}
   const result=[];for await(const chunk of q.exportJson({limit:1}))result.push(chunk)
   assert.equal(first,2);assert.equal(result.length,1);assert.deepEqual(JSON.parse(result[0]).map((x:any)=>[x.occurredAt,x.status]),[[time+3,'failed'],[time+2,'success'],[time+1,'success']])
   first=0;after=async (p:any)=>{if(!p.next)revoke=true}
   await assert.rejects(q.exportJson({limit:1}).next(),/permission changed/);assert.equal(first,1);revoke=false
   first=0;after=async()=>commit(hot,[{sql:'UPDATE snapshot SET seq=seq+1'}])
   await assert.rejects(q.exportJson({limit:1}).next(),/snapshot changed/);assert.equal(first,3)
   const c=new AbortController();first=0;after=async()=>c.abort()
   await assert.rejects(q.exportJson({limit:1},c.signal).next(),{name:'AbortError'});assert.equal(first,1)

  }finally{await ledger.stop();await hot.close();await summary.close()}
}, 30000)
