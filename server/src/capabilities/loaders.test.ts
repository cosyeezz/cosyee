import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listDiskSkills, readSkillContent, removeDiskSkill } from '../skillsDisk.js';
import { visibleSkills } from '../systemPrompt/assemble.js';
import { createResourceResolver } from '../engine/resources/application.js';
import type { ResourceRequest } from '../engine/contract.js';
import { renderSkillBlock } from '../engine/shared/skillMention.js';
import { readSkillDetail } from '../skillDetail.js';
import { testResourceRequest } from '../engine/testing/specFixture.js';

function setup(){
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'cosyee-entry-'));
  const dir=(...parts:string[])=>{const d=path.join(folder,...parts);fs.mkdirSync(d,{recursive:true});return d};
  const home=dir('home'), cwd=dir('project'), pluginDir=dir('builtin'), configDir=dir('config');
  vi.spyOn(os,'homedir').mockReturnValue(home);
  function add(root:string,name:string,text:string){
    const d=path.join(root,'skills',name);
    fs.mkdirSync(d,{recursive:true});
    fs.writeFileSync(path.join(d,'SKILL.md'),'---\nname: '+name+'\ndescription: '+name+' detail\n---\n'+text+' \x24{SKILL_DIR} \x24{CLAUDE_SKILL_DIR}');
    return d;
  }
  const native=add(configDir,'native','native content');
  add(path.join(cwd,'.claude'),'claude','native project');
  add(path.join(home,'.cosyee'),'wrong','not a root');
  add(pluginDir,'offices','built in');
  const project=add(path.join(cwd,'.agents'),'docsx','local');
  const global=add(path.join(home,'.agents'),'sheets','global');
  const overrides:Record<string,'on'|'off'|'user-invocable-only'>={};
  const scope={configDir,cwd,pluginDir,skillOverrides:overrides};
  const resolver=createResourceResolver(()=>({configDir,pluginDir,definitions:[],policy:{skills:overrides},prompt:()=>''}));
  const request:ResourceRequest=testResourceRequest({type:'codex',cwd,accountId:'demo',kind:'chat',unattended:false,ephemeral:false});
  return {home,cwd,configDir,native,project,global,overrides,scope,resolver,request,add,dir};
}
afterEach(()=>vi.restoreAllMocks());
describe('host skill readers',()=>{
  it('preserves builtins and exposes only the shared pair in both paths',async()=>{
    const {configDir,cwd,scope,resolver,request,overrides}=setup();
    expect(listDiskSkills(configDir,cwd).map(s=>s.name).sort()).toEqual(['docsx','sheets']);
    expect(visibleSkills(scope).map(s=>s.name)).toEqual(['cosyee:offices']);
    expect((await resolver.skills(request)).map(s=>[s.name,s.mode])).toEqual([
      ['cosyee:offices','on'],['docsx','user-invocable-only'],['sheets','user-invocable-only']]);
    Object.assign(overrides,{docsx:'on',sheets:'off',native:'on',claude:'on'});
    expect(visibleSkills(scope).map(s=>s.name).sort()).toEqual(['cosyee:offices','docsx']);
    expect(await resolver.skillContent!(request,'native','user')).toBeNull();
    expect(await resolver.skillContent!(request,'sheets','user')).toBeNull();
    expect(await resolver.skillContent!(request,'docsx','model')).toMatchObject({body:expect.stringMatching(/^local /)});
  });
  it('supplies the execution root to both placeholder spellings without executing anything',async()=>{
    const {project,configDir,cwd,resolver,request}=setup();
    const root=project.replaceAll('\\','/');
    const doc=readSkillContent('docsx',configDir,cwd)!;
    expect(renderSkillBlock([doc],'test')).toContain('local '+root+' '+root);
    expect(await resolver.skillContent!(request,'docsx','model')).toBeNull();
    expect(await resolver.skillContent!(request,'docsx','user')).toEqual({dir:root,body:'local '+root+' '+root});
  });
  it('denies native-only and ambiguous bare names even when supplied through old detail or remove',async()=>{
    const {configDir,cwd,native,scope,home,resolver,request,add,dir}=setup();
    add(path.join(home,'.agents'),'docsx','other scope');
    expect(readSkillContent('docsx',configDir,cwd)).toBeNull();
    expect(await resolver.skillContent!(request,'docsx','user')).toBeNull();
    expect(readSkillDetail({...scope,claudeJsonFile:'',name:'native',syncedSkills:new Map([['native',native]])})).toBeNull();
    expect(()=>removeDiskSkill('native',configDir,cwd,dir('backups'))).toThrow();
    expect(fs.existsSync(path.join(native,'SKILL.md'))).toBe(true);
  });
});

it.each(['global','project'] as const)('moves only the selected %s copy beside its own shared root',range=>{
  const {home,cwd,configDir,native,global,project,dir}=setup();
  const target=range==='global'?global:project;
  const root=range==='global'?home:cwd;
  const backup=removeDiskSkill(path.basename(target),configDir,cwd,dir('must-not-promote'));
  expect(path.dirname(backup)).toBe(path.join(root,'.agents','.cosyee-removed'));
  expect(fs.existsSync(target)).toBe(false);
  expect(fs.existsSync(path.join(backup,'SKILL.md'))).toBe(true);
  expect(fs.existsSync(range==='global'?project:global)).toBe(true);
  expect(fs.existsSync(path.join(native,'SKILL.md'))).toBe(true);
});
