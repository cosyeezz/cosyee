import { moduleExamples, projectObservation, registry } from '../../../shared/src/observability/v1/index.ts'
import type { MetricsSink, Observation } from '../../../shared/src/observability/v1/index.ts'
import { Experience, ChunkTimeline } from './experience.ts'
import { PeerCache } from './peers.ts'
import { capabilities, processSnapshot } from './resources.ts'

const cadence = {system:5000,process:5000,cli:10000,vm:10000,capacity:60000} as const
type Job = keyof typeof cadence
type Jobs = Partial<Record<Job,(now:number)=>unknown>>

// Externally clocked: no timers or catch-up loops, no second event-loop monitor.
export class Scheduler {
  private jobs:Jobs
  private last=new Map<Job,number>()
  private until=new Map<Job,number>()
  private stopped=false
  private running=false
  private pending=new Set<Job>()
  failed=0
  constructor(jobs:Jobs) { this.jobs=jobs }
  boost(job:Job,now:number,reason:'alert'|'manual') {
    if (!this.stopped && Object.hasOwn(cadence,job) && Number.isFinite(now) && now>=0 && (this.until.get(job)??0)<=now) {
      this.until.set(job,now+(reason==='manual'?600000:120000))
    }
  }
  tick(now:number,pressure=false) {
    if (this.stopped || this.running || !Number.isFinite(now) || now<0) return
    this.running=true
    try {
      if (pressure) this.until.clear()
      for (const job of Object.keys(cadence) as Job[]) {
        const interval=(this.until.get(job)??0)>now ? 1000 : cadence[job]*(pressure?2:1)
        if (this.stopped || this.pending.has(job) || now-(this.last.get(job)??-Infinity)<interval) continue
        this.last.set(job,now)
        try {
          const result=this.jobs[job]?.(now)
          if (result && typeof (result as PromiseLike<unknown>).then==='function') {
            this.pending.add(job)
            Promise.resolve(result).then(()=>this.pending.delete(job),()=>{ this.pending.delete(job); this.failed++ })
          }
        } catch { this.failed++ }
      }
    } finally { this.running=false }
  }
  stop() { this.stopped=true; this.jobs={}; this.until.clear() }
}

// A read-only projection. No fallback to raw records, unregistered names or private ledger data.
export function business(sink:MetricsSink,name:string,at:number,amount:number,ids:Record<string,string>,status='ok') {
  try {
    const spec=registry[name]
    if (!spec || spec.coverage!=='simulation' || spec.kind==='log') return false
    const record:Observation={name,at,kind:spec.kind,ids,status}
    if (spec.kind==='metric') record.value=amount
    if (spec.kind==='span') record.durationMs=amount
    const safe=projectObservation(record)
    return !!safe && sink.tryRecord(safe)
  } catch { return false }
}

export function replay(sink:MetricsSink) {
  let accepted=0, dropped=0
  const target:MetricsSink={tryRecord(record) {
    try { if (sink.tryRecord(record)) { accepted++; return true } } catch { /* continue replay */ }
    dropped++
    return false
  }}
  for (const r of moduleExamples()) {
    if (/^(experience|client|cli|peer)\./.test(r.name) || r.kind==='log' || ['runtime.process','push.queue'].includes(r.name)) continue
    business(target,r.name,r.at,r.durationMs??r.value??0,r.ids??{},r.status)
  }
  const peer=new PeerCache(node=>node==='remote')
  const summary={node:'remote',epoch:1,seq:1,at:3000,health:'ok' as const,capabilities:['rss']}
  peer.receive(summary,0)
  peer.disconnect(summary.node)
  const offline=peer.read(summary.node,1)
  const group={client:'web',visible:true,replay:false,approval:false} as const
  const exp=new Experience(target,'stream',group,1000)
  exp.mark('send',0); exp.mark('accepted',12)
  const chunks=new ChunkTimeline(target,'stream',group)
  for (const [index,t] of [30,50,730,1430].entries()) {
    const seq=index+1
    if (seq>1) chunks.point(seq,'cli',t+950,'cli')
    chunks.point(seq,'driver',t+990,'server')
    chunks.point(seq,'runtime',t+992,'server')
    chunks.point(seq,'push',t+994,'server')
    chunks.point(seq,'receive',t+1000,'web')
    exp.output(t,seq,seq===1?'thinking_delta':'text_delta',true,true)
    chunks.point(seq,'render',t+1004,'web')
    if (seq===2) {
      exp.mark('commit',t+4,seq)
      exp.frame(fn=>{fn();return 0},()=>{},()=>true,()=>t+36,seq)
    }
  }
  exp.mark('switch',1500); exp.mark('historyStart',1510); exp.mark('history',1550); exp.mark('switchInteractive',1570)
  exp.mark('approvalStart',1600); exp.mark('approvalResume',1700)
  exp.mark('toolStart',1710); exp.mark('toolResult',1800)
  exp.mark('taskStart',1810); exp.mark('longTask',2400)
  exp.mark('scrollStart',2410); exp.mark('scroll',2430)
  exp.mark('cancel',2500); exp.mark('cancelFeedback',2506); exp.mark('cancelAccepted',2510); exp.mark('terminated',2530)
  exp.mark('disconnect',2600); exp.mark('reconnect',2640)
  const client=exp.snapshot(4096,3)
  exp.stop()
  peer.receive({...summary,seq:4,at:1200},3000)
  const host={machine:'node',boot:'a',pid:10,birth:'start',role:'host' as const,rss:512}
  const resources=processSnapshot([{...host,session:'one'},{...host,session:'two'}])
  return {accepted,dropped,offline,client,peer:peer.read(summary.node,3000),resources,
    platform:capabilities('vm',{hostAllocation:2048,virtualDisk:8192,guestUsage:512}),gaps:chunks.stats('receive')}
}
