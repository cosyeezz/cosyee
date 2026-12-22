import assert from 'node:assert/strict'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,day,read} from './ledger.ts'
import {archiveFixture} from './archivefixture.mjs'
import {Queries} from './query.ts'
import {sliceReporter} from './traceview.mjs'
const seconds=Number(process.argv[2]),reverse=process.argv[3]==='reverse',trace=process.argv.slice(2).includes('trace')
assert([8,60].includes(seconds))
const now=()=>performance.now(),epoch=Date.now()-2*day
function stats(a){return a.length?Object.fromEntries([50,95,99,100].map(p=>[p,+a.slice().sort((x,y)=>x-y)[Math.ceil(a.length*p/100)-1].toFixed(3)])):null}
for(const enabled of reverse?[true,false]:[false,true]){
 const stores=new Map()
 async function open(key){if(!stores.has(key)){const s=new Store(new Metrics());await s.open(join(process.cwd(),`${enabled}-${key}.db`),1);stores.set(key,s)}return stores.get(key)}
 const db={hot:await open('hot'),summary:await open('summary'),cold:open}
 const reporter=sliceReporter(`catchup-${seconds}-${enabled?'archive':'full'}-${reverse?'r':'f'}`,trace)
 const ledger=new Ledger(db,()=>({estimate:null,version:'fixture',lines:[],formula:'none',warnings:[]}),{enabled,idleMs:100,batch:8,archiveGate:archiveFixture(db),...(reporter?{onSlice:reporter.onSlice}:{})})
 const q=new Queries(ledger,async()=>({revision:'1',allows:()=>true,monitor:true,export:true}))
 const write=async i=>assert.equal(await ledger.submit({v:1,eventId:'e'+i,logicalId:'l'+i,attempt:1,revision:1,requestId:'r'+i,source:'pi',identity:'local',grain:'request',occurredAt:epoch+i,execution:{machine:'m',node:'n',account:'a',accountType:'pi',engine:'pi',purpose:'main',session:'s'+(i%32),model:'fixture'},status:'success',raw:{output:5},normalizer:'pi1',measures:{output:{value:5,quality:'reported'}}}),'committed')
 const backlog=async()=>{const [r]=await read(db.hot,`SELECT count(*) n, min(t) oldest FROM detail WHERE t<=?`,Date.now()-day);return {n:r.n,age:r.oldest==null?null:Date.now()-day-r.oldest}}
 const samples=[],actions=[],metrics={}
 try{
  await ledger.start();await Promise.all(Array.from({length:32},(_,i)=>write(i)))
  const seed=now();while((await q.snapshot()).backlog){assert(now()-seed<30000);await wait(25)}
  const before=await backlog(),start=now(),deadline=start+1000*seconds
  console.log(JSON.stringify({enabled,seconds,reverse,start:Date.now(),before}))
  function schedule(name,rate,fn){
   const m=metrics[name]={planned:seconds*rate,ok:0,late:0,errors:{},times:[],lag:[]}
   for(let i=0;i<m.planned;i++){
    const at=start+i*1000/rate
    actions.push(wait(Math.max(0,at-now())).then(async()=>{
     const t=now();m.lag.push(t-at)
     try{await fn(i);m.ok++}catch(e){const reason=['summary changed','snapshot changed','partition unavailable'].includes(e.message)?e.message:e.name;m.errors[reason]=(m.errors[reason]??0)+1}
     finally{const end=now();m.times.push(end-t);if(end>deadline)m.late++}
    }))
   }
  }
  schedule('write',40,i=>write(i+32))
  schedule('page',20,async()=>assert.equal((await q.page({limit:10})).items.length,10))
  schedule('summary',15,async()=>{const {total}=await q.summary({});assert.equal(Number(total.output),5*Number(total.count))})
  schedule('export',2,async()=>{let s='';for await(const c of q.exportJson({until:epoch+32,limit:10}))s+=c;assert.equal(JSON.parse(s).length,32)})
  schedule('backlog',4,async()=>samples.push({...await backlog(),ms:now()-start}))
  await wait(Math.max(0,deadline-now()));const stop=await backlog(),stopAt=now()
  await Promise.all(actions)
  for(const m of Object.values(metrics)){m.times=stats(m.times);m.lag=stats(m.lag)}
  console.log(JSON.stringify({enabled,seconds,reverse,metrics,stop,stopMs:stopAt-start,samples}))
  let last=stop,elapsed=0,mark=0
  do{
   const snap=await q.snapshot();last=await backlog();elapsed=now()-deadline
   if(elapsed>=mark){console.log(JSON.stringify({enabled,elapsed,last,backlog:snap.backlog}));mark+=5000}
   if(!snap.backlog&&(!enabled||!last.n))break
   await wait(250)
  }while(now()-deadline<600000)
  const total=(await q.summary({})).total
  console.log(JSON.stringify({enabled,seconds,reverse,elapsed,last,requests:total.count,output:total.output,end:Date.now()}))
  assert.equal(Number(total.count),32+40*seconds);assert.equal(Number(total.output),5*Number(total.count))
  assert.equal(last.n,enabled?0:32+40*seconds)
  for(const m of Object.values(metrics))assert.equal(m.ok,m.planned)
 }finally{reporter?.finish();await ledger.stop();for(const store of stores.values())await store.close()}
}
