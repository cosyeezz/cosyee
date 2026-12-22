import assert from 'node:assert/strict'
import {createPipeline} from './pipeline.ts'
assert(globalThis.observationGuard && process.permission)
const at=Date.now(), record={kind:'metric',name:'experience.gap',value:3,at}
const turn=()=>new Promise(resolve=>setImmediate(resolve))
const ack=[]
const p=createPipeline({batchSize:128,coalesceMs:750,ringBytes:4096,onBatch:(records,seq)=>{
  const {pending,confirmed,bytes}=p.stats()
  ack.push([seq,records.length,pending,confirmed,bytes])
}})
try{
  for(let n=0;n<3276;n++)assert(p.tryRecord(record))
  assert(!p.tryRecord(record));assert.equal(p.stats().reserveSlotAvailable,1)
  assert.equal(p.stats().inFlight,0)
  // Same check phase as the producer's deferred dispatch, before processing ACKs.
  await turn()
  const sent=p.stats()
  assert.deepEqual([sent.inFlight,sent.pending,sent.confirmed],[2,3276,0])
  assert(!p.tryRecord(record));assert.equal(p.stats().reserveBothInFlight,1)
  assert(p.tryRecord({...record,value:501}))
  await p.flush()
  assert.deepEqual(ack[0],[1,128,3149,128,3149*256])
  assert.deepEqual(ack.at(-1).slice(2),[0,3277,0])
  const s=p.stats()
  assert.equal(s.reserveRejected,s.reserveSlotAvailable+s.reserveBothInFlight)
  assert.equal(s.priorityConfirmed,1);assert.equal(s.lost+s.capacityRejected+s.byteRejected,0)
  assert(s.detailOmitted>0)
  assert(p.tryRecord(record));await p.flush()
  const {windows}=await p.snapshot({view:'windows'})
  assert.equal(windows.length,4)
  for(const row of [...windows,...(await p.snapshot()).series]){
    assert.equal(row.count,3278);assert.equal(row.sum,3277*3+501)
  }
  console.log(JSON.stringify({beforeDispatch:3276,afterDispatch:sent.pending,queued:sent.pending-256,firstAck:ack[0],reserveBothInFlight:s.reserveBothInFlight,reserveSlotAvailable:s.reserveSlotAvailable,confirmed:s.confirmed,omitted:s.detailOmitted,windowCount:windows.length}))
}finally{await p.close()}

// Disk must receive only batch deltas, including when ordinary writes are skipped.
let initialBytes
for(const pressure of [0,97]){
  const disk=createPipeline({storage:'temporary',batchSize:128,...(pressure?{diskBytes:Math.ceil(initialBytes/.97)}:{})})
  try{
    for(const value of [2,3]){
      assert(disk.tryRecord({...record,value}));assert(disk.tryRecord({...record,value:501}))
      if(!pressure){await disk.flush();initialBytes??=disk.stats().diskBytes;assert(initialBytes>0)}
    }
    const page=await disk.snapshot({view:'windows'})
    assert.equal(page.stats.storage,'temporary');assert.equal(page.stats.memoryProcessed,4)
    if(pressure)assert.equal(page.stats.pressure,'stop-normal')
    assert.equal(page.stats.committedInputs,pressure?2:4);assert.equal(page.windows.length,4)
    for(const row of page.windows){assert.equal(row.count,pressure?2:4);assert.equal(row.sum,pressure?1002:1007)}
  }finally{await disk.close()}
}
