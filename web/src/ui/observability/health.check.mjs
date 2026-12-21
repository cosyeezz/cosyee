import assert from 'node:assert/strict'
import './health.js'

const { project, compare } = globalThis.HealthData
const row = { metric: 'switch', node: 1, session: 2, service: 'Runtime', at: 101, p95: 500, baseline: 100, n: 160, level: '警告', secret: 'ignore me', log: '<script>' }
const [safe] = project([row])
assert.equal(safe.p95, 500)
assert.equal(JSON.stringify(safe).includes('ignore me'), false)
assert.equal(JSON.stringify(safe).includes('script'), false)
assert.equal(project([{ ...row, service: 'untrusted' }]).length, 0)
assert.equal(project([{ ...row, p95: null }])[0].p95, undefined)
assert.equal(project([{ ...row, p95: -1 }])[0].p95, undefined)
assert.equal(project([{ ...row, p95: 0 }])[0].p95, 0)
assert.equal(project([{ ...row, status: '未授权' }])[0].p95, undefined)
assert.throws(() => project(Array(513).fill(row)))
assert.equal(compare(safe), '证据不足')
const pair = { ...safe, matched: true, after: 260, afterN: 110 }
assert.equal(compare(pair), '改善')
assert.equal(compare({ ...pair, after: 500 }), '无改善')
assert.equal(compare({ ...pair, after: 501 }), '退化')
assert.equal(compare({ ...pair, afterN: 99 }), '证据不足')
assert.equal(compare({ ...pair, matched: false }), '证据不足')
console.log('health UI projection and comparison passed')
