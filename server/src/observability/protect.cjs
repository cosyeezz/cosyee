const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict')
const wt=require('node:worker_threads'), sqlite=require('node:sqlite'), net=require('node:net')
const temp=process.env.TEMP
assert(/^cosyee-obs-[a-zA-Z0-9]{6}$/.test(path.basename(temp)))
assert(require.cache[path.join(path.dirname(temp),'guard.cjs')])
assert(process.permission && !process.permission.has('child') && !process.permission.has('fs.write',__dirname))
function deny(){throw Error('blocked by observability guard')}
function check(file){
  if(typeof file!=='string'||file!==path.resolve(file)||!file.startsWith(temp+path.sep)||file.slice(temp.length).includes(':'))deny()
  for(let dir=file;dir!==temp;dir=path.dirname(dir)){
    const st=fs.lstatSync(dir,{throwIfNoEntry:false})
    if(st&&(st.isSymbolicLink()||(!st.isDirectory()&&st.nlink!==1)||fs.realpathSync.native(dir)!==dir))deny()
  }
}
const backup=sqlite.backup
sqlite.backup=(db,file,...rest)=>{check(file);return backup(db,file,...rest)}
sqlite.DatabaseSync=class extends sqlite.DatabaseSync{
  constructor(file,options){
    if(options?.allowExtension)deny()
    for(const suffix of ['','-wal','-shm','-journal'])check(file+suffix)
    super(file,options??{})
  }
}
net.Socket.prototype.connect=net.Server.prototype.listen=deny
require('node:dgram').createSocket=deny
globalThis.fetch=deny
const allowed=['worker.ts','../storage/v1/worker.ts'].map(f=>require('node:url').pathToFileURL(path.resolve(__dirname,f)).href)
wt.Worker=class extends wt.Worker{
  constructor(url,opts={}){
    if(!(url instanceof URL)||!allowed.includes(url.href)||Object.keys(opts).some(k=>!['workerData','name','resourceLimits'].includes(k)))deny()
    super(url,opts)
  }
}
globalThis.observationGuard=globalThis.storageGuard=temp
fs.appendFileSync(path.join(temp,'coverage.log'),JSON.stringify({pid:process.pid,thread:wt.threadId})+'\n')
require('node:module').syncBuiltinESMExports()
