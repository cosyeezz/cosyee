import {test} from 'vitest'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {Store,Metrics} from '../storage/v1/index.ts'
import {Ledger,commit,day} from './ledger.ts'
import {Queries} from './query.ts'
import {createUsagePort} from './view.ts'
import {canonical} from './v1.ts'
import {Denied} from '../../../web/src/usageService/port.ts'
import {usageDirectory} from './directory.fixture.ts'

test('历史桶计数、授权复核和同版本撤权', async ({onTestFinished}) => {
  const root = usageDirectory(onTestFinished)
  const hot=new Store(new Metrics()),summary=new Store(new Metrics())
  await hot.open(join(root,'hot.db'),1);await summary.open(join(root,'summary.db'),1)
  const ledger=new Ledger({hot,summary,cold:async()=>{throw Error('unexpected')}},()=>{throw Error('unexpected')},{enabled:false})
  const until=Math.floor(Date.now()/day)+1,signal=new AbortController().signal
  let denied=false,checks=0
  const access=async()=>({revision:'stable',monitor:true,export:false,scope:()=>true,allows:(x:any)=>{checks++;return !denied||x.session!=='s0'}})
  const q=new Queries(ledger,access),port=createUsagePort(ledger,access),req={filter:{machine:'m',account:'a',days:180 as const},page:1}
  try{
   await ledger.start()
   let pos=0
   for(const n of [10,501]){
    while(pos<n){
     const keys=[]
     while(keys.length<500&&pos<n){const i=pos++;keys.push(canonical({machine:'m',account:'a',node:'n',engine:'pi',accountType:'pi',session:`s${i%5000}`,task:`t${i%5000}`,model:'atlas',purpose:'chat',status:'success' as const,grain:'request' as const,day:until-100-Math.floor(i/5000)}))}
     await commit(summary,[{sql:`INSERT INTO totals SELECT value,'count',1 FROM json_each(?)`,params:[JSON.stringify(keys)]},{sql:'UPDATE aggregateWatermark SET seq=seq+1'}])
    }
    checks=0
    const total=await q.summary({});assert.equal(total.total.count,String(n));assert.equal(checks,2*n)
    const page=await port.query(req,signal);assert.equal(page.totals.requests,n)
    const bound={...req,snapshot:page.snapshot}
    checks=0
    await port.query(bound,signal);assert.equal(checks,n)
    denied=true;await assert.rejects(port.query(bound,signal),Denied);denied=false
   }

  }finally{await ledger.stop();await hot.close();await summary.close()}
}, 30000)
