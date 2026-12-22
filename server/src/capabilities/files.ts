import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function requireSafe(condition:unknown):asserts condition {
  if(!condition)throw Error('资源不可用或超出范围');
}
export function safeSegment(name:string) {
  return !!name && name!=='.' && name!=='..' && !/[. ]$/.test(name) && !/[\u0000-\u001f\\/:*?"<>|]/.test(name)
    && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name) && name.length<=240;
}
export function within(root:string,target:string){
  const rel=path.relative(root,target);
  return rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel);
}
export function checked(file:string,kind:'file'|'dir',optional=false) {
  requireSafe(path.isAbsolute(file)&&path.resolve(file)===file);
  const st=fs.lstatSync(file,{throwIfNoEntry:false});
  if(optional&&!st)return;
  requireSafe(st&&!st.isSymbolicLink()&&(kind==='file'?st.isFile()&&st.nlink===1:st.isDirectory()));
  const actual=fs.realpathSync.native(file);
  requireSafe(path.relative(file,actual)==='');
  return st;
}
/** All parents below the real, trusted directory must be actual directories. */
export function descendant(base:string,parts:string[],create=false){
  checked(base,'dir');
  let file=base;
  for(const part of parts){
    requireSafe(safeSegment(part));
    file=path.join(file,part);
    if(create&&!fs.existsSync(file))fs.mkdirSync(file,{mode:0o700});
    if(!checked(file,'dir',true))return;
  }
  return file;
}
export function guardedBytes(file:string,limit:number){
  const st=checked(file,'file')!;
  requireSafe(st.size<=limit);
  const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
  try{
    const now=fs.fstatSync(fd);
    requireSafe(now.dev===st.dev&&now.ino===st.ino&&now.size===st.size&&now.nlink===1&&now.isFile());
    const bytes=Buffer.alloc(st.size);
    let n=0;
    while(n<bytes.length){
      const got=fs.readSync(fd,bytes,n,bytes.length-n,n);
      requireSafe(got>0);n+=got;
    }
    const end=fs.fstatSync(fd);
    requireSafe(end.size===st.size&&end.mtimeMs===now.mtimeMs);
    return bytes;
  }finally{fs.closeSync(fd)}
}
export function readState<T>(directory:string,name:string,empty:T):T{
  requireSafe(safeSegment(name));
  if(!checked(directory,'dir',true))return empty;
  const f=path.join(directory,name);
  if(!checked(f,'file',true))return empty;
  return JSON.parse(guardedBytes(f,8*1024*1024).toString('utf8')) as T;
}
/** Local private state only. State paths never come from the wire. */
export function saveState(directory:string,name:string,value:unknown) {
  requireSafe(safeSegment(name)&&path.resolve(directory)===directory);
  const parent=path.dirname(directory);
  checked(parent,'dir');
  if(!fs.existsSync(directory))fs.mkdirSync(directory,{mode:0o700});
  checked(directory,'dir');
  const f=path.join(directory,name);
  checked(f,'file',true);
  const tmp=f+'.'+randomUUID()+'.tmp';
  const bytes=Buffer.from(JSON.stringify(value)+'\n');
  requireSafe(bytes.length<=8*1024*1024);
  fs.writeFileSync(tmp,bytes,{flag:'wx',mode:0o600,flush:true});
  checked(tmp,'file');
  checked(directory,'dir');
  fs.renameSync(tmp,f);
}
