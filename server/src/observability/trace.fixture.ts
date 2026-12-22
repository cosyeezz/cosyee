// Allocated before warmup. Slots contain only synthetic ordinals and times.
export function createTrace(capacity=1024, enhanced=false){
  if(!Number.isInteger(capacity)||capacity<1||capacity>1024)throw RangeError('trace capacity')
  const slots=Array.from({length:capacity},()=>({start:0,scanStart:0,scanEnd:0,end:0,rejected:0,recordMs:0,
    tickCount:0,ticks:new Float64Array(2*16),used:0,ordinals:new Float64Array(3*(enhanced?81:17))}))
  return {epoch:0,slots,size:0,omitted:0,timing:{data:new Float64Array(2048*10),size:0,omitted:0}}
}

// Materialize and join only after all arms in a toggle round have finished.
export function linkTrace(trace:ReturnType<typeof createTrace>){
  const {data,size,omitted}=trace.timing
  const batches:{seq:number;count:number;send:number;posted:number;ack:number;worker:number[]}[]=[],byOrdinal:number[]=[]
  let invalid=0,unmapped=0
  for(let n=0;n<size;n++){
    const i=n*10,seq=data[i],count=data[i+1],send=data[i+2],posted=data[i+3],ack=data[i+4]
    const worker=Array.from(data.subarray(i+5,i+10))
    if(!Number.isSafeInteger(seq)||seq<=0||(n && seq!==batches[n-1].seq+1)||
       !Number.isSafeInteger(count)||count<1||count>512||!(send<=posted && posted<=ack && ack>0)||
       !worker.every((v,j)=>Number.isFinite(v)&&v>0&&(!j||v>=worker[j-1])))invalid++
    batches.push({seq,count,send,posted,ack,worker})
    if(count>0 && count<=512)for(let k=0;k<count;k++)byOrdinal.push(seq)
  }
  const requests=[],seen=new Set<number>()
  for(let id=0;id<trace.size;id++){
    const {start,scanStart,scanEnd,end,rejected,recordMs,tickCount,ticks,used,ordinals}=trace.slots[id]
    const pairs=[],records=[],sequences=new Set()
    for(let j=0;j<tickCount;j+=2)pairs.push([ticks[j],ticks[j+1]])
    if(!pairs.length || !(start<=scanStart && scanStart<=scanEnd && scanEnd<=pairs[0][1] && pairs.at(-1)![1]<=end))invalid++
    for(let j=0;j<used;j+=3){
      const ordinal=ordinals[j],seq=byOrdinal[ordinal-1]
      if(seq===undefined||seen.has(ordinal))unmapped++
      else {sequences.add(seq);seen.add(ordinal)}
      records.push({seq,start:ordinals[j+1],returned:ordinals[j+2]})
    }
    requests.push({id,start,scanStart,scanEnd,end,rejected,recordMs,ticks:pairs,records,first:pairs[0]?.[1],batches:[...sequences]})
  }
  unmapped+=byOrdinal.length-seen.size
  return {epoch:trace.epoch,requests,omitted:trace.omitted,timing:{batches,omitted},invalid,unmapped,diagnosticOnly:true}
}
