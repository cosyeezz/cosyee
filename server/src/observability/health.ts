import type { Reading } from '../../../shared/src/observability/v1/index.ts'

type Tick = { slot:number; ok:boolean }
// A probe result is evidence for exactly one slot. A skipped probe supplies no denominator.
export function createHealth(services: readonly string[], periodMs = 30_000) {
  if (!Number.isSafeInteger(periodMs) || periodMs < 1000 || !services.length || services.length > 64 ||
    services.some(s=>!/^[a-zA-Z][\w.-]{0,31}$/.test(s)) || new Set(services).size !== services.length) throw Error('invalid probe configuration')
  const slots = 30
  const history = new Map(services.map(s=>[s,[] as Tick[]]))
  let first = Infinity
  function observe(service:string, receiptTime:number, ok:boolean) {
    const entries = history.get(service)
    if (!entries || typeof ok !== 'boolean' || !Number.isSafeInteger(receiptTime) || receiptTime < 0) return false
    const slot = Math.floor(receiptTime / periodMs)
    if ((entries.at(-1)?.slot ?? -1) >= slot) return false
    first = Math.min(first,slot)
    if (entries.length === slots) entries.shift()
    entries.push({slot,ok})
    return true
  }
  function read(now:number) {
    if (!Number.isSafeInteger(now) || now<0) throw Error('invalid time')
    const slot = Math.floor(now / periodMs)
    const since = Math.max(slot-slots+1, Math.min(slot, first))
    let seen=0, up=0
    const ratio=(n:number,d:number):Reading=>d ? {state:'derived',value:n/d} : {state:'unknown'}
    const rows=Array.from(history,([service,ticks])=>{
      const samples=ticks.filter(t=>t.slot>=since && t.slot<=slot)
      const last=samples.at(-1)
      const count=samples.filter(t=>t.ok).length
      seen+=samples.length; up+=count
      return {service, samples:samples.length, availability:ratio(count,samples.length),
        state:!last?'unknown':last.slot!==slot?'expired':last.ok?'healthy':'unavailable'}
    })
    const active=rows.filter(s=>s.state==='healthy').length
    const status=rows.some(s=>s.state==='unavailable')?'critical':
      active===rows.length?'healthy':active?'partial':'unknown'
    return {status,rows,availability:ratio(up,seen),coverage:ratio(seen,(slot-since+1)*rows.length),periodMs,since:since*periodMs}
  }
  return {observe,read}
}

const displayed = new Map([
  ['experience.switchInteractive',['switch','Web']], ['session.switch',['switch','Web']], ['experience.firstBody',['text','Driver']],
  ['experience.visibleFrame',['text','Web']], ['experience.gap',['gap','Web']],
  ['storage.queueWait',['queue','Storage']], ['delegate.queue',['queue','Delegate']],
  ['experience.accepted',['ack','Web']], ['experience.cancel',['cancel','Web']],
  ['session.create',['session.create','Session','创建会话']],
  ['delegate.execute',['delegate.execute','Delegate','委派执行']],
  ['tool.execute',['tool.execute','Tool','工具执行']],
  ['skill.load',['skill.load','Skill','技能加载']],
  ['context.compress',['context.compress','Context','上下文压缩']],
  ['usage.persist',['usage.persist','Usage','用量写入']],
  ['push.queue',['push.queue','Push','推送写回']],
  ['experience.firstOutput',['experience.firstOutput','Runtime','首次输出']],
  ['runtime.cancelAccepted',['runtime.cancelAccepted','Runtime','取消受理']],
  ['runtime.start',['runtime.start','Runtime','服务启动','count']],
  ['runtime.stop',['runtime.stop','Runtime','服务停止','count']],
  ['runtime.accept',['runtime.accept','Runtime','回合受理','count']],
  ['runtime.terminated',['runtime.terminated','Runtime','回合结束','count']],
  ['usage.missingPrice',['usage.missingPrice','Usage','缺少定价','count']]
])
export function describe(id:string) {
  const fields=displayed.get(id)
  if (!fields) return
  const [metric,service,name,unit='ms']=fields
  return {metric,service,...(name ? {name} : {}),unit}
}
type Summary = {name:string; at:number; count:number; failed:number; p50:number; p95:number; p99:number}
// Project only aggregate values for the isolated UI. No identifiers or user-provided labels.
export function healthRows(series:readonly Summary[], now:number) {
  return series.slice(0,512).flatMap(s=>{
    const fields=displayed.get(s.name)
    if (!fields || !Number.isFinite(s.at)) return []
    const [metric,service,name,unit='ms']=fields
    const base={metric,service,at:s.at,...(name ? {name,unit} : {})}
    if (now-s.at>900000) return [{...base,status:'过期'}]
    if (!s.count || now<s.at) return [{...base,status:'未知'}]
    if (unit==='count') return [{...base,status:'实测',n:s.count}]
    return [{...base,status:'估算',n:s.count,p50:s.p50,p95:s.p95,p99:s.p99,error:100*s.failed/s.count}]
  })
}
