const fs=require('node:fs'),p=require('node:path'),cp=require('node:child_process')
const base=p.resolve(__dirname,'../../../../../..'), snap=p.basename(p.resolve(__dirname,'../../../../..'))
const root=fs.mkdtempSync(p.join(base,'cosyee-storage-'))
console.log(root)
const env={SystemRoot:process.env.SystemRoot,PATH:p.dirname(process.execPath),TEST_CANDIDATE_SNAPSHOT:snap,
NODE_OPTIONS:'--require='+p.join(base,'guard.cjs')+' --require='+p.join(__dirname,'protect.cjs'),COSYEE_NO_UPSTREAM_FETCH:'1',COSYEE_NO_PRICING_FETCH:'1'}
for(const k of ['TEMP','TMP','TMPDIR','USERPROFILE','HOME','APPDATA','LOCALAPPDATA','COSYEE_HOME'])env[k]=root
const args=process.argv.slice(2)
if(['inject','archive','tierContracts'].includes(args[0]))env.STORAGE_INJECT='yes'
if(args[0]==='inject'&&args[1]==='batch')env.NODE_OPTIONS+=' --require='+p.join(__dirname,'inject-flush.cjs')
if(args[0]==='archiveFaults'){
 const assert=require('node:assert/strict')
 const run=(mode,cut)=>cp.spawnSync(process.execPath,[p.join(__dirname,'suite.mjs'),mode,cut],{cwd:root,env,stdio:'inherit',windowsHide:true,timeout:50000}).status
 const cuts=['staged','copied','verified','proved','cleaned']
 for(const cut of cuts)assert.equal(run('archiveCrash',cut),77)
 for(const cut of cuts)assert.equal(run('archiveRecover',cut),0)
}else if(args[0]==='faults'){
 const assert=require('node:assert/strict')
 const child=mode=>[process.execPath,[p.join(__dirname,'suite.mjs'),mode],{cwd:root,env,stdio:'inherit',windowsHide:true,timeout:30000}]
 const victim=cp.spawn(...child('crash'))
 const deadline=Date.now()+12000
 const wait=setInterval(()=>{
  if(!fs.existsSync(p.join(root,'ack'))&&Date.now()<deadline)return
  clearInterval(wait)
  try{
   assert(fs.existsSync(p.join(root,'ack')))
   assert.equal(cp.spawnSync(...child('contend')).status,0)
   victim.once('exit',()=>assert.equal(cp.spawnSync(...child('recover')).status,0))
  }finally{victim.kill('SIGKILL')}
 },50)
}else{
const result=cp.spawnSync(process.execPath,args[0]==='types'?[p.resolve(__dirname,'../../../../node_modules/typescript/bin/tsc'),'--project',p.join(__dirname,'tsconfig.json')]:[p.join(__dirname,'suite.mjs'),...args],{cwd:root,env,windowsHide:true,stdio:'inherit'})
process.exitCode=result.status??1
}
