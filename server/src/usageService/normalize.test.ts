import {test} from 'vitest'
import assert from 'node:assert/strict'
import { normalize, clock, performanceOf } from './normalize.ts'
import { price } from './pricing.ts'

test('各来源归一、归属和时钟', async () => {
  const execution={machine:'m',node:'n',engine:'cli',account:'a',accountType:'test',purpose:'delegate',session:'main',turn:'current',model:'gpt-5.5'}
  const meta={execution,eventId:'e',requestId:'r',logicalId:'l',attempt:1,revision:1,occurredAt:123,status:'success' as const}
  const n=(source:string,frame:any,more:any={})=>normalize({...meta,source,...more},frame)!
  const v=(e:any,...keys:any[])=>keys.map(k=>e.measures[k].value)
  const claude={message:{model:'claude-opus-5-5',content:'SECRET',usage:{input_tokens:10,cache_read_input_tokens:6,cache_creation_input_tokens:3,cache_creation:{ephemeral_1h_input_tokens:1},output_tokens:10,reasoning_tokens:7,secret:123456,speed:'fast',inference_geo:'us'}}}
  const child=n('claude',{...claude,parent_tool_use_id:'tool'},{verifiedSession:'child',provider:{namespace:'claude',key:'req'}})
  assert.equal(child.execution.session,'child');assert.equal(child.execution.relatedSession,'main')
  assert.deepEqual(v(child,'input','ordinary','miss','write5m','write1h','reasoning'),[19,10,13,2,1,7])
  assert.equal(child.measures.input!.quality,'derived');assert.equal(child.identity,'provider')
  assert.equal(child.execution.tier,'fast');assert.equal(child.execution.region,'us')
  assert(!/secret|123456/i.test(JSON.stringify(child)))
  assert.equal(n('claude',{...claude,parent_tool_use_id:'x'}).execution.session,undefined)
  const diff=n('claude-difference',{total:{inputTokens:23,outputTokens:6},recorded:{ordinary:7,output:8}})
  assert.deepEqual(v(diff,'ordinary','output'),[16,null]);assert.equal(diff.grain,'reconciliation');assert.equal(price(diff).estimate,null)
  const last={inputTokens:12,cachedInputTokens:4,outputTokens:6,reasoningOutputTokens:3}
  const codex={tokenUsage:{last,total:{inputTokens:999,totalTokens:1000}}}
  const late=n('codex',codex,{late:true,originalTurn:'prior',revision:2,eventId:'e2'})
  assert.equal(late.execution.turn,'prior');assert.equal(late.raw['total.inputTokens'],999)
  assert.deepEqual(v(late,'input','ordinary','read','output','write'),[12,8,4,6,null])
  assert.equal(price(late).estimate!.amount,'0.000222000')
  assert.equal(n('codex',codex,{late:true}).grain,'reconciliation')
  assert.equal(n('codex',{total:{inputTokens:5}}).grain,'reconciliation')
  assert.equal(n('codex',{last:{...last,cachedInputTokens:30}}).grain,'reconciliation')
  const pi={type:'message_end',message:{role:'assistant',usage:{input:3,cacheRead:5,cacheWrite:7,output:9,reasoning:2}}}
  assert.equal(n('pi',{...pi,type:'message_start'}),null)
  assert.deepEqual(v(n('pi',pi),'input','output','reasoning'),[15,9,2])
  const agy=n('agy',{usage:{inputTokens:4,cachedReadTokens:8,cachedWriteTokens:1,outputTokens:10,thoughtTokens:7}})
  assert.equal(agy.grain,'turn');assert.deepEqual(v(agy,'input','output'),[13,10])
  assert.equal(n('agy-allocation',{output:2}).measures.output!.quality,'allocated')
  const cb=n('codebuddy',{_meta:{'codebuddy.ai/messageId':'mid',usage:{prompt_tokens:20,prompt_tokens_details:{cached_tokens:8,audio_tokens:3},prompt_cache_write_tokens:0,completion_tokens:4,credit:0,original_credit:5}}})
  assert.deepEqual(v(cb,'input','ordinary','audioIn','credits'),[20,12,3,0]);assert.equal(cb.grain,'request')
  assert.equal(n('codebuddy',{cost:{amount:0.02}}).grain,'reconciliation')
  assert.equal(n('dsh',{used:88}).grain,'reconciliation')
  const log=n('dsh',{type:'assistant/message',data:{message:{id:'m',source:{model:'deepseek-flash'}},usage:{inputTokens:2,cacheReadTokens:4,outputTokens:1}}})
  assert.equal(log.execution.model,'deepseek-flash');assert.equal(log.measures.write!.quality,'unknown')
  assert.deepEqual(v(n('dsh',{usage:{inputTokens:4,cacheReadTokens:5,cacheWriteTokens:1,outputTokens:2}}),'input','output'),[10,2])
  const kiro=n('kirocli',{_meta:{kiro:{kind:'turn_completion',promptTurnSummaries:[{usage:.1},{unit:'credits',usage:.2},{unit:'usd',usage:5}]}}})
  assert.deepEqual(v(kiro,'credits','input'),[.3,null]);assert.equal(kiro.grain,'turn')
  for(const purpose of ['translation','title','keywords','mail','decision']) {
    const result=n(purpose==='decision'?'decision':'auxiliary',{answers:[1,2],usage:{total_input_tokens:6,total_output_tokens:3}},{execution:{...execution,purpose}})
    assert.deepEqual(v(result,'input','ordinary','output'),[6,null,3]);assert.equal(result.execution.session,undefined);assert.equal(result.execution.relatedSession,'main')
  }
  assert.equal(n('bm25',{}),null);assert.equal(n('tool',{}),null)
  assert.equal(n('legacy-delegate',{input:8}).grain,'reconciliation')
  assert.equal(n('legacy-delegate',{input:8},{verifiedSession:'child'}).execution.session,'child')
  const c=clock('host','request')
  c.mark('queued',0);c.mark('sent',5);c.mark('token',6);c.chunk(7,'text',' ');c.chunk(8,'text','child',false)
  c.chunk(10,'thinking','SECRET');c.chunk(12,'text','a');c.chunk(30,'text','b');c.mark('end',40)
  assert.deepEqual(performanceOf(c.snapshot(),2),{totalMs:40,firstTextMs:7,providerTokenMs:null,maxGapMs:18,observedTokensPerSecond:100})
  assert(!JSON.stringify(c.snapshot()).includes('SECRET'))
  c.mark('received',41)
  const perf=performanceOf(c.snapshot(),2,{committed:42,visible:49})
  assert.equal(perf.receiveToCommitMs,1);assert.equal(perf.commitToVisibleMs,7)
  for(const scope of ['tool','turn'] as const) {
    const p=clock('provider',scope);p.mark('sent',2);p.mark('token',10)
    assert.equal(performanceOf(p.snapshot()).providerTokenMs,8);assert.equal(p.snapshot().scope,scope)
  }
})
