import assert from 'node:assert/strict'
import {createTrace,linkTrace} from './trace-fixture.mjs'
assert(globalThis.observationGuard && process.permission)
for(const n of [0,1025,1.5])assert.throws(()=>createTrace(n),RangeError)
const t=createTrace(2)
t.size=t.timing.size=2
for(let id=0;id<2;id++){
  const slot=t.slots[id]
  Object.assign(slot,{start:1,scanStart:2,scanEnd:3,end:12,tickCount:2,used:6})
  slot.ticks.set([4,9]);slot.ordinals.set([id+1,3,4,id+3,9,10])
  t.timing.data.set([7+id,2,11,12,19,13,14,15,16,17],10*id)
}
const linked=linkTrace(t)
assert.equal(linked.unmapped+linked.invalid,0)
for(const r of linked.requests){
  assert.deepEqual(r.batches,[7,8]);assert.equal(r.first,9)
  assert.deepEqual(r.ticks,[[4,9]])
}
t.timing.data[14]=0
assert.equal(linkTrace(t).invalid,1)
assert.equal(linked.timing.batches[1].ack,19)
t.timing.data[14]=19;t.timing.data[10]=10
assert.equal(linkTrace(t).invalid,1)
t.timing.size=1
assert.equal(linkTrace(t).unmapped,2)
t.timing.omitted=1;t.omitted=2
assert.equal(linkTrace(t).timing.omitted,1);assert.equal(linkTrace(t).omitted,2)
assert.equal(createTrace(1,true).slots[0].ordinals.length,81*3)
console.log('synthetic trace buffers: FIFO, gaps, missing ACK, bounds and omissions passed')
