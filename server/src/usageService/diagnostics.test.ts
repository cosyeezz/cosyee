import {test} from 'vitest'
import assert from 'node:assert/strict'
import {setTimeout as wait} from 'node:timers/promises'
import {Maintenance} from './partitions.ts'

test('维护切片诊断与观察回调', async () => {
  for(const enabled of [false,true,true,false]){
   const slices:any[]=[],observed=[]
   const maintenance=new Maintenance(async(size,trace)=>{
    assert.equal(!!trace,enabled);assert.equal(size,4)
    observed.push(performance.now())
    if(trace)trace.sample.due=9
    const work=async()=>{await wait(16);if(observed.length===2)throw Error('injected')}
    if(trace)await trace.time('verify',work);else await work()
    if(observed.length===3){trace?.skip('pending',2);return 0}
    return 4
   },{batch:4,idleMs:100,onSlice:enabled?s=>{slices.push(s);throw Error('observer injection')}:undefined})
   maintenance.start()
   try{const start=performance.now();while(observed.length<4){assert(performance.now()-start<10000);await wait(10)}}finally{await maintenance.stop()}
   assert.equal(slices.length,enabled?4:0);assert.equal(maintenance.failure,undefined)
   if(enabled){
    assert.equal(new Set(slices.map(s=>s.id)).size,4)
    for(const [i,s] of slices.entries()){
     assert.equal(s.id.split(':')[1],String(i+1));assert.equal(s.planned,s.scheduled+s.delay);assert.equal(s.late,s.actual-s.planned)
     assert.equal(s.due,9);assert.equal(s.limit,4);assert(s.elapsed>=s.stages.verify.ms);assert.equal(s.stages.verify.calls,1)
     if(i)assert.equal(s.delay,slices[i-1].nextDelay)
     assert.equal(s.wakeInterval,i?s.actual-slices[i-1].actual:null)
     assert.equal(s.throttle,['duty-cycle','backoff','idle','duty-cycle'][i])
    }
    assert.equal(slices[1].failed,true);assert.equal(slices[1].stages.verify.failures,1);assert.equal(slices[1].nextDelay,2*slices[0].nextDelay)
    assert.equal(slices[2].skipped.pending,2);assert.equal(slices[2].nextDelay,100);assert.equal(slices[3].processed,4)
   }

  }
})
