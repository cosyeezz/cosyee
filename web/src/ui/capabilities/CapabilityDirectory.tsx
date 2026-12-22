import { useMemo, useState } from 'react';
import type { CapabilityEdit, CapabilityItem, CapabilityLimit, CapabilityMode, CapabilityOverview } from '@cosyee/shared';
import { Button } from '../kit/Button';
import { TextField } from '../kit/TextField';
import { Select } from '../kit/Select';
import { StatusDot } from '../kit/StatusDot';

const categoryNames = new Map(Object.entries({
  ask:'提问', plan:'规划', shell:'终端', edit:'编辑', read:'读取', web:'网页', agent:'代理', task:'任务', other:'其它',
}));
const categoryName = (value:string) => categoryNames.get(value) ?? value;
const kinds = { tool:'工具', skill:'技能' };
const sources = { host:'宿主', builtin:'内置', shared:'共享目录', native:'CLI 原生', mcp:'外部 MCP' };
const ranges = { global:'全局', project:'本项目', builtin:'内置', session:'本会话' };
const routes = { native:'原生注册', sdk:'SDK MCP', host:'宿主接口', document:'技能文档', unmanaged:'驱动自管' };
const permission = { read:'读取', write:'写入', control:'控制' };
const modes: Record<CapabilityMode,string> = { resident:'常驻', deferred:'按需', manual:'仅手动', disabled:'禁用' };
const restrictions: Record<CapabilityLimit,string> = {
  disabled:'已禁用', manual:'只接受用户明确点名', plan:'计划模式不允许写入', scope:'作用域已变化',
  policy:'被上层策略限制', missing:'当前环境缺少资源', uncontrolled:'驱动自管，仅供查看',
  restart:'启动清单尚未生效', unconfirmed:'尚无完整回执', collision:'名称冲突，暂不提供',
};
const generated = { manual:'手动覆盖', auxiliary:'辅助模型', recent:'最近主会话模型', local:'本地规则', none:'未生成' };
const states: Record<string,[string,(item:CapabilityItem)=>boolean]> = {
  enabled:['策略允许', i=>i.facts.route!=='unmanaged' && i.facts.allowed],
  restricted:['受限或禁用', i=>i.facts.route!=='unmanaged' && !i.facts.allowed],
  indexed:['可发现',i=>i.facts.searchable],
  registered:['已注册',i=>i.facts.registered === true],
  visible:['报告可见',i=>i.facts.visible === true],
  used:['可调用',i=>i.facts.callable === true],
  blocked:['不可调用',i=>i.facts.callable === false],
  unknown:['可见性未知',i=>i.facts.visible === null],
  stale:['已停用仍有回执',i=>i.facts.callable === false && !!(i.facts.visible || i.facts.registered)],
  unmanaged:['仅报告',i=>i.facts.route==='unmanaged'],
};
const perPage = 24;
const filteredModes = {...modes, external:'驱动自管'};
function availableMode(item:CapabilityItem) {
  return item.facts.route === 'unmanaged' ? 'external' as const : item.mode;
}
function Receipt({value, label}:{value:boolean|null;label:string}) {
  const answer = value == null ? '未知' : value ? '是' : '否';
  return <span className="cap-receipt" role="img" aria-label={label+' '+answer}>
    <StatusDot tone={value ? 'ok' : 'muted'} /><span className="cap-compact">{label} </span>{answer}
  </span>;
}
type Commit = (change:CapabilityEdit) => Promise<boolean>;
function Editor({item,revision,busy,save,close,onDirty}:{
  item:CapabilityItem; revision:string; busy:boolean; save:Commit; close:()=>void; onDirty:(flag:boolean)=>void;
}) {
  const {kind,name,id,keywords,keywordSource,mode,locked,supportedModes:available,facts,provider} = item;
  const external = facts.route === 'unmanaged';
  const scoped = item.skillPolicy;
  const manualDefault = scoped?.manualDefault && scoped.global==='on';
  const globalLabel = scoped?.global === 'on' ? '常驻' : scoped?.global === 'off' ? '禁用' : '仅手动';
  const globalHint = scoped?.block==='global' ? '全局已禁用，需先在技能详情中调整全局设置。'
    : manualDefault ? (scoped.block ? '全局开关为开，当前受限' : '全局开关为开，共享技能默认仅手动')
    : '全局设置为'+globalLabel;
  const initial = keywords.join('、');
  const [draft,setDraft] = useState(initial);
  const changed = draft !== initial;
  const parts = draft.split(/[、,，;；\n]+/gu).map(x=>x.trim()).filter(Boolean);
  const valid = parts.length>0 && parts.length<=12 && parts.every(w=>w.length<=40);
  const change = (value:string) => {setDraft(value);onDirty(value!==initial)};
  async function apply(value:Partial<CapabilityEdit>) {
    if (await save({id,revision,...value})) onDirty(false);
  }
  const driver = facts.driver;
  const flags = [[driver.enumerate,'枚举'],[driver.register,'注册'],[driver.withdraw,'撤销'],
    [driver.activate,'动态激活'],[driver.nativeLoading,'管控原生加载'],[driver.visibility,'可见回执']] as const;
  return <section className="cap-editor" aria-label={'管理 '+name}>
    <div className="cap-row">
      <strong className="cap-grow"><bdi>{name}</bdi></strong>
      <Button size="sm" variant="ghost" onClick={close} disabled={busy}>{changed?'放弃编辑':'收起'}</Button>
    </div>
    {!!item.description && <p className="cap-description">{item.description}</p>}
    <div className="cap-row cap-muted">
      <span>{kinds[kind]} · {categoryName(item.category)} · {sources[item.origin]}{provider && ' / '+provider} · {ranges[item.range]}</span>
      <span>{routes[facts.route]} · {external?'权限由驱动管理':permission[item.permission]+'权限'}</span>
      <span>版本 {item.version.slice(0,10)}</span>
    </div>
    <div className="cap-row">
      <span>加载策略</span>
      {external || locked || scoped?.block || !available?.length ? <strong>{filteredModes[availableMode(item)]}{locked&&!external?' · 已锁定':''}</strong> :
        <Select value={mode} onValueChange={value=>void apply({mode:value})} disabled={busy || changed}
          options={available.map(value=>({value,label:modes[value]}))} aria-label={'加载策略 '+name} />}
      {!external && <span>{facts.allowed?'策略允许':'策略限制'} · {facts.searchable?'可搜索':'不进入搜索'}</span>}
      {facts.reason && <span className="cap-muted">{restrictions[facts.reason]}</span>}
    </div>
    {scoped && <div className="cap-row cap-muted">
      <span>{globalHint}</span>
      {scoped.override ? <>
        <span>本范围已保存{modes[scoped.override]}{scoped.block && scoped.override!=='disabled' ? '，当前未生效' : ''}</span>
        <Button size="sm" disabled={busy || changed} onClick={()=>void apply({mode:null})}>
          {manualDefault ? (scoped.block ? '清除本范围覆盖' : '清除覆盖，恢复仅手动') : '恢复全局设置'}
        </Button>
      </> : !manualDefault && <span>当前跟随全局设置</span>}
    </div>}
    {mode==='manual' && !external && <p>在用户消息中输入 <code>{kind==='skill'?'/':'@'}{name}</code>。点名仍需通过权限检查。</p>}
    {mode==='resident' && kind==='skill' && !external && <p>常驻名称和简介，正文按需读取。</p>}
    <div className="cap-row cap-muted">驱动支持
      {flags.filter(([ok])=>ok).map(([,label])=><span key={label}>{label}</span>)}
      {!flags.some(([ok])=>ok) && '暂无回执'}
    </div>
    {!external && <div className="cap-stack">
      <label className="cap-field">检索关键词 · {generated[keywordSource]}
        <TextField value={draft} disabled={busy} onChange={e=>change(e.target.value)}
          placeholder="用顿号或逗号分隔" invalid={changed&&!valid} maxLength={503} />
      </label>
      <div className="cap-row">
        <Button variant="primary" disabled={!valid || !changed || busy} onClick={()=>void apply({keywords:parts})}>保存关键词</Button>
        {keywordSource==='manual' && <Button disabled={busy} onClick={()=>void apply({keywords:null})}>恢复自动</Button>}
        <span className="cap-muted">{changed&&!valid?'请输入 1 至 12 项，每项最多 40 字':'手动设置后不会被自动更新覆盖'}</span>
      </div>
    </div>}
  </section>;
}
type Filter = 'kind'|'source'|'range'|'category'|'mode'|'state';
export function CapabilityDirectory({view,save,busy,onDirty,dirty}:{
  view:CapabilityOverview;save:Commit;busy:boolean;onDirty:(flag:boolean)=>void;dirty:boolean;
}) {
  const [query,setQuery] = useState('');
  const [more,setMore] = useState(false);
  const [selected,setSelected] = useState('');
  const [filters,setFilters] = useState<Partial<Record<Filter,string>>>({});
  const [page,setPage] = useState(0);
  const categories = useMemo(()=>Object.fromEntries(view.items.map(i=>[i.category,categoryName(i.category)])),[view.items]);
  const results = useMemo(()=>{
    const q = query.trim().toLocaleLowerCase();
    const match = (field: Filter, value:string) => !filters[field] || filters[field]===value;
    return view.items.filter(item=>match('kind',item.kind) && match('source',item.origin)
      && match('range',item.range) && match('category',item.category) && match('mode',availableMode(item))
      && (!filters.state || states[filters.state][1](item))
      && (!q || [item.name,item.description,item.provider,...item.keywords].join(' ').toLocaleLowerCase().includes(q)));
  },[query,filters,view.items]);
  function reset() {setSelected('');setPage(0)}
  function select(k:Filter,label:string,labels:Record<string,string>) {
    return <Select size="sm" aria-label={'筛选'+label} disabled={busy||dirty} value={filters[k] || '*'}
      options={[{value:'*',label:'全部'+label},...Object.entries(labels).map(([value,title])=>({value,label:title}))]}
      onValueChange={value=>{setFilters({...filters,[k]:value==='*'?'':value});reset()}} />;
  }
  const count = Object.values(filters).filter(Boolean).length;
  const end = Math.max(0,Math.ceil(results.length/perPage)-1);
  const start = Math.min(end,page)*perPage;
  const visible = results.slice(start,start+perPage);
  const chosen = visible.find(i=>i.id===selected);
  const dismiss = () => {setSelected('');onDirty(false)};
  return <div className="cap-stack">
    <div className="cap-row cap-query">
      <TextField className="cap-grow" value={query} type="search" aria-label="筛选目录" placeholder="筛选名称、简介和关键词"
        disabled={busy||dirty} onChange={e=>{setQuery(e.target.value);reset()}} />
      {select('kind','类型',kinds)}
      <Button onClick={()=>setMore(!more)} aria-expanded={more}>筛选{count ? ' · '+count:''}</Button>
      <span className="cap-muted">{results.length} / {view.items.length} 项</span>
    </div>
    {more && <div className="cap-row cap-filters">
      {select('source','来源',sources)}{select('range','范围',ranges)}{select('category','类别',categories)}
      {select('mode','策略',filteredModes)}
      {select('state','状态',Object.fromEntries(Object.entries(states).map(([key,[label]])=>[key,label])))}
      <Button size="sm" variant="ghost" disabled={dirty || busy} onClick={()=>{setQuery('');setFilters({});reset()}}>重置</Button>
    </div>}
    {chosen && <Editor key={chosen.id + view.revision} item={chosen} revision={view.revision} busy={busy}
      save={save} close={dismiss} onDirty={onDirty}/>}
    {view.limitations.length>0 && <details className="cap-muted">
      <summary>控制范围与限制</summary>
      {view.limitations.map((label,i)=><p key={i}>{label}</p>)}
    </details>}
    {!visible.length ? <p className="cap-muted">{view.items.length?'没有符合条件的能力':'尚未收到此会话的能力目录'}</p> :
      <div className="cap-rows">
        <div className="cap-grid cap-head" aria-hidden="true">
          <span>名称与来源</span><span>策略</span><span>已注册</span><span>可见</span><span>可调用</span>
        </div>
        {visible.map(item=>{
          const {id,name,facts:f} = item;
          const current = selected===id;
          return <div className="cap-grid cap-record" key={id} data-selected={current}>
            <div className="cap-name">
              <Button variant="ghost" size="sm" aria-label={'管理 '+name+' '+ranges[item.range]} aria-expanded={current}
                disabled={busy||dirty} onClick={e=>{
                  setSelected(current?'':id);
                  if(!current)e.currentTarget.closest('.ui-dialog__body')?.scrollTo?.({top:0});
                }}><bdi>{name}</bdi></Button>
              <span className="cap-muted">{kinds[item.kind]} · {sources[item.origin]}{item.provider && item.origin==='mcp'?' / '+item.provider:''} · {ranges[item.range]}</span>
            </div>
            <span><span className="cap-compact">策略 </span>{filteredModes[availableMode(item)]}</span>
            <Receipt label="已注册" value={f.registered}/><Receipt label="可见" value={f.visible}/>
            <Receipt label="可调用" value={f.callable}/>
          </div>;
        })}
      </div>}
    {end>0 && <div className="cap-row">
      <Button disabled={dirty||busy||!start} onClick={()=>{setPage(start/perPage-1);dismiss()}}>上一页</Button>
      <span>{start/perPage+1} / {end+1}</span>
      <Button disabled={dirty||busy||start/perPage>=end} onClick={()=>{setPage(start/perPage+1);dismiss()}}>下一页</Button>
    </div>}
  </div>;
}
