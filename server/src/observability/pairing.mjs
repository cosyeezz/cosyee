// Zero-based round -> four arm names. Reverse the entire order on alternate rounds.
export function balanced(round,target){
  if(!Number.isSafeInteger(round)||round<0||!['C','D','E','F','G'].includes(target))throw new RangeError('invalid round or target')
  return round%2?['B',target,'A','H']:['H','A',target,'B']
}

// Compare matched diagnostic-off/on rows, never substitute a missing round.
export function diagnosticCost(off,on){
  const pairs=[]
  for(const arm of ['A','C','H','B']){
    const a=off[arm],b=on[arm]
    if(!a || !b || a.arm!==arm || b.arm!==arm || !Number.isSafeInteger(a.completed) || a.completed<=0 ||
       a.completed!==b.completed || a.checksum==null || a.checksum!==b.checksum ||
       [a,b].some(r=>r.failed!==0 || r.exceptions!==0))throw Error('unmatched diagnostic pair')
    const delta={}
    for(const key of ['firstTextMs','gapMs','totalMs']){
      const x=a[key]?.p95,y=b[key]?.p95
      if(![x,y].every(v=>Number.isFinite(v)&&v>=0))throw Error('missing diagnostic percentile')
      delta[key]=y-x
    }
    pairs.push({arm,delta})
  }
  const [base,target]=pairs
  const adjusted=Object.fromEntries(Object.keys(base.delta).map(k=>[k,target.delta[k]-base.delta[k]]))
  return {pairs,adjusted,coverageQualified:[off.C,on.C].every(r=>Number.isFinite(r.coveragePct)&&r.coveragePct>=95&&r.coveragePct<=100)}
}

const phases=['active','inclusive','query']
const positive=x=>Number.isFinite(x)&&x>0
const count=x=>Number.isSafeInteger(x)&&x>0

// Each arm is an ordered array of equal-work burst blocks:
// {completed,coverage (confirmed/attempted, 1 for off),exceptions,elapsedMs,
//  activeCpuMs,cpuMs (through drain, excluding query),queryCpuMs (0 if not run)}.
function total(blocks,side,options,errors){
  const {repeats,perBlock,minWallMs}=options
  if(!Array.isArray(blocks)||blocks.length!==repeats){errors.add(side+':repeats');return}
  const sum={wallMs:0,active:0,inclusive:0,query:0}
  for(const block of blocks){
    if(block?.completed!==perBlock)errors.add(side+':work')
    if(!Number.isFinite(block?.coverage)||block.coverage<.95||block.coverage>1)errors.add(side+':coverage')
    if(block?.exceptions!==0)errors.add(side+':exceptions')
    if(!positive(block?.elapsedMs)||![block.activeCpuMs,block.cpuMs,block.queryCpuMs].every(x=>Number.isFinite(x)&&x>=0)||block.cpuMs<block.activeCpuMs){
      errors.add(side+':timing');continue
    }
    sum.wallMs+=block.elapsedMs
    sum.active+=block.activeCpuMs
    sum.inclusive+=block.cpuMs
    sum.query+=block.queryCpuMs
  }
  if(sum.wallMs<minWallMs||!positive(sum.active)||!Object.values(sum).every(Number.isFinite))errors.add(side+':timing')
  return sum
}

// Input: [{baseline:[...],target:[...]}], one entry per independent pair.
// options: repeats per arm, interactions perBlock, minimum accumulated active
// minWallMs per arm (required), minPairs (default 5). No rounding or rate subtraction.
// Output: eligible means usable evidence, NOT a performance verdict. Each pair
// retains totals, reasons and signed target-minus-A metrics. max is componentwise
// signed maximum, null if any evidence is missing or invalid.
export function pairedCpu(pairs,options){
  const {repeats,perBlock,minWallMs,minPairs=5}=options??{}
  if(!Array.isArray(pairs)||![repeats,perBlock,repeats*perBlock,minPairs].every(count)||!positive(minWallMs))throw new RangeError('invalid CPU pairing plan')
  const max={}
  let eligible=pairs.length>=minPairs
  const results=Array.from(pairs,(pair,index)=>{
    const errors=new Set()
    const baseline=total(pair?.baseline,'baseline',options,errors)
    const target=total(pair?.target,'target',options,errors)
    const delta={}
    if(!errors.size)for(const phase of phases){
      const cpuMs=target[phase]-baseline[phase]
      const metrics={cpuMs,corePp:100*cpuMs/baseline.wallMs,cpuMsPerThousand:1000*cpuMs/(repeats*perBlock)}
      delta[phase]=metrics
      max[phase]??={}
      for(const [key,value] of Object.entries(metrics)){
        if(!Number.isFinite(value))errors.add('timing')
        max[phase][key]=Math.max(max[phase][key]??-Infinity,value)
      }
    }
    if(errors.size)eligible=false
    return {index,baseline,target,errors:[...errors],delta:errors.size?null:delta}
  })
  return {eligible,insufficientPairs:pairs.length<minPairs,pairs:results,max:eligible?max:null}
}
