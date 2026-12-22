// Type-only entry. No Worker, filesystem or SQLite dependency at runtime.
import type {DataStore,Result,Step} from './core.ts'
import type {BatchStore} from './batch.ts'
import type {ArchiveRef,BodyCheck} from './archive.ts'
export type {ArchiveRef,ArchiveAdapter,ArchivePlan,BodyCheck,ExpiredPlan} from './archive.ts'
export type {DataStore,Step,Result} from './core.ts'
export type {BatchItem,BatchItemResult,BatchLookup,BatchOptions,BatchResult,BatchStore,Timing} from './batch.ts'

export interface PartitionAccess {
 use<T>(key:string,fn:(store:BatchStore)=>Promise<T>,create?:boolean):Promise<T>
}
export interface ArchiveTasks {
 status():Promise<{pending:number,oldest:number|null,ready:number}>
 // One fenced slice: claim, resume or copy, prove, finish or defer. No unfenced ack.
 tick(signal?:AbortSignal):Promise<{completed:number,failed:number,nextBatch:number}>
}
export type TargetState={operationId:string,status:'verified'|'unknown'|'conflict'}
export interface TargetReceipts {
 commit(ref:ArchiveRef,steps:Step[]):Promise<Result>
 reconcile(ref:ArchiveRef,verify:Step,checkBody?:BodyCheck):Promise<TargetState>
}
export type MaintenanceBatch={id:string,steps:Step[]}
export interface PartitionCare {
 recover(key:string):Promise<void>
 maintain(key:string,plan:(limit:number)=>Promise<MaintenanceBatch|null>,signal?:AbortSignal):Promise<Result|null>
}
export type TierPorts={partitions:PartitionAccess,tasks:ArchiveTasks,receipts:TargetReceipts,care:PartitionCare}
