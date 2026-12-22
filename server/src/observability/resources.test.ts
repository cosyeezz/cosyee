import { it } from 'vitest'
import type { Observation, TraceEnvelope } from '../../../shared/src/observability/v1/index.ts'
import assert from 'node:assert/strict'
import { validateObservation, MockSink } from '../../../shared/src/observability/v1/index.ts'
import { capabilities, processSnapshot, sampleLocal, LocalResources } from './resources.ts'
import { PeerCache } from './peers.ts'
import { Scheduler, replay, business } from './collectors.ts'
import { Experience, ChunkTimeline } from './experience.ts'

it('资源、对端、调度和体验回放', async () => {
  const host = { machine:'m', boot:'boot', pid:17, birth:'b', role:'host' as const, rss:100, session:'s', exclusive:true }
  const tree = processSnapshot([host, {...host, role:'usageWorker',session:'other'},
    {...host,birth:'later',rss:45}, {...host,birth:''}, {...host,pid:20,detached:true}])
  assert.equal(tree.rss,145)
  assert.equal(tree.rejected,1)
  assert.equal(tree.rows.length,3)
  assert.equal(tree.rows[0].ownership,'shared')
  assert.equal(tree.rows[2].lastSession,'s')
  assert.equal(tree.sessions.get('s'),45)
  assert.equal(processSnapshot([]).rss,undefined)
  assert.equal(processSnapshot([{...host,rss:undefined}]).rss,undefined)
  for (const platform of ['linux','darwin','win32','wsl2','vm','sandbox'] as const) {
    const fields = capabilities(platform,{rss:12, gpu:'unauthorized',processCount:NaN},{readable:true,matched:false,limit:55})
    assert.equal(fields.rss.value,12)
    assert.deepEqual(fields.gpu,{state:'unauthorized'})
    assert.equal(fields.processCount.value,undefined)
    assert.equal(fields.cgroupLimit.value,undefined)
  }
  assert.equal(capabilities('linux',{}, {readable:true,matched:true,limit:55}).cgroupLimit.value,55)
  assert.equal(sampleLocal().rss.state,'measured')
  const local=new LocalResources('sandbox')
  assert.equal(local.capabilities().find(c=>c.field==='rss')!.scope,'sandbox')
  assert.equal((await local.collect()).rss.state,'measured')
  assert.equal(processSnapshot(Array(4100).fill(host)).truncated,4)
  assert.equal(processSnapshot([host,{...host,boot:'new'},{...host,machine:'other'}]).rss,300)

  let grant = true
  const peers = new PeerCache(node=>grant && node==='n')
  const packet = {node:'n',epoch:1,seq:1,at:90000,health:'ok' as const,capabilities:['rss','secret'],secret:'hidden'}
  assert.equal(peers.receive(packet,0),'accepted')
  peers.disconnect('n')
  assert.equal(peers.receive(packet,5),'duplicate')
  assert.equal(peers.read('n',6)!.state,'offline')
  assert.equal(peers.receive({...packet,seq:4},10),'gap')
  assert.equal(peers.read('n',10)!.missing,2)
  assert.equal(peers.receive({...packet,seq:3},11),'duplicate')
  assert.equal(peers.read('n',90011)!.state,'expired')
  assert.equal(peers.receive({...packet,epoch:2},90012),'accepted')
  assert.equal(peers.receive({...packet,seq:5},90013),'duplicate')
  assert.equal(JSON.stringify(peers.read('n',90014))!.includes('secret'),false)
  grant=false
  assert.equal(peers.read('n',90015),undefined)
  assert.equal(peers.receive(packet,90016),'denied')

  let runs=0
  const timer=new Scheduler({system:()=>runs++,cli:()=>{throw Error('fault')}})
  timer.tick(0); timer.tick(0); timer.tick(999)
  assert.equal(runs,1)
  timer.boost('system',1000,'alert'); timer.tick(1000); timer.tick(2000)
  assert.equal(runs,3)
  timer.tick(121000); timer.tick(122000)
  assert.equal(runs,4)
  timer.boost('system',123000,'manual'); timer.tick(123000,true)
  assert.equal(runs,4)
  assert.ok(timer.failed>0)
  timer.stop(); timer.tick(999999); assert.equal(runs,4)

  let attempts=0
  const asyncTimer=new Scheduler({process:async ()=>{attempts++; asyncTimer.tick(20000); throw Error('simulated')}})
  asyncTimer.tick(0); asyncTimer.tick(10000)
  assert.equal(attempts,1)
  await Promise.resolve(); await Promise.resolve()
  assert.equal(asyncTimer.failed,1)
  asyncTimer.stop()

  const records:Observation[]=[]
  const sink={tryRecord(r:Observation){records.push(r);return true}}
  const exp = new Experience(sink,'op',{client:'web',visible:true,replay:false,approval:false})
  exp.mark('send',0); exp.mark('accepted',1)
  exp.output(2,1,'thinking_delta',true,true)
  exp.output(3,2,'text_delta',false,true)
  exp.output(4,3,'text_delta',true,false)
  exp.output(5,4,'text_delta',true,true)
  exp.mark('commit',7,4)
  const frames:Array<()=>void>=[]
  exp.frame(fn=>{frames.push(fn);return frames.length},()=>{},()=>true,()=>9,4)
  frames.shift()!(); assert.ok(!records.some(r=>r.name==='experience.visibleFrame'))
  frames.shift()!()
  assert.equal(records.find(r=>r.name==='experience.firstBody')!.value,5)
  assert.equal(records.find(r=>r.name==='experience.visibleFrame')!.value,9)
  assert.equal(records.find(r=>r.name==='experience.visibleFrame')!.labels!.precision,'estimated')
  assert.equal(exp.elapsed('send','firstOutput'),2)
  const mobile = new Experience(sink,'second',{client:'mobile',visible:true,replay:true,approval:true},1800000000000)
  mobile.mark('send',0.01); mobile.output(0.51,1,'text_delta',true,true); mobile.mark('commit',1,1)
  assert.equal(records.at(-2)!.value,0.5)
  assert.equal(records.at(-2)!.at,1800000000000+0.51)
  assert.equal(records.at(-2)!.labels!.approval,'waiting')
  let cancelled=false
  mobile.frame(fn=>{frames.push(fn);return 2},()=>{cancelled=true},()=>false,()=>2,1)
  frames.shift()!()
  assert.equal(mobile.elapsed('send','visible'),undefined)
  mobile.frame(fn=>{frames.push(fn);return 2},()=>{cancelled=true},()=>true,()=>2,1)
  mobile.stop(); frames.shift()!()
  assert.equal(cancelled,true)
  assert.equal(mobile.elapsed('send','visible'),undefined)
  const chunks=new ChunkTimeline(sink,'op')
  chunks.point(1,'driver',100,'server'); chunks.point(1,'runtime',110,'server')
  chunks.point(1,'receive',2,'web'); chunks.point(1,'render',600,'web')
  chunks.point(2,'receive',702,'web'); chunks.point(3,'receive',1300,'web')
  assert.deepEqual(chunks.stats('receive'),{max:700,consecutive:2})
  assert.equal(records.some(r=>r.durationMs!<0 || r.name==='chunk.cli.driver'),false)
  assert.equal(chunks.point(2,'receive',701,'web'),false)
  chunks.point(4,'driver',999,'server'); chunks.point(4,'runtime',1200,'other')
  assert.equal(records.filter(r=>r.name==='runtime.process').length,1)
  const context = records.find(r=>r.name==='runtime.process')!.context as TraceEnvelope
  assert.equal(context.clockDomain,'server')
  for (let seq=5;seq<=150;seq++) chunks.point(seq,'cli',seq,'cli')
  assert.equal(chunks.evicted,22)
  assert.equal(business(sink,'unknown',0,1,{prompt:'secret'}),false)
  assert.equal(business({tryRecord(){throw Error()}},'session.create',0,1,{}),false)
  records.length=0
  const result = replay(sink)
  assert.equal(result.peer!.missing,2)
  assert.equal(result.offline!.state,'offline')
  assert.equal(result.client.memoryBytes,4096)
  assert.equal(result.client.backlog,3)
  assert.equal(result.client.disconnectedMs,40)
  assert.equal(result.gaps!.consecutive,2)
  assert.equal(records.find(r=>r.name==='experience.gap')!.labels!.platform,'web')
  assert.equal(records.find(r=>r.name==='experience.firstBody')!.ids!.traceId,records.find(r=>r.name==='runtime.process')!.ids!.traceId)
  for (const name of ['session.create','driver.reconnect','delegate.cancel','usage.backlog','experience.visibleFrame','runtime.process']) assert.ok(records.some(r=>r.name===name),name)
  for (const record of records) assert.ok(validateObservation(record),record.name)
  for (const [name,value] of Object.entries({accepted:12,cancel:6,switchInteractive:70,longTask:590,history:40,
    terminated:30,approvalResume:100,toolResult:90,scroll:20,firstOutput:30,cancelAccepted:10,firstBody:50,visibleFrame:86})) {
    assert.equal(records.find(r=>r.name===`experience.${name}`)?.value,value,name)
  }
  const mock=new MockSink()
  assert.equal(replay(mock).accepted,records.length)
  assert.equal(mock.dropped,0)
  assert.equal(mock.pull().length,records.length)
  assert.equal(replay({tryRecord(){throw Error()}}).dropped,records.length)
  assert.equal(replay(new MockSink({capacity:1})).dropped,records.length-1)
})
