import { it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Storage } from '../storage/v1/core.ts'
import { Metrics } from '../storage/v1/metrics.ts'
import { storageSource } from './storage.ts'
import { MockSink } from '../../../shared/src/observability/v1/index.ts'

it('存储双订阅', async () => {
  const metrics = new Metrics(64)
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-metrics-'))
  const db = new Storage(dir,1,metrics)
  const source = storageSource(metrics)
  const one=new MockSink(), two=new MockSink()
  const stop=source.subscribe(one)
  source.subscribe(two)
  try {
    await db.start()
    const store=db.store('sessions')
    const r=await store.write([{sql:'CREATE TABLE smoke(x INTEGER)'}],{id:'instrumented',sessionId:'test'})
    assert.equal(r.status,'committed')
    await store.read([{sql:'SELECT count(*) FROM smoke'}])
    await store.lookup('instrumented')
    const stats=source.drain()
    assert.equal(stats.sourceDropped,1)
    assert.equal(stats.deliveryDropped,0)
    assert.equal(stats.invalid,0)
    assert.equal(source.drain().pulled,0)
    const rows=one.pull()
    assert.deepEqual(two.pull(),rows)
    assert(rows.some(x=>x.ids!.operationId==='instrumented' && x.name==='storage.write'))
    assert(!JSON.stringify(rows).includes('smoke'))
    stop()
    await store.checkpoint()
    source.drain()
    assert.equal(one.pull().length,0)
    assert(two.pull().some(x=>x.name==='storage.checkpoint'))
  } finally {
    await db.close()
    assert(dir.startsWith(join(tmpdir(), 'cosyee-metrics-')))
    rmSync(dir, {recursive:true})
  }
})
