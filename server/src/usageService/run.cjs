const fs=require('node:fs'), p=require('node:path'), cp=require('node:child_process'), assert=require('node:assert/strict')
const repo=p.resolve(__dirname,'../../..'), parent=p.dirname(repo), base=p.dirname(parent)
const guard=p.join(base,'guard.cjs'), proof=p.join(parent,'verified.json')
assert.equal(require(proof).target,repo)
const [name='guard.test.mjs',...extra]=process.argv.slice(2)
assert(/^(?:[a-z]+\.test\.mjs|types)$/.test(name))
const root=fs.mkdtempSync(p.join(base,'cosyee-obs-'))
console.log(root)
const env={SystemRoot:process.env.SystemRoot,PATH:p.dirname(process.execPath),TEST_CANDIDATE_SNAPSHOT:p.basename(parent),
COSYEE_NO_UPSTREAM_FETCH:'1',COSYEE_NO_PRICING_FETCH:'1',NODE_OPTIONS:'--require="'+guard+'" --require="'+p.join(repo,'server/src/observability/protect.cjs')+'"'}
for(const k of ['TEMP','TMP','TMPDIR','USERPROFILE','HOME','APPDATA','LOCALAPPDATA','COSYEE_HOME'])env[k]=root
env.NODE_OPTIONS=env.NODE_OPTIONS.split(p.sep).join('/')
const target=name==='types'?[p.join(repo,'node_modules/typescript/bin/tsc'),'-p',p.join(__dirname,'tsconfig.json')]:[p.join(__dirname,name.replace('.test.mjs','.check.mjs')),...extra]
const flags=['--permission','--allow-worker','--allow-fs-write='+root,...[repo,root,guard,proof].map(x=>'--allow-fs-read='+x)]
const result=cp.spawnSync(process.execPath,[...flags,...target],{cwd:root,env,windowsHide:true,stdio:'inherit'})
fs.writeFileSync(p.join(root,'result.json'),JSON.stringify({name,extra,status:result.status,signal:result.signal}))
if(result.error)throw result.error
process.exitCode=result.status??1
