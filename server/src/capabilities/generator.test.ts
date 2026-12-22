import { describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import type { CachePoint, SubagentAccountOption } from '@cosyee/shared';
import type { TextRouteStep, TranslateCreateOptions, TranslateRun } from '../translate/engine.js';
import { KeywordRoutes, type KeywordRunner } from './generator.js';
import { CapabilityService } from './service.js';

const item = {name:'contracts',description:'合同归档'};
function setup() {
  const scope={session:'one',environment:'local',project:'private',account:'main',engine:'pi'};
  const rows:SubagentAccountOption[]=[
    {backend:'pi',group:'pi',id:'main',label:'private-user@example.com'},
    {backend:'claude',group:'claude',id:'isolated',label:'private'},
  ];
  let generation=10;
  let step: TextRouteStep|null = {group:'claude',backend:'claude',model:'low'};
  const run = vi.fn(async (req:TranslateRun) => {
    req.onUsage?.({id:'usage'} as CachePoint,{backend:'claude',account:'isolated'});
    return {text:'["协议","签约"]'};
  });
  const disposed=vi.fn(), usage=vi.fn();
  const adjustments:{-readonly [K in keyof KeywordRunner]?:KeywordRunner[K]}={};
  const create=vi.fn((account:string, route:TextRouteStep, _opts?:TranslateCreateOptions):KeywordRunner=>({
    accountId:account, accountGeneration:generation, accountCurrent:()=>true,
    accountFamily:account==='main'?'pi':'claude', oneShot:true,
    ready:Promise.resolve(),exited:Promise.resolve('done'),dispose:disposed,run,...adjustments,
  }));
  const routes=new KeywordRoutes({accounts:()=>rows,auxiliary:()=>step,generation:()=>generation,
    factory:account=>({create:(route,opts)=>create(account,route,opts)}), onUsage:usage, timeoutMs:2000});
  return {routes,scope,rows,run,create,disposed,usage,adjustments, target:()=>routes.forScope(scope),
    change:()=>{generation++}, select:(value:typeof step)=>{step=value}};
}
const signal=()=>new AbortController().signal;

describe('keyword generation uses only explicitly admitted one-shot routes',()=>{
  it('uses the original isolated text runner without chat history or automatic fallback and reports usage',async()=>{
    const f=setup();
    expect(f.target().recent).toBeUndefined();
    expect(f.create).not.toHaveBeenCalled();
    const metadata={...item,body:'never-send',history:['conversation'],account:'private'};
    const a=f.target().auxiliary!;
    expect(a.label).not.toMatch(/private|isolated/);
    expect(await a.generate(metadata,signal())).toEqual(['协议','签约']);
    expect(f.create).toHaveBeenCalledWith('isolated',{backend:'claude',group:'claude',model:'low'},
      {rawMessage:true,systemPrompt:expect.any(String)});
    expect(JSON.parse(f.run.mock.calls[0][0].text)).toEqual(item);
    expect(f.usage).toHaveBeenCalledTimes(1);
    expect(f.disposed).toHaveBeenCalledTimes(1);
    f.routes.succeeded(f.scope,'small');
    const fallback=f.target().recent!;
    expect(fallback.label).not.toContain('@');
    await fallback.generate(item,signal());
    expect(f.create.mock.calls[1].slice(0,2)).toEqual(['main',{backend:'pi',group:'pi',model:'small'}]);
    expect(f.usage).toHaveBeenCalledTimes(1);
    expect(f.routes.forScope({...f.scope,project:'other'}).recent).toBeUndefined();
    expect(f.routes.forScope({...f.scope,account:'other'}).recent).toBeUndefined();
    f.routes.succeeded(f.scope,null);
    await expect(fallback.generate(item,signal())).rejects.toThrow();
    expect(f.create).toHaveBeenCalledTimes(2);
  });
  it('refuses ambiguous, pooled, unpinned, stale and capability-incompatible routes',async()=>{
    const f=setup(), a=f.target().auxiliary!;
    f.rows.push({...f.rows[1],id:'other'});
    expect(f.target().auxiliary).toBeUndefined();
    await expect(a.generate(item,signal())).rejects.toThrow();
    f.rows[1].delegateDefault=true;
    f.adjustments.oneShot=false;
    await expect(a.generate(item,signal())).rejects.toThrow();
    Object.assign(f.adjustments,{oneShot:true,accountId:'other'});
    await expect(a.generate(item,signal())).rejects.toThrow();
    expect(f.disposed).toHaveBeenCalledTimes(2);
    expect(f.run).not.toHaveBeenCalled();
    f.change();
    await expect(a.generate(item,signal())).rejects.toThrow();
    f.select({backend:'codex',group:'codex',model:'small'});
    f.rows.push({backend:'codex',group:'codex',id:'x',label:'x'});
    expect(f.target().auxiliary).toBeUndefined();
    f.select({backend:'pi',group:'pi',model:null});
    expect(f.target().auxiliary).toBeUndefined();
  });
  it('rejects late answers, cancellation, prose and malformed or sensitive keywords',async()=>{
    const f=setup(), a=f.target().auxiliary!;
    for(const text of ['prose','{"list":[]}','["<script>"]','["https://example.com"]','["sk-000000000000000"]']){
      f.run.mockResolvedValueOnce({text});
      await expect(a.generate(item,signal())).rejects.toThrow();
    }
    const stop=new AbortController();
    f.run.mockImplementationOnce(async()=>{stop.abort();return {text:'["未生效"]'}});
    await expect(a.generate(item,stop.signal)).rejects.toThrow();
    f.run.mockImplementationOnce(async()=>{f.change();return {text:'["旧结果"]'}});
    await expect(a.generate(item,signal())).rejects.toThrow();
    expect(f.disposed).toHaveBeenCalledTimes(7);
  });
  it('retains independent consent and user edits while an auxiliary request fails over to the admitted main model',async()=>{
    const f=setup();
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'cosyee-cap-words-'));
    const service=new CapabilityService({state:path.join(root,'state'),routes:s=>f.routes.forScope(s),
      succeeded:(s,m)=>f.routes.succeeded(s,m)});
    const project=path.join(root,'project');
    fs.mkdirSync(project);
    const session=service.open({current:()=>({...f.scope,project}), home:root, active:()=>true, allowed:()=>true,
      plan:()=>false, modes:()=>({}), native:()=>[]});
    const offer=(description:string)=>session.offer([{name:'vault_search',description,inputSchema:{type:'object'}}]);
    offer('搜索账号');
    expect(session.view().settings.allowAuxiliary).toBe(false);
    expect(f.create).not.toHaveBeenCalled();
    service.succeeded(session,'mini');
    const v=session.view();
    f.run.mockRejectedValueOnce(Error('fixture unavailable'));
    const allowed=session.configure({...v.settings,allowAuxiliary:true,allowRecent:true,
      consentVersion:v.consentVersion,revision:v.revision});
    for(let i=0;i<4;i++) session.view();
    await vi.waitFor(()=>expect(session.view().items[0]?.keywordSource).toBe('recent'));
    expect(f.create.mock.calls.map(c=>c[0])).toEqual(['isolated','main']);
    expect(session.view().revision).toBe(allowed.revision);
    const hand=session.edit({id:allowed.items[0].id,keywords:['合同检索'],revision:allowed.revision});
    offer('改变简介');
    expect(session.view().items[0].keywords).toEqual(['合同检索']);
    expect(f.create).toHaveBeenCalledTimes(2);
    f.change();
    expect(session.view().settings).toMatchObject({allowAuxiliary:false,allowRecent:false});
    session.edit({revision:session.view().revision,id:hand.items[0].id,keywords:null});
    expect(session.view().items[0].keywordSource).toBe('local');
    expect(f.create).toHaveBeenCalledTimes(2);
    service.close();
  });
});

function authorizedProject() {
  const f=setup(), root=fs.mkdtempSync(path.join(os.tmpdir(),'cosyee-keyword-scope-'));
  const service=new CapabilityService({state:path.join(root,'state'),routes:s=>f.routes.forScope(s)});
  const project=path.join(root,'project');
  fs.mkdirSync(project);
  const session=service.open({current:()=>({...f.scope,project}),home:root,active:()=>true,allowed:()=>true,
    plan:()=>false,modes:()=>({}),native:()=>[]});
  session.offer([{name:'vault_search',description:'查找登录账号',inputSchema:{type:'object'}}]);
  const allow=(value:boolean)=>{
    const v=session.view();
    return session.configure({...v.settings,allowAuxiliary:value,revision:v.revision,consentVersion:v.consentVersion});
  };
  return {...f,session,allow,service};
}

it('withdraws generated hints when the approved route or consent changes, without losing the manual override',async()=>{
  const f=authorizedProject();
  try {
    f.allow(true);
    await vi.waitFor(()=>expect(f.session.view().items[0].keywordSource).toBe('auxiliary'));
    expect(f.session.summary()).toContain('协议');
    const disabled=f.allow(false);
    expect(disabled.items[0].keywordSource).toBe('local');
    expect(f.session.summary()).not.toContain('协议');
    expect((await f.session.search({query:'签约'})).hits).toEqual([]);
    f.select({group:'claude',backend:'claude',model:'new'});
    f.allow(true);
    await vi.waitFor(()=>expect(f.session.view().items[0].keywordSource).toBe('auxiliary'));
    f.change();
    const changed=f.session.view();
    expect(changed.settings.allowAuxiliary).toBe(false);
    expect(changed.items[0].keywordSource).toBe('local');
    expect(f.create).toHaveBeenCalledTimes(2);
    f.session.edit({id:changed.items[0].id,revision:changed.revision,keywords:['手动词']});
    expect(f.allow(false).items[0].keywords).toEqual(['手动词']);
  } finally { f.service.close() }
});

it('stops only the retired generator and never persists its late result or a permanent failure on another account',async()=>{
  const f=authorizedProject();
  let finish!:()=>void;
  const waiting=new Promise<void>(r=>{finish=r});
  f.run.mockImplementationOnce(async()=>{await waiting;return {text:'["过期词"]'}});
  try{
    f.allow(true);
    await vi.waitFor(()=>expect(f.run).toHaveBeenCalledOnce());
    const abort=f.run.mock.calls[0][0].signal!;
    f.service.forgetAccounts(id=>id==='unrelated');
    expect(abort.aborted).toBe(false);
    f.service.forgetAccounts(id=>id==='isolated');
    f.change();
    expect(abort.aborted).toBe(true);
    finish();
    await vi.waitFor(()=>expect(f.disposed).toHaveBeenCalledOnce());
    expect(f.session.view().items[0].keywordSource).toBe('local');
    f.allow(true);
    await vi.waitFor(()=>expect(f.session.view().items[0].keywordSource).toBe('auxiliary'));
    expect(f.session.view().items[0].keywords).not.toContain('过期词');
    expect(f.create).toHaveBeenCalledTimes(2);
  } finally { finish(); f.service.close() }
});

it('deduplicates failures for one approved destination, while a newly approved model can recover',async()=>{
  const f=authorizedProject();
  f.run.mockRejectedValueOnce(Error('one offline service failure'));
  try {
    f.allow(true);
    await vi.waitFor(()=>expect(f.disposed).toHaveBeenCalledOnce());
    for(let i=0;i<3;i++)expect(f.session.view().items[0].keywordSource).toBe('local');
    expect(f.run).toHaveBeenCalledOnce();
    f.select({group:'claude',backend:'claude',model:'second'});
    f.allow(true);
    await vi.waitFor(()=>expect(f.session.view().items[0].keywordSource).toBe('auxiliary'));
    expect(f.run).toHaveBeenCalledTimes(2);
  } finally { f.service.close() }
});

it.each(['accountFamily', 'accountGeneration', 'accountCurrent'] as const)(
  'never sends metadata without %s evidence', async key => {
    const f = setup();
    Object.assign(f.adjustments, { [key]: undefined });
    await expect(f.target().auxiliary!.generate(item, signal())).rejects.toThrow();
    expect(f.run).not.toHaveBeenCalled();
    expect(f.disposed).toHaveBeenCalledTimes(1);
  },
);
