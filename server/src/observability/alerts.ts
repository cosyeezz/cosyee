export const windowMs = 300_000
export type Rule = 'cli' | 'disk' | 'queue' | 'block' | 'regression' | 'weekly'
const rank = { attention: 0, warning: 1, severe: 2, urgent: 3 }
type Level = keyof typeof rank
export interface Alert {
  id: string; fingerprint: string; rule: Rule; level: Level; at: number; updated: number
  value: number; baseline?: number; samples?: number; previous?: string; recoveredAt?: number
  acknowledged: boolean; silentUntil: number; persistent: boolean; occurrences: number
}

// One controller per trusted node/service/impact scope. Never infer health from silence.
export function createAlerts(scope = 'local', notify?:(level:Level)=>void, restored?:{rows:readonly Alert[];seq:number}) {
  const rows: Alert[] = []
  const latest = new Map<Rule, Alert>()
  const healthy = new Map<Rule, { at: number; count: number }>()
  const notices: { id: string; at: number }[] = []
  const last = new Map<Rule, number>()
  let seq = restored?.seq ?? 0, merged = 0, evicted = 0
  for (const stored of restored?.rows ?? []) {
    const row = { ...stored, fingerprint: JSON.stringify([scope, stored.rule]) }
    // One active incident per rule: a later one supersedes an earlier one that never recovered.
    const prior = latest.get(row.rule)
    if (prior) prior.recoveredAt ??= row.at
    rows.push(row)
    latest.set(row.rule, row)
  }
  function raise(rule: Rule, level: Level, at: number, value: number, baseline?: number, samples?: number) {
    healthy.delete(rule)
    const prior = latest.get(rule)
    const active = prior && prior.recoveredAt === undefined
    const upgrade = active && rank[level] > rank[prior.level]
    const row: Alert = active ? prior : {
      id: `D${++seq}`, fingerprint: JSON.stringify([scope, rule]), rule, level, at, updated: at,
      value, previous: prior?.id, acknowledged: false, silentUntil: prior?.silentUntil ?? 0,
      persistent: false, occurrences: 0,
    }
    if (!active) {
      if (rows.length >= 64) { rows.splice(Math.max(0,rows.findIndex(x => x.recoveredAt !== undefined)), 1); evicted++ }
      rows.push(row)
      latest.set(rule, row)
    }
    if (upgrade) { row.level = level; row.acknowledged = false }
    row.persistent = row.level === 'urgent'
    row.occurrences++
    Object.assign(row, { updated: at, value, baseline, samples })
    if (rank[row.level] >= rank.severe && (row.persistent || at >= row.silentUntil) &&
        at - (last.get(rule) ?? -Infinity) >= 600_000) {
      last.set(rule, at)
      if (notices.filter(x => at - x.at < windowMs).length >= 3) merged++
      else {
        if (notices.length >= 64) notices.shift()
        notices.push({ id: row.id, at })
        notify?.(row.level)
      }
    }
    return { ...row }
  }
  function health(rule: Rule, at: number, validHealthy: boolean) {
    const row = latest.get(rule)
    if (!row || row.recoveredAt !== undefined || at <= row.updated) return
    const prev = healthy.get(rule)
    if (prev && at <= prev.at) return
    const count = !validHealthy ? 0 : prev && at - prev.at === windowMs ? prev.count + 1 : 1
    healthy.set(rule, { at, count })
    if (count >= 3) { row.recoveredAt = at; row.persistent = false }
  }
  function ack(id: string) {
    const row = rows.find(x => x.id === id)
    if (row) row.acknowledged = true
  }
  function mute(id: string, at: number, period: 'hour' | 'today') {
    const row = rows.find(x => x.id === id)
    if (row) row.silentUntil = period === 'hour' ? at + 3600000 : (Math.floor(at / 86400000) + 1) * 86400000
  }
  return { raise, health, ack, mute, snapshot: () => ({
    alerts: rows.map(x => ({ ...x })), notifications: notices.map(x => ({ ...x })), merged, evicted,
  }) }
}
