import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readdirSync,statSync} from 'node:fs'
import {setTimeout as pause} from 'node:timers/promises'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,day,read} from './ledger.ts'
import {Queries} from './query.ts'
import {noop} from './v1.ts'
const n=Number(process.argv[2]??300),width=Number(process.argv[3]??10)
assert(Number.isInteger(n)&&n>=100&&n<=10000&&Number.isInteger(width)&&width>=1&&width<=100)
const now=()=>performance.now(),bytes=()=>readdirSync('.').filter(x=>x.includes('.db')).reduce((a,x)=>a+statSync(x).size,0)
function stats(a){a.sort((x,y)=>x-y);return Object.fromEntries([50,95,99,100].map(p=>[p,+a[Math.ceil(a.length*p/100)-1].toFixed(3)]))}
const epoch=Date.now()-2*day
function event(i){return {v:1,eventId:'e'+i,logicalId:'l'+i,attempt:1,revision:1,requestId:'r'+i,source:'pi',identity:'local',grain:'request',occurredAt:epoch+i,execution:{machine:'m',node:'n',account:'a',accountType:'pi',engine:'pi',purpose:'main',session:'s'+(i%100),model:'fixture'},status:'success',raw:{output:5},normalizer:'pi1',measures:{output:{value:5,quality:'reported'}}}}
async function stage(name,sink,ledger,metrics){
 const gapsFirst=[],stream=[],batches=[]
 console.log(JSON.stringify({phase:name,at:Date.now(),pid:process.pid}))
 const cpu=process.cpuUsage(),start=now(),elapsed=[],sync=[],gaps=[],accept={},baseline=bytes();let prev=start
 const timer=setInterval(()=>{const t=now();gaps.push(t-prev);prev=t},2)
 try{
 for(let i=0;i<n;i+=width){
  // Synthetic stream canary, not a real provider or renderer. Use identical scheduling for controls.
  const begin=now(),canary=(async()=>{let last=begin;for(let c=0;c<10;c++){
   await new Promise(resolve=>setImmediate(resolve));const next=now();(c?stream:gapsFirst).push(next-last);last=next
  }})()
  const jobs=Array.from({length:Math.min(n-i,width)},async(_,j)=>{
  const e=event(i+j),t=now(),result=sink?.submit(e);sync.push(now()-t);const s=await result??'off';elapsed.push(now()-t);accept[s]=(accept[s]??0)+1
 });const launched=now();await Promise.all(jobs);const finished=now();await canary
 const batch={index:batches.length,first:i===0,syncSum:sync.slice(i).reduce((a,b)=>a+b,0),launch:launched-begin,total:finished-begin,canary:gapsFirst.at(-1),full:metrics?.full.at(-1),build:metrics?.build.at(-1),submit:stats(elapsed.slice(i))}
 batches.push(batch);await pause(0)}
 console.log(JSON.stringify({name,firstBatch:batches[0],batches,syncSum:stats(batches.map(x=>x.syncSum)),batchTotal:stats(batches.map(x=>x.total))}))
 const accepted=now(),q=ledger&&new Queries(ledger,async()=>({revision:'1',allows:()=>true,monitor:true,export:true})),pending=await q?.snapshot()
 if(q){while((await q.snapshot()).backlog){if(now()-accepted>60000)throw Error('did not drain');await pause(50)}}
 const drain=now()-accepted,usage=process.cpuUsage(cpu)
 const stages=metrics&&Object.fromEntries(Object.entries(metrics).map(([k,v])=>[k,{count:v.length,...(v.length?stats(v):{})}]))
 console.log(JSON.stringify({name,n,width,accept,stages,firstCanary:stats(gapsFirst),streamCanary:stats(stream),submitMs:stats(elapsed),syncMs:stats(sync),timer2ms:stats(gaps),perSecond:Math.round(n*1000/(accepted-start)),pending:pending?.backlog,drainMs:Math.round(drain),cpuMs:(usage.user+usage.system)/1000,rss:process.memoryUsage().rss,storageDelta:bytes()-baseline}))
 if(q){assert.equal(accept.committed,n);const summary=[],page=[],one=[];
 const countCold=async()=>Number((await read(ledger.db.hot,`SELECT count(*) n FROM head WHERE location<>'hot'`))[0].n)
 const before=await countCold(),mixStart=now(),mixed=[],exports=[],snap=[]
 // Separate phase: fixed request set; maintenance may move rows while cursors are active.
 const measure=async(a,fn)=>{const at=now();await fn();a.push(now()-at)}
 for(let j=0;j<4;j++)await Promise.all([
  measure(mixed,async()=>assert.equal((await q.summary({})).total.count,String(n))),
  measure(exports,async()=>{let text='';for await(const c of q.exportJson({limit:50}))text+=c;assert.equal(JSON.parse(text).length,n)}),
  measure(snap,async()=>assert.equal((await q.snapshot()).backlog,0))
 ])
 console.log(JSON.stringify({name,mixMs:now()-mixStart,mixedSummary:stats(mixed),exportMs:stats(exports),snapshotMs:stats(snap),moved:await countCold()-before}))
 for(let i=0;i<20;i++){
  let t=now();assert.equal((await q.summary({})).total.output,String(5*n));summary.push(now()-t)
  t=now();await q.page({limit:10});page.push(now()-t)
  t=now();assert.equal((await q.summary({session:'s0'})).total.count,String(Math.ceil(n/100)));one.push(now()-t)
 }console.log(JSON.stringify({name,summaryMs:stats(summary),sessionMs:stats(one),pageMs:stats(page),archived:(await read(ledger.db.hot,`SELECT count(*) n FROM head WHERE location<>'hot'`))[0].n}))}
 }finally{clearInterval(timer)}
}
import {archiveFixture} from './archivefixture.mjs'
import {sliceReporter} from './traceview.mjs'
const trace=process.argv.slice(5).includes('trace'),probing=process.argv.slice(5).includes('probe')
// Diagnostic only (never judged): split each FULL round trip of a producer batch at the
// points Storage already reports. One bounded row per batch; SQL text and ids are not kept.
class LaneProbe{
 rows=[];byId=new Map();open=new Set()
 metrics={tryEmit:(name,value,ids)=>{const row=ids&&this.byId.get(ids.operationId);if(row&&(name==='queueWait'||name==='write'))row[name]=value}}
 kind(steps,id){return id.startsWith('usage:admit:')?'admit':id.startsWith('tq:')?id.split(':')[1]:steps[0].sql.startsWith('DELETE FROM pending')?'summaryAck':'archive'}
 attach(db){
  const save=db.write.bind(db)
  db.write=async(steps,options)=>{
   const kind=this.kind(steps,options.id),job={kind},admit=kind==='admit'
   if(admit&&this.rows.length<10000){
    const ahead={};for(const x of this.open)ahead[x.kind]=(ahead[x.kind]??0)+1
    const row={ahead};this.rows.push(row);this.byId.set(options.id,row)
   }
   this.open.add(job);const at=now(),row=this.byId.get(options.id)
   try{
    return await save(steps,options)
   }finally{this.open.delete(job);if(row){row.total=now()-at;this.byId.delete(options.id)}}
  }
 }
 report(name,metrics){
  // other = total minus lane wait and worker round trip: copy and limit checks before the lane, settling after it.
  const round=x=>+x.toFixed(3),out=this.rows.map((r,i)=>({index:i,build:round(metrics.build[i]),laneWait:round(r.queueWait),worker:round(r.write),other:round(r.total-r.queueWait-r.write),total:round(r.total),ahead:r.ahead}))
  const fields=['build','laneWait','worker','other','total']
  console.log(JSON.stringify({probe:name,batches:out.length,stats:Object.fromEntries(fields.map(f=>[f,stats(out.map(x=>x[f]))])),rows:out}))
 }
}
await stage('off');await stage('noop',noop)
for(const enabled of process.argv[4]==='reverse'?[true,false]:[false,true]){
 const metrics={queue:[],build:[],batch:[],full:[],lookup:[],size:[],statements:[]}
 const probe=probing?new LaneProbe:undefined,stores=new Map();async function open(k){if(!stores.has(k)){const db=new Store(k==='hot'&&probe?probe.metrics:new Metrics());await db.open(join(process.cwd(),`${enabled}-${k}.db`),1);if(k==='hot')probe?.attach(db);stores.set(k,db)}return stores.get(k)}
 const db={hot:await open('hot'),summary:await open('summary'),cold:open}
 const reporter=sliceReporter(`load-${enabled?'archive':'full'}-${process.argv[4]==='reverse'?'r':'f'}`,trace)
 const ledger=new Ledger(db,()=>({estimate:null,version:'test',lines:[],formula:'none',warnings:[]}),{enabled,idleMs:100,batch:8,archiveGate:archiveFixture(db),...(reporter?{onSlice:reporter.onSlice}:{})},metrics)
 try{await ledger.start();await stage(enabled?'archive':'full',ledger,ledger,metrics);probe?.report(enabled?'archive':'full',metrics)}finally{reporter?.finish();await ledger.stop();for(const s of stores.values())await s.close()}
}
