import type {BatchStore,DataStore,Partitions} from '../storage/v1/index.ts'
import {commit,day,digest,ensureSchema,read} from './ledger.ts'

const registry=['CREATE TABLE IF NOT EXISTS usage_copy(k TEXT PRIMARY KEY,v INTEGER,h TEXT,month TEXT,at INTEGER)']
// 与 ledger 的 coldSchema 一致；只复制，不启动过期或归档维护。
const coldSchema=[
 'CREATE TABLE IF NOT EXISTS detail(k TEXT PRIMARY KEY,t INTEGER,v INTEGER,h TEXT,body TEXT)',
 'CREATE INDEX IF NOT EXISTS bytime ON detail(t,k)',
 'CREATE TABLE IF NOT EXISTS usage_expired(k TEXT PRIMARY KEY,v INTEGER NOT NULL)'
]
type Row={k:string,t:number,v:number,h:string,body:string}
const monthOf=(t:number)=>'m'+new Date(t).toISOString().slice(0,7).replace('-','')

async function copy(cold:BatchStore,month:string,rows:Row[]){
 await ensureSchema(cold,coldSchema,4)
 const items=rows.map(({k,t,v,h,body})=>({id:`copy:${month}:${k}:${v}`,steps:[{
  sql:`INSERT INTO detail SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM usage_expired WHERE k=? AND v>=?)
       ON CONFLICT(k) DO UPDATE SET t=excluded.t,v=excluded.v,h=excluded.h,body=excluded.body WHERE detail.v<excluded.v`,
  params:[k,t,v,h,body,k,v]
 }]}))
 // 包括重启后登记缺失的情况：先按原号结算，只有确定此前没有提交才发起写入。
 const ids=items.map(item=>item.id)
 const prior=await cold.lookupBatch(ids,{settle:true})
 if(prior.status!=='ok'||!prior.settled)throw Error('copy lookup unavailable')
 const missing=items.filter((_,i)=>prior.items[i].status==='unknown')
 if(missing.length){
  const result=await cold.writeBatch(missing,{priority:4})
  if(result.status==='unknown'){
   const found=await cold.lookupBatch(ids,{settle:true})
   if(found.status!=='ok'||!found.settled||!ids.every((id,i)=>found.items[i]?.id===id&&found.items[i].status==='committed'))throw Error('copy unknown')
  }else if(result.status!=='committed')throw Error(result.status)
 }
 const actual:Row[]=await read(cold,'SELECT * FROM detail WHERE k IN (SELECT value FROM json_each(?))',JSON.stringify(rows.map(r=>r.k)))
 const byKey=new Map(actual.map(r=>[r.k,r]))
 return rows.filter(({k,t,v,h})=>{
  const r=byKey.get(k)
  return r&&r.t===t&&r.v===v&&r.h===h&&digest(r.body)===h
 })
}

export function createCopyArchive(o:{hot:DataStore;partitions:Partitions;intervalMs?:number;batch?:number;now?:()=>number}){
 const {hot,partitions,now=Date.now}=o
 const limit=Math.min(16,Math.max(1,Math.floor(o.batch??16)||1))
 const interval=Math.min(2_147_483_647,Math.max(1,o.intervalMs||60_000))
 const stats={copied:0,failed:0,lastAt:null as number|null}
 let running:Promise<number>|undefined,timer:ReturnType<typeof setTimeout>|undefined
 let started=false,stopped=false,delay=interval,backlog=false
 // 核对不过的明细本次运行内不再取，否则会一直占住队首；重启后重新核对。
 const bad=new Set<string>()
 // 已复制的明细仍留在热库，不能按热库行数算待归档。
 async function pending(){
  await ensureSchema(hot,registry,4)
  const [{n}]=await read(hot,`SELECT count(*) n FROM detail d WHERE d.t<=?
   AND NOT EXISTS(SELECT 1 FROM usage_copy c WHERE c.k=d.k AND c.v=d.v AND c.h=d.h)`,now()-day)
  return Number(n)
 }
 async function round(){
  const at=now()
  stats.lastAt=at
  await ensureSchema(hot,registry,4)
  const due:Row[]=await read(hot,`SELECT d.* FROM detail d WHERE d.t<=?
   AND NOT EXISTS(SELECT 1 FROM pending p WHERE p.k=d.k)
   AND NOT EXISTS(SELECT 1 FROM usage_copy c WHERE c.k=d.k AND c.v=d.v AND c.h=d.h)
   AND d.k||':'||d.v||':'||d.h NOT IN (SELECT value FROM json_each(?))
   ORDER BY d.t,d.k LIMIT ?`,at-day,JSON.stringify([...bad]),limit)
  backlog=due.length>0
  if(!due.length)return 0
  const month=monthOf(due[0].t),rows=due.filter(r=>monthOf(r.t)===month)
  const intact=rows.filter(r=>digest(r.body)===r.h)
  let good:Row[]=[]
  if(intact.length)await partitions.use(month,async cold=>{
   good=await copy(cold,month,intact)
   if(!good.length)return
   // 冷写期间热明细可能已修订。登记时在同一热事务重新核对版本和 pending。
   await commit(hot,good.map(({k,t,v,h})=>({sql:`INSERT INTO usage_copy SELECT k,v,h,?,? FROM detail
    WHERE k=? AND t=? AND v=? AND h=? AND NOT EXISTS(SELECT 1 FROM pending WHERE k=?)
    ON CONFLICT(k) DO UPDATE SET v=excluded.v,h=excluded.h,month=excluded.month,at=excluded.at WHERE usage_copy.v<excluded.v`,
    params:[month,at,k,t,v,h,k],expect:1})),undefined,4)
  },true)
  for(const r of rows)if(!good.includes(r)){bad.add(`${r.k}:${r.v}:${r.h}`);stats.failed++}
  return good.length
 }
 function schedule(){
  if(!started||stopped)return
  timer=setTimeout(()=>{void run()},delay)
  timer.unref()
 }
 function run():Promise<number>{
  if(running)return running
  if(stopped)return Promise.resolve(0)
  clearTimeout(timer)
  running=round().then(n=>{stats.copied+=n;delay=backlog?Math.min(interval,1000):interval;return n},()=>{
   stats.failed++;delay=Math.min(delay*2,interval*16,2_147_483_647);return 0
  }).finally(()=>{running=undefined;schedule()})
  return running
 }
 return {
  async start(){if(started)return;started=true;stopped=false;await run()},
  run,
  pending,
  async stop(){started=false;stopped=true;clearTimeout(timer);await running},
  stats:()=>({...stats})
 }
}
