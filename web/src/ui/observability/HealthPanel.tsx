import { useCallback, useEffect, useRef, useState } from 'react';
import { post, useHistory, usePoll, type Incident, type Persistence } from './history';
import { HistoryView, Saving } from './HistoryView';
import { ToolResultsBlock } from './ToolResultsBlock';
import { Button } from '../kit/Button';
import './HealthPanel.css';

type Reading = { value?: number };
type Overview = {
  persistence?: Persistence;
  health: { status: string; rows: { service: string; samples: number; state: string; availability: Reading }[] };
  rows: { metric: string; name?: string; unit?: string; service: string; at: number; status: string; n?: number; p50?: number; p95?: number; p99?: number; error?: number }[];
  resources?: Record<string, Reading>;
  stats: { dropped: number; lost: number; sourceLoss: number; deliveryLoss: number };
};
const levels = new Map(Object.entries({ attention: '关注', warning: '警告', severe: '严重', urgent: '紧急' }));
const names: Record<string, string> = {
  healthy: '正常', critical: '异常', partial: '部分可用', unavailable: '不可用', expired: '过期', unknown: '未知',
  switch: '会话切换', text: '首段正文', gap: '输出间隔', queue: '排队', ack: '请求受理', cancel: '取消',
  block: '阻塞', disk: '磁盘空间', cli: '命令行退出', regression: '性能回退', weekly: '周趋势',
};
const format = (value?: number, unit = '', scale = 1) => value == null ? '—' : `${+(value * scale).toFixed(2)}${unit}`;

function Evidence({ id }: { id: string }) {
  const [text, setText] = useState('');
  const request = useRef<AbortController>();
  useEffect(() => () => request.current?.abort(), []);
  async function inspect() {
    request.current?.abort();
    const { signal } = request.current = new AbortController();
    setText('正在读取现场…');
    try {
      const rows = await post<{ name: string }[]>('action', { action: { op: 'expand', id } }, signal);
      if (signal.aborted) return;
      if (!rows.length) { setText('暂无现场明细'); return; }
      const preview = await post<{ evidence: { name: string }[]; truncated: boolean }>('action', {
        action: { op: 'preview', id, selection: rows.slice(0, 128).map((_, i) => i) },
      }, signal);
      if (!signal.aborted) setText(preview.evidence.length ? preview.evidence.map(e => names[e.name] ?? e.name).join('、') +
        (preview.truncated || rows.length > 128 ? '（部分记录）' : '') : '暂无现场明细');
    } catch (e) {
      const status = e instanceof Error ? e.message : '';
      if (!signal.aborted) setText(status === '403' ? '无权查看现场明细' : status === '400' ? '现场明细已过期或被清理' : '现场明细暂不可用');
    }
  }
  return <><Button size="sm" onClick={inspect}>现场明细</Button>{text && <span role="status">{text}</span>}</>;
}

function Metrics({ data: { health, rows, resources, stats } }: { data: Overview }) {
  const memory = (key: string) => format(resources?.[key]?.value, '\u00a0GiB', 1 / 2 ** 30);
  return <>
    <h3>服务状态 · {names[health.status] ?? health.status}</h3>
    {!health.rows.length && <p>暂无服务样本</p>}
    {health.rows.map(row => <div className="cz-health-row" key={row.service}>
      <strong>{row.service}</strong><span data-state={row.state}>{names[row.state] ?? row.state}</span>
      <span>可用率 {format(row.availability.value, '%', 100)} · {row.samples} 次</span>
    </div>)}
    <h3>本机资源</h3>
    {resources ? <p>{format(resources.cores?.value, ' 核')} · 空闲内存 {memory('memoryFree')} / {memory('memoryTotal')} · 进程驻留 {memory('rss')}</p> : <p>暂无资源样本</p>}
    <p>丢样：来源 {stats.sourceLoss} · 投递 {stats.deliveryLoss} · 丢弃 {stats.dropped} · 丢失 {stats.lost}</p>
    <h3>指标</h3>
    {!rows.length && <p>暂无指标样本</p>}
    {rows.map((row, i) => <div className="cz-health-row" key={`${row.service}-${row.metric}-${row.at}-${i}`}>
      <strong>{row.service} · {row.name ?? names[row.metric] ?? row.metric}</strong><span>{row.status}</span>
      {row.n != null && <span>{row.n} 次{row.unit !== 'count' && <> · 错误率 {format(row.error, '%')} · P50 / P95 / P99：{format(row.p50)} / {format(row.p95)} / {format(row.p99)}&nbsp;ms</>}</span>}
    </div>)}
  </>;
}

export default function HealthPanel() {
  const [data, setData] = useState<Overview>();
  const [alerts, setAlerts] = useState<Incident[]>();
  const [failed, setFailed] = useState(false);
  const [listFailed, setListFailed] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const action = useRef<AbortController>();
  useEffect(() => () => action.current?.abort(), []);
  const history = useHistory(refresh);
  const saving = (failed ? undefined : data?.persistence) ?? history.data?.persistence;
  const incidents = new Map((listFailed ? [] : alerts ?? []).map(row => [row.id, row]));
  for (const row of history.data?.alerts ?? []) {
    if (!incidents.has(row.id) && row.recoveredAt == null) incidents.set(row.id, row);
  }
  usePoll(useCallback(async (signal: AbortSignal) => {
    await Promise.all([
      post<Overview>('overview', {}, signal).then(result => {
        if (!signal.aborted) { setData(result); setFailed(false); }
      }, () => { if (!signal.aborted) setFailed(true); }),
      post<{ rows: Incident[] }>('action', { action: { op: 'list' } }, signal).then(result => {
        if (!signal.aborted) { setAlerts(result.rows); setListFailed(false); setActionFailed(false); }
      }, () => { if (!signal.aborted) setListFailed(true); }),
    ]);
  }, [refresh]));

  async function respond(id: string, op: 'ack' | 'mute') {
    if (action.current) return;
    action.current = new AbortController();
    const { signal } = action.current;
    setBusy(true);
    setActionFailed(false);
    try {
      await post('action', { action: { id, op, period: op === 'mute' ? 'hour' : undefined } }, signal);
      if (!signal.aborted) setRefresh(n => n + 1);
    } catch {
      if (!signal.aborted) setActionFailed(true);
    } finally {
      action.current = undefined;
      if (!signal.aborted) setBusy(false);
    }
  }

  return <section className="cz-health" aria-label="系统健康概览">
    {failed ? <p role="alert">健康数据加载失败，5 秒后重试。</p> : data ? <Metrics data={data} /> : <p role="status">正在加载健康数据…</p>}
    <HistoryView history={history} names={names} />
    {saving && <Saving value={saving} />}
    <ToolResultsBlock />
    <h3>最近告警</h3>
    {actionFailed && <p role="alert">操作失败，请重试。</p>}
    {listFailed && <p role="alert">告警加载失败，5 秒后重试。</p>}
    {!incidents.size && !listFailed && (!alerts ? <p role="status">正在加载告警…</p> : <p>暂无告警</p>)}
    {[...incidents.values()].sort((a, b) => b.at - a.at).map(row => {
        const muted = (row.silentUntil ?? 0) > Date.now();
        const label = names[row.rule] ?? row.rule;
        return <div className="cz-health-row" key={row.id}>
          <strong>{label} · {levels.get(row.level) ?? row.level}</strong><span>{new Date(row.at).toLocaleString()}</span>
          <div className="cz-health-actions">
            <Evidence id={row.id} />
            {row.recoveredAt != null ? <span>已恢复</span> : <>
              <Button size="sm" aria-label={`确认告警 ${row.id}`} disabled={busy || row.acknowledged} onClick={() => respond(row.id, 'ack')}>{row.acknowledged ? '已确认' : '确认'}</Button>
              <Button size="sm" aria-label={`静音一小时 ${row.id}`} disabled={busy || muted} onClick={() => respond(row.id, 'mute')}>{muted ? '已静音' : '静音一小时'}</Button>
            </>}
          </div>
        </div>;
      })}
  </section>;
}
