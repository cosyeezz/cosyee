import { createHash, randomUUID } from 'node:crypto';
import type {
  CapabilityAccess, CapabilityActivity, CapabilityDefinition, CapabilityKind, CapabilityLimit,
  CapabilityMode, CapabilityRoute, CapabilityStage,
} from '@cosyee/shared';

export interface Binding {
  environment: string;
  /** A reused account slot is a new authority after reauthentication. */
  generation?: number;
  account: string;
  project: string;
  session: string;
  engine: string;
}
export type DefinitionIdentity = Pick<CapabilityDefinition,'kind'|'name'|'origin'|'range'|'provider'>;
export type AccessRule = {
  id: string; version: string; mode: CapabilityMode; name: string; kind: CapabilityKind;
  permission: CapabilityAccess; allowed: boolean; route: CapabilityRoute;
  conflict?: boolean; plan?: boolean;
};
export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function scopeKey(s: Binding) {
  if (![s.environment,s.account,s.project,s.engine].every(x=>typeof x==='string' && x.trim())) throw Error('缺少能力作用域');
  const key = [s.environment,s.engine,s.account,s.project];
  if (s.generation === undefined) return digest(key);
  if (!Number.isSafeInteger(s.generation) || s.generation < 1) throw Error('账号代次不可用');
  return digest([...key,s.generation]);
}
export function capabilityId(s: Binding, d: DefinitionIdentity) {
  return digest([scopeKey(s),d.origin,d.provider ?? '',d.range,d.kind,d.name.normalize('NFC')]);
}
export function compatibilityMode(mode: unknown, fallback: CapabilityMode='disabled'): CapabilityMode {
  switch (mode) {
    case undefined: return fallback;
    case 'on': case 'resident': return 'resident';
    case 'deferred': return 'deferred';
    case 'manual': case 'user-invocable-only': return 'manual';
    default: return 'disabled';
  }
}
export function accessTo(item: AccessRule, intent: 'summary'|'search'|'load'|'execute', scope: Binding,
                         grant?: CapabilityGrant): CapabilityLimit | undefined {
  if (item.mode==='disabled') return 'disabled';
  if (!item.allowed) return 'policy';
  if (item.conflict) return 'collision';
  if (item.plan && item.permission==='write') return 'plan';
  if (item.route==='unmanaged') return 'uncontrolled';
  if (item.mode==='manual' && (intent==='summary'||intent==='search'||!grant?.permits(item,scope))) return 'manual';
  return;
}

export type InputOrigin = 'user'|'system'|'peer'|'tool'|'model'|'web'|'unknown';
/** Only a trusted ingress may pass user. This is never populated from tool, MCP or HTTP request fields. */
export function explicitMentions(text: string) {
  const keys=new Set<string>();
  const quotes=new Map([['“','”'],['「','」'],['『','』'],['‘','’'],['"','"'],["'","'"],['[',']']]);
  const stack:string[]=[];
  let fence='', inline=0, quotedBlock=false;
  for (const line of text.split(/\r\n?|\n/u)) {
    const ticks=/^\s{0,3}(\x60{3,}|~{3,})(.*)$/u.exec(line);
    if(fence) {
      if(ticks&&ticks[1][0]===fence[0]&&ticks[1].length>=fence.length&&!ticks[2].trim())fence='';
      continue;
    }
    if(ticks){fence=ticks[1];continue}
    if(!line.trim()){quotedBlock=false;continue}
    if(/^\s*>/u.test(line))quotedBlock=true;
    if(quotedBlock||/^(?: {4}|\t|\s*\|)/u.test(line))continue;
    // A tool or page attachment cannot give authority back by adding its own closing delimiter.
    if(/(?:<!--|<\/?[\w:-]+(?:\s|>|$)|⟦|【(?:网页|附件|引用|工具结果|浏览器|会话间消息)|(?:网页(?:正文|内容)|工具结果|tool[ _-]?result|web[ _-]?content)\s*[:：])/iu.test(line))break;
    let plain='';
    for(let i=0;i<line.length;i++){
      const c=line[i];
      if(c==='\\'){i++;plain+=' ';continue}
      if(c==='\x60'){
        let n=1;
        while(line[i+n]===c)n++;
        i+=n-1;
        if(!inline)inline=n;
        else if(inline===n)inline=0;
        plain+=' ';
        continue;
      }
      if(inline)continue;
      if(c==="'"&&/[A-Za-z0-9]/.test(line[i-1]??'')&&/[A-Za-z0-9]/.test(line[i+1]??'')){
        if(!stack.length)plain+=c;
        continue;
      }
      if(c===stack.at(-1)){
        stack.pop();
        if(c===']'&&line[i+1]==='('){i++;stack.push(')')}
        plain+=' ';
        continue;
      }
      const end=quotes.get(c);
      if(end){stack.push(end);plain+=' ';continue}
      if(!stack.length)plain+=c;
    }
    for (const m of plain.matchAll(/(?:^|[\s，。；、：（(])([/@])([\p{L}\p{N}_.:-]+)(?=$|[\s,，。；！？、：)）!?])/gu)) {
      const name=m[2].replace(/[.:]+$/u,'');
      if(name)keys.add((m[1]==='/'?'skill:':'tool:')+name.normalize('NFC'));
    }
  }
  return keys;
}

/** Per-turn capability references are consumed once. No handle carries permissions into the next turn. */
export class CapabilityGrant {
  private readonly owner:string;
  private readonly tokens=new Map<string,string>();
  private closed=false;
  constructor(scope:Binding, catalog:readonly AccessRule[], origin:InputOrigin, text:string){
    this.owner=digest([scopeKey(scope),scope.session]);
    if(origin!=='user'||!scope.session)return;
    const selected=explicitMentions(text), unique=new Map<string,AccessRule|null>();
    for(const item of catalog){
      const key=item.kind+':'+item.name.normalize('NFC');
      if(!selected.has(key))continue;
      unique.set(key,unique.has(key)?null:item);
    }
    for(const item of unique.values())if(item && item.allowed && item.mode!=='disabled' && !item.conflict &&
      item.route!=='unmanaged' && !(item.plan && item.permission==='write')) this.tokens.set(item.id,item.version);
  }
  permits(rule:AccessRule,s:Binding){
    return !this.closed && this.owner===digest([scopeKey(s),s.session]) && this.tokens.get(rule.id)===rule.version;
  }
  claim(rule:AccessRule,s:Binding) {
    if (!this.permits(rule,s)||accessTo(rule,rule.kind==='tool'?'execute':'load',s,this))return false;
    this.tokens.delete(rule.id);return true;
  }
  forget(id:string){this.tokens.delete(id)}
  close(){this.closed=true;this.tokens.clear()}
}

type Details=Pick<CapabilityActivity,'reason'|'count'|'sideEffectsPossible'|'resultWithheld'>;
const terminal=new Set<CapabilityStage>(['error','success','denied','timeout','cancelled']);
const cleanLabel=(label:string)=>/^[\p{L}\p{N}_.: -]{1,96}$/u.test(label)?label:undefined;
/** No args, payloads, error objects, paths or external request identifiers in this projection. */
export class Timeline {
  private events:CapabilityActivity[]=[];
  private open=new Map<string,CapabilityActivity>();
  constructor(private readonly now=Date.now,private readonly changed?:()=>void){}
  start(stage:CapabilityStage,item?:Pick<AccessRule,'id'|'kind'|'name'>,reason?:CapabilityActivity['reason']){
    const correlation=randomUUID();
    const first:CapabilityActivity={correlation,at:this.now(),elapsedMs:0,stage,...(reason&&{reason}),
      ...(item && {capabilityId:item.id,kind:item.kind,name:cleanLabel(item.name)})};
    if(!terminal.has(stage))this.open.set(correlation,first);
    this.append(first);
    return correlation;
  }
  note(correlation:string,stage:CapabilityStage,details:Details={}){
    const start=this.open.get(correlation);
    if(!start)return;
    const row:CapabilityActivity={...start,stage,at:this.now(),elapsedMs:Math.max(0,this.now()-start.at)};
    if(details.count!==undefined && Number.isSafeInteger(details.count))row.count=details.count;
    if(details.reason)row.reason=details.reason;
    if(details.sideEffectsPossible)row.sideEffectsPossible=true;
    if(details.resultWithheld)row.resultWithheld=true;
    if(terminal.has(stage))this.open.delete(correlation);
    this.append(row);
  }
  private append(row:CapabilityActivity){
    this.events.push(row);
    // The view is bounded, but evicting a visible row cannot retire a still-running
    // correlation. Its actual terminal event may arrive after many unrelated calls.
    if(this.events.length>400)this.events.shift();
    try{this.changed?.()}catch{/* observers do not own execution */}
  }
  rows(){return this.events.map(x=>({...x}))}
  clear(){this.open.clear();this.events=[]}
}
