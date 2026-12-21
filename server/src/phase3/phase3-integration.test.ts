import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';
import { Storage } from '../storage/index.js';
import { Sessions } from '../session/index.js';
import { createAgentTools } from '../delegate/phase3-tools.js';
import { agentNames, type AgentAccess } from '../delegate/phase3-tools.contract.js';
import { Phase3Jobs } from '../delegate/phase3-jobs.js';
import { PromptService } from '../systemPrompt/phase3.js';
import { route, reconcile } from '../collab/phase3-mail.js';

vi.mock('../skillsDisk.js', () => ({ builtinSkills: () => [], listDiskSkills: () => [] }));
vi.mock('../hello/global.js', () => ({ readGlobalInjection: () => '' }));
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

it('keeps a terminal partial result accessible during the next task without replaying an uncertain append', async () => {
  const store = new Storage('instance');
  const db = new DatabaseSync(':memory:');
  const sessions = new Sessions(store, {});
  const identity = { sessionId:'S', projectId:'P', userId:'U', manager:'local' };
  const config = {account:{machine:'local', type:'mock', accountId:'a'}, model:'m', effort:'low',
    cwd:'/app', permissionMode:'default', promptRef:'factory'};
  sessions.create(identity, config);
  const jobs = new Phase3Jobs(db, id => {
    if (id === 'S') return {kind:'main'};
    const edge = sessions.relation(id);
    return edge?.kind === 'delegate' ? {kind:'delegate', parent:edge.parentId} : undefined;
  });
  const first = {taskId:'T1',attemptId:'A1'};
  const access: AgentAccess = {sessionId:'S', accountId:'a', projectId:'P', role:'main', revision:'1',
    subagent:false, plan:false, enabled:agentNames, local:'local', cwd:'/app', defaultType:'verify',
    routes:[{type:'verify',detail:'Review', machine:'local', engine:'mock', model:'m', effort:'low',
      account:'a',quota:'50%',active:0,capacity:2,modes:['delegate'],skills:[]}]};
  let granted = true;
  const tools = createAgentTools(access, {
    current:()=>access, authorize:()=>granted,
    async start(req) {
      sessions.create({...identity,sessionId:'D'},config,{parentId:'S',kind:req.mode});
      jobs.start('S',{...first,child:'D',requirement:req.message});
      return {sessionId:'D'};
    },
    target:id=>sessions.relation(id)?.parentId === 'S'
      ? {sessionId:id,relation:'delegate',version:first.attemptId,running:true} : undefined,
    async append(target,message,mode) {
      if(target.version!==first.attemptId || route('delegate','running',mode,true).schedule!=='enqueue') throw Error('stale');
      expect(jobs.append('S',first,'M',message)).toBe('recorded');
      expect(jobs.append('S',first,'M',message)).toBe('duplicate');
      return {messageId:'M'};
    },
    async cancel(target) {
      if(target.version!==first.attemptId) return false;
      jobs.cancel('S',first);
      return true;
    },
    async read(id,offset) {
      const page = jobs.read('S',id,offset);
      return {terminal:true,resultId:id,text:page.text,nextOffset:page.next ?? undefined};
    }
  });
  const prompt = new PromptService({authorize:()=>({tools:tools.definitions()})});
  const call = (name:string,data:unknown)=>tools.callTool(name,data,{toolUseId:name,signal:new AbortController().signal});
  try {
    const req = {session:'S',project:'P',engine:'mock',model:'m',role:'main'} as const;
    expect(prompt.preview(req).prefix).toEqual(prompt.preview({...req,session:'other',time:'later',state:'busy'}).prefix);
    expect((await call('AgentStart',{description:'Review',message:'Review the synthetic fixture',type:'verify'})).isError).toBeFalsy();
    expect((await call('AgentAppend',{sessionId:'D',message:'Check page boundaries'})).isError).toBeFalsy();
    expect(reconcile({messageId:'M',append:'dequeued',receipt:'confirmed'}).decision).toBe('review');
    expect((await call('AgentCancel',{sessionId:'D'})).isError).toBeFalsy();
    expect(jobs.view('S',first).state).toBe('running');
    jobs.finish(first,{state:'cancelled',partialRef:'part'});
    jobs.saveResult(first,'R','x'.repeat(20000)+'tail');
    expect(jobs.notification('S','R')).toMatchObject({taskId:'T1',resultId:'R',status:'cancelled'});
    expect(JSON.stringify(jobs.notification('S','R'))).not.toContain('tail');
    expect(route('delegate','compacting','queue',false).schedule).toBe('defer');
    expect(jobs.notice('S','R').delivered).toBe(false);
    jobs.delivered('S','R');
    jobs.start('S',{taskId:'T2',attemptId:'A2',child:'D',requirement:'second'});
    const second = {taskId:'T2',attemptId:'A2'};
    expect(()=>jobs.cancel('S',first)).toThrow();
    expect(jobs.view('S',second).state).toBe('running');
    const parentPrefix = prompt.assemble(req).prefix;
    // The parent's safe interval defers notices, never the child's own turn.
    expect(route('delegate','compacting','queue',false).schedule).toBe('defer');
    expect(()=>jobs.turn(second,'turn2',['M'])).toThrow();
    expect(jobs.view('S',second).turns).toBe(0);
    jobs.append('S',second,'m2','second correction');
    jobs.turn(second,'turn2',['m2']);
    jobs.finish(second,{state:'done',resultId:'R2',text:'independent work'});
    expect(prompt.assemble(req,'compact').prefix).toEqual(parentPrefix);
    expect(jobs.notice('S','R2')).toMatchObject({delivered:false,unread:true});
    expect(jobs.view('S',second).state).toBe('done');
    expect((await call('AgentResult',{resultId:'R'})).isError).toBeFalsy();
    expect(jobs.notice('S','R').unread).toBe(true);
    granted=false;
    expect((await call('AgentResult',{resultId:'R',offset:20000})).isError).toBe(true);
    expect(jobs.notice('S','R').unread).toBe(true);
    granted=true;
    expect(JSON.stringify(await call('AgentResult',{resultId:'R',offset:20000}))).toContain('tail');
    expect(jobs.notice('S','R')).toMatchObject({unread:false,accepted:false});
  } finally {prompt.close();db.close();store.close();}
});
