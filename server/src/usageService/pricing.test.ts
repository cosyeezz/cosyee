import {test} from 'vitest'
import assert from 'node:assert/strict'
import { BUILTIN_PRICES, requestCost, costTotal } from '../../../shared/src/pricing.ts'
import { price, createPricer } from './pricing.ts'

test('内置价格、精度与舍入', async () => {
  const r=(value:any)=>({value,quality:'reported' as const})
  function event(model:any,input=17,read=5,write=3,output=9):any {
    return {source:'pi',grain:'request' as const,occurredAt:123,execution:{model},actual:{amount:'8',currency:'EUR'},
      measures:{ordinary:r(input),read:r(read),input:r(input+read+write),write:r(write),write1h:r(Math.min(1,write)),output:r(output),reasoning:r(4)}}
  }
  let cases=0,maxDiff=0,floatTies=0
  for(const m of BUILTIN_PRICES.models) {
    for(const input of m.long?[m.long.threshold-8,m.long.threshold-7]:[17]) {
      for(const fast of [false,true]) for(const usGeo of [false,true]) {
        const e=event(m.id,input)
        if(fast)e.execution.tier='fast'
        if(usGeo)e.execution.region='us'
        const bill=price(e)
        const expected=costTotal(requestCost(BUILTIN_PRICES,{model:m.id,input,create:3,create1h:1,read:5,output:9,fast,usGeo})!)
        assert.equal(bill.estimate!.currency,'USD')
        assert.equal(bill.lines.length,6)
        if(bill.estimate!.amount!==expected.toFixed(9)) floatTies++
        assert(Math.abs(Number(bill.estimate!.amount)-expected)<=0.5e-9+1e-14,m.id)
        assert.equal(bill.estimate!.amount,(Math.round((expected+Number.EPSILON*Math.max(1,expected)*2)*1e9)/1e9).toFixed(9),m.id)
        maxDiff=Math.max(maxDiff,Math.abs(Number(bill.estimate!.amount)-expected))
        cases++
      }
    }
  }
  const e=event('claude-opus-5-5[1m]')
  e.execution.tier='fast';e.execution.region='us'
  assert.equal(price(e).estimate!.amount,'0.000587400') // (17*8+5*.4+2*10+16+9*40)*1.1
  assert.deepEqual(e.actual,{amount:'8',currency:'EUR'})
  assert.equal(price(event('unknown')).estimate,null)
  assert.equal(price({...e,grain:'turn' as const}).estimate,null)
  assert.equal(price({...e,measures:{}}).estimate,null)
  assert.equal(price({...e,measures:{...e.measures,write1h:r(10)}}).estimate,null)
  delete e.measures.write1h
  assert(price(e).warnings.includes('ttl-unknown-assumed-5m'))
  const base={id:'synthetic',label:'test',input:0.0005,write5m:0,write1h:0,read:0,output:0}
  const old={version:'old',from:100,until:124,models:[base]}
  const next={version:'new',from:124,until:200,models:[{...base,input:1}]}
  const historical=createPricer([next,old])
  base.input=70
  const sample=event('synthetic',1,0,0,0)
  assert.equal(historical(sample).estimate!.amount,'0.000000001')
  assert.equal(historical({...sample,occurredAt:124}).estimate!.amount,'0.000001000')
  assert.equal(historical({...sample,occurredAt:200}).estimate,null)
  assert.equal(historical({...sample,occurredAt:99}).estimate,null)
  assert.throws(()=>createPricer([old,{...next,from:123}]))
  assert.throws(()=>createPricer([old,{...next,version:'old'}]))
})
