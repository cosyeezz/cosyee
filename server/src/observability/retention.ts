import { registry } from '../../../shared/src/observability/v1/registry.ts'
import { absorb, accumulate, bounds, copy, seriesKey, summarize } from './aggregate.ts'
import type { Aggregate } from './aggregate.ts'
import type { Observation } from '../../../shared/src/observability/v1/index.ts'

const day=86_400_000
export const tiers=[[10_000,day],[60_000,7*day],[3_600_000,90*day],[day,365*day]] as const
export type Query={view?:'records'|'windows'|'series';name?:string;from?:number;to?:number;cursor?:number;limit?:number;windowMs?:number}
export type RetentionOptions={seriesLimit?:number;ringBytes?:number}
// Stored tiers belong to history; without it, all four stay in memory.
const recent=tiers.slice(0,1),stored=tiers.slice(1)
export type Window={series:string;start:number;windowMs:number;expires:number;data:Aggregate}
export const retentionStats=()=>({memoryProcessed:0,detailOmitted:0,evicted:0,ringBytes:0})
type Slices=Map<string,{series:string;data:Aggregate}>
function addSlice(slices:Slices,series:string,r:Observation,bin?:number){
  const key=Math.floor(r.at/10000)+':'+series
  const slice=slices.get(key)
  if(slice){accumulate(slice.data,r,bin);return slice.data}
  const data=accumulate(undefined,r,bin)
  slices.set(key,{series,data});return data
}
// Every tier of a slice yields the same data object: receivers copy before keeping it.
function* expandSlices(slices:Slices,now:number,widths:readonly (typeof tiers)[number][]=tiers):Generator<Window>{
  for(const {series,data} of slices.values())for(const [windowMs,retention] of widths){
    const start=Math.floor(data.at/windowMs)*windowMs,expires=start+retention
    if(expires>now)yield {series,start,windowMs,expires,data}
  }
}

export class Retention {
  private options:RetentionOptions
  private live=new Map<string,Aggregate>()
  private windows=new Map<string,Window>()
  private ring=new Map<number,{r:Observation;size:number;expires:number}>()
  private serial=0
  private ordinary=0
  stats=retentionStats()
  private onWindows?:(windows:Iterable<Window>,now:number)=>void
  constructor(options:RetentionOptions,onWindows?:(windows:Iterable<Window>,now:number)=>void){this.options=options;this.onWindows=onWindows}
  private prune(now:number){
    const max=this.options.ringBytes??8*1024**2
    for(const [key,entry] of this.ring){
      if(entry.expires>now && this.stats.ringBytes<=max)break
      this.ring.delete(key);this.stats.ringBytes-=entry.size;this.stats.evicted++
    }
  }
  append(records:Observation[],now=Date.now()){
    const slices:Slices=new Map(),counted:Slices=new Map()
    let lastKey:string|undefined,lastSlice:Aggregate|undefined,lastBucket=-1,lastLive:Aggregate|undefined
    for(const r of records){
      if(r.kind==='metric'||r.durationMs!==undefined||registry[r.name]?.aggregation==='counter'){
        const spec=registry[r.name]
        if(r.kind!=='event'){r.source??=spec.source;r.unit??=spec.unit}
        if(r.labels)r.labels=Object.fromEntries(Object.entries(r.labels).sort(([a],[b])=>a<b?-1:1))
        const key=seriesKey(r),bucket=Math.floor(r.at/10000),v=r.value??r.durationMs??1
        let bin=0
        while(bin<bounds.length && v>bounds[bin])bin++
        // Consecutive records in the same series are already MRU, even across events.
        if(key!==lastKey || !lastLive){
          lastLive=accumulate(this.live.get(key),r,bin)
          this.live.delete(key);this.live.set(key,lastLive)
        }else accumulate(lastLive,r,bin)
        // Event counts feed the live overview and stored trends, not in-memory duration windows.
        if(r.kind!=='event'){
          if(key===lastKey && bucket===lastBucket && lastSlice)accumulate(lastSlice,r,bin)
          else lastSlice=addSlice(slices,key,r,bin)
        }else if(this.onWindows)addSlice(counted,key,r,bin)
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
    if(this.onWindows){
      this.onWindows(expandSlices(slices,now,stored),now)
      if(counted.size)this.onWindows(expandSlices(counted,now,stored),now)
    }
    for(const w of expandSlices(slices,now,this.onWindows?recent:tiers)){
      const key=w.windowMs+':'+w.start+':'+w.series,prev=this.windows.get(key)
      w.data=prev?absorb(prev.data,w.data):copy(w.data)
      this.windows.delete(key);this.windows.set(key,w)
      if(this.windows.size>8192){this.windows.delete(this.windows.keys().next().value!);this.stats.evicted++}
    }
    this.stats.memoryProcessed+=records.length
  }
  snapshot(q:Query,now=Date.now()){
    const limit=Math.max(1,Math.min(50,Math.trunc(q.limit||50))),cursor=Math.max(0,Math.min(Number.MAX_SAFE_INTEGER,Math.trunc(q.cursor||0)))
    this.prune(now)
    const series:ReturnType<typeof summarize>[]=[],records:Observation[]=[],windows:(ReturnType<typeof summarize>&{start:number;windowMs:number})[]=[]
    const match=(name:string,at:number)=> (!q.name||q.name===name)&&at>=(q.from??0)&&at<=(q.to??Infinity)
    let skip=cursor
    if(q.view==='windows'||q.view==='records'){
      if(q.view==='windows')for(const w of this.windows.values()){
        if(w.expires<=now || (q.windowMs && w.windowMs!==q.windowMs) || !match(w.data.name,w.start) || skip-->0)continue
        windows.push({...summarize(w.data),start:w.start,windowMs:w.windowMs});if(windows.length>limit)break
      }
      if(q.view==='records')for(const {r} of this.ring.values()){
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
