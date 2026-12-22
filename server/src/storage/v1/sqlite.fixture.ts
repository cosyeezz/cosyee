import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {dirname,join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {workerData} from 'node:worker_threads'

const dir=dirname(workerData.file)
const flush=join(dir,'fail-flush'),commit=join(dir,'fail-next')
const sync=fs.fsyncSync
fs.fsyncSync=fd=>{
 if(fs.existsSync(flush)){
  fs.unlinkSync(flush)
  throw Object.assign(Error('synthetic flush failure'),{code:'EIO'})
 }
 sync(fd)
}
syncBuiltinESMExports()
const exec=DatabaseSync.prototype.exec
let full=false
DatabaseSync.prototype.exec=function(sql){
 if(sql==='PRAGMA synchronous=FULL')full=true
 if(sql==='PRAGMA synchronous=NORMAL')full=false
 if(sql==='COMMIT'&&fs.existsSync(commit)){
  const code=Number(fs.readFileSync(commit,'utf8'))
  fs.unlinkSync(commit)
  if(code===900){exec.call(this,sql);process.exit(90)}
  if(code===901)process.exit(91)
  throw Object.assign(Error('synthetic IO failure'),{errcode:code})
 }
 exec.call(this,sql)
 if(sql==='COMMIT'&&fs.existsSync(join(dir,'commits')))fs.appendFileSync(join(dir,'commits'),full?'F':'N')
}
