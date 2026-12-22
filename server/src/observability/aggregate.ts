import { registry } from '../../../shared/src/observability/v1/registry.ts'
import type { Observation } from '../../../shared/src/observability/v1/index.ts'

export const bounds = Object.freeze([0,1,2,3,5,8,10,16,25,32,50,75,100,150,200,250,350,500,750,1000,1500,2000,3000,5000,10000,30000,60000])
export type Aggregate = {
  name:string; kind:string; labels?:Observation['labels']; source?:string; unit?:string; generationId?:string
  bounds:readonly number[]; counts:number[]; count:number; sum:number; min:number; max:number
  success:number; failed:number; firstAt:number; at:number; last:number
}
const abnormalStatuses=new Set(['error','failed','failure','timeout','slow','warning','critical','severe','urgent','rejected','denied','conflict','missing'])
export function abnormal(r:Observation) {
  return r.status!==undefined && abnormalStatuses.has(r.status)
}
// Queue priority is independent of the success/failure breakdown.
export function priority(r:Observation) {
  return (r.status !== undefined && abnormal(r)) ||
    (r.durationMs ?? 0) >= 500 ||
    ((r.value ?? 0) >= 500 && registry[r.name]?.unit === 'ms')
}
export function seriesKey(r:Observation) {
  if(!r.labels && registry[r.name]?.aggregation!=='counter')return r.name
  return JSON.stringify([r.kind,r.name,r.labels??{},registry[r.name]?.aggregation==='counter'?r.ids?.generationId:undefined])
}
// Mutable accumulator, never shared across windows.
export function accumulate(a:Aggregate|undefined, r:Observation,bin?:number):Aggregate {
  const v=r.value ?? r.durationMs ?? 1
  if (!Number.isFinite(v)) throw Error('invalid value')
  if (!a) a={name:r.name,kind:r.kind,labels:r.labels,source:r.source,unit:r.unit,
    generationId:registry[r.name]?.aggregation==='counter'?r.ids?.generationId:undefined,
    bounds,counts:Array(bounds.length+1).fill(0),count:0,sum:0,min:v,max:v,
    success:0,failed:0,firstAt:r.at,at:r.at,last:v}
  let i=bin??0
  if(bin===undefined)while(i<bounds.length && v>bounds[i]) i++
  a.counts[i]++; a.count++; a.sum+=v
  if(r.status!==undefined && abnormal(r)) a.failed++; else a.success++
  a.min=Math.min(a.min,v); a.max=Math.max(a.max,v)
  a.firstAt=Math.min(a.firstAt,r.at)
  if(r.at>=a.at){a.at=r.at;a.last=v}
  return a
}
export function merge(a:Aggregate,b:Aggregate):Aggregate {
  if(a.bounds.length!==b.bounds.length || (a.bounds!==b.bounds && a.bounds.some((n,i)=>n!==b.bounds[i])) ||
     a.counts.length!==b.counts.length || a.name!==b.name || a.unit!==b.unit || a.kind!==b.kind ||
     a.source!==b.source || a.generationId!==b.generationId || (a.labels!==b.labels && JSON.stringify(a.labels??{})!==JSON.stringify(b.labels??{}))) throw Error('incompatible distribution')
  return absorb(copy(a),b)
}
export const copy=(a:Aggregate):Aggregate=>({...a,counts:a.counts.slice()})
// In-place merge. The caller must own `a` and have matched both by the same series key.
export function absorb(a:Aggregate,b:Aggregate):Aggregate {
  for(let i=0;i<a.counts.length;i++)a.counts[i]+=b.counts[i]
  a.count+=b.count;a.sum+=b.sum;a.success+=b.success;a.failed+=b.failed
  a.min=Math.min(a.min,b.min);a.max=Math.max(a.max,b.max);a.firstAt=Math.min(a.firstAt,b.firstAt)
  if(b.at>=a.at){a.at=b.at;a.last=b.last}
  return a
}
export function summarize(a:Aggregate) {
  function quantile(p:number) {
    let rank=Math.ceil(a.count*p)
    for(let i=0;i<a.counts.length;i++) if((rank-=a.counts[i])<=0){
      const upper=Math.min(a.max,a.bounds[i]??a.max)
      return {upper,error:upper-Math.max(a.min,a.bounds[i-1]??a.min)}
    }
    throw Error('empty distribution')
  }
  const median=quantile(.5), high=quantile(.95), tail=quantile(.99)
  return {...a,aggregation:registry[a.name]?.aggregation,mean:a.sum/a.count,peak:a.max,precision:'estimated' as const,
    p50:median.upper,p95:high.upper,p99:tail.upper,
    bucketError:{p50:median.error,p95:high.error,p99:tail.error}}
}
