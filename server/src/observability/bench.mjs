import assert from 'node:assert/strict'
import { capacity, historyIndex, matrix, order, series, stream } from './bench-fixtures.mjs'

assert(globalThis.observationGuard && process.permission, 'use run.cjs bench.mjs')
// Executable specifications; never accept a benchmark with a missing arm or silent no-op.
assert.equal(matrix(true).length, 27)
assert.deepEqual(order(17).sort(), [...'ABCDE'])
assert.deepEqual(order(17), order(17))
assert.equal(capacity(100).rows, 2124500)
assert.equal(capacity(128).state, 'compact')
assert.equal(capacity(151).state, 'stop-normal')
assert.equal(capacity(512).state, 'memory')
const sample = series()
assert.equal(sample.report().p95, null)
for (let i = 1; i <= 100; i++) sample.add(i)
assert.equal(sample.report().p95, 95)
const check = (await stream(matrix(false)[0], 3, null, false, 0))()
assert.equal(check.completed, 3)
assert.equal(check.attempts, 0)
assert.equal(check.firstTextMs.n, 3)
assert.equal(check.gapMs.n, 21)
const { createPipeline } = await import('./pipeline.ts')
const { noop } = await import('../../../shared/src/observability/v1/index.ts')
assert.equal(typeof noop.tryRecord, 'function')
assert.equal(typeof createPipeline, 'function')

const minimumCoveragePct = 95
assert.equal(coverage(100, { confirmed: 94 }).coverageQualified, false)
assert.equal(coverage(100, { confirmed: 95 }).coverageQualified, true)
assert.equal(coverage(100, { confirmed: 0 }).coveragePct, 0)
assert.equal(coverage(0, null).coverageQualified, null)
function coverage(attempts, worker) {
  if (!worker) return { coveragePct: null, coverageQualified: null }
  const coveragePct = 100 * worker.confirmed / attempts
  return { coveragePct, coverageQualified: coveragePct >= minimumCoveragePct }
}

const [mode = 'short', roundsText, countText, soakText, ...extra] = process.argv.slice(2)
assert(['short', 'full'].includes(mode) && !extra.length)
function integer(text, fallback, min, max) {
  if (text === undefined) return fallback
  assert(/^\d+$/.test(text) && +text >= min && +text <= max)
  return Number(text)
}
const full = mode === 'full'
const rounds = integer(roundsText, full ? 5 : 1, 1, 100)
const count = integer(countText, full ? 1000 : 32, 1, 100000)
const soakSeconds = integer(soakText, 0, 0, 86400)
const loads = matrix(full)
const log = data => console.log(JSON.stringify(data))
log({ mode, rounds, count, soakSeconds, minimumCoveragePct, node: process.version, platform: process.platform,
  arch: process.arch, simulated: ['history', 'tools', 'approval', 'disconnect', 'text_delta', 'slow worker'],
  unmeasured: ['visible frames', 'network', 'isolated database write latency', 'pipeline queue residence', 'real business failures'],
  capacityModel: [100, 128, 151, 512].map(n => capacity(n)) })

const rss = () => process.memoryUsage.rss() / 1048576
async function measure(load, arm, durationMs = 0) {
  const history = historyIndex(load.history)
  const initial = rss()
  let ackAge
  function onBatch(records) {
    if (ackAge) ackAge.add(Date.now() - records[0].at)
  }
  const pipeline = 'CDE'.includes(arm) ? createPipeline(arm === 'E'
    ? { storage: 'temporary', faults: { delayMs: 5 }, onBatch } : { storage: 'memory', onBatch, coalesceMs: 750,
        analysis:{scope:{account:'local',node:'local',session:'local'}} }) : null
  const sink = pipeline ?? (arm === 'B' ? noop : null)
  const run = (n, ms) => stream(load, n, sink, arm === 'D', ms, history)
  let timer
  try {
    const warm = (await run(32, 0))()
    assert.equal(warm.completed, 32)
    await pipeline?.flush()
    ackAge = series()
    const before = pipeline?.stats()
    assert.equal(before?.invalid ?? 0, 0)
    const startRss = rss()
    let peak = startRss, pendingPeak = 0, samples = 0
    function observe() {
      peak = Math.max(peak, rss())
      pendingPeak = Math.max(pendingPeak, pipeline?.stats().pending ?? 0)
      samples++
    }
    timer = setInterval(observe, 250)
    const io = process.resourceUsage()
    const cpu = process.cpuUsage()
    const start = performance.now()
    const report = await run(count, durationMs)
    const elapsedMs = performance.now() - start
    observe()
    const flushStart = performance.now()
    await pipeline?.flush()
    const end = performance.now()
    const usage = process.cpuUsage(cpu)
    const afterIo = process.resourceUsage()
    clearInterval(timer)
    observe()
    const endRss = rss()
    const wallMs = end - start
    const cpuMs = (usage.user + usage.system) / 1000
    const business = report()
    const stats = pipeline?.stats()
    let worker = null
    if (pipeline) {
      const query = performance.now()
      const snapshot = await pipeline.snapshot()
      worker = { snapshotMs: performance.now() - query, series: snapshot.series.length,
        pendingPeak, filtered: (stats.filtered ?? 0) - (before.filtered ?? 0), ackAgeMs: ackAge.report(), invalid: stats.invalid - before.invalid,
        overflow: stats.overflow - before.overflow, confirmed: stats.confirmed - before.confirmed,
        evicted: stats.evicted - before.evicted, dropped: stats.dropped - before.dropped, lost: stats.lost - before.lost,
        pending: stats.pending, state: stats.state, storage: stats.storage, restarts: stats.restarts - before.restarts }
      if (arm === 'E') {
        const queryStart = performance.now()
        const page = await pipeline.snapshot({ view: 'windows' })
        worker.windowQueryMs = performance.now() - queryStart
        worker.windows = page.windows.length
        worker.storage = page.stats.storage
        worker.diskBytes = page.stats.diskBytes
        worker.storageFailures = page.stats.storageFailures
        worker.skippedWrites = page.stats.skippedWrites
        worker.sampledOut = stats.sampledOut - before.sampledOut
      }
      assert.equal(worker.pending, 0)
      if (worker.confirmed > 0) assert(worker.series > 0)
      assert.equal(worker.dropped, business.rejected + worker.lost)
      assert.equal(worker.confirmed + worker.lost, business.accepted)
      assert.equal(worker.invalid, 0)
    }
    assert.equal(business.attempts > 0, arm !== 'A')
    return { arm, ...business, ...coverage(business.attempts, worker), elapsedMs, wallMs, flushMs: pipeline ? end - flushStart : null,
      cpuMs, corePct: 100 * cpuMs / wallMs, cpuUsPerInteraction: cpuMs * 1000 / business.completed,
      rssMiB: { initial, start: startRss, end: endRss, peak, samples }, growthMiB: peak - initial,
      rssMiBPerMinute: wallMs >= 1000 ? (endRss - startRss) * 60000 / wallMs : null,
      fsBlocks: process.platform === 'win32' ? null : { read: afterIo.fsRead - io.fsRead, written: afterIo.fsWrite - io.fsWrite }, worker }
  } finally {
    clearInterval(timer)
    await pipeline?.close()
  }
}

function difference(result, baseline) {
  return { firstTextP95Ms: result.firstTextMs.p95 - baseline.firstTextMs.p95,
    totalP95Ms: result.totalMs.p95 - baseline.totalMs.p95, gapP95Ms: result.gapMs.p95 - baseline.gapMs.p95,
    corePoints: result.corePct - baseline.corePct, growthMiB: result.growthMiB - baseline.growthMiB,
    stalls: result.stalls - baseline.stalls, failed: result.failed - baseline.failed }
}

for (const [index, load] of loads.entries()) {
  const pairs = { B: [], C: [], D: [], E: [] }
  const lowCoverageRounds = { B: [], C: [], D: [], E: [] }
  for (let round = 0; round < rounds; round++) {
    const results = {}
    for (const arm of order(0x72ad + index * 101 + round * 7919)) {
      const result = results[arm] = await measure(load, arm)
      log({ load, round, ...result })
      if (result.coverageQualified === false) lowCoverageRounds[arm].push(round)
      if (arm === 'E') {
        assert.equal(result.worker.storage, 'temporary', 'storage fell back; not a slow database run')
        if (result.worker.confirmed > 0) assert(result.worker.windows > 0)
      }
      assert.equal(result.completed, count)
      assert.equal(result.exceptions, 0)
    }
    for (const arm of Object.keys(pairs)) {
      assert.equal(results[arm].checksum, results.A.checksum)
      pairs[arm].push(difference(results[arm], results.A))
    }
  }
  for (const [arm, trials] of Object.entries(pairs)) {
    const range = {}
    for (const key of Object.keys(trials[0])) {
      const values = trials.map(row => row[key]).sort((a, b) => a - b)
      range[key] = [values[0], values[Math.floor((rounds - 1) / 2)], values.at(-1)]
    }
    const failedRounds = lowCoverageRounds[arm]
    log({ load, versusA: arm, minMedianMax: range, lowCoverageRounds: failedRounds,
      insufficient: rounds < 5 || count < 1000 || failedRounds.length > 0,
      verdict: failedRounds.length ? 'insufficient coverage' : 'simulation only' })
  }
}
if (soakSeconds) {
  const load = { history: 100000, concurrency: 32, scenario: 'foreground-tools' }
  const result = await measure(load, 'C', soakSeconds * 1000)
  log({ soakSeconds, load, ...result })
  assert.equal(result.failed + result.exceptions, 0)
}
