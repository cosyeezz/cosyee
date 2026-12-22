import type {DataStore} from '../storage/v1/index.ts'
import {traceFactory,type SliceTrace,type TraceOptions} from './diagnostics.ts'

/** Local compatibility seam, not a Storage v1 extension. A lease is held through reconciliation. */
export type PartitionLease={store:DataStore;release():Promise<void>}
// Structural projection of tier4 PartitionAccess, with no dependency on candidate code.
export interface MonthPool {use<T>(key:string,fn:(store:DataStore)=>Promise<T>,create?:boolean):Promise<T>}
export type Partitions={hot:DataStore;summary:DataStore;pool?:MonthPool;cold?:(month:string)=>Promise<DataStore>;acquire?:(month:string)=>Promise<PartitionLease>}
export async function monthly<T>(db:Partitions,month:string,run:(store:DataStore)=>Promise<T>,create=false){
 if(!/^\d{4}-(0[1-9]|1[012])$/.test(month))throw Error('invalid partition')
 if(db.pool)return db.pool.use('m'+month.replace('-',''),run,create)
 const lease=await db.acquire?.(month)
 try{
  if(lease)return await run(lease.store)
  if(!db.cold)throw Error('partition unavailable')
  return await run(await db.cold(month))
 }finally{await lease?.release()}
}
export type MaintenanceOptions=TraceOptions&{enabled?:boolean;idleMs?:number;batch?:number;leaseMs?:number;archiveGate?:import('./archivegate.ts').ArchiveGate}
// Full protected slices indicate backlog. Retain at least 100ms of quiet and
// at most a third of the cycle for work. Partial slices keep the old 1:9 ratio.
export function maintenancePause(elapsed:number,saturated:boolean){
 return Math.min(60000,Math.max(100,Math.ceil(elapsed*(saturated?2:9))))
}
export class Maintenance {
 private timer?:ReturnType<typeof setTimeout>
 private running?:Promise<void>
 private delay:number
 private readonly idle:number
 private readonly batch:number
 private readonly process:(size:number,trace?:SliceTrace,grouped?:()=>void)=>Promise<number>
 private readonly tracer?:ReturnType<typeof traceFactory>
 failure?:string
 constructor(process:(size:number,trace?:SliceTrace,grouped?:()=>void)=>Promise<number>,options:MaintenanceOptions){
  if(options.onSlice)this.tracer=traceFactory(options.onSlice)
  this.process=process;this.delay=this.idle=options.idleMs??2000;this.batch=options.batch??4
  if(!Number.isInteger(this.idle)||this.idle<100||this.idle>60000||!Number.isInteger(this.batch)||this.batch<1||this.batch>16)throw Error('invalid maintenance bounds')
 }
 start(){if(!this.timer)this.schedule()}
 private schedule(){
  const scheduled=this.tracer?performance.now():0
  this.timer=setTimeout(()=>{
   const start=performance.now(),trace=this.tracer?.begin(scheduled,this.delay,start,this.batch)
   const loop=this.tracer?.loopSnapshot()
   let grouped=false
   this.running=this.process(this.batch,trace,()=>{grouped=true}).then(n=>{
    if(trace)trace.sample.processed=n
    this.failure=undefined
    this.delay=n?maintenancePause(performance.now()-start,grouped&&n===this.batch&&n>1):this.idle
   },()=>{trace?.fail();this.failure='archive unavailable';this.delay=Math.min(60000,this.delay*2)}).finally(()=>{
    if(trace)this.tracer?.finish(trace,this.delay,!!this.failure,loop)
    if(this.timer)this.schedule()
   })
  },this.delay);this.timer.unref()
 }
 async stop(){clearTimeout(this.timer);this.timer=undefined;await this.running}
}
