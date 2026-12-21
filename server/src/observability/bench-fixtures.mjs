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
  const arms = [...'ABCDE']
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
  const deadline = performance.now() + durationMs
  const queueMs = series()
  function emit(name, value, id) {
    attempts++
    const start = performance.now()
    try {
      const record = id !== undefined ? { kind: 'span', name, at: Date.now(), durationMs: value,
        ids: { traceId: `t${id}`, spanId: `s${attempts}` } }
        : { kind: 'metric', name, at: Date.now(), value }
      if (sink.tryRecord(record)) accepted++
    } catch {
      exceptions++
    }
    recordUs.add((performance.now() - start) * 1000)
  }
  async function interaction(id) {
    const start = performance.now()
    let previous, text = '', state = id
    // Scan a synthetic history index, not a database or a rendered list.
    for (const item of history) state = (state + item) >>> 0
    if (sink) emit('session.switch', performance.now() - start, id)
    if (load.scenario === 'approval-disconnect') await sleep(2)
    const chunks = load.scenario === 'background-replay' ? 16 : 8
    for (let seq = 0; seq < chunks; seq++) {
      if (seq === 4 && load.scenario === 'approval-disconnect') await sleep(4)
      const queued = performance.now()
      await tick()
      queueMs.add(performance.now() - queued)
      const delta = { type: 'text_delta', text: String(state + seq) }
      const now = performance.now()
      const elapsed = now - (previous ?? start)
      if (previous === undefined) firstTextMs.add(elapsed)
      else {
        gapMs.add(elapsed)
        if (elapsed >= 500) stalls++
      }
      previous = now
      text += delta.text
      if (sink) emit(seq ? 'experience.gap' : 'experience.firstBody', elapsed)
      if (load.scenario === 'foreground-tools') {
        for (let tool = 0; tool < 8; tool++) {
          const toolStart = performance.now()
          state = Math.imul(state ^ tool, 31) >>> 0
          if (sink && enhanced) emit('tool.execute', performance.now() - toolStart, id)
        }
      }
      if (sink && enhanced) emit('runtime.process', performance.now() - now, id)
    }
    checksum = (checksum + text.length + state) >>> 0
    totalMs.add(performance.now() - start)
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
    exceptions, stalls, firstTextMs: firstTextMs.report(), gapMs: gapMs.report(),
    queueMs: queueMs.report(), totalMs: totalMs.report(), recordUs: recordUs.report() })
}
