import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';
import { Storage } from '../storage/index.js';
import { Sessions } from '../session/index.js';
import { Phase3Jobs } from '../delegate/phase3-jobs.js';
import { sendPeer, reconcile } from '../collab/phase3-mail.js';
import { assembleMainPrompt, joinPromptSegments } from '../systemPrompt/assemble.js';
import { PromptService } from '../systemPrompt/phase3.js';

vi.mock('../skillsDisk.js', () => ({ builtinSkills: () => [], listDiskSkills: () => [] }));
vi.mock('../hello/global.js', () => ({ readGlobalInjection: () => '' }));
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
type Op = () => unknown;
async function pair(name:string, before:Op, after:Op) {
  const samples:number[][]=[[],[]];
  const ops=[before,after];
  for(let i=-50;i<500;i++) {
    for(const index of (i&1 ? [0,1] : [1,0])) {
      const start=performance.now();
      await ops[index]();
      if(i>=0) samples[index].push(performance.now()-start);
    }
  }
  const times=samples.map(a=>{
    a.sort((x,y)=>x-y);
    return [a[249],a[474]].map(t=>Number(t.toFixed(6)));
  });
  console.log('PAIR-ms',name,JSON.stringify(times));
  expect(times[1][1]-times[0][1]).toBeLessThan(5);
}
it('compares isolated operations with their underlying primitives',async()=>{
  const db=new DatabaseSync(':memory:');
  const store=new Storage('instance');
  const sessions=new Sessions(store,{});
  const prompt=new PromptService({authorize:()=>({tools:[]})});
  try {
    const jobs=new Phase3Jobs(db,id=>id==='S'?{kind:'main'}:{kind:'delegate',parent:'S'});
    const key={taskId:'T',attemptId:'A'};
    const text='x'.repeat(100000);
    jobs.start('S',{...key,child:'D',requirement:'test'});
    jobs.finish(key,{state:'done',resultId:'R',text});
    const config={account:{machine:'local',type:'mock',accountId:'a'},cwd:'/test',model:'m',effort:'low',permissionMode:'plan',promptRef:'v1'};
    store.transaction(()=>{
      for(let i=0;i<1000;i++) sessions.create({sessionId:String(i),projectId:'P',userId:'U',manager:'local'},config);
    });
    const messenger={send:async (_from:string,_command:Record<string,unknown>)=>({ok:true as const,msgId:'M',sessionId:'D'})};
    const command={session_id:'D',message:'test'};
    await pair('identity-vs-session',()=>store.sql('SELECT identity FROM sessions WHERE id=?').get('500'),()=>sessions.get('500'));
    await pair('send-vs-route',()=>messenger.send('S',command),async()=>{
      const sent=await sendPeer(messenger,'S',command);
      if(sent.ok) return reconcile({messageId:sent.msgId,receipt:'reserved'});
    });
    await pair('slice-vs-authorized-page',()=>text.slice(0,20000),()=>jobs.read('S','R'));
    const opts={planMode:false,intentTools:true,delegate:null,global:'',caveman:null,peer:'',report:''};
    await pair('main-vs-versioned',()=>joinPromptSegments(assembleMainPrompt(opts)),()=>prompt.assemble({
      role:'main',session:'S',project:'P',engine:'mock',model:'m',options:opts
    }));
  } finally {prompt.close();store.close();db.close();}
},30000);

it('measures the ownership check on reopening a synthetic job schema', async () => {
  const db=new DatabaseSync(':memory:');
  const open=()=>new Phase3Jobs(db,id=>id==='S'?{kind:'main'}:{kind:'delegate',parent:'S'});
  try {
    const jobs=open();
    const key={taskId:'T',attemptId:'A'};
    jobs.start('S',{...key,child:'D',requirement:'test'});
    for(let i=0;i<1000;i++) jobs.turn(key,'r'+i,[]);
    const base=()=>db.prepare('SELECT count(*) FROM turn_refs').get();
    await pair('count-vs-open-1000-empty',base,open);
    db.prepare('INSERT INTO turn_refs VALUES(?,?,?)').run('A','legacy','["missing"]');
    await pair('count-vs-reject-last',base,()=>{
      try { open(); } catch(e) {
        if (String(e).includes('missing turn message ownership')) return;
        throw e;
      }
      throw Error('unexpected acceptance');
    });
  } finally { db.close(); }
},30000);
