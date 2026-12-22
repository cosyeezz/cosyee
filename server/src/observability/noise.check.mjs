import assert from 'node:assert/strict'
import {PerformanceObserver} from 'node:perf_hooks'
import {cpus} from 'node:os'
import {Worker} from 'node:worker_threads'
import {stream,series,order,matrix} from './bench-fixtures.mjs'
import {createPipeline} from './pipeline.ts'
import {noop} from '../../../shared/src/observability/v1/index.ts'
assert(globalThis.observationGuard && process.permission)
const mode=process.argv[2]
const period=Number(process.argv[3]??2)
assert([0,2,5,10].includes(period))
assert(['diagnose','fixed','poll','coverage','wake','warm'].includes(mode))
function host(){let idle=0,total=0;for(const {times:t} of cpus()){idle+=t.idle;total+=t.idle+t.user+t.nice+t.sys+t.irq}return {idle,total}}
const log=v=>console.log(JSON.stringify(v))
// seq=0 is already acknowledged at startup: exercise the real Worker and ACK path,
// never collect, append or claim a pipeline confirmation. Match batch thresholds, not payload cost.
function wakeOnly(){
 const w=new Worker(new URL('./worker.ts',import.meta.url),{workerData:{storage:'memory',analysis:{scope:{node:'local',account:'local',session:'local'}}}})
 let pending=0,sent=0,acks=0,scheduled=false,timer,error
 w.on('error',e=>{error=e})
 w.on('message',m=>{if(m.ack===0)acks++;else error=Error('unexpected wake response');schedule()})
 function schedule(force=false){
  if(!pending||scheduled||sent-acks>=2)return
  if(!force && pending<128){timer??=setTimeout(()=>{timer=undefined;schedule(true)},750);return}
  clearTimeout(timer);timer=undefined;scheduled=true
  setImmediate(()=>{scheduled=false;while(pending&&sent-acks<2){pending-=Math.min(128,pending);sent++;w.postMessage({op:'batch',seq:0,records:[]})}})
 }
 return {tryRecord(){pending++;schedule();return true},batches:()=>acks,
  async flush(){const until=performance.now()+30000;while(pending||scheduled||acks!==sent){if(error)throw error;assert(performance.now()<until);schedule(true);await new Promise(resolve=>setImmediate(resolve))}},
  async close(){clearTimeout(timer);await w.terminate()}}
}
async function run(arm,concurrency,periodMs,count,round,fixture=matrix(false)[2]){
 const load={...fixture,concurrency,periodMs,pollDeadlines:['poll','warm'].includes(mode)}
 const pipe='CDEG'.includes(arm)?createPipeline({storage:'EG'.includes(arm)?'temporary':'memory',batchSize:128,coalesceMs:750,analysis:{scope:{node:'local',account:'local',session:'local'}},faults:arm==='E'?{delayMs:5}:undefined}):null
 const wake=arm==='W'?wakeOnly():null
 const sink=pipe??wake??(arm==='B'?noop:null)
 try{
  const warmup=mode==='warm'?512:64
  await stream(load,warmup,sink,arm==='D',0);await (pipe??wake)?.flush()
  const wakeBefore=wake?.batches()
  const before=pipe?.stats(),gc=series(),observer=new PerformanceObserver(list=>{for(const e of list.getEntries())gc.add(e.duration)})
  if(mode==='diagnose'){load.diagnostics={scan:series(),2:series(),4:series()};observer.observe({entryTypes:['gc']})}
  const start=host(),begin=performance.now()
  const report=await stream(load,count,sink,arm==='D',0)
  const elapsedMs=performance.now()-begin,end=host()
  await (pipe??wake)?.flush()
  for(const e of observer.takeRecords())gc.add(e.duration)
  observer.disconnect()
  const row={mode,fixture,warmup,arm,round,batches:wake?wake.batches()-wakeBefore:pipe?pipe.stats().sequence-before.sequence:0,periodMs,concurrency,elapsedMs,hostPct:100*(1-(end.idle-start.idle)/(end.total-start.total)),...report()}
  if(load.diagnostics){row.gc=gc.report();for(const [k,s] of Object.entries(load.diagnostics))row[k]=s.report()}
  if(pipe){const after=pipe.stats();row.storage=after.storage
   for(const k of ['confirmed','filtered','overflow','capacityRejected','reserveRejected','byteRejected','committedPriorityDetails','lost','detailOmitted','sampledOut','skippedWrites','committedInputs','committedDetails','priorityAccepted','priorityRejected','priorityConfirmed','priorityLost'])row[k]=after[k]-before[k]
   assert.equal(row.confirmed+row.lost,row.accepted);assert.equal(row.rejected,row.filtered+row.overflow);assert.equal(row.priorityAttempts,row.priorityConfirmed+row.priorityLost+row.priorityRejected)
   assert.equal(row.overflow,row.capacityRejected+row.reserveRejected+row.byteRejected)
   row.confirmationPct=100*row.confirmed/row.attempts
   row.persistenceUnconfirmed=after.persistenceUnconfirmed-before.persistenceUnconfirmed
   if('EG'.includes(arm)){
    assert.equal(after.storage,'temporary');assert.equal(row.confirmed,row.committedInputs)
    assert(row.committedPriorityDetails>=row.injectedSlow+row.injectedFailed-row.priorityRejected-row.priorityLost)
   }
  }
  assert.equal(row.completed,count);assert.equal(row.failed+row.exceptions,0);log(row);return row
 }finally{await (pipe??wake)?.close()}
}
if(mode==='diagnose'){
 for(let round=0;round<3;round++)for(const c of round%2?[8,32]:[32,8])await run('A',c,0,2000,round)
}else if(mode==='coverage'){
 for(const fixture of matrix(false))for(let round=0;round<5;round++){
  const checks=new Set()
  for(const arm of order(0x72ad+round*7919).filter(a=>'DEG'.includes(a))){
   const row=await run(arm,fixture.concurrency,period,1000,round,fixture)
   checks.add(row.checksum)
  }
  assert.equal(checks.size,1)
 }
}else{
 const pairs=[]
 for(let round=0;round<5;round++){
  const rows={}
  for(const id of order(0x72ad+round*7919).filter(a=>(mode==='wake'?'AHBCD':'AHBC').includes(a))){
   const arm=mode==='wake'&&id==='D'?'W':id
   rows[arm]=await run(arm,32,2,1000,round)
  }
  assert.equal(new Set(Object.values(rows).map(r=>r.checksum)).size,1);pairs.push(rows)
 }
 for(const arm of mode==='wake'?'HBCW':'HBC')for(const metric of ['totalMs','gapMs','firstTextMs']){
  const diffs=pairs.map(p=>p[arm][metric].p95-p.A[metric].p95),mean=diffs.reduce((a,b)=>a+b)/5
  const margin=2.77645*Math.sqrt(diffs.reduce((a,b)=>a+(b-mean)**2,0)/20)
  log({versusA:arm,metric,diffs,mean,ci95:[mean-margin,mean+margin],maxAbs:Math.max(...diffs.map(Math.abs))})
 }
}
