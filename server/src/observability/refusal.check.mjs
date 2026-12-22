import assert from 'node:assert/strict'
import {createPipeline} from './pipeline.ts'
assert(globalThis.observationGuard && process.permission)
// Count-only functional replay. No elapsed time, time series, or performance verdict.
const turn=()=>new Promise(resolve=>setImmediate(resolve))
const at=Date.now()
const progress=new Int32Array(new SharedArrayBuffer(20))
const stages=()=>({dispatch:0,delivery:0,serial:0,analysis:0,append:0,returnAck:0})
let rejected=stages(),samples=stages(),emitted=0,first,batches=[0,0,0,0],acked=0
let startRSS=process.memoryUsage().rss,heap=0,buffers=0,pendingBytes=0
function memory(){
  const m=process.memoryUsage();heap=Math.max(heap,m.heapUsed);buffers=Math.max(buffers,m.arrayBuffers)
  pendingBytes=Math.max(pendingBytes,p.stats().bytes)
}
function sample(c){
  const oldest=acked+1
  if(oldest>Atomics.load(progress,4))c.dispatch++
  else if(Atomics.load(progress,3)>=oldest)c.returnAck++
  else if(Atomics.load(progress,2)>=oldest)c.append++
  else if(Atomics.load(progress,1)>=oldest)c.analysis++
  else if(Atomics.load(progress,0)>=oldest)c.serial++
  else c.delivery++
}
const p=createPipeline({progress,adaptiveMemory:true,batchSize:128,coalesceMs:750,analysis:{scope:{account:'local',node:'local',session:'local'}},onBatch:(records,seq)=>{
  acked=seq
  batches[records.length<128?0:records.length===128?1:records.length===256?2:3]++
}})
function emit(r){
  emitted++
  const ok=p.tryRecord(r)
  if(emitted%32===0)sample(samples)
  if(emitted%512===0)memory()
  if(ok)return
  sample(rejected)
  if(first)return
  const {accepted,confirmed,pending,inFlight,sequence}=p.stats()
  first={emitted,accepted,confirmed,pending,inFlight,sequence}
}
let next=0
async function lane(limit){
  while(next<limit){
    const id=next++
    emit({kind:'span',name:'session.switch',at,durationMs:id%20===0?501:1,ids:{traceId:`t${id}`,spanId:`s${emitted+1}`},...(id%20===1?{status:'failed'}:{})})
    for(let j=0;j<16;j++){
      await turn()
      emit({kind:'metric',name:j?'experience.gap':'experience.firstBody',at,value:1})
    }
  }
}
try{
  if(process.argv.includes('ready')){
    await Promise.all(Array.from({length:32},()=>lane(32)));await p.flush()
    assert.equal(p.stats().confirmed,544)
    next=emitted=0;batches=[0,0,0,0];first=undefined;rejected=stages();samples=stages()
  }
  const before=p.stats()
  await Promise.all(Array.from({length:32},()=>lane(1000)));await p.flush()
  const after=p.stats()
  const confirmed=after.confirmed-before.confirmed,priorityConfirmed=after.priorityConfirmed-before.priorityConfirmed
  const {reserveRejected,reserveBothInFlight,reserveSlotAvailable,pending,lost,invalid,byteRejected,capacityRejected}=after
  assert.equal(emitted,17000);assert.equal(confirmed+reserveRejected,emitted)
  assert.equal(reserveBothInFlight+reserveSlotAvailable,reserveRejected)
  assert.equal(priorityConfirmed,100);assert.equal(pending+lost+invalid+byteRejected+capacityRejected,0)
  if(first){assert(first.pending>=3276);assert.equal(first.pending,first.accepted-first.confirmed)}
  assert.equal(Object.values(rejected).reduce((a,b)=>a+b),reserveRejected)
  assert.equal(Object.values(samples).reduce((a,b)=>a+b),531)
  memory()
  console.log(JSON.stringify({samples,rejected,heap,buffers,pendingBytes,startRSS,endRSS:process.memoryUsage().rss,maxRSSKiB:process.resourceUsage().maxRSS,emitted,confirmed,reserveRejected,reserveBothInFlight,reserveSlotAvailable,priorityConfirmed,first,batches}))
}finally{await p.close()}
