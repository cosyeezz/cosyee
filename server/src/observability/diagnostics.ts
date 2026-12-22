import type { Observation } from '../../../shared/src/observability/v1/index.ts'
import { createAlerts, windowMs as W } from './alerts.ts'
import type { Alert } from './alerts.ts'
import { createEvidence, signals } from './evidence.ts'
import type { Fact, Signal } from './evidence.ts'
import { buildTrace } from './trace.ts'

const week = 2016 * W
interface Point { group: string; samples: number; p95: number; version: string; start: number; end: number }
function valid(p: Point) {
  return !!p.group && !!p.version && Number.isSafeInteger(p.samples) && p.samples >= 100 &&
    Number.isFinite(p.p95) && p.p95 >= 0 && Number.isSafeInteger(p.start) && Number.isSafeInteger(p.end) && p.start < p.end
}
export function compareWeeks(points: readonly Point[]) {
  if (points.length !== 4) return null
  const first = points[0]!
  if (!points.every((p,i) => valid(p) && p.group === first.group && p.version === first.version &&
    p.start === first.start + i * week && p.end === p.start + week)) return null
  return points.every((p,i) => !i || p.p95 > points[i-1]!.p95) && points[3]!.p95 >= first.p95 * 1.5 && points[3]!.p95-first.p95 >= 50
}
export function verifyChange(before: Point, after: Point, task?: number) {
  const comparable = valid(before) && valid(after) && before.group === after.group && before.end <= after.start &&
    before.end - before.start === after.end - after.start
  const delta = comparable ? after.p95 - before.p95 : null
  return { task, before, after, delta, result: delta === null ? 'insufficient' : delta < 0 ? 'improved' : delta > 0 ? 'regressed' : 'unchanged' }
}
function percentile(values: number[]) {
  return values.sort((a,b) => a-b)[Math.ceil(values.length * .95)-1]!
}
export interface Scope { account: string; node: string; session: string }
interface Options { notify?:Parameters<typeof createAlerts>[1]; scope?: Scope; service?: string; enabled?: boolean; workload?: { size:string; concurrency:string; version:string }; restored?: { rows:readonly Alert[]; seq:number } }

// Worker-side reducer: one trusted scope and one matched workload per instance.
export function createDiagnostics(options: Options = {}) {
  const scope = Object.freeze({ ...(options.scope ?? { account:'local', node:'local', session:'local' }) })
  const alerts = createAlerts(JSON.stringify([scope.account,scope.node,scope.session,options.service ?? 'local']),options.notify,options.restored)
  const restored = new Set(options.restored?.rows.map(x => x.id))
  const evidence = createEvidence()
  let last = -1, start = -1, rejected = 0, accepted = 0, group = '', regressions = 0, queues = 0
  let baseline: number | undefined, baseCount = 0, current: number | undefined, samples = 0
  let history: { start: number; values: number[] }[] = []
  let historySize = 0, evictions = 0
  function fresh() {
    return { times: [] as number[], waits: [] as number[], exits: 0, disk: undefined as number | undefined,
      failed: false, wrote: false, live: false, blocked: false, incomplete: false }
  }
  let win = fresh()
  function close(end: number) {
    const valid = !win.incomplete
    alerts.health('block',end,valid && win.live && !win.blocked)
    alerts.health('cli',end,valid && win.live && win.exits < 3)
    alerts.health('disk',end,valid && win.wrote && !win.failed && win.disk !== undefined && win.disk >= 2)
    const wait = valid && win.waits.length >= 100 ? percentile(win.waits) : undefined
    queues = wait !== undefined && wait >= 200 ? queues + 1 : 0
    if (queues >= 3) evidence.freeze(alerts.raise('queue','warning',end,wait!,200,win.waits.length))
    alerts.health('queue',end,wait !== undefined && wait < 200)
    while (history.length && history[0]!.start < start - week) historySize -= history.shift()!.values.length
    samples = win.times.length
    current = valid && samples >= 100 ? percentile(win.times) : undefined
    baseCount = historySize
    baseline = historySize >= 100 ? percentile(history.flatMap(x => x.values)) : undefined
    const slow = current !== undefined && baseline !== undefined && current > baseline * 1.5 && current - baseline >= 50
    regressions = slow ? regressions + 1 : 0
    if (regressions >= 3) evidence.freeze(alerts.raise('regression','attention',end,current!,baseline,samples))
    alerts.health('regression',end,current !== undefined && baseline !== undefined && !slow)
    // Do not train on anomalous windows.
    if (valid && samples && !slow) {
      history.push({ start, values: win.times }); historySize += samples
      while (historySize > 16384) { historySize -= history.shift()!.values.length; evictions++ }
    }
    win = fresh()
  }
  function advance(at: number) {
    if (!Number.isSafeInteger(at) || at < 0 || at < last) return false
    const next = Math.floor(at / W) * W
    if (start >= 0 && next > start) {
      close(start + W)
      if (next > start + W) { queues = regressions = 0; baseline = current = undefined; samples = baseCount = 0 }
      evidence.advance(at)
    }
    last = at; start = next
    return true
  }
  const aliases = new Map<string,number>()
  function alias(v?: string) {
    if (typeof v !== 'string' || !v || v.length > 128) return undefined
    if (!aliases.has(v) && aliases.size < 2048) aliases.set(v,aliases.size+1)
    return aliases.get(v)
  }
  function record(r: Observation) {
    if (options.enabled === false) return false
    const { at, value, labels, status, ids, kind } = r
    if (ids?.sessionId && ids.sessionId !== scope.session) return false
    const name = r.name === 'storage.queueWait' ? 'queue' : r.name === 'session.switch' ? 'switch' :
      r.name === 'storage.write' ? 'write' : r.name === 'experience.switchInteractive' ? 'switch' :
      r.name === 'experience.longTask' ? 'block' : r.name === 'runtime.heartbeat' ? 'heartbeat' :
      r.name === 'driver.exit' ? 'cli.exit' : r.name === 'resource.diskFreePercent' ? 'disk.free' : r.name
    if (!signals.includes(name as Signal) || !['metric','event','span','log'].includes(kind)) return false
    const n = value ?? r.durationMs ?? (kind === 'event' ? 1 : undefined)
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || (name === 'disk.free' && n > 100)) return false
    if (name === 'block' && labels?.visibility !== 'visible') return false
    let key = ''
    if (name === 'switch') {
      const fields = [labels?.platform, labels?.scenario ?? 'switch', options.workload?.size ?? labels?.size,
        options.workload?.concurrency ?? labels?.concurrency, options.workload?.version ?? labels?.version,
        labels?.visibility ?? 'unknown', labels?.playback ?? 'unknown', labels?.approval ?? 'unknown']
      if (!fields.every(v => typeof v === 'string' && v.length <= 32 && /^[\w.-]+$/.test(v))) return false
      key = JSON.stringify(fields)
      if (group && key !== group) return false
    }
    const fact: Fact = { at, name: name as Signal, value:n,
      status:status === 'ok' || status === 'abnormal' ? status : status === 'error' || status === 'failed' ? 'failed' : undefined,
      trace:alias(ids?.traceId), task:alias(ids?.taskId),
      session:alias(ids?.sessionId), operation:alias(ids?.operationId) }
    if (!advance(at)) return false
    if (key) group = key
    const list = name === 'switch' ? win.times : name === 'queue' ? win.waits : undefined
    if (list && list.length >= 4096) { win.incomplete = true; return false }
    list?.push(n)
    evidence.record(fact)
    if (name === 'heartbeat' && status === 'ok') win.live = true
    if (name === 'block' && n >= 500) { win.blocked = true; evidence.freeze(alerts.raise('block','warning',at,n,500)) }
    if (name === 'cli.exit' && (status === 'abnormal' || status === 'error') && ++win.exits >= 3) evidence.freeze(alerts.raise('cli','severe',at,win.exits))
    if (name === 'disk.free') win.disk = n
    if (name === 'write') { win.failed ||= status === 'failed' || status === 'error'; win.wrote ||= status === 'ok' }
    if ((name === 'write' || name === 'disk.free') && win.failed && win.disk !== undefined && win.disk < 2)
      evidence.freeze(alerts.raise('disk','urgent',at,win.disk,2))
    return true
  }
  // Facts stay in memory, so an incident from an earlier run has none left to show.
  function readEvidence(id: string, now: number) {
    return restored.has(id) ? { truncated:true, collecting:false, rows:[] } : evidence.read(id,now)
  }
  function tryRecord(r: Observation) {
    try { if (record(r)) { accepted++; return true } } catch { /* isolate malformed producers */ }
    rejected++; return false
  }
  function weekly(points: readonly Point[]) {
    const trend = compareWeeks(points)
    if (trend && advance(points[3]!.end)) evidence.freeze(alerts.raise('weekly','attention',last,points[3]!.p95,points[0]!.p95,points[3]!.samples))
    return trend
  }
  return { scope, tryRecord, advance, weekly, ack:alerts.ack, mute:alerts.mute, readEvidence,
    snapshot: () => ({ ...alerts.snapshot(), accepted, rejected, evictions, evidenceLosses:evidence.losses(),
      at:last, baseline:baseline ?? null, current:current ?? null, samples, baseCount }) }
}

export function createDiagnosticsDemo() {
  const d = createDiagnostics()
  const labels = { platform:'web',scenario:'switch',size:'small',concurrency:'1',version:'1' }
  for (let i=0;i<4;i++) for (let j=0;j<100;j++) d.tryRecord({ kind:'metric',name:'switch',at:i*W+W-100+j,labels,value:i ? 180 : 100 })
  d.advance(4*W)
  const snapshot = d.snapshot()
  const before = { group:'web-small-1', version:'1', samples:100, p95:snapshot.current!, start:3*W,end:4*W }
  return { ...snapshot, synthetic:true, evidence:d.readEvidence(snapshot.alerts[0]!.id,4*W),
    trace:buildTrace([{id:'1',stage:'switch',clock:'web',at:0,durationMs:180},{id:'2',parent:'1',stage:'render',clock:'web',at:100,durationMs:80}]),
    verification:verifyChange(before,{ ...before,version:'2',start:4*W,end:5*W,p95:110 },1) }
}
