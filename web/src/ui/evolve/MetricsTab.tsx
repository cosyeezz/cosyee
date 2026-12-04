// 指标页：hello 知识库在各工作区的使用效果，以及各子代理的任务指标（近 7 天 / 近 30 天）。服务端缓存 5 分钟。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentMetrics, EvolveMetrics, HelloWsMetrics } from '@cosyee/shared';
import { api } from '../../core/api';
import { formatAbsoluteTime } from '../sidebar/formatTime';
import { fmtAvg, fmtMs, fmtPct, isMetrics } from './model';

export interface MetricsTabProps {
  active: boolean;
  /** 顶部刷新按钮计数：变化时强制重算 */
  kick: number;
}

export function MetricsTab({ active, kick }: MetricsTabProps) {
  const [data, setData] = useState<EvolveMetrics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const load = useCallback((force: boolean) => {
    setLoading(true);
    api.evolveMetrics(force).then(
      (r) => {
        if (!alive.current) return;
        setLoading(false);
        if (isMetrics(r)) { setData(r); setError(null); } else setError('指标数据格式不对');
      },
      (e) => {
        if (!alive.current) return;
        setLoading(false);
        setError(e instanceof Error ? e.message : String(e));
      },
    );
  }, []);

  const firstKick = useRef(kick);
  useEffect(() => {
    if (active) load(kick !== firstKick.current);
  }, [active, kick, load]);

  if (!data) {
    if (error) {
      return (
        <div className="cz-evolve-state is-error">
          <div className="cz-evolve-state__title">暂时读不到指标</div>
          <div className="cz-evolve-state__desc">{error}</div>
        </div>
      );
    }
    return <div className="cz-evolve-state">{loading ? '读取中…' : '暂无指标'}</div>;
  }

  return (
    <div className="cz-evolve-metrics">
      <section className="cz-evolve-sec">
        <h3 className="cz-evolve-sec__title">
          知识库（hello）<span className="cz-evolve-dim cz-evolve-metrics__at">统计于 {formatAbsoluteTime(data.at)}</span>
        </h3>
        {data.hello.length === 0 ? (
          <div className="cz-evolve-sec__empty">近 30 天没有 hello 查询记录</div>
        ) : (
          <div className="cz-evolve-tbl-wrap">
            <table className="cz-evolve-tbl">
              <thead>
                <tr>
                  <th>工作区</th>
                  <th className="is-num" title="会话里第一次检索之前先查了 hello 的比例">先查 hello</th>
                  <th className="is-num" title="读叶子后 30 分钟内打开的文件落在叶子 paths 里的比例">叶子准确率</th>
                  <th className="is-num" title="第一次改文件之前的 Grep / Glob / Read 次数：用了 hello / 没用">改前检索</th>
                  <th className="is-num" title="查询事件数">事件</th>
                  <th className="is-num" title="待处理的知识库未命中">未命中</th>
                  <th className="is-num" title="源码比叶子新的叶子数（只看文件级、单一归属的 paths）">可能过期</th>
                </tr>
              </thead>
              <tbody>
                {data.hello.map((w) => <HelloRow key={w.wsKey} w={w} />)}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="cz-evolve-sec">
        <h3 className="cz-evolve-sec__title">子代理</h3>
        {data.agents.length === 0 ? (
          <div className="cz-evolve-sec__empty">近 30 天没有委派任务</div>
        ) : (
          <div className="cz-evolve-tbl-wrap">
            <table className="cz-evolve-tbl">
              <thead>
                <tr>
                  <th>子代理</th>
                  <th className="is-num">任务</th>
                  <th className="is-num">成功率</th>
                  <th className="is-num">平均重试</th>
                  <th className="is-num">平均耗时</th>
                  <th className="is-num">平均调用</th>
                  <th className="is-num" title="上下文峰值中位数">上下文峰值</th>
                  <th className="is-num" title="被同一会话很快重新委派的比例">重委派</th>
                  <th className="is-num" title="越界改动的比例">越界</th>
                  <th className="is-num" title="任务报错的比例">报错</th>
                </tr>
              </thead>
              <tbody>
                {data.agents.map((a) => <AgentRow key={a.agent} a={a} />)}
              </tbody>
            </table>
          </div>
        )}
        <div className="cz-evolve-dim cz-evolve-metrics__note">每格为近 30 天，括号内为近 7 天。</div>
      </section>
    </div>
  );
}

/** 「30 天（7 天）」两段显示；两段相同或 7 天没数据时只显示 30 天 */
function Pair({ d30, d7, bad }: { d30: string; d7: string; bad?: boolean }) {
  return (
    <td className={`is-num${bad ? ' is-bad' : ''}`}>
      {d30}
      {d7 !== '-' && d7 !== d30 ? <span className="cz-evolve-dim"> ({d7})</span> : null}
    </td>
  );
}

function HelloRow({ w }: { w: HelloWsMetrics }) {
  const before = (v: number | null, u: number | null) => `${fmtAvg(v)} / ${fmtAvg(u)}`;
  return (
    <tr>
      <td title={w.wsKey}>
        {w.name}
        {w.helloOnlySample ? <span className="cz-evolve-tag is-warn" title="拿不到会话目录，只统计用过 hello 的会话">样本偏</span> : null}
      </td>
      <Pair d30={`${fmtPct(w.d30.usageRate)}`} d7={fmtPct(w.d7.usageRate)} />
      <Pair d30={fmtPct(w.d30.leafAccuracy)} d7={fmtPct(w.d7.leafAccuracy)} bad={w.d30.leafAccuracy !== null && w.d30.leafAccuracy < 0.5} />
      <td className="is-num">{before(w.d30.searchesBeforeEditHello, w.d30.searchesBeforeEditNoHello)}</td>
      <Pair d30={String(w.d30.events)} d7={String(w.d7.events)} />
      <td className={`is-num${w.kbMiss > 0 ? ' is-bad' : ''}`}>{w.kbMiss}</td>
      <td className="is-num">{w.staleLeaves}</td>
    </tr>
  );
}

function AgentRow({ a }: { a: AgentMetrics }) {
  const k = (v: number | null) => (v === null ? '-' : v >= 1000 ? `${Math.round(v / 1000)}k` : String(Math.round(v)));
  return (
    <tr>
      <td title={a.agent}>{a.agent}</td>
      <Pair d30={String(a.d30.jobs)} d7={String(a.d7.jobs)} />
      <Pair d30={fmtPct(a.d30.successRate)} d7={fmtPct(a.d7.successRate)} bad={a.d30.successRate !== null && a.d30.successRate < 0.8} />
      <td className="is-num">{fmtAvg(a.d30.avgRetries)}</td>
      <td className="is-num">{a.d30.avgDurationMs === null ? '-' : fmtMs(a.d30.avgDurationMs)}</td>
      <td className="is-num">{fmtAvg(a.d30.avgToolCalls)}</td>
      <td className="is-num">{k(a.d30.medianPeakContextTokens)}</td>
      <Pair d30={fmtPct(a.d30.redelegatedRate)} d7={fmtPct(a.d7.redelegatedRate)} />
      <Pair d30={fmtPct(a.d30.outOfScopeRate)} d7={fmtPct(a.d7.outOfScopeRate)} bad={(a.d30.outOfScopeRate ?? 0) > 0} />
      <Pair d30={fmtPct(a.d30.jobErrorRate)} d7={fmtPct(a.d7.jobErrorRate)} bad={(a.d30.jobErrorRate ?? 0) > 0.2} />
    </tr>
  );
}
