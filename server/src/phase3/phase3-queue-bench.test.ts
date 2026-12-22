import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { expect, it } from 'vitest'
import { CommitQueue, SerialWriter } from './phase3-serial.js'

type Mode = 'direct' | 'queue' | 'group'
type Order = 'forward' | 'reverse'
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
const count = 110
const sql = {
  configure: 'PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL',
  begin: 'BEGIN IMMEDIATE',
  insert: 'INSERT OR IGNORE INTO events VALUES(?,?)',
  commit: 'COMMIT',
}
interface Sample {
  batch?: number
  id: number
  key: number
  changes: number
  startMs: number
  beforeBeginMs: number
  lockMs: number
  insertMs: number
  commitMs: number
  totalMs: number
  ipcInMs: number
  ipcOutMs: number
  queueWaitMs: number
}
type Message = { type: 'ready' } | { type: 'write'; key: number; startMs: number }
  | { type: 'done'; rows: Sample[] }

// Both ends use Node's process-relative monotonic clock. Only one outstanding request per producer.
const producer = `
const { parentPort: port, workerData: w } = require('node:worker_threads')
const { id, count, sql } = w
const gate = new Int32Array(w.gate)
const rows = []
let db, stmt
if (w.mode === 'direct') {
  db = new (require('node:sqlite').DatabaseSync)(w.file)
  db.exec(sql.configure)
  stmt = db.prepare(sql.insert)
} else {
  port.on('message', ack => {
    const end = performance.now()
    const { sentMs, ...row } = ack
    if (row.key !== rows.length) throw Error('unexpected acknowledgement')
    rows.push({ ...row, ipcOutMs: end - sentMs, totalMs: end - row.startMs })
    if (rows.length === count) finish()
    else request(rows.length)
  })
}
function request(key) {
  port.postMessage({ type: 'write', key, startMs: performance.now() })
}
function finish() {
  if (db) db.close()
  port.postMessage({ type: 'done', rows })
  port.close()
}
port.postMessage({ type: 'ready' })
if (Atomics.wait(gate, 0, 0, 10000) === 'timed-out') throw Error('start barrier timeout')
if (db) {
  for (let key = 0; key < count; key++) {
    const startMs = performance.now()
    db.exec(sql.begin)
    const locked = performance.now()
    const changes = Number(stmt.run(key, id).changes)
    const inserted = performance.now()
    db.exec(sql.commit)
    const end = performance.now()
    rows.push({ id, key, changes, startMs, beforeBeginMs: 0, lockMs: locked - startMs,
      insertMs: inserted - locked, commitMs: end - inserted, totalMs: end - startMs,
      ipcInMs: 0, ipcOutMs: 0, queueWaitMs: 0 })
  }
  finish()
} else request(0)
`

const totals:Record<Mode,number[]>={direct:[],queue:[],group:[]}
async function trial(order: Order, round: number, mode: Mode) {
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-phase3-queue-'))
  const file = join(dir, 'writes.sqlite')
  const pool: Worker[] = []
  const writer = new SerialWriter(256)
  let connection: import('node:sqlite').DatabaseSync | undefined
  let beginGroup=0, lockedGroup=0, commitMs=0, batch=0
  class MeasuredDatabase extends DatabaseSync {
    override exec(statement: string) {
      const start = performance.now()
      super.exec(statement)
      if (statement === sql.begin) {
        batch++
        beginGroup = start
        lockedGroup = performance.now()
      } else if (statement === sql.commit) commitMs = performance.now() - start
    }
  }
  try {
    const db = connection = mode === 'group' ? new MeasuredDatabase(file) : new DatabaseSync(file)
    db.exec(sql.configure)
    db.exec('CREATE TABLE events(k INTEGER PRIMARY KEY, origin INTEGER NOT NULL)')
    const stmt = db.prepare(sql.insert)
    const grouped = mode === 'group' ? new CommitQueue(db) : undefined
    const gate = new SharedArrayBuffer(4)
    const flag = new Int32Array(gate)
    let ready = 0
    const results = await Promise.all([0, 1].map(id => new Promise<Sample[]>((resolve, reject) => {
      const worker = new Worker(producer, { eval: true, workerData: { id, count, mode, file, sql, gate } })
      pool.push(worker)
      worker.once('error', reject)
      worker.once('exit', code => reject(Error(`producer ${id} exited before completion: ${code}`)))
      worker.on('message', (message: Message) => {
        const received = performance.now()
        if (message.type === 'ready') {
          if (++ready === 2) {
            Atomics.store(flag, 0, 1)
            Atomics.notify(flag, 0)
          }
          return
        }
        if (message.type === 'done') return resolve(message.rows)
        const { key, startMs } = message
        if (grouped) {
          // origin 是生产者标识，不属于请求内容。重复样本关联原批次，不计为新写入。
          let insertMs = 0
          void grouped.enqueue(String(key), String(key), () => {
            const start = performance.now()
            if (Number(stmt.run(key,id).changes) !== 1) throw Error('unexpected duplicate')
            insertMs = performance.now() - start
            return String(batch)
          }).then(row => {
            if (row.status !== 'committed') throw Error('unknown commit')
            const begin = row.duplicate ? received : beginGroup
            worker.postMessage({
              id,key,startMs,insertMs,batch:Number(row.result),changes:row.duplicate ? 0 : 1,
              ipcInMs:received-startMs,queueWaitMs:begin-received,beforeBeginMs:begin-startMs,
              lockMs:row.duplicate ? 0 : lockedGroup-beginGroup,commitMs:row.duplicate ? 0 : commitMs,sentMs:performance.now()
            })
          }).catch(reject)
          return
        }
        void writer.enqueue(queueWaitMs => {
          const begin = performance.now()
          db.exec(sql.begin)
          const locked = performance.now()
          const changes = Number(stmt.run(key, id).changes)
          const inserted = performance.now()
          db.exec(sql.commit)
          const committed = performance.now()
          return { id, key, changes, startMs, beforeBeginMs: begin - startMs,
            lockMs: locked - begin, insertMs: inserted - locked, commitMs: committed - inserted,
            ipcInMs: received - startMs, queueWaitMs }
        }).then(row => worker.postMessage({ ...row, sentMs: performance.now() })).catch(reject)
      })
    })))
    for (const [id, samples] of results.entries()) {
      expect(samples).toHaveLength(count)
      expect(samples.every((r, key) => r.id === id && r.key === key)).toBe(true)
    }
    await grouped?.close()
    const rows = results.flat()
    const successes = rows.reduce((sum, r) => sum + r.changes, 0)
    const unique = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n)
    expect(successes).toBe(count)
    expect(unique).toBe(count)
    if(mode==='group'){
      const groups=new Set(rows.map(r=>r.batch))
      expect(groups.has(undefined)).toBe(false)
      expect(groups.size).toBe(batch)
      expect(batch).toBeGreaterThanOrEqual(count)
    }
    for(const row of rows){
      expect(Number.isFinite(row.totalMs)&&row.totalMs>=0).toBe(true)
      totals[mode].push(row.totalMs)
    }
    console.log(JSON.stringify({ bench: 'phase3-queue', order, round, mode, successes, unique, rows }))
  } finally {
    await Promise.all(pool.map(worker => worker.terminate()))
    await writer.close()
    connection?.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

const synthetic = process.env.COSYEE_QUEUE_SYNTHETIC
const enabled = process.env.COSYEE_QUEUE_BENCH === '1' && !synthetic
for (const order of ['forward', 'reverse'] as const) {
  const modes: Mode[] = order === 'forward' ? ['direct', 'queue', 'group'] : ['group', 'queue', 'direct']
  for (let round = 1; round <= 3; round++) {
    it.runIf(enabled)(`phase3 queue ${order} ${round}`, async () => {
      for (const mode of modes) await trial(order, round, mode)
    }, 60000)
  }
}

it.runIf(enabled || synthetic === 'pass' || synthetic === 'fail')('全部请求 p50、p99 不高于直写', () => {
  if (synthetic) {
    for (let i = 0; i < 1320; i++) {
      totals.direct.push(i)
      totals.queue.push(i + 2)
      totals.group.push(i + (synthetic === 'fail' ? 1 : 0))
    }
  }
  for(const series of Object.values(totals)){
    expect(series).toHaveLength(1320)
    series.sort((a,b)=>a-b)
  }
  for(const q of [0.5,0.99]){
    const i=Math.ceil(totals.direct.length*q)-1
    const direct=totals.direct[i],group=totals.group[i]
    console.log(JSON.stringify({q,direct,queue:totals.queue[i],group,pass:group<=direct}))
    expect.soft(group).toBeLessThanOrEqual(direct)
  }
})
