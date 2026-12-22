import { deliveryJournal } from '../collab/phase3-mail.js';
import { adaptLegacyAgentCall } from '../delegate/phase3-tools.js';
import { acquireDeliveryLease } from './phase3-lease.js';
import type { Storage } from '../storage/index.js';
import { PromptService } from '../systemPrompt/phase3.js';
import type { PromptDeps } from '../systemPrompt/phase3-contract.js';

export type Delivery = Readonly<{ id:string; source:string; envelope:string }>;
export type Receipt = Delivery & { state:'handled'|'reserved'|'unknown' };
export type DeliveryPorts = {
  handle(message:Delivery): Promise<Receipt>;
  receipt(id:string): Promise<Receipt | undefined>;
};

// Isolated fixture. The host must authenticate the source and provide a canonical
// envelope including the destination. Never register a second mailbox handler.
export function offlineDelivery(store:Storage, ports:DeliveryPorts) {
  const unlock=acquireDeliveryLease(String(store.sql('PRAGMA database_list').get()?.file));
  let journal:ReturnType<typeof deliveryJournal>;
  try { journal=deliveryJournal(store); } catch(error) { unlock(); throw error; }
  let live=true, pending=0;
  return {
    close() {
      if(pending) throw Error('delivery pending');
      if(live) unlock();
      live=false;
    },
    async deliver(input:Delivery) {
      if(!live) throw Error('released');
      const {id,source,envelope}=input;
      const message=Object.freeze({id,source,envelope});
      pending++;
      try {
        const claim=journal.claim(id,source,envelope);
        if(claim==='conflict'||claim==='duplicate') return claim;
        const proof=claim==='first' ? await ports.handle(message) : await ports.receipt(id);
        if(!proof || proof.state!=='handled') return 'review';
        if(proof.id!==id || proof.source!==source || proof.envelope!==envelope) return 'conflict';
        journal.complete(id,source,envelope);
        return 'complete';
      } finally { pending--; }
    },
  };
}

export function offlinePrompt(deps:PromptDeps & {host:NonNullable<PromptDeps['host']>; permitAudit:(session:string)=>boolean}) {
  if(typeof deps.host?.permit!=='function'||typeof deps.host?.release!=='function'||
    typeof deps.permitAudit!=='function'||typeof deps.authorize!=='function') throw Error('trusted host required');
  const service=new PromptService({authorize:deps.authorize,host:deps.host});
  return {
    assemble:service.assemble.bind(service),
    release:service.release.bind(service),
    close:()=>service.close(),
    // No prompt text, digests, session IDs, model names, or arbitrary labels.
    audit(session:string) {
      if(deps.permitAudit(session)!==true) throw Error('audit denied');
      return service.history(session).map(({seq,assembled,delivered,confirmed,visible})=>
        ({seq,assembled,delivered,confirmed,visible}));
    },
  };
}

// Selection only, before dispatch. Both destinations must authorize independently.
export function offlineLegacy(args:Parameters<typeof adaptLegacyAgentCall>, allowed:()=>boolean) {
  if(!allowed()) throw Error('access denied');
  const mapped=adaptLegacyAgentCall(...args);
  return mapped ? {route:'mapped' as const,mapped} : {route:'original' as const};
}
