import assert from 'node:assert/strict'
import {cpus} from 'node:os'
import {setTimeout as sleep} from 'node:timers/promises'
import {createObservability} from './service.ts'

assert(globalThis.observationGuard)
const streams=4, periodMs=50, ticks=60000/periodMs, warmTicks=100
const scope={account:'test',node:'test',session:'test'}
const principal={...scope,subject:'test'}

// Windows loadavg is always zero. Use all logical CPUs' cumulative times instead.
function machine(){
  const cores=cpus()
  let total=0,idle=0
  for(const {times} of cores){
    total+=times.user+times.nice+times.sys+times.irq+times.idle
    idle+=times.idle
  }
  return {cores:cores.length,total,idle}
}
function mark(){return {at:performance.now(),cpu:process.cpuUsage()}}
function interval(a,b){
  const wallMs=b.at-a.at
  const cpuMs=(b.cpu.user-a.cpu.user+b.cpu.system-a.cpu.system)/1000
  return {wallMs,cpuMs,corePct:wallMs>0?100*cpuMs/wallMs:null}
}
async function until(deadline){
  let left
  while((left=deadline-performance.now())>0)await sleep(Math.ceil(left))
}

async function arm(pair,enabled){
  const service=enabled?createObservability({scope,services:['Web'],auto:true,
    resolve:()=>({...principal,expiresAt:Date.now()+60000,purposes:['query'],revoked:false})}):null
  function emit(){
    const at=Date.now()
    let admitted=0
    for(let stream=0;stream<streams;stream++){
      const tag='s'+stream
      if(service?.sink.tryRecord({kind:'metric',name:'experience.gap',value:periodMs,at,ids:{operationId:tag}}))admitted++
    }
    return admitted
  }
  try{
    // Equal sample count even if Worker startup delays a warm-up tick.
    const warmStart=performance.now()
    for(let i=0;i<warmTicks;i++){
      await until(warmStart+i*periodMs)
      emit()
    }
    await until(warmStart+warmTicks*periodMs)
    if(service)await service.overview(principal)
    const before=service?.stats()
    if(before){
      assert.equal(before.accepted,warmTicks*streams)
      assert.equal(before.confirmed,before.accepted)
      assert.equal(before.dropped,0)
    }

    const cost=[],loadStart=machine(),start=mark()
    let admitted=0,maxWakeDelayMs=0
    // Slots are [0,50), ... [59950,60000). Never replay expired slots in a burst.
    for(let i=0;i<ticks;i++){
      const deadline=start.at+i*periodMs
      if(i)await until(deadline)
      const now=performance.now()
      maxWakeDelayMs=Math.max(maxWakeDelayMs,now-deadline)
      i=Math.floor((now-start.at)/periodMs)
      if(i>=ticks)break
      admitted+=emit()
      cost.push(performance.now()-now)
    }
    await until(start.at+ticks*periodMs)
    const activeEnd=mark()
    // overview -> snapshot -> flush, then one authorized query. No query on the off arm.
    if(service)await service.overview(principal)
    const end=service?mark():activeEnd
    const loadEnd=machine(),after=service?.stats()
    const total=loadEnd.total-loadStart.total,idle=loadEnd.idle-loadStart.idle
    const machineBusyPct=loadStart.cores===loadEnd.cores && total>0 && idle>=0 && idle<=total?100*(1-idle/total):null
    const emitted=cost.length*streams
    const pipeline=after?{attempts:emitted,admitted,rejected:emitted-admitted,
      accepted:after.accepted-before.accepted,confirmed:after.confirmed-before.confirmed,
      dropped:after.dropped-before.dropped,lost:after.lost-before.lost,pending:after.pending,
      overflow:after.overflow-before.overflow,filtered:after.filtered-before.filtered,
      futureRejected:after.futureRejected-before.futureRejected,restarts:after.restarts-before.restarts}:null
    cost.sort((a,b)=>a-b)
    const result={pair,enabled,warmSamples:warmTicks*streams,plannedTicks:ticks,actualTicks:cost.length,
      missedTicks:ticks-cost.length,emitted,maxWakeDelayMs,p95Ms:cost[Math.ceil(cost.length*.95)-1]??null,
      interaction:interval(start,activeEnd),flushQuery:service?interval(activeEnd,end):null,
      inclusive:interval(start,end),pipeline,logicalCpus:loadStart.cores,machineBusyPct}
    console.log(JSON.stringify(result))
    return result
  } finally {await service?.close()}
}

// Paired normal minus off, two-sided Student t(4), not independent arm intervals.
function paired(deltas){
  assert.equal(deltas.length,5)
  const mean=deltas.reduce((a,b)=>a+b,0)/5
  const se=Math.sqrt(deltas.reduce((s,x)=>s+(x-mean)**2,0)/(4*5))
  const margin=2.7764451051977987*se
  return {deltas,mean,ci95:[mean-margin,mean+margin]}
}
const active=[],inclusive=[]
let complete=true
for(let pair=0;pair<5;pair++){
  const arms=[]
  for(const enabled of pair%2?[true,false]:[false,true])arms[Number(enabled)]=await arm(pair,enabled)
  const [off,normal]=arms,p=normal.pipeline
  active.push(normal.interaction.corePct-off.interaction.corePct)
  inclusive.push(normal.inclusive.corePct-off.inclusive.corePct)
  complete &&= !off.missedTicks && !normal.missedTicks && p.admitted===normal.emitted &&
    p.accepted===p.admitted && p.confirmed===p.accepted && !p.pending && !p.dropped && !p.lost && !p.futureRejected && !p.restarts
}
console.log(JSON.stringify({complete,interactionDeltaCorePp:paired(active),inclusiveDeltaCorePp:paired(inclusive)}))
assert(complete,'incomplete workload or pipeline coverage; do not accept CPU comparison')
