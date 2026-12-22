import assert from 'node:assert/strict'
import {Worker} from 'node:worker_threads'
import {DatabaseSync} from 'node:sqlite'
import {spawnSync} from 'node:child_process'
import {connect} from 'node:net'
import {openSync} from 'node:fs'
import {dirname} from 'node:path'
assert.equal(globalThis.observationGuard,process.cwd())
assert.throws(()=>openSync(dirname(process.cwd()), 'w'),{code:'ERR_ACCESS_DENIED'})
assert.throws(()=>new DatabaseSync(dirname(process.cwd())),/blocked/)
assert.throws(()=>new Worker('0',{eval:true}),/blocked/)
assert.throws(()=>connect(7879,'127.0.0.1'),/blocked/)
assert.throws(()=>spawnSync(process.execPath,['-v']),{code:'ERR_ACCESS_DENIED'})
console.log('Observation isolation checks passed')
