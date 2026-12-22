import assert from 'node:assert/strict'
import {balanced,pairedCpu,diagnosticCost} from './pairing.mjs'

assert(globalThis.observationGuard)
for(const target of 'CDEFG')for(let i=0;i<4;i++){
  const a=balanced(i,target),b=balanced(i+1,target)
  assert.deepEqual([...a].sort(),['A','B',target,'H'])
  assert.equal(Math.abs(a.indexOf('A')-a.indexOf(target)),1)
  assert.deepEqual(b,[...a].reverse())
}
for(const target of ['A','B','H','CD',null])assert.throws(()=>balanced(0,target),RangeError)
assert.throws(()=>balanced(-1,'C'),RangeError)

const fixture=(base,target)=>Object.fromEntries([...'AHBC'].map(arm=>{
  const p95=arm==='C'?target:base
  return [arm,{arm,completed:2,failed:0,exceptions:0,checksum:0,coveragePct:100,firstTextMs:{p95},gapMs:{p95},totalMs:{p95}}]
}))
const offRows=fixture(2,3),onRows=fixture(3,6)
const cost=diagnosticCost(offRows,onRows)
assert.equal(cost.pairs[1].delta.totalMs,3)
assert.equal(cost.adjusted.firstTextMs,2)
assert.equal(diagnosticCost(onRows,offRows).adjusted.gapMs,-2)
assert(cost.coverageQualified)
onRows.C.coveragePct=94
assert(!diagnosticCost(offRows,onRows).coverageQualified)
for(const patch of [{completed:1},{checksum:1},{failed:1},{firstTextMs:{p95:null}}]){
  assert.throws(()=>diagnosticCost(offRows,{...onRows,C:{...onRows.C,...patch}}))
}
assert.throws(()=>diagnosticCost(offRows,{}))

const plan={repeats:2,perBlock:1000,minWallMs:1000,minPairs:2}
const off=Object.freeze({completed:1000,coverage:1,exceptions:0,elapsedMs:500,activeCpuMs:100,cpuMs:100,queryCpuMs:0})
const on={...off,coverage:.95,elapsedMs:750,activeCpuMs:105,cpuMs:115,queryCpuMs:3}
const first={baseline:[off,off],target:[on,on]}
const second={baseline:[off,off],target:[on,{...on,activeCpuMs:115,cpuMs:115,queryCpuMs:1}]}
const result=pairedCpu([first,second],plan)
assert(result.eligible)
assert.deepEqual(result.pairs[0].delta,{
  active:{cpuMs:10,corePp:1,cpuMsPerThousand:5},
  inclusive:{cpuMs:30,corePp:3,cpuMsPerThousand:15},
  query:{cpuMs:6,corePp:.6,cpuMsPerThousand:3}
})
assert.equal(result.max.active.corePp,2)
assert.equal(result.max.query.cpuMsPerThousand,3)
assert.equal(pairedCpu([{baseline:first.target,target:first.baseline}],{...plan,minPairs:1}).max.active.cpuMs,-10)
assert(pairedCpu([first],plan).insufficientPairs)
assert.equal(pairedCpu([] ,plan).max,null)
for(const [patch,reason] of [[{coverage:.949},'coverage'],[{exceptions:1},'exceptions'],[{completed:999},'work'],
  [{elapsedMs:200},'timing'],[{activeCpuMs:NaN},'timing'],[{queryCpuMs:-1},'timing'],[{cpuMs:99},'timing']]){
  const bad=pairedCpu([first,{...second,target:[on,{...on,...patch}]}],plan)
  assert(!bad.eligible)
  assert.equal(bad.max,null)
  assert.deepEqual(bad.pairs[0],result.pairs[0])
  assert(bad.pairs[1].errors.includes('target:'+reason))
}
assert(!pairedCpu([first,{...second,baseline:[off]}],plan).eligible)
assert.throws(()=>pairedCpu([],{...plan,minWallMs:0}),RangeError)
console.log('pairing: balanced C-G, paired CPU and invalid evidence checks passed')
