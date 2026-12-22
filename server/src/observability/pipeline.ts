import { Worker } from 'node:worker_threads'
import { pack } from './transport.ts'
import { projectObservation } from '../../../shared/src/observability/v1/registry.ts'
import type { Observation } from '../../../shared/src/observability/v1/index.ts'
import { priority } from './aggregate.ts'
import { retentionStats, type Query, type Retention, type StorageOptions } from './persistence.ts'

import type { AnalysisRequest, AnalysisOptions } from './analysis.ts'

export type PipelineOptions=StorageOptions & {
  analysis?:AnalysisOptions;normalRate?:number;coalesceMs?:number;enabled?:boolean;capacity?:number;maxBytes?:number;batchSize?:number;timeoutMs?:number
  // Isolated diagnostics only; no payloads or business identifiers.
  timing?:{data:Float64Array;size:number;omitted:number}
  adaptiveMemory?:boolean // opt in to larger memory sends when batchSize was explicit
  progress?:Int32Array // optional shared batch watermarks, synthetic count probes only
  onNotice?:()=>void
  onBatch?:(records:readonly Observation[],sequence:number)=>void
}
type Page=Awaited<ReturnType<Retention['snapshot']>> & {result?:unknown;denied?:boolean;invalid?:boolean}
type Entry={record:Observation;size:number;urgent:boolean}
const bounded=(value:number|undefined,max:number)=>Number.isFinite(value)?Math.max(1,Math.min(max,Math.floor(value!))):max
const empty=():Page=>({series:[],records:[],windows:[],nextCursor:null})

export function createPipeline(options:PipelineOptions={}){
  const capacity=bounded(options.capacity,4096),maxBytes=bounded(options.maxBytes,2*1024**2)
  const batchSize=bounded(options.batchSize,options.storage==='temporary'?256:128),timeout=bounded(options.timeoutMs,30_000)
  // Rate-limiting is opt-in. The service batches ordinary samples without filtering them.
  const rate=options.normalRate===undefined ? Infinity : bounded(options.normalRate,4096)
  const burst=Math.max(256,rate)
  let tokens=burst, sampledAt=performance.now()
  const config:StorageOptions & {analysis?:AnalysisOptions}={analysis:options.analysis,storage:options.storage,seriesLimit:bounded(options.seriesLimit,512),
    ringBytes:bounded(options.ringBytes??2*1024**2,8*1024**2),diskBytes:bounded(options.diskBytes,512*1024**2),faults:options.faults}
  const adaptive=config.storage!=='temporary' && batchSize===128 && (options.adaptiveMemory??options.batchSize===undefined)
  const queue=new Array<Entry|undefined>(capacity),sent=new Map<number,Entry[]>()
  let head=0,length=0,pending=0,bytes=0,sequence=0,scheduled=false,recording=false
  let worker:Worker|undefined,timer:NodeJS.Timeout|undefined,retry:NodeJS.Timeout|undefined
  let closing:Promise<void>|undefined,query:((page:Page)=>void)|undefined
  let state=options.enabled===false?'disabled':'running'
  let storage={futureRejected:0,...retentionStats()}
  const totals={priorityAccepted:0,priorityConfirmed:0,priorityRejected:0,priorityLost:0,filtered:0,accepted:0,dropped:0,invalid:0,overflow:0,capacityRejected:0,reserveRejected:0,reserveBothInFlight:0,reserveSlotAvailable:0,byteRejected:0,lost:0,confirmed:0,workers:0,restarts:0,callbackErrors:0}
  const timing=options.timing
  // Ten scalars per batch: seq, count, send, posted, ack, five Worker marks.
  const waits=new Set<{target:number;done:()=>void}>()
  function stats(){
    const temporary=config.storage==='temporary'
    // Input coverage, not detail retention. Unknown commit outcomes are never claimed as definite loss.
    const persistenceUnconfirmed=temporary?storage.memoryProcessed-storage.committedInputs:0
    const persistenceHealth=!temporary?'not-configured':state!=='running'||!worker?'unknown':
      storage.storageFailures?'degraded':storage.storage!=='temporary'?'unknown':
      persistenceUnconfirmed?'partial':'healthy'
    return {...totals,...storage,persistenceUnconfirmed,persistenceHealth,state,pending,bytes,inFlight:sent.size,sequence}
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
    if(totals.restarts>=3)state='open'
    else if(!closing){
      const delay=25*2**totals.restarts++
      retry=setTimeout(()=>{retry=undefined;schedule()},delay)
    }
    query?.(empty());query=undefined;notify()
  }
  function start(){
    const faults=config.faults
    const w=new Worker(new URL(import.meta.url.endsWith('.mjs')?'./observability-worker.mjs':'./worker.ts',import.meta.url),{workerData:{...config,timing:!!timing,progress:options.progress,
      faults:{...faults,crashes:(faults?.crashes??0)>totals.restarts?1:0}}})
    worker=w;totals.workers++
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
      sent.delete(m.ack);pending-=batch.length;totals.confirmed+=batch.length
      for(const item of batch){bytes-=item.size;if(item.urgent)totals.priorityConfirmed++}
      if(m.notice && options.onNotice)try{
        recording=true
        options.onNotice()
      }catch{totals.callbackErrors++}finally{recording=false}
      if(options.onBatch)try{
        recording=true
        Promise.resolve(options.onBatch(batch.map(e=>e.record),m.ack)).catch(()=>{totals.callbackErrors++})
      }catch{totals.callbackErrors++}finally{recording=false}
      watch();notify();schedule()
    })
    return w
  }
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
          // Memory only: amortize window merging after the first ACK proves readiness.
          // Keep sparse sends, small custom batches and Storage writes unchanged.
          const limit=adaptive && totals.confirmed && length>=256
            ? (length>=512?512:256) : batchSize
          const batch:Entry[]=[]
          while(length && batch.length<limit){
            batch.push(queue[head]!);queue[head]=undefined;head=(head+1)%capacity;length--
          }
          sent.set(++sequence,batch)
          if(options.progress)Atomics.store(options.progress,4,sequence)
          const send=timing?performance.now():0
          const records=batch.map(e=>e.record)
          const packed=config.storage!=='temporary' && batch.length>=128?pack(records):undefined
          if(packed)w.postMessage({op:'batch',seq:sequence,packed},[packed.values.buffer as ArrayBuffer])
          else w.postMessage({op:'batch',seq:sequence,records})
          if(timing){
            const i=timing.size*10
            if(i+10<=timing.data.length && timing.size<2048){
              timing.data[i+3]=performance.now();timing.data[i]=sequence
              timing.data[i+1]=batch.length;timing.data[i+2]=send;timing.size++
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
      if(normal && pending>=Math.max(1,Math.floor(capacity*.8))){
        totals.reserveRejected++
        // Snapshot at refusal, not a claim about Worker CPU or ACK transit time.
        if(sent.size===2)totals.reserveBothInFlight++
        else totals.reserveSlotAvailable++
        return drop('overflow')
      }
      // Upper bound for the projected schema (ASCII IDs/labels). Keep serialization off the producer.
      let size=256+(record.labels?256:0)+(record.context?3328:0)
      if(record.ids)for(const key in record.ids)size+=key.length+record.ids[key]!.length+16
      if(bytes+size>maxBytes*(normal ? .8 : 1)){
        totals.byteRejected++
        if(urgent)totals.priorityRejected++
        return drop('overflow')
      }
      if(urgent)totals.priorityAccepted++
      queue[(head+length)%capacity]={record,size,urgent};length++;pending++;bytes+=size;totals.accepted++
      schedule(!normal);return true
    }catch{return drop('invalid')}finally{recording=false}
  }
  function flush():Promise<void>{
    if(!pending)return Promise.resolve()
    schedule(true)
    if(waits.size>=64 && !closing)return Promise.reject(Error('flush busy'))
    return new Promise(done=>waits.add({target:totals.accepted,done}))
  }
  async function snapshot(q:Query & {analysis?:AnalysisRequest}={}){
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
  return {tryRecord,flush,snapshot,close,stats}
}
