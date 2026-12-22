import { it } from 'vitest'
import type { Observation } from '../../../shared/src/observability/v1/index.ts'
import assert from 'node:assert/strict'
import {createPipeline} from './pipeline.ts'
import {pack,unpack} from './transport.ts'

it('传输和确认顺序', async () => {
  const at=Date.now(),metric:Observation={kind:'metric',name:'experience.gap',at,value:1}
  const rows:Observation[]=Array.from({length:512},(_,i)=>({...metric,at:at-i,value:i/7,name:i%2?'experience.firstBody':'experience.gap'}))
  rows[1].value=-0;rows[3].labels={};rows[4].ids={traceId:'a'};rows[5].status='failed';rows[8].source='local';rows[10].unit='ms'
  const block=pack(rows)
  assert(block)
  assert.equal(block.rest.length,5)
  assert.deepEqual(unpack(structuredClone(block,{transfer:[block.values.buffer]})),rows)
  assert.equal(block.values.byteLength,0)
  assert.equal(pack(rows.slice(3,6)),undefined)
  for(const adaptiveMemory of [false,true]){
    let received:number[]=[],sizes:number[]=[]
    const p=createPipeline({batchSize:128,adaptiveMemory,onBatch:items=>{received.push(...items.map(x=>x.value!));sizes.push(items.length)}})
    try{
      assert(p.tryRecord(metric));await p.flush();received=[];sizes=[]
      for(let i=0;i<1024;i++)assert(p.tryRecord({...metric,value:i/4,at:at-(i%2)*10000}))
      await p.flush()
      assert.deepEqual(sizes,adaptiveMemory?[512,512]:Array(8).fill(128))
      assert.deepEqual(received,Array.from({length:1024},(_,i)=>i/4))
      const data=await p.snapshot({view:'windows'})
      for(const tier of new Set(data.windows.map(w=>w.windowMs))){
        const matches=data.windows.filter(w=>w.windowMs===tier)
        assert.equal(matches.reduce((n,w)=>n+w.count,0),1025)
        assert.equal(matches.reduce((n,w)=>n+w.sum,0),1+1023*1024/8)
      }
      assert.equal(new Set(data.windows.map(w=>w.windowMs)).size,4)
      assert.equal(data.stats.confirmed,1025);assert.equal(data.stats.pending,0)
    }finally{await p.close()}
  }
})
