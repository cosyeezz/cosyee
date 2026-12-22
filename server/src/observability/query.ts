import type { createDiagnostics, Scope } from './diagnostics.ts'
import type { Alert } from './alerts.ts'
import { retention } from './evidence.ts'

export type Principal = Scope & { subject: string }
type Purpose = 'ack' | 'mute' | 'query' | 'expand' | 'export' | 'diagnose'
export type Grant = Principal & { expiresAt: number; revoked: boolean; purposes: readonly Purpose[] }
// 请求参数与当前告警对不上，区别于无权访问。
export class InvalidRequest extends Error {}
export function summary(row: Alert, now: number) {
  const { id, rule, level, at, updated, value, baseline, samples, acknowledged, silentUntil, persistent, recoveredAt, previous } = row
  return { id, rule, level, at, updated, value, baseline, samples, acknowledged, silentUntil, persistent,
    recoveredAt, previous, expired: now >= at + retention, from: at - 180000, to: at + 120000 }
}

// Local boundary only: principal and policy resolver come from the trusted caller, never from evidence.
export function createQuery(source: ReturnType<typeof createDiagnostics>, resolve: (subject: string) => Grant | undefined, clock = Date.now) {
  function authorize(ctx: Principal, purpose: Purpose) {
    const now = clock()
    const grant = resolve(ctx.subject)
    if (!grant || !ctx.subject || ctx.subject !== grant.subject || grant.revoked !== false || !grant.purposes.includes(purpose) ||
      !Number.isSafeInteger(now) || !Number.isSafeInteger(grant.expiresAt) || now >= grant.expiresAt ||
      !(['account','node','session'] as const).every(k => !!ctx[k] && grant[k] === ctx[k] && source.scope[k] === ctx[k])) throw Error('denied')
    return now
  }
  function list(ctx: Principal, cursor?: string) {
    const now = authorize(ctx,'query')
    const rows = source.snapshot().alerts.reverse()
    const offset = cursor === undefined ? 0 : rows.findIndex(x => x.id === cursor) + 1
    if (cursor !== undefined && !offset) throw new InvalidRequest('stale cursor')
    const page = rows.slice(offset,offset+50).map(row => summary(row,now))
    return { rows:page, next:rows.length > offset+50 ? page.at(-1)?.id : undefined }
  }
  // 编号不存在、明细过期或已清理，都不是权限问题。
  function capture(id: string, now: number) {
    const row = source.snapshot().alerts.find(x => x.id === id)
    if (!row) throw new InvalidRequest('unavailable')
    try { return { row, ...source.readEvidence(id,now) } } catch { throw new InvalidRequest('unavailable') }
  }
  function expand(ctx: Principal, id: string) {
    return capture(id,authorize(ctx,'expand')).rows
  }
  function project(ctx: Principal, id: string, purpose: Purpose, selection: readonly number[] = []) {
    const now = authorize(ctx,purpose)
    if (!Array.isArray(selection) || selection.length > 128) throw new InvalidRequest('invalid selection')
    if (selection.length) authorize(ctx,'expand')
    const { row, rows, collecting, truncated } = capture(id,now)
    const evidence = Array.from(new Set(selection)).map(index => {
      if (!Number.isInteger(index) || index < 0 || index >= rows.length) throw new InvalidRequest('invalid selection')
      return { index, ...rows[index]! }
    })
    return { summary:summary(row,now), evidence, collecting, truncated,
      excluded:['messages','prompts','thinking','credentials','files','commands','payloads','raw IDs'] }
  }
  function analyse(ctx: Principal, id: string, selection: readonly number[], confirmed: boolean) {
    if (confirmed !== true) throw Error('confirmation required')
    const data = project(ctx,id,'diagnose',selection)
    const signals = { block:['block'], queue:['queue'], disk:['disk.free','write'], cli:['cli.exit'], regression:['switch'], weekly:['switch'] }
    const direct = signals[data.summary.rule]
    return { mode:'simulated-read-only', report: {
      facts:data.summary, impact:'当前授权范围；受影响数量未知', possibleCauses:'同期变化仅供排查，未证实因果',
      directEvidence:data.evidence.filter(x => direct.includes(x.name)),
      gaps:{ collecting:data.collecting, truncated:data.truncated, excluded:data.excluded },
      recommendation:'复核同负载基线和缺失阶段', verification:'按同场景前后窗口复测',
    }, correlations:data.evidence.filter(x => !direct.includes(x.name)) }
  }
  function respond(ctx:Principal,id:string,op:'ack'|'mute',period?:'hour'|'today'){
    const now=authorize(ctx,op)
    if(!source.snapshot().alerts.some(a=>a.id===id && a.recoveredAt===undefined))throw new InvalidRequest('unknown incident')
    if(op==='ack')source.ack(id)
    else if(period==='hour'||period==='today')source.mute(id,now,period)
    else throw new InvalidRequest('invalid mute period')
    return {id,op}
  }
  return { list, respond, expand, preview:(ctx: Principal,id:string,selection?:number[]) => project(ctx,id,'query',selection),
    export:(ctx: Principal,id:string,selection?:number[]) => project(ctx,id,'export',selection), analyse,
    execute:(_action:unknown): never => { throw Error('read-only') } }
}
