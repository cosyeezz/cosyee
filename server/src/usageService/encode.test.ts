import {expect,it} from 'vitest'
import {encode} from './encode.ts'
import {valid} from './ledger.ts'
import {authority,canonical,content,requestKey,type UsageEvent} from './v1.ts'

// 固定种子，失败可复现。
function random(seed:number){
 return ()=>{seed=seed+0x6d2b79f5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296}
}
const oddIds=['a','sk-x','SK-1','Bearer1','bear','a b','x"y','é','','a.b:c/d@e+f-g','x'.repeat(161),1,null,undefined]
const oddNumbers=[-1,NaN,Infinity,1.5,-0,1e21,'1',null]
const actuals=[{amount:'1.25',currency:'USD'},{amount:'x',currency:'USD'},{currency:'CNY',amount:'0'},{amount:'1',currency:'usd'},null,{amount:'1',currency:'USD',z:1}]

function sample(next:()=>number):UsageEvent{
 const pick=(a:readonly any[])=>a[next()*a.length|0],chance=(p:number)=>next()<p
 const id=()=>chance(.02)?pick(oddIds):'i'+(next()*1e6|0),num=()=>chance(.03)?pick(oddNumbers):next()*1e6|0
 const e:any={v:1,eventId:id(),requestId:id(),logicalId:id(),attempt:1,revision:2,occurredAt:1.7e12,source:id(),identity:pick(['local','provider']),
  grain:'request',execution:{machine:id(),node:id(),engine:id(),account:id(),accountType:id(),purpose:'main'},status:'success',raw:{},measures:{},normalizer:id()}
 if(chance(.5))e.execution.session=id()
 if(chance(.3))e.execution.model=pick(['claude-x[1m]','gpt 5','m/x:1','模型'])
 if(chance(.2))e.execution.task=id()
 if(chance(.2))e.execution.agent=pick(['审查 员','code-reviewer','sk-x','换\n行','',1,'a (b) [c]'])
 if(e.identity==='provider')e.provider={namespace:id(),key:id()}
 for(const k of ['input','output','read'])if(chance(.5))
  e.measures[k]=chance(.1)?{value:null,quality:'unknown'}:{value:num(),quality:pick(['reported','derived']),...(chance(.2)?{rule:id()}:{})}
 if(chance(.5))e.raw.out=num()
 if(chance(.2))e.errorCode=id()
 if(chance(.02))e.extra=1
 if(chance(.3))e.actual=pick(actuals)
 if(chance(.3))e.timings=Array.from({length:next()*3|0},()=>({scope:pick(['request','tool','turn']),at:pick(['host','ui','provider','nope']),
  ms:{sent:num(),end:num(),...(chance(.1)?{bad:1}:{}),queued:undefined}}))
 return e
}

it('快速编码与通用路径逐字一致，非法输入一律不收',()=>{
 const next=random(20261222)
 let fast=0
 for(let i=0;i<5000;i++){
  const e=sample(next),r=encode(e)
  if(!r)continue
  fast++
  const p=JSON.parse(JSON.stringify(e)) as UsageEvent
  expect(valid(p),JSON.stringify(e)).toBe(true)
  expect(r).toEqual({body:canonical(p),fingerprint:content(p),request:requestKey(p),owner:authority(p)})
 }
 // 两条分支都要覆盖到。
 expect(fast).toBeGreaterThan(1000)
 expect(fast).toBeLessThan(4000)
})
