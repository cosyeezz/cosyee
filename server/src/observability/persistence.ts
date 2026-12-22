import { mkdtemp, readdir, stat, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { registry } from '../../../shared/src/observability/v1/registry.ts'
import { abnormal, priority, accumulate, bounds, merge, seriesKey, summarize } from './aggregate.ts'
import type { Aggregate } from './aggregate.ts'
import type { Observation } from '../../../shared/src/observability/v1/index.ts'

const day=86_400_000
export const tiers=[[10_000,day],[60_000,7*day],[3_600_000,90*day],[day,365*day]] as const
export function pressure(bytes:number,limit:number){
  return bytes>=limit?'memory':bytes>=limit*.95?'stop-normal':bytes>=limit*.8?'compact':'normal'
}
export type Query={view?:'records'|'windows'|'series';name?:string;from?:number;to?:number;cursor?:number;limit?:number;windowMs?:number}
export type StorageOptions={storage?:'temporary'|'memory';diskBytes?:number;seriesLimit?:number;ringBytes?:number;
  faults?:{bad?:boolean;write?:boolean;full?:boolean;delayMs?:number;crashes?:number;failWriteAt?:number}}
type Window={start:number;windowMs:number;expires:number;data:Aggregate}
type Step={sql:string;params?:unknown[]}
// Frozen Storage v1 counts UTF-16 code units, not UTF-8 queue estimates. Only flat steps here.
function requestBytes(steps:Step[]){
  if(steps.length>4096)return Infinity
  let bytes=0
  for(const step of steps){
    bytes+=64+2*step.sql.length
    for(const v of step.params??[])bytes+=typeof v==='string'?2*v.length:v instanceof Uint8Array?v.length:16
  }
  return bytes
}
export const retentionStats=()=>({memoryProcessed:0,committedInputs:0,committedDetails:0,writeSplits:0,maxRequestBytes:0,writeTransactions:0,
  detailOmitted:0,storage:'memory',storageFailures:0,evicted:0,ringBytes:0,diskBytes:0,pressure:'normal',skippedWrites:0,sampledOut:0,committedPriorityDetails:0})
type Result={status:string;rows:Record<string,string>[][]}
type Store={read(steps:Step[]):Promise<Result>;write(steps:Step[],opts:{id:string}):Promise<Result>;checkpoint():Promise<void>}
type V1={register(role:string):void;start():Promise<void>;store(role:string):Store;close():Promise<void>}
const ttl=(r:Observation)=>day*(r.kind==='event' && abnormal(r)?90:abnormal(r)?30:3)
// Sample whole traces consistently; live ring and latency distributions stay unsampled.
function sampled(r:Observation){
  if(priority(r)||!r.ids?.traceId||r.kind!=='span')return true
  let hash=2166136261
  for(const ch of r.ids.traceId)hash=Math.imul(hash^ch.charCodeAt(0),16777619)
  return (hash>>>0)/2**32<registry[r.name].sampleRate
}
function committed(result:Result){
  if(result.status!=='committed')throw Error('store unavailable')
  return result.rows
}
type Slices=Map<string,{series:string;data:Aggregate}>
function addSlice(slices:Slices,series:string,r:Observation,bin?:number){
  const key=Math.floor(r.at/10000)+':'+series
  const slice=slices.get(key)
  if(slice){accumulate(slice.data,r,bin);return slice.data}
  const data=accumulate(undefined,r,bin)
  slices.set(key,{series,data});return data
}
// Filtered writes and budget splits need independent deltas for the selected subset.
function windowsFor(records:Observation[], now:number){
  const slices:Slices=new Map()
  for(const r of records){
    if(r.kind==='metric'||r.durationMs!==undefined)addSlice(slices,seriesKey(r),r)
  }
  return expandSlices(slices,now)
}
function expandSlices(slices:Slices,now:number){
  const updates=new Map<string,Window>()
  for(const {series,data} of slices.values()){
    for(const [windowMs,retention] of tiers){
      const start=Math.floor(data.at/windowMs)*windowMs,expires=start+retention
      if(expires<=now)continue
      const key=windowMs+':'+start+':'+series
      const prev=updates.get(key)
      updates.set(key,{start,windowMs,expires,data:prev?merge(prev.data,data):data})
    }
  }
  return updates
}

// Only this worker owns the database. No caller-selected directory or metrics feedback.
class Temporary {
  root=''
  storage?:V1
  store!:Store
  bytes=0
  private async write(steps:Step[]){committed(await this.store.write(steps,{id:randomUUID()}))}
  async open(){
    const temp=process.env.TEMP
    if(!temp || (globalThis as {observationGuard?:string}).observationGuard!==temp)throw Error('guard required')
    const modulePath=new URL('../storage/v1/core.ts',import.meta.url).href
    const {Storage}=await import(modulePath) as {Storage:new(root:string)=>V1}
    this.root=await mkdtemp(join(temp,'cosyee-store-'))
    this.storage=new Storage(this.root)
    this.storage.register('observability')
    await this.storage.start()
    this.store=this.storage.store('observability')
    await this.write([
      {sql:'CREATE TABLE obs (id INTEGER PRIMARY KEY, k TEXT UNIQUE, name TEXT, at INTEGER, width INTEGER, expires INTEGER, data TEXT)'},
      {sql:'CREATE INDEX expiry ON obs(expires)'},
      {sql:'CREATE INDEX ranges ON obs(at,id)'},
      {sql:'CREATE INDEX series ON obs(name,at,id)'}])
  }
  async capacity(limit:number){
    const space=await statfs(this.root)
    const sizes=await Promise.all((await readdir(this.root)).map(async f=>(await stat(join(this.root,f))).size))
    this.bytes=sizes.reduce((a,b)=>a+b,0)
    if(space.bavail*space.bsize<Math.max(16*1024**2,space.blocks*space.bsize*.02))throw Error('low space')
    return pressure(this.bytes,limit)
  }
  async append(records:Observation[],now:number,compact:boolean,stats:ReturnType<typeof retentionStats>,failWriteAt?:number,batchWindows?:ReadonlyMap<string,Window>):Promise<void>{
    const split=async()=>{
      if(records.length<2)throw Error('single observation exceeds storage budget')
      stats.writeSplits++
      const mid=records.length>>>1
      // No write has run for this group. Re-read overlapping windows after the first commit.
      await this.append(records.slice(0,mid),now,compact,stats,failWriteAt)
      await this.append(records.slice(mid),now,false,stats,failWriteAt)
    }
    let sampledOut=0,details=0,priorityDetails=0
    const updates=batchWindows??windowsFor(records,now)
    const reads=[...updates.keys()].map(k=>({sql:'SELECT data FROM obs WHERE k=?',params:[k]}))
    if(requestBytes(reads)>2097152)return split()
    const prior=reads.length?await this.store.read(reads):undefined
    // The read result has its own serialized-row budget. No writes have run yet.
    if(prior?.status==='limit')return split()
    const rows=prior?committed(prior):[]
    const steps:Step[]=[{sql:'DELETE FROM obs WHERE id IN (SELECT id FROM obs WHERE expires<=? ORDER BY expires LIMIT 256)',params:[now]}]
    if(compact)steps.push({sql:'DELETE FROM obs WHERE id IN (SELECT id FROM obs WHERE width=10000 ORDER BY at LIMIT 256)'})
    let i=0
    for(const [k,w] of updates){
      const old=rows[i++][0]
      const data=old?merge(JSON.parse(old.data),w.data):w.data
      steps.push({sql:'INSERT INTO obs(k,name,at,width,expires,data) VALUES(?,?,?,?,?,?) ON CONFLICT(k) DO UPDATE SET data=excluded.data',
        params:[k,data.name,w.start,w.windowMs,w.expires,JSON.stringify(data)]})
    }
    for(const r of records)if(r.kind!=='metric' && r.at+ttl(r)>now){
      if(!sampled(r)){sampledOut++;continue}
      details++
      if(priority(r))priorityDetails++
      steps.push({sql:'INSERT INTO obs(name,at,width,expires,data) VALUES(?,?,0,?,?)',params:[r.name,r.at,r.at+ttl(r),JSON.stringify(r)]})
    }
    const bytes=requestBytes(steps)
    if(bytes>2097152)return split()
    stats.maxRequestBytes=Math.max(stats.maxRequestBytes,bytes)
    if(failWriteAt===stats.writeTransactions+1)throw Error('injected transaction failure')
    await this.write(steps)
    stats.writeTransactions++;stats.committedInputs+=records.length;stats.committedDetails+=details
    stats.sampledOut+=sampledOut;stats.committedPriorityDetails+=priorityDetails
    if(compact)await this.store.checkpoint()
  }
  async read(q:Query,now:number,limit:number,cursor:number){
    const clauses=['expires>?','at BETWEEN ? AND ?',q.view==='records'?'width=0':'width>0']
    const params:(string|number)[]=[now,q.from??0,q.to??Number.MAX_SAFE_INTEGER]
    if(q.name){clauses.push('name=?');params.push(q.name)}
    if(q.windowMs){clauses.push('width=?');params.push(q.windowMs)}
    const sql=`SELECT at,width,data FROM obs WHERE ${clauses.join(' AND ')} ORDER BY at,id LIMIT ? OFFSET ?`
    const [rows]=committed(await this.store.read([{sql,params:[...params,limit+1,cursor]}]))
    return rows.map(r=>q.view==='records'?JSON.parse(r.data):{...summarize(JSON.parse(r.data)),start:r.at,windowMs:r.width})
  }
}

export class Retention {
  private options:StorageOptions
  private disk?:Temporary
  private live=new Map<string,Aggregate>()
  private windows=new Map<string,Window>()
  private ring=new Map<number,{r:Observation;size:number;expires:number}>()
  private serial=0
  private ordinary=0
  stats=retentionStats()
  constructor(options:StorageOptions){this.options=options}
  async close(){await this.disk?.storage?.close()}
  private async fallback(){
    this.stats.storageFailures++;this.stats.storage='memory';this.stats.pressure='memory'
    try{await this.close()}catch{/* already unavailable */}
    this.disk=undefined
  }
  async open(){
    try{
      if(this.options.faults?.bad)throw Error('bad database')
      if(this.options.storage==='temporary'){
        this.disk=new Temporary();await this.disk.open();this.stats.storage='temporary'
      }
    }catch{await this.fallback()}
  }
  private prune(now:number){
    const max=this.options.ringBytes??8*1024**2
    for(const [key,entry] of this.ring){
      if(entry.expires>now && this.stats.ringBytes<=max)break
      this.ring.delete(key);this.stats.ringBytes-=entry.size;this.stats.evicted++
    }
  }
  async append(records:Observation[],now=Date.now()){
    const slices:Slices=new Map()
    let lastKey:string|undefined,lastSlice:Aggregate|undefined,lastBucket=-1,lastLive:Aggregate|undefined
    for(const r of records){
      if(r.kind==='metric'||r.durationMs!==undefined){
        const spec=registry[r.name]
        r.source??=spec.source;r.unit??=spec.unit
        if(r.labels)r.labels=Object.fromEntries(Object.entries(r.labels).sort(([a],[b])=>a<b?-1:1))
        const key=seriesKey(r),bucket=Math.floor(r.at/10000),v=r.value??r.durationMs??1
        let bin=0
        while(bin<bounds.length && v>bounds[bin])bin++
        // Consecutive records in the same series are already MRU, even across events.
        if(key!==lastKey || !lastLive){
          lastLive=accumulate(this.live.get(key),r,bin)
          this.live.delete(key);this.live.set(key,lastLive)
        }else accumulate(lastLive,r,bin)
        if(key===lastKey && bucket===lastBucket && lastSlice)accumulate(lastSlice,r,bin)
        else lastSlice=addSlice(slices,key,r,bin)
        lastKey=key;lastBucket=bucket
        if(this.live.size>(this.options.seriesLimit??512)){
          this.live.delete(this.live.keys().next().value!);this.stats.evicted++
        }
      }
      // Keep full distributions. Thin only high-volume, fast, uncorrelated stream details.
      if(r.name==='experience.gap' && !r.ids && !r.status && (r.value??0)<500 &&
         this.stats.ringBytes>=(this.options.ringBytes??2097152)/2 && (++this.ordinary%16)!==0){
        this.stats.detailOmitted++; continue
      }
      const size=r.name==='experience.gap' && !r.ids && !r.labels ? 320 : Buffer.byteLength(JSON.stringify(r))+64
      this.ring.set(++this.serial,{r,size,expires:now+300_000});this.stats.ringBytes+=size
    }
    this.prune(now)
    // Preserve this batch's deltas separately from cumulative in-memory windows.
    const batchWindows=expandSlices(slices,now)
    for(const [key,w] of batchWindows){
      const prev=this.windows.get(key)
      const next=prev && this.disk?{...w}:w
      if(prev)next.data=merge(prev.data,w.data)
      this.windows.delete(key);this.windows.set(key,next)
      if(this.windows.size>8192){this.windows.delete(this.windows.keys().next().value!);this.stats.evicted++}
    }
    this.stats.memoryProcessed+=records.length
    if(this.stats.storageFailures)return
    try{
      if(this.options.faults?.write||this.options.faults?.full)throw Error('write failed')
      if(!this.disk)return
      const state=await this.disk.capacity(this.options.diskBytes??512*1024**2)
      this.stats.diskBytes=this.disk.bytes;this.stats.pressure=state
      if(state==='memory')throw Error('full')
      const selected=state==='stop-normal'?records.filter(priority):records
      this.stats.skippedWrites+=records.length-selected.length
      if(selected.length)await this.disk.append(selected,now,state!=='normal',this.stats,this.options.faults?.failWriteAt,selected===records?batchWindows:undefined)
    }catch{await this.fallback()}
  }
  async snapshot(q:Query,now=Date.now()){
    const limit=Math.max(1,Math.min(50,Math.trunc(q.limit||50))),cursor=Math.max(0,Math.min(Number.MAX_SAFE_INTEGER,Math.trunc(q.cursor||0)))
    this.prune(now)
    const series:ReturnType<typeof summarize>[]=[],records:Observation[]=[],windows:(ReturnType<typeof summarize>&{start:number;windowMs:number})[]=[]
    const match=(name:string,at:number)=> (!q.name||q.name===name)&&at>=(q.from??0)&&at<=(q.to??Infinity)
    let skip=cursor
    if(q.view==='windows'||q.view==='records'){
      if(this.disk)try{
        const rows=await this.disk.read(q,now,limit,cursor)
        if(q.view==='windows')windows.push(...rows);else records.push(...rows)
      }catch{await this.fallback()}
      if(!this.disk && q.view==='windows')for(const w of this.windows.values()){
        if(w.expires<=now || (q.windowMs && w.windowMs!==q.windowMs) || !match(w.data.name,w.start) || skip-->0)continue
        windows.push({...summarize(w.data),start:w.start,windowMs:w.windowMs});if(windows.length>limit)break
      }
      if(!this.disk && q.view==='records')for(const {r} of this.ring.values()){
        if(!match(r.name,r.at)||skip-->0)continue
        records.push(r);if(records.length>limit)break
      }
    }else for(const a of this.live.values()){
      if(!match(a.name,a.at)||skip-->0)continue
      series.push(summarize(a));if(series.length>limit)break
    }
    const more=series.length+records.length+windows.length>limit
    return {series:series.slice(0,limit),records:records.slice(0,limit),windows:windows.slice(0,limit),nextCursor:more?cursor+limit:null}
  }
}
