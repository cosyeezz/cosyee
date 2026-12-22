import { Worker } from 'node:worker_threads'
import { pack } from './transport.ts'
import { projectObservation } from '../../../shared/src/observability/v1/registry.ts'
import type { Observation } from '../../../shared/src/observability/v1/index.ts'
import { priority } from './aggregate.ts'
import { retentionStats, type Query, type Retention, type RetentionOptions } from './retention.ts'

import type { AnalysisRequest, AnalysisOptions } from './analysis.ts'
import type { HistoryRequest, Persistence } from './history.ts'

export type WorkerOptions=RetentionOptions & {
  analysis?:AnalysisOptions
  history?:{file:string;started:number;diskBytes?:number}
  faults?:{delayMs?:number;crashes?:number}
}
export type PipelineOptions=WorkerOptions & {
  normalRate?:number;coalesceMs?:number;enabled?:boolean;capacity?:number;maxBytes?:number;batchSize?:number;timeoutMs?:number
  // Isolated diagnostics only; no payloads or business identifiers.
  timing?:{data:Float64Array;size:number;omitted:number}
  adaptiveMemory?:boolean // opt in to larger memory sends when batchSize was explicit
  progress?:Int32Array // optional shared batch watermarks, synthetic count probes only
  onNotice?:()=>void
  onBatch?:(records:readonly Observation[],sequence:number)=>void
}
type Page=Awaited<ReturnType<Retention['snapshot']>> & {result?:unknown;denied?:boolean;invalid?:boolean;persistence?:Persistence}
type Batch={records:Observation[];bytes:number;urgent:number}
const bounded=(value:number|undefined,max:number)=>Number.isFinite(value)?Math.max(1,Math.min(max,Math.floor(value!))):max
const stableMs=600_000
const empty=():Page=>({series:[],records:[],windows:[],nextCursor:null})

export function createPipeline(options:PipelineOptions={}){
  const capacity=bounded(options.capacity,4096),maxBytes=bounded(options.maxBytes,2*1024**2)
  const batchSize=bounded(options.batchSize,128),timeout=bounded(options.timeoutMs,30_000)
  // Rate-limiting is opt-in. The service batches ordinary samples without filtering them.
  const rate=options.normalRate===undefined ? Infinity : bounded(options.normalRate,4096)
  const burst=Math.max(256,rate)
  let tokens=burst, sampledAt=performance.now()
  const config:WorkerOptions={analysis:options.analysis,history:options.history,seriesLimit:bounded(options.seriesLimit,512),
    ringBytes:bounded(options.ringBytes??2*1024**2,8*1024**2),faults:options.faults}
  const adaptive=batchSize===128 && (options.adaptiveMemory??options.batchSize===undefined)
  const ordinary=Math.max(1,Math.floor(capacity*.8)),ordinaryBytes=maxBytes*.8
  // Parallel arrays: a wrapper object per sample would only feed the garbage collector.
  const queue=new Array<Observation|undefined>(capacity),sizes=new Int32Array(capacity),urgents=new Uint8Array(capacity)
  const sent=new Map<number,Batch>()
  let head=0,length=0,pending=0,bytes=0,sequence=0,scheduled=false,recording=false
  let failures=0,startedAt=0
  let worker:Worker|undefined,timer:NodeJS.Timeout|undefined,retry:NodeJS.Timeout|undefined
  let closing:Promise<void>|undefined,query:((page:Page)=>void)|undefined
  let state=options.enabled===false?'disabled':'running'
  let storage={futureRejected:0,...retentionStats()}
  const totals={priorityAccepted:0,priorityConfirmed:0,priorityRejected:0,priorityLost:0,filtered:0,accepted:0,dropped:0,invalid:0,overflow:0,capacityRejected:0,reserveRejected:0,reserveBothInFlight:0,reserveSlotAvailable:0,byteRejected:0,lost:0,confirmed:0,workers:0,restarts:0,callbackErrors:0}
  const timing=options.timing
  // Ten scalars per batch: seq, count, send, posted, ack, five Worker marks.
  const waits=new Set<{target:number;done:()=>void}>()
  function stats(){
    return {...totals,...storage,state,pending,bytes,inFlight:sent.size,sequence}
  }
  function notify(){
    for(const wait of waits)if(totals.confirmed+totals.lost>=wait.target){waits.delete(wait);wait.done()}
  }
  function watch(){
    clearTimeout(timer)
    if(sent.size||query)timer=setTimeout(fail,timeout)
  }
  function fail(){
    const old=worker;worker=undefined;clearTimeout(timer)
    if(old)void old.terminate().catch(()=>{})
    totals.priorityLost=totals.priorityAccepted-totals.priorityConfirmed
    totals.lost+=pending;totals.dropped+=pending
    pending=bytes=length=head=0;queue.fill(undefined);sent.clear()
    // 只有接连失败才熔断；稳定运行过的线程重新计数。
    if(old && performance.now()-startedAt>=stableMs)failures=0
    if(failures>=3)state='open'
    else if(!closing){
      const delay=25*2**failures++
      totals.restarts++
      retry=setTimeout(()=>{retry=undefined;launch();schedule()},delay)
    }
    query?.(empty());query=undefined;notify()
  }
  function start(){
    const faults=config.faults
    const w=new Worker(new URL(import.meta.url.endsWith('.mjs')?'./observability-worker.mjs':'./worker.ts',import.meta.url),{workerData:{...config,timing:!!timing,progress:options.progress,
      faults:{...faults,crashes:(faults?.crashes??0)>totals.restarts?1:0}}})
    worker=w;totals.workers++;startedAt=performance.now()
    storage={futureRejected:0,...retentionStats()}
    w.on('error',()=>{if(worker===w)fail()})
    w.on('exit',()=>{if(worker===w)fail()})
    w.on('message',m=>{
      if(worker!==w)return
      if(m.failed)return fail()
      storage=m.stats
      if(m.page){query?.(m.page);query=undefined;watch();return}
      const batch=sent.get(m.ack)
      if(!batch)return
      if(timing){
        const i=(m.ack-timing.data[0])*10
        if(i>=0 && i<timing.size*10 && timing.data[i]===m.ack){
          timing.data[i+4]=performance.now()
          if(m.timing?.length===5)timing.data.set(m.timing,i+5)
          else timing.omitted++
        }
      }
      sent.delete(m.ack);pending-=batch.records.length;totals.confirmed+=batch.records.length
      bytes-=batch.bytes;totals.priorityConfirmed+=batch.urgent
      if(m.notice && options.onNotice)try{
        recording=true
        options.onNotice()
      }catch{totals.callbackErrors++}finally{recording=false}
      if(options.onBatch)try{
        recording=true
        Promise.resolve(options.onBatch(batch.records,m.ack)).catch(()=>{totals.callbackErrors++})
      }catch{totals.callbackErrors++}finally{recording=false}
      watch();notify();schedule()
    })
    return w
  }
  // Stored history records the run itself, so it cannot wait for the first sample.
  function launch(){
    if(config.history && state==='running' && !worker && !closing)try{start()}catch{fail()}
  }
  function beat(at:number){if(config.history)worker?.postMessage({op:'beat',at})}
  let coalesce:NodeJS.Timeout|undefined
  function schedule(immediate=false){
    if(scheduled||retry||!length||sent.size>=2)return
    if(options.coalesceMs && !immediate && length<batchSize && !waits.size && !closing){
      coalesce??=setTimeout(()=>{coalesce=undefined;schedule(true)},bounded(options.coalesceMs,1000))
      return
    }
    clearTimeout(coalesce);coalesce=undefined
    scheduled=true
    setImmediate(()=>{
      scheduled=false
      if(!length||retry)return
      try{
        const w=worker??start()
        while(length && sent.size<2){
          // Amortize window merging after the first ACK proves readiness.
          const limit=adaptive && totals.confirmed && length>=256
            ? (length>=512?512:256) : batchSize
          const records:Observation[]=[],batch:Batch={records,bytes:0,urgent:0}
          while(length && records.length<limit){
            records.push(queue[head]!);batch.bytes+=sizes[head]!;batch.urgent+=urgents[head]!
            queue[head]=undefined;head=(head+1)%capacity;length--
          }
          sent.set(++sequence,batch)
          if(options.progress)Atomics.store(options.progress,4,sequence)
          const send=timing?performance.now():0
          const packed=records.length>=128?pack(records):undefined
          if(packed)w.postMessage({op:'batch',seq:sequence,packed},[packed.values.buffer as ArrayBuffer])
          else w.postMessage({op:'batch',seq:sequence,records})
          if(timing){
            const i=timing.size*10
            if(i+10<=timing.data.length && timing.size<2048){
              timing.data[i+3]=performance.now();timing.data[i]=sequence
              timing.data[i+1]=records.length;timing.data[i+2]=send;timing.size++
            }else timing.omitted++
          }
        }
        watch()
      }catch{fail()}
    })
  }
  function drop(reason?:'invalid'|'overflow'){
    totals.dropped++;if(reason)totals[reason]++;return false
  }
  function tryRecord(raw:Observation):boolean{
    if(state!=='running'||closing||recording)return drop()
    recording=true
    try{
      const record=projectObservation(raw)
      if(!record||closing)return drop('invalid')
      const urgent=priority(record)
      if(pending>=capacity){
        totals.capacityRejected++
        if(urgent)totals.priorityRejected++
        return drop('overflow')
      }
      if(rate!==Infinity && !urgent && record.kind!=='event' && record.name!=='resource.diskFreePercent'){
        const now=performance.now()
        tokens=Math.min(burst,tokens+(now-sampledAt)*rate/1000)
        sampledAt=now
        if(tokens<1){totals.filtered++;return drop()}
        tokens--
      }
      const normal=!urgent
      if(normal && pending>=ordinary){
        totals.reserveRejected++
        // Snapshot at refusal, not a claim about Worker CPU or ACK transit time.
        if(sent.size===2)totals.reserveBothInFlight++
        else totals.reserveSlotAvailable++
        return drop('overflow')
      }
      // Upper bound for the projected schema (ASCII IDs/labels). Keep serialization off the producer.
      let size=256+(record.labels?256:0)+(record.context?3328:0)
      if(record.ids)for(const key in record.ids)size+=key.length+record.ids[key]!.length+16
      if(bytes+size>(normal?ordinaryBytes:maxBytes)){
        totals.byteRejected++
        if(urgent)totals.priorityRejected++
        return drop('overflow')
      }
      if(urgent)totals.priorityAccepted++
      const tail=(head+length)%capacity
      queue[tail]=record;sizes[tail]=size;urgents[tail]=urgent?1:0;length++;pending++;bytes+=size;totals.accepted++
      schedule(!normal);return true
    }catch{return drop('invalid')}finally{recording=false}
  }
  function flush():Promise<void>{
    if(!pending)return Promise.resolve()
    schedule(true)
    if(waits.size>=64 && !closing)return Promise.reject(Error('flush busy'))
    return new Promise(done=>waits.add({target:totals.accepted,done}))
  }
  async function snapshot(q:Query & {analysis?:AnalysisRequest;history?:HistoryRequest}={}){
    await flush()
    let page=empty()
    if(worker&&!closing){
      if(query)throw Error('query busy')
      const w=worker
      page=await new Promise<Page>(resolve=>{
        query=resolve
        try{w.postMessage({op:'query',query:q});watch()}catch{query=undefined;resolve(empty())}
      })
    }
    return {...page,stats:stats()}
  }
  function close(){
    return closing??=(async()=>{
      await flush();clearTimeout(retry)
      const w=worker
      if(w){
        await new Promise<void>(resolve=>{
          const stop=setTimeout(()=>{void w.terminate()},timeout)
          w.once('exit',()=>{clearTimeout(stop);resolve()})
          worker=undefined;query?.(empty());query=undefined;clearTimeout(timer)
          w.postMessage({op:'close'})
        })
      }
      state='closed'
    })()
  }
  launch()
  return {tryRecord,flush,snapshot,close,stats,beat}
}
