const fs=require('node:fs'),p=require('node:path'),sqlite=require('node:sqlite'),wt=require('node:worker_threads'),cp=require('node:child_process'),assert=require('node:assert/strict')
const root=process.env.TEMP
assert(/^cosyee-storage-[a-zA-Z0-9]{6}$/.test(p.basename(root)))
assert(require.cache[p.join(p.dirname(root),'guard.cjs')])
const check=x=>{
 assert(typeof x==='string'&&x===p.resolve(x)&&x.startsWith(root+p.sep)&&!x.slice(root.length).includes(':'))
 for(let z=x;z!==root;z=p.dirname(z)){
 const st=fs.lstatSync(z,{throwIfNoEntry:false})
 if(st)assert(!st.isSymbolicLink()&&fs.realpathSync.native(z)===z&&(st.isDirectory()||st.nlink===1))
 }
}
globalThis.checkStoragePath=check
const backup=sqlite.backup
sqlite.backup=(db,x,...a)=>{check(x);return backup(db,x,...a)}
sqlite.DatabaseSync=class extends sqlite.DatabaseSync{
 constructor(x,o){
  check(x)
  for(const suffix of ['-wal','-shm','-journal'])check(x+suffix)
  assert(!o?.allowExtension);super(x,o??{})
 }
 exec(sql){
  if(process.env.STORAGE_INJECT==='yes'&&sql==='COMMIT'){
   const flag=p.join(root,'fail-next')
   if(fs.existsSync(flag)){
    const code=Number(fs.readFileSync(flag,'utf8'))
    fs.unlinkSync(flag)
    if(code===900){super.exec(sql);process.exit(90)}
    if(code===901)process.exit(91)
    throw Object.assign(Error('synthetic IO failure'),{errcode:code})
   }
  }
  return super.exec(sql)
 }
}
const deny=()=>{throw Error('guard denied')}
for(const k of ['spawnSync','execSync','execFileSync'])cp[k]=deny
cp.ChildProcess.prototype.spawn=deny
const Native=wt.Worker
wt.Worker=class extends Native{
 constructor(url,o){assert.equal(url.href,require('node:url').pathToFileURL(p.join(__dirname,'worker.ts')).href);assert.deepEqual(Object.keys(o),['workerData']);super(url,o)}
}
globalThis.storageGuard=root
fs.appendFileSync(p.join(root,'coverage.log'),process.pid+' '+wt.threadId+'\n')
require('node:module').syncBuiltinESMExports()
