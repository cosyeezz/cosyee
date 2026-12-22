// Loaded after both guards, only for the isolated batch fault suite.
const fs=require('node:fs'),path=require('node:path')
require('node:assert/strict').equal(globalThis.storageGuard,process.env.TEMP)
const flag=path.join(process.env.TEMP,'fail-flush'),sync=fs.fsyncSync
fs.fsyncSync=fd=>{
 if(fs.existsSync(flag)){
  fs.unlinkSync(flag)
  throw Object.assign(Error('synthetic flush failure'),{code:'EIO'})
 }
 return sync(fd)
}
require('node:module').syncBuiltinESMExports()
