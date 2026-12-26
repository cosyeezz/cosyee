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
