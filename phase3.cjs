const fs = require('node:fs'), p = require('node:path'), cp = require('node:child_process'), assert = require('node:assert/strict');
const integration=p.resolve(__dirname,'../..'); const flags=['--snapshot='+p.basename(p.dirname(__dirname)),'--defaults',...process.argv.slice(2)];
const snapshot=flags[0]?.startsWith('--snapshot=')?flags.shift().slice('--snapshot='.length):null;
if(snapshot!==null) assert(/^cosyee-(?:baseline|snapshot)-[A-Za-z0-9]+$/.test(snapshot));
const root = snapshot?p.join(integration,snapshot,'repo'):p.resolve(integration,'../repo');
if(snapshot){
 const verified=require(p.join(integration,snapshot,'verified.json'));
 assert.equal(verified.target,root);
 assert.equal(verified.deps.hash,require(p.join(integration,'cosyee-evidence-ETzqQH/report.json')).deps.hash);
}
assert(snapshot && snapshot.startsWith('cosyee-snapshot-'));
const source=require(p.join(integration,snapshot,'verified.json'));
assert(source.id==='cosyee-tool-evidence-bLH4qq'||/^cosyee-cap-evidence-\w+$/.test(source.id));
assert.notEqual(snapshot,'cosyee-snapshot-LACA5Y');
const defaults=flags.includes('--defaults');
for (const dir of [root,integration]) assert.equal(fs.realpathSync.native(dir),dir);
// Offline entry checks. This file only selects existing tests, no product code or new interface.
assert(defaults && flags[0]==='--defaults' && flags.length>=2);
assert.equal(source.id,'cosyee-cap-evidence-b032CU');
assert.equal(source.sourceHash,'b6b0dd81e1a8c27c550a6e1ef3b5b5b92f27042b1eba0523663ba9e70971c4c6');
const integrationCheck = assert.equal(root,__dirname);
const suites = {storage:'storage',session:'session',mail:'collab',jobs:'delegate',tools:'delegate',prompt:'systemPrompt',integration:'phase3',perf:'phase3'};
const groups = {server:null};
for(const [key,dir] of Object.entries(suites)) groups[key]=[dir+'/phase3-'+key+'.test.ts'];
for(const name of flags.slice(1)) assert(Object.hasOwn(groups,name));
for (const key of flags.filter(key=>key!=='--defaults')) {
 const tests=groups[key];
 assert(tests||['server','shared','web','build','extension','bundle'].includes(key));
 const project=['capOldUi','web','build','webtests','webflow','toolPanel','capWeb','capImportUi','capDecisionUi'].includes(key)?'web':key==='shared'?'shared':'server';
 const cwd=p.join(root,project), temp=fs.mkdtempSync(p.join(integration,'cosyee-'+key+'-'));
 const env={SystemRoot:process.env.SystemRoot,PATH:p.dirname(process.execPath)+';'+process.env.SystemRoot+'\\System32',NODE_OPTIONS:'--require='+p.join(integration,'guard.cjs'),CI:'1',COSYEE_NO_PRICING_FETCH:'1',COSYEE_NO_UPSTREAM_FETCH:'1',COSYEE_PORT:'0',COSYEE_DB:p.join(temp,'test.sqlite')};
 for (const name of ['TEMP','TMP','TMPDIR','HOME','USERPROFILE','APPDATA','LOCALAPPDATA']) env[name]=temp;
 for (const [,name] of fs.readFileSync(p.join(root,'server/test-setup/fixture-home.ts'),'utf8').matchAll(/'([A-Z_0-9]+)'/g)) if(!env[name]) env[name]=p.join(temp,name);
 env.COSYEE_HOME=p.join(temp,'cosyee-state');
 // Test the project's actual default paths within this run's isolated COSYEE_HOME.
 if(defaults) delete env.COSYEE_CODEX_ACCOUNTS_DIR;
 if(snapshot)env.TEST_CANDIDATE_SNAPSHOT=snapshot;
 env.CLAUDE_CONFIG_DIR=p.join(temp,'claude');
 env.CODEX_HOME=p.join(temp,'codex');
 const bin=f=>p.join(root,'node_modules',f);
 const cli=tests?[bin('vitest/vitest.mjs'),'run',...tests.map(f=>'src/'+f),...(key==='capHttp'?['--testNamePattern','(GET /api/skills/content|POST /api/skills/reveal|POST /api/skills 与 /api/skills/remove)']:[]),'--no-cache','--maxWorkers=1','--minWorkers=1','--no-file-parallelism','--reporter=verbose']:
   key==='build'?[bin('vite/bin/vite.js'),'build']:
   key==='extension'?[p.join(root,'chrome-extension/build.mjs')]:
   key==='bundle'?[p.join(root,'server/scripts/bundle.mjs')]:
   [bin('typescript/bin/tsc'),'-p',p.join(cwd,'tsconfig.json'),'--noEmit'];
 env.COSYEE_BUNDLE_OUT=fs.mkdtempSync(p.join(temp,'cosyee-bundle-'));
 if(key==='build') assert(!fs.existsSync(p.join(cwd,'dist')));
 if(key==='extension') assert(!fs.existsSync(p.join(root,'chrome-extension','dist')));
 console.log(key,temp);
 const logFile=p.join(temp,'result.log'),fd=fs.openSync(logFile,'wx');
 const started=Date.now();
 const r=cp.spawnSync(process.execPath,cli,{env,cwd,timeout:240000,stdio:['ignore',fd,fd],windowsHide:true});
 fs.closeSync(fd);
 const out=fs.readFileSync(logFile,'utf8');
 const result={temp,root,snapshot,key,defaults,started,finished:Date.now(),pid:r.pid,exit:r.status,signal:r.signal};
 fs.appendFileSync(p.join(temp,'cap-processes.log'),JSON.stringify(result)+'\n');
 fs.writeFileSync(p.join(temp,'run.json'),JSON.stringify(result,null,2),{flag:'wx'});
 console.log(r.status,out.replace(/\x1b\[[0-9;]*m/g,'').split(/\r?\n/).filter(s=>/error TS|Test Files|Tests  |FAIL |Error:|built in/.test(s)).slice(0,11).join('\n').slice(0,1300));
 if(r.status!==0) process.exitCode=1;
 const records=fs.readFileSync(p.join(temp,'children.log'),'utf8');
 for(const [,id] of records.matchAll(/ child (\d+)/g)){
   try {process.kill(Number(id),0);throw Error('still running '+id)}catch(e){if(e.code!=='ESRCH')throw e}
 }
}
