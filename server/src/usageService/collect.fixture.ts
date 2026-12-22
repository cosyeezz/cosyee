// 仅用于合成帧投递，宿主镜像接收的是已提交行。
import {randomUUID} from 'node:crypto'
import {Ledger,valid,type Partitions} from './ledger.ts'
import {normalize,type Attribution} from './normalize.ts'
import {price} from './pricing.ts'
import {canonical,content,type Acceptance,type UsageEvent,type UsageSink} from './v1.ts'

export type Start = Omit<Attribution,'requestId'|'eventId'|'revision'|'status'|'late'|'originalTurn'|'actual'|'errorCode'|'timings'> & {
  requestId?:string; delegated?:boolean
}
export type Update = Pick<Attribution,'actual'|'errorCode'|'timings'|'late'> & {
  sequence:number; status:UsageEvent['status']; replace?:boolean
}
type Alias = NonNullable<UsageEvent['provider']>
type Slot = {
  start:Start; keys:Set<string>; sequence:number; fingerprint?:string
  last?:UsageEvent; pending?:UsageEvent; busy?:Promise<Acceptance>; uncertain?:boolean
}
const owners=new WeakSet<object>()
const ownerKey=(sink:UsageSink)=>sink instanceof Ledger?sink.db.hot:sink
const internal=/^[A-Za-z0-9_-]{1,128}$/
const identifier=(v:unknown)=>typeof v==='string'&&/^(?!sk-|bearer)[\w.:/@+-]{1,160}$/i.test(v)
const aliasKey=(a:Alias)=>canonical(['alias',a.namespace,a.key])
const numberOK=(n:number)=>Number.isSafeInteger(n)&&n>0
const obj=(x:unknown):Record<string,unknown>=>x!==null&&typeof x==='object'?x as Record<string,unknown>:{}

// Rehydrate only paths emitted by normalize, never an arbitrary response object.
function snapshot(source:string,raw:UsageEvent['raw'],wire:unknown) {
  const values:Record<string,any>={}
  for(const [path,value] of Object.entries(raw)) {
    const parts=path.split('.'), leaf=parts.pop()!
    let parent=values
    for(const key of parts) parent=parent[key]??={}
    parent[leaf]=value
  }
  switch(source){
    case 'pi':return {type:'message_end',message:{role:'assistant',usage:values}}
    case 'codebuddy':return {_meta:{'codebuddy.ai/messageId':obj(obj(wire)._meta)['codebuddy.ai/messageId'],usage:values},cost:values.cost}
    default:return values
  }
}

/** One owner per sink. Close only after handing off every unacknowledged event. */
export class Collector {
  private readonly slots=new Map<string,Slot>()
  private readonly index=new Map<string,string>()
  private readonly sink:UsageSink
  private readonly limit:number
  private closed=false
  constructor(sink:UsageSink,limit=512){
    if(!numberOK(limit)||limit>4096)throw Error('invalid capacity')
    if(owners.has(ownerKey(sink)))throw Error('sender already registered')
    owners.add(ownerKey(sink));this.sink=sink;this.limit=limit
  }
  get size(){return this.slots.size}
  resolve(a:Alias){return this.index.get(aliasKey(a))}
  begin(start:Start):string|null {
    if(this.closed)throw Error('closed')
    if(start.source==='tool'||start.source==='bm25')return null
    if(start.requestId!==undefined&&(!identifier(start.requestId)||!internal.test(start.requestId)))throw Error('invalid requestId')
    if(!numberOK(start.attempt)||!numberOK(start.occurredAt)||!identifier(start.logicalId))throw Error('invalid attempt')
    const {execution:x,provider:p}=start
    if(!identifier(start.source)||start.verifiedSession!==undefined&&!identifier(start.verifiedSession)||
       start.delegated!==undefined&&typeof start.delegated!=='boolean'||
       Object.keys(start).some(k=>!['source','logicalId','attempt','occurredAt','execution','provider','requestId','verifiedSession','delegated'].includes(k))||
       (p&&Object.keys(p).some(k=>k!=='namespace'&&k!=='key'))||
       !valid({v:1,source:start.source,logicalId:start.logicalId,attempt:start.attempt,occurredAt:start.occurredAt,execution:x,
         eventId:'check',requestId:'check',revision:1,grain:'request',normalizer:'check',status:'sent',identity:'local',raw:{},measures:{}}))throw Error('invalid metadata')
    if(p&&(!identifier(p.namespace)||!identifier(p.key)))throw Error('invalid provider')
    const logical=canonical(['attempt',x.machine,x.accountType,x.account,start.logicalId,start.attempt])
    const existing=this.index.get(logical)
    if(existing){
      const slot=this.slots.get(existing)!
      if(start.requestId&&start.requestId!==existing||canonical({...slot.start,requestId:undefined})!==canonical({...start,requestId:undefined}))throw Error('attempt conflict')
      return existing
    }
    const id=start.requestId??randomUUID()
    if(this.slots.has(id)||p&&this.resolve(p))throw Error('identity conflict')
    if(this.size>=this.limit)throw Error('collector overloaded')
    const keys=new Set([logical]);if(p)keys.add(aliasKey(p))
    const copy=structuredClone(start)
    this.slots.set(id,{start:copy,keys,sequence:0})
    for(const key of keys)this.index.set(key,id)
    return id
  }
  // Aliases only route observations. A committed local key must never turn into a provider key.
  alias(id:string,a:Alias){
    const slot=this.slots.get(id)
    if(!slot||!identifier(a.namespace)||!identifier(a.key))throw Error('invalid alias')
    const key=aliasKey(a),owner=this.index.get(key)
    if(owner===id)return
    if(owner||slot.keys.size>=10)throw Error('alias conflict or capacity')
    slot.keys.add(key);this.index.set(key,id)
  }
  async push(id:string,frame:unknown,update:Update):Promise<Acceptance|'ignored'> {
    const s=this.slots.get(id)
    if(!s||!numberOK(update.sequence)||(update.timings?.length??0)>12)return 'rejected'
    if(s.pending||s.busy)return 'overloaded'
    if(update.sequence<s.sequence)return 'duplicate'
    const a=s.start,prev=s.last
    const exec={...a.execution}
    if(prev&&!update.replace){
      if(prev.execution.model)exec.model=prev.execution.model
      if(prev.execution.tier)exec.tier=prev.execution.tier
      if(prev.execution.region)exec.region=prev.execution.region
    }
    if(a.delegated||a.execution.purpose==='delegate'||obj(frame).parent_tool_use_id||a.source==='legacy-delegate'){
      if(exec.session&&exec.session!==a.verifiedSession)exec.relatedSession??=exec.session
      if(a.verifiedSession)exec.session=a.verifiedSession
      else delete exec.session
    }
    const meta:Attribution={...a,execution:exec,requestId:id,eventId:randomUUID(),revision:update.sequence,
      status:update.status,late:update.late,originalTurn:exec.turn,actual:update.actual??prev?.actual,
      timings:update.timings??prev?.timings,errorCode:update.errorCode}
    let event=normalize(meta,frame)
    if(!event)return 'ignored'
    if(event.grain==='reconciliation'&&['agy','dsh','codex'].includes(a.source))return 'ignored'
    if(prev){
      if(event.execution.session!==prev.execution.session)return 'conflict'
      if(event.grain!==prev.grain)return 'conflict'
      // Absolute counters, not additive deltas. Re-run formulas after merging missing fields.
      if(!update.replace&&event.grain==='request'){
        const raw={...prev.raw,...event.raw}
        const execution={...prev.execution,...event.execution}
        const merged=normalize({...meta,execution},snapshot(a.source,raw,frame))
        if(!merged||merged.grain!==prev.grain)return 'conflict'
        event=merged
      }
    }
    if(!valid(event)||Buffer.byteLength(canonical(event))>24000)return 'rejected'
    if(update.sequence===s.sequence)return content(event)===s.fingerprint?'duplicate':'conflict'
    s.pending=event
    return this.retry(id)
  }
  async retry(id:string):Promise<Acceptance>{
    const s=this.slots.get(id)
    if(!s?.pending)return 'rejected'
    if(s.busy)return s.busy
    const event=s.pending
    const deliver=async()=>{
      let result:Acceptance='unknown'
      try{
        if(s.uncertain)result=await this.sink.receipt(event.eventId)
        if(result==='unknown'){
          try{result=await this.sink.submit(structuredClone(event))}catch{result='unknown'}
          if(result==='unknown')result=await this.sink.receipt(event.eventId)
        }
      }catch{result='unknown'}
      s.uncertain=result==='unknown'
      if(result==='committed'||result==='duplicate'){
        s.last=event;s.sequence=event.revision;s.fingerprint=content(event);s.pending=undefined
      }else if(result==='conflict'||result==='rejected')s.pending=undefined
      return result
    }
    s.busy=Promise.resolve().then(deliver).finally(()=>{s.busy=undefined})
    return s.busy
  }
  release(id:string){
    const s=this.slots.get(id)
    if(!s||s.pending||s.busy)return false
    for(const key of s.keys)this.index.delete(key)
    return this.slots.delete(id)
  }
  close(){
    if(this.closed)return
    if([...this.slots.values()].some(s=>s.pending||s.busy))throw Error('delivery pending')
    this.closed=true;this.slots.clear();this.index.clear();owners.delete(ownerKey(this.sink))
  }
}

export function collection(db:Partitions,limit?:number){
  const ledger=new Ledger(db,price,{enabled:false})
  return {ledger,collector:new Collector(ledger,limit)}
}
