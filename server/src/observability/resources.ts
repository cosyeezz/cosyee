import { availableParallelism, freemem, totalmem, uptime } from 'node:os'
import type { Capability, Missing, Reading, ResourceCollector } from '../../../shared/src/observability/v1/index.ts'

export type Platform = 'win32' | 'darwin' | 'linux' | 'wsl2' | 'vm' | 'sandbox' | 'unknown'
export const fields = ['systemCpu','cores','memoryTotal','memoryFree','swap','diskReadRate','diskWriteRate',
  'networkRxRate','networkTxRate','processCount','uptime','cpuUserUs','cpuSystemUs','rss','privateMemory',
  'threads','handles','subtree','ioRead','ioWrite','exitReason','gpu','temperature','power','hostAllocation',
  'virtualDisk','guestUsage','cgroupLimit'] as const
type Field = typeof fields[number]
type Projection = Partial<Record<Field,number | Missing>>
type Group = { readable:boolean; matched:boolean; limit:number }
const missing = new Set<Missing>(['unknown','unsupported','unauthorized','failed','offline','expired'])
const valid = (v:unknown):v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

// Only pre-authorized projections; never resolve a cgroup path or infer a guest from OS name.
export function capabilities(platform:Platform, values:Projection = {}, group?:Group) {
  const result = {} as Record<Field,Reading>
  for (const field of fields) {
    const value = field !== 'cgroupLimit' ? values[field] : platform !== 'linux' ? 'unsupported'
      : group?.readable && group.matched ? group.limit : 'unknown'
    result[field] = valid(value) ? {state:'measured',value} : {state:typeof value === 'string' && missing.has(value)
      ? value : value === undefined ? 'unsupported' : 'failed'}
  }
  return result
}

const nativePlatform = ():Platform => process.platform === 'linux' || process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'unknown'
const localFields = new Set<Field>(['rss','cpuUserUs','cpuSystemUs','cores','memoryFree','memoryTotal','uptime'])

export class LocalResources implements ResourceCollector {
  private platform:Platform
  constructor(platform:Platform=nativePlatform()) { this.platform=platform }
  capabilities():Capability[] {
    return fields.map(field=>({field,scope:this.platform,state:localFields.has(field)?'supported':'unsupported'}))
  }
  async collect() { return sampleLocal(this.platform) }
}

export function sampleLocal(platform:Platform = nativePlatform()) {
  const values:Projection = {}
  const read = (key:Field, get:()=>number) => {
    try { values[key] = get() } catch { values[key] = 'failed' }
  }
  read('rss',()=>process.memoryUsage.rss())
  try {
    const cpu = process.cpuUsage()
    values.cpuUserUs = cpu.user
    values.cpuSystemUs = cpu.system
  } catch { values.cpuUserUs = values.cpuSystemUs = 'failed' }
  read('cores',availableParallelism)
  read('memoryTotal',totalmem)
  read('memoryFree',freemem)
  read('uptime',uptime)
  const result=capabilities(platform,values)
  // Local probes never open cgroup files, even on native Linux.
  result.cgroupLimit={state:'unsupported'}
  return result
}

export type ProcessRef = {
  machine:string; boot:string; pid:number; birth:string; rss?:number
  role:'server'|'databaseWorker'|'usageWorker'|'host'|'cli'|'mcp'|'shell'|'browser'
  session?:string; exclusive?:boolean; detached?:boolean
}
const id = (s:unknown):s is string => typeof s === 'string' && /^[\w.-]{1,96}$/.test(s)
// One point-in-time projection. Workers contained in the same OS process are roles, not RSS contributors.
export function processSnapshot(refs:readonly ProcessRef[]) {
  const byKey = new Map<string,{roles:Set<ProcessRef['role']>; sessions:Set<string>; exclusive:boolean;
    detached:boolean; rss?:number; lastSession?:string}>()
  let rejected = 0
  const limit = Math.min(4096,refs.length)
  for (let i=0;i<limit;i++) {
    const ref = refs[i]
    if (!id(ref.machine) || !id(ref.boot) || !id(ref.birth) || !Number.isSafeInteger(ref.pid) || ref.pid<=0) {
      rejected++
      continue
    }
    const key = [ref.machine,ref.boot,ref.pid,ref.birth].join(':')
    let row = byKey.get(key)
    if (!row) row={roles:new Set(),sessions:new Set(),exclusive:true,detached:true}
    row.roles.add(ref.role)
    if (id(ref.session)) {
      if (ref.detached) row.lastSession = ref.session
      else row.sessions.add(ref.session)
    }
    row.detached &&= !!ref.detached
    row.exclusive &&= ref.exclusive === true && id(ref.session)
    if (valid(ref.rss)) row.rss = Math.max(row.rss ?? 0,ref.rss)
    byKey.set(key,row)
  }
  const sessions = new Map<string,number>()
  let rss:number|undefined
  let missingRss = 0
  const rows = Array.from(byKey,([key,row])=>{
    const ownership = row.sessions.size>1 ? 'shared' : row.exclusive && row.sessions.size===1 ? 'exclusive' : 'unknown'
    if (!row.detached) {
      if (row.rss === undefined) missingRss++
      else {
        rss = (rss ?? 0)+row.rss
        if (ownership==='exclusive') for (const s of row.sessions) sessions.set(s,(sessions.get(s)??0)+row.rss)
      }
    }
    return {key,...row,ownership}
  })
  return {rows,sessions,rss,missingRss,rejected,truncated:refs.length-limit}
}
