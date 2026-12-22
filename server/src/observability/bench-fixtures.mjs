import { setImmediate as tick, setTimeout as sleep } from 'node:timers/promises'

export function matrix(full) {
  const cases = []
  for (const history of [100, 10000, 100000]) {
    for (const concurrency of [1, 8, 32]) {
      for (const scenario of ['foreground-tools', 'background-replay', 'approval-disconnect']) {
        cases.push({ history, concurrency, scenario })
      }
    }
  }
  return full ? cases : [cases[0], cases[13], cases[26]]
}

function random(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 32
  }
}

export function order(seed) {
  const draw = random(seed)
  const arms = [...'ABCDEFGH']
  for (let i = arms.length - 1; i > 0; i--) {
    const j = Math.floor(draw() * (i + 1))
    ;[arms[i], arms[j]] = [arms[j], arms[i]]
  }
  return arms
}

export function capacity(active, bytesPerRow = 160, extraBytes = 0) {
  const rows = active * (8640 + 10080 + 2160 + 365)
  const bytes = rows * bytesPerRow + extraBytes
  const fraction = bytes / (512 * 1024 ** 2)
  return { active, bytesPerRow, extraBytes, rows, bytes, fraction,
    state: fraction >= 1 ? 'memory' : fraction >= 0.95 ? 'stop-normal' : fraction >= 0.8 ? 'compact' : 'normal' }
}

// Uniform, reproducible reservoir. Counts and worst stall remain exact during soak.
export function series() {
  const values = []
  const draw = random(916)
  let n = 0, max = -Infinity
  return {
    add(value) {
      n++
      max = Math.max(max, value)
      if (values.length < 16384) values.push(value)
      else {
        const index = Math.floor(draw() * n)
        if (index < values.length) values[index] = value
      }
    },
    report() {
      values.sort((a, b) => a - b)
      const q = p => values[Math.ceil(p * values.length) - 1] ?? null
      return { n, retained: values.length, p50: q(.5), p95: q(.95), p99: q(.99), max: n ? max : null }
    },
  }
}

export function historyIndex(size) {
  return Uint32Array.from({ length: size }, (_, i) => (i * 31) % 65521)
}

export async function stream(load, count, sink, enhanced, durationMs, history = historyIndex(load.history)) {
  const firstTextMs = series(), gapMs = series(), totalMs = series(), recordUs = series()
  let attempts = 0, accepted = 0, exceptions = 0, completed = 0, failed = 0, stalls = 0, checksum = 0
  const epoch=performance.now(),deadline = epoch + durationMs
  const diag=load.diagnostics, trace=load.trace
  if(trace)trace.epoch=epoch
  const arrivals=series()
  // Diagnostic only: isolate coarse OS timer wakeups without changing the original workload.
  async function deadlineWait(ms){
    const target=performance.now()+ms
    do{await tick()}while(performance.now()<target)
  }
  const pause=load.pollDeadlines?deadlineWait:sleep
  async function wait(ms){
    const start=performance.now()
    await sleep(ms)
    diag[ms].add(performance.now()-start)
  }
  const queueMs = series()
  let injectedSlow=0,injectedFailed=0,priorityAttempts=0
  function emit(name, value, id, injection, request) {
    attempts++
    const start = performance.now()
    try {
      const record = id !== undefined ? { kind: 'span', name, at: Date.now(), durationMs: value,
        ids: { traceId: `t${id}`, spanId: `s${attempts}` } }
        : { kind: 'metric', name, at: Date.now(), value }
      if(injection==='slow'){record.durationMs=501;injectedSlow++}
      if(injection==='failed'){record.status='failed';injectedFailed++}
      if(record.status==='failed'||(record.durationMs??record.value)>=500)priorityAttempts++
      if (sink.tryRecord(record)) {
        accepted++
        if(request){
          if(request.used+3>request.ordinals.length)trace.omitted++
          else {
            request.ordinals[request.used++]=accepted
            request.ordinals[request.used++]=start
            request.ordinals[request.used++]=performance.now()
          }
        }
      }else if(request)request.rejected++
    } catch {
      exceptions++
    }
    const cost=performance.now()-start
    recordUs.add(cost * 1000)
    if(request)request.recordMs+=cost
  }
  async function interaction(id) {
    const start=load.periodMs?epoch+id*load.periodMs:performance.now()
    if(load.periodMs){
      while(start>performance.now())await pause(load.pollDeadlines?start-performance.now():Math.max(1,Math.floor(start-performance.now())))
      arrivals.add(performance.now()-start)
    }
    const scanStart=performance.now()
    const request=trace?.slots[id]
    if(request){request.start=start;request.scanStart=scanStart;trace.size++}
    else if(trace)trace.omitted++
    let previous, text = '', state = id
    // Scan a synthetic history index, not a database or a rendered list.
    if(typeof history==='number')state=(state+history)>>>0 // isolated no-scan control only
    else for (const item of history) state = (state + item) >>> 0
    if(request)request.scanEnd=performance.now()
    if(diag)diag.scan.add(performance.now()-scanStart)
    if (sink) emit('session.switch', performance.now() - scanStart, id,
      id%20===0?'slow':id%20===1?'failed':undefined,request)
    if (load.scenario === 'approval-disconnect') await (diag?wait(2):pause(2))
    const chunks = load.scenario === 'background-replay' ? 16 : 8
    for (let seq = 0; seq < chunks; seq++) {
      if (seq === 4 && load.scenario === 'approval-disconnect') await (diag?wait(4):pause(4))
      const queued = performance.now()
      await tick()
      queueMs.add(performance.now() - queued)
      const delta = { type: 'text_delta', text: String(state + seq) }
      const now = performance.now()
      if(request){
        if(request.tickCount+2>request.ticks.length)trace.omitted++
        else {request.ticks[request.tickCount++]=queued;request.ticks[request.tickCount++]=now}
      }
      const elapsed = now - (previous ?? start)
      if (previous === undefined) firstTextMs.add(elapsed)
      else {
        gapMs.add(elapsed)
        if (elapsed >= 500) stalls++
      }
      previous = now
      text += delta.text
      if (sink) emit(seq ? 'experience.gap' : 'experience.firstBody', elapsed, undefined, undefined, request)
      if (load.scenario === 'foreground-tools') {
        for (let tool = 0; tool < 8; tool++) {
          const toolStart = performance.now()
          state = Math.imul(state ^ tool, 31) >>> 0
          if (sink && enhanced) emit('tool.execute', performance.now() - toolStart, id, undefined, request)
        }
      }
      if (sink && enhanced) emit('runtime.process', performance.now() - now, id, undefined, request)
    }
    checksum = (checksum + text.length + state) >>> 0
    const end=performance.now()
    if(request)request.end=end
    totalMs.add(end - start)
    completed++
  }
  let next = 0
  async function lane() {
    while (next < count || performance.now() < deadline) {
      const id = next++
      try { await interaction(id) } catch { failed++; await tick() }
    }
  }
  await Promise.all(Array.from({ length: load.concurrency }, lane))
  return () => ({ completed, failed, checksum, attempts, accepted, rejected: attempts - accepted - exceptions,
    exceptions, stalls, injectedSlow, injectedFailed, priorityAttempts, firstTextMs: firstTextMs.report(), gapMs: gapMs.report(),
    arrivalMs:arrivals.report(),queueMs: queueMs.report(), totalMs: totalMs.report(), recordUs: recordUs.report() })
}
