import assert from 'node:assert/strict'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,day,read} from './ledger.ts'
import {Queries} from './query.ts'
import {Collector} from './collect.ts'
import {archiveFixture} from './archivefixture.mjs'
import {sliceReporter} from './traceview.mjs'
const clock=()=>performance.now(),epoch=Date.now()-3*day
const stats=a=>a.length?Object.fromEntries([50,95,99,100].map(p=>[p,+a.slice().sort((x,y)=>x-y)[Math.ceil(a.length*p/100)-1].toFixed(3)])):null
const trace=process.argv.slice(2).includes('trace')
for(const enabled of process.argv[2]==='reverse'?[true,false]:[false,true]){
 const stores=new Map()
 async function open(id){if(!stores.has(id)){const store=new Store(new Metrics());await store.open(join(process.cwd(),`${enabled}-${id}.db`),1);stores.set(id,store)}return stores.get(id)}
 const hot=await open('hot'),storesForRun={hot,summary:await open('summary'),cold:open}
 const reporter=sliceReporter(`mixed-${enabled?'archive':'full'}-${process.argv[2]==='reverse'?'r':'f'}`,trace)
 const ledger=new Ledger(storesForRun,()=>({version:'fixture',estimate:null,lines:[],formula:'none',warnings:[]}),{enabled,idleMs:100,batch:8,archiveGate:archiveFixture(storesForRun),...(reporter?{onSlice:reporter.onSlice}:{})})
 const collector=new Collector(ledger),queries=new Queries(ledger,async()=>({revision:'r',allows:()=>true,monitor:true,export:true}))
 const cold=async()=>Number((await read(hot,"SELECT count(*) n FROM head WHERE location NOT IN ('hot','expired')"))[0].n)
 const push=[],page=[],health=[],exports=[],summary=[],windows=[]
 let changes=0,peak=0
 async function batch(offset){await Promise.all(Array.from({length:10},async(_,j)=>{
  const i=offset+j,start=clock(),id=collector.begin({source:'pi',requestId:`r${i}`,logicalId:`l${i}`,attempt:1,occurredAt:epoch+i,execution:{machine:'m',node:'n',account:'a',accountType:'synthetic',engine:'cli',session:'s'+i,purpose:'main',model:'fixture'}})
  assert.equal(await collector.push(id,{type:'message_end',message:{role:'assistant',usage:{input:2,cacheRead:0,cacheWrite:0,output:5}}},{sequence:1,status:'success'}),'committed');collector.release(id);push.push(clock()-start)
 }))}
 async function drain(){const t=clock();while((await queries.snapshot()).backlog){assert(clock()-t<30000);await wait(25)}}
 async function timed(samples,fn){const t=clock();await fn();samples.push(clock()-t)}
 try{
  await ledger.start()
  for(let i=0;i<200;i+=10)await batch(i)
  await drain();push.length=0
  const start=clock(),before=await cold(),cpu=process.cpuUsage(),mem=process.memoryUsage();let last=before,scans=0,rss=mem.rss
  const db=ledger.db.summary,original=db.read.bind(db)
  db.read=(steps,...args)=>{if(steps[0].sql==='SELECT seq FROM aggregateWatermark')scans++;return original(steps,...args)}
  // Fixed pre-existing export range, concurrent new writes with distinct sessions.
  for(let round=0;round<100;round++){
   const tasks=[batch(200+round*10),timed(page,async()=>assert.equal((await queries.page({limit:10})).items.length,10)),timed(health,async()=>{const snap=await queries.snapshot();assert.equal(snap.dead,0);peak=Math.max(peak,snap.backlog)})]
   if(round%4===0)tasks.push(timed(exports,async()=>{let result='';for await(const part of queries.exportJson({until:epoch+200,limit:50}))result+=part;assert.equal(JSON.parse(result).length,200)}))
   if(round%5===0)tasks.push(timed(summary,async()=>{try{const {total}=await queries.summary({});const n=Number(total.count);assert(n>=200&&n<=210+round*10);assert.equal(total.output,String(5*n));assert.equal(total.input,String(2*n));assert.equal(total['output.known'],total.count)}catch(error){if(error.message!=='summary changed')throw error;changes++}}))
   await Promise.all(tasks);rss=Math.max(rss,process.memoryUsage().rss)
   if(round%10===9){const n=await cold();windows.push({round,moved:n-last,elapsed:clock()-start});last=n}
   if(round!==99)await wait(30)
  }
  db.read=original
  const cpuUsage=process.cpuUsage(cpu),end=clock(),pending=(await queries.snapshot()).backlog;await drain()
  const total=await queries.summary({});assert.equal(total.total.count,'1200');assert.equal(total.total.output,'6000')
  console.log(JSON.stringify({enabled,pid:process.pid,windows,cpuUsage,rssStart:mem.rss,rssSampleMax:rss,watermarkReads:scans,submitted:push.length,submit:stats(push),page:stats(page),health:stats(health),export:stats(exports),summaryAttempts:stats(summary),changes,peak,pending,duration:end-start,drain:clock()-end,moved:last-before}))
  assert.equal(push.length,1000);assert(enabled?windows.slice(1,-1).some(w=>w.moved>0):last===before)
 }finally{reporter?.finish();await ledger.stop();for(const store of stores.values())await store.close()}
}
