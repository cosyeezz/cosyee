import type { MetricsSink, Observation } from '../../../shared/src/observability/v1/index.ts'
import { groupLabels, type Group } from '../../../web/src/ui/observability/experience.ts'
export { Experience } from '../../../web/src/ui/observability/experience.ts'

const stages=['cli','driver','runtime','push','receive','render'] as const
type Stage=typeof stages[number]
type Point={at:number; domain:string; seq:number}
const events:Partial<Record<Stage,string>>={cli:'cli.output',driver:'driver.receive',receive:'client.receive'}
const spans:Partial<Record<Stage,string>>={runtime:'runtime.process',push:'push.queue',render:'client.render'}

// Adjacent endpoints only; missing stages and different clocks never contribute inferred work.
export class ChunkTimeline {
  private chunks=new Map<number,Map<Stage,Point>>()
  private last=new Map<Stage,Point>()
  private gaps=new Map<Stage,{max:number;consecutive:number}>()
  private sink:MetricsSink
  private operationId:string
  dropped=0
  evicted=0
  private labels?:Record<string,string>
  constructor(sink:MetricsSink, operationId:string, group?:Group) {
    this.sink=sink
    this.operationId=operationId
    if (group) this.labels=groupLabels(group)
  }
  private emit(record:Observation) {
    if (this.labels) record.labels={...this.labels}
    try { if (!this.sink.tryRecord(record)) this.dropped++ } catch { this.dropped++ }
  }
  stats(stage:Stage) {
    const stats=this.gaps.get(stage)
    return stats && {...stats}
  }
  point(seq:number,stage:Stage,at:number,domain:string) {
    if (!Number.isSafeInteger(seq) || seq<0 || !stages.includes(stage) || !Number.isFinite(at) || at<0 ||
      !/^[\w-]{1,128}$/.test(this.operationId) || !/^[\w-]{1,64}$/.test(domain)) return false
    const prev=this.last.get(stage)
    if (prev && seq<=prev.seq) return false
    let row=this.chunks.get(seq)
    if (!row) {
      if (this.chunks.size>=128) { this.chunks.delete(this.chunks.keys().next().value!); this.evicted++ }
      row=new Map()
      this.chunks.set(seq,row)
    }
    const point={at,domain,seq}
    row.set(stage,point)
    this.last.set(stage,point)
    const ids={operationId:this.operationId,traceId:this.operationId,chunkId:String(seq)}
    if (prev && prev.domain===domain && prev.seq+1===seq && at>=prev.at) {
      const gap=at-prev.at
      const old=this.gaps.get(stage)
      this.gaps.set(stage,{max:Math.max(old?.max??0,gap),consecutive:gap>=500?(old?.consecutive??0)+1:0})
      if (stage==='receive') this.emit({kind:'metric',name:'experience.gap',value:gap,at,ids})
    } else if (this.gaps.has(stage)) this.gaps.get(stage)!.consecutive=0
    const name=events[stage]
    if (name) this.emit({kind:'event',name,status:'ok',at,ids})
    const i=stages.indexOf(stage)
    for (const end of [i,i+1]) {
      const span=spans[stages[end]]
      const start=row.get(stages[end-1]), finish=row.get(stages[end])
      if (span && start && finish && start.domain===finish.domain && finish.at>=start.at) {
        this.emit({kind:'span',name:span,at:start.at,durationMs:finish.at-start.at,
          ids:{...ids,spanId:`${stages[end]}_${seq}`},status:'ok',
          context:{traceId:this.operationId,spanId:`${stages[end]}_${seq}`,clockDomain:start.domain,sequence:seq}})
      }
    }
    return true
  }
}
