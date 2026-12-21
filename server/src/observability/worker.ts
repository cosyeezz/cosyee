import { parentPort, workerData } from 'node:worker_threads'
import { setTimeout as sleep } from 'node:timers/promises'
import { Retention } from './persistence.ts'
import type { StorageOptions, Query } from './persistence.ts'
import type { Observation } from '../../../shared/src/observability/v1/index.ts'

const port=parentPort!
import { createAnalysis } from './analysis.ts'
import type { AnalysisOptions, AnalysisRequest } from './analysis.ts'
const options:StorageOptions & {analysis?:AnalysisOptions}=workerData
const analysis=options.analysis && createAnalysis(options.analysis)
const store=new Retention(options)
let last=0, chain=store.open()
type Request={op:'batch';seq:number;records:Observation[]}|{op:'query';query:Query & {analysis?:AnalysisRequest}}|{op:'close'}
async function handle(message:Request){
  if(message.op==='close'){
    await store.close();port.close();return
  }
  if(message.op==='query'){
    if(message.query.analysis){
      try {
        if(!analysis)throw Error('disabled')
        const result=analysis.request(message.query.analysis)
        port.postMessage({page:{result},stats:{...store.stats,futureRejected:analysis?.futureRejected??0}})
      } catch { port.postMessage({page:{denied:true},stats:{...store.stats,futureRejected:analysis?.futureRejected??0}}) }
      return
    }
    const page=await store.snapshot(message.query)
    port.postMessage({page,stats:{...store.stats,futureRejected:analysis?.futureRejected??0}});return
  }
  if(message.seq>last){
    if(options.faults?.delayMs)await sleep(options.faults.delayMs)
    analysis?.collect(message.records)
    await store.append(message.records)
    last=message.seq
  }
  port.postMessage({ack:message.seq,stats:{...store.stats,futureRejected:analysis?.futureRejected??0},notice:analysis?.takeNotice()})
}
// Serialize both in-flight batches and queries over one writer, even across awaits.
port.on('message',(message:Request)=>{
  // Exercise the parent error/exit pair rather than reporting a synthetic failed ACK.
  if(message.op==='batch' && options.faults?.crashes)throw Error('injected worker crash')
  chain=chain.then(()=>handle(message)).catch(async()=>{
    try{await store.close()}finally{port.postMessage({failed:true});port.close()}
  })
})
