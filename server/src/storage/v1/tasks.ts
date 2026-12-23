import { hash as sha, randomUUID } from 'node:crypto'
import type { DataStore as Store, Step } from './core.ts'

// Trusted business code returns transaction steps; numeric contributions are the synthetic example.
export type Options = {
  handle?: (payload: string, id: string, signal: AbortSignal) => Step[] | Promise<Step[]>
  compute?: (value: number, id: string, signal: AbortSignal) => number | Promise<number>
  batch?: number
  leaseMs?: number
  scanMs?: number
  timeoutMs?: number
  retryMs?: number
  maxAttempts?: number
  // Awaited before each round so producers can go first. Must be bounded by the caller.
  yieldTo?: (signal: AbortSignal) => Promise<void> | undefined
}
type Item = { id: string, value: number | Uint8Array, digest: string, attempts: number }
type Result = { item: Item, amount?: number | Step[] }
type Receipt = { digest: string, state: 'pending' | 'done' | 'dead', proof: string | null }
const now = "CAST(unixepoch('subsec') * 1000 AS INTEGER)"
const ok = (status: string) => status === 'committed' || status === 'duplicate'
const hash = (...parts: (string | number)[]) => sha('sha256', JSON.stringify(parts), 'hex')
const schema = [
  `CREATE TABLE IF NOT EXISTS tq_lease(business TEXT PRIMARY KEY, generation INTEGER NOT NULL, expires INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tq_receipt(business TEXT, id TEXT, digest TEXT NOT NULL, state TEXT NOT NULL, proof TEXT, PRIMARY KEY(business,id))`,
  `CREATE TABLE IF NOT EXISTS tq_pending(business TEXT, id TEXT, value INTEGER NOT NULL, attempts INTEGER DEFAULT 0, due INTEGER, PRIMARY KEY(business,id))`,
  `CREATE INDEX IF NOT EXISTS tq_due ON tq_pending(business,due,id)`,
  `CREATE TABLE IF NOT EXISTS tq_detail(business TEXT, id TEXT, amount INTEGER NOT NULL, PRIMARY KEY(business,id))`,
  `CREATE TABLE IF NOT EXISTS tq_summary(business TEXT PRIMARY KEY, total INTEGER NOT NULL CHECK(typeof(total)='integer'))`,
  `CREATE TABLE IF NOT EXISTS tq_event(business TEXT, id TEXT, value INTEGER NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(business,id))`
].map(sql => ({ sql }))

// The compiler target predates String.prototype.isWellFormed; Node 20 and later have it.
const formed = (s: string) => (s as string & { isWellFormed(): boolean }).isWellFormed()

function key(s: string) {
  if (!s || s.length > 256 || !formed(s) || s.includes('\0')) throw Error('invalid task key')
  return s
}
// Stored as BLOB to avoid SQLite numeric affinity and preserve embedded NUL characters.
// Bound as text: a small Uint8Array drags its whole pooled buffer through the size check and structuredClone.
const slot = (value: number | string) => typeof value === 'string' ? 'CAST(? AS BLOB)' : '?'
const addText = `INSERT INTO tq_pending(business,id,value,due) VALUES(?,?,${slot('')},${now})`
const addNumber = `INSERT INTO tq_pending(business,id,value,due) VALUES(?,?,${slot(0)},${now})`
const due = `SELECT p.id,p.value,p.attempts,r.digest FROM tq_pending p JOIN tq_receipt r USING(business,id)
  WHERE p.business=? AND p.due<=${now} AND r.state='pending' ORDER BY p.due,p.id LIMIT ?`
function message(business: string, id: string, value: number | string) {
  if (typeof value === 'string') {
    if (value.length > 65536 || value.length > 21845 && Buffer.byteLength(value) > 65536 || !formed(value)) throw Error('invalid task payload')
  } else if (!Number.isSafeInteger(value)) throw Error('invalid task value')
  return hash(key(business), key(id), value)
}
function bound(n: number, max = 60000) {
  if (!Number.isInteger(n) || n < 1 || n > max) throw Error('invalid queue option')
  return n
}

export async function initializeTasks(store:Store){
 const r=await store.write(schema,{id:'tq:schema:1',durability:'full'})
 if(!ok(r.status))throw Error(r.status)
}
export class TaskQueue {
  readonly business: string
  private readonly store: Store
  private readonly opts: Required<Omit<Options,'yieldTo'>> & Pick<Options,'yieldTo'>
  private ready?: Promise<void>
  private controller?: AbortController
  private timer?: ReturnType<typeof setTimeout>
  private active?: Promise<void>
  private notified = false

  constructor(store: Store, business: string, options: Options = {}) {
    this.store = store
    this.business = key(business)
    const leaseMs = bound(options.leaseMs ?? 3000)
    this.opts = {
      handle: options.handle ?? (() => { throw Error('missing task handler') }),
      compute: options.compute ?? (v => v), batch: bound(options.batch ?? 16, 32), leaseMs,
      timeoutMs: bound(options.timeoutMs ?? Math.min(1000, Math.floor(leaseMs / 2)), leaseMs - 1),
      scanMs: bound(options.scanMs ?? 2000), retryMs: bound(options.retryMs ?? 100),
      maxAttempts: bound(options.maxAttempts ?? 5, 32), yieldTo: options.yieldTo
    }
  }

  init() {
    return this.ready ??= initializeTasks(this.store).catch(error => { this.ready = undefined; throw error })
  }

  // The two inserts of one task, for producers that commit them with their own rows.
  // Commit them in one FULL transaction, then call notify().
  prepare(id: string, value: number | string): Step[] {
    const b = this.business
    return [
      { sql: `INSERT OR IGNORE INTO tq_receipt VALUES(?,?,?,'pending',NULL)`, params: [b,id,message(b, id, value)], expect: 1 },
      { sql: typeof value === 'string' ? addText : addNumber, params: [b,id,value] }
    ]
  }
  notify() { this.wake() }

  async enqueue(id: string, value: number | string) {
    const steps = this.prepare(id, value)
    await this.init()
    const result = await this.store.write(steps, { id: `tq:add:${hash(this.business,id)}`, durability: 'full' })
    if (ok(result.status)) this.wake()
    return result.status
  }

  async receipt(id: string): Promise<Receipt | undefined> {
    await this.init()
    const r = await this.store.read([{ sql: 'SELECT digest,state,proof FROM tq_receipt WHERE business=? AND id=?', params: [this.business,key(id)] }])
    if (!ok(r.status)) throw Error(r.status)
    return r.rows[0][0]
  }

  async backlog(): Promise<{ pending: number, ready: number, dead: number }> {
    await this.init()
    const r = await this.store.read([{ sql: `SELECT count(due) AS pending,count(*) FILTER(WHERE due<=${now}) AS ready,
      count(*)-count(due) AS dead FROM tq_pending WHERE business=?`, params: [this.business] }])
    if (!ok(r.status)) throw Error(r.status)
    return r.rows[0][0]
  }

  get busy() { return !!this.active }
  async start() {
    if (this.controller) return
    if (this.active) throw Error('queue stopping')
    const controller = new AbortController()
    this.controller = controller
    try { await this.init() } catch (error) {
      if (this.controller === controller) this.controller = undefined
      throw error
    }
    this.wake()
  }
  async stop() {
    clearTimeout(this.timer)
    this.controller?.abort()
    this.controller = undefined
    await this.active
  }
  private wake(delay = 0) {
    const signal = this.controller?.signal
    if (!signal) return
    if (this.active) { this.notified = true; return }
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.notified = false
      this.active = this.consume(signal).catch(() => this.opts.scanMs).then(next => {
        this.active = undefined
        if (!signal.aborted) this.wake(this.notified ? 0 : next)
      })
    }, delay)
    this.timer.unref()
  }

  private async consume(signal: AbortSignal) {
    const b = this.business
    const { scanMs, leaseMs, batch, compute, timeoutMs } = this.opts
    // No writes or operation receipts on idle scans.
    const probe = await this.store.read([{ sql: `SELECT due-${now} AS wait FROM tq_pending WHERE business=? AND due IS NOT NULL ORDER BY due,id LIMIT 1`, params: [b] }])
    const first = probe.rows[0]?.[0]
    if (!ok(probe.status) || !first || signal.aborted) return scanMs
    if (first.wait > 0) return Math.min(scanMs, first.wait)
    await this.opts.yieldTo?.(signal)
    if (signal.aborted) return scanMs
    const claim = await this.store.write([
      { sql: `INSERT INTO tq_lease VALUES(?,1,${now}+?) ON CONFLICT(business) DO UPDATE SET generation=generation+1,expires=excluded.expires WHERE expires<=${now} RETURNING generation,expires`, params: [b,leaseMs], expect: 1 },
      { sql: due, params: [b,batch] }
    ], { id: `tq:claim:${randomUUID()}`, durability: 'full', priority: 3 })
    if (!ok(claim.status)) return scanMs
    const { generation } = claim.rows[0][0]
    let expires: number = claim.rows[0][0].expires
    let items: Item[] = claim.rows[1]
    let worked = false
    try {
     for (;;) {
      const results: Result[] = []
      for (const item of items) {
        if (signal.aborted || Date.now() + timeoutMs >= expires) break
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        try {
          const value = typeof item.value === 'number' ? item.value : Buffer.from(item.value).toString('utf8')
          if (item.digest !== message(b,item.id,value)) throw Error('invalid digest')
          // Pure computation only: ignore late results even from non-cooperative callbacks.
          const started = performance.now()
          const amount = await new Promise<number | Step[]>((resolve, reject) => {
            const abort = () => reject(deadline.reason)
            deadline.addEventListener('abort', abort, { once: true })
            Promise.resolve().then<number | Step[]>(() => typeof value === 'number'
              ? compute(value, item.id, deadline) : this.opts.handle(value, item.id, deadline))
              .then(resolve, reject).finally(() => deadline.removeEventListener('abort', abort))
          })
          if (performance.now() - started >= timeoutMs) throw Error('timeout')
          deadline.throwIfAborted()
          if (typeof value === 'string') {
            if (!Array.isArray(amount) || amount.length > 32) throw Error('invalid steps')
            let bytes = 0
            for (const step of amount) {
              bytes += step.sql.length * 2 + 64
              for (const p of step.params ?? []) bytes += typeof p === 'string' ? p.length * 2 : p instanceof Uint8Array ? p.byteLength : 16
              if (bytes > 262144) throw Error('task steps too large')
            }
          } else if (!Number.isSafeInteger(amount)) throw Error('invalid result')
          results.push({ item, amount: structuredClone(amount) })
        } catch {
          if (signal.aborted) break
          results.push({ item })
        }
      }
      if (!results.length || signal.aborted) break
      worked = true
      const next = await this.finish(generation, results, signal, results.length === items.length)
      if (!next) break
      expires = next.expires
      items = next.items
      // Nothing was due inside the finishing transaction, which also released the lease.
      if (!expires) return 0
      await this.opts.yieldTo?.(signal)
     }
    } finally {
      if (expires) await this.store.write([{ sql: 'UPDATE tq_lease SET expires=0 WHERE business=? AND generation=?', params: [b,generation], expect: 1 }], { id: `tq:release:${randomUUID()}`, durability: 'full', priority: 3 })
    }
    return worked ? 0 : scanMs
  }

  // With `more`, the same commit also claims the next batch, or releases the lease when nothing is due.
  // Undefined means the caller must release the lease itself.
  private async finish(generation: number, results: Result[], signal: AbortSignal, more = false): Promise<{ expires: number, items: Item[] } | undefined> {
    if (signal.aborted) return
    const b = this.business
    const proof = `tq:finish:${randomUUID()}`
    const steps: Step[] = []
    for (const { item, amount } of results) {
      const { id, digest, attempts } = item
      if (amount === undefined) {
        const dead = attempts + 1 >= this.opts.maxAttempts
        const delay = dead ? null : Math.min(60000, this.opts.retryMs * 2 ** attempts)
        steps.push({ sql: `UPDATE tq_pending SET attempts=attempts+1,due=${now}+? WHERE business=? AND id=? AND attempts=? AND due IS NOT NULL`, params: [delay,b,id,attempts], expect: 1 })
        if (!dead) continue
      } else {
        if (Array.isArray(amount)) steps.push(...amount)
        else steps.push(
          { sql: 'INSERT INTO tq_detail VALUES(?,?,?)', params: [b,id,amount] },
          { sql: 'INSERT INTO tq_summary VALUES(?,?) ON CONFLICT(business) DO UPDATE SET total=total+excluded.total', params: [b,amount] }
        )
        steps.push({ sql: 'DELETE FROM tq_pending WHERE business=? AND id=? AND attempts=?', params: [b,id,attempts], expect: 1 })
      }
      steps.push({ sql: `UPDATE tq_receipt SET state=?,proof=? WHERE business=? AND id=? AND digest=? AND state='pending'`, params: [amount === undefined ? 'dead' : 'done',proof,b,id,digest], expect: 1 })
    }
    // Last statement fences the entire transaction, including time spent queued.
    if (more) steps.push({ sql: due, params: [b,this.opts.batch] },
      { sql: `UPDATE tq_lease SET expires=CASE WHEN EXISTS(SELECT 1 FROM tq_pending WHERE business=? AND due<=${now}) THEN ${now}+? ELSE 0 END
        WHERE business=? AND generation=? AND expires>${now} RETURNING expires`, params: [b,this.opts.leaseMs,b,generation], expect: 1 })
    else steps.push({ sql: `UPDATE tq_lease SET expires=expires WHERE business=? AND generation=? AND expires>${now}`, params: [b,generation], expect: 1 })
    const r = await this.store.write(steps, { id: proof, durability: 'full', priority: 3 })
    if (ok(r.status)) return more ? { items: r.rows.at(-2)!, expires: r.rows.at(-1)![0].expires } : undefined
    // Never split stale claims or ambiguous commits. Business expect failures are conflicts too.
    if (r.status === 'conflict') {
      const lease = await this.store.read([{ sql: `SELECT 1 FROM tq_lease WHERE business=? AND generation=? AND expires>${now}`, params: [b,generation] }])
      if (!ok(lease.status) || !lease.rows[0].length) return
    } else if (r.status !== 'limit' && r.status !== 'restricted' &&
      (r.status !== 'rolledBack' || [5,6,10,13].includes((r.code ?? 0) & 255))) throw Error(r.status)
    if (results.length === 1) {
      if (results[0].amount === undefined) throw Error(r.status)
      await this.finish(generation, [{ item: results[0].item }], signal)
      return
    }
    const mid = Math.floor(results.length / 2)
    await this.finish(generation, results.slice(0,mid), signal)
    await this.finish(generation, results.slice(mid), signal)
  }
}

// Append to the source business transaction. No forwarding loop or network transport.
export function stageEvent(business: string, id: string, value: number | string): Step {
  const digest = message(business,id,value)
  return { sql: `INSERT INTO tq_event VALUES(?,?,${slot(value)},?)`, params: [business,id,value,digest], expect: 1 }
}
export async function reconcileEvent(source: Store, target: TaskQueue, id: string) {
  const receipt = await target.receipt(id)
  if (receipt?.state !== 'done' || !receipt.proof) return 'pending'
  const b = target.business
  const r = await source.write([{ sql: 'DELETE FROM tq_event WHERE business=? AND id=? AND digest=?', params: [b,id,receipt.digest], expect: 1 }],
    { id: `tq:ack:${hash(b,id,receipt.digest)}`, durability: 'full' })
  return r.status
}
