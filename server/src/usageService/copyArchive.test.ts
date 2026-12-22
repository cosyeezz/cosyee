import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {mkdtemp} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Storage,Partitions,type Store} from '../storage/v1/index.ts'
import {commit,day,digest,Ledger,read} from './ledger.ts'
import {Queries} from './query.ts'
import {createCopyArchive} from './copyArchive.ts'

let root:string,db:Storage,hot:Store,summary:Store,pool:Partitions,ledger:Ledger
let copier:ReturnType<typeof createCopyArchive>
const now=Date.UTC(2026,2,2)
async function open(clock=now){
 db=new Storage(root)
 await db.start()
 hot=db.store('usage');summary=db.store('sessions')
 pool=new Partitions(join(root,'cold'),db.store('global'))
 await pool.start()
 ledger=new Ledger({hot,summary,pool},()=>{throw Error('unused')})
 await ledger.start();await ledger.stop()
 copier=createCopyArchive({hot,partitions:pool,now:()=>clock})
}
async function close(){
 await copier?.stop();await pool?.close();await db?.close()
}
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'cosyee-copy-'));await open()})
afterEach(async()=>{vi.restoreAllMocks();await close()})

function row(k:string,t:number,v=1){
 const body=JSON.stringify({event:{requestId:k,execution:{machine:'local'},revision:v,occurredAt:t},price:{}})
 return {k,t,v,h:digest(body),body}
}
async function seed(...rows:ReturnType<typeof row>[]){
 await commit(hot,rows.flatMap(({k,t,v,h,body})=>[
  {sql:'INSERT OR REPLACE INTO detail VALUES(?,?,?,?,?)',params:[k,t,v,h,body]},
  {sql:`INSERT OR REPLACE INTO head(k,t,v,h,location) VALUES(?,?,?,?,'hot')`,params:[k,t,v,h]}
 ]))
 await commit(summary,[...rows.map(({k,v,h})=>({sql:`INSERT OR REPLACE INTO applied VALUES(?,?,?,'test','{}')`,params:[k,v,h]})),
  {sql:`INSERT OR REPLACE INTO totals SELECT 'test','requests',count(*) FROM applied`}])
}
const registry=()=>read(hot,'SELECT * FROM usage_copy ORDER BY k')
const cold=(month:string)=>pool.use(month,s=>read(s,'SELECT * FROM detail ORDER BY k'))
const snapshot=()=>Promise.all([read(hot,'SELECT * FROM detail ORDER BY k'),read(hot,'SELECT * FROM head ORDER BY k'),
 read(summary,'SELECT * FROM applied ORDER BY k'),read(summary,'SELECT * FROM totals ORDER BY bucket,metric')])

it('满 24 小时且无 pending 才复制，同批不跨 UTC 月，修订后重复制',async()=>{
 const feb=row('feb',now-day-1),mar=row('mar',now-day)
 await seed(feb,mar,row('young',now-day+60_000),row('pending',now-2*day))
 await commit(hot,[{sql:`INSERT INTO pending(k) VALUES('pending')`}])
 const before=await snapshot()
 expect(await copier.pending()).toBe(3)
 expect(await copier.run()).toBe(1)
 expect(await copier.pending()).toBe(2)
 expect(await cold('m202602')).toEqual([feb])
 expect(await copier.run()).toBe(1)
 expect(await cold('m202603')).toEqual([mar])
 expect(await copier.run()).toBe(0)
 expect(await snapshot()).toEqual(before)
 const next=row('mar',mar.t,2)
 await seed(next)
 expect(await copier.pending()).toBe(2)
 expect(await copier.run()).toBe(1)
 expect(await copier.pending()).toBe(1)
 expect(await cold('m202603')).toEqual([next])
 expect(await registry()).toEqual([feb,next].map(({k,v,h},i)=>({k,v,h,month:i?'m202603':'m202602',at:now})))
 expect(copier.stats()).toEqual({copied:3,failed:0,lastAt:now})
})

it('冷写成功、登记前失败，重开后按原号结算，不重写也不重复计费',async()=>{
 const r=row('lost',now-day)
 await seed(r)
 const before=await snapshot(),write=hot.write.bind(hot)
 vi.spyOn(hot,'write').mockImplementation((steps,o)=>{
  if(steps[0].sql.startsWith('INSERT INTO usage_copy'))throw Error('interrupted')
  return write(steps,o)
 })
 expect(await copier.run()).toBe(0)
 expect(await registry()).toEqual([])
 expect(await cold('m202603')).toEqual([r])
 await close();await open()
 await pool.use('m202603',async s=>{
  const batch=vi.spyOn(s,'writeBatch')
  expect(await copier.run()).toBe(1)
  expect(batch).not.toHaveBeenCalled()
 })
 expect(await copier.run()).toBe(0)
 expect(await cold('m202603')).toEqual([r])
 expect(await registry()).toHaveLength(1)
 expect(await snapshot()).toEqual(before)
})

it('未知和故障不登记，下一轮仍按原号查；丢回包但结算成功可登记',async()=>{
 const r=row('retry',now-day)
 await seed(r)
 await pool.use('m202603',async s=>{
  const original=s.writeBatch.bind(s),lookup=vi.spyOn(s,'lookupBatch')
  const write=vi.spyOn(s,'writeBatch').mockResolvedValueOnce({status:'unknown',items:[]})
   .mockRejectedValueOnce(Error('offline')).mockImplementationOnce(async(items,o)=>{
    await original(items,o);return {status:'unknown',items:[]}
   })
  for(let i=0;i<2;i++){
   expect(await copier.run()).toBe(0)
   expect(await registry()).toEqual([])
  }
  expect(await copier.run()).toBe(1)
  expect(write.mock.calls.map(([items])=>items[0].id)).toEqual(Array(3).fill('copy:m202603:retry:1'))
  expect(lookup.mock.calls).toEqual(Array(5).fill([['copy:m202603:retry:1'],{settle:true}]))
 },true)
 expect(copier.stats()).toEqual({copied:1,failed:2,lastAt:now})
})

it('不覆盖较新冷版本，正文损坏不登记',async()=>{
 const r=row('verify',now-day)
 await seed(r)
 await pool.use('m202603',async s=>{
  await commit(s,[{sql:'CREATE TABLE detail(k TEXT PRIMARY KEY,t INTEGER,v INTEGER,h TEXT,body TEXT)'},
   {sql:'INSERT INTO detail VALUES(?,?,?,?,?)',params:Object.values(row(r.k,r.t,2))}])
  expect(await copier.run()).toBe(0)
  expect(await cold('m202603')).toEqual([row(r.k,r.t,2)])
  await commit(s,[{sql:`UPDATE detail SET v=1,h=?,body='bad'`,params:[r.h]}])
  copier=createCopyArchive({hot,partitions:pool,now:()=>now})
  expect(await copier.run()).toBe(0)
  expect(await registry()).toEqual([])
 },true)
})

it('坏明细只跳过自己，不挡后面的归档',async()=>{
 const rows=Array.from({length:18},(_,i)=>row(`b${String(i).padStart(2,'0')}`,now-day)),ok=row('ok',now-day)
 await seed(...rows,ok)
 await commit(hot,[{sql:`UPDATE detail SET body='bad' WHERE k<>'ok'`}])
 expect(await copier.run()).toBe(0)
 expect(await copier.run()).toBe(1)
 expect(await copier.run()).toBe(0)
 expect(await cold('m202603')).toEqual([ok])
 expect((await registry()).map(r=>r.k)).toEqual(['ok'])
 expect(copier.stats()).toEqual({copied:1,failed:18,lastAt:now})
})

it('有积压时很快续下一轮，不等整个周期',async()=>{
 await seed(row('feb',now-day-1),row('mar',now-day))
 await copier.start()
 await vi.waitFor(()=>expect(copier.stats().copied).toBe(2),{timeout:5000,interval:50})
})

it('95 天明细都保留，查询仅看 90 天，汇总、热明细和位置均不变',async()=>{
 const clock=Date.now(),rows=Array.from({length:95},(_,i)=>row(`d${i}`,clock-(i+1)*day+3600000))
 await seed(...rows)
 const before=await snapshot()
 copier=createCopyArchive({hot,partitions:pool,batch:100,now:()=>clock+3600000})
 const query=new Queries(ledger,async()=>({revision:'1',allows:()=>true,monitor:false,export:false}))
 const page=await query.page({limit:100})
 expect(page.items).toHaveLength(90)
 for(let i=0;i<12;i++){
  const n=await copier.run()
  expect(n).toBeLessThanOrEqual(16)
  if(!n)break
 }
 expect(copier.stats().copied).toBe(95)
 expect(await registry()).toHaveLength(95)
 const all=[]
 for(const {k} of await pool.list())all.push(...await cold(k))
 expect(all.sort((a,b)=>b.t-a.t)).toEqual(rows)
 expect(await snapshot()).toEqual(before)
 expect(await query.page({limit:100})).toEqual(page)
})

it('并发轮次合并，stop 等待本轮后不再调度',async()=>{
 await seed(row('stop',now-day))
 let release!:()=>void
 const gate=new Promise<void>(resolve=>{release=resolve}),original=hot.read.bind(hot)
 vi.spyOn(hot,'read').mockImplementationOnce(async(...a)=>{await gate;return original(...a)})
 const start=copier.start(),running=copier.run()
 let done=false
 const stop=copier.stop().then(()=>{done=true})
 await Promise.resolve();expect(done).toBe(false)
 release();await start;await stop
 expect(await running).toBe(1)
 expect(await copier.run()).toBe(0)
 expect(copier.stats().copied).toBe(1)
})
