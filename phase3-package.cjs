// Offline, additive except knowledge index package. Never checks out or resets a working tree.
const fs=require('node:fs'), p=require('node:path'), assert=require('node:assert/strict')
const git=require('node:child_process').execFileSync
const sha=b=>require('node:crypto').createHash('sha256').update(b).digest('hex')
const tree=m=>sha(JSON.stringify(Object.entries(m).sort(([a],[b])=>a.localeCompare(b,'en'))))
const base=require('../../cosyee-cap-evidence-b032CU/candidate.json')
const receipt=require('../verified.json')
assert.equal(__dirname,receipt.target)
assert.equal(tree(base),receipt.sourceHash)
const read=(dir,name)=>fs.readFileSync(p.join(dir,name))
const indexName='docs/hello/index.md'
const indexBytes=read(__dirname,indexName)
const original=read(p.resolve(__dirname,'../../cosyee-snapshot-22SuaO/repo'),indexName)
assert.equal(sha(original),base[indexName])
assert(indexBytes.subarray(0,original.length).equals(original))
assert.equal(indexBytes.subarray(original.length).toString().trim(),'- phase3：隔离候选、同构会话、消息对账、工具与提示词')
for(const [name,digest] of Object.entries(base)) if(name!==indexName) assert.equal(sha(read(__dirname,name)),digest,name)
const files=[]
function walk(dir=''){
  for(const ent of fs.readdirSync(p.join(__dirname,dir),{withFileTypes:true})){
    if(['node_modules','.git','dist','.vite'].includes(ent.name)) continue
    const name=dir?dir+'/'+ent.name:ent.name
    if(ent.isDirectory()) walk(name)
    else if(!Object.hasOwn(base,name)){
      assert(ent.isFile() && /^(phase3[\w.-]*\.cjs|docs\/(phase3[\w.-]*\.md|hello\/phase3\/[\w.-]+\.md)|server\/src\/(phase3|storage|session|collab|delegate|systemPrompt)\/(?:phase3[\w./-]*|contract.ts|index.ts))$/.test(name),name)
      files.push(name)
    }
  }
}
walk()
const out=fs.mkdtempSync(p.resolve(__dirname,'../cosyee-phase3-'))
const replay=p.join(out,'replay')
fs.mkdirSync(replay)
fs.mkdirSync(p.join(replay,'docs/hello'),{recursive:true})
fs.writeFileSync(p.join(replay,indexName),original)
const delta={[indexName]:sha(indexBytes)}, patch=[]
const oldLines=original.toString().split('\n')
const tail=oldLines.pop()
assert.equal(tail,'')
patch.push('diff --git a/'+indexName+' b/'+indexName,'--- a/'+indexName,'+++ b/'+indexName,
  '@@ -1,'+oldLines.length+' +1,'+(oldLines.length+1)+' @@',...oldLines.map(s=>' '+s),
  '+'+indexBytes.subarray(original.length).toString().slice(0,-1))
for(const name of files.sort()){
  const b=read(__dirname,name)
  delta[name]=sha(b)
  const s=b.toString('utf8')
  assert(Buffer.from(s).equals(b)&&!s.includes('\0'))
  const lines=s.split('\n')
  const ended=lines.pop()
  if(ended) lines.push(ended)
  assert(lines.length)
  patch.push('diff --git a/'+name+' b/'+name,'new file mode 100644','--- /dev/null','+++ b/'+name,'@@ -0,0 +1,'+lines.length+' @@',...lines.map(x=>'+'+x))
  if(ended) patch.push('\\ No newline at end of file')
}
const write=(name,x)=>fs.writeFileSync(p.join(out,name),typeof x==='string'?x:JSON.stringify(x,null,2),{flag:'wx'})
write('changes.patch',patch.join('\n')+'\n')
const apply=(...flags)=>git('git',['-c','core.autocrlf=false','apply','--whitespace=nowarn',...flags,p.join(out,'changes.patch')],{cwd:replay,windowsHide:true})
apply('--check')
apply()
assert.equal(sha(read(replay,indexName)),delta[indexName])
for(const name of files) assert.equal(sha(read(replay,name)),delta[name],name)
apply('--reverse','--check')
apply('--reverse')
assert.equal(sha(read(replay,indexName)),base[indexName])
for(const name of files) assert(!fs.existsSync(p.join(replay,name)))
write('delta.json',delta)
write('candidate.json',{...base,...delta})
const report={base:receipt.sourceHash,deps:receipt.deps.hash,modified:1,added:files.length,candidate:tree({...base,...delta}),patch:sha(read(out,'changes.patch')),forward:true,reverse:true}
write('metadata.json',report)
console.log(out,report)
