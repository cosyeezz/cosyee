import { expect, it } from 'vitest';
import { encodeDecision, decodeDecision } from './protocol.js';
import { DecisionService } from './service.js';
import type { DecisionEndpoint, DecisionInput } from '@cosyee/shared';

const endpoint:DecisionEndpoint={id:'test',label:'local',protocol:'jev',model:'fixture',url:'http://127.0.0.1:12345/v1/systemone',
  auth:'bearer',threshold:0.6,configured:true,timeoutMs:100};
const req: DecisionInput = {state:{query:'找合同并整理 Excel'},questions:[
  {id:'mail',type:'binary',instructions:'需要邮件？'}, {id:'office',type:'binary',instructions:'需要文档？'},
  {id:'engine',type:'choice',instructions:'选择引擎',choices:{left:'左',right:'右'}},
  {id:'grade',type:'score',instructions:'优先程度',levels:['低','中','高']},
]};
const answers={mail:{type:'noul',noul:0.9},office:{type:'noul',noul:0.7},engine:{type:'choice',choice:'right'},
  grade:{type:'score',score:1.5,probabilities:{'0':0,'1':.5,'2':.5}}};
it('maps protocols separately without sending previous turns, credentials or an invented distribution',()=>{
  for(const protocol of ['jev','gemini','decision2','compatible'] as const){
    const config={...endpoint,protocol};
    const body=encodeDecision(config,req);
    expect(body).toHaveProperty(protocol==='gemini'?'input':'state');
    expect(body).not.toHaveProperty(protocol==='gemini'?'state':'input');
    expect(body.questions).toHaveProperty('mail.type','noul');
    expect(JSON.stringify(body)).not.toMatch(/Authorization|history|12345/);
    const decoded=decodeDecision(config,req,{answers});
    expect(decoded.answers.map(q=>q.value)).toEqual([true,true,'right',1.5]);
    expect(decoded.answers[2]).not.toHaveProperty('probabilities');
    expect(decoded.answers[0]).not.toHaveProperty('confidence');
  }
});
it('does not mistake single input / multiple questions for a multi-input batch',()=>{
  expect(()=>decodeDecision(endpoint,req,{results:[{answers}]})).toThrow();
  expect(()=>encodeDecision(endpoint,{...req,questions:[req.questions[0],req.questions[0]]})).toThrow();
  expect(()=>encodeDecision(endpoint,{...req,questions:[{id:'__proto__',type:'binary',instructions:'bad'}]})).toThrow();
});
it('rejects mismatched keys and types, illegal labels, non-normalized or out of range values',()=>{
  for(const overrides of [{mail:null},{more:{}},{mail:{type:'noul',noul:1.1}},{mail:{type:'noul',noul:null}},
   {office:{type:'choice',choice:'right'}},{engine:{type:'choice',choice:'never'}},
   {engine:{...answers.engine,probabilities:{left:1,right:.6}}},{grade:{type:'score',score:3}},
   {grade:{...answers.grade,confidence:-.1}},{grade:{...answers.grade,probabilities:[.2,.8]}}]){
    expect(()=>decodeDecision(endpoint,req,{answers:{...answers,...overrides}})).toThrow();
  }
});
it('requires admission, applies business overrides and never leaks credentials, input or keys in status',async()=>{
  const calls:any[]=[];
  const svc=new DecisionService(async (wire, signal)=>{
    calls.push([wire,signal]);
    return {answers,usage:{input_tokens:12,output_tokens:6}};
  });
  const other={...endpoint,id:'more',protocol:'gemini' as const,auth:'google' as const};
  svc.configure([{...endpoint,secret:'sensitive-key'},{...other,secret:'private-key'}],{default:'test',candidates:'more'});
  await expect(svc.decide('categories',req,false)).rejects.toThrow();
  expect(calls).toHaveLength(0);
  await svc.decide('categories',req,true);
  await svc.decide('candidates',req,true);
  expect(calls[0][0].headers.authorization).toBe('Bearer sensitive-key');
  expect(calls[1][0].headers['x-goog-api-key']).toBe('private-key');
  expect(svc.view().status.test).toMatchObject({requests:1,succeeded:1,input:12,output:6});
  expect(JSON.stringify(svc.view())).not.toMatch(/sensitive-key|private-key|找合同/);
});
it('times out once without retry and cancels the transport',async()=>{
  let aborted=false;
  const svc=new DecisionService(async (_w,signal)=>{signal.addEventListener('abort',()=>{aborted=true});return new Promise(()=>{})});
  svc.configure([{...endpoint,secret:'test'}],{default:'test'});
  await expect(svc.decide('discovery',req,true)).rejects.toThrow();
  expect(aborted).toBe(true);
  expect(svc.view().status.test).toMatchObject({requests:1,failed:1,health:'timeout'});
});
