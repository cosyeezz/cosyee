import {test} from 'vitest'
import assert from 'node:assert/strict'
import {mockSink,noop} from './v1.ts'
import {mockSummary} from './summary.ts'

test('受理与汇总契约', async () => {
  const event:any={v:1 as const,eventId:'event1',logicalId:'call1',attempt:1,revision:1,requestId:'request1',source:'pi',identity:'local' as const,grain:'request' as const,occurredAt:1700000000000,execution:{machine:'m',node:'n',account:'a',accountType:'pi',engine:'pi',purpose:'delegate',session:'child',parent:'main',task:'task1'},status:'success' as const,raw:{output:3},normalizer:'pi1',measures:{output:{value:3,quality:'estimated'}}}
  const sink=mockSink()
  assert.equal(await noop.submit(event),'disabled')
  assert.equal(await sink.receipt(event.eventId),'unknown')
  assert.equal(await sink.submit(event),'committed')
  assert.equal(await sink.submit(Object.fromEntries(Object.entries(event).reverse()) as typeof event),'duplicate')
  assert.equal(await sink.submit({...event,status:'failed'}),'conflict')
  assert.equal(await sink.submit({...event,eventId:'event2',revision:2,raw:{output:2},measures:{output:{value:2,quality:'reported' as const}}}),'committed')
  assert.equal(await sink.receipt(event.eventId),'committed')
  const provider={...event,identity:'provider' as const,provider:{namespace:'api:account',key:'msg1'},eventId:'p1'}
  assert.equal(await sink.submit({...provider,provider:undefined}),'rejected')
  assert.equal(await sink.submit(provider),'committed')
  assert.equal(await sink.submit({...provider,eventId:'p2'}),'duplicate')
  assert.equal(await sink.submit({...provider,eventId:'p3',raw:{output:5}}),'conflict')
  assert.equal(await sink.submit({...provider,eventId:'p4',source:'collector',requestId:'alias'}),'duplicate')
  assert.equal(await sink.submit({...event,eventId:'late'}),'duplicate')
  const price={version:'test',formula:'flat',lines:[],warnings:[],estimate:{currency:'USD',amount:'0.001'}}
  const summary=await mockSummary([provider,{...provider,eventId:'alias'},...['turn','reconciliation'].map(grain=>({...provider,grain,eventId:grain}))].map(event=>({event,price}))).summary({session:'main',descendants:true})
  assert.equal(summary.total.count,'1');assert.equal(summary.total['estimate:USD'],'1000000');assert.equal(summary.children,1);assert.equal(summary.own.count,undefined)
})
