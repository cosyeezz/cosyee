import assert from 'node:assert/strict'
import type {Store} from './core.ts'
import {StreamBuffer} from './stream.ts'
import {it} from './storage.fixture.ts'
it('stream conflicts',async({db})=>test(db.store('sessions')))
async function test(s:Store){
 const create=await s.write([{sql:'CREATE TABLE frames(sid TEXT PRIMARY KEY,binding INTEGER,ctx INTEGER,seq INTEGER,body TEXT,done INTEGER)'}],{id:'frames'})
 assert.equal(create.status,'committed')
 const make=(id:string)=>new StreamBuffer(s,id,{
  begin:()=>[{sql:"INSERT INTO frames VALUES(?,1,1,0,'',0)",params:[id],expect:1}],
  append:(text,from,to,end)=>[{sql:'UPDATE frames SET body=body||?,seq=?,done=? WHERE sid=? AND binding=1 AND ctx=1 AND seq=? AND done=0',params:[text,to,+end,id,from],expect:1}]
 })
 const a=make('a'),b=make('b')
 await a.begin();await b.begin()
 assert.equal(a.accept(2,'late'),'conflict')
 assert.equal(a.accept(1,'first'),'buffered')
 assert.equal(a.accept(2,'x'.repeat(32769)),'overloaded')
 assert.equal((await a.flush()).status,'committed')
 a.accept(2,'last');b.accept(1,'stale')
 await s.write([{sql:"UPDATE frames SET binding=2,ctx=2 WHERE sid='b'"}],{id:'switch'})
 assert.equal((await b.flush(true)).status,'conflict')
 assert.equal((await a.flush(true)).status,'committed')
 assert.deepEqual((await s.read([{sql:'SELECT body,done FROM frames ORDER BY sid'}])).rows[0],[{body:'firstlast',done:1},{body:'',done:0}])
 await s.read([{sql:'SELECT 1'}],{priority:0})
 const cancelled=new AbortController()
 const delayed=s.write([{sql:"UPDATE frames SET seq=999"}],{priority:4,id:'delayed',signal:cancelled.signal})
 cancelled.abort()
 assert.equal((await delayed).status,'cancelled')
 assert.equal((await s.lookup('delayed')).status,'unknown')
 const writes=await Promise.all(Array.from({length:10},(_,i)=>s.write([{sql:"UPDATE frames SET seq=seq+1 WHERE sid='a' AND seq=?",params:[2],expect:1}],{id:'race'+i,batchable:true,sessionId:'s'+i})))
 assert.equal(writes.filter(r=>r.status==='committed').length,1)
 assert.equal(writes.filter(r=>r.status==='conflict').length,9)
 assert.equal((await s.write([{sql:"ATTACH DATABASE ':memory:' AS other"}],{id:'unsafe'})).status,'restricted')
 assert.equal((await s.read([{sql:'WITH RECURSIVE x(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM x) SELECT i FROM x'}])).status,'limit')
}
