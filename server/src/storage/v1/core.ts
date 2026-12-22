import { Worker } from 'node:worker_threads'
import { join,resolve } from 'node:path'
import { mkdir,realpath,stat } from 'node:fs/promises'
import { Scheduler,Metrics } from './metrics.ts'
import { batchOutcome,checkId,checkIds,refuseBatch,type BatchItem,type BatchLookup,type BatchOptions,type BatchReply,type BatchStore,type Timing } from './batch.ts'

export const version=1
export type Step={sql:string,params?:any[],expect?:number,group?:{mode:'join'|'savepoint'|'rootOnly',steps:Step[],onError?:'continue'}}
export type Options={batchable?:boolean,priority?:number,sessionId?:string,traceId?:string,spanId?:string,timeoutMs?:number,signal?:AbortSignal,durability?:'full'|'normal'}
export type WriteOptions=Options & {id:string,joinFullTail?:boolean,timing?:boolean}
export type Result={status:'committed'|'duplicate'|'unknown'|'conflict'|'rolledBack'|'overloaded'|'timeout'|'cancelled'|'closed'|'restricted'|'limit',rows:any[][],code?:number,timing?:Timing}
export interface Repository<T,Q>{get(query:Q,options?:Options):Promise<T>}
export interface Transaction {steps:Step[],mode?:'rootOnly'}
export interface DataStore {
 read(steps:Step[],options?:Options):Promise<Result>
 write(steps:Step[],options:WriteOptions):Promise<Result>
 lookup(id:string):Promise<Result>
 transaction(plan:Transaction,options:WriteOptions):Promise<Result>
}
function failed(status:Result['status']):Result{return {status,rows:[]}}

class Lane {
 queue=new Scheduler()
 worker:Worker
 dead=false
 waiting?: (value:any)=>void
 constructor(file:string,reader:boolean){
  const entry=import.meta.url.endsWith('.mjs')?'./storage-worker.mjs':'./worker.ts'
  this.worker=new Worker(new URL(entry,import.meta.url),{workerData:{file,reader}})
  this.worker.on('message',r=>this.waiting?.(r))
  const stop=()=>{this.dead=true;this.waiting?.(failed('unknown'))}
  this.worker.on('error',stop).on('exit',stop)
 }
 async request(data?:any):Promise<any>{
  if(this.dead)return failed('unknown')
  try{
   return await new Promise(resolve=>{
    this.waiting=resolve
    if(data)this.worker.postMessage(data)
   })
  }finally{this.waiting=undefined}
 }
 async close(){
  if(!this.dead)await this.request({kind:'close'})
  await this.worker.terminate()
 }
}

// One activity clock per instance. Foreground calls only publish a timestamp.
const sharedZero=new SharedArrayBuffer(4)
class Activity {
 until=0
 touch(){this.until=performance.now()+160}
 async yieldFor(ms:number){
  const end=performance.now()+ms
  for(;;){
   const delay=Math.min(end,this.until)-performance.now()
   if(delay<=0)return
   const trace=(globalThis as any).__stepTrace
   const due=trace?performance.now()+delay:0
   await new Promise<void>(resolve=>setTimeout(resolve,delay))
   trace?.timers.push([due,performance.now()])
  }
 }
}
export class Store implements BatchStore{
 private lanes:Lane[]=[]
 private batches=new Map<string,{items:any[],result:Promise<any>,arrivals?:number[]}>()
 private waveReads=new Set<Promise<Result>>()
 private endGather?:()=>void
 // A single fixed snapshot, never the next wave. No SQLite transaction is open here.
 private gather(reads:Promise<Result>[]){
  return new Promise<void>(resolve=>{
   const finish=()=>{
    if(this.endGather!==finish)return
    this.endGather=undefined
    clearTimeout(timer)
    resolve()
   }
   this.endGather=finish
   const timer=setTimeout(finish,1)
   Promise.allSettled(reads).then(finish)
  })
 }
 private backupLane?:Promise<Lane>
 private backupFinished=-Infinity
 private backupCooldown=0
 private file=''
 private cursor=0
 private ready=false
 private closing=false
 private deferredBytes=0
 private pending=new Set<Promise<Result>>()
 private writes=new Set<Promise<Result>>()
 private metrics:Metrics
 private activity:Activity
 constructor(metrics:Metrics,activity=new Activity()){this.metrics=metrics;this.activity=activity}
 async open(file:string,count:number){
  this.file=file
  for(let i=0;i<=count;i++){
   const lane=new Lane(file,i>0)
   this.lanes.push(lane)
   const reply=await lane.request()
   if(!reply.ready)throw Error('store unavailable '+file)
   if(reply.barrierMs!==undefined)this.metrics.tryEmit('barrierMs',reply.barrierMs)
  }
  this.ready=true
 }
 private send(kind:string,steps:Step[],options:Options={},id?:string,data?:{items?:{id:string,count:number}[],ids?:string[],settle?:boolean}):Promise<Result>{
  if(this.closing||!this.ready)return Promise.resolve(failed('closed'))
  if((options.priority??2)<=1)this.activity.touch()
  let lane=this.lanes[0]
  if(kind==='read'||kind==='lookupBatch'&&!data?.settle){
   const count=this.lanes.length-1
   lane=this.lanes[1+(this.cursor++%count)]
   for(let i=1;i<=count&&lane.queue.depth;i++){
    if(this.lanes[i].queue.depth<lane.queue.depth)lane=this.lanes[i]
   }
  }
  let bytes=0
  if(steps.length>4096)return Promise.resolve(failed('limit'))
  const queue=steps.slice()
  for(const s of queue){
   if(s.group){if(queue.length+s.group.steps.length>4096)return Promise.resolve(failed('limit'));queue.push(...s.group.steps)}
   bytes+=64+s.sql.length*2
   for(const v of s.params??[]){
    if(v!==null&&typeof v!=='string'&&typeof v!=='bigint'&&!Number.isFinite(v)&&!(v instanceof Uint8Array))return Promise.resolve(failed('restricted'))
    bytes+=typeof v==='string'?v.length*2:v instanceof Uint8Array?v.buffer.byteLength:16
    if(bytes>2097152)return Promise.resolve(failed('limit'))
   }
   if(bytes>2097152)return Promise.resolve(failed('limit'))
  }
  // Keep the primitive query plan immutable while queued, without cloning its strings twice.
  const input=steps.map(s=>s.group||s.params?.some(v=>v instanceof Uint8Array)
   ?structuredClone(s):s.params?{...s,params:s.params.slice()}:{...s})
  let from=0
  const members=data?.items?.map(({id,count})=>({id,steps:input.slice(from,from+=count)}))
  options={...options}
  const start=performance.now(),deadline=Date.now()+(options.timeoutMs??30000)
  const batch=kind==='write'&&(options as WriteOptions).batchable&&!options.signal&&bytes<=8192&&steps.length===1
  const compact=batch&&/^\s*(UPDATE|INSERT|DELETE|REPLACE)\b/i.test(input[0].sql)&&!input[0].group&&!/\bRETURNING\b/i.test(input[0].sql)
  const capacity=compact?64:16
  const key=batch?JSON.stringify([options.durability,options.priority,options.timeoutMs,compact]):''
  const timed=kind==='writeBatch'||kind==='write'&&(options as WriteOptions).timing===true
  const item={timing:timed,steps:input,id,deadline,cancel:batch?sharedZero:undefined,durability:options.durability}
  const trace=process.env.TEST_CANDIDATE_SNAPSHOT&&(globalThis as any).__stepTrace
  const probe=options.priority===0&&process.env.TEST_CANDIDATE_SNAPSHOT&&(globalThis as any).__storageProbe
  const count=process.env.TEST_CANDIDATE_SNAPSHOT&&(globalThis as any).__batchCount
  // Independent small maintenance writes may opt into a stronger outer COMMIT.
  // Keep the original member durability for the idempotence digest.
  const tail=kind==='write'&&(options as WriteOptions).joinFullTail===true&&!options.batchable&&
   options.priority===4&&options.durability==='normal'&&!options.signal&&options.timeoutMs===undefined&&
   bytes<=8192&&input.length===1&&!input[0].group&&/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(input[0].sql)&&
   !/\b(RETURNING|ROLLBACK)\b/i.test(input[0].sql)
  const wave=options.priority===0&&options.batchable===true&&!options.signal&&options.timeoutMs===undefined&&options.durability!=='normal'
  if(lane===this.lanes[0]){
   count?.('enqueue',id,kind)
   if(!tail&&(!batch||!this.batches.has(key))){
    // An intervening incompatible writer is a seal boundary, even while queued.
    this.endGather?.()
    this.batches.clear()
   }
  }
  // Members of one physical commit share its cost but keep their own queueing time.
  const own=(r:any,index:number)=>{
   const result=r.batch?.[index]??r
   if(!r.timing)return result
   const {timing:_,...rest}=result,{at,...cost}=r.timing
   return timed?{...rest,timing:{queueMs:at-start,...cost}}:rest
  }
  if(batch){
   const existing=this.batches.get(key)
   if(existing&&existing.items.length<capacity){
    const index=existing.items.push(item)-1
    existing.arrivals?.push(start)
    if(index+1===capacity)this.endGather?.()
    return existing.result.then(r=>own(r,index))
   }
  }
  const items=[item]
  const arrivals=batch&&(probe||trace)?[start]:undefined
  const dispatch=()=>lane.queue.run<Result>(async()=>{
   if(wave&&compact&&!this.closing&&items.length<capacity&&this.waveReads.size&&
      this.waveReads.size<=capacity-items.length&&this.batches.get(key)?.items===items&&lane.queue.depth===1){
    count?.('gather',items.length,this.waveReads.size)
    await this.gather([...this.waveReads])
   }
   const flag=new Int32Array(options.signal?new SharedArrayBuffer(4):sharedZero)
   const cancel=()=>Atomics.store(flag,0,1)
   const {signal,durability,traceId,spanId,sessionId}=options
   if(signal?.aborted)return failed('cancelled')
   signal?.addEventListener('abort',cancel,{once:true})
   try{
    const ids={...(id&&{operationId:id}),...(traceId&&{traceId}),...(spanId&&{spanId}),...(sessionId&&{sessionId})}
    const run=performance.now()
    this.metrics.tryEmit('queueWait',run-start,ids)
    if(batch&&this.batches.get(key)?.items===items)this.batches.delete(key)
    if(count&&lane===this.lanes[0])count('seal',items.map(x=>x.id),kind)
    const result=await lane.request({kind,probe:!!probe||!!trace,detail:!!trace,countCommit:!!count||!!trace,steps:data?.items?undefined:input,items:members,ids:data?.ids,timing:batch?items.some(x=>x.timing):timed,id,cancel:flag.buffer,deadline,durability,batch:batch?items:undefined})
    if(result.barrierMs!==undefined)this.metrics.tryEmit('barrierMs',result.barrierMs)
    delete result.barrierMs
    if(result.timing)result.timing.at=run
    if(count&&lane===this.lanes[0]){
     count('returned',result.status,result.commitOrder,result.fullCommit)
    }
    if(trace&&result.probe){
     const reply=performance.now()
     const [entered,done,commit,commitStart,locked,cpStart,cpEnd,origin]=result.probe
     const [scheduled,wake]=trace.wakes.get(lane.queue)
     trace.events.push({kind,commitOrder:result.commitOrder,fullCommit:result.fullCommit,joinedTail:batch&&items.length>arrivals!.length,session:this===trace.sessions,writer:lane===this.lanes[0],start,scheduled,wake,run,entered,locked,commitStart,commit,cpStart,cpEnd,done,reply,origin,
      members:batch?items.slice(0,arrivals!.length).map((x,i)=>[Number(x.id!.split(':').pop()),arrivals![i]]):undefined})
     if(!probe)delete result.probe
    }
    if(count||trace){delete result.commitOrder;delete result.fullCommit}
    if(probe&&result.probe){
     const [entered,done,commit,commitStart]=result.probe
     probe(kind,run-start,entered-run+performance.now()-done,commit,arrivals,run,done-entered,commitStart)
     delete result.probe
    }
    const written=kind==='write'||kind==='writeBatch'
    this.metrics.tryEmit(written?'write':kind==='lookupBatch'?'read':kind,performance.now()-run,ids)
    if(written)this.metrics.tryEmit('transaction',performance.now()-run,ids)
    this.metrics.tryEmit('throughput',items.length)
    if(result.status==='unknown')this.metrics.tryEmit('worker',1)
    if(result.code===5)this.metrics.tryEmit('lock',1)
    return result
   }finally{signal?.removeEventListener('abort',cancel)}
  },{...options,sessionId:options.sessionId,bytes:batch?capacity*8192:Math.max(bytes,1)}).catch(e=>{
   this.metrics.tryEmit('rejected',1)
   return failed(['cancelled','timeout','overloaded'].includes(e.message)?e.message:'unknown')
  })
  const eligible=()=>{
   if(tail){
    const fullKey=JSON.stringify(['full',0,undefined,true])
    const front=this.batches.get(fullKey)
    if(front&&!this.closing&&front.items.length<64&&lane.queue.depth===1){
     const index=front.items.push({...item,cancel:sharedZero})-1
     this.batches.delete(fullKey)
     this.endGather?.()
     count?.('joined',id,index)
     return front.result.then((r:any)=>own(r,index)) as Promise<Result>
    }
    this.endGather?.()
    this.batches.clear()
   }
   return timed&&!batch?dispatch().then(r=>own(r,0)):dispatch()
  }
  const defer=options.priority===4&&!batch&&this.activity.until>performance.now()
  if(defer&&(this.pending.size>=128||this.deferredBytes+bytes>4*1024*1024))return Promise.resolve(failed('overloaded'))
  if(defer)this.deferredBytes+=bytes
  const op=defer?this.activity.yieldFor(kind==='checkpoint'?220:kind==='write'||kind==='writeBatch'?85:75).then(()=>{
   this.deferredBytes-=bytes
   if(options.signal?.aborted)return failed('cancelled')
   if(Date.now()>=deadline)return failed('timeout')
   options.timeoutMs=Math.max(1,deadline-Date.now())
   return eligible()
  }):eligible()
  this.pending.add(op)
  if(wave&&kind==='read')this.waveReads.add(op)
  const writing=lane===this.lanes[0]
  if(writing)this.writes.add(op)
  this.metrics.tryEmit('queueDepth',this.pending.size)
  void op.finally(()=>{
   this.pending.delete(op)
   if(wave&&kind==='read')this.waveReads.delete(op)
   if(writing)this.writes.delete(op)
   if(batch&&this.batches.get(key)?.items===items)this.batches.delete(key)
  })
  if(batch){
   this.batches.set(key,{items,result:op,arrivals})
   return op.then((r:any)=>own(r,0))
  }
  return op
 }
 read(steps:Step[],o?:Options){return this.send('read',steps,o)}
 write(steps:Step[],o:WriteOptions){
  checkId(o.id)
  return this.send('write',steps,o,o.id)
 }
 transaction(plan:Transaction,o:WriteOptions){
  if(plan.mode!==undefined&&plan.mode!=='rootOnly')return Promise.resolve(failed('restricted'))
  return this.write(plan.steps,{...o,batchable:false,joinFullTail:false})
 }
 async lookup(id:string){
  const result=await this.send('lookup',[],{},id)
  return !this.closing&&this.lanes[0]&&!this.lanes[0].dead&&result.status==='committed'?result:failed('unknown')
 }
 async writeBatch(items:BatchItem[],o:BatchOptions={}){
  const ids=items.map(i=>i.id)
  checkIds(ids)
  const refused=refuseBatch(items)
  if(refused)return batchOutcome(ids,{status:refused})
  const {priority,timeoutMs,signal,sessionId,traceId,spanId}=o
  return batchOutcome(ids,await this.send('writeBatch',items.flatMap(i=>i.steps),{priority,timeoutMs,signal,sessionId,traceId,spanId},
   undefined,{items:items.map(i=>({id:i.id,count:i.steps.length}))}) as BatchReply)
 }
 async lookupBatch(ids:string[],{settle=false}:{settle?:boolean}={}):Promise<BatchLookup>{
  checkIds(ids)
  const none:BatchLookup={status:'unavailable',settled:false,items:[]}
  if(ids.length>16)throw Error('batch limit')
  ids=ids.slice()
  // Every write accepted so far must finish first. Later writes are not covered.
  if(settle)await Promise.allSettled([...this.writes])
  const {found}=await this.send('lookupBatch',[],{},undefined,{ids,settle}) as Result&{found?:string[]}
  if(!found||this.closing||this.lanes[0].dead)return none
  const seen=new Set(found)
  return {status:'ok',settled:settle,items:ids.map(id=>({id,status:seen.has(id)?'committed':'unknown'}))}
 }
 async backup(path:string){
  if(this.closing||!this.ready)throw Error('closed')
  const task=(async()=>{
   const trace=process.env.TEST_CANDIDATE_SNAPSHOT&&(globalThis as any).__backupProbe
   const start=performance.now()
   this.backupLane??=(async()=>{
    const lane=new Lane(this.file,true)
    if(!(await lane.request()).ready)throw Error('backup unavailable')
    return lane
   })()
   const lane=await this.backupLane
   const ready=performance.now()
   return lane.queue.run<Result>(async()=>{
    const run=performance.now(),gap=run-this.backupFinished
    // Only repeats within the same busy period inherit the I/O budget.
    if(gap<250&&this.backupCooldown>0)await this.activity.yieldFor(this.backupCooldown)
    const send=performance.now()
    const result=await lane.request({kind:'backup',path,deadline:Date.now()+30000,trace:!!trace})
    if(trace)trace({start,init:ready-start,queue:run-ready,gap,cooldown:send-run,roundTrip:performance.now()-send,...result.timing,status:result.status})
    if(result.status==='committed'){
     const size=(await stat(path)).size
     this.backupFinished=performance.now()
     // Repeated snapshots share IO with FULL commits. Allow one burst,
     // then pace the next snapshot at 8 MiB/s while foreground work continues.
     this.backupCooldown=this.activity.until>this.backupFinished?Math.min(8000,1000*size/8388608):0
    }
    return result},{priority:4})
  })()
  this.pending.add(task)
  try{if((await task).status!=='committed')throw Error('backup failed')}
  finally{this.pending.delete(task)}
 }
 queues(){return this.lanes.map(l=>l.queue.snapshot())}
 async sample(){
  const queues=this.queues()
  const size=async(path:string)=>stat(path).then(s=>s.size,(e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return 0;throw e})
  const [fileBytes,wal]=await Promise.all([size(this.file),size(this.file+'-wal')])
  this.metrics.tryEmit('wal',wal)
  this.metrics.tryEmit('fileBytes',fileBytes)
  this.metrics.tryEmit('oldestWaitMs',Math.max(0,...queues.map(q=>q.oldestWaitMs)))
  return {queues,fileBytes,wal}
 }
 async reclaim(){
  return this.send('reclaim',[],{priority:4,timeoutMs:5000})
 }
 async checkpoint(){
  if((await this.send('checkpoint',[],{priority:4})).status!=='committed')throw Error('checkpoint failed')
 }
 async close(){
  this.closing=true
  this.endGather?.()
  await Promise.allSettled(this.pending)
  if(this.backupLane)await this.backupLane.then(l=>l.close(),()=>{})
  for(const lane of this.lanes.reverse())await lane.close()
  this.lanes=[]
 }
}

export class Storage {
 private activity=new Activity()
 private stores=new Map<string,Store>()
 private roles=new Set(['global','sessions','usage'])
 private root:string
 private count:number
 metrics:Metrics
 constructor(root:string,readers=1,metrics=new Metrics()){
  if(!Number.isInteger(readers)||readers<1||readers>4)throw Error('reader limit')
  this.root=resolve(root);this.count=readers;this.metrics=metrics
 }
 // For background file publishers only. Interactive file IO never waits on this gate.
 async yieldBackgroundIO(){await this.activity.yieldFor(200)}
 register(role:string){
  if(this.stores.size||!/^[a-z][a-z0-9_-]{0,31}$/.test(role)||this.roles.has(role))throw Error('invalid role')
  this.roles.add(role)
 }
 async start(){
  if(this.stores.size)throw Error('already started')
  await mkdir(this.root,{recursive:true})
  if(await realpath(this.root)!==this.root)throw Error('unsafe root')
  try{
   for(const name of this.roles){
    const store=new Store(this.metrics,this.activity)
    this.stores.set(name,store)
    await store.open(join(this.root,name+'.db'),this.count)
   }
  }catch(e){await this.close();throw e}
 }
 store(role:string){
  const store=this.stores.get(role)
  if(!store)throw Error('unknown store')
  return store
 }
 async reopen(role:string){
  const previous=this.store(role)
  await previous.close()
  const next=new Store(this.metrics,this.activity)
  try{
   await next.open(join(this.root,role+'.db'),this.count)
   this.stores.set(role,next)
   this.metrics.tryEmit('recovery',1)
   return next
  }catch(e){await next.close();throw e}
 }
 async close(){await Promise.all([...this.stores.values()].map(s=>s.close()));this.stores.clear()}
}
