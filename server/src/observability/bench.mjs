import assert from 'node:assert/strict'
import { cpus } from 'node:os'
import { createTrace, linkTrace } from './trace-fixture.mjs'
import { balanced, pairedCpu, diagnosticCost } from './pairing.mjs'
function host(){
  let idle=0,total=0
  for(const {times:t} of cpus()){idle+=t.idle;total+=t.user+t.nice+t.sys+t.irq+t.idle}
  return {idle,total}
}
import { capacity, historyIndex, matrix, order, series, stream } from './bench-fixtures.mjs'

assert(globalThis.observationGuard && process.permission, 'use run.cjs bench.mjs')
// Executable specifications; never accept a benchmark with a missing arm or silent no-op.
assert.equal(matrix(true).length, 27)
assert.deepEqual(order(17).sort(), [...'ABCDEFGH'])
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

const [mode = 'short', roundsText, countText, soakText, indexText, ...extra] = process.argv.slice(2)
const toggle=mode==='toggle'
const paired=toggle||['paired','trace','burst','noscan'].includes(mode)
assert(paired || (['short','full'].includes(mode) && !extra.length))
const target=extra[0]??'C'
if(paired)assert(extra.length<=2 && /^[C-G]$/.test(target))
function integer(text, fallback, min, max) {
  if (text === undefined) return fallback
  assert(/^\d+$/.test(text) && +text >= min && +text <= max)
  return Number(text)
}
const full = mode === 'full'||paired
const rounds = integer(roundsText, full ? 5 : 1, 1, 100)
const count = integer(countText, full ? 1000 : 32, 1, 100000)
const soakSeconds = integer(soakText, 0, 0, 86400)
const loads = matrix(full)
const selected = integer(indexText, null, 0, loads.length-1)
if(selected!==null)assert(full && !soakSeconds)
const repeats=integer(extra[1],1,1,1000)
if(toggle)assert([24,12,16].includes(selected) && target==='C' && count===1000 && repeats===1 && (rounds%4===0 || rounds===10))
else if(paired)assert(selected!==null && (mode==='trace'?count<=1024:rounds>=10 && rounds%2===0 && count>=1000) && (mode==='burst'||repeats===1))
const log = data => console.log(JSON.stringify(data))
log({ mode, rounds, count, selected, ...(paired?{target,repeats}:{}), warmup:32, soakSeconds, minimumCoveragePct, node: process.version, platform: process.platform,
  arms:{A:'off',B:'noop',C:'memory',D:'enhanced',E:'temporary + 5ms',F:'temporary + write failure',G:'temporary',H:'off replicate'},batchSize:128,memoryBacklogBatches:[256,512],injection:'B-G: session.switch ids 0/1 mod 20 slow/failed metadata only',
  arch: process.arch, simulated: ['history', 'tools', 'approval', 'disconnect', 'text_delta', 'slow worker'],
  unmeasured: ['visible frames', 'network', 'isolated database write latency', 'pipeline queue residence', 'real business failures'],
  capacityModel: [100, 128, 151, 512].map(n => capacity(n)) })

const rss = () => process.memoryUsage.rss() / 1048576
async function measure(load, arm, durationMs = 0, capture=mode==='trace', traces) {
  const indexData = historyIndex(load.history)
  const history = mode==='noscan'?indexData.reduce((sum,item)=>(sum+item)>>>0,0):indexData
  const initial = rss()
  let ackAge
  function onBatch(records) {
    if (ackAge) ackAge.add(Date.now() - records[0].at)
  }
  const trace=capture?createTrace(count,arm==='D'):undefined
  const temporary='EFG'.includes(arm)
  const pipeline = 'CDEFG'.includes(arm) ? createPipeline({storage:temporary?'temporary':'memory',
    timing:trace?.timing,batchSize:128,adaptiveMemory:true,onBatch,coalesceMs:750,analysis:{scope:{account:'local',node:'local',session:'local'}},
    faults:arm==='E'?{delayMs:5}:arm==='F'?{write:true}:undefined}) : null
  const sink = pipeline ?? (arm === 'B' ? noop : null)
  const run = (n, ms) => stream(load, n, sink, arm === 'D', ms, history)
  let timer
  try {
    const warm = (await run(32, 0))()
    assert.equal(warm.completed, 32)
    await pipeline?.flush()
    if(trace){trace.timing.data.fill(0);trace.timing.size=0;trace.timing.omitted=0}
    ackAge = series()
    const before = pipeline?.stats()
    assert.equal(before?.invalid ?? 0, 0)
    if(mode==='noscan' && selected===16 && arm==='C'){
      assert.equal(warm.attempts,544);assert.equal(before.confirmed,544)
      assert.equal(before.pending+before.lost+before.restarts,0)
    }
    const startRss = rss()
    let peak = startRss, pendingPeak = 0, samples = 0
    function observe() {
      peak = Math.max(peak, rss())
      pendingPeak = Math.max(pendingPeak, pipeline?.stats().pending ?? 0)
      samples++
    }
    timer = setInterval(observe, 250)
    const hostStart=host()
    const io = process.resourceUsage()
    const cpu = process.cpuUsage()
    const start = performance.now()
    const report = trace ? await stream({...load,trace},count,sink,arm==='D',durationMs,history) : await run(count, durationMs)
    const elapsedMs = performance.now() - start
    observe()
    const activeCpu=process.cpuUsage(cpu)
    const flushStart = performance.now()
    await pipeline?.flush()
    const end = performance.now()
    const usage = process.cpuUsage(cpu)
    const afterIo = process.resourceUsage()
    const hostEnd=host(), hostTicks=hostEnd.total-hostStart.total
    const hostPct=hostTicks>0?100*(1-(hostEnd.idle-hostStart.idle)/hostTicks):null
    clearInterval(timer)
    observe()
    const endRss = rss()
    const wallMs = end - start
    const cpuMs = (usage.user + usage.system) / 1000
    const business = report()
    const stats = pipeline?.stats()
    let worker = null
    if (pipeline) {
      const queryCpu=process.cpuUsage()
      const query = performance.now()
      const snapshot = await pipeline.snapshot()
      worker = { snapshotMs: performance.now() - query, series: snapshot.series.length,
        pendingPeak, filtered: (stats.filtered ?? 0) - (before.filtered ?? 0), ackAgeMs: ackAge.report(), invalid: stats.invalid - before.invalid,
        overflow: stats.overflow - before.overflow, confirmed: stats.confirmed - before.confirmed,
        evicted: stats.evicted - before.evicted, dropped: stats.dropped - before.dropped, lost: stats.lost - before.lost,
        pending: stats.pending, state: stats.state, storage: stats.storage, restarts: stats.restarts - before.restarts }
      if (temporary) {
        const queryStart = performance.now()
        const page = await pipeline.snapshot({ view: 'windows' })
        worker.windowQueryMs = performance.now() - queryStart
        worker.windows = page.windows.length
        worker.storage = page.stats.storage
        worker.diskBytes = page.stats.diskBytes
        worker.storageFailures = page.stats.storageFailures
        worker.persistenceHealth=page.stats.persistenceHealth
        worker.persistenceUnconfirmed=page.stats.persistenceUnconfirmed-before.persistenceUnconfirmed
        worker.skippedWrites = page.stats.skippedWrites
        worker.sampledOut = stats.sampledOut - before.sampledOut
      }
      const queryUsage=process.cpuUsage(queryCpu)
      worker.queryCpuMs=(queryUsage.user+queryUsage.system)/1000
      for (const key of ['capacityRejected','reserveRejected','reserveBothInFlight','reserveSlotAvailable','byteRejected','committedPriorityDetails','priorityAccepted','priorityRejected','priorityConfirmed','priorityLost','detailOmitted','memoryProcessed','committedInputs','committedDetails','writeSplits','writeTransactions','skippedWrites','sampledOut']) {
        worker[key] = stats[key] - before[key]
      }
      assert.equal(worker.overflow,worker.capacityRejected+worker.reserveRejected+worker.byteRejected)
      assert.equal(worker.reserveRejected,worker.reserveBothInFlight+worker.reserveSlotAvailable)
      assert.equal(business.rejected,worker.overflow+worker.filtered+worker.invalid)
      assert.equal(worker.priorityConfirmed + worker.priorityLost, worker.priorityAccepted)
      assert.equal(worker.priorityAccepted+worker.priorityRejected,business.priorityAttempts)
      assert.equal(business.injectedSlow,Math.ceil(business.completed/20))
      assert.equal(business.injectedFailed,Math.floor((business.completed+18)/20))
      if(temporary && arm!=='F')assert(worker.committedPriorityDetails>=business.injectedSlow+business.injectedFailed-worker.priorityRejected-worker.priorityLost)
      assert.equal(worker.memoryProcessed,worker.confirmed)
      if(arm==='F'){assert.equal(worker.storage,'memory');assert.equal(worker.storageFailures,1);assert.equal(worker.committedInputs,0)}
      if(arm==='E'||arm==='G')assert.equal(worker.committedInputs,worker.confirmed)
      assert(worker.priorityRejected <= worker.overflow)
      assert.equal(worker.pending, 0)
      if (worker.confirmed > 0) assert(worker.series > 0)
      assert.equal(worker.dropped, business.rejected + worker.lost)
      assert.equal(worker.confirmed + worker.lost, business.accepted)
      assert.equal(worker.invalid, 0)
    }
    assert.equal(business.attempts > 0, !'AH'.includes(arm))
    if(trace){
      assert.equal(stats?.restarts,before?.restarts)
      if(traces)traces.push({arm,flushStart,flushEnd:end,trace})
      else log({arm,flushStart,flushEnd:end,...linkTrace(trace)})
    }
    return { arm, hostPct, ...business, ...coverage(business.attempts, worker), elapsedMs, wallMs, flushMs: pipeline ? end - flushStart : null,
      activeCpuMs:(activeCpu.user+activeCpu.system)/1000,activeCorePct:(activeCpu.user+activeCpu.system)/10/elapsedMs,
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
  if(selected!==null && index!==selected)continue
  if(toggle){
    for(let round=0;round<rounds;round++){
      const groups={off:{},on:{}}, traces=[]
      // Cross arm order and switch order independently over each four rounds.
      const switches=(rounds===10 && round===9) || round%4>=2?['on','off']:['off','on']
      for(const arm of balanced(round,'C'))for(const state of switches){
        const row=groups[state][arm]=await measure(load,arm,0,state==='on',traces)
        assert.equal(row.completed,count)
        log({index,round,state,diagnosticOnly:true,...row})
      }
      for(const state of switches)for(const arm of ['B','C','H'])assert.equal(groups[state][arm].checksum,groups[state].A.checksum)
      const cost=diagnosticCost(groups.off,groups.on)
      const linked=traces.map(({trace,...metadata})=>({...metadata,...linkTrace(trace)}))
      for(const trace of linked)log({index,round,...trace})
      const complete=linked.length===4 && linked.every(t=>!t.invalid && !t.omitted && !t.unmapped && !t.timing.omitted && t.requests.length===count &&
        t.timing.batches.every(b=>Number.isFinite(b.ack) && b.worker?.length===5))
      log({index,round,switches,diagnosticOnly:true,complete,cost})
    }
    continue
  }
  if(paired){
    if(mode==='noscan')assert([16,24].includes(index) && target==='C' && count===1000 && rounds===10)
    const blocks=[]
    let noiseMs=0,worst=-Infinity,minCoverage=100
    for(let round=0;round<rounds;round++){
      const pair={baseline:[],target:[]}
      for(let block=0;block<repeats;block++){
        const rows={}
        for(const arm of balanced(round,target)){
          if(mode==='trace')log({index,load,round,block,arm,diagnosticStart:true})
          const row=rows[arm]=await measure(load,arm)
          log({index,load,round,block,...row})
          if(arm==='E'||arm==='G')assert.equal(row.worker.storage,'temporary')
          assert.equal(row.completed,count);assert.equal(row.failed+row.exceptions,0)
          if(arm==='A'||arm===target){
            if(arm===target)assert(Number.isFinite(row.coveragePct))
            pair[arm==='A'?'baseline':'target'].push({completed:row.completed,exceptions:row.exceptions,
              coverage:arm==='A'?1:row.coveragePct/100,elapsedMs:row.elapsedMs,activeCpuMs:row.activeCpuMs,
              cpuMs:row.cpuMs,queryCpuMs:row.worker?.queryCpuMs??0})
          }
        }
        for(const arm of ['H','B',target]){
          assert.equal(rows[arm].checksum,rows.A.checksum)
          const delta=difference(rows[arm],rows.A)
          const values=[delta.firstTextP95Ms,delta.gapP95Ms,delta.totalP95Ms]
          if(arm===target)worst=Math.max(worst,...values)
          else noiseMs=Math.max(noiseMs,...values.map(Math.abs))
          log({index,round,block,versusA:arm,delta})
        }
        minCoverage=Math.min(minCoverage,rows[target].coveragePct)
      }
      blocks.push(pair)
    }
    const cpu=mode==='burst'?pairedCpu(blocks,{repeats,perBlock:count,minWallMs:10000,minPairs:10}):undefined
    log({index,target,mode,noiseMs,worst,minCoverage,cpu,diagnosticOnly:mode==='trace',
      latencyEvidence:mode==='paired' && noiseMs<1 && minCoverage>=95})
    continue
  }
  const groups=()=>Object.fromEntries([...'BCDEFGH'].map(arm=>[arm,[]]))
  const pairs = groups()
  const lowCoverageRounds = groups()
  for (let round = 0; round < rounds; round++) {
    const results = {}
    for (const arm of order(0x72ad + index * 101 + round * 7919)) {
      const result = results[arm] = await measure(load, arm)
      log({ index, load, round, ...result })
      assert.equal(result.failed,0)
      if (result.coverageQualified === false) lowCoverageRounds[arm].push(round)
      if (arm === 'E'||arm==='G') {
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
  const noiseMs=Math.max(...[...pairs.B,...pairs.H].flatMap(t=>[t.totalP95Ms,t.firstTextP95Ms,t.gapP95Ms].map(Math.abs)))
  for (const [arm, trials] of Object.entries(pairs)) {
    const range = {}
    for (const key of Object.keys(trials[0])) {
      const values = trials.map(row => row[key]).sort((a, b) => a - b)
      range[key] = [values[0], values[Math.floor((rounds - 1) / 2)], values.at(-1)]
    }
    const failedRounds = lowCoverageRounds[arm]
    log({ load, versusA: arm, minMedianMax: range, lowCoverageRounds: failedRounds,
      noiseMs, insufficient: rounds < 5 || count < 1000 || failedRounds.length > 0 || noiseMs>=1,
      verdict: failedRounds.length ? 'insufficient coverage' : noiseMs>=1?'inconclusive baseline noise':'simulation only' })
  }
}
if (soakSeconds) {
  const load = { history: 100000, concurrency: 32, scenario: 'foreground-tools' }
  const result = await measure(load, 'C', soakSeconds * 1000)
  log({ soakSeconds, load, ...result })
  assert.equal(result.failed + result.exceptions, 0)
}
