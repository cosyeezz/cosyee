import {randomUUID} from 'node:crypto'

// Synthetic benchmarks only. UTC partition labels only; no request keys, SQL, credentials or exception text.
export type Skip='queue-pressure'|'expired-first'|'no-due'|'pending'|'leased'|'no-authority'|'no-target'|'conflict'|'unavailable'|'unprotected'
export type Stage='dueScan'|'remainingScan'|'queueCheck'|'expiry'|'select'|'authority'|'targetEnter'|'poolAcquire'|'claimFull'|'coldFull'|'coldSpan'|'lookup'|'verify'|'proofFull'|'finishFull'|'releaseFull'
export type LoopWork={activeMs:number;idleMs:number;utilization:number|null}
export type Slice={
 id:string;wakeInterval:number|null;partitionWaitMs:Record<string,number>|null;throttle:'idle'|'duty-cycle'|'backoff';
 scheduled:number;planned:number;actual:number;delay:number;late:number;limit:number;
 due:number|null;oldestDueMs:number|null;selected:number|null;processed:number;moved:number;expired:number;
 remainingDue:number|null;remainingOldestMs:number|null;
 queuePending:number|null;queueReady:number|null;queueDead:number|null;
 skipped:Partial<Record<Skip,number>>;
 rescans:number;retries:number;failures:number;
 stages:Partial<Record<Stage,{calls:number;ms:number;failures:number}>>;
 mainLoop:LoopWork|null;
 elapsed:number;nextDelay:number;failed:boolean
}
export type TraceOptions={onSlice?:(sample:Readonly<Slice>)=>void}
type LoopSnapshot={active:number;idle:number;utilization:number}
function eventLoop(previous?:LoopSnapshot):LoopSnapshot|undefined{
 try{
  const fn=(performance as unknown as {eventLoopUtilization?:(prev?:LoopSnapshot)=>LoopSnapshot}).eventLoopUtilization
  if(typeof fn!=='function')return undefined
  const value=previous?fn.call(performance,previous):fn.call(performance)
  return value&&Number.isFinite(value.active)&&Number.isFinite(value.idle)?value:undefined
 }catch{return undefined}
}
export class SliceTrace {
 readonly sample:Slice
 constructor(id:string,scheduled:number,delay:number,actual:number,limit:number){
  const planned=scheduled+delay
  this.sample={id,wakeInterval:null,partitionWaitMs:null,throttle:'idle',scheduled,planned,actual,delay,late:actual-planned,limit,
   due:null,oldestDueMs:null,selected:null,processed:0,moved:0,expired:0,remainingDue:null,remainingOldestMs:null,
   queuePending:null,queueReady:null,queueDead:null,skipped:{},rescans:0,retries:0,failures:0,stages:{},mainLoop:null,
   elapsed:0,nextDelay:0,failed:false}
 }
 skip(reason:Skip,count=1){if(count>0)this.sample.skipped[reason]=(this.sample.skipped[reason]??0)+count}
 move(count:number){if(count>0)this.sample.moved+=count}
 rescan(count=1){if(count>0)this.sample.rescans+=count}
 retry(count=1){if(count>0)this.sample.retries+=count}
 fail(count=1){if(count>0)this.sample.failures+=count}
 end(stage:Stage,start:number,failed=false){
  const ms=performance.now()-start
  const s=this.sample.stages[stage]??={calls:0,ms:0,failures:0}
  s.calls++;s.ms+=ms;if(failed){s.failures++;this.sample.failures++}
 }
 async time<T>(stage:Stage,run:()=>Promise<T>):Promise<T>{
  const start=performance.now()
  try{const result=await run();this.end(stage,start);return result}
  catch(error){this.end(stage,start,true);throw error}
 }
}
export function traceFactory(onSlice:NonNullable<TraceOptions['onSlice']>){
 const runId=randomUUID();let seq=0,last:number|undefined
 return {begin:(scheduled:number,delay:number,actual:number,limit:number)=>{
   const trace=new SliceTrace(`${runId}:${++seq}`,scheduled,delay,actual,limit)
   trace.sample.wakeInterval=last===undefined?null:actual-last;last=actual
   return trace
  },
  loopSnapshot:()=>eventLoop(),
  finish(trace:SliceTrace,nextDelay:number,failed:boolean,loop?:LoopSnapshot){
   const s=trace.sample
   if(loop){const delta=eventLoop(loop);if(delta)s.mainLoop={activeMs:delta.active,idleMs:delta.idle,utilization:delta.utilization}}
   s.elapsed=performance.now()-s.actual;s.nextDelay=nextDelay;s.failed=failed;s.throttle=failed?'backoff':s.processed?'duty-cycle':'idle'
   try{onSlice(s)}catch{/* Diagnostics never affect maintenance or transaction outcomes. */}
  }}
}
