import {test} from 'vitest'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,day,commit,read,digest} from './ledger.ts'
import {archiveFixture} from './archive.fixture.ts'
import {usageDirectory} from './directory.fixture.ts'

test('授权撤回、租约、证明与过期', async ({onTestFinished}) => {
  const root = usageDirectory(onTestFinished)
  const stores:Store[]=[]
  async function open(name:string){const store=new Store(new Metrics());await store.open(join(root,name+'.db'),1);stores.push(store);return store}
  const hot=await open('hot'),cold=await open('cold'),summary=await open('summary')
  let opens=0,ledger:any,gate:any,inject:any,unknown:any,lookup:any,delay=false
  const db={hot,summary,cold:async()=>{opens++;return cold}}
  const k=digest('key'),owner=digest('owner'),body='{}',h=digest(body),t=Date.now()-2*day
  const id=`cold:fenced:${new Date(t).toISOString().slice(0,7)}:${k}:1`
  const save=hot.write.bind(hot),find=hot.lookup.bind(hot),copy=cold.write.bind(cold),ids:any[]=[]
  const rows=(sql:string)=>read(hot,sql)
  const change=(sql:string,...params:any[])=>commit(hot,[{sql,params}])
  const retained=async()=>{
   assert.equal((await rows('SELECT location FROM head'))[0].location,'hot')
   assert.equal((await rows('SELECT body FROM detail'))[0].body,body)
   assert(!gate?.held)
  }
  async function boot(enabled=true){
   if(ledger)await ledger.stop()
   gate=enabled?archiveFixture(db):undefined
   ledger=new Ledger(db,()=>{throw Error('unexpected')},{enabled:false,archiveGate:gate,leaseMs:300})
   await ledger.start()
  }
  hot.lookup=async key=>{
   if(lookup===key){lookup=undefined;return {status:'unknown',rows:[]}}
   return find(key)
  }
  hot.write=async(steps,opt)=>{
   const finish=steps.some(s=>s.sql.startsWith('UPDATE head SET location=?'))
   if(finish){
    assert(gate.held);assert.equal(opt.durability,'full')
    if(inject)await inject()
    if(delay)await wait(360)
   }
   if(opt.id.startsWith('usage:access'))assert.equal(opt.durability,'full')
   const r=await save(steps,opt)
   if(finish)assert(gate.held)
   if(opt.id===unknown){assert.equal(r.status,'committed');lookup=unknown;unknown=undefined;return {status:'unknown',rows:[]}}
   return r
  }
  cold.write=async(steps,opt)=>{
   if(opt.id.startsWith('cold:')){assert(gate.held);ids.push(opt.id)}
   return copy(steps,opt)
  }
  try{
   await boot(false)
   await change(`INSERT INTO head VALUES(?,?,?,?,?,1,'test','hot',0,'r')`,k,t,1,h,owner)
   await change('INSERT INTO detail VALUES(?,?,?,?,?)',k,t,1,h,body)
   assert.equal(await ledger.archive(),0);assert.equal(opens,0);await retained()
   await boot()
   const command={source:gate.source,policy:gate.policy,owner,command:'deny',previous:0,revision:1,allowed:false}
   await gate.publish(command);await gate.publish(command)
   await assert.rejects(gate.publish({...command,allowed:true}),/conflict/)
   await assert.rejects(gate.publish({...command,command:'other',allowed:true}),/conflict/)
   for(const field of ['source','policy','owner'])await gate.publish({...command,command:field,[field]:'independent',allowed:true})
   gate.current=async()=>1
   assert.equal(await ledger.archive(),0);assert.equal(opens,0)
   const allow={...command,command:'allow',previous:1,revision:2,allowed:true}
   unknown='usage:access:allow'
   await assert.rejects(gate.publish(allow),/unknown/)
   assert.equal((await rows('SELECT * FROM usage_archive_pending')).length,1)
   await boot();gate.current=async()=>2
   assert.equal(await ledger.archive(),0);assert.equal(opens,0)
   await assert.rejects(gate.publish({...allow,allowed:false}),/conflict/)
   await gate.publish(allow);await gate.publish(command)
   await assert.rejects(gate.publish({...command,command:'stale'}),/conflict/)
   assert.equal((await rows('SELECT * FROM usage_archive_pending')).length,0)
   assert.equal((await rows('SELECT * FROM usage_archive_access WHERE revision=2 AND allowed=1')).length,1)
   const reject=async (fn?:any)=>{inject=fn;await assert.rejects(ledger.archive(),/conflict/);inject=undefined;await retained()}
   await reject(()=>gate.decide(owner,3,false))
   assert.equal((await rows('SELECT proof FROM archive'))[0].proof,id)
   assert.equal(await ledger.archive(),0)
   await gate.decide(owner,4,true);gate.current=async()=>4
   for(const field of ['instance','generation','fileIdentity','restoreWatermark']){
    const old=gate.target[field];gate.target[field]=field==='restoreWatermark'?1:'replaced'
    await reject();gate.target[field]=old
   }
   assert.equal(ids.length,1)
   for(const patch of [{restoreWatermark:undefined},{authorizationFloor:5},{state:'recovering'},{directoryToken:'other'},{coldOwner:'other'},{operationId:'other'}]){
    const original=gate.target;gate.target={...original,...patch}
    await assert.rejects(ledger.archive(),/evidence/);await retained();gate.target=original
   }
   const receipt=cold.lookup.bind(cold)
   cold.lookup=async()=>({status:'unknown',rows:[]})
   await assert.rejects(ledger.archive(),/receipt unavailable/);await retained();cold.lookup=receipt
   await reject(()=>change('INSERT INTO pending VALUES(?,?,?,0)',k,1,h))
   await change('DELETE FROM pending')
   assert.equal((await rows('SELECT revision FROM usage_archive_binding'))[0].revision,4)
   inject=()=>change("UPDATE head SET location='elsewhere'")
   await assert.rejects(ledger.archive(),/conflict/);inject=undefined
   assert.equal((await rows('SELECT location FROM head'))[0].location,'elsewhere')
   await change("UPDATE head SET location='hot'")
   delay=true;await reject();delay=false
   await reject(()=>change("UPDATE archive SET owner='other'"))
   await change('UPDATE archive SET expires=0')
   await reject(()=>change('UPDATE archive SET proof=NULL'))
   await reject(()=>change('UPDATE usage_archive_binding SET revision=2'))
   await reject(()=>change('UPDATE detail SET v=2'))
   await change('UPDATE detail SET v=1')
   assert.equal(await ledger.archive(),1);assert(!gate.held)
   assert(ids.length>3&&ids.every(x=>x===id))
   assert.equal((await rows('SELECT * FROM detail')).length,0)
   assert.equal((await rows('SELECT proof FROM archive'))[0].proof,id)
   await boot(false);assert.equal(await ledger.expire(t+90*day),0);assert.equal(await ledger.expire(t+90*day+1),1)
   assert.equal((await read(cold,'SELECT * FROM detail')).length,0)

  }finally{await ledger?.stop();for(const store of stores)await store.close()}
}, 30000)
