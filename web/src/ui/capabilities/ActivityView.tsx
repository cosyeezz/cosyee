import { useEffect, useState } from 'react';
import type { CapabilityActivity, CapabilityStage } from '@cosyee/shared';
import type { CapabilityClient } from '../../core/api';
import { Button } from '../kit/Button';
import { StatusDot } from '../kit/StatusDot';

const phases:Record<CapabilityStage,string>={
  search:'发现', hit:'命中', load:'加载', waiting:'等待授权', running:'执行中',
  'cancel-requested':'已请求取消',success:'成功',denied:'已拒绝',error:'失败',timeout:'超时',cancelled:'已取消',
};
const reason:Partial<Record<NonNullable<CapabilityActivity['reason']>,string>>={
  invalid:'内容无效', stale:'版本已变化',failed:'请求失败',interrupted:'操作已中断',manual:'需要手动点名',
  plan:'计划限制',disabled:'已禁用',scope:'作用域已变化',policy:'权限限制',collision:'名称冲突',
  duplicate:'本轮已加载或正在调用',restart:'启动清单未生效',missing:'当前资源不可用',
};
const clock = (at:number) => new Date(at).toLocaleTimeString('zh-CN',{hour12:false});
function phase(event:CapabilityActivity) {
  const label=phases[event.stage];
  return event.count!=null ? label+' '+event.count+' 项' : label;
}
function group(events:CapabilityActivity[]) {
  const groups=new Map<string,CapabilityActivity[]>();
  for (const event of events) {
    const records=groups.get(event.correlation)??[];
    records.push(event);
    groups.set(event.correlation,records);
  }
  return [...groups.values()].sort((a,b)=>b[b.length-1].at-a[a.length-1].at);
}

export function ActivityList({events}:{events:CapabilityActivity[]}) {
  const [limit,setLimit]=useState(30);
  const entries=group(events);
  if (!entries.length) return <p className="cap-muted">本会话还没有可展示的操作。</p>;
  return <ol className="cap-history">
    {entries.slice(0,limit).map(rows=>{
      const first=rows[0],last=rows[rows.length-1];
      const status=last.stage;
      const tone=status==='success'?'ok':status==='error'||status==='timeout'?'danger':
        status==='denied'||status==='cancel-requested'?'warn':'muted';
      const sideEffects=rows.some(r=>r.sideEffectsPossible);
      return <li key={last.correlation}>
        <details>
          <summary>
            <span className="cap-row">
              <span className="cap-muted">{clock(first.at)}</span>
              <strong className="cap-grow">{last.name || (rows.some(r=>r.stage==='search')?'能力检索':'能力操作')}</strong>
              <span className="cap-receipt"><StatusDot tone={tone}/>{phase(last)}</span>
              <span className="cap-time">{last.elapsedMs} ms</span>
            </span>
          </summary>
          <div className="cap-trail">
            {rows.map((event,index)=><div className="cap-row" key={index}>
              <span className="cap-grow">{phase(event)}{event.reason && reason[event.reason] && ' · '+reason[event.reason]}</span>
              <span className="cap-muted">+{event.elapsedMs} ms</span>
            </div>)}
            <div className="cap-muted">关联编号 {last.correlation.slice(0,8)}</div>
          </div>
        </details>
        {(last.resultWithheld || sideEffects) && <p className="cap-warn">
          {last.resultWithheld && '已拦截返回内容。'}{sideEffects && '写入可能已经生效，取消不会自动回滚。'}
        </p>}
      </li>;
    })}
    {entries.length>limit && <li><Button onClick={()=>setLimit(n=>n+30)}>显示更多记录</Button></li>}
  </ol>;
}

export function ActivityView({initial,load}:{initial:CapabilityActivity[];load:CapabilityClient['events']}) {
  const [events,setEvents]=useState(initial);
  const [error,setError]=useState(false);
  const [refresh,setRefresh]=useState(0);
  useEffect(()=>{
    const c=new AbortController();
    let timer:number|undefined;
    let loading=false;
    const poll=async(first=false)=>{
      if (loading || c.signal.aborted) return;
      window.clearTimeout(timer);
      if (first || !document.hidden) {
        loading=true;
        try {
          const current=await load(c.signal);
          if (c.signal.aborted) return;
          setEvents(current);
          setError(false);
        } catch {
          if (!c.signal.aborted) setError(true);
          return;
        } finally {loading=false}
      }
      if (!c.signal.aborted && !document.hidden) timer=window.setTimeout(()=>void poll(),3000);
    };
    const resume=()=>{if (!document.hidden) void poll()};
    // An explicit visit must read once, including background desktop tabs. Auto
    // polling sleeps while hidden and rechecks as soon as the same page is shown.
    document.addEventListener('visibilitychange',resume);
    void poll(true);
    return ()=>{c.abort();window.clearTimeout(timer);document.removeEventListener('visibilitychange',resume)};
  },[load,refresh]);
  return <div className="cap-stack">
    <p className="cap-muted">仅显示本会话能观测的阶段，耗时截至最近一次事件。未收到终态的操作会保留原状态。</p>
    {error && <div className="cap-row" role="alert">记录刷新失败
      <Button size="sm" onClick={()=>setRefresh(i=>i+1)}>重新读取</Button></div>}
    <ActivityList events={events}/>
  </div>;
}
