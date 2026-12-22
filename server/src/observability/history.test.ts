import fs from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import type { Observation } from '../../../shared/src/observability/v1/index.ts'
import { accumulate, type Aggregate } from './aggregate.ts'
import { Retention } from './retention.ts'
import { createAlerts } from './alerts.ts'
import { createDiagnostics } from './diagnostics.ts'
import { base, boot, day, execute, hour, inspect, minute, temporary } from './history.fixture.ts'

const dirs:string[]=[]
function place(){const at=temporary();dirs.push(at.dir);return at.file}
afterEach(()=>{for(const dir of dirs.splice(0))fs.rmSync(dir,{recursive:true,force:true})})

describe('写入与重启',()=>{
  it('三级汇总跨重启合并，不重不漏，10 秒级不落盘',()=>{
    const file=place()
    const a=boot(file,base)
    a.record(base+1000,10);a.history.flush(base+10_000)
    a.record(base+11_000,30);a.history.flush(base+20_000)
    a.history.close(base+21_000)
    const b=boot(file,base+30_000)
    b.record(base+31_000,600);b.record(base+minute+1,20)
    // 未写入的也能查到，且查询本身不写盘。
    const now=base+minute+2
    const before=inspect(file,'SELECT sum(count) n FROM buckets WHERE width=60000')[0].n
    const view=b.history.query('hour','experience.gap',now)
    expect(view.slots!.filter(s=>s.state==='data')).toMatchObject([{start:base,n:3,max:600},{start:base+minute,n:1,max:20}])
    expect(inspect(file,'SELECT sum(count) n FROM buckets WHERE width=60000')[0].n).toBe(before)
    b.history.close(now)
    expect(inspect(file,'SELECT width,sum(count) n,sum(sum) s FROM buckets GROUP BY width ORDER BY width'))
      .toEqual([{width:minute,n:4,s:660},{width:hour,n:4,s:660},{width:day,n:4,s:660}])
    const c=boot(file,now+1000)
    for(const [range,width] of [['day',hour],['week',hour],['quarter',day],['year',day]] as const){
      const {slots,widthMs}=c.history.query(range,'experience.gap',now+1000)
      expect(widthMs).toBe(width)
      expect(slots!.reduce((n,s)=>n+(s.n??0),0)).toBe(4)
    }
    expect(c.history.query('hour',undefined,now+1000)).toMatchObject({names:['experience.gap'],slots:undefined})
    c.history.close(now+2000)
  })
  it('计数事件有趋势；标签合并成一条线；不落编号和代次',()=>{
    const file=place(),{history}=boot(file,base)
    const memory=new Retention({},history.add)
    for(const [visibility,value] of [['visible',5],['hidden',900]] as const)
      memory.append([{kind:'metric',name:'experience.gap',at:base,value,labels:{visibility},ids:{sessionId:'secret-session'}}],base)
    memory.append([{kind:'event',name:'runtime.accept',at:base,status:'accepted',ids:{generationId:'secret-generation'}},
      {kind:'event',name:'cli.output',at:base,status:'ok',ids:{referenceId:'secret-reference'}}],base)
    history.close(base+1)
    expect(fs.readFileSync(file).includes('secret-')).toBe(false)
    expect(inspect(file,'SELECT name,labels FROM series ORDER BY name,labels')).toEqual([
      {name:'experience.gap',labels:'{"visibility":"hidden"}'},{name:'experience.gap',labels:'{"visibility":"visible"}'},{name:'runtime.accept',labels:''}])
    const next=boot(file,base+2)
    expect(next.history.query('hour','experience.gap',base+3).slots!.at(-1)).toMatchObject({n:2,max:900})
    expect(next.history.query('hour','runtime.accept',base+3).slots!.at(-1)).toMatchObject({n:1})
    next.history.close(base+4)
  })
  it('四级窗口互不串数，与逐条累加一致',()=>{
    const file=place(),{history}=boot(file,base),stored=new Retention({},history.add),plain=new Retention({})
    const expected=new Map<string,Aggregate>(),now=base+2*hour
    const names=['experience.gap','storage.rejected'] as const
    // 每批跨多个 10 秒格、乱序、带标签和代次；中途落盘一次。
    for(let batch=0;batch<40;batch++){
      const records=Array.from({length:50},(_,i):Observation=>{
        const n=batch*50+i,name=names[n%2]!,at=base+(n*7919%7200)*1000
        const r:Observation={kind:'metric',name,at,value:n*31%900}
        if(n%3===0 && name==='experience.gap')r.labels={visibility:n%6?'visible':'hidden'}
        if(name==='storage.rejected')r.ids={generationId:`g${n%4}`}
        for(const width of [10_000,minute,hour,day]){
          const key=[width,Math.floor(at/width)*width,name,r.labels?JSON.stringify(r.labels):''].join('|')
          expected.set(key,accumulate(expected.get(key),r))
        }
        return r
      })
      stored.append(structuredClone(records),now);plain.append(records,now)
      if(batch===20)history.flush(now)
    }
    const totals=(memory:Retention)=>{
      const sums:Record<number,[number,number]>={}
      for(let cursor:number|null=0;cursor!==null;){
        const page=memory.snapshot({view:'windows',cursor},now)
        for(const w of page.windows){const s=sums[w.windowMs]??=[0,0];s[0]+=w.count;s[1]+=w.sum}
        cursor=page.nextCursor
      }
      return sums
    }
    const all=[2000,[...expected].filter(([k])=>k.startsWith(`${day}|`)).reduce((s,[,a])=>s+a.sum,0)]
    expect(totals(plain)).toEqual({10000:all,[minute]:all,[hour]:all,[day]:all})
    // 分钟级以上只由监控库保存。
    expect(totals(stored)).toEqual({10000:all})
    history.close(now)
    const rows=inspect(file,'SELECT b.*,s.name,s.labels FROM buckets b JOIN series s ON s.id=b.series')
    expect(rows).toHaveLength([...expected.keys()].filter(k=>!k.startsWith('10000|')).length)
    for(const row of rows){
      const a=expected.get([row.width,row.start,row.name,row.labels].join('|'))!
      const counts=a.counts.flatMap((n,i)=>n?[i,n]:[])
      expect(row).toMatchObject({count:a.count,sum:a.sum,min:a.min,max:a.max,success:a.success,failed:a.failed,first_at:a.firstAt,last_at:a.at,counts:JSON.stringify(counts)})
    }
  })
  it('没有新样本时只更新存活时间',()=>{
    const file=place(),{history}=boot(file,base)
    history.beat(base+10_000);history.flush(base+10_000)
    expect(inspect(file,'SELECT * FROM runs')).toEqual([{started:base,seen:base+10_000,ended:null,clean:null}])
    expect(inspect(file,'SELECT count(*) n FROM buckets')).toEqual([{n:0}])
    history.close(base+11_000)
  })
})

describe('启停',()=>{
  it('区分有数据、运行但没有数据、服务停止和没有记录',()=>{
    const file=place()
    const a=boot(file,base)
    a.record(base+1000,1);a.history.close(base+3*minute-1)
    const b=boot(file,base+5*minute)
    b.history.beat(base+6*minute+500);b.history.flush(base+6*minute+1000)
    // 不关闭，模拟强制结束。
    const now=base+10*minute+500,c=boot(file,base+10*minute)
    const view=c.history.query('hour','experience.gap',now)
    const state=(at:number)=>view.slots!.find(s=>s.start===base+at*minute)!.state
    expect([-1,0,1,2,3,4,5,6,7,9,10].map(state)).toEqual(['unrecorded','data','empty','empty','stopped','stopped','empty','empty','stopped','stopped','empty'])
    expect(view.runs).toEqual([
      {startedAt:base,seenAt:base+3*minute-1,endedAt:base+3*minute-1,clean:true,current:false},
      {startedAt:base+5*minute,seenAt:base+6*minute+500,endedAt:base+6*minute+500,clean:false,current:false},
      {startedAt:base+10*minute,seenAt:base+10*minute,endedAt:undefined,clean:undefined,current:true}])
    expect(view.stops).toEqual({clean:1,unclean:1,starts:3})
    b.history.close(now);c.history.close(now)
  })
  it('聚合线程重启沿用同一次运行',()=>{
    const file=place(),a=boot(file,base)
    a.record(base,1);a.history.flush(base+1)
    const again=boot(file,base)
    again.record(base+2,1);again.history.close(base+10)
    expect(inspect(file,'SELECT started,clean FROM runs')).toEqual([{started:base,clean:1}])
    expect(inspect(file,'SELECT count FROM buckets WHERE width=60000')).toEqual([{count:2}])
    a.history.close(base+11)
  })
})

describe('异常',()=>{
  it('确认、静音、恢复和编号跨重启保留，旧异常没有现场明细',()=>{
    const file=place(),a=boot(file,base),alerts=createAlerts()
    alerts.raise('cli','severe',base,3);alerts.raise('disk','urgent',base,1,2)
    alerts.ack('D1');alerts.mute('D1',base,'hour')
    a.history.flush(base+1,alerts.snapshot().alerts)
    alerts.raise('cli','severe',base+5,4)
    a.history.close(base+10,alerts.snapshot().alerts)

    const b=boot(file,base+minute),restored=b.history.restore(base+minute)
    expect(restored).toMatchObject({seq:2,rows:[{id:'D1',acknowledged:true,silentUntil:base+hour,occurrences:2,value:4},{id:'D2',persistent:true,baseline:2}]})
    const next=createAlerts('local',undefined,restored)
    expect(next.raise('cli','severe',base+minute,5)).toMatchObject({id:'D1',occurrences:3,acknowledged:true})
    expect(next.raise('queue','warning',base+minute,300)).toMatchObject({id:'D3'})
    expect(b.history.query('hour',undefined,base+minute,next.snapshot().alerts).alerts.map(x=>x.id)).toEqual(['D3','D2','D1'])
    const d=createDiagnostics({restored})
    expect(d.readEvidence('D1',base+minute)).toEqual({truncated:true,collecting:false,rows:[]})
    expect(()=>d.readEvidence('D9',base+minute)).toThrow('expired')
    b.history.close(base+minute+1,next.snapshot().alerts)
    expect(inspect(file,'SELECT id,occurrences FROM alerts')).toEqual([{id:1,occurrences:3},{id:2,occurrences:1},{id:3,occurrences:1}])
  })
  it('启动时库被占用，之后恢复写入不覆盖旧异常',()=>{
    const file=place(),a=boot(file,base),alerts=createAlerts()
    alerts.raise('cli','severe',base,3);a.history.close(base+1,alerts.snapshot().alerts)
    const parked=file+'.parked'
    fs.renameSync(file,parked);fs.mkdirSync(file)
    const b=boot(file,base+minute),restored=b.history.restore(base+minute)
    expect(b.history.status()).toMatchObject({state:'degraded',reason:'open'})
    const next=createAlerts('local',undefined,restored)
    next.raise('cli','severe',base+minute,9)
    fs.rmdirSync(file);fs.renameSync(parked,file)
    b.history.flush(base+3*minute,next.snapshot().alerts)
    expect(b.history.status()).toMatchObject({state:'healthy'})
    expect(inspect(file,'SELECT value FROM alerts ORDER BY id')).toEqual([{value:3},{value:9}])
    b.history.close(base+3*minute+1,next.snapshot().alerts)
    const both=boot(file,base+hour).history
    const merged=createAlerts('local',undefined,both.restore(base+hour))
    expect(merged.snapshot().alerts.filter(x=>x.recoveredAt===undefined)).toHaveLength(1)
    both.close(base+hour)
  })
})

describe('故障',()=>{
  it('打不开时只用内存，恢复后补写积压',()=>{
    const file=place()
    fs.mkdirSync(file,{recursive:true})
    const {history,record}=boot(file,base)
    record(base,7);history.flush(base+1)
    expect(history.status()).toMatchObject({state:'degraded',reason:'open',lost:0})
    expect(history.query('hour','experience.gap',base+2).slots!.at(-1)).toMatchObject({state:'data',n:1})
    fs.rmdirSync(file)
    history.flush(base+10_000)
    expect(history.status().state).toBe('degraded')
    history.flush(base+minute+2)
    expect(history.status()).toMatchObject({state:'healthy',lastWriteAt:base+minute+2})
    expect(inspect(file,'SELECT count FROM buckets WHERE width=60000')).toEqual([{count:1}])
    history.close(base+minute+3)
  })
  it('真实写满：标明原因，旧数据仍可看，积压有上限并计数，清理后恢复',()=>{
    const file=place(),limit=400*1024,{history,record}=boot(file,base,{diskBytes:limit})
    history.flush(base)
    let at=base
    while(history.status().state==='healthy' && at<base+6*day){
      // 一分钟内塞满，来不及清理。
      for(let i=0;i<4000;i++)record(at+=minute,i%50)
      history.flush(base+1)
    }
    expect(history.status()).toMatchObject({state:'degraded',reason:'full'})
    expect(fs.statSync(file).size).toBeLessThanOrEqual(limit)
    for(let i=0;i<9000;i++)record(at+=minute,1)
    expect(history.status().lost).toBeGreaterThan(0)
    history.close(at)
  })
  it('磁盘剩余不足时停写，已有历史仍可查，空间恢复后继续',()=>{
    const file=place()
    let free=2**40
    const {history,record}=boot(file,base,{freeBytes:()=>free})
    record(base,1);history.flush(base+1)
    free=1;record(base+2,1);history.flush(base+10_000)
    expect(history.status()).toMatchObject({state:'degraded',reason:'full'})
    expect(inspect(file,'SELECT count FROM buckets WHERE width=60000')).toEqual([{count:1}])
    expect(history.query('hour','experience.gap',base+3).slots!.at(-1)).toMatchObject({n:2})
    free=2**40;history.flush(base+2*minute)
    expect(history.status().state).toBe('healthy')
    history.close(base+2*minute+1)
    expect(inspect(file,'SELECT count FROM buckets WHERE width=60000')).toEqual([{count:2}])
  })
  it('文件损坏：改名留存、换新库继续；已有留存时不覆盖',()=>{
    const file=place(),a=boot(file,base)
    a.record(base,1);a.history.close(base+1)
    fs.writeFileSync(file,'not a database, but long enough to be read as one'.repeat(200))
    const broken=fs.readFileSync(file)
    const b=boot(file,base+10)
    b.record(base+11,1);b.history.flush(base+12)
    expect(b.history.status()).toMatchObject({state:'healthy',recovered:true})
    expect(fs.readFileSync(file+'.corrupt').equals(broken)).toBe(true)
    b.history.close(base+13)
    expect(inspect(file,'SELECT count FROM buckets WHERE width=60000')).toEqual([{count:1}])

    fs.writeFileSync(file,broken)
    const c=boot(file,base+20)
    c.record(base+21,1);c.history.flush(base+22)
    expect(c.history.status()).toMatchObject({state:'degraded',reason:'corrupt',recovered:true})
    expect(c.history.query('hour','experience.gap',base+23).slots!.at(-1)).toMatchObject({n:1})
    c.history.close(base+24)
    expect(fs.readFileSync(file).equals(broken)).toBe(true)
  })
  it('只有正常保存时才给出丢失窗口；打开即有占用',()=>{
    const file=place()
    let free=2**40
    const a=boot(file,base,{freeBytes:()=>free})
    a.record(base,1);a.history.flush(base+1)
    expect(a.history.status().windowMs).toBe(11_000)
    free=1;a.history.flush(base+2)
    expect(a.history.status().reason).toBe('full')
    expect(a.history.status().windowMs).toBeUndefined()
    a.history.close(base+3)
    const b=boot(file,base+10)
    b.history.restore(base+10)
    expect(b.history.status().bytes).toBeGreaterThan(0)
    b.history.close(base+11)
  })
  it.each(['[','null','[0,5]','[99,1]'])('坏格子 %s 只影响读它的查询，写入时以新数据覆盖并计入丢失',counts=>{
    const file=place(),a=boot(file,base)
    for(let i=0;i<3;i++)a.record(base+i,1)
    a.history.close(base+3)
    execute(file,`UPDATE buckets SET counts='${counts}' WHERE width=60000`)
    const b=boot(file,base+10)
    for(let at=base+10;at<base+2*minute;at+=5000)expect(()=>b.history.query('hour','experience.gap',at)).toThrow()
    expect(b.history.status().state).toBe('healthy')
    b.record(base+20,7);b.record(base+20,9,'experience.firstBody')
    b.history.flush(base+2*minute)
    expect(b.history.status()).toMatchObject({state:'healthy',lost:3})
    expect(inspect(file,`SELECT width,count,name FROM buckets JOIN series ON id=series WHERE width<86400000 ORDER BY width,name`)).toEqual([
      {width:minute,count:1,name:'experience.firstBody'},{width:minute,count:1,name:'experience.gap'},
      {width:hour,count:1,name:'experience.firstBody'},{width:hour,count:4,name:'experience.gap'}])
    expect(b.history.query('hour','experience.gap',base+2*minute).slots!.find(s=>s.start===base)).toMatchObject({n:1,max:7})
    b.history.close(base+2*minute+1)
  })
  it('异常表内容坏时照常启动和写入',()=>{
    const file=place(),a=boot(file,base)
    a.history.close(base+1)
    execute(file,"INSERT INTO alerts(id,rule,level,at,updated,occurrences) VALUES(1,'cli','severe',9223372036854775807,1,1)")
    const b=boot(file,base+2)
    expect(b.history.restore(base+2)).toEqual({rows:[],seq:Math.floor((base+2)/1000)})
    b.record(base+3,1);b.history.flush(base+4)
    expect(b.history.status().state).toBe('healthy')
    b.history.close(base+5)
  })
  it('降级期间反复查询失败不推迟恢复写入',()=>{
    const file=place()
    let free=2**40
    const {history,record}=boot(file,base,{freeBytes:()=>free})
    record(base,1);history.flush(base+1)
    free=1;history.flush(base+2)
    execute(file,'DROP TABLE removed')
    for(let at=base+5000;at<=base+minute;at+=5000)history.query('hour',undefined,at)
    free=2**40;history.flush(base+minute+2)
    expect(history.status().state).toBe('healthy')
    history.close(base+minute+3)
  })
  it('线程重启不让最后在线时间倒退',()=>{
    const file=place(),a=boot(file,base),b=boot(file,base)
    a.history.beat(base+5*minute);a.history.flush(base+5*minute)
    b.history.flush(base+5*minute+1)
    expect(inspect(file,'SELECT seen FROM runs')).toEqual([{seen:base+5*minute}])
    a.history.close(base+6*minute);b.history.close(base+6*minute)
  })
  it('意外中断后检查到页损坏，换新库',()=>{
    const file=place(),a=boot(file,base)
    for(let i=0;i<3000;i++)a.record(base+i*minute,i)
    a.history.flush(base+3000*minute)
    a.history.close(base+3000*minute)
    execute(file,'UPDATE runs SET ended=NULL,clean=NULL')
    const bytes=fs.readFileSync(file)
    bytes.fill(0xa5,20*4096,40*4096);fs.writeFileSync(file,bytes)
    const b=boot(file,base+4000*minute)
    b.history.flush(base+4000*minute)
    expect(b.history.status()).toMatchObject({state:'healthy',recovered:true})
    b.history.close(base+4000*minute+1)
  })
  it('更高版本的库不写',()=>{
    const file=place(),a=boot(file,base)
    a.history.close(base+1);execute(file,'PRAGMA user_version=2')
    const before=fs.readFileSync(file),b=boot(file,base+2)
    b.record(base+3,1);b.history.flush(base+4);b.history.flush(base+2*minute)
    expect(b.history.status()).toMatchObject({state:'degraded',reason:'newer'})
    b.history.close(base+2*minute+1)
    expect(fs.readFileSync(file).equals(before)).toBe(true)
  })
})

describe('清理',()=>{
  it('按 7、90、365 天过期，异常和启停留 365 天',()=>{
    const file=place(),a=boot(file,base),alerts=createAlerts()
    a.record(base,1);alerts.raise('cli','severe',base,3)
    for(let i=0;i<5 && !alerts.snapshot().alerts[0].recoveredAt;i++)alerts.health('cli',base+(i+1)*300_000,true)
    a.history.close(base+1,alerts.snapshot().alerts)
    const left=(at:number)=>{
      const {history}=boot(file,at);history.flush(at);history.close(at+1)
      return [inspect(file,'SELECT width FROM buckets ORDER BY width').map(x=>x.width),
        inspect(file,'SELECT id FROM alerts').length,inspect(file,`SELECT started FROM runs WHERE started=${base}`).length]
    }
    expect(left(base+7*day-minute)).toEqual([[minute,hour,day],1,1])
    expect(left(base+7*day+minute)).toEqual([[hour,day],1,1])
    expect(left(base+90*day+hour)).toEqual([[day],1,1])
    expect(left(base+366*day)).toEqual([[],0,0])
  })
  it('超过上限先删最旧的分钟级，小时和天级保留，并如实标为已清理',()=>{
    const file=place(),limit=600*1024,{history,record}=boot(file,base,{diskBytes:limit})
    let at=base
    for(let round=0;round<20;round++){
      for(let i=0;i<1000;i++)record(at+=minute/2,i%700)
      history.flush(at)
    }
    expect(history.status().state).toBe('healthy')
    const [{first}]=inspect(file,'SELECT min(start) first FROM buckets WHERE width=60000')
    expect(first).toBeGreaterThan(base)
    expect(inspect(file,'SELECT min(start) first FROM buckets WHERE width=3600000')).toEqual([{first:base}])
    expect(inspect(file,'SELECT width,until FROM removed')).toEqual([{width:minute,until:expect.any(Number)}])
    expect(fs.statSync(file).size).toBeLessThanOrEqual(limit)
    history.close(at)
    execute(file,`REPLACE INTO removed VALUES(60000,${at});DELETE FROM buckets WHERE width=60000`)
    const next=boot(file,at+1)
    expect(next.history.query('hour','experience.gap',at+2).slots!.slice(0,-1).every(s=>s.state==='removed')).toBe(true)
    next.history.close(at+3)
  })
})
