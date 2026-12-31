import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { SkillScanRow, SkillSyncResult, SkillSyncSelection } from '@cosyee/shared';
import { resolveSkillSource } from '../engine/shared/skillSource.js';
import { digest } from './access.js';
import { frontmatterDescription, splitFrontmatter } from './frontmatter.js';
import { checked, descendant, guardedBytes, readState, requireSafe, safeSegment, saveState, within } from './files.js';

type Range='global'|'project';
export interface NativeSkillSource {agent:string;range:Range;root:string}
export interface SkillEnvironment {
  /** Trusted paths from this execution environment, never paths from a scan or sync request. */
  home:string;
  project?:string|null;
  state:string;
  environment:string;
  /** Optional preview scope. A comparison from another account/session cannot authorize replacement. */
  authority?:string;
  native?:readonly NativeSkillSource[];
}
export interface SharedSkill {
  name:string;
  range:Range;
  dir:string;
  description:string;
  version:string;
  /** Private directory identity. A matching id or identical SKILL.md alone cannot carry a selection. */
  installation:string;
}
const documentLimit=512*1024,assetLimit=32*1024*1024,treeLimit=128*1024*1024;
const valid=(name:string)=>safeSegment(name)&&/^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,127}$/u.test(name);
const caseKey=(s:string)=>s.normalize('NFC').toLowerCase();
const hash=(v:Buffer)=>createHash('sha256').update(v).digest('hex');
function readMain(dir:string) {
  const stat=checked(dir,'dir')!;
  const folder=digest([dirKey(dir),stat.dev,stat.ino,stat.birthtimeMs]);
  const bytes=guardedBytes(path.join(dir,'SKILL.md'),documentLimit);
  requireSafe(!bytes.includes(0));
  const raw=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  const {head,body}=splitFrontmatter(raw);
  requireSafe(!!body.trim());
  return {description:frontmatterDescription(head)?.slice(0,2048)??'',body,folder,version:digest([folder,hash(bytes)])};
}
type Roots=Pick<SkillEnvironment,'home'|'project'> & Partial<Pick<SkillEnvironment,'environment'|'state'>>;
const dirKey=(dir:string)=>process.platform==='win32'?caseKey(dir):dir;
const destination=(env:Roots,range:Range,dir:string)=>digest([env.environment,range,dirKey(dir)]);
export function sharedRoot(env:Roots,range:Range,create=false) {
  const base=range==='global'?env.home:env.project;
  if(!base||range==='project'&&path.relative(env.home,base)==='')return;
  const dir=descendant(base,['.agents','skills'],create);
  if(dir&&range==='project')requireSafe(path.relative(dir,path.join(env.home,'.agents','skills'))!=='');
  return dir;
}
/** Only this pair of roots participates in discovery. No scan result can be supplied as a load root. */
export function loadShared(env:Roots, only?: ReadonlySet<string>, projectOnly=false):SharedSkill[] {
  const items:SharedSkill[]=[];
  // The trusted ledger lives outside both editable skill roots. Never accept approvals inside a package.
  const known=new Map<string,Map<string,string>>();
  if(env.state&&env.environment){
    const saved=readState<Ledger>(env.state,'synchronized-skills.json',{});
    for(const {slot,folder,installation} of Object.values(saved)){
      if(!slot||!folder||!installation)continue;
      const copies=known.get(slot)??new Map<string,string>();
      copies.set(folder,installation);
      known.set(slot,copies);
    }
  }
  for(const range of ['project','global'] as const){
    if(projectOnly && range==='global')continue;
    try{
      const root=sharedRoot(env,range);
      if(!root)continue;
      const names=fs.readdirSync(root).filter(valid).sort();
      const unique=new Set<string>(),duplicates=new Set<string>();
      for(const n of names){const key=caseKey(n);if(unique.has(key))duplicates.add(key);unique.add(key)}
      for(const name of names){
        if(duplicates.has(caseKey(name)) || (only && !only.has(caseKey(name))))continue;
        const dir=path.join(root,name);
        try{
          const {description,version,folder}=readMain(dir);
          const copies=known.size?known.get(destination(env,range,dir)):undefined;
          items.push({name,range,dir,description,version,installation:copies?.get(folder)??folder});
        }catch{/* A malformed entry cannot hide another skill. */}
      }
    }catch{/* Unavailable or linked roots do not fall through to native locations. */}
  }
  return items;
}
/** A legacy name-only route must not resolve an ambiguous or shadowed entry. */
export function localShared(project:string|null, projectOnly=false) {
  const entries=loadShared({home:path.resolve(os.homedir()),project:project&&path.resolve(project)},undefined,projectOnly);
  const names=new Map<string,number>();
  for(const skill of entries){
    const key=caseKey(skill.name);
    names.set(key,(names.get(key)??0)+1);
  }
  return entries.filter(skill=>names.get(caseKey(skill.name))===1);
}

export function skillDocument(skill:Pick<SharedSkill,'name'|'dir'|'version'>,executionRoot:string|null){
  requireSafe(executionRoot && (path.posix.isAbsolute(executionRoot)||path.win32.isAbsolute(executionRoot)));
  const {body,version}=readMain(skill.dir);
  requireSafe(version===skill.version);
  const root=executionRoot.replaceAll('\\','/');
  return {name:skill.name,root,body:resolveSkillSource(body,root)};
}

interface FileInfo {hash:string;mode:number;bytes:number}
type Tree={version:string;folder:string;bytes:number;files:Map<string,FileInfo>;dirs:string[]};
function tree(dir:string):Tree{
  const {folder}=readMain(dir);
  const files=new Map<string,FileInfo>(),dirs:string[]=[];
  let total=0;
  function visit(folder:string,rel:string,depth:number){
    requireSafe(depth<=24);
    const seen=new Set<string>();
    for(const name of fs.readdirSync(folder).sort()){
      const key=caseKey(name);
      requireSafe(safeSegment(name)&&!seen.has(key)&&files.size+dirs.length<4096);
      seen.add(key);
      const f=path.join(folder,name),sub=rel?rel+'/'+name:name;
      const info=fs.lstatSync(f);
      requireSafe(!info.isSymbolicLink()&&within(dir,f));
      if(info.isDirectory()){
        checked(f,'dir');dirs.push(sub);visit(f,sub,depth+1);
      }else{
        requireSafe(info.isFile()&&info.nlink===1&&info.size<=assetLimit);
        total+=info.size;
        requireSafe(total<=treeLimit);
        const content=guardedBytes(f,assetLimit);
        files.set(sub,{hash:hash(content),mode:info.mode&0o777,bytes:info.size});
      }
    }
  }
  visit(dir,'',0);
  requireSafe(files.has('SKILL.md'));
  return {files,dirs,folder,bytes:total,version:digest([dirs,[...files]])};
}
function differences(src:Tree,target?:Tree) {
  const changes:SkillScanRow['changes']=[];
  for(const [name,file] of src.files){
    const old=target?.files.get(name);
    if(!old||file.hash!==old.hash||old.mode!==file.mode)changes.push({path:name,change:old?'update':'add'});
  }
  for(const name of target?.files.keys()??[])if(!src.files.has(name))changes.push({path:name,change:'remove'});
  const before=new Set(target?.dirs),after=new Set(src.dirs);
  for(const name of before)if(!after.has(name))changes.push({path:name+'/',change:'remove'});
  for(const name of after)if(!before.has(name))changes.push({path:name+'/',change:'add'});
  return changes;
}

export function nativeSources(env:SkillEnvironment){
  // These are read-only *discovery* candidates. CLI-specific configuration is supplied by the host.
  const candidates:NativeSkillSource[]=[];
  const specs:[string,string,string?][]=[
    ['Claude','.claude'],['Codex','.codex'],['Pi','.pi/agent','.pi'],['Gemini','.gemini'],
    ['CodeBuddy','.codebuddy'],['Kiro','.kiro'],['OpenCode','.config/opencode','.opencode'],
    ['Antigravity','.gemini/antigravity','.agent'],['Antigravity','.gemini/antigravity','.agents'],
    ['DSH','.dsh/agents','.dsh'],['Cursor','.cursor'],['Windsurf','.codeium/windsurf','.windsurf'],
  ];
  for(const [agent,global,project=global] of specs){
    candidates.push({agent,range:'global',root:path.resolve(env.home,global,'skills')});
    if(env.project)candidates.push({agent,range:'project',root:path.resolve(env.project,project,'skills')});
  }
  candidates.push(...(env.native??[]));
  const seen=new Set<string>();
  return candidates.filter(s=>{
    const current=s.range==='global'?env.home:env.project;
    if(!current||!path.isAbsolute(s.root)||path.resolve(s.root)!==s.root)return false;
    if(s.range==='project'&&!within(current,s.root))return false;
    if (s.range==='global' && env.project && within(env.project,s.root)) {
      // An ancestor workspace can contain both the user's home and an unrelated project tree.
      // Only a path within that actual home may keep its global scope in this case.
      if (!within(env.project,env.home) || !within(env.home,s.root)) return false;
    }
    const key=caseKey(s.root);
    const shared=[env.home,env.project].filter((n):n is string=>!!n).map(base=>path.join(base,'.agents','skills'));
    if(seen.has(key)||shared.some(dir=>within(dir,s.root)||within(s.root,dir)))return false;
    seen.add(key);
    return true;
  });
}

type Snapshot={
  agent:string;name:string;range:Range;source:string;version:string;target:string;
  slot?:string;folder?:string;installation?:string;
};
type Ledger=Record<string,Snapshot>;
type Inspected={row:SkillScanRow;origin?:string;dest?:string;src?:Tree;previous?:Tree;key:string};

export class SkillLibrary {
  constructor(private readonly env:SkillEnvironment){}
  private ledger(){return readState<Ledger>(this.env.state,'synchronized-skills.json',{})}
  private inspect():Inspected[]{
    const env=this.env,saved=this.ledger(),out:Inspected[]=[];
    for(const spec of nativeSources(env)){
      const {range,agent,root}=spec;
      const base=range==='project'?env.project!:env.home;
      if(range==='project'&&path.relative(env.home,base)==='')continue;
      const targetDir=path.join(base,'.agents','skills');
      const key=digest([env.environment,root,range,targetDir]);
      const seen=new Set<string>();
      try{
        const folder=checked(root,'dir',true);
        const entries=folder?fs.readdirSync(root,{withFileTypes:true}):[];
        const names=entries.map(e=>caseKey(e.name)),dupes=new Set(names.filter((name,i)=>names.indexOf(name)!==i));
        for(const entry of entries){
          if(entry.name.startsWith('.')||entry.isFile())continue;
          const name=entry.name;
          const id=digest([key,name]);
          const origin=path.join(root,name),dest=path.join(targetDir,name);
          const snapshot=saved[id];
          const row:SkillScanRow={id,agent,name,range,revision:'',source:root,target:targetDir,
            files:0,bytes:0,changes:[],requiresChoice:false,state:'invalid'};
          const record:Inspected={key,row,origin,dest};
          try{
            requireSafe(valid(name)&&entry.isDirectory()&&!entry.isSymbolicLink()&&!dupes.has(caseKey(name)));
            checked(origin,'dir');
            if(!fs.lstatSync(path.join(origin,'SKILL.md'),{throwIfNoEntry:false}))continue;
            requireSafe(!within(origin,dest)&&!within(dest,origin));
            const src=record.src=tree(origin);
            row.files=src.files.size;row.bytes=src.bytes;
            const target=sharedRoot(env,range);
            if(target){
              const found=fs.readdirSync(target).filter(n=>caseKey(n)===caseKey(name));
              requireSafe(found.length===0||(found.length===1&&found[0]===name));
              if(found.length)record.previous=tree(dest);
            }
            const before=record.previous;
            if(!before)row.state=snapshot?'local-changed':'new';
            else if(src.version===before.version)row.state='equal';
            else if(!snapshot)row.state='conflict';
            else if(before.version===snapshot.target)row.state='source-changed';
            else if(src.version===snapshot.version)row.state='local-changed';
            else row.state='conflict';
            row.changes=differences(src,before);
            row.requiresChoice=['conflict','local-changed'].includes(row.state);
            row.revision=digest([id,src.version,src.folder,before?.version,before?.folder,row.state,snapshot?.version]);
          }catch{row.note='不可同步，检查链接、文件类型、重名、大小与目录范围'}
          seen.add(id);out.push(record);
        }
      }catch{
        const id=digest([key,'unavailable']);
        out.push({key,row:{id,name:agent,agent,range,source:root,target:targetDir,files:0,bytes:0,changes:[],
          state:'invalid',note:'原生目录不可访问或超出边界',revision:'',requiresChoice:false}});
      }
      for(const [id,r] of Object.entries(saved)){
        if(r.source!==key||seen.has(id))continue;
        out.push({key,row:{agent,name:r.name,id,range,state:'source-missing',source:root,target:targetDir,
          revision:'',requiresChoice:false,files:0,bytes:0,changes:[],note:'原始条目已消失或不可用，共享目录保持不变'}});
      }
    }
    const targets=new Map<string,Inspected[]>();
    for(const item of out){
      if(!item.dest||!item.src)continue;
      const k=caseKey(item.dest),group=targets.get(k)??[];group.push(item);targets.set(k,group);
    }
    for(const items of targets.values())if(items.length>1){
      for(const {row} of items)if(row.state!=='equal'&&row.state!=='invalid'){
        row.state='conflict';row.requiresChoice=true;row.note='多个来源使用相同目标，选择一个来源';
        row.revision=digest([row.revision,items.map(r=>r.row.id).sort()]);
      }
    }
    if (env.authority) for (const {row} of out) {
      if (row.revision) row.revision = digest([env.authority, row.revision]);
    }
    return out;
  }
  scan():SkillScanRow[]{return this.inspect().map(r=>r.row)}
  sync(selections:readonly SkillSyncSelection[], changed?:(range:Range, name:string)=>void):SkillSyncResult[]{
    requireSafe(Array.isArray(selections)&&selections.length<=512);
    const available=new Map(this.inspect().map(i=>[i.row.id,i]));
    const taken=new Set<string>();
    return selections.map((selection):SkillSyncResult=>{
      const id=typeof selection?.id==='string'&&/^[a-f0-9]{64}$/.test(selection.id)?selection.id:'';
      const item=available.get(id);
      if(!item||item.row.revision!==selection.revision)return {id,outcome:'stale'};
      const {row,src,origin,dest,previous,key}=item;
      if(!src||!origin||!dest||!row.revision||row.state==='invalid')return {id,outcome:'failed',note:'此来源当前不可用'};
      if(selection.choice==='keep')return {id,outcome:'skipped'};
      if(taken.has(caseKey(dest))||(row.requiresChoice&&selection.choice!=='replace'))return {id,outcome:'conflict'};
      taken.add(caseKey(dest));
      try{
        const entry:Snapshot={agent:row.agent,name:row.name,range:row.range,source:key,version:src.version,target:src.version};
        const old=this.ledger()[id];
        const remember=(folder?:string)=>{
          if(folder){
            entry.slot=destination(this.env,row.range,dest);
            entry.folder=folder;
            // Preserve explicit choices for a normal update from this same source only.
            const continuing=row.state==='source-changed' && previous && old?.slot===entry.slot
              && old.folder===previous.folder && old.source===key;
            entry.installation=continuing && old.installation ? old.installation : digest(randomUUID());
          }
          saveState(this.env.state,'synchronized-skills.json',{...this.ledger(),[id]:entry});
        };
        if(row.state==='equal'){
          requireSafe(previous);
          if(!old||old.version!==src.version||old.folder!==previous.folder||!old.installation){
            // Recording equality does not replace files or mint a new permission.
            const slot=destination(this.env,row.range,dest),folder=previous.folder;
            const same=Object.values(this.ledger()).find(r=>r.slot===slot&&r.folder===folder&&r.installation);
            Object.assign(entry,{slot,folder,installation:same?.installation??folder});
            remember();
          }
          return {id,outcome:'skipped'};
        }
        this.copy(row.range,origin,dest,src,previous,remember);
        changed?.(row.range,row.name);
        return {id,outcome:previous?'updated':'installed'};
      }catch{return {id,outcome:'failed',note:'本项未确认完成，请重新比较，不会自动重试'}}
    });
  }
  private copy(range:Range,origin:string,dest:string,src:Tree,previous:Tree|undefined,remember:(folder:string)=>void){
    const root=sharedRoot(this.env,range,true);
    requireSafe(root&&path.dirname(dest)===root&&valid(path.basename(dest)));
    const parent=path.dirname(root);
    const temporary=descendant(parent,['.cosyee-sync'],true)!;
    const staging=path.join(temporary,randomUUID());
    fs.mkdirSync(staging,{mode:0o700});
    const stage=descendant(staging,['new'],true)!;
    for(const name of src.dirs)descendant(stage,name.split('/'),true);
    for(const [name,file] of src.files){
      const f=path.join(origin,name),target=path.join(stage,name);
      requireSafe(within(origin,f)&&within(stage,target));
      checked(path.dirname(target),'dir');
      const data=guardedBytes(f,assetLimit);
      requireSafe(hash(data)===file.hash);
      fs.writeFileSync(target,data,{flag:'wx',mode:file.mode});
      if(process.platform!=='win32')fs.chmodSync(target,file.mode);
    }
    const current=tree(origin);
    requireSafe(tree(stage).version===src.version&&current.version===src.version&&current.folder===src.folder);
    checked(root,'dir');checked(staging,'dir');
    const backup=path.join(staging,'previous');
    requireSafe(within(parent,staging)&&within(staging,stage)&&within(staging,backup)&&!fs.existsSync(backup));
    if(previous){
      const before=tree(dest);
      requireSafe(before.version===previous.version&&before.folder===previous.folder);
      fs.renameSync(dest,backup);
    }
    let installed=false;
    try{
      checked(root,'dir');checked(stage,'dir');
      requireSafe(!fs.lstatSync(dest,{throwIfNoEntry:false}));
      fs.renameSync(stage,dest);installed=true;
      const installedTree=tree(dest);
      requireSafe(installedTree.version===src.version);
      remember(installedTree.folder);
    }catch(error){
      checked(root,'dir');checked(staging,'dir');
      if(installed){
        checked(dest,'dir');requireSafe(!fs.existsSync(stage));
        fs.renameSync(dest,stage);
      }
      if(previous){
        requireSafe(!fs.existsSync(dest)&&tree(backup).version===previous.version);
        fs.renameSync(backup,dest);
      }
      throw error;
    }
  }
}
