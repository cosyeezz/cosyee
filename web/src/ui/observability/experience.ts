import type { MetricsSink, Observation } from '../../../../shared/src/observability/v1/index.ts'

export type Group = { client:'web'|'mobile'|'desktop'; visible:boolean; replay:boolean; approval:boolean }
export function groupLabels(group:Group) {
  return {platform:group.client,visibility:group.visible?'visible':'hidden',playback:group.replay?'replay':'live',approval:group.approval?'waiting':'none'}
}
const marks = ['send','accepted','firstOutput','firstText','commit','visible','switch','switchInteractive',
  'historyStart','history','cancel','cancelFeedback','cancelAccepted','terminated','approvalStart','approvalResume',
  'toolStart','toolResult','taskStart','longTask','scrollStart','scroll','disconnect','reconnect'] as const
type Mark = typeof marks[number]
const events:Partial<Record<Mark,string>> = {send:'client.send',commit:'client.commit',visible:'client.visible',reconnect:'network.reconnect'}
const metrics:Partial<Record<Mark,[Mark,string]>> = {
  firstText:['send','firstBody'],visible:['send','visibleFrame'],accepted:['send','accepted'],firstOutput:['send','firstOutput'],
  switchInteractive:['switch','switchInteractive'],history:['historyStart','history'],cancelFeedback:['cancel','cancel'],
  cancelAccepted:['cancel','cancelAccepted'],terminated:['cancel','terminated'],approvalResume:['approvalStart','approvalResume'],
  toolResult:['toolStart','toolResult'],longTask:['taskStart','longTask'],scroll:['scrollStart','scroll'],
}
type RequestFrame = (callback:()=>void)=>number

// One operation, one local monotonic clock. The caller supplies classification, never message content.
export class Experience {
  private times = new Map<Mark,number>()
  private sink:MetricsSink
  private operationId:string
  private labels:Record<string,string>
  private firstChunk?:number
  private cancelPending?:()=>void
  private stopped=false
  dropped=0
  private epochOffset:number
  constructor(sink:MetricsSink, operationId:string, group:Group, epochOffset=0) {
    this.epochOffset=epochOffset
    this.sink=sink
    this.operationId=operationId
    this.stopped=!/^[\w-]{1,128}$/.test(operationId) || !['web','desktop','mobile'].includes(group.client)
    this.labels=groupLabels(group)
  }
  private emit(record:Observation) {
    record.at+=this.epochOffset
    try { if (!Number.isFinite(record.at) || record.at<0 || !this.sink.tryRecord(record)) this.dropped++ } catch { this.dropped++ }
  }
  elapsed(start:Mark,end:Mark) {
    const a=this.times.get(start), b=this.times.get(end)
    return a!==undefined && b!==undefined && b>=a ? b-a : undefined
  }
  mark(key:Mark, at:number, chunk?:number) {
    if (this.stopped || !marks.includes(key) || this.times.has(key) || !Number.isFinite(at) || at<0) return false
    if (chunk!==undefined && (!Number.isSafeInteger(chunk) || chunk<0)) return false
    if ((key==='commit'||key==='visible') && (this.firstChunk===undefined || chunk!==this.firstChunk ||
      (this.times.get(key==='commit'?'firstText':'commit') ?? Infinity)>at)) return false
    if (key==='visible' && this.labels.visibility!=='visible') return false
    this.times.set(key,at)
    if (key==='firstText') this.firstChunk=chunk
    const ids:Record<string,string>={operationId:this.operationId,traceId:this.operationId}
    if (chunk!==undefined) ids.chunkId=String(chunk)
    const labels={...this.labels,precision:key==='visible'?'estimated':'measured'}
    const event=events[key], metric=metrics[key]
    if (event) this.emit({kind:'event',name:event,status:'ok',at,ids,labels})
    if (metric) {
      const value=this.elapsed(metric[0],key)
      if (value!==undefined) this.emit({kind:'metric',name:`experience.${metric[1]}`,at,value,ids,labels})
    }
    return true
  }
  output(at:number,chunk:number,type:'text_delta'|'thinking_delta'|'tool',nonempty:boolean,topLevel:boolean) {
    this.mark('firstOutput',at,chunk)
    if (type==='text_delta' && nonempty && topLevel) this.mark('firstText',at,chunk)
  }
  // Two animation callbacks are a proxy for a paint opportunity, not proof of display.
  frame(request:RequestFrame,cancel:(id:number)=>void,visible:()=>boolean,now:()=>number,chunk:number) {
    if (this.stopped || this.cancelPending || this.labels.visibility!=='visible' || chunk!==this.firstChunk ||
      !this.times.has('commit') || this.times.has('visible')) return
    let handle:number, active=true
    this.cancelPending=()=>{ active=false; try { cancel(handle) } catch { this.dropped++ } }
    const step=(second:boolean)=>{
      if (!active) return
      try {
        if (!visible()) { this.cancelPending=undefined; return }
        if (!second) handle=request(()=>step(true))
        else { this.cancelPending=undefined; this.mark('visible',now(),chunk) }
      } catch { this.cancelPending=undefined; this.dropped++ }
    }
    try { handle=request(()=>step(false)) } catch { this.cancelPending=undefined; this.dropped++ }
  }
  // No v1 gauges for browser memory/backlog. Keep these local rather than relabeling them as another service.
  snapshot(memoryBytes?:number,backlog?:number) {
    const count=(n?:number)=>n!==undefined && Number.isSafeInteger(n) && n>=0 ? n : undefined
    return {memoryBytes:count(memoryBytes),backlog:count(backlog),disconnectedMs:this.elapsed('disconnect','reconnect')}
  }
  stop() { this.stopped=true; this.cancelPending?.(); this.cancelPending=undefined }
}
