import { useState } from 'react';
import { Select } from '../kit/Select';
import { ranges, type History, type Persistence, type Slot, type useHistory } from './history';

const reasons = {
  open: '监控库打不开，仅内存', full: '磁盘空间不足，暂停写入，仅内存', io: '写入失败，稍后重试，仅内存',
  corrupt: '监控库损坏，未能新建，仅内存', newer: '监控库版本较新，未写入，仅内存', worker: '监控工作线程未响应',
};
const states = {
  data: '有数据', empty: '监控运行中，暂无数据', stopped: '服务停止或监控未开启',
  unrecorded: '尚无记录', removed: '已按磁盘上限清理',
};
const time = (ms: number) => new Date(ms).toLocaleString();
const number = (n?: number) => n == null ? '—' : String(+n.toFixed(2));
function bytes(n?: number) {
  if (n == null) return '—';
  const scale = n >= 2 ** 30 ? 3 : n >= 2 ** 20 ? 2 : n >= 1024 ? 1 : 0;
  return `${number(n / 1024 ** scale)}\u00a0${['B', 'KiB', 'MiB', 'GiB'][scale]}`;
}

export function Saving({ value: p }: { value: Persistence }) {
  const message = p.state === 'healthy' ? '已保存到监控库' : p.state === 'off' ? '仅内存，重启后清空（监控库未启用）' :
    (p.reason && reasons[p.reason]) || '监控记录暂未保存，仅内存';
  return <>
    <h3>保存状态</h3>
    <p>{message}{p.state === 'degraded' && '，不影响业务。'}
      {p.recovered && !(p.state === 'degraded' && p.reason === 'corrupt') && ' 监控库曾损坏，已改名保留并新建空库。'}</p>
    <div className="cz-history-line">
      {(p.bytes != null || p.limitBytes != null) && <span>占用 {bytes(p.bytes)} / {bytes(p.limitBytes)}</span>}
      {p.lastWriteAt != null && <span>最后保存 {time(p.lastWriteAt)}</span>}
      {p.windowMs != null && <span>意外中断时，最近约 {p.windowMs / 1000} 秒的记录可能尚未保存</span>}
      {p.lost != null && <span>已丢弃 {p.lost} 条</span>}
    </div>
  </>;
}

function Runs({ stops, runs }: History) {
  if (!stops && !runs?.length) return null;
  return <>
    <h3>启停记录</h3>
    {stops && <p>启动 {stops.starts ?? '—'} 次 · 正常关闭 {stops.clean ?? '—'} 次 · 意外中断 {stops.unclean ?? '—'} 次</p>}
    {!!runs?.length && <details><summary>运行明细</summary>
      {runs.map((run, i) => <p key={`${run.startedAt}-${i}`}>
        {run.current ? '本次运行' : run.clean == null ? '历史运行' : run.clean ? '正常关闭' : '意外中断'} · 启动 {time(run.startedAt)}
        {' · '}最后在线 {time(run.seenAt)}{run.endedAt != null && ` · 结束 ${time(run.endedAt)}`}
      </p>)}
    </details>}
  </>;
}

function Trend({ slots, unit, widthMs, from, to }: History & { slots: Slot[]; unit: string }) {
  const [start, setStart] = useState<number>();
  const count = unit === 'count';
  const value = (slot: Slot) => count ? slot.n : slot.p95;
  const values = slots.flatMap(s => s.state === 'data' ? value(s) ?? [] : []);
  const peak = values.length ? Math.max(...values) : undefined;
  const index = slots.findIndex(s => s.start === start);
  const active = index < 0 ? slots.length - 1 : index;
  const point = slots[active]!;
  const detail = `${time(point.start)}${widthMs ? ` 至 ${time(point.start + widthMs)}` : ''} · ${states[point.state]}` +
    (point.state !== 'data' ? '' : ` · ${number(point.n)} 次` + (count ? '' :
      ` · P50 / P95 / P99 / 最大值：${[point.p50, point.p95, point.p99, point.max].map(number).join(' / ')}\u00a0${unit} · 错误率 ${number(point.error)}%`));
  return <>
    <p>{count ? '次数' : `P95 耗时（${unit}）`} · 峰值 {number(peak)}{!count && '　下方为错误率（0–100%）'}</p>
    <div className="cz-history-plot" role="slider" tabIndex={0} aria-label="查看时段数据" aria-valuemin={1}
      aria-valuemax={slots.length} aria-valuenow={active + 1} aria-valuetext={detail}
      onKeyDown={event => {
        const next = new Map([['ArrowLeft', active - 1], ['ArrowRight', active + 1], ['ArrowUp', active + 1], ['ArrowDown', active - 1], ['Home', 0], ['End', slots.length - 1]]).get(event.key);
        if (next == null) return;
        event.preventDefault();
        setStart(slots[next]?.start ?? point.start);
      }}>
      {slots.map((slot, i) => <div key={slot.start} data-slot={slot.state} data-active={i === active}
        onPointerEnter={() => setStart(slot.start)} onClick={() => setStart(slot.start)}>
        <span>{slot.state === 'data' && value(slot) != null && <i style={{ height: `${100 * value(slot)! / (peak || 1)}%` }} />}</span>
        {!count && <span>{slot.state === 'data' && slot.error != null && slot.error > 0 && <i style={{ height: `${slot.error}%` }} />}</span>}
      </div>)}
    </div>
    <div className="cz-history-line cz-history-axis"><span>{time(from ?? slots[0]!.start)}</span>{to != null && <span>{time(to)}</span>}</div>
    <p>{detail}</p>
    <div className="cz-history-line">{Object.entries(states).map(([state, text]) =>
      <span key={state}><i data-slot={state} />{text}</span>)}</div>
  </>;
}

export function HistoryView({ history: { data, range, metric, select, error }, names }: {
  history: ReturnType<typeof useHistory>; names: Record<string, string>;
}) {
  const item = data?.metrics?.find(m => m.id === metric);
  if (!data?.metrics && !data?.runs && !data?.stops && !error) return null;
  return <>
    <h3>历史趋势</h3>
    <div className="cz-history-line">
      <Select aria-label="历史时段" size="sm" value={range} options={ranges} onValueChange={r => select(r, metric)} />
      {item && <Select aria-label="历史指标" size="sm" value={item.id} onValueChange={id => select(range, id)}
        options={data!.metrics!.map(m => ({ value: m.id, label: `${m.service} · ${m.name ?? names[m.metric] ?? m.metric}` }))} />}
    </div>
    {error ? <p role="status">{error}</p> : item && data?.slots?.length ?
      <Trend key={`${range}:${metric}`} {...data} slots={data.slots} unit={item.unit ?? 'ms'} /> :
      <p>{item ? '暂无趋势数据' : '暂无历史指标'}</p>}
    {!error && data && <Runs stops={data.stops} runs={data.runs} />}
  </>;
}
