import { expect,it,vi } from 'vitest';
import { Storage } from '../storage/index.js';
import { offlineDelivery,offlinePrompt,offlineLegacy } from './phase3-offline-host.js';

vi.mock('../skillsDisk.js',()=>({builtinSkills:()=>[],listDiskSkills:()=>[]}));
vi.mock('../hello/global.js',()=>({readGlobalInjection:()=>''}));

it('keeps the only handler behind durable evidence after lost acknowledgements',async()=>{
  const store=new Storage('instance'), other=store.connect();
  const message={id:'M',source:'A',envelope:'to B: payload'};
  const handler=vi.fn(async():Promise<never>=>{ throw Error('lost ack'); });
  const proof={...message,state:'handled' as const};
  const receipt=vi.fn(async()=>proof);
  const ports={handle:handler,receipt};
  const first=offlineDelivery(store,ports);
  expect(()=>offlineDelivery(other,ports)).toThrow(/occupied/);
  const pending=first.deliver(message);
  expect(()=>first.close()).toThrow(/pending/);
  await expect(pending).rejects.toThrow(/lost ack/);
  first.close();
  await expect(first.deliver(message)).rejects.toThrow(/released/);
  store.close();
  const reopened=other.connect();
  other.close();
  const second=offlineDelivery(reopened,ports);
  try {
    receipt.mockResolvedValueOnce({...proof,source:'other'});
    expect(await second.deliver(message)).toBe('conflict');
    expect(await second.deliver(message)).toBe('complete');
    expect(await second.deliver(message)).toBe('duplicate');
    expect(await second.deliver({...message,envelope:'other'})).toBe('conflict');
    expect(handler).toHaveBeenCalledTimes(1);
  } finally { second.close();reopened.close(); }
});
it('never resends on reserved or absent proof',async()=>{
  const db=new Storage('instance');
  const msg={id:'M',source:'A',envelope:'B'};
  const handle=vi.fn(async()=>({...msg,state:'reserved' as const}));
  const h=offlineDelivery(db,{handle,receipt:async()=>undefined});
  try {
    expect(await h.deliver(msg)).toBe('review');
    expect(await h.deliver(msg)).toBe('review');
    expect(handle).toHaveBeenCalledTimes(1);
  } finally { h.close();db.close(); }
});
it('requires host authority after every restart and exports only redacted audit fields',()=>{
  const req={session:'secret',project:'secret',model:'secret',engine:'pi',role:'main' as const};
  let allowed=true;
  const deps={permitAudit:(id:string)=>allowed&&id===req.session,authorize:()=>({tools:[]}),host:{permit:()=>true,release:()=>true}};
  expect(()=>offlinePrompt({...deps,host:null as never})).toThrow(/trusted/);
  for(let boot=0;boot<2;boot++){
    const h=offlinePrompt(deps);
    try {
      expect(()=>h.assemble(req)).toThrow(/binding/);
      h.assemble(req,'rebuild');
      expect(h.audit(req.session)).toEqual([{seq:1,assembled:true,delivered:null,confirmed:null,visible:null}]);
      expect(()=>h.audit('other')).toThrow(/audit denied/);
      allowed=false;
      expect(()=>h.audit(req.session)).toThrow(/audit denied/);
      allowed=true;
      h.release(req.session);
      expect(()=>h.assemble(req)).toThrow(/binding/);
    } finally { h.close(); }
  }
});
it('routes only before execution, preserving foreground and skills and failing closed on revocation',()=>{
  const ids={session:()=> 'D',result:()=> 'R'};
  const args={conversation_id:'old',prompt:'work'};
  for(const extra of [{agent:'worker'},{run_in_background:false},{no_auto_skills:true}])
    expect(offlineLegacy(['delegate',{...args,...extra},ids],()=>true).route).toBe('original');
  expect(offlineLegacy(['delegate',args,ids],()=>true).route).toBe('mapped');
  expect(()=>offlineLegacy(['delegate',args,ids],()=>false)).toThrow(/denied/);
});
