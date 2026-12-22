import assert from 'node:assert/strict'
import {join} from 'node:path'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,commit,day} from './ledger.ts'
import {Queries} from './query.ts'
import {createUsagePort} from './view.ts'
import {canonical} from './v1.ts'
import {Denied} from '../../../web/src/usageService/port.ts'
const hot=new Store(new Metrics()),summary=new Store(new Metrics())
await hot.open(join(process.cwd(),'hot.db'),1);await summary.open(join(process.cwd(),'summary.db'),1)
const ledger=new Ledger({hot,summary,cold:async()=>{throw Error('unexpected')}},()=>{throw Error('unexpected')},{enabled:false})
const until=Math.floor(Date.now()/day)+1,signal=new AbortController().signal
let denied=false,checks=0,scans=0
const access=async()=>({revision:'stable',monitor:true,export:false,scope:()=>true,allows:x=>{checks++;return !denied||x.session!=='s0'}})
const q=new Queries(ledger,access),port=createUsagePort(ledger,access),req={filter:{machine:'m',account:'a',days:180},page:1}
async function measure(name,n,fn){
 const start=performance.now(),before=process.memoryUsage(),cpu=process.cpuUsage();checks=scans=0
 const value=await fn();const elapsed=performance.now()-start,after=process.memoryUsage()
 console.log(JSON.stringify({name,n,elapsed,checks,scans,cpu:process.cpuUsage(cpu),before,after}));return value
}
try{
 await ledger.start()
 const original=summary.read.bind(summary)
 summary.read=(...args)=>{scans++;return original(...args)}
 let pos=0
 for(const n of [1000,5000,20000]){
  while(pos<n){
   const keys=[]
   while(keys.length<500&&pos<n){const i=pos++;keys.push(canonical({machine:'m',account:'a',node:'n',engine:'pi',accountType:'pi',session:`s${i%5000}`,task:`t${i%5000}`,model:'atlas',purpose:'chat',status:'success',grain:'request',day:until-100-Math.floor(i/5000)}))}
   await commit(summary,[{sql:`INSERT INTO totals SELECT value,'count',1 FROM json_each(?)`,params:[JSON.stringify(keys)]},{sql:'UPDATE aggregateWatermark SET seq=seq+1'}])
  }
  const total=await measure('summary',n,()=>q.summary({}));assert.equal(total.total.count,String(n));assert.equal(checks,2*n)
  const page=await measure('ui-history',n,()=>port.query(req,signal));assert.equal(page.totals.requests,n)
  const bound={...req,snapshot:page.snapshot}
  await measure('ui-recheck',n,()=>port.query(bound,signal));assert.equal(checks,n)
  denied=true;await assert.rejects(port.query(bound,signal),Denied);denied=false
 }
 console.log('synthetic historical count-only buckets, 5000 distinct sessions; same-revision history revocation passed')
}finally{await ledger.stop();await hot.close();await summary.close()}
