import { useEffect, useRef, useState } from 'react';
import { Button } from '../ui/kit/Button';
import { Chip } from '../ui/kit/Chip';
import { MeterBar } from '../ui/kit/MeterBar';
import { TextField } from '../ui/kit/TextField';
import { Denied, type Detail, type Entry, type Filter, type Group, type Page, type Query, type Totals, type UsagePort } from './port';
import './usage.css';

const number = (v: number | null) => v === null ? '未知' : v.toLocaleString('zh-CN');
const money = (v: number | null) => v === null ? '未知' : `$${(v / 1e6).toFixed(6)}`;
const percent = (n: number | null, d: number | null) => n !== null && d ? `${(100 * n / d).toFixed(1)}%` : '未知';
const stamp = (iso: string | null) => iso === null ? '未知' : iso.slice(0, 19).replace('T', ' ');
const amounts = (values: Totals['amounts']) => values?.map(v => {
  const digits = v.nano.padStart(10, '0');
  return `${v.kind === 'actual' ? '实报' : '估算'} ${v.currency} ${digits.slice(0, -9)}.${digits.slice(-9)} · ${v.count} 笔`;
}).join(' / ');
const coverageNames = new Map(Object.entries({ complete: '完整', lagging: '滞后', partial: '部分覆盖', restricted: '受限', unavailable: '不可用', unknown: '未知' }));
const statusNames = new Map(Object.entries({ sent: '已发送', success: '成功', failed: '失败', cancelled: '已取消', unknown: '未知' }));
const statusName = (value: string) => statusNames.get(value) ?? value;
const message = (e: unknown) => e instanceof Denied ? '无权查看此范围，请核对机器、账号和执行会话。' : '用量暂不可用，请重试。';
const initial = (entry: Entry): Query => ({ filter: { ...entry, days: 7 }, page: 1 });

function Stats({ t }: { t: Totals }) {
  return <div className="us-grid">
    {Object.entries({ '按表估算 · USD': money(t.estimate), [`实报 · ${t.reportedCount} 笔`]: money(t.reported),
      '请求': number(t.requests), '缓存命中': percent(t.read, t.input), '累计输入': number(t.input),
      '累计输出': number(t.output), '积分': number(t.credits), [t.amounts ? '无估算' : '缺价 · 未计入估算']: number(t.missing) }).map(([label, value]) =>
      <div key={label}>{label}<strong>{value}</strong></div>)}
  </div>;
}

function Bar({ label, value, max, muted }: { label: string; value: number; max: number; muted?: boolean }) {
  return <MeterBar ariaLabel={`${label}：${number(value)}`} segments={[{ key: 'amount', pct: max ? value * 100 / max : 0,
    color: muted ? 'var(--text-3)' : 'var(--accent)' }]} />;
}
function Ranking({ title, groups, total }: { title: string; groups: Group[]; total: number }) {
  return <section><h3>{title}</h3>{[...groups].sort((a, b) => b.totals.requests - a.totals.requests).map(({ name, totals }) =>
    <div className="us-line" key={name}><span>{name}</span><span>{number(totals.requests)} 笔 · {percent(totals.requests, total)}</span>
      <b>{money(totals.estimate)}</b><Bar label={`${title} ${name} 请求数`} value={totals.requests} max={total} /></div>)}</section>;
}
function Overview({ data }: { data: Page }) {
  const { trend, totals, previous } = data;
  const incomplete = !!data.coverage && data.coverage !== 'complete';
  const max = Math.max(...trend.flatMap(b => [b.current.requests, b.previous.requests]));
  return <>
    <Stats t={totals} />
    {totals.amounts?.length ? <p>{amounts(totals.amounts)}</p> : null}
    <div className="us-columns"><section><h3>请求趋势 · UTC</h3>
      {incomplete ? <p>覆盖不完整，暂不比较各时段。</p> : <p>上行本期 {number(totals.requests)} 笔 · 下行前期 {number(previous.requests)} 笔，估算 {money(previous.estimate)}。按等长时段起点标注。</p>}
      {!incomplete && trend.map(b => <div className="us-trend" key={b.label}><span>{b.label}</span><div>
        <Bar label={`${b.label} 本期请求数`} value={b.current.requests} max={max} /><Bar label={`${b.label} 前期请求数`} value={b.previous.requests} max={max} muted /></div>
        <span>{number(b.current.requests)} / {number(b.previous.requests)}</span></div>)}
    </section><section><h3>输入构成 · token</h3>
      {Object.entries({ 普通: totals.ordinary !== undefined ? totals.ordinary : totals.input === null || totals.read === null || totals.write === null ? null : totals.input - totals.read - totals.write, 缓存读: totals.read, 缓存写: totals.write }).map(([name, value]) =>
        <div className="us-line" key={name}>{name}<span>{number(value)}</span><b>{percent(value, totals.input)}</b>{value !== null && totals.input !== null && totals.input > 0 && <Bar label={`${name}输入 token`} value={value} max={totals.input} />}</div>)}
    </section><Ranking title="模型排名 · 按请求数" groups={data.models} total={totals.requests} />
      <Ranking title="用途构成" groups={data.purposes} total={totals.requests} />
      <Ranking title="账号排名 · 按请求数" groups={data.accounts} total={totals.requests} />
      <div><Ranking title="执行会话排名 · 占全部请求" groups={data.sessions} total={totals.requests} />
        {!incomplete && data.sessionlessRequests != null && Number.isSafeInteger(data.sessionlessRequests) &&
          data.sessionlessRequests >= 0 && data.sessionlessRequests <= totals.requests &&
          <p>无独立会话：{number(data.sessionlessRequests)} 笔（不参与排名）</p>}</div></div>
  </>;
}
// Legacy SQLite receipts carry indexed clock marks, not an explicit speedWindow.
// Only accept a single matching request clock and verify the reported quotient.
function observedWindow(d: Detail) {
  if (d.speedWindow) return d.speedWindow;
  const output = d.measures.find(m => m.name === 'output')?.value;
  const at = /^([^ ]+) · request · ms$/.exec(d.observation)?.[1];
  if (!at || output == null || d.speed == null) return;
  const marks = new Map<string, number>();
  let clock: string | undefined;
  for (const [key, value] of d.timing) {
    const match = /^(\d+) ([^/]+)\/request\/(token|thinking|text|last)$/.exec(key);
    if (!match || match[2] !== at || value == null) continue;
    if ((clock && clock !== match[1]) || marks.has(match[3]) || !Number.isFinite(value) || value < 0) return;
    clock = match[1];
    marks.set(match[3], value);
  }
  const token = at === 'provider' ? marks.get('token') : undefined;
  const thinking = marks.get('thinking') ?? Infinity, text = marks.get('text') ?? Infinity;
  const ms = (marks.get('last') ?? NaN) - (token ?? Math.min(thinking, text));
  if (!(ms > 0) || output * 1000 / ms !== d.speed) return;
  return { from: token != null ? '首 Token' : thinking <= text ? '首思考' : '首正文', to: '末次输出', ms };
}
function Receipt({ d }: { d: Detail }) {
  const span = observedWindow(d);
  const valid = span && Number.isFinite(span.ms) && span.ms > 0 && span.from && span.to;
  return <article><h3>{d.id} · {statusName(d.status)}</h3>
    <p>{d.machine} / {d.account} / {d.session ?? '无独立会话'} / {d.task} · {d.model} · {stamp(d.time)} UTC</p>
    {d.warnings.length > 0 && <p className="us-risk">{d.warnings.join(' · ')}</p>}
    {d.identity.map(([k, v]) => <div className="us-line" key={k}>{k}<b>{v}</b></div>)}
    <h3>原报 → 标准值</h3><p>{d.normalization}</p>
    {d.measures.map(m => <div className="us-line" key={m.name}><span>{m.name} · {m.rawKey} {number(m.raw)}</span>
      <b>→ {number(m.value)} {m.unit}</b><span>{m.basis} · {m.rule}</span></div>)}
    <h3>计费依据</h3><p>{amounts(d.amounts) || `实报 ${money(d.reported)} · 按表估算 ${money(d.estimate)}`}</p>
    <p>{d.priceVersion ?? '缺价，未计入估算'} {d.formula}</p>
    <h3>请求耗时 · {number(d.durationMs)} ms</h3><p>{d.observation}</p>
    <p>观测输出吞吐（非模型生成速度）：{valid && d.speed !== null && Number.isFinite(d.speed) && d.speed >= 0 ? `${number(d.speed)} token/s` : '未知'}
      {' · '}分母：{valid ? `${span.from} → ${span.to}（${number(span.ms)} ms）` : '未知'}</p>
    <div className="us-grid">{d.timing.map(([k, v]) => <div key={k}>{k}<strong>{number(v)}</strong></div>)}</div>
  </article>;
}

function Records({ data, query, port, load }: { data: Page; query: Query; port: UsagePort; load: (q: Query) => void }) {
  const [detail, setDetail] = useState<Detail>();
  const [notice, setNotice] = useState('');
  const active = useRef<AbortController>();
  const pages = data.detailCount === null ? null : Math.ceil(data.detailCount / data.pageSize);
  const scoped = { ...query, snapshot: data.snapshot };
  useEffect(() => () => active.current?.abort(), []);
  async function request(id?: string) {
    active.current?.abort();
    const controller = active.current = new AbortController();
    setNotice(id ? '读取详情…' : '正在导出…');
    setDetail(undefined);
    try {
      if (id) {
        const receipt = await port.detail(scoped, id, controller.signal);
        if (!controller.signal.aborted) { setDetail(receipt); setNotice(''); }
      } else {
        const json = await port.exportPage(scoped, controller.signal);
        if (controller.signal.aborted) return;
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
        link.download = `usage-${query.page}.json`;
        try { link.click(); setNotice('已请求下载本页脱敏 JSON'); }
        finally { setTimeout(() => URL.revokeObjectURL(link.href), 1000); }
      }
    } catch (e) { if (!controller.signal.aborted) setNotice(message(e)); }
  }
  if (detail) return <><Button onClick={() => setDetail(undefined)}>返回列表</Button><Receipt d={detail} /></>;
  return <><div className="us-actions"><b>近 {Math.min(query.filter.days, 90)} 天{pages === null ? ` · 本页 ${data.rows.length} 笔` : `可查 ${number(data.detailCount)} 笔`}</b>
    <Button disabled={!data.rows.length} onClick={() => request()}>导出本页脱敏 JSON</Button></div>
    <p role="status">{notice}</p>
    {data.rows.map(r => <div key={r.id} className="us-line us-record">
      <span>{stamp(r.time)} UTC · {r.engine} / {r.model} · {r.purpose}<br />{r.account} / {r.session ?? '无独立会话'} / {r.task} · {statusName(r.status)}</span>
      <span>{amounts(r.amounts) || money(r.estimate)} · {number(r.durationMs)} ms<br />{r.warnings.join(' · ')}</span>
      <Button aria-label={`详情 ${r.id}`} onClick={() => request(r.id)}>详情</Button></div>)}
    {(pages === null || pages > 0) && <div className="us-actions"><Button disabled={query.page <= 1} onClick={() => load({ ...scoped, page: query.page - 1 })}>上一页</Button>
      {pages === null ? `第 ${query.page} 页` : `${query.page} / ${pages}`}<Button disabled={pages === null ? !data.hasNext : query.page >= pages} onClick={() => load({ ...scoped, page: query.page + 1 })}>下一页</Button></div>}
  </>;
}

type Props = { port: UsagePort; entry: Entry; compact?: boolean };
export function UsageView(props: Props) {
  return <Panel key={JSON.stringify(props.entry)} {...props} />;
}
function Panel({ port, entry, compact }: Props) {
  const [expanded, expand] = useState(!compact);
  const [query, setQuery] = useState(() => initial(entry));
  const [draft, setDraft] = useState(query.filter);
  const [tab, setTab] = useState('总览');
  const [slow, setSlow] = useState<Query>();
  const [state, setState] = useState<{ port: UsagePort; query: Query; data?: Page; error?: string }>();
  const current = state?.port === port && state.query === query ? state : undefined;
  const data = current?.data;
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => setSlow(query), query.filter.session ? 1000 : 3000);
    port.query(query, controller.signal).then(data => {
      clearTimeout(timer);
      if (!controller.signal.aborted) setState({ port, query, data });
    }, e => {
      clearTimeout(timer);
      if (!controller.signal.aborted) setState({ port, query, error: message(e) });
    });
    return () => { clearTimeout(timer); controller.abort(); };
  }, [port, query]);
  function apply(filter: Filter) { setDraft(filter); setQuery({ filter, page: 1 }); }
  const { filter } = query;
  const incomplete = !!data?.coverage && data.coverage !== 'complete';
  return <section className="us-view" aria-label="用量详情">
    <header className="us-actions"><h2>{expanded ? '用量详情' : '会话自身费用'}</h2>
      <Button onClick={() => setQuery({ filter, page: 1 })}>刷新</Button>
      {compact && <Button onClick={() => { if (expanded) { apply(initial(entry).filter); setTab('总览'); } expand(!expanded); }}>
        {expanded ? '收起详情' : '查看详情'}</Button>}</header>
    <p>{filter.machine} / {filter.allAccounts ? '全部授权账号' : filter.account} / {filter.session || '全部执行来源'} {filter.descendants && filter.session ? '含子任务' : ''}
      {' · '}近 {filter.days} 天 {filter.model} {filter.task} {filter.engine} {filter.purpose} {filter.risk && '仅风险'}</p>
    {expanded && <details><summary>筛选范围</summary><form onSubmit={e => { e.preventDefault(); apply(draft); }}>
      <div className="us-grid">{([['account', '账号'], ['session', '执行会话'], ['task', '任务'], ['model', '实际模型'], ['engine', '引擎'], ['purpose', '用途']] as const).map(([key, label]) =>
        <label key={key}>{label}<TextField disabled={key === 'account' && draft.allAccounts} required={key === 'account'} value={draft[key] ?? ''} placeholder="全部"
          onChange={e => setDraft({ ...draft, [key]: e.target.value.trim() || (key === 'account' ? '' : undefined) })} /></label>)}</div>
      <div className="us-actions">{([1, 7, 30, 90, 180, 365, 730] as const).map(days => <Chip key={days} selected={draft.days === days}
        onClick={() => setDraft({ ...draft, days })}>{days} 天</Chip>)}</div>
      {draft.days > 90 && <p>请求明细只保留近 90 天，更早的只有汇总。</p>}
      <div className="us-actions"><Chip selected={draft.allAccounts} onClick={() => setDraft({ ...draft, account: draft.account || entry.account, allAccounts: !draft.allAccounts })}>全部授权账号</Chip>
        <Chip selected={draft.risk} onClick={() => setDraft({ ...draft, risk: !draft.risk })}>仅风险</Chip>
        {draft.session && <Chip selected={draft.descendants} onClick={() => setDraft({ ...draft, descendants: !draft.descendants })}>包含子任务</Chip>}
        <Button onClick={() => apply(initial(entry).filter)}>恢复入口</Button><Button type="submit" variant="primary">应用筛选</Button></div>
    </form></details>}
    {!current ? <p role="status">{slow === query ? '查询时间超过目标，可刷新重试。' : '正在查询…'}</p> : current.error ? <p role="alert">{current.error}</p> : data && <>
      {data.utcDays && <p>按 UTC 日历日（含今日） · 覆盖状态 {coverageNames.get(data.coverage ?? '') ?? data.coverage} · {data.notices?.join(' ')}</p>}
      <p className={data.delayMs !== null && data.delayMs > (filter.session ? 1000 : 3000) || data.backlog || data.archiveBacklog ? 'us-risk' : ''}>
        更新 {stamp(data.updated)} UTC · 延迟 {number(data.delayMs)} ms · 待处理 {number(data.backlog)} · 待归档 {number(data.archiveBacklog)}
        {data.delayMs !== null && data.delayMs > (filter.session ? 1000 : 3000) && ' · 统计滞后'}</p>
      {incomplete && !data.totals.requests && (!data.rows.length || !expanded) ? <p role="status">当前范围的统计尚不可确认。</p> : !expanded ? <strong>{money(data.own.estimate)} · 按表估算 · {number(data.own.requests)} 笔</strong> : !data.totals.requests && !data.rows.length ?
        <p role="status">此范围没有请求。可放宽筛选后重试。</p> : <>
        <div className="us-actions us-choices">{['总览', '主子任务', '请求明细'].map(name => <Chip key={name} selected={tab === name} onClick={() => setTab(name)}>{name}</Chip>)}
          <Button onClick={() => { apply({ ...filter, risk: !filter.risk }); setTab('请求明细'); }}>{filter.risk ? '取消风险筛选' : incomplete && !data.totals.requests ? '筛选风险' : `风险 ${data.totals.risks}`}</Button></div>
        {!data.totals.requests ? <Records data={data} query={query} port={port} load={setQuery} /> : tab === '总览' ? <Overview data={data} /> : tab === '主子任务' ? <>
          <h3>范围内去重估算 {money(data.totals.estimate)} · 子代理 {data.children} 个</h3>
          {filter.session && <div className="us-actions">自身 {money(data.own.estimate)}
            <Button onClick={() => apply({ ...filter, descendants: !filter.descendants })}>{filter.descendants ? '仅看自身' : '包含子任务'}</Button></div>}
          {data.tasks.map(t => <div className="us-line" key={JSON.stringify([t.parent, t.session, t.name])}><span>{t.parent && `${t.parent} → `}{t.session} / {t.name}</span>
            <b>{t.totals.requests} 笔 · {money(t.totals.estimate)}</b><span>{t.models.map(g => `${g.name} ${money(g.totals.estimate)}`).join(' · ')}</span>
            <Button disabled={t.name === '未标注任务'} onClick={() => { apply({ ...filter, task: t.name, session: t.session === '无独立会话' ? filter.session : t.session, descendants: false }); setTab('请求明细'); }}>查看请求</Button></div>)}
        </> : <Records data={data} query={query} port={port} load={setQuery} />}
      </>}
    </>}
    <p>实报与估算不相加。历史输入不是当前上下文；官方额度与耗尽预测未接入。</p>
  </section>;
}
