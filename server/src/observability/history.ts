import { createRequire } from 'node:module'
import { existsSync, mkdirSync, renameSync, statfsSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { registry } from '../../../shared/src/observability/v1/registry.ts'
import { absorb, bounds, copy, merge, summarize } from './aggregate.ts'
import { tiers } from './retention.ts'
import type { Aggregate } from './aggregate.ts'
import type { Alert } from './alerts.ts'
import type { Window } from './retention.ts'

const minute=60_000,hour=3_600_000,day=86_400_000,MiB=1024**2
export const flushMs=10_000
const pendingLimit=8192,pruneBatch=4096,reserveBytes=256*MiB
const kept=tiers.filter(([width])=>width>=minute)
const ranges={hour:[60,minute],day:[24,hour],week:[168,hour],quarter:[90,day],year:[365,day]} as const
export type Range=keyof typeof ranges
export const isRange=(value:unknown):value is Range=>typeof value==='string' && Object.hasOwn(ranges,value)

type Reason='open'|'full'|'io'|'corrupt'|'newer'
export type Persistence={state:'healthy'|'degraded'|'off';reason?:Reason|'worker';bytes:number;limitBytes:number
  lastWriteAt?:number;windowMs?:number;lost:number;recovered?:boolean}
export type Run={startedAt:number;seenAt:number;endedAt?:number;clean?:boolean;current:boolean}
export type Slot={start:number;state:'data'|'empty'|'stopped'|'unrecorded'|'removed';n?:number;p50?:number;p95?:number;p99?:number;max?:number;error?:number}
export type HistoryRequest={range:Range;metric?:string}
export type HistoryOptions={file:string;started:number;diskBytes?:number;freeBytes?:()=>number}
export type History=ReturnType<typeof openHistory>

// counts 按 aggregate.ts 的 bounds 下标保存；边界一变，旧数据就不能合并，必须升版本并迁移。
const version=1
const schema=`
CREATE TABLE series(id INTEGER PRIMARY KEY, name TEXT NOT NULL, labels TEXT NOT NULL, UNIQUE(name,labels));
CREATE TABLE buckets(width INTEGER, start INTEGER, series INTEGER, count INTEGER, sum REAL, min REAL, max REAL,
  success INTEGER, failed INTEGER, first_at INTEGER, last_at INTEGER, last REAL, counts TEXT, PRIMARY KEY(width,start,series)) WITHOUT ROWID;
CREATE TABLE removed(width INTEGER PRIMARY KEY, until INTEGER);
CREATE TABLE alerts(id INTEGER PRIMARY KEY, rule TEXT, level TEXT, at INTEGER, updated INTEGER, value REAL, baseline REAL, samples INTEGER,
  occurrences INTEGER, previous TEXT, acknowledged INTEGER, silent_until INTEGER, recovered_at INTEGER);
CREATE TABLE runs(started INTEGER PRIMARY KEY, seen INTEGER NOT NULL, ended INTEGER, clean INTEGER);
PRAGMA user_version=${version};`

type Row=Record<string,number|string|null>
type Pending={width:number;start:number;labels:string;data:Aggregate}
const floor=(at:number,width:number)=>Math.floor(at/width)*width

function encode(counts:readonly number[]){
  const pairs:number[]=[]
  counts.forEach((n,i)=>{if(n)pairs.push(i,n)})
  return JSON.stringify(pairs)
}
function decode(name:string,labels:string,row:Row):Aggregate{
  const counts=Array<number>(bounds.length+1).fill(0),pairs=JSON.parse(row.counts as string) as number[]
  for(let i=0;i<pairs.length;i+=2)counts[pairs[i]!]=pairs[i+1]!
  if(counts.reduce((a,b)=>a+b)!==Number(row.count))throw Error('bad counts')
  const spec=registry[name]
  return {name,kind:spec.kind,labels:labels?JSON.parse(labels):undefined,source:spec.source,unit:spec.unit,bounds,counts,
    count:Number(row.count),sum:Number(row.sum),min:Number(row.min),max:Number(row.max),success:Number(row.success),failed:Number(row.failed),
    firstAt:Number(row.first_at),at:Number(row.last_at),last:Number(row.last)}
}
const fromSqlite=(error:unknown)=>(error as {errcode?:number}|undefined)?.errcode!==undefined
const optional=(value:number|string|null)=>value===null?undefined:Number(value)
function toAlert(row:Row):Alert{
  return {id:`D${row.id}`,fingerprint:'',rule:row.rule as Alert['rule'],level:row.level as Alert['level'],
    at:Number(row.at),updated:Number(row.updated),value:Number(row.value),baseline:optional(row.baseline),samples:optional(row.samples),
    occurrences:Number(row.occurrences),previous:(row.previous as string|null)??undefined,acknowledged:!!row.acknowledged,
    silentUntil:Number(row.silent_until),recoveredAt:optional(row.recovered_at),persistent:row.level==='urgent' && row.recovered_at===null}
}
const toRun=(row:Row,started:number):Run=>({startedAt:Number(row.started),seenAt:Number(row.seen),endedAt:optional(row.ended),
  clean:row.clean===null?undefined:!!row.clean,current:row.started===started})

// 监控库只由聚合线程打开。任何失败都退回内存并记下原因，不向调用方抛错。
export function openHistory({file,started,diskBytes=256*MiB,freeBytes}:HistoryOptions){
  const pending=new Map<string,Pending>(),series=new Map<string,number>(),saved=new Map<string,string>()
  let db:DatabaseSync|undefined,reason:Reason|undefined,retryAt=0,prunedAt=-Infinity
  let seen=started,bytes=0,lost=0,lastWriteAt:number|undefined
  const run=(sql:string,...params:SQLInputValue[])=>db!.prepare(sql).run(...params)
  const all=(sql:string,...params:SQLInputValue[])=>db!.prepare(sql).all(...params) as Row[]
  const pragma=(name:string)=>Number(Object.values(all(`PRAGMA ${name}`)[0]!)[0])

  function release(){
    try{db?.close()}catch{/* 已损坏的句柄也要放弃 */}
    db=undefined;series.clear();saved.clear()
  }
  function open(now:number){
    mkdirSync(dirname(file),{recursive:true})
    const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
    db=new DatabaseSync(file,{timeout:1000})
    const current=pragma('user_version')
    if(current>version){release();reason='newer';return}
    db.exec('PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA journal_size_limit=4194304')
    // 留 5% 给预写日志。
    db.exec(`PRAGMA max_page_count=${Math.floor(diskBytes*.95/pragma('page_size'))}`)
    if(current===0)db.exec(`BEGIN IMMEDIATE;${schema}COMMIT`)
    if(all('SELECT 1 FROM runs WHERE ended IS NULL AND started<>? LIMIT 1',started).length){
      if(all('PRAGMA quick_check(1)')[0]!.quick_check!=='ok')throw Object.assign(Error('corrupt'),{errcode:11})
      run('UPDATE runs SET ended=seen,clean=0 WHERE ended IS NULL AND started<>?',started)
    }
    run('INSERT INTO runs(started,seen) VALUES(?,?) ON CONFLICT DO NOTHING',started,seen)
    prunedAt=-Infinity
    measure()
  }
  // 坏库改名留存；已有一份留存时不覆盖、不删除，只用内存。先移日志，避免旧日志混进新库。
  function setAside(){
    release()
    if(['','-wal','-shm'].some(suffix=>existsSync(`${file}.corrupt${suffix}`)))return false
    for(const suffix of ['-wal','-shm',''])if(existsSync(file+suffix))renameSync(file+suffix,`${file}.corrupt${suffix}`)
    return true
  }
  function fault(error:unknown,now:number,during:'open'|'io'){
    const code=Number((error as {errcode?:number}|undefined)?.errcode)&0xff
    reason=code===11||code===26?'corrupt':code===13?'full':code===14?'open':during
    retryAt=now+minute
    // 写不进去时保留句柄，重启前的数据仍可查看。
    if(reason!=='corrupt'){series.clear();if(during==='open')release();return}
    try{if(setAside()){open(now);reason=undefined}}
    catch{release();reason='corrupt'}
  }
  function ready(now:number){
    if(db)return true
    if(reason==='corrupt'||reason==='newer'||(reason && now<retryAt))return false
    try{open(now)}catch(error){fault(error,now,'open')}
    return !!db
  }
  function transaction(work:()=>void){
    db!.exec('BEGIN IMMEDIATE')
    try{work();db!.exec('COMMIT')}
    catch(error){try{db!.exec('ROLLBACK')}catch{/* 已自动回滚 */} throw error}
  }

  function seriesId(name:string,labels:string){
    const key=name+labels
    let id=series.get(key)
    if(id===undefined){
      run('INSERT INTO series(name,labels) VALUES(?,?) ON CONFLICT DO NOTHING',name,labels)
      id=Number(all('SELECT id FROM series WHERE name=? AND labels=?',name,labels)[0]!.id)
      series.set(key,id)
    }
    return id
  }
  function write(alerts:readonly Alert[],changed:readonly string[]){
    const read=db!.prepare('SELECT * FROM buckets WHERE width=? AND start=? AND series=?')
    const put=db!.prepare('REPLACE INTO buckets VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    let unreadable=0
    for(const {width,start,labels,data} of pending.values()){
      const id=seriesId(data.name,labels),old=read.get(width,start,id) as Row|undefined
      let a=data
      // 旧格子内容坏了就用新数据覆盖，不拖住整批。
      if(old)try{a=merge(decode(data.name,labels,old),data)}
      catch{if(width===minute)unreadable+=Number(old.count)||0}
      put.run(width,start,id,a.count,a.sum,a.min,a.max,a.success,a.failed,a.firstAt,a.at,a.last,encode(a.counts))
    }
    alerts.forEach((a,i)=>{
      if(saved.get(a.id)===changed[i])return
      run('REPLACE INTO alerts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',Number(a.id.slice(1)),a.rule,a.level,a.at,a.updated,a.value,a.baseline??null,
        a.samples??null,a.occurrences,a.previous??null,Number(a.acknowledged),a.silentUntil,a.recoveredAt??null)
    })
    run('INSERT INTO runs(started,seen) VALUES(?,?) ON CONFLICT DO UPDATE SET seen=max(seen,excluded.seen)',started,seen)
    return unreadable
  }

  const used=()=>(pragma('page_count')-pragma('freelist_count'))*pragma('page_size')
  // 一次只删一小批，积压留给下一分钟，避免长时间占住聚合线程。
  function removeOldest(width:number,before:number){
    const edge=all('SELECT start FROM buckets WHERE width=? AND start<? ORDER BY start LIMIT 1 OFFSET ?',width,before,pruneBatch)[0]
    const end=edge?Number(edge.start)+1:before
    return {end,deleted:Number(run('DELETE FROM buckets WHERE width=? AND start<?',width,end).changes)}
  }
  function prune(now:number){
    prunedAt=now
    transaction(()=>{
      for(const [width,retention] of kept)removeOldest(width,now-retention+1)
      run('DELETE FROM alerts WHERE updated<? AND recovered_at IS NOT NULL',now-365*day)
      run('DELETE FROM runs WHERE ended<?',now-365*day)
      if(used()<=diskBytes*.9)return
      let rounds=16
      for(const [width] of kept)while(rounds-->0 && used()>diskBytes*.8){
        const {end,deleted}=removeOldest(width,floor(now,width))
        if(!deleted)break
        run('REPLACE INTO removed VALUES(?,?)',width,end)
      }
    })
    if(pragma('freelist_count')>1024)db!.exec('PRAGMA incremental_vacuum(16384)')
  }
  function measure(){
    bytes=pragma('page_count')*pragma('page_size')
    try{bytes+=statSync(file+'-wal').size}catch{/* 没有日志 */}
  }
  function space(){
    if(freeBytes)return freeBytes()
    const disk=statfsSync(dirname(file))
    return disk.bavail*disk.bsize
  }

  function flush(now:number,alerts:readonly Alert[]=[]){
    if(reason && now<retryAt)return
    if(reason==='io')release()
    if(!ready(now))return
    try{
      if(space()<reserveBytes){fault({errcode:13},now,'io');return}
      if(now-prunedAt>=minute)prune(now)
      const changed=alerts.map(a=>JSON.stringify(a))
      let unreadable=0
      transaction(()=>{unreadable=write(alerts,changed)})
      lost+=unreadable
      pending.clear()
      saved.clear();alerts.forEach((a,i)=>saved.set(a.id,changed[i]!))
      lastWriteAt=now;reason=undefined
      measure()
    }catch(error){fault(error,now,'io')}
  }
  function add(windows:Iterable<Window>,now:number){
    for(const {windowMs:width,start,data:raw} of windows){
      if(width<minute||start>now)continue
      const labels=raw.labels?JSON.stringify(raw.labels):''
      const key=`${width}:${start}:${raw.name}${labels}`,prev=pending.get(key)
      if(prev)absorb(prev.data,raw)
      // 跨重启的趋势不区分代次，代次编号也不落盘。
      const {source,unit}=registry[raw.name]!
      pending.delete(key)
      pending.set(key,prev??{width,start,labels,data:{...copy(raw),source,unit,generationId:undefined}})
      if(pending.size>pendingLimit){
        const [oldest,entry]=pending.entries().next().value!
        pending.delete(oldest)
        if(entry.width===minute)lost+=entry.data.count
      }
    }
  }
  function read<T>(now:number,fallback:T,work:()=>T){
    if(!ready(now))return fallback
    try{return work()}catch(error){
      // 内容异常只影响这次读取；已在降级时，反复查询也不推迟写入重试。
      if(!fromSqlite(error))throw error
      const due=reason?retryAt:now+minute
      fault(error,now,'io');retryAt=due
      return fallback
    }
  }
  function status():Persistence{
    return {state:reason?'degraded':'healthy',reason,bytes,limitBytes:diskBytes,lastWriteAt,windowMs:reason?undefined:flushMs+1000,lost,
      recovered:existsSync(`${file}.corrupt`)||undefined}
  }

  // 编号要接着旧库往下排。库暂时打不开时改用启动秒数作起点，之后恢复写入也不会覆盖旧异常。
  function restore(now:number):{rows:Alert[];seq:number}{
    const none={rows:[],seq:Math.floor(started/1000)}
    try{
      return read(now,none,()=>{
        const rows=all('SELECT * FROM alerts ORDER BY id DESC LIMIT 64').reverse().map(toAlert)
        return {rows,seq:Number(rows.at(-1)?.id.slice(1)??0)}
      })
    }catch{return none}
  }

  function query(range:Range,metric:string|undefined,now:number,current:readonly Alert[]=[]){
    const [slots,width]=ranges[range],last=floor(now,width),from=last-(slots-1)*width,to=last+width
    const self:Run={startedAt:started,seenAt:seen,endedAt:undefined,clean:undefined,current:true}
    const stored=read(now,undefined,()=>({
      names:all('SELECT DISTINCT name FROM series WHERE id IN (SELECT series FROM buckets WHERE width=? AND start>=?)',width,from).map(r=>String(r.name)),
      cells:metric?all('SELECT b.*,s.labels FROM buckets b JOIN series s ON s.id=b.series WHERE b.width=? AND b.start>=? AND s.name=?',width,from,metric)
        .map(row=>({start:Number(row.start),data:decode(metric,row.labels as string,row)})):[],
      runs:all('SELECT * FROM runs WHERE started<>? AND coalesce(ended,seen)>=? ORDER BY started',started,from).map(r=>toRun(r,started)),
      first:Number(all('SELECT min(started) at FROM runs')[0]!.at??started),
      removed:Number(all('SELECT until FROM removed WHERE width=?',width)[0]?.until??0),
      alerts:all('SELECT * FROM alerts WHERE max(updated,coalesce(recovered_at,0))>=? ORDER BY id DESC LIMIT 50',from).map(toAlert),
    }))
    const names=new Set(stored?.names),values=new Map<number,Aggregate>()
    const collect=(start:number,data:Aggregate)=>{
      // 同一指标的各标签在这里合成一条趋势。
      const plain={...data,labels:undefined},prev=values.get(start)
      values.set(start,prev?merge(prev,plain):plain)
    }
    for(const {start,data} of stored?.cells??[])collect(start,data)
    for(const p of pending.values())if(p.width===width && p.start>=from){
      names.add(p.data.name)
      if(p.data.name===metric)collect(p.start,p.data)
    }
    const runs=[...stored?.runs??[],self],first=Math.min(stored?.first??started,started)
    const slot=(start:number):Slot=>{
      const data=values.get(start)
      if(data){
        const {count:n,p50,p95,p99,max,failed}=summarize(data)
        return {start,state:'data',n,p50,p95,p99,max,error:100*failed/n}
      }
      if(start+width<=first)return {start,state:'unrecorded'}
      if(!runs.some(r=>r.startedAt<start+width && (r.current?now:r.endedAt??r.seenAt)>=start))return {start,state:'stopped'}
      return {start,state:start<(stored?.removed??0)?'removed':'empty'}
    }
    const alerts=new Map([...stored?.alerts??[],...current.filter(a=>Math.max(a.updated,a.recoveredAt??0)>=from)].map(a=>[a.id,a]))
    const ended=runs.filter(r=>r.endedAt!==undefined && r.endedAt>=from)
    return {from,to,widthMs:width,names:[...names],
      slots:metric===undefined?undefined:Array.from({length:slots},(_,i)=>slot(from+i*width)),
      runs:runs.slice(-100),
      stops:{clean:ended.filter(r=>r.clean).length,unclean:ended.filter(r=>!r.clean).length,starts:runs.filter(r=>r.startedAt>=from).length},
      alerts:[...alerts.values()].sort((a,b)=>b.at-a.at).slice(0,50),persistence:status()}
  }

  function close(now:number,alerts:readonly Alert[]=[]){
    seen=now;retryAt=0
    flush(now,alerts)
    // 最后一批恰好碰上坏库时，再写进刚换的新库。
    if(db && !reason && pending.size)flush(now,alerts)
    if(db)try{run('UPDATE runs SET ended=?,clean=1 WHERE started=?',now,started)}catch{/* 下次启动按意外中断处理 */}
    release()
  }
  return {add,beat(at:number){seen=Math.max(seen,at)},flush,restore,query,status,close}
}
