import { fields } from './resources.ts'

type Summary = {node:string; epoch:number; seq:number; at:number; health:'ok'|'degraded'|'critical'|'unknown'; capabilities:readonly string[]}
type Entry = Summary & {received:number; offline:boolean; missing:number}
const allowed = new Set<string>(fields)
const ordinal = (n:number)=>Number.isSafeInteger(n) && n>0

// Simulated transport only. Epoch is a monotonically increasing instance generation.
export class PeerCache {
  private entries = new Map<string,Entry>()
  private authorize:(node:string)=>boolean
  constructor(authorize:(node:string)=>boolean) { this.authorize=authorize }
  private permitted(node:string) {
    try { return typeof node==='string' && /^[\w.-]{1,64}$/.test(node) && this.authorize(node)===true }
    catch { return false }
  }
  receive(packet:Summary, now:number) {
    const {node,epoch,seq,at,health,capabilities} = packet
    if (!this.permitted(node)) return 'denied'
    if (!ordinal(epoch) || !ordinal(seq) || !Number.isFinite(at) || at<0 || !Number.isFinite(now) || now<0 ||
      !['ok','degraded','critical','unknown'].includes(health) || !Array.isArray(capabilities) || capabilities.length>32) return 'invalid'
    const prev=this.entries.get(node)
    if (!prev && this.entries.size>=512) return 'full'
    if (prev && (epoch<prev.epoch || (epoch===prev.epoch && seq<=prev.seq))) return 'duplicate'
    if (prev && now<prev.received) return 'invalid'
    const same = prev?.epoch===epoch ? prev : undefined
    const gap = seq-(same?.seq ?? 0)-1
    this.entries.set(node,{node,epoch,seq,at,health,capabilities:capabilities.filter(c=>allowed.has(c)),
      received:now,offline:false,missing:(same?.missing ?? 0)+gap})
    return gap ? 'gap' : 'accepted'
  }
  disconnect(node:string) {
    const entry = this.entries.get(node)
    if (entry && this.permitted(node)) entry.offline=true
  }
  read(node:string,now:number) {
    if (!this.permitted(node)) return
    const entry=this.entries.get(node)
    if (!entry) return
    // Freshness depends exclusively on the receiver clock, not the remote timestamp.
    const age=now-entry.received
    const state=entry.offline ? 'offline' : !Number.isFinite(age) || age<0 || age>=90000 ? 'expired' : 'online'
    return {...entry,state,health:state==='online'?entry.health:'unknown',capabilities:[...entry.capabilities]}
  }
}
