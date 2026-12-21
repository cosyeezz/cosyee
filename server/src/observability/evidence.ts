import type { Alert } from './alerts.ts'

export const signals = ['switch','queue','block','cli.exit','disk.free','write','cpu','rss','active','background','version','stage','heartbeat'] as const
export type Signal = typeof signals[number]
export interface Fact {
  name: Signal; at: number; value: number; status?: 'ok' | 'failed' | 'abnormal'; trace?: number; task?: number; operation?: number; session?: number
}
export const retention = 30 * 86400000

// Compact numeric projections only. Bounded before/after halves retain the trigger under pressure.
export function createEvidence() {
  const ring: (Fact | undefined)[] = new Array(4096)
  let cursor = 0, count = 0, lostAt = -Infinity, first = Infinity, dropped = 0
  const captures = new Map<string, { at: number; rows: Fact[]; truncated: boolean }>()
  const pending = new Set<string>()
  function expire(at: number) {
    while (count) {
      const head = (cursor + ring.length - count) % ring.length
      if (ring[head]!.at >= at - 300000) break
      ring[head] = undefined
      count--
    }
  }
  function advance(at: number) {
    expire(at)
    for (const [id, capture] of captures) {
      if (at > capture.at + 120000) pending.delete(id)
      if (at >= capture.at + retention) captures.delete(id)
    }
  }
  function record(fact: Fact) {
    first = Math.min(first, fact.at)
    expire(fact.at)
    if (count === ring.length) lostAt = ring[cursor]!.at
    else count++
    ring[cursor] = fact
    cursor = (cursor + 1) % ring.length
    for (const id of pending) {
      const capture = captures.get(id)!
      if (fact.at > capture.at + 120000) pending.delete(id)
      else if (capture.rows.length < 128) capture.rows.push(fact)
      else { capture.truncated = true; dropped++ }
    }
  }
  function freeze(alert: Alert) {
    if (alert.occurrences !== 1) return
    if (captures.size >= 64) {
      const oldest = captures.keys().next().value!
      captures.delete(oldest); pending.delete(oldest); dropped++
    }
    const from = alert.at - 180000
    const rows: Fact[] = []
    for (let i = 1; i <= Math.min(65,count); i++) {
      const fact = ring[(cursor + ring.length - i) % ring.length]!
      if (fact.at < from) break
      rows.push(fact)
    }
    captures.set(alert.id, { at: alert.at, rows: rows.slice(0,64).reverse(), truncated: rows.length > 64 || lostAt >= from || first > from })
    pending.add(alert.id)
  }
  function read(id: string, now: number) {
    const capture = captures.get(id)
    if (!capture || now >= capture.at + retention || now < capture.at) throw Error('expired')
    return { truncated: capture.truncated, collecting: now < capture.at + 120000,
      rows: capture.rows.filter(x => x.at <= now).map(x => ({ ...x })) }
  }
  return { record, freeze, advance, read, losses: () => dropped }
}
