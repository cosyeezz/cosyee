import { fields, type Execution, type Field, type Timing, type UsageEvent, type Value } from './v1.ts'

export type Origin = 'claude'|'claude-difference'|'codex'|'pi'|'agy'|'agy-allocation'|'codebuddy'|'dsh'|'kirocli'|'decision'|'auxiliary'|'legacy-delegate'|'bm25'|'tool'
/** Trusted request metadata, never spread a wire frame into this object. */
export type Attribution = Pick<UsageEvent,'eventId'|'requestId'|'logicalId'|'attempt'|'revision'|'occurredAt'|'status'|'provider'|'execution'|'actual'|'errorCode'|'timings'> & {
  source: Origin; verifiedSession?: string; originalTurn?: string; late?: boolean
}
type Obj = Record<string,unknown>
const obj = (v:unknown):Obj => v && typeof v==='object' && !Array.isArray(v) ? v as Obj : {}
const valid = (n:unknown):n is number => typeof n==='number' && Number.isSafeInteger(n) && n>=0
const unknown:Value = Object.freeze({value:null,quality:'unknown'})
import {modelName} from './model.ts'
const executionKeys = ['machine','node','engine','account','accountType','purpose','session','parent','task','turn','operation','tool','relatedSession','configuredModel','model','effort','tier','region'] as const
const marks = ['queued','prepared','sent','response','thinking','token','text','last','end','received','maxGap'] as const
function timing(t:Timing):Timing {
  const ms:Partial<Record<typeof marks[number],number>>={}
  for (const k of marks) {
    const n=t.ms[k]
    if (n!=null && Number.isFinite(n) && n>=0 && (k!=='token'||t.at==='provider')) ms[k]=n
  }
  return {scope:t.scope,at:t.at,ms}
}

/** One accumulator per observation point and scope. Never retains stream content. */
export function clock(at:Timing['at'],scope:Timing['scope']) {
  const ms:Partial<Record<typeof marks[number],number>>={}
  return {
    mark(key:Exclude<typeof marks[number],'last'|'maxGap'|'text'>,time:number) {
      if (Number.isFinite(time) && time>=0 && (key!=='token'||at==='provider')) ms[key]??=time
    },
    chunk(time:number,kind:'thinking'|'text'|'other',content:string,topLevel=true) {
      if (!Number.isFinite(time)||time<0||!topLevel||!content.trim()||time<(ms.last??0)) return
      if (kind!=='other') ms[kind]??=time
      if (ms.last!=null) ms.maxGap=Math.max(ms.maxGap??0,time-ms.last)
      ms.last=time
    },
    snapshot():Timing { return timing({at,scope,ms}) }
  }
}
// Storage milestones are external to the immutable event and require the same clock.
export function performanceOf(t:Timing,output?:number,storage?:{committed?:number;visible?:number}) {
  const {queued,sent,end,last,token,text,thinking,maxGap}=timing(t).ms
  const span=(a?:number,b?:number)=>a!=null && b!=null && b>=a ? b-a : null
  const stream=span(token ?? (thinking==null ? text : Math.min(thinking,text??Infinity)),last)
  return {totalMs:span(queued??sent,end),firstTextMs:span(sent,text),providerTokenMs:span(sent,token),
    maxGapMs:maxGap??null,observedTokensPerSecond:valid(output)&&stream ? output*1000/stream : null,
    ...(storage && {receiveToCommitMs:span(t.ms.received,storage.committed),commitToVisibleMs:span(storage.committed,storage.visible)})}
}

/** Stateless: a transmission, not a question/tool/stream delta, owns the request identity. */
export function normalize(meta:Attribution,frame:unknown):UsageEvent|null {
  const {source}=meta
  if (source==='bm25'||source==='tool') return null
  const wrapper=obj(frame)
  const f=source==='dsh' && wrapper.type==='assistant/message' ? obj(wrapper.data) : wrapper
  const msg=obj(f.message), acp=obj(f._meta)
  const execution=Object.fromEntries(executionKeys.filter(k=>typeof meta.execution[k]==='string').map(k=>[k,meta.execution[k]])) as {-readonly [K in keyof Execution]:Execution[K]}
  let grain:UsageEvent['grain']='request'
  if (source==='legacy-delegate'||source==='decision'||source==='auxiliary'||f.parent_tool_use_id) {
    const related=execution.session??execution.parent
    if (related) execution.relatedSession??=related
    if (meta.verifiedSession) execution.session=meta.verifiedSession
    else delete execution.session
    if (source==='legacy-delegate'&&!meta.verifiedSession) grain='reconciliation'
  }
  const raw:Record<string,number>={}
  const m=Object.fromEntries(fields.map(k=>[k,unknown])) as Record<Field,Value>
  function capture(o:Obj,key:string,path=key,credit=false) {
    const v=o[key]
    if (typeof v==='number' && Number.isFinite(v) && v>=0 && (credit||valid(v))) return raw[path]=v
  }
  function report(k:Field,v?:number) {
    if (v!=null) m[k]={value:v,quality:'reported'}
  }
  function derive(k:Field,v:number,rule:string) {
    if (valid(v)) m[k]={value:v,quality:'derived',rule}
    else grain='reconciliation'
  }
  function take(o:Obj,map:Partial<Record<Field,string>>,prefix='') {
    for (const [k,key] of Object.entries(map)) report(k as Field,capture(o,key,prefix+key,k==='credits'))
  }
  function aliases(k:Field,...values:(number|undefined)[]) {
    const ns=values.filter(n=>n!=null)
    if (!ns.length) return
    if (new Set(ns).size===1) report(k,ns[0])
    else grain='reconciliation'
  }
  const u=obj(f.usage??frame)
  const wireModel=source==='dsh' ? obj(msg.source).model : msg.model??obj(obj(f.event).message).model
  if ((source==='claude'||source==='pi'||source==='dsh') && modelName(wireModel)) execution.model=wireModel
  switch (source) {
    case 'claude': {
      const a=obj(msg.usage??obj(f.event).usage??obj(obj(f.event).message).usage??f.usage??frame)
      take(a,{ordinary:'input_tokens',output:'output_tokens',read:'cache_read_input_tokens',write:'cache_creation_input_tokens',reasoning:'reasoning_tokens'})
      take(obj(a.cache_creation),{write1h:'ephemeral_1h_input_tokens',write5m:'ephemeral_5m_input_tokens'},'cache_creation.')
      if (a.speed==='fast') execution.tier='fast'
      if (a.inference_geo==='us') execution.region='us'
      break
    }
    case 'claude-difference': {
      grain='reconciliation'
      const total=obj(f.total), recorded=obj(f.recorded)
      for (const [k,key,snake] of [['ordinary','inputTokens','input_tokens'],['read','cacheReadInputTokens','cache_read_input_tokens'],['write','cacheCreationInputTokens','cache_creation_input_tokens'],['output','outputTokens','output_tokens']] as const) {
        const a=capture(total,key,'total.'+key)??capture(total,snake,'total.'+snake)
        const b=capture(recorded,k,'recorded.'+k)
        if (a!=null && b!=null) derive(k,a-b,'modelTotal-recordedMainAndChildren')
      }
      break
    }
    case 'codex': {
      const tokens=obj(f.tokenUsage??frame), last=obj(tokens.last), total=obj(tokens.total)
      if (meta.late && !meta.originalTurn) grain='reconciliation'
      if (meta.originalTurn) execution.turn=meta.originalTurn
      const keys={input:'inputTokens',read:'cachedInputTokens',output:'outputTokens',reasoning:'reasoningOutputTokens'}
      take(last,keys,'last.')
      for (const key of [...Object.values(keys),'totalTokens']) capture(total,key,'total.'+key)
      capture(last,'totalTokens','last.totalTokens')
      if (m.input.value==null && m.output.value==null) grain='reconciliation'
      if (m.input.value!=null && m.read.value!=null) derive('ordinary',m.input.value-m.read.value,'last.inputTokens-last.cachedInputTokens')
      break
    }
    case 'pi':
      if (f.type!=='message_end'||msg.role!=='assistant'||!msg.usage) return null
      take(obj(msg.usage),{ordinary:'input',read:'cacheRead',write:'cacheWrite',output:'output',reasoning:'reasoning'})
      break
    case 'agy':
      grain='turn'
      take(u,{ordinary:'inputTokens',read:'cachedReadTokens',write:'cachedWriteTokens',output:'outputTokens',reasoning:'thoughtTokens'})
      capture(u,'totalTokens')
      if (capture(f,'used')!=null) grain='reconciliation'
      break
    case 'agy-allocation':
      grain='reconciliation'
      for (const k of ['ordinary','read','write','output','reasoning'] as const) {
        const value=capture(u,k)
        if (value!=null) m[k]={value,quality:'allocated',rule:'turnAllocation.nonAdditive'}
      }
      break
    case 'codebuddy': {
      const a=obj(acp.usage??f.usage??frame), p=obj(a.prompt_tokens_details), c=obj(a.completion_tokens_details)
      take(a,{output:'completion_tokens'})
      take(p,{audioIn:'audio_tokens',imageIn:'image_tokens'},'prompt_tokens_details.')
      take(c,{audioOut:'audio_tokens',imageOut:'image_tokens'},'completion_tokens_details.')
      const prompt=capture(a,'prompt_tokens')
      aliases('read',capture(p,'cached_tokens','prompt_tokens_details.cached_tokens'),capture(a,'prompt_cache_hit_tokens'),capture(a,'cache_read_input_tokens'))
      aliases('write',capture(a,'prompt_cache_write_tokens'),capture(a,'cache_creation_input_tokens'))
      aliases('reasoning',capture(c,'reasoning_tokens','completion_tokens_details.reasoning_tokens'),capture(a,'completion_thinking_tokens'))
      aliases('credits',capture(obj(f.cost),'amount','cost.amount',true),capture(a,'credit','credit',true),capture(a,'credits','credits',true))
      if (prompt!=null && m.read.value!=null) derive('ordinary',prompt-m.read.value,'prompt_tokens-read')
      if (prompt==null||(!acp['codebuddy.ai/messageId']&&!meta.provider)) grain='reconciliation'
      break
    }
    case 'dsh': {
      take(u,{ordinary:'inputTokens',read:'cacheReadTokens',write:'cacheWriteTokens',output:'outputTokens',reasoning:'reasoningTokens'})
      const used=capture(f,'used')
      if (used!=null || (wrapper.type==='assistant/message' && !msg.id)) grain='reconciliation' // context estimate, not billable input
      break
    }
    case 'kirocli': {
      grain='turn'
      const kiro=obj(acp.kiro??frame)
      if (kiro.kind!=='turn_completion') return null
      const rows=kiro.promptTurnSummaries
      if (!Array.isArray(rows)||rows.length>256) return null
      let micros=0, count=0
      for (const [i,row] of rows.entries()) {
        const r=obj(row)
        if (!/^credits?$/i.test(String(r.unit??'credit'))) continue
        const v=capture(r,'usage',`promptTurnSummaries.${i}.usage`,true)
        if (v==null||!valid(micros+=Math.round(v*1e6))) return null
        count++
      }
      if (!count) return null
      m.credits={value:micros/1e6,quality:'derived',rule:'sumMicroCredits/1e6'}
      break
    }
    case 'decision':
    case 'auxiliary':
      for (const k of ['input','output'] as const) aliases(k,capture(u,k),capture(u,k+'_tokens'),capture(u,'total_'+k+'_tokens'))
      if (source==='auxiliary') take(u,{read:'read',write:'write',ordinary:'ordinary',reasoning:'reasoning',write5m:'write5m',write1h:'write1h',audioIn:'audioIn',audioOut:'audioOut',imageIn:'imageIn',imageOut:'imageOut'})
      break
    case 'legacy-delegate':
      take(u,{ordinary:'input',read:'read',write:'create',write1h:'create1h',output:'output',reasoning:'reasoning',credits:'credits'})
      break
  }
  const {ordinary,read,write,write5m,write1h,output,reasoning}=m
  if (write.value!=null) {
    if (write5m.value!=null && write1h.value!=null && write5m.value+write1h.value!==write.value) grain='reconciliation'
    else if (write1h.value!=null && write5m.value==null) derive('write5m',write.value-write1h.value,'write-write1h')
    else if (write5m.value!=null && write1h.value==null) derive('write1h',write.value-write5m.value,'write-write5m')
  } else if (write5m.value!=null && write1h.value!=null) derive('write',write5m.value+write1h.value,'write5m+write1h')
  if (ordinary.value!=null && read.value!=null && m.write.value!=null && source!=='agy-allocation') {
    const total=ordinary.value+read.value+m.write.value
    if (m.input.value==null) derive('input',total,'ordinary+read+write')
    else if (m.input.value!==total) grain='reconciliation'
  }
  if (m.input.value!=null && read.value!=null) derive('miss',m.input.value-read.value,'input-read')
  if (reasoning.value!=null && output.value!=null && reasoning.value>output.value) grain='reconciliation'
  if (!Object.keys(raw).length && !['decision','auxiliary'].includes(source) && !meta.actual && meta.status==='success') return null
  const {eventId,requestId,logicalId,attempt,revision,occurredAt,status,provider,actual,errorCode,timings}=meta
  return {v:1,eventId,requestId,logicalId,attempt,revision,occurredAt,status,source,grain,execution,raw,measures:m,normalizer:`${source}:1`,
    identity:provider?'provider':'local',...(provider&&{provider:{namespace:provider.namespace,key:provider.key}}),
    ...(actual&&{actual:{amount:actual.amount,currency:actual.currency}}),...(errorCode&&{errorCode}),...(timings&&{timings:timings.map(timing)})}
}
