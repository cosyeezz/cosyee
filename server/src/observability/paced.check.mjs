import assert from 'node:assert/strict'
import {setTimeout as sleep} from 'node:timers/promises'
import {createObservability} from './service.ts'
assert(globalThis.observationGuard)
const N=125
// Four concurrent streams, 20 chunks/s each. Keep user code, pacing and probes identical.
for(let pair=0;pair<5;pair++){
  for(const enabled of pair%2?[true,false]:[false,true]){
    const startRss=process.memoryUsage.rss()
    const service=enabled?createObservability({scope:{account:'test',node:'test',session:'test'},
      services:['Web'],auto:true,resolve:()=>({subject:'test',account:'test',node:'test',session:'test',expiresAt:Date.now()+60000,purposes:['query'],revoked:false})}):null
    async function measure(count){
      const cost=[]
      for(let i=0;i<count;i++){
        await sleep(50)
        const at=Date.now(), start=performance.now()
        for(let stream=0;stream<4;stream++){
          const tag='s'+stream
          if(service)service.sink.tryRecord({kind:'metric',name:'experience.gap',value:50,at,ids:{operationId:tag}})
        }
        cost.push(performance.now()-start)
      }
      return cost.sort((a,b)=>a-b)
    }
    try{
      await measure(24)
      if(service)await service.overview({subject:'test',account:'test',node:'test',session:'test'})
      const started=performance.now(), cpu=process.cpuUsage()
      const cost=await measure(N)
      if(service)await service.overview({subject:'test',account:'test',node:'test',session:'test'})
      const used=process.cpuUsage(cpu), wallMs=performance.now()-started
      const stats=service?.stats()
      console.log(JSON.stringify({pair,enabled,wallMs,corePct:(used.user+used.system)/10/wallMs,
        growthMiB:(process.memoryUsage.rss()-startRss)/1048576,p95Ms:cost[Math.ceil(N*.95)-1],n:N*4,dropped:stats?.dropped}))
      assert.equal(stats?.dropped??0,0)
    } finally { await service?.close() }
  }
}