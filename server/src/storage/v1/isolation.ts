import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Storage, type Result } from './core.ts'
import { FileStore } from './files.ts'

function committed(result: Result) {
  assert.equal(result.status, 'committed')
  return result.rows
}

function distribution(samples: number[]) {
  assert.ok(samples.length, 'missing isolation samples')
  samples.sort((a, b) => a - b)
  const at = (p: number) => samples[Math.ceil(samples.length * p) - 1]
  return { count: samples.length, p50: at(.50), p95: at(.95), p99: at(.99), max: at(1) }
}

const scales = {
  tiny: { history: 1000, messages: 1000, usage: 1000000, interactions: 1000 },
  small: { history: 10000, messages: 10000, usage: 2000000, interactions: 2000 },
  large: { history: 100000, messages: 100000, usage: 10000000, interactions: 5000 },
}
type Size = typeof scales[keyof typeof scales]
const pages = [
  { sql: 'SELECT id,title FROM history ORDER BY touched DESC,id DESC LIMIT 30' },
  { sql: 'SELECT seq,body FROM messages WHERE sid=1 ORDER BY seq DESC LIMIT 50' },
]

async function seed(storage: Storage, size: Size) {
  const sessions = storage.store('sessions')
  const usage = storage.store('usage')
  const series = 'WITH RECURSIVE numbers(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM numbers WHERE x<?) '
  committed(await sessions.write([
    { sql: 'CREATE TABLE history(id INTEGER PRIMARY KEY,touched INTEGER,title TEXT,ack INTEGER DEFAULT 0)' },
    { sql: series + "INSERT INTO history(id,touched,title) SELECT x,x,'room'||x FROM numbers", params: [size.history], expect: size.history },
    { sql: 'CREATE INDEX recent_rooms ON history(touched DESC,id DESC)' },
    { sql: 'CREATE TABLE messages(sid INTEGER,seq INTEGER,body TEXT,PRIMARY KEY(sid,seq)) WITHOUT ROWID' },
    { sql: series + 'INSERT INTO messages SELECT 1,x,? FROM numbers', params: [size.messages, 'm'.repeat(256)], expect: size.messages },
    { sql: 'CREATE TABLE stream(id INTEGER PRIMARY KEY,body TEXT)' },
  ], { id: 'seed', durability: 'normal' }))
  committed(await usage.write([
    { sql: 'CREATE TABLE meter(id INTEGER PRIMARY KEY,tenant INTEGER,units INTEGER)' },
    { sql: 'CREATE TABLE expired(id INTEGER PRIMARY KEY)' },
  ], { id: 'schema', durability: 'normal' }))
  for (let offset = 0; offset < size.usage; offset += 100000) {
    committed(await usage.write([{
      sql: series + 'INSERT INTO meter SELECT x+?,x%64,x%127 FROM numbers', params: [100000, offset], expect: 100000,
    }], { id: `meter:${offset}`, durability: 'normal' }))
  }
  await usage.checkpoint()
  const plans = committed(await sessions.read(pages.map(step => ({ sql: 'EXPLAIN QUERY PLAN ' + step.sql }))))
  assert.match(plans[0].map(row => row.detail).join(), /recent_rooms/)
  assert.match(plans[1].map(row => row.detail).join(), /SEARCH messages USING PRIMARY KEY/)
}

type ExtraLoad={exportPage:(n:number)=>Promise<void>,archive?:()=>Promise<number>}
async function measure(storage: Storage, files: FileStore, dir: string, size: Size, concurrency: number, round: number, loaded: boolean, only='', rate=0, independent=false,extra?:ExtraLoad) {
  const sessions = storage.store('sessions'), usage = storage.store('usage')
  const tag = `${concurrency}:${round}:${Number(loaded)}`
  const low = { priority: 4, durability: 'normal' } as const
  const counts = { aggregate: 0, cleanup: 0, stream: 0, file: 0, backup: 0, checkpoint: 0 }
  const lateness:number[]=[]
  const read: number[] = [], write: number[] = [], interaction: number[] = [], drift: number[] = []
  const backupMs:number[]=[]
  let stopped = false
  let next = 0
  const block = Buffer.alloc(65536, 1)
  // Identical quiet interval after drain for both arms; no maintenance starts here.
  await sleep(300)
  committed(await sessions.read(pages))
  await sessions.checkpoint()
  const initial=await sessions.sample()
  const cpu = process.cpuUsage()
  const backupStages:{start:number,copyStart:number,copy:number}[]=[]
  const trace=(globalThis as any).__stepTrace
  if(trace)trace.sessions=sessions
  const start = performance.now()
  ;(globalThis as any).__backupProbe=(sample:{start:number,copyStart:number,copy:number})=>backupStages.push({...sample,start:sample.start-start})
  let tick = start, peakRssBytes = process.memoryUsage.rss()
  const timer = setInterval(() => {
    const now = performance.now()
    // Stop a stalled run rather than collecting unbounded samples or files.
    if (now - start > 120000) { stopped = true; clearInterval(timer); return }
    trace?.ticks.push([tick+1,now])
    drift.push(Math.max(0, now - tick - 1))
    tick = now
    if (drift.length % 64 === 0) peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss())
  }, 1)

  const submitMs:number[]=[]
  async function interact(room:number,seq:number) {
      const options = { priority: 0, sessionId: 'room'+room, batchable: true }
      const due=start+seq*1000/(rate||1)
      while(rate&&performance.now()<due)await sleep(Math.max(1,due-performance.now()))
      const before = performance.now()
      if(rate)lateness.push(before-due)
      const reading=sessions.read(pages, options)
      const readSubmitted=performance.now()
      const rows = committed(await reading)
      const middle = performance.now()
      assert.equal(rows[0].length, 30)
      assert.equal(rows[1].length, 50)
      assert.equal(rows[1][0].seq, size.messages)
      const writing=sessions.write([{ sql: 'UPDATE history SET ack=ack+1 WHERE id=?', params:[room+1], expect: 1 }],
        { ...options, id: `${tag}:ack:${seq}`, durability: 'full' })
      submitMs.push(readSubmitted-before+performance.now()-middle)
      committed(await writing)
      const after = performance.now()
      if(trace)trace.requests[seq]={before,middle,after}
      read.push(middle - before)
      write.push(after - middle)
      interaction.push(after - (rate?due:before))
  }
  let peakInFlight=0
  async function foreground(room:number){
    while(!stopped&&next<size.interactions)await interact(room,next++)
  }
  async function arrivals(){
    const pending=new Set<Promise<void>>()
    const errors:unknown[]=[]
    while(!stopped&&next<size.interactions){
      const due=start+next*1000/rate
      if(performance.now()<due){await sleep(Math.max(1,due-performance.now()));continue}
      if(pending.size>=256){errors.push(Error('arrival backlog limit'));stopped=true;break}
      const job=interact(0,next++).catch(e=>{errors.push(e);stopped=true}).finally(()=>pending.delete(job))
      pending.add(job)
      peakInFlight=Math.max(peakInFlight,pending.size)
    }
    await Promise.all(pending)
    if(errors.length)throw errors[0]
  }

  async function repeat(kind: keyof typeof counts, pause: number, work: (n: number) => Promise<void>) {
    if(only&&only!==kind)return
    while (!stopped) {
      const begun=trace?performance.now():0
      await work(counts[kind])
      trace?.background.push([kind,begun,performance.now()])
      counts[kind]++
      if (!stopped) await sleep(pause)
    }
  }
  const background = loaded ? [
    repeat('aggregate', 2, async n => {
      const offset = (n * 10000) % size.usage
      const rows = committed(await usage.read([{
        sql: 'SELECT tenant,SUM(units) FROM meter WHERE id>? AND id<=? GROUP BY tenant', params: [offset, offset + 10000],
      }], low))
      assert.equal(rows[0].length, 64)
    }),
    repeat('cleanup', 10, async n => {
      committed(await usage.write([
        { sql: 'INSERT INTO expired SELECT id FROM meter ORDER BY id LIMIT 128', expect: 128 },
        { sql: 'DELETE FROM expired WHERE id IN (SELECT id FROM expired LIMIT 128)', expect: 128 },
      ], { ...low, id: `${tag}:clean:${n}` }))
    }),
    repeat('stream', 4, async n => {
      committed(await sessions.write([{ sql: 'INSERT OR REPLACE INTO stream VALUES(?,?)', params: [n % 32, 's'.repeat(2048)], expect: 1 }],
        { ...low, id: `${tag}:stream:${n}`, sessionId: 'stream', joinFullTail:true }))
    }),
    repeat('file', 40, async () => { await files.put([block]) }),
    repeat('backup', 100, async () => {const t=performance.now();await sessions.backup(join(dir, 'online.db'));backupMs.push(performance.now()-t)}),
    repeat('checkpoint', 50, () => sessions.checkpoint()),
  ] : []
  let exports=0,archived=0
  if(extra){
    background.push((async()=>{while(!stopped){await extra.exportPage(exports);exports++;if(!stopped)await sleep(20)}})())
    if(extra.archive)background.push((async()=>{while(!stopped){archived+=await extra.archive!();if(!stopped)await sleep(25)}})())
  }
  const guarded = (job: Promise<void>) => job.catch(error => { stopped = true; throw error })
  const drained = Promise.allSettled(background.map(guarded))
  const lanes = await Promise.allSettled(independent?[guarded(arrivals())]:Array.from({ length: concurrency }, (_,room) => guarded(foreground(room))))
  stopped = true
  clearInterval(timer)
  const elapsedMs = performance.now() - start
  const used = process.cpuUsage(cpu)
  peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss())
  const completed = { ...counts }
  const overlap={exports,archived}
  const jobs=[...lanes,...await drained]
  const drainMs=performance.now()-start-elapsedMs
  delete (globalThis as any).__backupProbe
  if(trace){
    delete (globalThis as any).__stepTrace
    delete trace.sessions
    console.log(JSON.stringify({trace:tag,origin:performance.timeOrigin,...trace,backupStages}))
  }
  const final=await sessions.sample()
  console.log(JSON.stringify({tag,elapsedMs,completed,overlap,afterDrain:counts,backupMs,backupStages,drainMs,finished:interaction.length,initial,final}))
  for (const job of jobs) if (job.status === 'rejected') throw job.reason
  if(extra)assert.ok(overlap.exports>0&&(!extra.archive||overlap.archived>0),'extra load did not overlap')
  assert.ok(elapsedMs <= 120000, 'isolation arm exceeded 120 seconds')
  assert.equal(interaction.length, size.interactions)
  if (loaded) assert.ok(Object.entries(completed).every(([k,n]) => (only&&only!==k)||n>0), 'background did not overlap foreground '+JSON.stringify(completed))
  return {
    syncSubmitMs:distribution(submitMs),...(rate?{arrivalLagMs:distribution(lateness),independent,peakInFlight:independent?peakInFlight:undefined}:{}),readMs: distribution(read), fullWriteMs: distribution(write), interactionMs: distribution(interaction), timerDriftMs: distribution(drift),
    elapsedMs, interactionsPerSec: interaction.length * 1000 / elapsedMs, peakRssBytes,
    cpuUserMs: used.user / 1000, cpuSystemMs: used.system / 1000, cpuPercent: (used.user + used.system) / (10 * elapsedMs),
    backgroundCompleted: completed, overlap, drainMs, backupStages,
  }
}

type Measurement = Awaited<ReturnType<typeof measure>>
function regression(base: Measurement, candidate: Measurement) {
  const delta = (a: number, b: number) => a === 0 ? null : (b / a - 1) * 100
  const compare = (key: 'readMs' | 'fullWriteMs' | 'interactionMs' | 'timerDriftMs') => {
    const a = base[key], b = candidate[key]
    return { p50: delta(a.p50, b.p50), p95: delta(a.p95, b.p95), p99: delta(a.p99, b.p99), max: delta(a.max, b.max) }
  }
  return {
    read: compare('readMs'), fullWrite: compare('fullWriteMs'), interaction: compare('interactionMs'), timerDrift: compare('timerDriftMs'),
    throughputLoss: (1 - candidate.interactionsPerSec / base.interactionsPerSec) * 100,
    cpu: delta(base.cpuPercent, candidate.cpuPercent), rss: delta(base.peakRssBytes, candidate.peakRssBytes),
  }
}

export async function isolation(root: string, scale: string, diagnostic=false) {
  assert.ok(Object.hasOwn(scales, scale), 'expected tiny, small or large')
  const size = scales[scale as keyof typeof scales]
  const dir = await mkdtemp(join(root, 'cosyee-isolation-'))
  const storage = new Storage(dir,4)
  const pairs = []
  const isolated:number[][]=[[],[],[]]
  try {
    await storage.start()
    await seed(storage, size)
    
    const warmupEnd=performance.now()+30000
    while(performance.now()<warmupEnd){
      committed(await storage.store('sessions').read(pages))
      await sleep(10)
    }
    for(let i=0;i<1000;i++){
      for(const [k,stmt] of [...pages,{sql:'SELECT ack FROM history WHERE id=?',params:[(i%size.history)+1]}].entries()){
        const t=performance.now()
        const rows=committed(await storage.store('sessions').read([stmt]))
        isolated[k].push(performance.now()-t)
        assert(rows[0].length>0)
      }
    }
    const unused = async () => false
    const files = await FileStore.open(dir, { background:storage, references: { sessions: unused, usage: unused, global: unused } })
    try {
      const arm=(n:number,r:number,loaded:boolean)=>{
        if(diagnostic){
          assert(process.env.TEST_CANDIDATE_SNAPSHOT)
          ;(globalThis as any).__stepTrace={wakes:new WeakMap(),requests:[],events:[],timers:[],ticks:[],background:[]}
        }
        return measure(storage,files,dir,size,n,r,loaded)
      }
      for (const concurrency of scale==='large'&&!diagnostic?[1,10,50,100]:[1,10]) {
        for (let round = 1; round <= (diagnostic?2:3); round++) {
          const candidateFirst = (round + concurrency) % 2 === 1
          const startedAt = new Date().toISOString()
          const first = await arm(concurrency,round,candidateFirst)
          const second = await arm(concurrency,round,!candidateFirst)
          const [baseline, candidate] = candidateFirst ? [second, first] : [first, second]
          const pair={ concurrency, round, startedAt, endedAt:new Date().toISOString(), candidateFirst, baseline, candidate, degradationPercent: regression(baseline, candidate), deltaP95Ms:candidate.interactionMs.p95-baseline.interactionMs.p95 }
          pairs.push(pair)
          console.log(JSON.stringify({pair}))
        }
      }
    } finally { await files.close() }
  } finally { await storage.close() }
  const report = { diagnostic, scale, size, readers:4, warmupMs:30000, standalone:{list:distribution(isolated[0]),recent:distribution(isolated[1]),indexed:distribution(isolated[2])}, pairs }
  console.log(JSON.stringify(report))
  return report
}

export async function tierProfile(root:string){
  const {archiveLoad}=await import('./tier-load.ts')
  const arms:Measurement[]=[]
  for(const enabled of [false,true,true,false]){
    const dir=await mkdtemp(join(root,'cosyee-tier-'))
    const storage=new Storage(dir,4)
    try{
      await storage.start();await seed(storage,scales.large)
      const unused=async()=>false
      const files=await FileStore.open(dir,{background:storage,references:{global:unused,sessions:unused,usage:unused}})
      try{
        const load=await archiveLoad(storage,dir)
        try{
          const end=performance.now()+30000
          while(performance.now()<end){committed(await storage.store('sessions').read(pages));await sleep(10)}
          const arm=await measure(storage,files,dir,scales.large,10,1,true,'',0,false,{exportPage:load.exportPage,archive:enabled?load.archive:undefined})
          arms.push(arm)
          console.log(JSON.stringify({enabled,arm,recovery:await load.drain()}))
        }finally{await load.close()}
      }finally{await files.close()}
    }finally{await storage.close()}
  }
  for(const [base,test] of [[arms[0],arms[1]],[arms[3],arms[2]]])console.log(JSON.stringify({deltaP95Ms:test.interactionMs.p95-base.interactionMs.p95,percent:regression(base,test)}))
}

export async function profile(root:string,stage='attribute'){
 if(stage==='steps')return isolation(root,'large',true)
 const dir=await mkdtemp(join(root,'cosyee-profile-'))
 const db=new Storage(dir,4)
 await db.start()
 try{
  const size={...scales.large,interactions:1000}
  await seed(db,size)
  const unused=async()=>false
  const files=await FileStore.open(dir,{background:db,references:{global:unused,sessions:unused,usage:unused}})
  try{
   let index=0
   const ten=stage==='ten'||stage==='tenReverse'
   const arms=stage==='reverse'||stage==='tenReverse'?['idle','checkpoint','backup','aggregate','stream','cleanup','file','noise','mixed']:stage==='attribute'||stage==='ten'?['idle','noise','file','cleanup','stream','aggregate','backup','checkpoint','mixed']:['idle','noise','mixed']
   for(const rate of stage==='open'?[150]:stage!=='rates'?[0]:[0,150]){
    for(const label of rate?[...arms,'mixed','noise','idle']:arms){
     const samples:Record<string,number[]>={}
     const writes:{start:number,commit:number,queue:number,latency:number}[]=[]
     ;(globalThis as any).__storageProbe=(k:string,q:number,transfer:number,commit:number,arrivals:number[]|undefined,run:number,worker:number,commitStart:number)=>{
      if(arrivals){
       (samples.batchSize??=[]).push(arrivals.length)
       for(const arrival of arrivals){
        (samples.memberQueueMs??=[]).push(run-arrival)
        if(ten)writes.push({start:commitStart,commit,queue:run-arrival,latency:performance.now()-arrival})
        ;(samples.memberCommitMs??=[]).push(commit)
        ;(samples.memberDispatchToReplyMs??=[]).push(worker+transfer)
       }
      }
      for(const [name,value] of Object.entries({queue:q,transport:transfer,commit,workerOther:worker-commit})){
       (samples[k+name]??=[]).push(value)
      }
     }
     const loaded=!['idle','noise'].includes(label)
     const r=await measure(db,files,dir,ten?scales.large:size,ten?10:1,++index,loaded,label==='mixed'?'':label,rate,stage==='open')
     if(ten)assert.equal(samples.memberQueueMs.length,scales.large.interactions)
     const windows=writes.map(w=>r.backupStages.some(b=>w.start<b.copyStart+b.copy&&w.start+w.commit>b.copyStart))
     const copyOverlap=[true,false].map(inside=>{
      const group=writes.filter((_,i)=>windows[i]===inside)
      return group.length?{inside,count:group.length,above5ms:group.filter(w=>w.latency>5).length,commit:distribution(group.map(w=>w.commit)),queue:distribution(group.map(w=>w.queue)),latency:distribution(group.map(w=>w.latency))}:{inside,count:0}
     })
     console.log(JSON.stringify({label,rate,...r,copyOverlap,stages:Object.fromEntries(Object.entries(samples).map(([k,v])=>[k,distribution(v)]))}))
    }
   }
  }finally{delete (globalThis as any).__storageProbe;await files.close()}
 }finally{await db.close()}
}
