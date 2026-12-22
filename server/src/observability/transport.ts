import type { Observation } from '../../../shared/src/observability/v1/index.ts'

// Only projected, metadata-free stream samples. Anything richer stays structured-cloned.
export type Packed={values:Float64Array;rest:Observation[]}
export function pack(records:Observation[]):Packed|undefined{
  let values:Float64Array|undefined
  const rest:Observation[]=[]
  for(let i=0;i<records.length;i++){
    const r=records[i]
    if(r.kind==='metric' && (r.name==='experience.gap'||r.name==='experience.firstBody') &&
       r.labels===undefined && r.ids===undefined && r.status===undefined && r.source===undefined && r.unit===undefined &&
       r.context===undefined && r.durationMs===undefined && r.value!==undefined){
      values??=new Float64Array(records.length*3)
      values[3*i]=r.name==='experience.gap'?1:2
      values[3*i+1]=r.at;values[3*i+2]=r.value
    }else{
      rest.push(r)
      if(rest.length>records.length/4)return
    }
  }
  if(values)return {values,rest}
}
export function unpack({values,rest}:Packed):Observation[]{
  const records:Observation[]=new Array(values.length/3)
  let j=0
  for(let i=0;i<records.length;i++){
    const tag=values[i*3]
    records[i]=tag===0?rest[j++]:{kind:'metric',name:tag===1?'experience.gap':'experience.firstBody',at:values[i*3+1],value:values[i*3+2]}
  }
  return records
}
