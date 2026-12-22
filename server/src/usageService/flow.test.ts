import assert from 'node:assert/strict'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {test} from 'vitest'
import {Metrics,Store} from '../storage/v1/index.ts'
import {archiveFixture} from './archive.fixture.ts'
import {Collector} from './collect.fixture.ts'
import {usageDirectory} from './directory.fixture.ts'
import {day,Ledger,read} from './ledger.ts'
import {Queries} from './query.ts'

for (const enabled of [false,true]) test(`混合读写：维护开关 ${enabled} 时汇总、导出和归档追平`, async ({onTestFinished}) => {
  const root = usageDirectory(onTestFinished)
  const stores = new Map<string, Store>()
  async function open(name:string) {
    const existing = stores.get(name)
    if (existing) return existing
    const store = new Store(new Metrics())
    await store.open(join(root, name+'.db'),1)
    stores.set(name,store)
    return store
  }
  const db = {hot:await open('hot'),summary:await open('summary'),cold:open}
  const ledger = new Ledger(db,()=>({version:'test',estimate:null,lines:[],formula:'none',warnings:[]}),
    {enabled,idleMs:100,batch:8,archiveGate:archiveFixture(db)})
  const collector = new Collector(ledger)
  const q = new Queries(ledger,async()=>({revision:'1',allows:()=>true,monitor:true,export:true}))
  const epoch = Date.now()-2*day
  const batch = (offset:number,size:number) => Promise.all(Array.from({length:size}, async (_,j)=>{
    const i = offset+j
    const id = collector.begin({source:'pi',requestId:`r${i}`,logicalId:`l${i}`,attempt:1,occurredAt:epoch+i,
      execution:{machine:'m',node:'n',account:'a',accountType:'synthetic',engine:'cli',session:'s'+i%100,purpose:'main',model:'fixture'}})!
    const frame = {type:'message_end',message:{role:'assistant',usage:{input:2,cacheRead:0,cacheWrite:0,output:5}}}
    assert.equal(await collector.push(id,frame,{sequence:1,status:'success'}),'committed')
    collector.release(id)
  }))
  async function drain(archive:boolean) {
    for (let i=0;i<600;i++) {
      const h = await q.snapshot()
      assert('dead' in h)
      assert.equal(h.dead,0)
      if (!h.backlog && (!archive || !h.archiveBacklog)) return h
      await wait(25)
    }
    throw Error('did not drain')
  }
  async function exported(until?:number) {
    let json = ''
    for await (const chunk of q.exportJson({until,limit:10})) json+=chunk
    return JSON.parse(json).length
  }
  async function totals(min:number,max:number) {
    const {total} = await q.summary({})
    const n = Number(total.count)
    assert(n>=min && n<=max)
    assert.equal(total.output,String(5*n))
    assert.equal(total.input,String(2*n))
    assert.equal(total['output.known'],total.count)
  }
  try {
    await ledger.start()
    await batch(0,32)
    await drain(false)
    const [writes,page,rows,health] = await Promise.all([
      batch(32,10),q.page({limit:10}),exported(epoch+32),q.snapshot(),totals(32,42)
    ])
    assert.equal(writes.length,10)
    assert.equal(page.items.length,10)
    assert.equal(rows,32)
    assert('dead' in health)
    assert.equal(health.dead,0)
    // 在最后一批写入前核对实际冷分区进度，不能仅以热明细消失作为归档成功。
    const cold = async () => (await read(db.hot,"SELECT count(*) n FROM head WHERE location NOT IN ('hot','expired')"))[0].n
    for (let i=0;enabled && !await cold();i++) {
      assert(i<400,'archive did not advance')
      assert.equal((await q.page({limit:10})).items.length,10)
      await wait(25)
    }
    assert.equal((await cold())>0,enabled)
    await batch(42,2)
    const last = await drain(enabled)
    assert.equal(await cold(),enabled?44:0)
    assert.equal(last.archiveBacklog,enabled?0:44)
    assert.equal(last.backlog,0)
    await totals(44,44)
    assert.equal(await exported(),44)
    assert.equal((await q.summary({session:'s0'})).total.count,'1')
    collector.close()
  } finally {
    await ledger.stop()
    for (const store of stores.values()) await store.close()
  }
}, 30000)
