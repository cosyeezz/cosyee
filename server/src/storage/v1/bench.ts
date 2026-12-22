import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { createHistogram, monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { Storage } from './core.ts'

// A fast rejection or an empty read must not count as successful throughput.
function checkSample(rows: any[][], key: number) {
  assert.equal(rows[0]?.length, 1)
  assert.equal(rows[0][0].k, key)
}

function checkProgress(reads: number, writes: number, persisted: number) {
  assert.ok(reads > 0 && writes > 0, 'no mixed workload progress')
  assert.equal(persisted, writes, 'commits differ from persisted increments')
}

const roles = ['sessions', 'usage', 'global'] as const
const tiers = {
  smoke: { keys: 32, concurrency: 6, operations: 120, durationMs: 0, pauseMs: 0 },
  small: { keys: 256, concurrency: 6, operations: 3000, durationMs: 0, pauseMs: 0 },
  medium: { keys: 4096, concurrency: 24, operations: 30000, durationMs: 0, pauseMs: 0 },
  large: { keys: 65536, concurrency: 96, operations: 300000, durationMs: 0, pauseMs: 0 },
  soak: { keys: 4096, concurrency: 12, operations: 0, durationMs: 3600000, pauseMs: 100 },
}
type Tier = keyof typeof tiers

function latency(hist: Pick<ReturnType<typeof createHistogram>, 'count' | 'percentile' | 'max'>) {
  if (!hist.count) return null
  return { p50Ms: hist.percentile(50) / 1e6, p95Ms: hist.percentile(95) / 1e6,
    p99Ms: hist.percentile(99) / 1e6, maxMs: hist.max / 1e6 }
}

async function run(root: string, tier: Tier, readers: number) {
  const config = tiers[tier]
  const dir = await mkdtemp(join(root, 'cosyee-bench-'))
  const storage = new Storage(dir, readers)
  const loop = monitorEventLoopDelay({ resolution: 10 })
  try {
    await storage.start()
    const stores = roles.map(role => storage.store(role))
    for (const [i, store] of stores.entries()) {
      const ddl = await store.write([{ sql: 'CREATE TABLE bench_data(k INTEGER PRIMARY KEY, n INTEGER NOT NULL, body TEXT NOT NULL)' }], { id: `bench:${i}:ddl` })
      assert.equal(ddl.status, 'committed')
      for (let k = 0; k < config.keys; k += 32) {
        const values = Array.from({ length: 32 }, (_, j) => `(${k + j},0,?)`)
        const seed = await store.write([{
          sql: `INSERT INTO bench_data VALUES ${values.join(',')}`,
          params: Array(32).fill('x'.repeat(256)), expect: 32,
        }], { id: `bench:${i}:seed:${k}`, durability: 'normal' })
        assert.equal(seed.status, 'committed')
      }
    }

    const stats = roles.map(role => ({ role, reads: createHistogram(), writes: createHistogram(), overloaded: 0 }))
    let next = 0
    let stopped = false
    let peakRss = process.memoryUsage.rss()
    loop.enable()
    const start = performance.now()
    async function lane() {
      while (!stopped && (config.operations ? next < config.operations : performance.now() - start < config.durationMs)) {
        const seq = next++
        const i = seq % roles.length
        const round = Math.floor(seq / roles.length)
        const write = round % 5 < 2
        const key = (round * 7919) % config.keys
        const options = { priority: Math.floor(round / 5) % 5, sessionId: `s${key % 64}` }
        const stat = stats[i]
        const before = performance.now()
        const result = write
          ? await stores[i].write([{ sql: 'UPDATE bench_data SET n=n+1 WHERE k=?', params: [key], expect: 1 }],
              { ...options, id: `bench:${i}:update:${round}`, durability: round % 5 === 0 ? 'full' : 'normal' })
          : await stores[i].read([{ sql: 'SELECT k,n,body FROM bench_data WHERE k=?', params: [key] }], options)
        const ns = Math.max(1, Math.round((performance.now() - before) * 1e6))
        if (result.status === 'overloaded') {
          stat.overloaded++
          await delay(1)
        } else {
          assert.ok(result.status === 'committed' || result.status === 'duplicate', `unexpected status: ${result.status}`)
          if (!write) checkSample(result.rows, key)
          const histogram = write ? stat.writes : stat.reads
          histogram.record(ns)
        }
        if (seq % 256 === 0) peakRss = Math.max(peakRss, process.memoryUsage.rss())
        if (config.pauseMs) await delay(config.pauseMs)
      }
    }
    // Drain other lanes before closing even when a sample fails.
    const settled = await Promise.allSettled(Array.from({ length: config.concurrency }, () => lane().catch(error => {
      stopped = true
      throw error
    })))
    loop.disable()
    const elapsedMs = performance.now() - start
    for (const result of settled) if (result.status === 'rejected') throw result.reason
    let successful = 0
    for (const [i, stat] of stats.entries()) {
      const verify = await stores[i].read([{ sql: 'SELECT SUM(n) AS total FROM bench_data' }])
      assert.equal(verify.status, 'committed')
      checkProgress(stat.reads.count, stat.writes.count, verify.rows[0][0].total)
      successful += stat.reads.count + stat.writes.count
    }
    return {
      tier, readers, config, elapsedMs, attempted: next, successful, opsPerSec: successful * 1000 / elapsedMs,
      sampledPeakRssBytes: Math.max(peakRss, process.memoryUsage.rss()), eventLoop: latency(loop),
      databases: stats.map(({ role, reads, writes, overloaded }) => ({
        role, reads: reads.count, writes: writes.count, overloaded, readLatency: latency(reads), writeLatency: latency(writes),
      })),
    }
  } finally {
    loop.disable()
    await storage.close()
  }
}

export async function bench(root: string, scale: string) {
  assert.ok(scale === 'full' || Object.hasOwn(tiers, scale), 'expected smoke, small, medium, large, full or soak')
  const selected: Tier[] = scale === 'full' ? ['small', 'medium', 'large'] : [scale as Tier]
  const results = []
  for (const tier of selected) {
    for (const readers of tier === 'smoke' || tier === 'soak' ? [1] : [1, 2, 4]) {
      results.push(await run(root, tier, readers))
    }
  }
  const report = { scale, node: process.version, sqlite: process.versions.sqlite, results }
  console.log(JSON.stringify(report))
  return report
}
