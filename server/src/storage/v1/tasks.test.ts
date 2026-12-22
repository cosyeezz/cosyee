import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Store } from './core.ts'
import { TaskQueue, stageEvent, reconcileEvent } from './tasks.ts'

import {it} from './storage.fixture.ts'
it('task receipts',async({db})=>test(db.store('sessions')))
async function test(store: Store) {
  const business = randomUUID()
  const text = new TaskQueue(store, randomUUID(), { scanMs: 30, retryMs: 10, maxAttempts: 1,
    handle: async (payload, id, signal) => {
      signal.throwIfAborted()
      assert.equal(payload, id === 'broken' ? '' : '001\0中文')
      return [{ sql: 'INSERT INTO tq_test_output VALUES(?)', params: [id], expect: id === 'broken' ? 2 : 1 }]
    }
  })
  await store.write([{ sql: 'CREATE TABLE tq_test_output(id TEXT PRIMARY KEY)' }], { id: randomUUID() })
  await assert.rejects(text.enqueue('large', 'x'.repeat(65537)))
  assert.equal(await text.enqueue('broken', ''), 'committed')
  assert.equal(await text.enqueue('text', '001\0中文'), 'committed')
  assert.equal(await text.enqueue('text', '001\0中文'), 'duplicate')
  assert.equal(await text.enqueue('text', '001'), 'conflict')
  assert.equal((await text.backlog()).pending, 2)
  await text.start()
  try {
    const end = Date.now() + 5000
    while ((await text.backlog()).pending) {
      assert.ok(Date.now() < end)
      await sleep(15)
    }
    assert.equal((await text.backlog()).dead, 1)
    assert.equal((await text.receipt('text'))?.state, 'done')
    assert.deepEqual((await store.read([{ sql: 'SELECT id FROM tq_test_output' }])).rows[0].map(r => r.id), ['text'])
  } finally { await text.stop() }
  const seed = new TaskQueue(store, business)
  await seed.init()
  assert.equal(await seed.enqueue('one', 3), 'committed')
  assert.equal(await seed.enqueue('one', 3), 'duplicate')
  assert.equal(await seed.enqueue('one', 4), 'conflict')
  for (const id of ['bad', 'slow', 'two']) await seed.enqueue(id, 2)
  await seed.stop()

  const options = { scanMs: 40, timeoutMs: 50, retryMs: 20, maxAttempts: 2 }
  let attempts = 0
  const worker = new TaskQueue(store, business, { ...options, compute: async (value, id, signal) => {
    if (id === 'bad') { attempts++; throw new Error('bad record') }
    if (id === 'slow') await sleep(5000, undefined, { signal })
    return value
  } })
  const waitFor = async (id: string, state: string) => {
    const end = Date.now() + 5000
    while ((await worker.receipt(id))?.state !== state) {
      assert.ok(Date.now() < end, `${id}: expected ${state}`)
      await sleep(15)
    }
  }
  await worker.start()
  try {
    await waitFor('two', 'done')
    await waitFor('bad', 'dead')
    await waitFor('slow', 'dead')
    assert.equal(attempts, 2)
    assert.equal(await worker.enqueue('one', 3), 'duplicate')
    assert.equal(await worker.enqueue('one', 8), 'conflict')
    assert.equal(await worker.enqueue('wake', 5), 'committed')
    await waitFor('wake', 'done')
    const { rows } = await store.read([
      { sql: 'SELECT total FROM tq_summary WHERE business=?', params: [business] },
      { sql: 'SELECT count(*) AS n FROM tq_detail WHERE business=?', params: [business] },
      { sql: 'SELECT count(*) AS n FROM tq_pending WHERE business=?', params: [business] }
    ])
    assert.deepEqual(rows.map(r => Object.values(r[0])[0]), [10, 3, 2])
    // One guarded Store simulates both roles; no direct database access.
    await store.write([stageEvent(business, 'event', 7)], { id: randomUUID() })
    assert.equal(await reconcileEvent(store, worker, 'event'), 'pending')
    await worker.enqueue('event', 7)
    await waitFor('event', 'done')
    assert.equal(await reconcileEvent(store, worker, 'event'), 'committed')
  } finally { await worker.stop() }

  let entered!: () => void
  const running = new Promise<void>(resolve => { entered = resolve })
  const blocked = new TaskQueue(store, business, { compute: async (value, _id, signal) => {
    entered()
    await sleep(5000, undefined, { signal })
    return value
  } })
  await blocked.enqueue('cancel', 9)
  await blocked.start()
  try {
    await Promise.race([running, sleep(2000, undefined, { ref: false })])
    assert.ok(blocked.busy)
  } finally { await blocked.stop() }
  assert.equal((await worker.receipt('cancel'))?.state, 'pending')
  const resumed = new TaskQueue(store, business)
  await resumed.start()
  try { await waitFor('cancel', 'done') } finally { await resumed.stop() }
}
