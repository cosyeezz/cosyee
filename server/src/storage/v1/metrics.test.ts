import assert from 'node:assert/strict'
import { Metrics, Scheduler } from './metrics.ts'

function deferred(){
 let resolve!:()=>void
 const promise=new Promise<void>(done=>{resolve=done})
 return {promise,resolve}
}
import {it} from 'vitest'
it('scheduler and metrics',test)
async function test() {
  const disabled = new Metrics()
  disabled.tryEmit('read', 1)
  assert.deepEqual(disabled.pull(), [])
  const metrics = new Metrics(2)
  const ids = { sessionId: 's1', body: 'secret', token: 'secret' }
  metrics.tryEmit('read', 1, ids)
  ids.sessionId = 'changed'
  metrics.tryEmit('write', 2)
  metrics.tryEmit('wal', 3)
  assert.equal(metrics.dropped, 1)
  assert.deepEqual(metrics.pull(1), [{ name: 'read', value: 1, ids: { sessionId: 's1' } }])
  metrics.tryEmit('retry', 4)
  assert.deepEqual(metrics.pull().map(event => event.value), [2, 4])
  metrics.tryEmit('secret', 1)
  metrics.tryEmit('read', NaN)
  metrics.tryEmit('read', 1, { get sessionId(): string { throw Error('offline') } })
  assert.deepEqual(metrics.pull(), [])

  const scheduler = new Scheduler()
  const gate = deferred()
  const started = deferred()
  const active = new AbortController()
  const first = scheduler.run(async () => {
    started.resolve()
    await gate.promise
    return 42
  }, { signal: active.signal })
  await started.promise
  active.abort()
  const order: string[] = []
  const submit = (sessionId: string, priority = 2) => scheduler.run(async () => order.push(sessionId), { sessionId, priority })
  const pending = [submit('a'), submit('a'), submit('b'), submit('urgent', 0)]
  const stop = new AbortController()
  const forbidden = async () => order.push('unexpected')
  const cancelled = scheduler.run(forbidden, { signal: stop.signal })
  stop.abort()
  await assert.rejects(cancelled, { message: 'cancelled' })
  await assert.rejects(scheduler.run(forbidden, { signal: stop.signal }), { message: 'cancelled' })
  await assert.rejects(scheduler.run(forbidden, { timeoutMs: 1 }), { message: 'timeout' })
  await assert.rejects(scheduler.run(forbidden, { bytes: Number.MAX_SAFE_INTEGER }), { message: 'overloaded' })
  assert.deepEqual(order, [])
  gate.resolve()
  assert.equal(await first, 42)
  await Promise.all(pending)
  assert.deepEqual(order, ['urgent', 'a', 'b', 'a'])
  await assert.rejects(scheduler.run(async () => { throw Error('worker') }), /worker/)
  assert.equal(await scheduler.run(async () => 1), 1)

  const full = new Scheduler()
  const batch = Array.from({ length: 112 }, (_, i) => full.run(async () => i, { sessionId: String(i >> 4) }))
  await assert.rejects(full.run(forbidden, { sessionId: 'extra' }), /overloaded/)
  await assert.rejects(full.run(forbidden, { sessionId: '0', priority: 0 }), /overloaded/)
  const reserved = full.run(async () => 'reserved', { priority: 1 })
  assert.equal(await reserved, 'reserved')
  assert.equal((await Promise.all(batch)).length, 112)

  const sized = new Scheduler()
  const chunk = 4 * 1024 * 1024
  const writes = ['a', 'b', 'c'].map(sessionId => sized.run(async () => 1, { sessionId, bytes: chunk }))
  await assert.rejects(sized.run(forbidden, { sessionId: 'a', bytes: 1 }), /overloaded/)
  await assert.rejects(sized.run(forbidden, { sessionId: 'd', bytes: chunk }), /overloaded/)
  await sized.run(async () => 1, { priority: 0, sessionId: 'd', bytes: chunk })
  await Promise.all(writes)

  const fair = new Scheduler()
  const levels: number[] = []
  await Promise.all([...Array<number>(40).fill(0), 4].map((priority, i) =>
    fair.run(async () => levels.push(priority), { priority, sessionId: String(i) })))
  assert.ok(levels.indexOf(4) >= 0 && levels.indexOf(4) < 32)
}
