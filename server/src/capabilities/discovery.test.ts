import { expect, it } from 'vitest';
import { discover, discoverySummary, KeywordCache, type SearchEntry } from './discovery.js';

const row:SearchEntry={id:'mail',kind:'tool',name:'mail.search',description:'搜索电子邮件和附件',keywords:['合同','发件人'],
  category:'邮件',mode:'deferred',use:'call',version:'one'};
const file:SearchEntry={...row,id:'office',kind:'skill',category:'办公',name:'offices',description:'处理电子表格、幻灯片和 PDF',keywords:['Excel','xlsx']};
const rows:SearchEntry[]=[row,file,{...row,id:'manual',name:'personal',mode:'manual'},{...row,id:'off',name:'secrets',mode:'disabled'}];
const allowed=()=>true;
it('matches Chinese tokens, multiple intents and synonyms locally without exposing private entries',async()=>{
  const found=await discover(rows,'把信箱里的合同整理为 Excel',{allowed});
  expect(found.method).toBe('bm25');
  expect(found.hits.map(h=>h.id).sort()).toEqual(['mail','office']);
  expect((await discover(rows,'xlsx',{allowed,type:'tool'})).hits).toEqual([]);
  expect((await discover(rows,'火星深层岩浆',{allowed})).hits).toEqual([]);
  expect((await discover(rows,'查邮件',{allowed:()=>false})).hits).toEqual([]);
  expect((await discover(rows,'Excel',{allowed,type:'skill'})).hits.map(h=>h.id)).toEqual(['office']);
});
it('uses multi-label categories before candidates, not a pre-truncated BM25 list',async()=>{
  const requests:any[]=[];
  const source=[...rows,...Array.from({length:70},(_,i)=>({...row,id:'x'+i,category:'其它',name:'unrelated'+i}))];
  const res=await discover(source,'完全没有词面联系',{allowed,decide:async (business,input)=>{
    requests.push([business,input]);
    return {answers:input.questions.map(q=>({id:q.id,type:'binary' as const,value:!q.instructions.includes('其它'),probability:.98}))};
  }});
  expect(requests[0][0]).toBe('categories');
  expect(requests[0][1].questions).toHaveLength(3);
  expect(JSON.stringify(requests)).not.toMatch(/personal|secrets|unrelated/);
  expect(res.hits.map(x=>x.id).sort()).toEqual(['mail','office']);
  expect(res.method).toBe('decision');
});
it('falls back on missing answers, failure and timeout, rechecking the original permission set after await',async()=>{
  for(const state of [true,false]){
    let enabled=true;
    const result=await discover(rows,'查看邮件',{allowed:()=>enabled,decide:async()=>{enabled=state;return {answers:[]}}});
    expect(result.method).toBe('bm25');
    expect(result.hits.length).toBe(state?1:0);
  }
  const found=await discover(rows,'查找邮件',{allowed,decide:async()=>{throw Error('timeout')}});
  expect(found.hits.map(h=>h.id)).toEqual(['mail']);
});
it('summarizes only allowed metadata, excludes manual and disabled, keeps the full index independent',()=>{
  const all=[...rows,...Array.from({length:600},(_,i)=>({...row,id:'extra'+i,name:'huge'+i,category:'服务'+i,description:'not-a-schema'}))];
  for(const budget of [32,64,512]){
    const value=discoverySummary(all,budget);
    expect(value.estimatedTokens).toBeLessThanOrEqual(budget);
    expect(value.measuredTokens).toBeNull();
    expect(value.text).not.toMatch(/secrets|personal|not-a-schema/);
  }
  expect(all).toHaveLength(604);
});
it('coalesces generation, preserves user edits and does not regenerate for a script-only change',async()=>{
  const cache=new KeywordCache();let count=0;
  const sources={auxiliary:async()=>{count++;return ['合约','合同','合同']}};
  const x=await Promise.all([cache.get(row,sources),cache.get(row,sources)]);
  expect(x[0].values).toEqual(['合约','合同']);expect(count).toBe(1);
  await cache.get({...row,version:'other'},sources);
  expect(count).toBe(1);
  await cache.get({...row,description:'收信'},sources);expect(count).toBe(2);
  cache.override(row.id,['专用']);
  expect((await cache.get({...row,name:'new'},sources)).values).toEqual(['专用']);
  expect(count).toBe(2);
  cache.override(row.id,null);await cache.get(row,sources);expect(count).toBe(3);
});
it('falls back separately from online decisions, protects a manual override made while generating',async()=>{
  const cache=new KeywordCache();let late:(words:string[])=>void=()=>{};
  const pending=cache.get(row,{auxiliary:()=>new Promise(resolve=>{late=resolve})});
  await Promise.resolve();
  cache.override(row.id,['手动']);late(['自动']);
  expect((await pending).values).toEqual(['手动']);
  const recent=await cache.get(file,{auxiliary:async()=>{throw Error()},recent:async()=>['工作簿']});
  expect(recent.source).toBe('recent');
  expect((await cache.get({...file,id:'next'},{})).source).toBe('local');
});

it('groups 600 entries by category before provider without serializing omitted candidates',async()=>{
  const source=[...rows,...Array.from({length:598},(_,i)=>({
    ...row,id:'other'+i,provider:'server'+i,name:'previewOther'+i,category:'采购',keywords:['报价','预览'],
  }))];
  const requests:string[]=[];
  const result=await discover(source,'多个类别的请求',{allowed,decide:async(business,input)=>{
    requests.push(JSON.stringify(input));
    return {answers:input.questions.map(q=>({id:q.id,type:'binary',value:!q.instructions.includes('采购')}))};
  }});
  expect(result.method).toBe('decision');
  expect(requests).toHaveLength(2);
  expect(requests.join('')).not.toMatch(/secrets|personal|previewOther/);
  expect(result.hits.map(h=>h.id).sort()).toEqual(['mail','office']);
  const summary=discoverySummary(source,80);
  expect(summary.text).toContain('采购');
  expect(summary.text).toContain('办公');
  expect(summary.text).not.toMatch(/server\d+|personal|secrets/);
  expect(summary.estimatedTokens).toBeLessThanOrEqual(80);
});
it('rechecks ids and versions when reusing a local index and never builds one on a decision hit',async()=>{
  const {LocalRanking}=await import('./ranking.js');
  const previous=new LocalRanking([row]);
  expect((await discover([{...row,version:'two',name:'changed'}],'mail',{allowed,index:previous})).hits).toEqual([]);
  const current={...row,use:'current'};
  expect((await discover([current],'mail',{allowed,index:previous})).hits[0]?.use).toBe('current');
  let built=0;
  const res=await discover([current],'mail',{allowed,fallback:entries=>{built++;return new LocalRanking(entries)},
    decide:async(_biz,input)=>({answers:input.questions.map(q=>({id:q.id,type:'binary',value:true}))})});
  expect(res.hits.map(h=>h.id)).toEqual(['mail']);
  expect(built).toBe(0);
});

it('keeps a second intent ahead of repeated copies of the first for unrelated subjects',async()=>{
  const variants=['青岛','南京','广州','天津','成都','西安','重庆','合肥'];
  const timezones=variants.flatMap(city=>[
    {...row,category:'旅行',id:city+'天气',name:city+'天气预报',description:'查看'+city+'三日气温降水和天气预报',keywords:[]},
    {...row,category:'旅行',id:city+'交通',name:city+'交通信息',description:'获取'+city+'拥堵情况与路线',keywords:[]},
  ]);
  const result=await discover(timezones,'查一下广州三日气温降水和天气预报，再看交通',{allowed,limit:3});
  expect(result.hits.map(h=>h.id)).toEqual(expect.arrayContaining(['广州天气','广州交通']));
});

it('does not mistake a generic phrase from a description for a direct match',async()=>{
  const target={...row,description:'将文章发送到打印设备。',name:'打印资料',keywords:['文章','设备']};
  expect((await discover([target],'文章改写',{allowed})).hits).toEqual([]);
  expect((await discover([target],'打印资料',{allowed})).hits[0].id).toBe('mail');
});

it('spends the discovery budget on distinct actions across a category and keeps truncation out of the index',async()=>{
  const entries=[{...row,keywords:['id','只记','拿到','发送','发出','草稿','归档','预览','删除']},
    {...row,id:'lookup',name:'mail.find',keywords:['查找','检索','附件']}];
  const summary=discoverySummary(entries);
  expect(summary.text).not.toMatch(/\bid\b|拿到|只记/);
  expect(summary.text).toContain('发送');
  expect(summary.text).not.toContain('发出');
  expect(summary.text).toContain('查找');
  expect(discoverySummary(entries,0).text).toBe('');
  expect((await discover(entries,'预览',{allowed})).hits[0].id).toBe('mail');
});

it('keeps literal words distinct from synonyms without dropping the fallback when the literal tool is unavailable',async()=>{
  const exact={...row,id:'left',name:'照片',category:'素材',description:'',keywords:[]};
  const equivalent={...exact,id:'right',name:'图像'};
  for (const items of [[equivalent,exact],[exact,equivalent]]) {
    expect((await discover(items,'图像',{allowed})).hits[0]?.id).toBe('right');
    expect((await discover(items,'照片',{allowed})).hits[0]?.id).toBe('left');
    const fallback=await discover(items,'图像',{allowed: t=>t.id!=='right'});
    expect(fallback.hits.map(h=>h.id)).toEqual(['left']);
  }
});

it('does not turn a transitive verb in a second clause into permission to suggest a different object',async()=>{
  const agenda={...row,name:'火箭发射日程',category:'航天',description:'火箭观测时间',keywords:[]};
  const cards=[{...row,id:'a',name:'查询星表',description:'',keywords:[]},
    {...row,id:'b',name:'生成星历',description:'',keywords:[]},agenda];
  for (const query of ['查询矿物产区，然后显示火箭发射日程','显示火箭发射日程，并生成山脉地形']){
    const {hits}=await discover(cards,query,{allowed});
    expect(hits.map(v=>v.id)).toEqual([agenda.id]);
  }
});
