import { createHash, randomUUID } from 'node:crypto';
import {
  DecisionCredentials, publicEndpoint, storedEndpoint, type BoundEndpoint, type DecisionVault, type StoredEndpoint,
} from './credentials.js';
import type {
  DecisionBusiness, DecisionEndpoint, DecisionInput, DecisionOutput, DecisionRegistryView, DecisionStatus,
} from '@cosyee/shared';
import { check, DecisionFailure, decodeDecision, encodeDecision, record, safeKey } from './protocol.js';

export { decodeDecision, encodeDecision } from './protocol.js';
export interface DecisionWire { url:string; headers:Record<string,string>; body:unknown }
export type DecisionTransport=(wire:DecisionWire, signal:AbortSignal)=>Promise<unknown>;
export type PrivateEndpoint=DecisionEndpoint & {secret?:string};
type Defaults=DecisionRegistryView['defaults'];
export type SavedRegistry={endpoints:StoredEndpoint[];defaults:Defaults;status:Record<string,DecisionStatus>};
const empty=():DecisionStatus=>({requests:0,succeeded:0,failed:0,input:null,output:null,health:'unknown'});
const businesses=['default','discovery','categories','candidates'];
function safeStatus(saved: DecisionStatus): DecisionStatus {
  const {requests, succeeded, failed, input, output, lastAt, latencyMs, health} = saved;
  check([requests, succeeded, failed].every(v => Number.isSafeInteger(v) && v >= 0));
  check([input, output, lastAt, latencyMs].every(v => v == null || (Number.isSafeInteger(v) && v >= 0)));
  check(['unknown','ok','timeout','invalid','unavailable','unauthorized'].includes(health));
  return {requests, succeeded, failed, input, output, lastAt, latencyMs, health};
}
function normalize(input:DecisionEndpoint):DecisionEndpoint {
  check(record(input)&&safeKey(input.id)&&typeof input.label==='string'&&input.label.trim()&&input.label.length<=100);
  check(['none','bearer','api-key','google'].includes(input.auth)&&['jev','gemini','decision2','compatible'].includes(input.protocol));
  check(typeof input.model==='string' && input.model.trim() && input.model.length<=256 && !/[\r\n]/.test(input.model));
  check(Number.isInteger(input.timeoutMs)&&input.timeoutMs>=20&&input.timeoutMs<=60000);
  check(typeof input.threshold==='number'&&input.threshold>=0&&input.threshold<=1);
  check(typeof input.url==='string'&&input.url.length<2048);
  let url:URL;
  try{url=new URL(input.url)}catch{throw new DecisionFailure('invalid')}
  check(!url.username&&!url.password&&!url.search&&!url.hash);
  check(url.protocol==='https:'||(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname)));
  const {id,label,protocol,auth,model,timeoutMs,threshold}=input;
  return {id,label:label.trim(),protocol,url:url.href,auth,model:model.trim(),timeoutMs,threshold,configured:false};
}
async function request(wire:DecisionWire,signal:AbortSignal) {
  const res=await fetch(wire.url,{method:'POST',signal,redirect:'error',credentials:'omit',
    headers:wire.headers,body:JSON.stringify(wire.body)});
  if(!res.ok||!res.body){await res.body?.cancel();throw new DecisionFailure([401,403].includes(res.status)?'unauthorized':'unavailable')}
  const reader=res.body.getReader();
  const chunks:Buffer[]=[];let bytes=0;
  for(;;){
    const {done,value}=await reader.read();
    if(done)break;
    bytes+=value.length;
    if(bytes>1024*1024){await reader.cancel();throw new DecisionFailure('invalid')}
    chunks.push(Buffer.from(value));
  }
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw new DecisionFailure('invalid')}
}
export class DecisionService {
  private configs=new Map<string,BoundEndpoint>();
  private readonly credentials:DecisionCredentials;
  private stats=new Map<string,DecisionStatus>();
  private defaults:Defaults={};
  private revision=randomUUID();
  private readonly inflight=new Set<AbortController>();
  private closed=false;

  constructor(private readonly send:DecisionTransport=request,
              private readonly store?:(data:SavedRegistry)=>void, initial?:SavedRegistry,
              private readonly storageError=false, vault?:DecisionVault){
    this.credentials=new DecisionCredentials(vault);
    if (initial !== undefined) {
      check(record(initial) && record(initial.status));
      this.apply(initial.endpoints,initial.defaults,initial.status);
    }
  }
  private save(configs:Map<string,BoundEndpoint>,defaults:Defaults,stats:Map<string,DecisionStatus>){
    this.store?.({endpoints:[...configs.values()].map(storedEndpoint),defaults,status:Object.fromEntries(stats)});
  }
  private apply(endpoints:PrivateEndpoint[],defaults:Defaults,loaded?:Record<string,DecisionStatus>) {
    check(!this.closed && !this.storageError && Array.isArray(endpoints)&&endpoints.length<=40&&record(defaults));
    if(!loaded && this.credentials.mode()==='locked')throw new DecisionFailure('unauthorized');
    const next=new Map<string,BoundEndpoint>(),stats=new Map<string,DecisionStatus>();
    for(const input of endpoints){
      check(record(input)&&safeKey(input.id)&&!next.has(input.id));
      const before=this.configs.get(input.id);
      const config=normalize(input);
      const entry=loaded ? this.credentials.restore(config,input) : this.credentials.bind(config,input,before);
      next.set(entry.id,entry);
      const unchanged=before&&before.model===entry.model&&before.url===entry.url&&before.protocol===entry.protocol&&
        before.credential?.id===entry.credential?.id&&before.auth===entry.auth;
      const saved=loaded?.[entry.id] && safeStatus(loaded[entry.id]);
      const prior=unchanged?this.stats.get(entry.id):undefined;
      stats.set(entry.id,saved??prior??empty());
    }
    for(const [key,id] of Object.entries(defaults))check(businesses.includes(key)&&safeKey(id)&&next.has(id));
    const rules={...defaults};
    if(!loaded)this.save(next,rules,stats);
    this.cancel();
    this.configs=next;this.stats=stats;this.defaults=rules;this.revision=randomUUID();
  }
  configure(endpoints:PrivateEndpoint[],defaults:Defaults,revision?:string){
    check(revision===undefined||revision===this.revision);
    this.apply(endpoints,defaults);
    return this.view();
  }
  view():DecisionRegistryView{
    return {...(this.storageError && {storageError:true as const}), credentialMode:this.credentials.mode(),
      revision:this.revision,endpoints:Array.from(this.configs.values(),publicEndpoint),
      defaults:{...this.defaults},status:structuredClone(Object.fromEntries(this.stats))};
  }
  /** Never reuse consent across provider, credential, account, routing or model changes. */
  destination() {
    if (this.closed) return;
    const selected = (['discovery','categories','candidates'] as const)
      .map(k => this.selection(k)).filter((k): k is string => !!k);
    const routes = [...new Set(selected)].map(k => this.configs.get(k)!);
    if (!routes.length || routes.some(item=>!this.credentials.available(item))) return;
    const label = routes.map(item => item.label + ' · ' + new URL(item.url).host + ' · ' + item.model).join(' / ');
    const scope = routes.map(item=>[publicEndpoint(item),item.credential?.id]);
    const stamp = createHash('sha256').update(JSON.stringify([this.defaults, scope])).digest('hex');
    return {label, stamp};
  }
  cancel(){for(const controller of this.inflight)controller.abort()}
  close(){this.closed=true;this.cancel();this.configs.clear();this.stats.clear()}
  private selection(business:DecisionBusiness){
    return this.defaults[business]??this.defaults.discovery??this.defaults.default;
  }
  available(business:DecisionBusiness){
    const key=this.selection(business);
    const config=key&&this.configs.get(key);
    return !this.closed && !!config && this.credentials.available(config);
  }
  async decide(business:DecisionBusiness,input:DecisionInput,allowed:boolean,signal?:AbortSignal){
    if(allowed!==true)throw new DecisionFailure('unauthorized');
    return this.evaluate(this.selection(business),input,signal);
  }
  /** Only an explicit settings action can send this fixed, synthetic check. */
  async test(id:string,signal?:AbortSignal){
    const x=await this.evaluate(id,{state:'blue',questions:[{id:'probe',type:'binary',instructions:'Is the color blue?'}]},signal);
    return {connected:true,answer:x.answers[0].value,usage:x.usage};
  }
  private async evaluate(key:string|undefined,input:DecisionInput,parent?:AbortSignal):Promise<DecisionOutput>{
    const config=key&&this.configs.get(key);
    if(!config||this.closed||parent?.aborted)throw new DecisionFailure('unavailable');
    const body=encodeDecision(config,input);
    const headers:Record<string,string>={'content-type':'application/json',accept:'application/json'};
    this.credentials.authorize(config, headers);
    const control=new AbortController(),begin=Date.now(),stats=this.stats.get(config.id)!;
    this.inflight.add(control);
    const cancel=()=>control.abort();
    parent?.addEventListener('abort',cancel,{once:true});
    let expired=false;
    const timer=setTimeout(()=>{expired=true;control.abort()},config.timeoutMs);
    const cancelled=new Promise<never>((_resolve,reject)=>control.signal.addEventListener('abort',
      ()=>reject(new DecisionFailure(expired?'timeout':'unavailable')),{once:true}));
    stats.requests++;
    try{
      const returned=await Promise.race([this.send({url:config.url,headers,body},control.signal),cancelled]);
      if(control.signal.aborted||this.configs.get(config.id)!==config||!this.credentials.available(config)){
        throw new DecisionFailure('unavailable');
      }
      const result=decodeDecision(config,input,returned);
      stats.succeeded++;stats.health='ok';
      if(result.usage?.input!=null)stats.input=(stats.input??0)+result.usage.input;
      if(result.usage?.output!=null)stats.output=(stats.output??0)+result.usage.output;
      return result;
    }catch(error){
      const failure=expired?'timeout':error instanceof DecisionFailure?error.code:'unavailable';
      stats.failed++;stats.health=failure;throw new DecisionFailure(failure);
    }finally{
      clearTimeout(timer);parent?.removeEventListener('abort',cancel);
      this.inflight.delete(control);
      stats.lastAt=Date.now();stats.latencyMs=Math.max(0,stats.lastAt-begin);
      if(this.configs.get(config.id)===config){
        try{this.save(this.configs,this.defaults,this.stats)}catch{/* accounting cannot trigger a second request */}
      }
    }
  }
}
