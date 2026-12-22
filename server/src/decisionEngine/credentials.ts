import { createHash, randomUUID } from 'node:crypto';
import type { DecisionEndpoint, DecisionRegistryView } from '@cosyee/shared';
import type { VaultService } from '../vault/service.js';
import { isSealedValue } from '../vault/fieldcrypt.js';
import { check, DecisionFailure, record } from './protocol.js';

type Backend = Pick<VaultService, 'isEnabled'|'isLocked'|'isRestorePaused'|'sealLocalCredential'|'openLocalCredential'>;
export type DecisionVault = () => Backend;
type Mode = NonNullable<DecisionRegistryView['credentialMode']>;
type Persisted = {id:string; sealed:string};
type Credential = Persisted | {id:string; temporary:string};
export type BoundEndpoint = DecisionEndpoint & {credential?:Credential};
export type StoredEndpoint = DecisionEndpoint & {credential?:Persisted};

function binding(item:DecisionEndpoint, id:string){
  return createHash('sha256').update(JSON.stringify(['decision',item.id,item.url,item.protocol,item.auth,id])).digest('hex');
}
function valid(secret: unknown):secret is string{
  return typeof secret==='string' && !!secret.trim() && secret.length<=8192 && !/[\r\n]/.test(secret);
}
export function publicEndpoint(item:BoundEndpoint):DecisionEndpoint {
  const {credential,...config}=item;
  return config;
}
/** An in-memory credential is never serialized, even when only usage counters change. */
export function storedEndpoint(item:BoundEndpoint):StoredEndpoint {
  const {credential,credentialStorage,...config}=item;
  if(credential && 'sealed' in credential) return {...config,credential:{...credential}};
  return {...config,configured:false};
}
export class DecisionCredentials {
  constructor(private readonly vault?:DecisionVault){}
  mode():Mode {
    try{
      const v=this.vault?.();
      if(!v)return 'memory';
      if(v.isRestorePaused()||v.isLocked())return 'locked';
      return v.isEnabled()?'local-vault':'memory';
    }catch{return 'locked'}
  }
  /** Only a trusted load from the registry can restore an opaque handle. */
  restore(config:DecisionEndpoint, raw:StoredEndpoint):BoundEndpoint{
    check(!Object.hasOwn(raw,'secret'));
    const stored=raw.credential;
    if(!stored){check(!raw.configured);return config}
    check(config.auth!=='none' && record(stored) && typeof stored.id==='string'
      && /^[a-f0-9-]{36}$/.test(stored.id) && isSealedValue(stored.sealed) && stored.sealed.length<=65536
      && Object.keys(stored).every(k=>k==='sealed'||k==='id'));
    return {...config,configured:true,credentialStorage:'local-vault',credential:{id:stored.id,sealed:stored.sealed}};
  }
  bind(config:DecisionEndpoint, raw:DecisionEndpoint & {secret?:string}, previous?:BoundEndpoint):BoundEndpoint{
    check(!Object.hasOwn(raw,'credential'));
    const mode=this.mode();
    if(mode==='locked')throw new DecisionFailure('unauthorized');
    if(config.auth==='none')return config;
    let credential:Credential;
    if(raw.secret===undefined){
      check(previous?.credential && previous.url===config.url && previous.protocol===config.protocol && previous.auth===config.auth);
      credential=previous.credential;
    }else{
      check(valid(raw.secret));
      const id=randomUUID();
      if(mode==='local-vault'){
        try{credential={id,sealed:this.vault!().sealLocalCredential(binding(config,id),raw.secret)}}
        catch{throw new DecisionFailure('unauthorized')}
      }else credential={id,temporary:raw.secret};
    }
    return {...config,configured:true,credentialStorage:'sealed' in credential?'local-vault':'memory',credential};
  }
  available(item:BoundEndpoint){
    const mode=this.mode();
    if(mode==='locked')return false;
    return item.auth==='none'||!!item.credential&&('temporary' in item.credential||mode==='local-vault');
  }
  authorize(item:BoundEndpoint, headers:Record<string,string>){
    if(!this.available(item))throw new DecisionFailure('unauthorized');
    if(item.auth==='none')return;
    try{
      const key=item.credential!;
      const value='temporary' in key?key.temporary:this.vault!().openLocalCredential(binding(item,key.id),key.sealed);
      check(valid(value));
      if(item.auth==='bearer')headers.authorization='Bearer '+value;
      else headers[item.auth==='google'?'x-goog-api-key':'x-api-key']=value;
    }catch{throw new DecisionFailure('unauthorized')}
  }
}
