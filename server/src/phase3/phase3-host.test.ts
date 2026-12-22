import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect,it,vi } from 'vitest';
import { createLocalDualRuntime } from '../engine/host/assemble.js';
import { CapabilityService } from '../capabilities/service.js';
import { createAppTools,type AppToolContext } from '../engine/host/appTools.js';
import { agentNames,type AgentAccess,type AgentPorts } from '../delegate/phase3-tools.contract.js';

it.each(['codex','pi'] as const)('binds five tools through %s host with live revocation and disposal',async engine=>{
  const cwd=mkdtempSync(join(tmpdir(),'p3-host-'));
  const sessionId='S',accountId='A';
  const scope={sessionId,accountId,role:'main',projectId:'P',revision:'v1'};
  const access:AgentAccess={...scope,cwd,local:'local',subagent:false,plan:false,enabled:agentNames,
    defaultType:'verify',routes:[{type:'verify',detail:'mock',machine:'local',engine,model:'m',effort:'medium',
      account:'A',quota:null,active:0,capacity:2,modes:['delegate'],skills:[]}]};
  let allowed=true,plan=false,nativeSafe=true;
  const start=vi.fn(async()=>({sessionId:'D',taskId:'T',attemptId:'A1'}));
  const ports:AgentPorts={
    current:()=>access,authorize:()=>allowed,start,
    target:()=>({sessionId:'D',relation:'delegate',version:'T',running:true}),
    append:async()=>({messageId:'M'}),cancel:async()=>true,
    read:async resultId=>({resultId,terminal:true,text:'fixture'}),
  };
  let lifetime:AbortSignal|undefined;
  let tools!:ReturnType<typeof createAppTools>;
  const runtime=createLocalDualRuntime({
    database:join(cwd,'registry.sqlite'),
    accounts:{listAsync:vi.fn(),dirFor:vi.fn(),activeId:vi.fn(),subagentClaudeId:vi.fn(),sessionAccountState:vi.fn(),resolveApi:vi.fn()},
    codexAccounts:{list:vi.fn(),accountFor:vi.fn()},
    createAppTools:options=>(tools=createAppTools(options)),
    phase3:(_,signal)=>{lifetime=signal;return {scope,ports,permitLegacy:()=>allowed,nativeAgentsDisabled:()=>nativeSafe};},
  });
  let currentHost=tools;
  const caps=new CapabilityService({state:join(cwd,'state')});
  const session=caps.open({current:()=>({engine,account:accountId,session:sessionId,project:cwd,environment:'local'}),
    allowed:()=>true,active:()=>true,native:()=>[],home:cwd,modes:()=>({}),plan:()=>plan,status:()=>currentHost.inspect(sessionId)});
  const dispatchLegacy=vi.fn(async()=>({content:[]}));
  const ctx:AppToolContext={engine,accountId,onNativeId:vi.fn(),init:{sessionId,cwd,isNew:true,
    account:{id:accountId,dir:cwd},config:{model:'m',effort:'medium',permissionMode:'auto'},
    hooks:{onEvent:vi.fn(),onSettings:vi.fn(),onStatus:vi.fn(),onTurnEnd:vi.fn(),onExit:vi.fn()},
    delegateJobs:{callTool:dispatchLegacy} as unknown as NonNullable<AppToolContext['init']['delegateJobs']>,
    capabilities:session,sessionSend:vi.fn(async()=>({ok:false as const,error:'offline'}))}};
  const bad=vi.fn(()=>{throw Error('broken binding');});
  const broken=createAppTools({phase3:(_,s)=>{lifetime=s;return bad();}});
  expect(()=>broken.register(ctx)).toThrow(/broken binding/);
  expect(lifetime?.aborted).toBe(true);
  const invalid=createAppTools({phase3:()=>({scope:{...scope,accountId:'other'},ports,permitLegacy:()=>false,nativeAgentsDisabled:()=>true})});
  expect(()=>invalid.register(ctx)).toThrow();
  const untouched=broken.register({...ctx,engine:'claude'});
  untouched();
  expect(bad).toHaveBeenCalledTimes(1);
  const defaults=createAppTools({});
  currentHost=defaults;
  const off=defaults.register(ctx);
  try {
    const idle=await defaults.resources.resolve({sessionId,cwd,accountId,type:engine,kind:'chat',ephemeral:false,unattended:false});
    expect(idle.resources.cosyeeTools.some(t=>agentNames.some(name=>name===t.name))).toBe(false);
    await expect(defaults.callTool({sessionId,name:'AgentStart',args:{},toolUseId:'no-binding'})).rejects.toBeDefined();
  } finally {off();currentHost=tools;}
  nativeSafe=false;
  expect(()=>tools.register(ctx)).toThrow(/isolation/);
  expect(lifetime?.aborted).toBe(true);
  nativeSafe=true;
  const release=tools.register(ctx);
  const call=(name:string,args:Record<string,unknown>={},subagent=false)=>
    tools.callTool({sessionId,name,args,subagent,toolUseId:'use-'+name});
  try {
    const r=await tools.resources.resolve({sessionId,cwd,accountId,type:engine,kind:'chat',ephemeral:false,unattended:false});
    expect(r.resources.cosyeeTools.map(t=>t.name)).toEqual(expect.arrayContaining([...agentNames,'session_send']));
    const input={description:'test',message:'task'};
    for(const [name,args] of [['AgentList',{}],['AgentStart',input],['AgentAppend',{sessionId:'D',message:'more'}],
      ['AgentCancel',{sessionId:'D'}],['AgentResult',{resultId:'R'}]] as const)
      expect((await call(name,args)).isError,name).not.toBe(true);
    const read=ports.read;
    ports.read=async(...args)=>{const page=await read(...args);allowed=false;return page;};
    const denied=await call('AgentResult',{resultId:'late'});
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).not.toContain('fixture');
    ports.read=read;
    allowed=true;
    const legacy={session_id:'D',message:'legacy',mode:'queue'};
    await call('session_send',legacy);
    expect(ctx.init.sessionSend).toHaveBeenCalledWith(sessionId,legacy);
    nativeSafe=false;
    await expect(call('AgentStart',input)).rejects.toBeDefined();
    await expect(call('session_send',legacy)).rejects.toBeDefined();
    nativeSafe=true;
    access.cwd=cwd+'-other';
    await expect(call('AgentList')).rejects.toBeDefined();
    access.cwd=cwd;
    ctx.deny=()=>['mcp__cosyee__AgentStart'];
    await expect(call('AgentStart',input)).rejects.toBeDefined();
    ctx.deny=()=>[];
    allowed=false;
    await expect(call('session_send',legacy)).rejects.toBeDefined();
    expect(ctx.init.sessionSend).toHaveBeenCalledTimes(1);
    for(const name of ['delegate','delegate_send','delegate_stop','delegate_result','delegate_agents']) {
      await expect(call(name)).rejects.toBeDefined();
    }
    expect(dispatchLegacy).not.toHaveBeenCalled();
    expect((await call('AgentStart',input)).isError).toBe(true);
    allowed=true;
    await expect(call('AgentStart',input,true)).rejects.toBeDefined();
    access.revision='v2';
    await expect(call('AgentList')).rejects.toBeDefined();
    access.revision='v1';
    plan=true;
    ctx.init.config.permissionMode='plan';
    await expect(call('AgentStart',input)).rejects.toBeDefined();
    expect(start).toHaveBeenCalledTimes(1);
    release();
    expect(lifetime?.aborted).toBe(true);
    await expect(call('AgentList')).rejects.toBeDefined();
    const unregister=tools.register(ctx);
    release();
    expect(lifetime?.aborted).toBe(false);
    unregister();
    expect(lifetime?.aborted).toBe(true);
  } finally {release();caps.close();await runtime.dispose();}
});

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { Storage } from '../storage/index.js';
import { deliveryJournal } from '../collab/phase3-mail.js';
import { offlineDelivery } from './phase3-offline-host.js';

it('keeps a committed claim after a fixture writer dies before ack commit',async()=>{
  const store=new Storage('instance');
  const file=String(store.sql('PRAGMA database_list').get()?.file);
  const input={id:'M',source:'S',envelope:'destination=child;body=mock'};
  deliveryJournal(store);
  const lease=pathToFileURL(join(process.cwd(),'src/phase3/phase3-lease.ts')).href;
  const child=spawn(process.execPath,['--input-type=module','-e',`
    import {DatabaseSync} from 'node:sqlite';
    import {createHash} from 'node:crypto';
    import {acquireDeliveryLease} from ${JSON.stringify(lease)};
    const file=process.argv[1], input=JSON.parse(process.argv[2]);
    const release=acquireDeliveryLease(file);
    const db=new DatabaseSync(file);
    const digest=createHash('sha256').update(JSON.stringify([input.source,input.envelope])).digest('hex');
    db.prepare('INSERT INTO delivery_proofs(id,digest) VALUES(?,?)').run(input.id,digest);
    db.exec('BEGIN IMMEDIATE; UPDATE delivery_proofs SET complete=1');
    process.send('ready');
    setTimeout(()=>{db.close();release();process.exit(2)},12000);
  `,file,JSON.stringify(input)],{stdio:['ignore','ignore','inherit','ipc'],windowsHide:true});
  const exited=once(child,'exit');
  const handle=vi.fn(async()=>({...input,state:'handled' as const}));
  let ack=false;
  const ports={handle,receipt:async()=>ack?{...input,state:'handled' as const}:undefined};
  try {
    const ready=await Promise.race([once(child,'message'),exited]);
    expect(ready[0]).toBe('ready');
    expect(()=>offlineDelivery(store,ports)).toThrow(/occupied/);
    expect(child.kill('SIGKILL')).toBe(true);
    await exited;
    expect(store.sql('SELECT complete FROM delivery_proofs').get()?.complete).toBe(0);
    const recovered=offlineDelivery(store,ports);
    try {
      expect(await recovered.deliver(input)).toBe('review');
      ack=true;
      expect(await recovered.deliver(input)).toBe('complete');
      expect(await recovered.deliver(input)).toBe('duplicate');
      expect(handle).not.toHaveBeenCalled();
    } finally { recovered.close(); }
  } finally {
    if(child.exitCode===null && !child.killed && child.signalCode===null) child.kill('SIGKILL');
    await exited;
    store.close();
  }
},20000);

import { canonicalCosyeeToolName, filterDisabledToolsForEngine } from '@cosyee/shared';
import { toolAllowed } from '../engine/resources/tools.js';
import { hostedDefinition, hostedName } from '../engine/tools/hosted.js';
import { eagerBridgeTool } from '../engine/kit/catalog.js';

it.each(agentNames)('enforces both spellings of %s without claiming a foreign MCP', name => {
  const canonical = 'mcp__cosyee__' + name;
  const foreign = 'mcp__external__' + name;
  expect(canonicalCosyeeToolName(name)).toBe(canonical);
  expect(hostedName(foreign)).toBeUndefined();
  expect(toolAllowed({disable:[name]},foreign)).toBe(true);
  for (const engine of ['pi','codex']) {
    expect(filterDisabledToolsForEngine([name,canonical],engine)).toEqual([canonical]);
    expect(toolAllowed({disable:[canonical]},name)).toBe(false);
    expect(toolAllowed({disable:[name]},canonical)).toBe(false);
  }
  expect(eagerBridgeTool(name)).toBe(true);
  expect(hostedDefinition({name:canonical,category:'agent',description:'agent',inputSchema:{type:'object'}})).toMatchObject({
    name,mainOnly:true,permission:['AgentList','AgentResult'].includes(name)?'read':'write',
  });
});
