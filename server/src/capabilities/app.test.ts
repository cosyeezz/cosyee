import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CapabilityMode, SkillMode } from '@cosyee/shared';
import { fault, type ResourceRequest } from '../engine/contract.js';
import { testDriverStart, testResourceRequest } from '../engine/testing/specFixture.js';
import { policy, sdkRequest } from '../engine/adapters/claude/resources.js';
import { createAppTools, type AppToolContext } from '../engine/host/appTools.js';
import { CapabilityService } from './service.js';

async function fixture(engine: 'codex' | 'claude', before?: SkillMode) {
  const cwd=mkdtempSync(join(tmpdir(),'cosyee-cap-app-'));
  const home=join(cwd,'synthetic');
  mkdirSync(home);
  const sessionId='app-'+engine;
  const dir=join(cwd,'.agents','skills','contracts');
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'SKILL.md'),'---\nname: contracts\ndescription: 合同转为表格\n---\n'
    +'private-fixture-document \x24{SKILL_DIR} \x24{CLAUDE_SKILL_DIR}');
  const tools=createAppTools();
  const service=new CapabilityService({state:join(cwd,'state')});
  let account='fake',deny=false;
  const modes:Record<string,SkillMode>=before?{contracts:before}:{};
  const session=service.open({
    current:()=>({engine,account,session:sessionId,project:cwd,environment:'local'}),
    allowed:()=>!deny,active:()=>true,native:()=>[],home,modes:()=>modes,
    status:()=>tools.inspect(sessionId),
  });
  if (before==='on') {
    const initial=session.skillPolicies().get('contracts')!;
    expect(initial).toMatchObject({global:'on',mode:'manual',manualDefault:true});
    session.prepareGlobalSelection({contracts:'on'},{contracts:initial.selection!})();
    expect(session.skillPolicies().get('contracts')?.mode).toBe('resident');
  }
  const send=vi.fn(async()=>({ok:false as const,error:'fixture'}));
  const context:AppToolContext={engine,accountId:account,onNativeId:vi.fn(),init:{
    sessionId,cwd,isNew:true,account:{id:account,dir:home},
    config:{model:'local-only',effort:'medium',permissionMode:'auto'},
    hooks:{onEvent:vi.fn(),onSettings:vi.fn(),onStatus:vi.fn(),onTurnEnd:vi.fn(),onExit:vi.fn()},
    sessionSend:send,capabilities:session,flagSettings:()=>({skillOverrides:modes}),
  }};
  const request:ResourceRequest=testResourceRequest({type:engine,accountId:account,sessionId,cwd,kind:'chat',ephemeral:false,unattended:false});
  const off=tools.register(context);
  const boot=await tools.resources.resolve(request);
  const row=(name:string)=>session.view().items.find(i=>i.name===name)!;
  const edit=(name:string,mode:CapabilityMode)=>{
    const {items,revision}=session.view();
    return session.edit({id:items.find(i=>i.name===name)!.id,revision,mode});
  };
  const call=(name:string,args:Record<string,unknown>,signal?:AbortSignal)=>tools.callTool({sessionId,name,args},{signal});
  const done=()=>{off();service.close()};
  return {request,session,service,tools,send,context,boot,call,row,edit,done,sessionId,dir,
    switchAccount:()=>{account='other'}, deny:()=>{deny=true;session.refresh()}};
}

describe('host boundary with existing CLI contracts and no CLI processes',()=>{
  it.each(['claude','codex'] as const)('keeps manual documents out of %s boot and requires a verified message for one expansion',async engine=>{
    const f=await fixture(engine);
    const {resources,systemPrompt}=f.boot;
    expect(resources.cosyeeTools.filter(t=>t.name==='CapabilitySearch')).toHaveLength(1);
    expect(resources.skills.filter(s=>s.name==='contracts')).toHaveLength(0);
    expect(systemPrompt).not.toMatch(/private-fixture-document|合同转为表格|contracts/);
    expect(await f.tools.resources.skillContent!(f.request,'contracts','user')).toBeNull();
    expect(await f.tools.resources.skillContent!(f.request,'contracts','model')).toBeNull();
    const message='/contracts /contracts';
    expect(f.session.expand(message,'untrusted')).toBe(message);
    f.service.accept(f.sessionId,'first',message);
    const expanded=f.service.ingress.send(f.sessionId,'first',false,()=>f.session.expand(message));
    expect(expanded.match(/private-fixture-document/g)).toHaveLength(1);
    expect(expanded).not.toMatch(/SKILL_DIR|description:/);
    expect(f.session.expand(message,'first')).toBe(message);
    f.session.endTurn();
    expect(f.session.delegateVersion('contracts',f.request.cwd)).toBeUndefined();
    expect(JSON.stringify(f.session.activity())).not.toContain('private-fixture-document');
    f.done();
  });
  it('passes discovery through the original Claude SDK server with a fixed boot list and no invented visibility',async()=>{
    const f=await fixture('claude','on');
    const {sessionId,tools,boot}=f;
    const state=policy(testDriverStart('claude',{sessionId,cwd:f.request.cwd,kind:'chat',ephemeral:false,unattended:false,
      account:{accountId:'fake',home:f.context.init.account!.dir!,env:{}},resources:boot.resources,systemPrompt:boot.systemPrompt}));
    const run=(name:string,args:Record<string,unknown>,toolUseId:string,subagent=false)=>
      sdkRequest({callTool:tools.callTool,api:tools.api,call:vi.fn()},{id:'f',method:'tools/call',params:{name,arguments:args}},
        state,{sessionId,toolUseId,subagent},new AbortController().signal);
    expect(state.defs.map(t=>t.name)).toContain('CapabilitySearch');
    expect(state.defs.map(t=>t.name)).not.toContain('Skill');
    expect(f.row('AgentAppend').facts).toMatchObject({route:'sdk',registered:null,visible:null});
    expect(f.row('contracts').supportedModes).not.toContain('deferred');
    const response=JSON.stringify(await run('CapabilitySearch',{query:'合同',type:'skill'},'one'));
    expect(response).toContain('contracts');
    expect(response).not.toMatch(/SKILL_DIR|private-fixture-document/);
    expect(f.send).not.toHaveBeenCalled();
    const text='/contracts';
    f.service.accept(sessionId,'x',text);
    expect(f.session.expand(text,'x')).toBe(text); // startup driver owns resident slash expansion
    expect(await run('CapabilitySearch',{query:'合同'},'sub',true)).toHaveProperty('error');
    f.edit('AgentAppend','disabled');
    expect(await run('AgentAppend',{session_id:'other',message:'internal'},'two')).toHaveProperty('error');
    expect(f.send).not.toHaveBeenCalled();
    expect(f.row('AgentAppend').facts.callable).toBe(false);
    expect(state.defs.map(t=>t.name)).toContain('AgentAppend');
    f.done();
  });
  it('Codex discovers a deferred skill, loads its root once, rejects arbitrary paths and revokes old references',async()=>{
    const f=await fixture('codex');
    expect(f.boot.resources.cosyeeTools.filter(t=>t.name==='Skill')).toHaveLength(1);
    await expect(f.call('Skill',{skill:'contracts'})).rejects.toThrow();
    f.edit('contracts','deferred');
    const id=f.row('contracts').id;
    const selected=await f.call('CapabilitySearch',{query:'合同',type:'skill'});
    expect(JSON.stringify(selected)).toContain('contracts');
    expect(JSON.stringify(selected)).not.toContain(id);
    expect(JSON.stringify(selected)).not.toContain('private-fixture-document');
    expect(f.session.delegateVersion('contracts',f.request.cwd)).toBeTruthy();
    expect(f.session.delegateVersion('contracts',join(f.request.cwd,'other'))).toBeUndefined();
    await expect(f.call('Skill',{skill:'contracts',path:'refs/a.md'})).rejects.toThrow();
    const doc=JSON.stringify(await f.call('Skill',{skill:'contracts'}));
    expect(doc).not.toContain('Base directory');
    expect(doc).toContain(f.dir.replaceAll('\\','/'));
    expect(doc).not.toMatch(/SKILL_DIR|description:/);
    expect(doc.match(/private-fixture-document/g)).toHaveLength(1);
    await expect(f.call('Skill',{skill:'contracts'})).rejects.toThrow();
    f.session.endTurn();
    f.edit('contracts','disabled');
    await expect(f.call('Skill',{skill:id})).rejects.toThrow();
    expect(f.session.delegateVersion('contracts',f.request.cwd)).toBeUndefined();
    expect(JSON.stringify(await f.call('CapabilitySearch',{query:'合同'}))).not.toContain('contracts');
    await expect(f.call('CapabilitySearch',{query:'查询',command:'forbidden'})).rejects.toThrow();
    expect(JSON.stringify(f.session.activity())).not.toContain('private-fixture-document');
    f.done();
  });
  it.each(['claude','codex'] as const)('rejects a stopped, denied or stale %s invocation without re-dispatch',async engine=>{
    const f=await fixture(engine);
    await expect(f.call('AgentAppend',{session_id:'other',message:'internal'},AbortSignal.abort())).rejects.toThrow();
    f.deny();
    await expect(f.call('AgentAppend',{session_id:'other',message:'internal'})).rejects.toThrow();
    expect(f.send).not.toHaveBeenCalled();
    f.switchAccount();
    await expect(f.call('CapabilitySearch',{query:'表格'})).rejects.toThrow();
    f.done();
  });
  it('preserves evidence of a write that finished despite cancellation and never returns its protected payload',async()=>{
    const f=await fixture('codex');
    let finish!:()=>void;
    const written=vi.fn();
    const request=f.session.invoke('AgentAppend',undefined,async()=>{
      written();
      await new Promise<void>(r=>{finish=r});
      return {isError:false,secret:'must not return'};
    });
    expect(written).toHaveBeenCalledOnce();
    f.deny();
    expect(f.session.activity().at(-1)?.stage).toBe('cancel-requested');
    finish();
    await expect(request).rejects.toThrow();
    expect(f.session.activity().at(-1)).toMatchObject({stage:'success',sideEffectsPossible:true,resultWithheld:true});
    expect(JSON.stringify(f.session.activity())).not.toContain('must not return');
    expect(written).toHaveBeenCalledOnce();
    f.done();
  });
});

it('invalidates both the local index and the pending activation when authorization changes',async()=>{
  const f=await fixture('codex');
  try {
    f.edit('contracts','deferred');
    const input={query:'合同',type:'skill' as const};
    const before=await f.session.search(input);
    expect(before.hits.map(x=>x.id)).toContain(f.row('contracts').id);
    const guard=f.session.guardHits(before.hits);
    guard();
    f.edit('contracts','disabled');
    expect(guard).toThrow();
    expect((await f.session.search(input)).hits).toEqual([]);
    f.switchAccount();
    await expect(f.session.search(input)).rejects.toThrow();
  } finally { f.done(); }
});

describe('observed tool terminal states',()=>{
  it.each(['confirmed','corrected','timeout','cancelled'] as const)('preserves %s without inferring a result from the payload',async outcome=>{
    const privateText='private timeout: cancelled';
    const f=await fixture('claude');
    try {
      await f.session.invoke('AgentAppend',new AbortController().signal,async (_,op)=>{
        op.waiting();
        op.answered(outcome);
        return { isError: false, content: privateText };
      });
      const events=f.session.activity();
      const terminal=outcome==='timeout'||outcome==='cancelled'?outcome:'success';
      expect(events.map(e=>e.stage)).toEqual(['running','waiting',terminal]);
      expect(new Set(events.map(e=>e.correlation)).size).toBe(1);
      expect(JSON.stringify(events)).not.toContain(privateText);
    } finally { f.done() }
  });
  it.each(['caller','revoked','timeout'] as const)('distinguishes a rejected call after %s',async cause=>{
    const f=await fixture('codex');
    const c=new AbortController();
    try {
      const job=f.session.invoke('AgentAppend',c.signal,async signal=>{
        if(cause==='timeout')throw fault('TIMEOUT','private external failure');
        await new Promise<void>(r=>signal.addEventListener('abort',()=>r(),{once:true}));
        throw fault('CANCELLED','private external failure');
      });
      if(cause==='caller')c.abort();
      if(cause==='revoked')f.deny();
      await expect(job).rejects.toThrow();
      const events=f.session.activity();
      expect(events.map(e=>e.stage)).toEqual(cause==='timeout'?['running','timeout']:
        ['running','cancel-requested',cause==='caller'?'cancelled':'denied']);
      expect(events.at(-1)?.sideEffectsPossible).toBe(true);
      expect(JSON.stringify(events)).not.toContain('private external failure');
    } finally { f.done() }
  });
});
