import { it } from 'vitest'
import type { Observation } from '../../../shared/src/observability/v1/index.ts'
import assert from 'node:assert/strict'
import {createPipeline} from './pipeline.ts'

it('双在途预留', async () => {
  const at=Date.now(), record:Observation={kind:'metric',name:'experience.gap',value:3,at}
  const turn=()=>new Promise<void>(resolve=>setImmediate(resolve))
  const ack:number[][]=[]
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
    assert.deepEqual(ack.at(-1)!.slice(2),[0,3277,0])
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
  }finally{await p.close()}
})
