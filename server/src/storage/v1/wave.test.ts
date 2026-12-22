import './faults.fixture.ts'
import {it} from './storage.fixture.ts'
import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {Storage,type Result} from './core.ts'

// Causal barrier, not a latency benchmark. Hold the last reader's already completed
// reply until the first writer is selected. No sleeps or elapsed-time assertions.
it('write waves',async({root})=>waveTest(root))
async function waveTest(root:string){
 const db=new Storage(root,4)
 await db.start()
 try{
  const s=db.store('sessions')
  assert.equal((await s.write([{sql:'CREATE TABLE wave(id TEXT PRIMARY KEY)'}],{id:'wave:schema'})).status,'committed')
  const add=(id:string,priority=0,batchable=true)=>s.write([{sql:'INSERT INTO wave VALUES(?)',params:[id],expect:1}],{id,priority,batchable,durability:'full'})
  // Observe real dispatches and SQLite commits without enabling product diagnostics.
  const file=join(root,'commits')
  writeFileSync(file,'')
  const hooks:{__batchCount?:(event:string,value:any,serial:number,full:boolean)=>void}={}
  const store=s as any,writer=store.lanes[0]
  const gather=store.gather.bind(store),request=writer.request.bind(writer)
  store.gather=(reads:unknown[])=>{
   hooks.__batchCount?.('gather',reads.length,0,false)
   return gather(reads)
  }
  writer.request=async(data:any)=>{
   if(data.kind!=='write')return request(data)
   const members=data.batch??[data]
   if(data.batch?.some((m:any)=>m.durability!==data.durability))hooks.__batchCount?.('joined',data.id,0,false)
   hooks.__batchCount?.('seal',members.map((m:any)=>m.id),0,false)
   const result=await request(data)
   const commits=readFileSync(file,'utf8')
   hooks.__batchCount?.('returned',result.status,commits.length,commits.endsWith('F'))
   return result
  }
  for(const enabled of [false,true]){
   const prefix=enabled?'on':'off'
   let release!:()=>void,ready!:()=>void
   const held=new Promise<void>(r=>{release=r}),arrived=new Promise<void>(r=>{ready=r})
   const lanes=(s as any).lanes.slice(1)
   const originals=lanes.map((lane:any)=>lane.request)
   for(const lane of lanes){
    const request=lane.request.bind(lane)
    lane.request=async(data:any)=>{
     const result=await request(data)
     if(data.kind==='read'){ready();await held}
     return result
    }
   }
   const batches:string[][]=[],confirmed=new Set<string>()
   let active=false,dependent=0,gathers=0,early=0
   const order:number[]=[]
   hooks.__batchCount=(event:string,value:any,serial:number,full:boolean)=>{
    if(event==='gather'){gathers++;release()}
    if(event==='seal'){active=true;batches.push(value);release()}
    if(event==='returned'){
     active=false
     if(full)order.push(serial)
     if(value==='committed')for(const id of batches[batches.length-1])confirmed.add(id)
    }
   }
   const submit=async(id:string)=>{
    if(active)dependent++
    const result=await add(id)
    if(!confirmed.has(id))early++
    assert.equal(result.status,'committed')
   }
   const last=s.read([{sql:'SELECT 1'}],{priority:0,batchable:enabled}).then(async r=>{
    assert.equal(r.status,'committed');await submit(prefix+':last')
   })
   await arrived
   await Promise.all([last,...Array.from({length:9},(_,i)=>submit(prefix+':'+i))])
   delete hooks.__batchCount
   lanes.forEach((l:any,i:number)=>{l.request=originals[i]})
   assert.deepEqual(batches.map(b=>b.length),enabled?[10]:[9,1])
   assert.equal(confirmed.size,10);assert.equal(early,0);assert.equal(gathers,+enabled)
   assert.equal(dependent,enabled?0:1)
   assert.equal(order.length,batches.length)
   assert(order.every((v,i)=>Number.isInteger(v)&&v===order[0]+i))
   console.log(JSON.stringify({enabled,members:confirmed.size,fullCommits:order.length,order,dependent,early}))
  }
  // Hold the original P4 admission at a deterministic gate; never alter writer scheduling.
  const activity=(s as any).activity
  const originalYield=activity.yieldFor
  for(const mode of ['separate','joined','conflict','fallback','capacity']){
   const order:number[]=[],full:boolean[]=[],seals:string[][]=[]
   let joined=0,admit!:()=>void
   activity.yieldFor=()=>new Promise<void>(done=>{admit=done})
   hooks.__batchCount=(event:string,v:any,n:number,f:boolean)=>{
    if(event==='seal')seals.push(v)
    if(event==='joined')joined++
    if(event==='returned'){order.push(n);full.push(f)}
   }
   const id='tail:'+mode
   const opts={priority:4,durability:'normal' as const,id,joinFullTail:mode!=='separate'}
   const steps=[{sql:'INSERT INTO wave VALUES(?)',params:[mode==='conflict'?'on:last':id],expect:1}]
   activity.touch()
   const bg=s.write(steps,opts)
   const front=Array.from({length:mode==='fallback'?0:mode==='capacity'?64:2},(_,i)=>add(mode+':front:'+i))
   admit()
   const results=await Promise.all([...front,bg])
   delete hooks.__batchCount
   activity.yieldFor=originalYield
   assert(results.slice(0,-1).every(r=>r.status==='committed'))
   const failed=mode==='conflict',combined=failed||mode==='joined'
   assert.equal(results.at(-1)?.status,failed?'rolledBack':'committed')
   assert.equal(joined,+combined)
   assert.equal(seals.length,order.length)
   assert(order.every((v,i)=>Number.isInteger(v)&&v===order[0]+i))
   assert.deepEqual(full,combined?[true]:mode==='fallback'?[false]:[true,false])
   assert.equal(seals.flat().length,front.length+1)
   if(combined)assert.equal(seals[0].at(-1),id)
   assert.equal((await s.lookup(id)).status,failed?'unknown':'committed')
   console.log(JSON.stringify({mode,order,full,joined,members:seals.map(b=>b.length),tail:results.at(-1)?.status}))
   if(mode==='joined')assert.equal((await s.write(steps,{...opts,joinFullTail:false})).status,'duplicate')
  }
  // Late reader: explicitly end the collection at a nonbatch barrier. No clock assertion.
  let ungate!:()=>void,releaseRead!:()=>void
  const hold=new Promise<void>(done=>{releaseRead=done}),waiting=new Promise<void>(done=>{ungate=done})
  const readLanes=(s as any).lanes.slice(1)
  const send=readLanes.map((l:any)=>l.request)
  for(const l of readLanes){
   const request=l.request.bind(l)
   l.request=async(data:any)=>{const result=await request(data);ungate();await hold;return result}
  }
  const read=s.read([{sql:'SELECT 1'}],{priority:0,batchable:true})
  await waiting
  let barrier!:Promise<Result>
  const seals:string[][]=[]
  hooks.__batchCount=(event:string,ids:any)=>{
   if(event==='gather')queueMicrotask(()=>{barrier=add('cut',0,false)})
   if(event==='seal')seals.push(ids)
  }
  const first=await add('early')
  releaseRead()
  assert.equal(first.status,'committed');assert.equal((await read).status,'committed')
  assert.equal((await barrier).status,'committed')
  assert.equal((await add('late')).status,'committed')
  assert.deepEqual(seals,[['early'],['cut'],['late']])
  readLanes.forEach((l:any,i:number)=>{l.request=send[i]})
  const seen:string[][]=[]
  hooks.__batchCount=(e:string,value:any)=>{if(e==='seal')seen.push(value)}
  const results=await Promise.all([add('before'),add('barrier',0,false),add('after'),add('maintenance',4,false)])
  assert(results.every((r:Result)=>r.status==='committed'))
  assert.equal(seen.length,4)
  assert(seen.findIndex(b=>b.includes('before'))<seen.findIndex(b=>b.includes('after')))
  delete hooks.__batchCount
  assert.notEqual((await s.read([{sql:'SELECT * FROM absent_wave'}],{priority:0,batchable:true})).status,'committed')
  assert.equal((await s.read([{sql:'SELECT COUNT(*) AS n FROM wave'}])).rows[0][0].n,24+6+64+4+3)
  const pending=add('closing')
  await db.close()
  assert.equal((await pending).status,'committed')
  console.log('separate nonbatch writer, maintenance progress, failed reader and close OK')
 }finally{await db.close()}
}
