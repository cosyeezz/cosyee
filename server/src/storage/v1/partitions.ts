import { lstat, mkdir, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store, type DataStore, type Result, type Step } from './core.ts'
import { Metrics } from './metrics.ts'
import { batchOutcome,type BatchStore } from './batch.ts'

export function requireCommit(r:Result){
 if(r.status!=='committed'&&r.status!=='duplicate')throw Error(`storage:${r.status}:${r.code??''}`)
 return r.rows
}
export function partitionKey(key:string){
 if(typeof key!=='string'||!(/^[a-z][a-z0-9_-]{0,47}$/).test(key))throw Error('invalid partition')
 return key
}
// Independently maintained by the host, never inferred from the restored catalog.
export type InstancePin=Readonly<{partition:string,token:string,owner:string,generation:string,device:string,inode:string,watermark:number}>
export type TargetBinding=Readonly<{operationId:string,key:string,revision:number,digest:string}>
export type RecoveryGuard={
 // Exclude restore, replacement and target mutation until the returned promise settles.
 withPinned<T>(partition:string,run:(current:InstancePin)=>Promise<T>):Promise<T>
}
const low={priority:4,durability:'full'} as const
const schema:Step={sql:'CREATE TABLE IF NOT EXISTS storage_partition(k TEXT PRIMARY KEY,token TEXT NOT NULL,ready INTEGER NOT NULL)'}
type Slot={store:Store,refs:number,opened:Promise<void>,idle:()=>void,drained:Promise<void>}

// One dedicated catalog per pool. Only connection lifecycle is coordinated here;
// the callback runs outside acquisition, on the selected database's own lanes.
export class Partitions {
 private slots=new Map<string,Slot>()
 private files=new WeakMap<Store,{dev:bigint,ino:bigint}>()
 private retiring=new Map<string,Promise<void>>()
 private recovering=new Set<string>()
 private root:string
 private catalog:DataStore
 private limit:number
 private metrics:Metrics
 private closing?:Promise<void>
 private started=false
 constructor(root:string,catalog:DataStore,limit=3,metrics=new Metrics()){
  if(!Number.isInteger(limit)||limit<1||limit>8)throw Error('partition limit')
  this.root=resolve(root);this.catalog=catalog;this.limit=limit;this.metrics=metrics
 }
 async start(){
  if(this.closing)throw Error('closed')
  await mkdir(this.root,{recursive:true})
  if(await realpath(this.root)!==this.root)throw Error('unsafe partition root')
  requireCommit(await this.catalog.write([schema],{...low,id:'partition:schema:1'}))
  requireCommit(await this.catalog.write([{sql:'CREATE TABLE IF NOT EXISTS storage_partition_expiry(part TEXT,op TEXT,digest TEXT NOT NULL,PRIMARY KEY(part,op))'}],{...low,id:'partition:expiry-schema:1'}))
  requireCommit(await this.catalog.write([{sql:'CREATE TABLE IF NOT EXISTS storage_partition_epoch(k TEXT PRIMARY KEY,token TEXT NOT NULL,generation TEXT NOT NULL)'}],{...low,id:'partition:epoch-schema:1'}))
  this.started=true
 }
 async list(after=''){
  if(!this.started||this.closing)throw Error('closed')
  return requireCommit(await this.catalog.read([{sql:'SELECT k,ready FROM storage_partition WHERE k>? ORDER BY k LIMIT 128',params:[after]}],low))[0] as {k:string,ready:number}[]
 }
 private async open(key:string,store:Store,create:boolean,op?:string){
  const file=join(this.root,`part-${key}.db`)
  const query=async()=>requireCommit(await this.catalog.read([{sql:'SELECT token,ready FROM storage_partition WHERE k=?',params:[key]}],low))[0][0]
  let entry=await query()
  let exists=false
  for(const suffix of ['','-wal','-shm','-journal','.owner','.owner-journal','.owner-wal','.owner-shm']){
   const path=file+suffix
   const st=await lstat(path).catch(e=>{if(e.code!=='ENOENT')throw e})
   if(!st)continue
   if(!st.isFile()||st.nlink!==1||await realpath(path)!==path||!entry)throw Error('unowned partition')
   if(!suffix)exists=true
  }
  if(!entry){
   if(!create)throw Error('partition absent')
   const token=randomUUID()
   const reserve:Step=op?{sql:`INSERT INTO storage_partition SELECT ?,?,0 WHERE NOT EXISTS
    (SELECT 1 FROM storage_partition_expiry WHERE part=? AND op=?)`,params:[key,token,key,op],expect:1}:
    {sql:'INSERT INTO storage_partition VALUES(?,?,0)',params:[key,token],expect:1}
   requireCommit(await this.catalog.write([reserve],{...low,id:`partition:claim:${token}`}))
   entry=await query()
   if(entry?.token!==token)throw Error('partition reservation missing')
  }
  if(!exists&&entry.ready)throw Error('registered partition missing')
  if(!create&&!entry.ready)throw Error('partition not ready')
  await store.open(file,1)
  if(!entry.ready){
   requireCommit(await store.write([
    {sql:'CREATE TABLE storage_partition_owner(token TEXT PRIMARY KEY)'},
    {sql:'INSERT INTO storage_partition_owner VALUES(?)',params:[entry.token],expect:1},
    {sql:'CREATE TABLE storage_partition_generation(generation TEXT PRIMARY KEY)'},
    {sql:'INSERT INTO storage_partition_generation VALUES(lower(hex(randomblob(16))))',expect:1}
   ],{...low,id:`partition:bind:${entry.token}`}))
  }
  const owner=requireCommit(await store.read([{sql:'SELECT token FROM storage_partition_owner LIMIT 2'}],low))[0]
  if(owner.length!==1||owner[0].token!==entry.token)throw Error('partition identity mismatch')
  if(!entry.ready){
   const rows=requireCommit(await store.read([{sql:'SELECT generation FROM storage_partition_generation LIMIT 2'}],low))[0]
   if(rows.length!==1||!/^([0-9a-f]{32})$/.test(rows[0].generation))throw Error('partition generation missing')
   requireCommit(await this.catalog.write([
    {sql:'INSERT INTO storage_partition_epoch VALUES(?,?,?)',params:[key,entry.token,rows[0].generation],expect:1},
    {sql:'UPDATE storage_partition SET ready=1 WHERE k=? AND token=?',params:[key,entry.token],expect:1}
   ],{...low,id:`partition:ready:${entry.token}`}))
  }
  const {dev,ino}=await lstat(file,{bigint:true})
  this.files.set(store,{dev,ino})
 }
 // Recheck under the caller's active borrow. Do not backfill identity on a restored or legacy store.
 async instance(key:string,store:Store){
  const slot=this.slots.get(partitionKey(key)),expected=this.files.get(store)
  if(!slot?.refs||slot.store!==store||!expected)throw Error('partition not held')
  const path=join(this.root,`part-${key}.db`)
  const stat=await lstat(path,{bigint:true})
  if(!stat.isFile()||stat.nlink!==1n||stat.dev!==expected.dev||stat.ino!==expected.ino||await realpath(path)!==path)throw Error('partition replaced')
  const registered=requireCommit(await this.catalog.read([{sql:`SELECT p.token,e.generation FROM storage_partition p JOIN storage_partition_epoch e ON e.k=p.k AND e.token=p.token WHERE p.k=? AND p.ready=1`,params:[key]}],low))[0]
  const actual=requireCommit(await store.read([{sql:'SELECT token,generation FROM storage_partition_owner CROSS JOIN storage_partition_generation LIMIT 2'}],low))[0]
  if(registered.length!==1||actual.length!==1||!actual[0].token||!actual[0].generation||registered[0].token!==actual[0].token||registered[0].generation!==actual[0].generation)throw Error('partition generation mismatch')
  return {token:String(registered[0].token),owner:String(actual[0].token),generation:String(actual[0].generation),device:String(stat.dev),inode:String(stat.ino)}
 }
 // Evidence only. The caller must await the final conditional source FULL inside finish.
 // No raw Store, deferred authorization handle or second scheduler escapes this scope.
 async withReceipt<T>(guard:RecoveryGuard,expected:InstancePin,target:TargetBinding,verify:Step,
  checkBody:(body:unknown)=>boolean,finish:(proof:Readonly<InstancePin & TargetBinding>)=>Promise<T>):Promise<T>{
  const {partition,token,owner,generation,device,inode,watermark}=expected
  const {operationId,key,revision,digest}=target
  partitionKey(partition)
  if(!guard||!Number.isSafeInteger(watermark)||watermark<1||!token||owner!==token||!generation||!device||!inode||inode==='0'||
     !operationId||!key||!Number.isSafeInteger(revision)||revision<1||!digest||!/^\s*SELECT\s/i.test(verify.sql))throw Error('invalid receipt binding')
  const query=structuredClone(verify)
  const matches=(p:Omit<InstancePin,'watermark'|'partition'>)=>p.token===token&&p.owner===owner&&p.generation===generation&&p.device===device&&p.inode===inode
  const proof=Object.freeze({partition,token,owner,generation,device,inode,watermark,operationId,key,revision,digest})
  return guard.withPinned(partition,async current=>{
   const check=()=>{
    if(!current||current.watermark!==watermark||current.partition!==partition||!matches(current))throw Error('stale recovery pin')
   }
   check()
   return this.use(partition,async store=>{
    if(!matches(await this.instance(partition,store)))throw Error('partition binding mismatch')
    if((await store.lookup(operationId)).status!=='committed')throw Error('unknown target receipt')
    const rows=requireCommit(await store.read([query],low))[0]
    const row=rows[0]
    if(rows.length!==1||row.k!==key||row.rev!==revision||row.digest!==digest||row.body==null||checkBody(row.body)!==true)throw Error('target body mismatch')
    if(!matches(await this.instance(partition,store)))throw Error('partition binding changed')
    check()
    return await finish(proof)
   })
  })
 }
 async use<T>(key:string,fn:(store:Store)=>Promise<T>,create=false):Promise<T>{
  return this.borrow(key,fn,create)
 }
 private async borrow<T>(key:string,fn:(store:Store)=>Promise<T>,create:boolean,op?:string,reopening=false):Promise<T>{
  partitionKey(key)
  if(!reopening&&this.recovering.has(key))throw Error('partition busy')
  if(!this.started||this.closing)throw Error('closed')
  let slot=this.slots.get(key)
  if(!slot){
   let retired:Promise<void>|undefined
   if(this.slots.size>=this.limit){
    const idle=[...this.slots].find(([,s])=>!s.refs)
    if(!idle)throw Error('partition overloaded')
    const [oldKey,old]=idle
    this.slots.delete(oldKey)
    retired=old.store.close().finally(()=>{this.retiring.delete(oldKey)})
    this.retiring.set(oldKey,retired)
   }
   const store=new Store(this.metrics)
   const opened=Promise.all([retired,this.retiring.get(key)]).then(()=>this.open(key,store,create,op)).catch(async error=>{
    await store.close()
    this.slots.delete(key)
    throw error
   })
   slot={store,opened,refs:0,idle:()=>{},drained:Promise.resolve()}
   this.slots.set(key,slot)
  }
  const current=slot
  if(current.refs>=128)throw Error('partition overloaded')
  if(!current.refs++)current.drained=new Promise<void>(resolve=>{current.idle=resolve})
  try{
   await current.opened
   return await fn(current.store)
  }finally{if(!--current.refs)current.idle()}
 }
 // A first-copy reservation and a tombstone serialize on the catalog writer. Once
 // ready, same-version races are ordered by the target's own fenced transaction.
 async copy<T>(key:string,op:string,run:(db:Store)=>Promise<T>,blocked:()=>T):Promise<T>{
  partitionKey(key)
  if(!this.started||this.closing)throw Error('closed')
  const expired=async()=>requireCommit(await this.catalog.read([
   {sql:'SELECT 1 FROM storage_partition_expiry WHERE part=? AND op=?',params:[key,op]}
  ],low))[0].length>0
  if(await expired())return blocked()
  return this.borrow(key,async db=>await expired()?blocked():run(db),true,op)
 }
 async expire(key:string,op:string,digest:string,run:(db:Store)=>Promise<void>){
  partitionKey(key)
  if(!this.started||this.closing)throw Error('closed')
  requireCommit(await this.catalog.write([{sql:`INSERT INTO storage_partition_expiry VALUES(?,?,?)
   ON CONFLICT(part,op) DO UPDATE SET digest=excluded.digest WHERE digest=excluded.digest`,params:[key,op,digest],expect:1}],
   {...low,id:`partition:expire:${key}:${op}`}))
  const [mark,entry]=requireCommit(await this.catalog.read([
   {sql:'SELECT digest FROM storage_partition_expiry WHERE part=? AND op=?',params:[key,op]},
   {sql:'SELECT ready FROM storage_partition WHERE k=?',params:[key]}
  ],low))
  if(mark[0]?.digest!==digest)throw Error('partition expiry missing')
  if(!entry.length){
   const path=join(this.root,`part-${key}.db`)
   for(const suffix of ['','-wal','-shm','-journal','.owner','.owner-journal','.owner-wal','.owner-shm']){
    if(await lstat(path+suffix).catch(e=>{if(e.code!=='ENOENT')throw e}))throw Error('unowned partition')
   }
   return
  }
  if(!entry[0].ready)throw Error('partition not ready')
  const path=join(this.root,`part-${key}.db`)
  const file=await lstat(path)
  if(!file.isFile()||file.nlink!==1||await realpath(path)!==path)throw Error('unsafe partition')
  await this.use(key,run,false)
 }
 async acquire(key:string,mode:'read'|'write'){
  if(mode!=='read'&&mode!=='write')throw Error('invalid partition mode')
  let unlock!:()=>void
  const hold=new Promise<void>(resolve=>{unlock=resolve})
  let ready!:(db:BatchStore)=>void
  const opened=new Promise<BatchStore>(resolve=>{ready=resolve})
  const done=this.use(key,async db=>{ready(db);await hold},mode==='write')
  const db=await Promise.race([opened,done.then(()=>{throw Error('partition closed')})])
  let released=false
  const pending=new Set<Promise<unknown>>()
  const guarded=<T>(write:boolean,run:()=>Promise<T>,denied:(status:'closed'|'restricted')=>T):Promise<T>=>{
   if(released)return Promise.resolve(denied('closed'))
   if(write&&mode==='read')return Promise.resolve(denied('restricted'))
   const op=run();pending.add(op)
   void op.then(()=>pending.delete(op),()=>pending.delete(op))
   return op
  }
  const call=(write:boolean,run:()=>Promise<Result>)=>guarded<Result>(write,run,status=>({status,rows:[]}))
  const store:BatchStore={read:(s,o)=>call(false,()=>db.read(s,o)),lookup:id=>call(false,()=>db.lookup(id)),
   write:(s,o)=>call(true,()=>db.write(s,o)),transaction:(p,o)=>call(true,()=>db.transaction(p,o)),
   writeBatch:(items,o)=>guarded(true,()=>db.writeBatch(items,o),status=>batchOutcome(items.map(i=>i.id),{status})),
   lookupBatch:(ids,o)=>guarded(false,()=>db.lookupBatch(ids,o),()=>({status:'unavailable',settled:false,items:[]}))}
  return {store,async release(){released=true;await Promise.allSettled([...pending]);unlock();await done}}
 }
 async recover(key:string){
  partitionKey(key)
  if(this.closing||!this.started)throw Error('closed')
  const current=this.slots.get(key)
  if(current?.refs||this.recovering.has(key))throw Error('partition busy')
  this.recovering.add(key)
  try{
   if(current){
    this.slots.delete(key)
    const retired=current.store.close().finally(()=>{this.retiring.delete(key)})
    this.retiring.set(key,retired)
    await retired
   }
   // Reopening is not a restore. Never backfill identity or create an absent partition.
   await this.borrow(key,async store=>{await this.instance(key,store)},false,undefined,true)
  }finally{this.recovering.delete(key)}
 }
 close(){
  return this.closing??=Promise.all([...this.retiring.values(),...[...this.slots.values()].map(async slot=>{
   await slot.drained
   await slot.store.close()
  })]).then(()=>{this.slots.clear()})
 }
}
