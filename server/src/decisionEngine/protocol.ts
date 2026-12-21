import type { DecisionAnswer, DecisionEndpoint, DecisionInput, DecisionOutput, DecisionQuestion } from '@cosyee/shared';

export class DecisionFailure extends Error {
  constructor(readonly code: 'invalid'|'unauthorized'|'timeout'|'unavailable') {super(code)}
}
export function check(condition: unknown): asserts condition {
  if (!condition) throw new DecisionFailure('invalid');
}
export function record(value: unknown): value is Record<string, any> {
  return !!value && typeof value==='object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value)===Object.prototype || Object.getPrototypeOf(value)===null);
}
export function safeKey(id: unknown): id is string {
  return typeof id==='string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/.test(id) && !Object.hasOwn(Object.prototype,id);
}
function label(v:unknown):v is string {return typeof v==='string' && !!v.trim() && v.length<=2048}
function cleanRequest(input:DecisionInput){
  check(record(input) && (label(input.state)||record(input.state)));
  check(Array.isArray(input.questions) && input.questions.length>0 && input.questions.length<=100);
  const seen=new Set<string>();
  const questions:Record<string,unknown>=Object.create(null);
  for(const q of input.questions){
    check(record(q) && safeKey(q.id) && !seen.has(q.id) && label(q.instructions));
    seen.add(q.id);
    const instructions=q.instructions;
    if(q.type==='binary')questions[q.id]={type:'noul',instructions};
    else if(q.type==='choice'){
      check(record(q.choices) && Object.keys(q.choices).length>=2 && Object.keys(q.choices).length<=128);
      check(Object.entries(q.choices).every(([k,v])=>safeKey(k)&&label(v)));
      questions[q.id]={type:'choice',instructions,criteria:{...q.choices}};
    }else{
      check(q.type==='score' && Array.isArray(q.levels) && q.levels.length>=2 && q.levels.length<=255 &&
        q.levels.every(label) && new Set(q.levels).size===q.levels.length);
      questions[q.id]={type:'score',instructions,criteria:[...q.levels]};
    }
  }
  const state=JSON.stringify(input.state);
  check(typeof state==='string' && state.length<=32768);
  return {questions, state:JSON.parse(state), text:typeof input.state==='string'?input.state:state};
}

/** Single input only. No transcript, implicit tool invocation or chat-completion fallback. */
export function encodeDecision(endpoint:DecisionEndpoint,input:DecisionInput){
  const {questions,state,text}=cleanRequest(input);
  const {model}=endpoint;
  switch(endpoint.protocol){
    case 'gemini': return {model,input:text,questions};
    case 'jev': return {model,state,questions};
    // The Decision 2.0 SystemOne endpoint accepts plain text. Its multi-state batch has a different envelope.
    case 'decision2': return {model,state:text,questions};
    case 'compatible': return {model,state,questions};
    default: throw new DecisionFailure('invalid');
  }
}

function probability(value:unknown){
  check(typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=1);
  return value;
}
function probabilities(raw:unknown,keys:string[],score=false){
  check(record(raw)||(score&&Array.isArray(raw)));
  check(Object.keys(raw).length===keys.length&&keys.every(k=>Object.hasOwn(raw,k)));
  const values=keys.map(k=>probability((raw as Record<string,unknown>)[k]));
  check(Math.abs(values.reduce((a,v)=>a+v,0)-1)<=.005);
  return values;
}
function parseAnswer(q:DecisionQuestion,raw:unknown,threshold:number,compatible:boolean):DecisionAnswer{
  check(record(raw));
  const base={id:q.id,...(raw.confidence!=null&&{confidence:probability(raw.confidence)})};
  if(q.type==='binary'){
    if(compatible&&raw.type==='binary'&&typeof raw.value==='boolean'){
      if(raw.probability==null)return {...base,type:'binary',value:raw.value};
      const p=probability(raw.probability);
      return {...base,type:'binary',value:p>=threshold,probability:p};
    }
    check(raw.type==='noul');
    const p=probability(raw.noul);
    return {...base,type:'binary',value:p>=threshold,probability:p};
  }
  check(raw.type===q.type);
  if(q.type==='choice'){
    check(typeof raw.choice==='string' && Object.hasOwn(q.choices,raw.choice));
    const result:DecisionAnswer={...base,type:'choice',value:raw.choice};
    if(raw.probabilities!=null){
      const keys=Object.keys(q.choices);
      const values=probabilities(raw.probabilities,keys);
      result.probabilities=Object.fromEntries(keys.map((k,i)=>[k,values[i]]));
    }
    return result;
  }
  check(typeof raw.score==='number'&&Number.isFinite(raw.score)&&raw.score>=0&&raw.score<=q.levels.length-1);
  const result:DecisionAnswer={...base,type:'score',value:raw.score};
  const keys=q.levels.map((_,i)=>String(i));
  if(raw.legend!=null)check(record(raw.legend)&&Object.keys(raw.legend).length===keys.length&&keys.every((k,i)=>raw.legend[k]===q.levels[i]));
  if(raw.probabilities!=null)result.probabilities=probabilities(raw.probabilities,keys,true);
  return result;
}
export function decodeDecision(endpoint:DecisionEndpoint,input:DecisionInput,response:unknown):DecisionOutput {
  cleanRequest(input);
  check(record(response)&&record(response.answers)&&!Object.hasOwn(response,'results'));
  const {answers,usage}=response;
  check(Object.keys(answers).length===input.questions.length);
  const result:DecisionOutput={answers:input.questions.map(q=>{
    check(Object.hasOwn(answers,q.id));
    return parseAnswer(q,answers[q.id],endpoint.threshold,endpoint.protocol==='compatible');
  })};
  if(usage!=null){
    check(record(usage));
    const prefix=endpoint.protocol==='gemini'?'total_':'';
    const input=usage[prefix+'input_tokens'],output=usage[prefix+'output_tokens'];
    for(const n of [input,output])if(n!=null)check(Number.isSafeInteger(n)&&n>=0);
    if(input!=null||output!=null)result.usage={...(input!=null&&{input}),...(output!=null&&{output})};
  }
  return result;
}
