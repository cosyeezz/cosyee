import type { Trace } from '../../../shared/src/observability/v1/index.ts'

export interface Segment {
  id: string; parent?: string; links?: string[]; clock: string; at: number; durationMs: number
  stage?: string; attempt?: number; rttMs?: number; uncertaintyMs?: number
}

// Links denote correlation, not blocking dependencies. Never add time across clocks.
export function buildTrace(spans: readonly Segment[]) {
  const index = new Map<string, Segment>()
  let incomplete = spans.length > 256 || !spans.length
  for (const span of spans.slice(0, 256)) {
    if (!span.id || index.has(span.id) || !span.clock || !Number.isFinite(span.at + span.durationMs) || span.durationMs < 0) {
      incomplete = true
      continue
    }
    index.set(span.id, span)
  }
  const lanes = new Map<string, { clock: string; criticalMs: number; rows: (Segment & { depth: number; missing: boolean })[] }>()
  for (const span of index.values()) {
    const lane = lanes.get(span.clock) ?? { clock: span.clock, criticalMs: 0, rows: [] }
    lanes.set(span.clock, lane)
    const path = new Set<Segment>()
    let cursor: Segment | undefined = span
    let missing = !!span.links?.slice(0, 8).some(id => !index.has(id)) || (span.links?.length ?? 0) > 8
    while (cursor) {
      if (path.has(cursor)) { missing = true; break }
      path.add(cursor)
      if (!cursor.parent) break
      cursor = index.get(cursor.parent)
      if (!cursor) missing = true
    }
    incomplete ||= missing
    const { id, parent, clock, at, durationMs, stage, attempt, rttMs, uncertaintyMs } = span
    lane.rows.push({ id, parent, clock, at, durationMs, stage, attempt, rttMs, uncertaintyMs,
      links: span.links?.slice(0, 8), depth: path.size - 1, missing })
    let end = -Infinity, total = 0
    for (const s of [...path].filter(s => s.clock === span.clock).sort((a,b) => a.at - b.at)) {
      const next = s.at + s.durationMs
      total += Math.max(0, next - Math.max(end, s.at))
      end = Math.max(end, next)
    }
    lane.criticalMs = Math.max(lane.criticalMs, total)
  }
  const result = [...lanes.values()]
  for (const lane of result) lane.rows.sort((a,b) => a.at - b.at || a.depth - b.depth)
  return { lanes: result, incomplete, criticalMs: incomplete || result.length !== 1 ? null : result[0]!.criticalMs }
}

// Accept an already scoped v1 trace. External links remain gaps, even if span IDs collide.
export function fromTrace(trace: Trace) {
  const segments: Segment[] = []
  let truncated = trace.truncated || trace.spans.length > 256
  for (const span of trace.spans.slice(0,256)) {
    const ctx = span.context
    if (ctx.traceId !== trace.traceId || ctx.spanId !== span.ids.spanId || ctx.traceId !== span.ids.traceId) {
      truncated = true
      continue
    }
    segments.push({ id:ctx.spanId, parent:ctx.parentSpanId, clock:ctx.clockDomain, at:span.at,
      durationMs:span.durationMs, stage:span.name, attempt:ctx.attempt,
      links:ctx.links?.slice(0,9).map(link => link.traceId === trace.traceId ? link.spanId : '') })
  }
  const result = buildTrace(segments)
  return truncated ? { ...result, incomplete:true, criticalMs:null } : result
}
