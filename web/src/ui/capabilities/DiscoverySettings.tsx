import { useEffect, useRef, useState } from 'react';
import type { CapabilityMatches, CapabilityOverview, CapabilityPreferences, CapabilitySettingsInput } from '@cosyee/shared';
import type { CapabilityClient } from '../../core/api';
import { Button } from '../kit/Button';
import { Select } from '../kit/Select';
import { TextField } from '../kit/TextField';

const permissions = [
  ['decision','allowDecision','允许决策服务判断','发送检索词和允许发现的候选元数据，失败时改用本地 BM25。'],
  ['auxiliary','allowAuxiliary','允许辅助模型生成关键词','只发送名称和简介。每个缺失或已变更的条目可产生一次独立请求。'],
  ['recent','allowRecent','允许用最近主会话模型补充','仅在辅助模型不可用时使用。独立请求，不附带聊天记录。'],
] as const;
const choices = [
  {value:'all',label:'全部能力'}, {value:'tool',label:'仅工具'}, {value:'skill',label:'仅技能'},
] as const;
function DiscoveryTest({find,disabled,remote}:{find:CapabilityClient['find'];disabled:boolean;remote:boolean}) {
  const [query,setQuery] = useState('');
  const [kind,setKind] = useState<typeof choices[number]['value']>('all');
  const [results,setResults] = useState<CapabilityMatches>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const active = useRef<AbortController|undefined>(undefined);
  useEffect(()=>()=>active.current?.abort(),[]);
  async function search() {
    if (active.current || disabled || !query.trim()) return;
    const c = active.current = new AbortController();
    setBusy(true);
    setResults(undefined);
    setError('');
    try {
      const found = await find({query:query.trim(),type:kind,limit:5},c.signal);
      if (!c.signal.aborted) setResults(found);
    } catch {
      if (!c.signal.aborted) setError('检索没有完成，请检查权限和会话是否已变化。');
    } finally {
      active.current = undefined;
      setBusy(false);
    }
  }
  return <section className="cap-stack">
    <strong>试搜可发现的能力</strong>
    <form className="cap-row cap-query" onSubmit={e=>{e.preventDefault();void search()}}>
      <TextField className="cap-grow" value={query} aria-label="自然语言检索" type="search" maxLength={1024}
        placeholder="例如，查找邮件里的采购合同并整理成表格" disabled={disabled||busy}
        onChange={e=>{setQuery(e.target.value);setResults(undefined)}} />
      <Select value={kind} options={choices} aria-label="试搜类型" disabled={disabled||busy}
        onValueChange={value=>{setKind(value);setResults(undefined)}}/>
      {busy ? <Button type="button" onClick={()=>active.current?.abort()}>取消检索</Button>
        : <Button type="submit" disabled={disabled || !query.trim()}>试搜</Button>}
    </form>
    <span className="cap-muted">{disabled?'请先保存或撤销上方修改。':remote?'按已授权的决策配置检索，可能产生费用。':'仅在本地检索。'}试搜不会调用工具或加载正文。</span>
    {error && <div role="alert">{error}</div>}
    {results && <>
      <div role="status">{results.method==='decision'?'决策服务':'本地 BM25'} · {results.hits.length} 项命中</div>
      {results.fallback && <span className="cap-muted">{results.fallback==='private'
        ? '检索词或候选资料不适合外发，本次仅在本地检索。'
        : '决策服务未返回可用判断，已改用本地检索。'}</span>}
      {results.hits.map(hit=><div className="cap-hit" key={hit.id}>
        <strong><bdi>{hit.name}</bdi></strong> · {hit.kind==='tool'?'工具':'技能'}
        <p>{hit.description}</p><p className="cap-muted">{hit.use}</p>
      </div>)}
    </>}
  </section>;
}

export function DiscoverySettings({view,busy,save,find,onDirty}:{
  view:CapabilityOverview; busy:boolean; save:(data:CapabilitySettingsInput)=>Promise<boolean>;
  find:CapabilityClient['find'];onDirty:(flag:boolean)=>void;
}) {
  const {settings,revision,consentVersion,summary,destinations} = view;
  const [draft,setDraft]=useState<CapabilityPreferences>(settings);
  const [budget,setBudget]=useState(String(settings.summaryBudget));
  const valid=/^\d{1,4}$/.test(budget) && Number(budget)<=4096;
  function differs(value:CapabilityPreferences,n:string) {
    return n!==String(settings.summaryBudget) || permissions.some(([,key])=>value[key]!==settings[key]);
  }
  function change(value:CapabilityPreferences,n=budget) {
    setDraft(value);
    setBudget(n);
    onDirty(differs(value,n));
  }
  const dirty = differs(draft,budget);
  return <div className="cap-stack cap-section">
    <section className="cap-stack">
      <div className="cap-row">
        <strong className="cap-grow">常驻发现摘要</strong>
        <label className="cap-row">预算
          <TextField className="cap-budget" type="number" min={0} max={4096} step={1} value={budget}
            aria-label="摘要预算" invalid={!valid} disabled={busy} onChange={e=>change(draft,e.target.value)}/> Token
        </label>
      </div>
      <p className="cap-description">{summary.text || '当前没有常驻摘要'}</p>
      <span className="cap-muted">{summary.measuredTokens==null?'估算 '+summary.estimatedTokens+' Token，未实测':'实测 '+summary.measuredTokens+' Token'}。
        {valid?'预算仅约束摘要，超额时合并类别，强制规则仍保留。':'请输入 0 至 4096 的整数。'}</span>
    </section>
    <section className="cap-stack">
      <strong>外发与费用授权</strong>
      <p className="cap-muted">只对当前项目、引擎和账号生效。服务、模型或账号变化后需重新授权。勾选并保存即允许发送下列数据并承担对应费用。关键词生成会按条目请求，首次可能涉及多项。</p>
      {permissions.map(([target,key,title,explain])=><div className="cap-permission" key={key}>
        <label className="ui-checkbox">
          <input type="checkbox" className="ui-checkbox__input" checked={draft[key]} disabled={busy||!destinations[target]}
            onChange={e=>change({...draft,[key]:e.target.checked})} />
          <span className="ui-checkbox__box" aria-hidden="true"/>{title}
        </label>
        <p className="cap-muted">{destinations[target]??(key==='allowDecision'?'未配置可用的决策服务':'暂无可确认账号与模型的一次性路线')}</p>
        {destinations[target] && <p>{explain}</p>}
      </div>)}
      <div className="cap-row">
        <Button variant="primary" disabled={busy || !valid || !dirty} onClick={async()=>{
          if(await save({...draft,summaryBudget:Number(budget),revision,consentVersion})) onDirty(false);
        }}>保存发现设置</Button>
        {dirty && <Button variant="ghost" disabled={busy} onClick={()=>change(settings,String(settings.summaryBudget))}>撤销修改</Button>}
      </div>
    </section>
    <DiscoveryTest find={find} disabled={busy||dirty} remote={settings.allowDecision}/>
  </div>;
}
