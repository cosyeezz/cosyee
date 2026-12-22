import {test} from 'vitest'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {Store,Metrics} from '../storage/v1/index.ts'
import {collection,Collector} from './collect.fixture.ts'
import {Queries} from './query.ts'
import {read} from './ledger.ts'
import {usageDirectory} from './directory.fixture.ts'

test('合成帧归一、身份、计价、修订与投递重试', async ({onTestFinished}) => {
  const root = usageDirectory(onTestFinished)
  const stores:Store[]=[]
  async function open(name:string){
    const db=new Store(new Metrics());stores.push(db)
    await db.open(join(root,name+'.db'),1)
    return db
  }
  const db={hot:await open('hot'),summary:await open('summary'),cold:open}
  const {ledger,collector:c}=collection(db,24)
  const q=new Queries(ledger,async()=>({revision:'one',allows:x=>x.machine==='m'&&x.account==='a',export:true,monitor:true}))
  const execution={machine:'m',node:'n',account:'a',accountType:'synthetic',engine:'cli',session:'parent',turn:'t1',purpose:'main',model:'gpt-5.5'}
  const time=Date.now()
  const start=(source:string,more:any={})=>({source,execution,logicalId:source,attempt:1,occurredAt:time,...more})
  const step=(sequence=1,extra={})=>({sequence,status:'success' as const,...extra})
  const push=async(id:string,frame:any,update=step())=>assert.equal(await c.push(id,frame,update),'committed')
  async function settle(){
    for(let i=0;i<150;i++){
      const h=await q.snapshot();assert('dead' in h);assert.equal(h.dead,0)
      if(!h.backlog)return
      if(!h.queuePending)await ledger.flush()
      await wait(10)
    }
    throw Error('not visible')
  }
  try{
    await ledger.start()
    assert.throws(()=>collection(db),/sender/)
    for(const id of ['','a/b','a:b','x'.repeat(129),'bad id'])assert.throws(()=>c.begin(start('pi',{requestId:id})),/requestId/)
    assert.throws(()=>c.begin(start('pi',{prompt:'SECRET'})),/metadata/)
    for(const source of ['bm25','tool'])assert.equal(c.begin(start(source)),null)
    const provider={namespace:'tenant.claude',key:'upstream1'}
    const main=start('claude',{requestId:'main_1-A',provider,execution:{...execution,configuredModel:'claude-opus-5-5[1m]'}})
    const id=c.begin(main)!,alias={namespace:'tenant.message',key:'msg'}
    assert.equal(c.begin(main),id);assert.equal(id,'main_1-A')
    c.alias(id,alias);c.alias(id,alias);assert.equal(c.resolve(alias),id)
    assert.throws(()=>c.begin({...main,requestId:'copy'}),/conflict/)
    const first={event:{type:'message_start',message:{model:'claude-opus-5-5[1m]',content:'SECRET',usage:{input_tokens:10,cache_read_input_tokens:0,cache_creation_input_tokens:0,output_tokens:1}}}}
    await push(id,first,step(1,{status:'sent'}))
    const delta=(output_tokens:number)=>({event:{type:'message_delta',usage:{output_tokens},text:'SECRET'}})
    await push(c.resolve(alias)!,delta(30),step(2))
    await settle()
    const before=(await q.summary({})).total
    assert.equal(before.count,'1');assert.equal(before.output,'30');assert.equal(before['estimate:USD'],'640000')
    const prior=await q.detail(id)
    assert.equal(prior!.event.execution.model,'claude-opus-5-5[1m]')
    assert.equal(prior!.event.execution.configuredModel,'claude-opus-5-5[1m]')
    for(const patch of [{account:'a[1m]'},{model:'x[2m]'},{model:'x[1m]suffix'},{configuredModel:'sk-secret[1m]'}]){
     assert.equal(await ledger.submit({...prior!.event,execution:{...prior!.event.execution,...patch}}),'rejected')
    }
    assert.equal(await q.detail(alias.key),null)
    await push(id,delta(3),step(3,{late:true}))
    assert.equal(await c.push(id,delta(3),step(3,{late:true})),'duplicate')
    assert.equal(await c.push(id,delta(5),step(3)),'conflict')
    assert.equal(await c.push(id,delta(30),step(2)),'duplicate')
    await settle()
    const after=(await q.summary({})).total,detail=await q.detail(id)
    assert.equal(after.count,'1');assert.equal(after.output,'3');assert.equal(after['estimate:USD'],'100000')
    assert.notEqual(detail!.event.eventId,prior!.event.eventId);assert.equal(detail!.event.requestId,id)
    assert.equal(detail!.event.measures.input!.value,10);assert.equal(detail!.price.estimate!.amount,'0.000100000')
    const attempt=c.begin(start('claude',{attempt:2}))!
    assert.match(attempt,/^[A-Za-z0-9_-]{1,128}$/);assert.notEqual(attempt,id)
    assert.throws(()=>c.alias(attempt,alias),/conflict/)
    await push(attempt,{usage:{output_tokens:2}},step(1,{status:'failed',errorCode:'TIMEOUT'}))
    const codex=c.begin(start('codex'))!
    assert.equal(await c.push(codex,{total:{inputTokens:1000}},step()),'ignored')
    await push(codex,{tokenUsage:{last:{inputTokens:10,cachedInputTokens:2,outputTokens:4},total:{inputTokens:140}}},step(2,{late:true}))
    const pi=c.begin(start('pi',{delegated:true,verifiedSession:'child',execution:{...execution,parent:'parent',purpose:'delegate',task:'task'}}))!
    await push(pi,{type:'message_end',message:{role:'assistant',content:'SECRET',usage:{input:2,cacheRead:0,cacheWrite:0,output:5}}})
    const agy=c.begin(start('agy'))!
    assert.equal(await c.push(agy,{used:77},step()),'ignored')
    await push(agy,{usage:{inputTokens:3,outputTokens:400}},step(2))
    const cb=c.begin(start('codebuddy'))!
    await push(cb,{_meta:{'codebuddy.ai/messageId':'mid',usage:{prompt_tokens:9,prompt_cache_hit_tokens:3,prompt_cache_write_tokens:0,completion_tokens:1,credit:.25}}})
    const dsh=c.begin(start('dsh',{execution:{...execution,model:'no-price'}}))!
    assert.equal(await c.push(dsh,{used:80},step()),'ignored')
    await push(dsh,{type:'assistant/message',data:{message:{id:'m1'},usage:{inputTokens:5,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:3}}},step(2))
    const kiro=c.begin(start('kirocli'))!
    await push(kiro,{_meta:{kiro:{kind:'turn_completion',promptTurnSummaries:[{usage:.75}]}}})
    const legacy=c.begin(start('legacy-delegate'))!
    await push(legacy,{input:10,output:200})
    const decision=c.begin(start('decision'))!
    await push(decision,{answers:['SECRET','SECRET'],usage:{input_tokens:10,output_tokens:2}})
    const aux=c.begin(start('auxiliary',{execution:{...execution,purpose:'translation',tool:'translate'}}))!
    await push(aux,{usage:{input:1,output:1}})
    await settle()
    for(const key of [legacy,decision,aux])assert.equal((await q.detail(key))!.event.execution.session,undefined)
    assert.equal((await q.detail(pi))!.event.execution.session,'child')
    assert.equal((await q.detail(codex))!.event.execution.turn,'t1')
    assert.equal((await q.detail(kiro))!.event.grain,'turn')
    assert.equal((await q.detail(dsh))!.price.estimate,null)
    assert((await q.detail(dsh))!.price.warnings.includes('missing-model-price'))
    const summary=await q.summary({}),family=await q.summary({session:'parent',descendants:true})
    assert.equal(summary.total.count,'8');assert.equal(summary.total.output,'21');assert.equal(summary.total.retry,'1')
    assert.equal(summary.total.credits,'250000');assert.equal(summary.total.missingEstimate,'4')
    assert.equal(family.children,1);assert.equal(family.own.count,'5');assert.equal(family.total.count,'6')
    assert.equal((await read(db.hot,"SELECT count(*) n FROM detail WHERE body LIKE '%SECRET%'"))[0].n,0)
    assert.equal(c.release(id),true);assert.equal(c.resolve(alias),undefined)
    assert.equal(await c.push(id,delta(99),step(4)),'rejected')
    c.close()
    // Lost replies around a real SQLite admission. The only sender retries the exact event.
    const sent:any[]=[];let receipts=0
    const sink:import('./v1.ts').UsageSink={async submit(e:any){sent.push(e);if(sent.length===1)return 'overloaded';if(sent.length===2)return 'unknown';await ledger.submit(e);throw Error('reply lost')},
      async receipt(key:string){receipts++;return ledger.receipt(key)}}
    const retry=new Collector(sink,1),rid=retry.begin(start('auxiliary',{logicalId:'delivery'}))!
    assert.throws(()=>new Collector(sink),/sender/)
    assert.throws(()=>retry.begin(start('pi')),/overloaded/)
    assert.equal(await retry.push(rid,{usage:{output:7}},step()),'overloaded')
    assert.equal(retry.release(rid),false);assert.throws(()=>retry.close(),/pending/)
    assert.equal(await retry.retry(rid),'unknown')
    assert.deepEqual(await Promise.all([retry.retry(rid),retry.retry(rid)]),['committed','committed'])
    assert.equal(sent.length,3);assert.deepEqual(sent[0],sent[2]);assert.equal(receipts,3)
    retry.close();await settle()
    const final=(await q.summary({})).total
    assert.equal(final.count,'9');assert.equal(final.output,'28');assert.equal((await q.snapshot()).coverage,'complete')

  }finally{await ledger.stop();for(const store of stores)await store.close()}
}, 30000)
