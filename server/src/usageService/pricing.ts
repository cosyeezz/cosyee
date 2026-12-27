import { ledgerPolicy } from '../../../shared/src/protocol.ts'
import { BUILTIN_PRICES, modelKey, US_GEO_MULTIPLIER, type ModelPrice } from '../../../shared/src/pricing.ts'
import type { PriceEvidence, UsageEvent } from './v1.ts'

export type PriceVersion = Readonly<{
  version: string; from: number; until?: number; models: readonly ModelPrice[]
}>
const formula = 'v1 USD = half-up(sum(tokens * microUSD/MTok * fastRatio * geo) / 10^12, 9)'
const scale = 1_000_000n
// Parse decimal literals, never multiply floating point rates by token counts.
function fixed(n: number) {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(n))
  if (!match) throw new RangeError('invalid price precision')
  return BigInt(match[1] + (match[2] ?? '').padEnd(6, '0'))
}
function count(n: number | null | undefined): n is number {
  return n != null && Number.isSafeInteger(n) && n >= 0
}

/** Snapshot once at installation. Intervals are UTC epoch milliseconds, [from, until). */
export function createPricer(history: readonly PriceVersion[]): (event: UsageEvent) => PriceEvidence {
  const names = new Set<string>()
  let end = 0
  const versions = [...history].sort((a,b) => a.from-b.from).map(v => {
    if (!v.version || names.has(v.version) || !count(v.from) || v.from < end ||
        (v.until !== undefined && (!count(v.until) || v.until <= v.from))) throw new RangeError('invalid price interval/version')
    names.add(v.version)
    end = v.until ?? Infinity
    const models = new Map<string, ModelPrice>()
    for (const m of structuredClone(v.models)) {
      if (models.has(m.id) || (m.long && !count(m.long.threshold))) throw new RangeError('invalid price model')
      for (const r of m.long ? [m,m.long] : [m]) {
        for (const rate of [r.input,r.read,r.write5m,r.write1h,r.output]) fixed(rate)
        if (m.fast && !r.input) throw new RangeError('undefined fast ratio')
      }
      if (m.fast) { fixed(m.fast.input); fixed(m.fast.output) }
      models.set(m.id,m)
    }
    return {version:v.version,from:v.from,end,models}
  }).reverse()
  return event => {
    const book = versions.find(v => v.from <= event.occurredAt && event.occurredAt < v.end)
    const version = book?.version ?? 'unavailable'
    const warnings: string[] = [], lines: string[] = []
    const missing = (why:string): PriceEvidence => ({version,formula,lines,estimate:null,warnings:[...warnings,why]})
    if (!book || !count(event.occurredAt)) return missing('missing-version')
    if (event.grain !== 'request') return missing('not-request')
    const {execution:x,measures:m} = event
    const model = book.models.get(modelKey(x.model) ?? x.model ?? '')
    if (!model) return missing('missing-model-price')
    const ordinary=m.ordinary?.value, read=m.read?.value, output=m.output?.value
    let write=m.write?.value
    if (write == null && (ledgerPolicy(event.source)?.missing==='write' || ledgerPolicy(x.engine)?.missing==='write')) { write=0; warnings.push('write-unknown-assumed-none') }
    if (!count(ordinary) || !count(read) || !count(write) || !count(output)) return missing('incomplete-usage')
    const prompt=ordinary+read+write
    if (!count(prompt) || (m.input?.value != null && m.input.value !== prompt)) return missing('inconsistent-input')
    let hour=m.write1h?.value
    const short=m.write5m?.value
    if (hour == null && short == null && write) warnings.push('ttl-unknown-assumed-5m')
    hour ??= short == null ? 0 : write-short
    if (!count(hour) || hour>write || (short != null && short!==write-hour)) return missing('inconsistent-ttl')
    if (Object.values(m).some(v=>v?.quality==='estimated'||v?.quality==='allocated')) warnings.push('approximate-usage')
    if (m.credits?.value != null) warnings.push('token-equivalent-only')
    const long=model.long && prompt>model.long.threshold ? model.long : undefined
    const rates=long ?? model, fast=x.tier==='fast' ? model.fast : undefined
    if (x.tier==='fast' && !fast) warnings.push('fast-unpriced-base-used')
    const geo=x.region==='us' ? fixed(US_GEO_MULTIPLIER) : scale
    const den=fast ? fixed(rates.input) : 1n, num=fast ? fixed(fast.input) : 1n
    lines.push(`${model.id} prompt=${prompt} ${long?'long':'base'} fast=${!!fast} geo=${geo}/${scale}`)
    let sum=0n
    for (const [key,n] of [['input',ordinary],['read',read],['write5m',write-hour],['write1h',hour],['output',output]] as const) {
      const out=key==='output', rate=fixed(out && fast ? fast.output : rates[key])
      const factor=out ? den : num
      sum+=BigInt(n)*rate*factor*geo
      lines.push(`${key}: ${n} * ${rate} * ${factor}/${den}`)
    }
    const divisor=den*scale*1000n
    const nano=(sum+divisor/2n)/divisor
    const amount=`${nano/1000000000n}.${String(nano%1000000000n).padStart(9,'0')}`
    return {version,formula,lines,estimate:{currency:'USD',amount},warnings}
  }
}

export const price: (event:UsageEvent)=>PriceEvidence = createPricer([
  {version:'b6b0dd81:builtin:2026-12-12',from:0,models:BUILTIN_PRICES.models}
])
