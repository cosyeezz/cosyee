import { createRequire } from 'node:module';
import { copyFileSync, mkdtempSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { Phase3Jobs } from '../delegate/phase3-jobs.js';
import { Storage, fixtureWriter } from '../storage/index.js';
import { deliveryJournal } from '../collab/phase3-mail.js';

const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const relation=(id:string)=>id==='S'?{kind:'main' as const}:{kind:'delegate' as const,parent:'S'};
const key={taskId:'T',attemptId:'A'};
function pair(name:string, n:number, before:(i:number)=>void, after:(i:number)=>void) {
  const times:number[][]=[[],[]];
  for(let i=0;i<n+10;i++) for(const k of i%2?[1,0]:[0,1]){
    const t=performance.now();
    (k?after:before)(i);
    if(i>=10) times[k].push(performance.now()-t);
  }
  const stats=times.map(row=>{
    row.sort((a,b)=>a-b);
    return [.5,.95].map(q=>Number(row[Math.ceil(q*n)-1].toFixed(5)));
  });
  console.log('ROUND3',name,n,JSON.stringify(stats));
}

it('compares first connection and schema validation for empty and dense turn files',()=>{
  const dir=mkdtempSync(join(tmpdir(),'p3-file-'));
  for(const size of [0,20]){
    const file=join(dir,'seed'+size);
    const db=new DatabaseSync(file);
    const jobs=new Phase3Jobs(db,relation,{message:()=>key});
    jobs.start('S',{...key,child:'D',requirement:'test'});
    db.exec('BEGIN');
    for(let i=0;i<500;i++) jobs.turn(key,'r'+i,Array.from({length:size},(_,j)=>i+'-'+j));
    db.exec('COMMIT');
    expect(db.prepare('SELECT count(*) n FROM turn_messages').get()?.n).toBe(500*size);
    db.close();
    const path=(i:number,k:number)=>file+'-'+i+'-'+k;
    for(let i=0;i<50;i++) for(const k of [0,1]) copyFileSync(file,path(i,k));
    const open=(i:number,k:number)=>{
      const c=new DatabaseSync(path(i,k));
      try {
        c.prepare('SELECT count(*) FROM turn_refs').get();
        if(k) new Phase3Jobs(c,relation);
      } finally { c.close(); }
    };
    console.log('SIZE',size,statSync(file).size);
    pair('first-open-'+size,40,i=>open(i,0),i=>open(i,1));
  }
},60000);


it('measures sequential registration and two-connection contention',()=>{
  const a=new Storage('instance'), b=a.connect();
  try {
    const first=deliveryJournal(a), second=deliveryJournal(b);
    const x=fixtureWriter(a), y=fixtureWriter(b);
    expect(x.acquire()).toBe(true);
    b.sql('PRAGMA busy_timeout=0').get();
    pair('read-vs-message-claim',500,i=>{a.sql('SELECT digest FROM delivery_proofs WHERE id=?').get(String(i));},
      i=>{if(first.claim(String(i),'S','payload')!=='first') throw Error('duplicate');});
    let busy=0;
    pair('contender-free-vs-locked',100,()=>{if(y.acquire()) throw Error('stale writer');},()=>{
      x.write(()=>{
        try { y.acquire(); } catch(e) {
          if(String(e).includes('database is locked')) { busy++; return; }
          throw e;
        }
        throw Error('lock bypassed');
      });
    });
    expect(busy).toBe(110);
    expect(x.release()).toBe(true);
    expect(y.acquire()).toBe(true);
    expect(second.claim('1','S','payload')).toBe('review');
    expect(b.sql('SELECT count(*) n FROM delivery_proofs').get()?.n).toBe(510);
  } finally { b.close();a.close(); }
});
it('measures append correlation against ordinary corrections',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const jobs=new Phase3Jobs(db,id=>id==='S'?{kind:'main'}:{kind:'delegate',parent:'S'});
    const other={taskId:'U',attemptId:'B'};
    jobs.start('S',{...key,child:'D',requirement:'test'});
    jobs.start('S',{...other,child:'E',requirement:'test'});
    pair('correct-vs-append',500,()=>jobs.correct('S',key,'test'),i=>jobs.append('S',other,'m'+i,'test'));
    expect(db.prepare('SELECT count(*) n FROM append_refs').get()?.n).toBe(510);
  } finally { db.close(); }
});


import { Worker } from 'node:worker_threads';
it('checks simultaneous SQLite writes on a temporary file from independent worker connections',async()=>{
  const file=join(mkdtempSync(join(tmpdir(),'p3-contention-')),'writes.sqlite');
  const owner=new DatabaseSync(file);
  owner.exec('PRAGMA journal_mode=WAL; CREATE TABLE events(k INTEGER PRIMARY KEY, origin INTEGER NOT NULL)');
  const run=async(count:number)=>{
    const gate=new SharedArrayBuffer(4);
    const workers=Array.from({length:count},(_,id)=>new Worker(`
      const {workerData:w,parentPort:p}=require('node:worker_threads');
      const db=new (require('node:sqlite').DatabaseSync)(w.file);
      db.exec('PRAGMA busy_timeout=5000');
      const add=db.prepare('INSERT OR IGNORE INTO events VALUES(?,?)');
      const gate=new Int32Array(w.gate);
      p.postMessage('ready');
      Atomics.wait(gate,0,0,10000);
      const times=[];
      let won=0;
      for(let i=0;i<110;i++){
        const t=performance.now();
        won+=Number(add.run(i,w.id).changes);
        if(i>=10) times.push(performance.now()-t);
      }
      db.close();
      p.postMessage({times,won});
    `,{eval:true,workerData:{gate,file,id}}));
    let ready=0;
    try {
      const values=await Promise.all(workers.map(w=>new Promise<{times:number[];won:number}>((resolve,reject)=>{
        w.once('error',reject);
        w.on('message',v=>{
          if(v!=='ready') return resolve(v);
          if(++ready===count){
            const a=new Int32Array(gate);
            Atomics.store(a,0,1);Atomics.notify(a,0);
          }
        });
      })));
      expect(values.reduce((n,r)=>n+r.won,0)).toBe(110);
      expect(owner.prepare('SELECT count(*) n FROM events').get()?.n).toBe(110);
      const times=values.flatMap(r=>r.times).sort((a,b)=>a-b);
      console.log('SQLITE-WRITERS',count,times.length,[.5,.95,1].map(p=>times[Math.ceil(times.length*p)-1].toFixed(4)));
    } finally { await Promise.all(workers.map(w=>w.terminate())); }
  };
  try {
    await run(1);
    owner.exec('DELETE FROM events');
    await run(2);
  } finally { owner.close(); }
},30000);
