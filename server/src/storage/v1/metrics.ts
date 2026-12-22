import { addAbortListener } from 'node:events'
import { isProxy } from 'node:util/types'

const names = new Set([
  'queueWait', 'read', 'write', 'transaction', 'queueDepth', 'oldestWaitMs', 'throughput',
  'lock', 'retry', 'wal', 'barrierMs', 'checkpoint', 'fileBytes', 'freeBytes', 'cache',
  'task', 'rejected', 'recovery', 'worker', 'eventLoopDelayMs', 'eventLoopUtilization',
])
const idKeys = ['sessionId', 'operationId', 'requestId', 'traceId', 'spanId', 'taskId', 'workerId']
type Sample = { name: string; value: number; ids: Record<string, string> }

// A consumer owns each pulled batch. No timers, promises or sinks on the producer path.
export class Metrics {
  #ring: (Sample | undefined)[]
  #head = 0
  #size = 0
  #dropped = 0
  #emitting = false

  constructor(capacity = 0) {
    this.#ring = new Array(Number.isSafeInteger(capacity) && capacity > 0 ? Math.min(capacity, 4096) : 0)
  }

  get dropped() { return this.#dropped }

  tryEmit(name: string, value: number, ids?: Record<string, string>): void {
    if (!this.#ring.length) return
    if (this.#emitting || this.#size === this.#ring.length || typeof name !== 'string' ||
        name.length > 32 || !names.has(name) || !Number.isFinite(value) || isProxy(ids)) {
      this.#dropped++
      return
    }
    this.#emitting = true
    try {
      const safe: Record<string, string> = {}
      if (ids) {
        for (const key of idKeys) {
          const field = Object.getOwnPropertyDescriptor(ids, key)
          if (!field) continue
          const id = field.value
          if (typeof id !== 'string' || id.length > 128 || !/^[A-Za-z0-9_-]+$/.test(id)) {
            this.#dropped++
            return
          }
          safe[key] = id
        }
      }
      this.#ring[(this.#head + this.#size) % this.#ring.length] = { name, value, ids: safe }
      this.#size++
    } catch {
      this.#dropped++
    } finally {
      this.#emitting = false
    }
  }

  pull(limit = this.#size): Sample[] {
    const batch: Sample[] = []
    if (!Number.isSafeInteger(limit) || this.#emitting) return batch
    while (this.#size && batch.length < limit) {
      batch.push(this.#ring[this.#head]!)
      this.#ring[this.#head] = undefined
      this.#head = (this.#head + 1) % this.#ring.length
      this.#size--
    }
    return batch
  }
}

type Options = {
  priority?: number
  sessionId?: string
  signal?: AbortSignal
  timeoutMs?: number
  bytes?: number
}
type Job = {
  session: string
  bytes: number
  queued: number
  deadline: number
  signal: AbortSignal | undefined
  detach: () => void
  reject: (error: Error) => void
  execute: () => Promise<void>
}

const weights = [8, 4, 2, 1, 1]
const waitMs = [16, 100, 1000, 3000, 6000]
const MiB = 1024 * 1024

// One instance per serial lane. Admission includes the running job; cancellation
// and deadlines only remove queued work, never release an occupied worker.
export class Scheduler {
  #lanes = weights.map(() => new Map<string, Set<Job>>())
  #credits = weights.slice()
  #usage = new Map<string, { count: number; bytes: number }>()
  #count = 0
  #bytes = 0
  #busy = false

  async run<T>(fn: () => Promise<T>, options: Options = {}): Promise<T> {
    const { priority = 2, sessionId: session = '', signal, timeoutMs, bytes = 0 } = options
    if (signal?.aborted) throw Error('cancelled')
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) throw Error('timeout')
    if (!Number.isInteger(priority) || priority < 0 || priority >= weights.length ||
        typeof session !== 'string' || session.length > 256 || !Number.isSafeInteger(bytes) || bytes < 0) {
      throw Error('overloaded')
    }
    const usage = this.#usage.get(session) ?? { count: 0, bytes: 0 }
    const urgent = priority <= 1
    if (this.#count >= (urgent ? 128 : 112) || this.#bytes + bytes > (urgent ? 16 : 14) * MiB ||
        usage.count >= 16 || usage.bytes + bytes > 4 * MiB) throw Error('overloaded')

    const lane = this.#lanes[priority]!
    const queue = lane.get(session) ?? new Set<Job>()
    const queued = performance.now()
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let listener: ReturnType<typeof addAbortListener> | undefined
      const job: Job = {
        session, bytes, queued, signal, reject,
        deadline: queued + (timeoutMs ?? Infinity),
        detach: () => {
          if (timer !== undefined) clearTimeout(timer)
          listener?.[Symbol.dispose]()
        },
        execute: async () => {
          try { resolve(await fn()) } catch (error) { reject(error) }
        },
      }
      const remove = (reason: string) => {
        if (!queue.delete(job)) return
        if (!queue.size) lane.delete(session)
        job.detach()
        this.#release(job)
        reject(Error(reason))
      }
      const expire = () => {
        const remaining = job.deadline - performance.now()
        if (remaining <= 0) remove('timeout')
        else timer = setTimeout(expire, Math.min(0x7fffffff, Math.ceil(remaining)))
      }
      if (signal) listener = addAbortListener(signal, () => remove('cancelled'))
      this.#count++
      this.#bytes += bytes
      usage.count++
      usage.bytes += bytes
      this.#usage.set(session, usage)
      queue.add(job)
      lane.set(session, queue)
      if (timeoutMs !== undefined) expire()
      this.#schedule()
    })
  }

  #release(job: Job) {
    this.#count--
    this.#bytes -= job.bytes
    const usage = this.#usage.get(job.session)!
    usage.bytes -= job.bytes
    if (--usage.count === 0) this.#usage.delete(job.session)
  }

  get depth(){return this.#count}

  snapshot() {
    const now = performance.now()
    let oldest = 0
    for (const lane of this.#lanes) for (const queue of lane.values()) {
      const job = queue.values().next().value
      if (job) oldest = Math.max(oldest, now - job.queued)
    }
    return { depth: this.#count, bytes: this.#bytes, oldestWaitMs: oldest }
  }

  #take(): Job {
    // Spend a weighted round, promoting overdue lane heads within that round.
    if (!this.#lanes.some((lane, i) => lane.size && this.#credits[i]! > 0)) this.#credits = weights.slice()
    const now = performance.now()
    let best = Infinity
    let chosen = 0
    for (const [i, lane] of this.#lanes.entries()) {
      if (!lane.size || !this.#credits[i]) continue
      const head = lane.values().next().value!.values().next().value!
      const elapsed = now - head.queued
      const rank = elapsed >= waitMs[i]! ? -elapsed : i
      if (rank < best) {
        best = rank
        chosen = i
      }
    }
    this.#credits[chosen] = this.#credits[chosen]! - 1
    const lane = this.#lanes[chosen]!
    const [session, queue] = lane.entries().next().value!
    const job = queue.values().next().value!
    queue.delete(job)
    lane.delete(session)
    if (queue.size) lane.set(session, queue)
    return job
  }

  #schedule() {
    if (this.#busy || !this.#count) return
    this.#busy = true
    // Yield even for immediately resolved work. A P4 job represents one slice.
    const trace=(globalThis as any).__stepTrace
    const scheduled=trace?performance.now():0
    setImmediate(async () => {
      if(trace)trace.wakes.set(this,[scheduled,performance.now()])
      if (!this.#count) {
        this.#busy = false
        return
      }
      const job = this.#take()
      job.detach()
      try {
        if (job.signal?.aborted) job.reject(Error('cancelled'))
        else if (performance.now() >= job.deadline) job.reject(Error('timeout'))
        else await job.execute()
      } finally {
        this.#release(job)
        this.#busy = false
        this.#schedule()
      }
    })
  }
}
