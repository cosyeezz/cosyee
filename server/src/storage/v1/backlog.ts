import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { Storage } from './core.ts'
import { TaskQueue } from './tasks.ts'

const messages = 3000
const concurrency = 8
const business = 'backlog'

async function waitForPending(queue: TaskQueue, maximum: number) {
  const deadline = performance.now() + 120000
  for (;;) {
    const { pending, dead } = await queue.backlog()
    assert.equal(dead, 0)
    if (pending <= maximum) return
    assert.ok(performance.now() < deadline, `drain timeout: ${pending} pending`)
    await sleep(10)
  }
}

export async function backlog(root: string) {
  const storage = new Storage(await mkdtemp(join(root, 'cosyee-backlog-')))
  try {
    await storage.start()
    const first = new TaskQueue(storage.store('usage'), business)
    await first.init()
    const enqueueStart = performance.now()
    for (let base = 1; base <= messages; base += concurrency) {
      const writes = await Promise.allSettled(Array.from(
        { length: Math.min(concurrency, messages - base + 1) },
        (_, i) => first.enqueue(String(base + i), base + i)
      ))
      for (const write of writes) {
        if (write.status === 'rejected') throw write.reason
        assert.equal(write.value, 'committed')
      }
    }
    const enqueueMs = performance.now() - enqueueStart
    const duplicatePending = await first.enqueue('1', 1)
    assert.equal(duplicatePending, 'duplicate')
    const initial = await first.backlog()
    assert.equal(initial.pending, messages)
    assert.equal(initial.dead, 0)

    const start = performance.now()
    try {
      await first.start()
      await waitForPending(first, messages - 1)
    } finally { await first.stop() }
    const stopped = await first.backlog()
    assert.ok(stopped.pending > 0 && stopped.pending < messages)
    assert.equal(stopped.dead, 0)

    await storage.reopen('usage')
    const store = storage.store('usage')
    const resumed = new TaskQueue(store, business)
    assert.equal((await resumed.backlog()).pending, stopped.pending)
    const restart = performance.now()
    try {
      await resumed.start()
      await waitForPending(resumed, 0)
    } finally { await resumed.stop() }
    const end = performance.now()
    const duplicateDone = await resumed.enqueue('1', 1)
    const conflict = await resumed.enqueue('1', 2)
    assert.equal(duplicateDone, 'duplicate')
    assert.equal(conflict, 'conflict')
    const final = await resumed.backlog()
    assert.equal(final.pending, 0)
    assert.equal(final.dead, 0)

    const result = await store.read([
      { sql: "SELECT count(*) AS done FROM tq_receipt WHERE business=? AND state='done' AND proof IS NOT NULL", params: [business] },
      { sql: 'SELECT count(*) AS details FROM tq_detail WHERE business=? AND id=CAST(amount AS TEXT) AND amount BETWEEN 1 AND ?', params: [business, messages] },
      { sql: 'SELECT total FROM tq_summary WHERE business=?', params: [business] }
    ])
    assert.equal(result.status, 'committed')
    const { done } = result.rows[0][0]
    const { details } = result.rows[1][0]
    const { total } = result.rows[2][0]
    assert.equal(done, messages)
    assert.equal(details, messages)
    assert.equal(total, messages * (messages + 1) / 2)
    const report = { messages, concurrency, enqueueMs, initial, stopped, final,
      drainMs: end - start, resumeDrainMs: end - restart,
      duplicatePending, duplicateDone, conflict, done, details, total }
    console.log(JSON.stringify(report))
    return report
  } finally { await storage.close() }
}
