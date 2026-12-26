import { it } from 'vitest'
import assert from 'node:assert/strict'
import { capabilities, processSnapshot, sampleLocal, LocalResources } from './resources.ts'
import { Scheduler } from './collectors.ts'

it('资源采样与定时调度', async () => {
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
})
