import { parentPort, workerData } from 'node:worker_threads'
import { setTimeout as sleep } from 'node:timers/promises'
import { Retention } from './persistence.ts'
import type { StorageOptions, Query } from './persistence.ts'
import type { Observation } from '../../../shared/src/observability/v1/index.ts'

const port=parentPort!
import { createAnalysis } from './analysis.ts'
import { InvalidRequest } from './query.ts'
import type { AnalysisOptions, AnalysisRequest } from './analysis.ts'
const options:StorageOptions & {analysis?:AnalysisOptions}=workerData
const analysis=options.analysis && createAnalysis(options.analysis)
const store=new Retention(options)
import { unpack, type Packed } from './transport.ts'
let last=0, chain=store.open()
const progress:Int32Array|undefined=workerData.progress
type Request={op:'batch';seq:number;records:Observation[]}|{op:'batch';seq:number;packed:Packed}|{op:'query';query:Query & {analysis?:AnalysisRequest}}|{op:'close'}
// The chain serializes handlers and postMessage clones before the next one runs.
const marks=workerData.timing?new Float64Array(5):undefined
async function handle(message:Request,received?:number){
  const timing=received!==undefined?marks:undefined
  if(timing){timing[0]=received!;timing[1]=performance.now()}
  if(message.op==='close'){
    await store.close();port.close();return
  }
  if(message.op==='query'){
    if(message.query.analysis){
      try {
        if(!analysis)throw Error('disabled')
        const result=analysis.request(message.query.analysis)
        port.postMessage({page:{result},stats:{...store.stats,futureRejected:analysis?.futureRejected??0}})
      } catch(error) { port.postMessage({page:error instanceof InvalidRequest?{invalid:true}:{denied:true},stats:{...store.stats,futureRejected:analysis?.futureRejected??0}}) }
      return
    }
    const page=await store.snapshot(message.query)
    port.postMessage({page,stats:{...store.stats,futureRejected:analysis?.futureRejected??0}});return
  }
  if(message.seq>last){
    if(progress)Atomics.store(progress,1,message.seq)
    if(options.faults?.delayMs)await sleep(options.faults.delayMs)
    if(timing)timing[2]=performance.now()
    const records='packed' in message?unpack(message.packed):message.records
    analysis?.collect(records)
    if(progress)Atomics.store(progress,2,message.seq)
    if(timing)timing[3]=performance.now()
    await store.append(records)
    if(timing)timing[4]=performance.now()
    last=message.seq
    if(progress)Atomics.store(progress,3,message.seq)
  }
  port.postMessage({ack:message.seq,...(timing?{timing}:{}),stats:{...store.stats,futureRejected:analysis?.futureRejected??0},notice:analysis?.takeNotice()})
}
// Serialize both in-flight batches and queries over one writer, even across awaits.
port.on('message',(message:Request)=>{
  // Exercise the parent error/exit pair rather than reporting a synthetic failed ACK.
  if(message.op==='batch' && options.faults?.crashes)throw Error('injected worker crash')
  if(progress && message.op==='batch')Atomics.store(progress,0,message.seq)
  const received=marks && message.op==='batch'?performance.now():undefined
  chain=chain.then(()=>handle(message,received)).catch(async()=>{
    try{await store.close()}finally{port.postMessage({failed:true});port.close()}
  })
})
