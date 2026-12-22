import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {monthly} from './partitions.ts'

// Only for synthetic stores created by the test. Not a Storage attestation.
export function archiveFixture(db:any){

 const decisions=new Map()
 const gate:any={
  target:{instance:'fixture',directoryToken:'catalog',coldOwner:'catalog',generation:'one',fileIdentity:'device:inode',restoreWatermark:2,authorizationFloor:1,state:'ready'},
  held:false,source:'test-source',policy:'test-policy',
  connect(publish:any){gate.publish=publish;return ()=>{delete gate.publish}},
  async decide(owner:string,revision:number,allowed:boolean){
   await gate.publish({source:gate.source,policy:gate.policy,owner,command:`${owner}:${revision}`,previous:revision-1,revision,allowed})
   if((decisions.get(owner)??0)<revision)decisions.set(owner,revision)
  },
  async current({owner}:any){if(!decisions.has(owner))await gate.decide(owner,1,true);return decisions.get(owner)},
  waitCold(id:string){
   return new Promise<void>(resolve=>{gate.recheckCold=(original:any)=>{
    if(original!==id)return false
    delete gate.recheckCold;resolve();return true
   }})
  },
  holdUnknown(id:string,decision:any){
   return new Promise<void>(resolve=>{
    gate.reconcile=async()=>{
     const receipt=await db.hot.lookup(id)
     if(receipt.status!=='committed'||receipt.rows.at(-1)?.length!==1||receipt.rows.at(-1)[0].decision!==decision)return false
     delete gate.reconcile;resolve();return true
    }
   })
  },
  async withBatch(refs:any,run:any){
   assert(refs.length>0&&refs.every((r:any)=>r.month===refs[0].month))
   const attemptId='fixture:batch:'+randomUUID()
   await gate.withTarget(refs[0],(store:any,target:any)=>run(store,Object.freeze(refs.map((r:any)=>Object.freeze({...target,operationId:r.id}))),attemptId))
  },
  async withTarget(ref:any,run:any){
   assert(!gate.held);gate.held=true
   try{return await monthly(db,ref.month,store=>run(store,Object.freeze({operationId:ref.id,...gate.target,instance:gate.target.instance+':'+ref.month})),true)}
   finally{gate.held=false}
  }
 }
 return gate
}
