import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { SkillLibrary, loadShared, skillDocument, type SkillEnvironment } from './skills.js';
import { skills as catalogSkills } from './catalog.js';

function fixture(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cosyee-abilities-'));
  const dir=(...parts:string[])=>{const d=path.join(root,...parts);fs.mkdirSync(d,{recursive:true});return d};
  const env={home:dir('home'),project:dir('project'),environment:'fixture',state:dir('state')} satisfies SkillEnvironment;
  const create=(...parts:string[])=>{
    const base=dir(...parts);
    fs.writeFileSync(path.join(base,'SKILL.md'),'---\nname: contracts\ndescription: 操作合同\n---\n[PDF](references/pdf.md) \x24{SKILL_DIR} \x24{CLAUDE_SKILL_DIR}');
    fs.writeFileSync(path.join(dir(...parts,'scripts'),'convert.py'),'raise Exception("do not run")');
    fs.writeFileSync(path.join(dir(...parts,'references','excel'),'chart.md'),'图表');
    fs.writeFileSync(path.join(dir(...parts,'assets'),'blank.bin'),Buffer.from([0,10,255]));
    return base;
  };
  const origin=create('project','.claude','skills','contracts');
  const library=new SkillLibrary(env);
  return {root,env,origin,library,create,dir};
}
describe('shared skill roots',()=>{
 it('only lists shared roots, not native entries or scanned results',()=>{
   const {env,create,library}=fixture();
   create('home','.claude','skills','contracts');
   create('home','.cosyee','skills','other');
   expect(loadShared(env)).toEqual([]);
   const rows=library.scan().filter(r=>r.name==='contracts');
   expect(rows.map(r=>r.range).sort()).toEqual(['global','project']);
   expect(loadShared(env)).toEqual([]);
   const results=library.sync(rows.map(r=>({id:r.id,revision:r.revision})));
   expect(results.map(r=>r.outcome)).toEqual(['installed','installed']);
   expect(loadShared(env).map(s=>s.range).sort()).toEqual(['global','project']);
   expect(loadShared({...env,project:env.state}).map(s=>s.range)).toEqual(['global']);
   expect(library.scan().filter(r=>r.name==='contracts').every(r=>r.state==='equal')).toBe(true);
 });
 it('copies complete trees, recognizes script-only changes and never deletes a shared copy when the source vanishes',()=>{
   const {env,library,origin}=fixture();
   const row=()=>library.scan().find(r=>r.name==='contracts')!;
   const initial=row();
   expect(library.sync([initial])[0].outcome).toBe('installed');
   const target=path.join(env.project,'.agents','skills','contracts');
   expect(fs.readFileSync(path.join(target,'assets','blank.bin'))).toEqual(Buffer.from([0,10,255]));
   expect(fs.readFileSync(path.join(target,'references','excel','chart.md'),'utf8')).toBe('图表');
   expect(library.sync([row()])[0].outcome).toBe('skipped');
   fs.writeFileSync(path.join(origin,'scripts','convert.py'),'new');
   expect(row().state).toBe('source-changed');
   expect(library.sync([row()])[0].outcome).toBe('updated');
   expect(fs.readFileSync(path.join(target,'scripts','convert.py'),'utf8')).toBe('new');
   const checked=fs.realpathSync.native(origin);
   expect(checked).toBe(path.join(env.project,'.claude','skills','contracts'));
   expect(path.basename(path.dirname(env.project))).toMatch(/^cosyee-abilities-/);
   expect(fs.existsSync(checked+'.gone')).toBe(false);
   fs.renameSync(checked,checked+'.gone');
   expect(row().state).toBe('source-missing');
   expect(fs.existsSync(target)).toBe(true);
 });
 it('requires comparison before replacement, rejects stale selections and project promotion',()=>{
   const {env,create,library,origin}=fixture();
   const target=create('project','.agents','skills','contracts');
   const old=path.join(target,'scripts','convert.py');
   fs.writeFileSync(old,'my edits');
   const row=()=>library.scan().find(r=>r.name==='contracts')!;
   const first=row();
   expect(first.state).toBe('conflict');expect(first.requiresChoice).toBe(true);
   expect(first.changes).toContainEqual({path:'scripts/convert.py',change:'update'});
   expect(library.sync([first])[0].outcome).toBe('conflict');
   fs.writeFileSync(old,'new edits');
   expect(library.sync([{...first,choice:'replace'}])[0].outcome).toBe('stale');
   expect(fs.readFileSync(old,'utf8')).toBe('new edits');
   expect(library.sync([{...row(),choice:'replace'}])[0].outcome).toBe('updated');
   fs.writeFileSync(old,'changed locally');
   expect(row().state).toBe('local-changed');
   expect(library.sync([row()])[0].outcome).toBe('conflict');
   expect(fs.existsSync(path.join(env.home,'.agents','skills','contracts'))).toBe(false);
   expect(fs.readFileSync(path.join(origin,'scripts','convert.py'),'utf8')).not.toBe('changed locally');
 });
 it('rejects links, invalid selection and traversal without executing files',()=>{
   const {library,dir,origin,env}=fixture();
   const outside=dir('outside');
   fs.symlinkSync(outside,path.join(origin,'escape'),process.platform==='win32'?'junction':'dir');
   const rows=library.scan();
   const row=rows.find(r=>r.name==='contracts')!;
   expect(row.state).toBe('invalid');
   expect(library.sync([row,{id:'../outside',revision:'x'}]).every(r=>r.outcome!=='installed')).toBe(true);
   expect(loadShared(env)).toEqual([]);
 });
 it('keeps the previous target and sync revision if persisting the new version fails',()=>{
   const {env,origin,library}=fixture();
   const row=()=>library.scan().find(r=>r.name==='contracts')!;
   expect(library.sync([row()])[0].outcome).toBe('installed');
   const original=path.join(env.project,'.agents','skills','contracts','scripts','convert.py');
   const before=fs.readFileSync(original);
   fs.writeFileSync(path.join(origin,'scripts','convert.py'),'changed');
   const rename=fs.renameSync;
   const observer=vi.spyOn(fs,'renameSync').mockImplementation((from,to)=>{
     if(String(to)===path.join(env.state,'synchronized-skills.json'))throw Error('simulated disk failure');
     return rename(from,to);
   });
   try{expect(library.sync([row()])[0].outcome).toBe('failed')}finally{observer.mockRestore()}
   expect(fs.readFileSync(original)).toEqual(before);
   expect(row().state).toBe('source-changed');
   expect(library.sync([row()])[0].outcome).toBe('updated');
 });
 it('rejects a linked destination even when the file names inside it look safe',()=>{
   const {library,dir,env}=fixture();
   const outside=dir('outside');
   fs.symlinkSync(outside,path.join(env.project,'.agents'),process.platform==='win32'?'junction':'dir');
   const row=library.scan().find(r=>r.name==='contracts')!;
   expect(library.sync([{...row,choice:'replace'}])[0].outcome).toBe('failed');
   expect(fs.readdirSync(outside)).toEqual([]);
   expect(loadShared(env)).toEqual([]);
 });
 it('does not mistake multiple agents with the same destination for two implicit approvals',()=>{
   const {library,create}=fixture();
   create('project','.pi','skills','contracts');
   const rows=library.scan().filter(r=>r.name==='contracts');
   expect(rows).toHaveLength(2);
   expect(rows.every(r=>r.requiresChoice)).toBe(true);
   expect(library.sync(rows).map(r=>r.outcome)).toEqual(['conflict','conflict']);
   expect(library.sync(rows.map(r=>({...r,choice:'replace'}))).map(r=>r.outcome)).toEqual(['installed','conflict']);
 });
 it('returns only the body with the execution root, never expands markdown or runs a script',()=>{
   const {env,library}=fixture();library.sync(library.scan().filter(r=>r.name==='contracts'));
   const doc=skillDocument(loadShared(env)[0],'/sandbox/skill');
   expect(doc.root).toBe('/sandbox/skill');
   expect(doc.body).not.toMatch(/description:|do not run|图表/);
   expect(doc.body).toContain('[PDF](references/pdf.md) /sandbox/skill /sandbox/skill');
   expect(()=>skillDocument(loadShared(env)[0],null)).toThrow();
 });
});

it('does not promote a configured project source when the execution home is also below the project',()=>{
  const {root,env,create}=fixture();
  const origin=create('work','outside-home','skills','docs');
  const service=new SkillLibrary({...env,project:root,native:[
    {agent:'Custom',range:'global',root:path.dirname(origin)},
  ]});
  expect(service.scan().filter(row=>row.agent==='Custom')).toEqual([]);
  expect(loadShared(env)).toEqual([]);
});

it('caches unchanged builtin SKILL.md reads by file stat and invalidates immediately on edit',()=>{
  const {env,dir}=fixture();
  const plugin=dir('plugin');
  const skillDir=dir('plugin','skills','demo');
  const skillFile=path.join(skillDir,'SKILL.md');
  fs.writeFileSync(skillFile,'---\nname: demo\ndescription: 第一版说明\n---\nbody v1 \x24{SKILL_DIR}');
  const scope={session:'s1',engine:'claude' as const,project:env.project,environment:env.environment,account:'default',generation:1};
  const readSpy=vi.spyOn(fs,'readFileSync');
  try{
    const first=catalogSkills(scope,env,plugin,{});
    const afterFirst=readSpy.mock.calls.filter(c=>String(c[0])===skillFile).length;
    expect(afterFirst).toBe(1);
    const second=catalogSkills(scope,env,plugin,{});
    const afterSecond=readSpy.mock.calls.filter(c=>String(c[0])===skillFile).length;
    expect(afterSecond).toBe(1);
    expect(second[0].version).toBe(first[0].version);
    expect(second[0].description).toBe('第一版说明');

    fs.writeFileSync(skillFile,'---\nname: demo\ndescription: 第二版说明（已改写）\n---\nbody v2 \x24{SKILL_DIR}');
    const third=catalogSkills(scope,env,plugin,{});
    const afterThird=readSpy.mock.calls.filter(c=>String(c[0])===skillFile).length;
    expect(afterThird).toBe(2);
    expect(third[0].version).not.toBe(first[0].version);
    expect(third[0].description).toBe('第二版说明（已改写）');
    expect(third[0].document?.().body).toContain('body v2');
  }finally{
    readSpy.mockRestore();
  }
});
