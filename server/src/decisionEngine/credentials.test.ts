import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { CapabilityService } from '../capabilities/service.js';
import { generateDataKey } from '../vault/crypto.js';
import { MemoryVaultKeystore } from '../vault/keystore.js';
import { VaultService } from '../vault/service.js';
import type { DecisionWire, PrivateEndpoint } from './service.js';

const fake='synthetic-placeholder-only';
const endpoint:PrivateEndpoint={id:'one',label:'fixture',protocol:'compatible',model:'offline',
  url:'http://127.0.0.1:4567/decide',configured:false,auth:'bearer',threshold:.6,timeoutMs:1000};
function sandbox(){
  const root=mkdtempSync(join(tmpdir(),'cosyee-decision-credentials-'));
  const state=join(root,'caps'), file=join(state,'decision-services.json');
  const transport=vi.fn(async (_wire:DecisionWire)=>({answers:{probe:{type:'noul',noul:.8}}}));
  const open=(vault?:VaultService)=>new CapabilityService({state,transport,vault:vault?()=>vault:undefined});
  const vault=new VaultService({dir:()=>join(root,'vault'),keystore:new MemoryVaultKeystore(generateDataKey()),
    deviceId:'synthetic',autoDiscover:false,intervalMs:0,snapshotIntervalMs:0,debounceMs:60000});
  return {open,vault,file,transport};
}
it('never persists a plaintext decision credential if the local vault is absent',async()=>{
  const f=sandbox();
  let hub=f.open();
  try{
    const a=hub.decisions.configure([{...endpoint,secret:fake}],{default:'one'});
    expect(readFileSync(f.file,'utf8')).not.toContain(fake);
    expect(a.credentialMode).toBe('memory');
    expect(a.endpoints[0]).toMatchObject({configured:true,credentialStorage:'memory'});
    expect(JSON.stringify(a)).not.toContain(fake);
    const dest=hub.decisions.destination();
    expect(dest).toBeDefined();
    await hub.decisions.test('one');
    expect(f.transport.mock.calls[0][0].headers.authorization).toBe('Bearer '+fake);
    expect(readFileSync(f.file,'utf8')).not.toContain(fake);
    hub.close();hub=f.open();
    expect(hub.decisions.view().endpoints[0].configured).toBe(false);
    expect(hub.decisions.destination()).toBeUndefined();
    await expect(hub.decisions.test('one')).rejects.toThrow();
    expect(f.transport).toHaveBeenCalledOnce();
    hub.decisions.configure([{...endpoint,secret:fake}],{default:'one'});
    expect(hub.decisions.destination()?.stamp).not.toEqual(dest?.stamp);
  } finally {hub.close();f.vault.dispose()}
});
it('uses the local vault without creating sync items and checks lock, restore, endpoint and credential on each request',async()=>{
  const f=sandbox();
  await f.vault.start();
  let hub=f.open(f.vault);
  try{
    const db=f.vault.databaseForSnapshot!;
    const shards=()=>Array.from({length:db.getShards()},(_,i)=>db.exportShardItems(i));
    const before=shards();
    const a=hub.decisions.configure([{...endpoint,secret:fake}],{default:'one'});
    const prior=hub.decisions.destination();
    expect(readFileSync(f.file,'utf8')).not.toContain(fake);
    expect(a.credentialMode).toEqual('local-vault');
    expect(a.endpoints[0]).toMatchObject({configured:true,credentialStorage:'local-vault'});
    expect(shards()).toEqual(before);
    expect(JSON.stringify(a)).not.toContain('vf1:');
    hub.close();hub=f.open(f.vault);
    expect(hub.decisions.destination()).toEqual(prior);
    const live=hub.decisions.view();
    hub.decisions.configure(live.endpoints,live.defaults);
    await hub.decisions.test('one');
    expect(f.transport.mock.calls[0][0].headers.authorization).toBe('Bearer '+fake);
    expect(()=>hub.decisions.configure([{...endpoint,url:endpoint.url+'2'}],{})).toThrow();
    const lock=vi.spyOn(f.vault,'isLocked').mockReturnValue(true);
    expect(hub.decisions.view().credentialMode).toBe('locked');
    expect(hub.decisions.destination()).toBeUndefined();
    await expect(hub.decisions.test('one')).rejects.toThrow();
    expect(()=>hub.decisions.configure([{...endpoint,secret:fake}],{})).toThrow();
    lock.mockRestore();
    await f.vault.pauseForRestore({reason:'synthetic-review'});
    await expect(hub.decisions.test('one')).rejects.toThrow();
    await f.vault.abortRestore();
    await hub.decisions.test('one');
    expect(f.transport).toHaveBeenCalledTimes(2);
    hub.close();
    const data=JSON.parse(readFileSync(f.file,'utf8'));
    data.endpoints[0].url=endpoint.url+'2';
    writeFileSync(f.file,JSON.stringify(data));
    hub=f.open(f.vault);
    await expect(hub.decisions.test('one')).rejects.toThrow();
    expect(f.transport).toHaveBeenCalledTimes(2);
  } finally {hub.close();f.vault.dispose()}
});
