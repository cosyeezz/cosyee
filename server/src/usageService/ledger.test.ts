import {test} from 'vitest'
import {Queries} from './query.ts'
import {Store,Metrics} from '../storage/v1/index.ts'
import {join} from 'node:path'
import {Ledger,day,read,digest,key} from './ledger.ts'
import {canonical,content} from './v1.ts'
import assert from 'node:assert/strict'
import {setTimeout as wait} from 'node:timers/promises'
import {archiveFixture} from './archive.fixture.ts'
import {usageDirectory} from './directory.fixture.ts'

test('落账、修订、归档、分页、导出与过期', async ({onTestFinished}) => {
  const root = usageDirectory(onTestFinished)
  const stores=new Map()
  async function open(name:string){if(stores.has(name))return stores.get(name);const db=new Store(new Metrics());await db.open(join(root,name+'.db'),1);stores.set(name,db);return db}
  const db:any={hot:await open('hot'),summary:await open('summary'),cold:open}
  let active=0,creates=0,reads=0
  const months=new Set()
  // Simulate only tier4 callback lifetime and creation policy; stores are real temporary SQLite.
  db.pool={async use(key:string,fn:any,create=false){
   assert.match(key,/^m\d{4}(0[1-9]|1[012])$/)
   if(!create)assert(months.has(key))
   active++
   try{
    const store=await db.cold(key)
    if(create){creates++;months.add(key)}else reads++
    return await fn(store)
   }finally{active--}
  }}
  const price=()=>({estimate:null,lines:[],formula:'none',version:'test',warnings:['missing']})
  const ledger=new Ledger(db,price,{archiveGate:archiveFixture(db)})
  const event:any={v:1 as const,eventId:'e1',logicalId:'call',attempt:1,revision:1,requestId:'r1',source:'pi',identity:'local' as const,grain:'request' as const,occurredAt:Date.now()-2*day,execution:{machine:'m',node:'n',account:'a',accountType:'pi',engine:'pi',purpose:'delegate',session:'child',parent:'main',task:'task1'},status:'success' as const,raw:{output:3},normalizer:'pi1',measures:{output:{value:3,quality:'estimated'}}}
  async function settle(){for(let i=0;i<150;i++){const b=await ledger.queue.backlog();assert.equal(b.dead,0);if(!b.pending){await ledger.flush();return}await wait(20)}throw Error('backlog')}
  try{
   assert.equal(await ledger.submit(event),'overloaded')
   await ledger.start()
   assert.equal(ledger.maintenance,undefined)
   assert.equal(await ledger.submit({...event,prompt:'secret'}),'rejected')
   assert.equal(await ledger.submit(event),'committed')
   const [admitted]=await read(db.hot,'SELECT fingerprint FROM admission WHERE k=?',key(event))
   assert.equal(admitted.fingerprint,digest(content(event)))
   assert.equal((await ledger.queue.receipt(event.eventId))!.digest,digest(JSON.stringify(['usage.v1',event.eventId,digest(canonical(event))])))
   assert.equal(await ledger.submit({...event,eventId:'same'}),'duplicate')
   assert.equal(await ledger.submit({...event,eventId:'diff',raw:{output:7}}),'conflict')
   assert.equal(await ledger.submit({...event,eventId:'invalid',identity:'provider' as const}),'rejected')
   assert.equal(await ledger.submit(event),'duplicate')
   assert.equal(await ledger.submit({...event,status:'failed'}),'conflict')
   await settle()
   const total=async()=> (await read(db.summary,`SELECT sum(n) n FROM totals WHERE metric='output'`))[0].n
   assert.equal(await total(),3)
   assert.equal(await ledger.archive(),1)
   assert.equal((await read(db.hot,'SELECT * FROM detail')).length,0)
   const revised=(v:any)=>({...event,eventId:'e'+v,revision:v,raw:{output:4-v},measures:{output:{value:4-v,quality:'reported' as const}}})
   // Mixed FULL group: a duplicate and a conflict must not roll back other revisions.
   const batch=[revised(2),event,{...event,status:'failed'},revised(3),revised(2)]
   assert.deepEqual(await Promise.all(batch.map(e=>ledger.submit(e))),['committed','duplicate','conflict','committed','duplicate'])
   assert.equal(await ledger.submit({...revised(2),eventId:'stale2'}),'duplicate')
   await settle();assert.equal(await total(),1)
   assert.equal(await ledger.archive(),1);assert.equal(await total(),1)
   const access={revision:'1',allows:(x:any)=>x.session==='child'&&x.account==='a'&&x.machine==='m',monitor:true,export:true}
   const q=new Queries(ledger,async()=>access)
   assert.equal((await q.detail('r1'))!.event.revision,3)
   for(const [i,age] of [0,34,65].entries())assert.equal(await ledger.submit({...event,eventId:'month'+i,requestId:'month'+i,occurredAt:Date.now()-day*age}),'committed')
   await settle()
   const first=await q.page({limit:1})
   assert.equal(first.items[0].event.requestId,'month0')
   const original=db.cold;db.cold=async()=>{throw Error('disk full')}
   await assert.rejects(ledger.archive(),/disk full/);db.cold=original
   assert.equal(await ledger.archive(),2)
   assert.equal(creates,4);assert(months.size>=3)
   const totals=await q.summary({session:'main',descendants:true})
   assert.equal(totals.total.count,'4');assert.equal(totals.total.output,'10');assert.equal(totals.children,1)
   db.cold=async()=>{throw Error('unavailable')}
   assert.equal((await q.page({})).health.coverage,'unavailable');db.cold=original
   // A late insert belongs to a fresh query, never the middle of an existing export.
   assert.equal(await ledger.submit({...event,eventId:'lateInsert',requestId:'lateInsert',occurredAt:Date.now()-15*day,raw:{output:0},measures:{output:{value:0,quality:'reported' as const}}}),'committed')
   await settle()
   const ids=['month0'];let cursor=first.next
   while(cursor){const p=await q.page({limit:1,cursor});ids.push(...p.items.map(d=>d.event.requestId));cursor=p.next}
   assert.deepEqual(ids,['month0','r1','month1','month2'])
   let json='';for await(const chunk of q.exportJson({limit:2}))json+=chunk
   assert.equal(JSON.parse(json).length,5);assert(!json.includes('child'))
   access.revision='2';access.allows=()=>false;access.export=false
   await assert.rejects(q.page({limit:1,cursor:first.next}),/invalid cursor/)
   assert.deepEqual((await q.summary({})).total,{})
   assert.equal(await q.detail('r1'),null);assert.equal((await q.page({})).items.length,0)
   await assert.rejects(q.exportJson({}).next(),/denied/)
   assert.equal(await ledger.expire(Date.now()+91*day),5)
   assert.equal(await ledger.submit(event),'duplicate');assert.equal(await total(),10)
   const correction={...event,eventId:'expired4',revision:4,raw:{output:7},measures:{output:{value:7,quality:'reported' as const}}}
   assert.equal(await ledger.submit(correction),'committed');await settle()
   assert.equal(await ledger.submit(correction),'duplicate')
   const health=await q.snapshot();assert.equal(health.coverage,'partial');assert.deepEqual(health.issueCounts,{'expired-correction':1})
   assert(health.warnings.includes('expired-correction'));assert(!health.warnings.includes('conflict'))
   access.allows=()=>true;assert.equal(await q.detail('r1'),null);assert.equal(await total(),10)
   assert.equal(active,0);assert.equal(creates,4);assert(reads>0)

  }finally{await ledger.stop();for(const db of stores.values())await db.close()}
}, 30000)
