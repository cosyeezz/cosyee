import { describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import type { CapabilityMode, DecisionEndpoint } from '@cosyee/shared';
import { CapabilityService } from './service.js';
import type { CapabilityHost, CapabilitySession } from './session.js';
import { digest, scopedCapabilityId } from './access.js';
import { Preferences } from './preferences.js';
import { discoveryPrompt, documentText, searchText } from './bridge.js';

function prepare(engine='pi', environment='fixture') {
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'cosyee-cap-scope-'));
  const dir=(...parts:string[])=>{const d=path.join(base,...parts);fs.mkdirSync(d,{recursive:true});return d};
  const project=dir('project'), home=dir('home');
  const folder=dir('project','.agents','skills','archive');
  const write=(desc:string)=>fs.writeFileSync(path.join(folder,'SKILL.md'),
    '---\nname: archive\ndescription: '+desc+'\n---\ninternal-body \x24{SKILL_DIR}/references/pdf.md');
  write('离线合同归档');
  let account='A', allowed=true;
  const binding=()=>({engine, account, project, session:'room', environment});
  const request=vi.fn(async()=>({answers:{q0:{type:'binary',value:true}}}));
  const state=dir('state');
  const service=new CapabilityService({state,transport:request});
  const host:CapabilityHost={
    current:binding, home, modes:()=>({}),
    allowed:()=>allowed, native:()=>[], active:()=>true,
  };
  const session=service.open(host);
  session.offer([{name:'vault_save',description:'保存凭据',inputSchema:{type:'object'}},
    {name:'vault_search',description:'搜索凭据',inputSchema:{type:'object'}}]);
  function change(name:string,mode:CapabilityMode) {
    const v=session.view();
    return session.edit({revision:v.revision,id:v.items.find(x=>x.name===name)!.id,mode});
  }
  return {state,request,host,home,session,service,folder,project,write,change,
    switchAccount:()=>{account='B'}, revoke:()=>{allowed=false}};
}
function list(s:CapabilitySession){return s.view().items}
describe('session capability service',()=>{
  it.each(['x'.repeat(100_001), '${SKILL_DIR}/a '.repeat(3_000)].map((body,i)=>({body,kind:i?'展开后':'原始'})))('$kind 超长正文不登记成功或重复交付',({body})=>{
    const {session,folder,change,write}=prepare('pi','local');
    fs.writeFileSync(path.join(folder,'SKILL.md'),'---\nname: archive\ndescription: archive\n---\n'+body);
    change('archive','deferred');
    expect(()=>documentText(session,{skill:'archive'})).toThrow();
    expect(session.activity().at(-1)?.stage).toBe('error');
    expect(()=>session.resolveSkillReference('local','archive','references/pdf.md')).toThrow();
    write('离线合同归档');
    expect(documentText(session,{skill:'archive'})).toContain('internal-body');
  });
  it('resolves only explicit local references after delivery, never granting Read',()=>{
    const {session,host,folder,change,write}=prepare('pi','local');
    const refs=path.join(folder,'references');
    fs.mkdirSync(refs);
    const file=path.join(refs,'pdf.md');
    fs.writeFileSync(file,'private-body `references/nested.md`');
    fs.writeFileSync(path.join(refs,'nested.md'),'nested');
    const resolve=(ref='references/pdf.md',site='local')=>session.resolveSkillReference(site,'archive',ref);
    change('archive','deferred');
    expect(()=>resolve()).toThrow('技能参考文件不可用');
    expect(documentText(session,{skill:'archive'}).trim()).toBe('internal-body '+file.replaceAll('\\','/'));
    expect(resolve()).toEqual({target:file,maxBytes:16384});
    for(const ref of ['references/nested.md','../references/pdf.md','references/../SKILL.md',file,'references/pdf.md:secret','references\\pdf.md']) {
      expect(()=>resolve(ref)).toThrow('技能参考文件不可用');
    }
    expect(()=>resolve(undefined,'vm')).toThrow('技能参考文件不可用');
    host.allowed=(_,name)=>name!=='Read';
    expect(()=>resolve()).toThrow('技能参考文件不可用');
    host.allowed=()=>true;
    fs.writeFileSync(file,'x'.repeat(16385));
    expect(()=>resolve()).toThrow('技能参考文件不可用');
    fs.unlinkSync(file);
    fs.linkSync(path.join(refs,'nested.md'),file);
    expect(()=>resolve()).toThrow('技能参考文件不可用');
    fs.unlinkSync(file);
    fs.writeFileSync(file,'ok');
    expect(resolve().target).toBe(file);
    write('changed');
    expect(()=>resolve()).toThrow('技能参考文件不可用');
    session.endTurn();
    write('离线合同归档');
    expect(()=>resolve()).toThrow('技能参考文件不可用');
  });
  it('rejects linked reference directories and foreign bindings',()=>{
    for(const environment of ['local','vm']) {
      const {session,folder,change,home}=prepare('pi',environment);
      fs.writeFileSync(path.join(home,'pdf.md'),'outside');
      const refs=path.join(folder,'references');
      fs.symlinkSync(home,refs,'junction');
      change('archive','deferred');
      documentText(session,{skill:'archive'});
      const resolve=()=>session.resolveSkillReference('local','archive','references/pdf.md');
      expect(resolve).toThrow('技能参考文件不可用');
      fs.unlinkSync(refs);
      fs.mkdirSync(refs);
      fs.writeFileSync(path.join(refs,'pdf.md'),'ok');
      if(environment==='vm') expect(resolve).toThrow('技能参考文件不可用');
      else {
        change('archive','disabled');
        expect(resolve).toThrow('技能参考文件不可用');
      }
    }
  });
  it('persists and clears agent preferences independently',()=>{
    const state=fs.mkdtempSync(path.join(os.tmpdir(),'cosyee-policy-')),key=digest('policy');
    const id=(name:string)=>scopedCapabilityId(key,{name,origin:'host',range:'session',kind:'tool',provider:'cosyee'});
    const before=new Preferences(state,key);
    before.update(id('AgentAppend'),'disabled');
    before.update(id('AgentStart'),'resident');
    const after=new Preferences(state,key);
    expect(after.mode(id('AgentAppend'))).toBe('disabled');
    expect(after.mode(id('AgentResult'))).toBeUndefined();
    after.update(id('AgentAppend'),null);
    const cleared=new Preferences(state,key);
    expect(cleared.mode(id('AgentAppend'))).toBeUndefined();
    expect(cleared.mode(id('AgentStart'))).toBe('resident');
  });
  it('keeps private identities out of discovery and returns only the requested standalone instructions', async()=>{
    const {session,folder,change}=prepare();
    fs.writeFileSync(path.join(folder,'SKILL.md'),'---\nname: archive\ndescription: 合同归档\n---\n核对合同日期。');
    change('archive','deferred');
    const prompt=discoveryPrompt(session,true);
    expect(prompt).toContain('CapabilitySearch');
    expect(prompt).not.toContain('mcp__');
    expect(discoveryPrompt(session,false)).toBe('');
    const results=JSON.parse(await searchText(session,{query:'合同归档',type:'skill'}));
    expect(results).toEqual([{name:'archive',kind:'skill',description:'合同归档',use:'Skill({skill:"archive"})'}]);
    expect(documentText(session,{skill:'archive'}).trim()).toBe('核对合同日期。');
    change('archive','disabled');
    expect(await searchText(session,{query:'合同归档',type:'skill'})).toBe('[]');
    expect(()=>documentText(session,{skill:'archive'})).toThrow();
  });

  it('does not promote new shared skills. Search never returns a body and loading uses execution roots',async()=>{
    const {session,folder,change}=prepare();
    const initial=list(session).find(v=>v.name==='archive')!;
    expect(initial.mode).toBe('manual');
    expect(session.summary()).not.toContain('归档');
    expect((await session.search({query:'归档'})).hits).toEqual([]);
    expect(()=>session.load('archive')).toThrow();
    change('archive','deferred');
    const res=await session.search({query:'合同归档',type:'skill'});
    expect(res.hits[0]).toMatchObject({name:'archive',id:initial.id});
    expect(JSON.stringify(res)).not.toContain('internal-body');
    const doc=session.load(initial.id);
    expect(doc.root).toEqual(folder.replaceAll('\\','/'));
    expect(doc.body).toContain(doc.root+'/references/pdf.md');
    change('archive','disabled');
    expect(()=>session.load(initial.id)).toThrow();
    expect(session.view().events.at(-1)?.stage).toBe('denied');
  });

  it('binds manual claims to one trusted message and one turn, never to peer, injected text or stale input',()=>{
    const {session,service,change,switchAccount}=prepare();
    change('vault_save','manual');
    const t='/archive /archive @vault_save';
    expect(session.expand(t,'untrusted')).toBe(t);
    expect(session.permitsTool('vault_save')).toBe(false);
    service.accept('room','trusted',t);
    expect(session.expand(t+' ?','trusted')).not.toContain('internal-body');
    service.accept('room','second',t);
    expect(session.expand(t,'second').match(/internal-body/g)).toHaveLength(1);
    expect(session.expand(t,'second')).toBe(t);
    expect(session.permitsTool('vault_save')).toBe(true);
    expect(session.summary()).not.toContain('保存凭据');
    session.endTurn();
    expect(session.permitsTool('vault_save')).toBe(false);
    service.accept('room','third',t);
    switchAccount();
    expect(()=>session.expand(t,'third')).toThrow();
  });

  it.each([
    ['codex', '/archive 整理', false], ['codex', '请用 /archive 整理', true],
    ['claude', '请用 /archive 整理', false], ['pi', '/archive 整理', true],
  ])('%s 启动时已带的技能被点名（%s）时，只在引擎自己不展开的情况下补正文', (engine, text, appended) => {
    const { session, service } = prepare(engine);
    session.boot([], ['archive']);
    service.accept('room', 'named', text);
    const sent = session.expand(text, 'named');
    expect(sent.includes('internal-body')).toBe(appended);
    if (!appended) expect(sent).toBe(text);
  });

  it('retains only metadata and real tool receipt facts, revokes work, rejects stale versions',async()=>{
    const {session,change,revoke}=prepare();
    const first=session.view();
    const item=first.items.find(x=>x.name==='vault_save')!;
    expect(item.facts.visible).toBeNull();
    expect(item.facts.registered).toBeNull();
    const emit=vi.fn();
    session.onRefresh(emit);
    const run=new AbortController();
    const op=session.beginTool('vault_save',run.signal);
    op.waiting();
    expect(op.signal.aborted).toBe(false);
    change('vault_save','disabled');
    expect(op.signal.aborted).toBe(true);
    op.end('cancelled');
    op.end('success');
    const stages=session.view().events.filter(e=>e.name===item.name);
    expect(stages.map(s=>s.stage)).toEqual(['running','waiting','cancel-requested','cancelled']);
    expect(stages.at(-1)?.sideEffectsPossible).toBe(true);
    expect(emit).toHaveBeenCalled();
    expect(()=>session.edit({id:item.id,mode:'resident',revision:first.revision})).toThrow();
    change('vault_save','resident');
    revoke();
    expect(session.permitsTool('vault_save')).toBe(false);
    expect(()=>session.beginTool('vault_save')).toThrow();
    expect(JSON.stringify(session.view())).not.toContain('internal-body');
  });

  it('respects prior policy and isolates identical names, keyword overrides and stored scopes',()=>{
    const {session,state,service,host,change,write,project,revoke}=prepare();
    const v=change('archive','disabled');
    const id=v.items.find(x=>x.name==='archive')!.id;
    session.edit({revision:v.revision,id,keywords:['本人接管']});
    write('renamed');
    expect(list(session).find(x=>x.id===id)).toMatchObject({mode:'disabled',keywords:['本人接管']});
    const other=service.open({...host,current:()=>({...host.current(),session:'other',account:'B'})});
    expect(list(other).find(x=>x.name==='archive')?.id).not.toBe(id);
    expect(list(other).find(x=>x.name==='archive')?.mode).toBe('manual');
    expect(session.view().revision).not.toBe(digest(project));
    service.close();
    const fresh=new CapabilityService({state}).open(host);
    expect(list(fresh).find(x=>x.id===id)).toMatchObject({mode:'disabled',keywords:['本人接管']});
    revoke();
    expect(fresh.view().items.find(x=>x.id===id)?.facts.allowed).toBe(false);
    expect(()=>session.load(id)).toThrow();
  });

  it('only sends after destination-bound authorization, never includes manual or disabled items, cancels on edit',async()=>{
    const {session,service,request,change}=prepare();
    const endpoint:DecisionEndpoint={id:'demo',model:'basis',label:'受控',url:'https://example.invalid/api',
      protocol:'compatible',auth:'none',configured:false,timeoutMs:200,threshold:.5};
    service.decisions.configure([endpoint],{default:'demo'});
    change('vault_save','disabled');
    await session.search({query:'搜索凭据'});
    expect(request).not.toHaveBeenCalled();
    const v=session.view();
    session.configure({...v.settings,allowDecision:true,consentVersion:v.consentVersion,revision:v.revision});
    await session.search({query:'搜索凭据'});
    expect(request).toHaveBeenCalledOnce();
    expect(JSON.stringify(request.mock.calls)).not.toMatch(/archive|vault_save|internal-body|room/);
    service.decisions.configure([{...endpoint,url:'https://example.invalid/new'}],{default:'demo'});
    await session.search({query:'搜索凭据'});
    expect(request).toHaveBeenCalledOnce();
    expect(session.view().settings.allowDecision).toBe(false);
  });
});
it('an idle directory permits editing definitions but cannot inherit live receipts or handle calls',async()=>{
  const {service,session,host}=prepare('claude');
  session.close();
  const idle=service.open({...host,inventory:{vault:true},active:()=>false});
  const v=idle.view();
  const send=v.items.find(i=>i.name==='AgentAppend')!;
  expect(send.facts).toMatchObject({registered:null,visible:null,callable:null,searchable:false});
  expect(idle.permitsTool(send.name)).toBe(false);
  expect((await idle.search({query:'委派'})).hits).toEqual([]);
  idle.edit({id:send.id,mode:'disabled',revision:v.revision});
  const actual=service.open(host);
  actual.offer([{name:send.name,description:'会话传递',inputSchema:{type:'object'}}]);
  actual.boot([send.name]);
  expect(actual.view().items.find(i=>i.id===send.id)?.mode).toBe('disabled');
  expect(actual.permitsTool(send.name)).toBe(false);
  expect(()=>idle.view()).toThrow();
  service.close();
});

it.each(['edit','homonym'] as const)('rechecks skill hits after %s on the other side of an await',async action=>{
  const f=prepare();
  try {
    f.change('archive','deferred');
    const job=f.session.search({query:'合同归档',type:'skill'});
    if(action==='edit')f.write('另一个版本');
    else {
      const other=path.join(f.home,'.agents','skills','ARCHIVE');
      fs.mkdirSync(other,{recursive:true});
      fs.writeFileSync(path.join(other,'SKILL.md'),'---\nname: ARCHIVE\ndescription: unrelated\n---\nPrivate');
    }
    expect((await job).hits).toEqual([]);
    if(action==='homonym')expect(()=>f.session.load('archive')).toThrow();
  } finally { f.service.close() }
});
it.each(['reject','abort'] as const)('does not report a successful tool search before a native activation can %s',async how=>{
  const f=prepare();
  const c=new AbortController();
  try {
    f.change('vault_search','deferred');
    const activate=vi.fn(async (_names:string[])=>{
      if(how==='abort')c.abort();
      else throw Error('private driver message');
    });
    await expect(searchText(f.session,{query:'搜索凭据'},c.signal,activate)).rejects.toThrow();
    expect(activate).toHaveBeenCalledOnce();
    const events=f.session.activity();
    expect(new Set(events.map(e=>e.correlation)).size).toBe(1);
    expect(events.map(e=>e.stage)).toEqual(how==='abort'?['search','hit','cancel-requested','cancelled']:['search','hit','error']);
    expect(JSON.stringify(events)).not.toContain('private');
  } finally {f.service.close()}
});

describe('authorized discovery metadata boundaries',()=>{
  function example(description:string) {
    const f=prepare();
    f.session.offer([{name:'AgentStart',description,inputSchema:{type:'object'}}]);
    f.service.decisions.configure([{id:'local',model:'fixture',label:'受控',url:'https://example.invalid/fixture',
      protocol:'compatible',auth:'none',configured:false,timeoutMs:200,threshold:.5}],{default:'local'});
    f.change('archive','deferred');
    const v=f.session.view();
    f.session.configure({...v.settings,allowDecision:true,consentVersion:v.consentVersion,revision:v.revision});
    return f;
  }

  it('uses the authorized route for a full-length public description without sending the tail',async()=>{
    const f=example('分派子任务'+'单'.repeat(2035)+'END-MARK');
    try {
      expect(list(f.session).find(x=>x.name==='AgentStart')!.description).toHaveLength(2048);
      const result=await f.session.search({query:'委派',type:'tool'});
      expect(f.request).toHaveBeenCalledOnce();
      expect(JSON.stringify(f.request.mock.calls)).not.toMatch(/END-MARK|archive|internal-body/);
      expect(result).toMatchObject({method:'decision',hits:[{name:'AgentStart'}]});
    }finally{f.service.close()}
  });

  it('limits preflight to the selected type and refuses private metadata or queries in that scope',async()=>{
    const f=example('分派任务 '+ '单'.repeat(300)+' token=private-sample');
    try {
      const restricted=await f.session.search({query:'委派'});
      expect(restricted.method).toBe('bm25');
      await f.session.search({query:'https://example.invalid/path',type:'skill'});
      expect(f.request).not.toHaveBeenCalled();
      const res=await f.session.search({query:'归档',type:'skill'});
      expect(f.request).toHaveBeenCalledOnce();
      expect(res).toMatchObject({method:'decision',hits:[{name:'archive'}]});
      expect(JSON.stringify(f.request.mock.calls)).not.toMatch(/private-sample|AgentStart|internal-body/);
    }finally{f.service.close()}
  });
});

it('retires manual grants on host policy changes, including an unused grant, and records the real reason',()=>{
  const f=prepare();
  let permitted=true;
  f.host.allowed=(_kind,name)=>permitted||name!=='vault_save';
  try {
    f.change('vault_save','manual');
    f.change('vault_search','manual');
    const msg='@vault_save @vault_search';
    f.service.accept('room','one',msg);
    f.session.expand(msg,'one');
    expect(f.session.permitsTool('vault_save')).toBe(true);
    permitted=false;
    f.session.refresh();
    expect(()=>f.session.beginTool('vault_save')).toThrow();
    expect(f.session.activity().at(-1)).toMatchObject({stage:'denied',reason:'policy'});
    permitted=true;
    f.session.refresh();
    expect(f.session.permitsTool('vault_save')).toBe(false);
    expect(f.session.permitsTool('vault_search')).toBe(true);
    expect(()=>f.session.load('archive')).toThrow();
    expect(f.session.activity().at(-1)).toMatchObject({stage:'denied',reason:'manual'});
    f.change('archive','disabled');
    expect(()=>f.session.load('archive')).toThrow();
    expect(f.session.activity().at(-1)).toMatchObject({stage:'denied',reason:'disabled'});
  } finally {f.service.close()}
});
