import { it } from 'vitest'
import assert from 'node:assert/strict'
import { createHealth, healthRows } from './health.ts'

it('健康与覆盖率', () => {
  const h = createHealth(['Storage','Web'], 1000)
  assert.equal(h.read(0).status,'unknown')
  assert.deepEqual(h.read(0).availability,{state:'unknown'})
  assert(!h.observe('Usage',0,true))
  assert(h.observe('Web',0,true))
  assert(!h.observe('Web',0,false))
  assert.equal(h.read(0).status,'partial')
  assert(h.observe('Storage',0,true))
  assert.equal(h.read(0).status,'healthy')
  assert(h.observe('Web',1000,false))
  assert.equal(h.read(1000).status,'critical')
  assert.equal(h.read(1000).availability.value,2/3)
  assert.equal(h.read(1000).coverage.value,3/4)
  assert.equal(h.read(2000).status,'unknown')
  assert.equal(h.read(1000000).availability.state,'unknown')
  assert(!h.observe('Web',-1,true))
  const series = [{name:'session.switch',count:10,at:0,p95:250,p50:20,p99:300,failed:1}]
  assert.equal(Reflect.get(healthRows(series,1000)[0], 'error'),10)
  assert.deepEqual(healthRows(series,1000000), [{metric:'switch',service:'Web',at:0,status:'过期'}])
})

it('白名单投影', () => {
  const row = {name:'storage.queueWait', count:3, failed:0, at:100, p50:5, p95:7, p99:9,
    service:'untrusted', secret:'ignore me', log:'<script>'}
  const [safe] = healthRows([row], 110)
  assert.deepEqual(safe, {service:'Storage', metric:'queue', at:100, status:'估算', n:3, p50:5, p95:7, p99:9, error:0})
  assert.deepEqual(healthRows([{...row, name:'other'}, {...row, at:NaN}], 110), [])
  assert.deepEqual(healthRows([{...row, p95:0}], 110), [{...safe, p95:0}])
  const unknown = [{service:'Storage', metric:'queue', at:100, status:'未知'}]
  assert.deepEqual(healthRows([{...row, count:0}], 110), unknown)
  assert.deepEqual(healthRows([row], 99), unknown)
  assert.equal(healthRows(Array(513).fill(row), 110).length, 512)
})
