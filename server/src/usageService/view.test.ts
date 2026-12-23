import {test} from 'vitest'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,day,read} from './ledger.ts'
import {createUsagePort} from './view.ts'
import {Denied} from '../../../web/src/usageService/port.ts'
import {archiveFixture} from './archive.fixture.ts'
import {usageDirectory} from './directory.fixture.ts'

test('历史汇总、分页、权限、故障与取消', async ({onTestFinished}) => {
  const root = usageDirectory(onTestFinished)
  const stores=new Map()
  async function open(name:string){
   if(stores.has(name))return stores.get(name)
   const db=new Store(new Metrics());await db.open(join(root,name+'.db'),1);stores.set(name,db);return db
  }
  const db={hot:await open('hot'),summary:await open('summary'),cold:open}
  const ledger=new Ledger(db,e=>({version:'v1',formula:'test',lines:[],warnings:[],estimate:e.measures.output?.value==null?null:{currency:'USD',amount:'0.000001'}}),{enabled:false,archiveGate:archiveFixture(db)})
  const now=Date.now(),signal=new AbortController().signal
  const execution={machine:'m',node:'n',engine:'pi',account:'a',accountType:'pi',session:'S',task:'T',model:'atlas',purpose:'chat'}
  function event(i:number):any{
   return {v:1,eventId:'event'+i,logicalId:'call'+i,attempt:1,revision:1,requestId:'req'+i,source:'pi',identity:'local' as const,grain:'request' as const,occurredAt:now-2*day-i,
    execution,status:'success' as const,raw:{input:0},normalizer:'pi1',measures:{input:{value:0,quality:'reported' as const},output:{value:i,quality:'reported' as const}},
    timings:[{scope:'request',at:'host',ms:{sent:1,text:10,last:30,end:40}}]}
  }
  async function settle(){
   for(let i=0;i<200;i++){
    const b=await ledger.queue.backlog();assert.equal(b.dead,0)
    if(!b.pending){while(await ledger.flush()){};return}
    await wait(20)
   }
   throw Error('pending')
  }
  const access={revision:'one',monitor:true,export:true,scope:(f:any)=>f.machine==='m'&&f.account==='a'&&f.session!=='forbidden',allows:(x:any)=>x.machine==='m'&&x.account==='a'&&x.session!=='forbidden'}
  let revokeAfter=Infinity
  const port=createUsagePort(ledger,async()=>{if(--revokeAfter===0)access.export=false;return access})
  const filter={machine:'m',account:'a',days:180 as const,session:'S',descendants:true}
  const q={filter,page:1}
  async function submit(e:any){assert.equal(await ledger.submit(e),'committed')}
  try{
   await ledger.start()
   for(let i=0;i<42;i++){
    const e=event(i)
    if(i===1)e.actual={currency:'EUR',amount:'1.123456789'}
    if(i===2)e.actual={currency:'USD',amount:'2'}
    if(i===3)e.measures={output:{value:null,quality:'unknown'}}
    if(i===4)e.status='failed'
    if(i===5)e.execution={...execution,session:'D',parent:'S',task:'child',purpose:'delegate'}
    if(i===6)e.execution={...execution,account:'blocked'}
    if(i===7)e.execution={...execution,session:'forbidden',parent:'S'}
    if(i===8)e.grain='turn'
    if(i===9){e.occurredAt=now-110*day;e.execution={...execution,task:'historical'}}
    if(i===10)e.occurredAt=now-40*day
    await submit(e)
   }
   await settle()
   assert.equal(await ledger.expire(),1)
   let scans=0
   const original=db.summary.read.bind(db.summary)
   db.summary.read=(steps:any,...rest:any[])=>{if(steps.some((s:any)=>s.sql.includes('FROM totals')))scans++;return original(steps,...rest)}
   const first=await port.query(q,signal),bound={...q,snapshot:first.snapshot}
   assert.equal(first.sessionlessRequests,0)
   assert.equal(first.totals.requests,39);assert.equal(first.own.requests,38);assert.equal(first.children,1)
   assert.equal(first.totals.input,null);assert.equal(first.totals.reported,null);assert.equal(first.totals.estimate,38)
   assert.deepEqual(first.totals.amounts!.filter(v=>v.kind==='actual').map(v=>v.nano).sort(),['1123456789','2000000000'])
   assert.equal(first.totals.risks,2);assert.equal(first.totals.missing,1)
   assert.equal(first.tasks.find(t=>t.name==='child')!.models[0].totals.requests,1)
   const before=scans;assert(before>0)
   const grant=access.allows
   access.allows=x=>grant(x)&&x.task!=='historical'
   await assert.rejects(port.query(bound,signal),Denied)
   access.allows=grant
   const ids=first.rows.map(r=>r.id)
   assert.equal((await port.detail(bound,ids[0],signal)).durationMs,39)
   const exported=JSON.parse(await port.exportPage(bound,signal))
   assert.equal(exported.rows.length,10);assert(!JSON.stringify(exported).includes('requestId'))
   while(await ledger.archive()){}
   assert.equal((await read(db.hot,'SELECT count(*) AS n FROM detail'))[0].n,0)
   assert.equal((await port.detail(bound,ids[0],signal)).measures[0].value,0)
   let page=first,index=1
   while(page.hasNext){
    page=await port.query({...bound,page:++index},signal)
    assert.equal(page.totals.requests,39);assert(page.rows.length>0)
    ids.push(...page.rows.map(r=>r.id))
   }
   assert.equal(ids.length,38);assert.equal(new Set(ids).size,38);assert.equal(scans,before)
   await assert.rejects(port.detail(bound,ids.at(-1)!,signal),Denied)
   await assert.rejects(port.query({...bound,filter:{...filter,risk:true}},signal),Denied)
   await assert.rejects(port.query({...q,snapshot:'unknown'},signal),Denied)
   await assert.rejects(port.query({...q,filter:{...filter,account:'blocked'}},signal),Denied)
   const risk=await port.query({...q,filter:{...filter,risk:true}},signal)
   assert.equal(risk.totals.requests,2);assert.equal(risk.rows.length,2);assert.equal(risk.totals.estimate,1)
   const child=await port.query({...q,filter:{...filter,allAccounts:true,purpose:'delegate',engine:'pi',task:'child',model:'atlas'}},signal)
   assert.equal(child.totals.requests,1);assert.equal(child.own.requests,0)

   revokeAfter=4;await assert.rejects(port.exportPage(bound,signal),Denied);access.export=true
   const clock=Date.now
   try{Date.now=()=>clock()+61000;await assert.rejects(port.query(bound,signal),Denied)}finally{Date.now=clock}
   const backlog=ledger.queue.backlog.bind(ledger.queue)
   ledger.queue.backlog=async()=>({...await backlog(),dead:1})
   const partial=await port.query(q,signal)
   assert.equal(partial.coverage,'partial');assert.equal(partial.delayMs,null);assert.equal(partial.updated,null)
   ledger.queue.backlog=backlog
   access.monitor=false
   const restricted=await port.query(q,signal)
   assert.equal(restricted.coverage,'restricted');assert.equal(restricted.backlog,null);assert.equal(restricted.updated,null);assert.equal(restricted.delayMs,null)
   access.revision='two'
   await assert.rejects(port.exportPage({...q,snapshot:restricted.snapshot},signal),Denied)
   const cold=db.cold;db.cold=async()=>{throw Error('offline')}
   await assert.rejects(port.query(q,signal),/partition unavailable/);db.cold=cold
   const fresh=await port.query(q,signal)
   await submit({...event(0),eventId:'correction',revision:2,raw:{input:1}});await settle()
   await assert.rejects(port.detail({...q,snapshot:fresh.snapshot},ids[0],signal),/snapshot changed/)
   const standalone=event(100);delete (standalone.execution={...standalone.execution}).session
   await submit(standalone);await settle()
   const all={filter:{machine:'m',account:'a',days:180 as const},page:1}
   assert.equal((await port.query(all,signal)).sessionlessRequests,1)
   assert.equal((await port.query(q,signal)).sessionlessRequests,0)
   const old=event(101);old.occurredAt=now-300*day
   await submit(old);await settle()
   const base=(await port.query(all,signal)).totals.requests
   const year=await port.query({...all,filter:{...all.filter,days:365 as any}},signal)
   assert.equal(year.totals.requests,base+1);assert.equal(year.trend.length,365)
   assert(!year.rows.some(r=>r.time===new Date(old.occurredAt).toISOString()))
   assert(year.notices!.some(n=>n.includes('近 90 天')))
   await assert.rejects(port.query({...all,filter:{...all.filter,days:366 as any}},signal),Denied)
   const originalAllows=access.allows
   access.allows=x=>!!x.session&&originalAllows(x)
   try{assert.equal((await port.query(all,signal)).sessionlessRequests,0)}finally{access.allows=originalAllows}
   // The ledger source does not repeat its reported amounts in raw, so the detail page reads them from measures.
   const own=event(200);own.source='ledger';own.raw={};own.occurredAt=now
   own.measures={input:{value:7,quality:'reported'},output:{value:9,quality:'estimated'}}
   await submit(own);await settle()
   const latest=await port.query(all,signal),shown=await port.detail({...all,snapshot:latest.snapshot},latest.rows[0].id,signal)
   assert.deepEqual(shown.measures.filter(m=>m.value!=null).map(m=>[m.value,m.raw]),[[7,7],[9,null]])
   const cancelled=new AbortController();cancelled.abort();await assert.rejects(port.query(q,cancelled.signal),{name:'AbortError'})

  }finally{await ledger.stop();for(const store of stores.values())await store.close()}
}, 30000)
