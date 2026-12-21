import assert from 'node:assert/strict'
import '../../../web/src/ui/observability/health.check.mjs'
import {healthRows} from './health.ts'
const [row]=globalThis.HealthData.project(healthRows([{name:'storage.queueWait',count:3,failed:0,at:100,p50:5,p95:7,p99:9}],110))
assert.equal(row.p95,7)
assert.equal(row.metric,'queue')
console.log('UI projection passed')