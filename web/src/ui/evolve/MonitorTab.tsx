// 运行监控页：按工具 / 按后端的调用统计、最近慢调用与报错、孤儿进程（结束进程只由用户在这里手动触发）。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MonitorStats, MonitorToolStat, ToolCallRecord } from '@cosyee/shared';
import { api } from '../../core/api';
import { startVisibleInterval } from '../../core/visibility';
import { Icon } from '../icons/Icon';
import { ConfirmActionButton } from '../sidebar/ActionButtons';
import { formatAbsoluteTime } from '../sidebar/formatTime';
import { fmtMs, fmtRate, isStats } from './model';

const POLL_MS = 10_000;

export interface MonitorTabProps {
  active: boolean;
  /** 服务端推送计数：变化时刷新 */
  rev: number;
  onJump: (sessionId: string) => void;
  onNotice: (msg: string) => void;
}

export function MonitorTab({ active, rev, onJump, onNotice }: MonitorTabProps) {
  const [stats, setStats] = useState<MonitorStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  // StrictMode 开发期会卸载再挂载一次：挂载时要重新置 true，否则请求结果全被丢掉
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const load = useCallback(() => {
    setLoading(true);
    api.monitorStats().then(
      (r) => {
        if (!alive.current) return;
        setLoading(false);
        if (isStats(r)) { setStats(r); setError(null); } else setError('监控数据格式不对');
      },
      (e) => {
        if (!alive.current) return;
        setLoading(false);
        setError(e instanceof Error ? e.message : String(e));
      },
    );
  }, []);

  useEffect(() => {
    if (!active) return;
    return startVisibleInterval(load, POLL_MS, { immediate: true });
  }, [active, load, rev]);

  const kill = async (pids: number[]) => {
    setBusy(true);
    try {
      const r = await api.monitorKill(pids);
      onNotice(`已结束 ${Array.isArray(r.killed) ? r.killed.length : 0} 个进程`);
      load();
    } catch (e) {
      onNotice(`结束进程失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const allPids = stats?.orphans.flatMap((o) => o.procs.map((p) => p.pid)) ?? [];

  return (
    <div className="cz-evolve-mon">
      <div className="cz-evolve-mon__bar">
        <span className="cz-evolve-mon__hint">
          {stats ? `正在运行 ${stats.running.length} 个调用` : loading ? '读取中…' : ''}
        </span>
        <button type="button" className="cz-evolve-icon-btn" onClick={load} disabled={loading} title="刷新" aria-label="刷新监控数据">
          <Icon name="refresh" size={14} />
        </button>
      </div>

      {error && !stats && (
        <div className="cz-evolve-state is-error" role="alert">
          <Icon name="alert" size={18} />
          <div className="cz-evolve-state__title">暂时读不到运行监控</div>
          <div className="cz-evolve-state__desc">{error}</div>
          <button type="button" className="cz-evolve-btn is-primary" onClick={load}>重试</button>
        </div>
      )}
      {!error && !stats && loading && <div className="cz-evolve-state" aria-busy="true"><div className="cz-evolve-state__desc">读取中…</div></div>}

      {stats && (
        <>
          <section className="cz-evolve-sec">
            <h3 className="cz-evolve-sec__title">孤儿进程{stats.orphans.length > 0 && <em>{allPids.length}</em>}</h3>
            {stats.orphans.length === 0 ? (
              <div className="cz-evolve-sec__empty">没有残留进程</div>
            ) : (
              <>
                {stats.orphans.map((o) => (
                  <div className="cz-evolve-orphan" key={`${o.jobId}-${o.at}`}>
                    <div className="cz-evolve-orphan__head">
                      <span>任务 {o.jobId}</span>
                      <span className="cz-evolve-dim">{formatAbsoluteTime(o.at)}</span>
                      <button type="button" className="cz-evolve-link" onClick={() => onJump(o.sessionId)}>
                        <Icon name="open" size={12} />
                        会话
                      </button>
                    </div>
                    {o.procs.map((p) => (
                      <div className="cz-evolve-proc" key={p.pid}>
                        <span className="cz-evolve-proc__pid">PID {p.pid}</span>
                        <span className="cz-evolve-proc__cmd" title={p.cmd}>{p.cmd}</span>
                        <ConfirmActionButton
                          icon="close"
                          text="结束"
                          className="cz-evolve-btn is-small is-danger"
                          label={`结束进程 ${p.pid}`}
                          confirmText={`结束进程 ${p.pid}？`}
                          note="会强制终止该进程，未保存的内容会丢失。"
                          confirmLabel="结束进程"
                          requireConfirm
                          disabled={busy}
                          onConfirm={() => void kill([p.pid])}
                        />
                      </div>
                    ))}
                  </div>
                ))}
                {allPids.length > 1 && (
                  <div className="cz-evolve-sec__foot">
                    <ConfirmActionButton
                      icon="close"
                      text="全部结束"
                      className="cz-evolve-btn is-danger"
                      label="结束全部孤儿进程"
                      confirmText={`结束全部 ${allPids.length} 个进程？`}
                      note="会强制终止这些进程，未保存的内容会丢失。"
                      confirmLabel={`结束 ${allPids.length} 个进程`}
                      requireConfirm
                      card
                      disabled={busy}
                      onConfirm={() => void kill(allPids)}
                    />
                  </div>
                )}
              </>
            )}
          </section>

          <div className="cz-evolve-mon__tables">
            <StatTable title="按工具" first="工具" rows={stats.byTool} />
            <StatTable title="按后端" first="后端" rows={stats.byBackend} />
          </div>

          <CallList title="最近慢调用" calls={stats.slow} onJump={onJump} empty="没有慢调用" />
          <CallList title="最近报错" calls={stats.errors} onJump={onJump} empty="没有报错" />
        </>
      )}
    </div>
  );
}

function StatTable({ title, first, rows }: { title: string; first: string; rows: MonitorToolStat[] }) {
  return (
    <section className="cz-evolve-sec">
      <h3 className="cz-evolve-sec__title">{title}</h3>
      {rows.length === 0 ? (
        <div className="cz-evolve-sec__empty">暂无调用记录</div>
      ) : (
        <div className="cz-evolve-tbl-wrap">
          <table className="cz-evolve-tbl">
            <thead>
              <tr><th>{first}</th><th className="is-num">次数</th><th className="is-num">p50</th><th className="is-num">p95</th><th className="is-num">错误率</th></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key}>
                  <td title={r.key}>{r.key}</td>
                  <td className="is-num">{r.count}</td>
                  <td className="is-num">{fmtMs(r.p50)}</td>
                  <td className="is-num">{fmtMs(r.p95)}</td>
                  <td className={`is-num${r.errors > 0 ? ' is-bad' : ''}`}>{fmtRate(r.errors, r.count)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function CallList({ title, calls, empty, onJump }: { title: string; calls: ToolCallRecord[]; empty: string; onJump: (id: string) => void }) {
  return (
    <section className="cz-evolve-sec">
      <h3 className="cz-evolve-sec__title">{title}{calls.length > 0 && <em>{calls.length}</em>}</h3>
      {calls.length === 0 ? (
        <div className="cz-evolve-sec__empty">{empty}</div>
      ) : (
        <div className="cz-evolve-calls">
          {calls.map((c) => (
            <div className={`cz-evolve-call is-${c.status}`} key={c.id}>
              <span className="cz-evolve-call__tool">{c.tool}</span>
              <span className="cz-evolve-call__sum" title={c.error ? `${c.summary}\n${c.error}` : c.summary}>
                {c.summary}
                {c.error && <span className="cz-evolve-call__err"> {c.error}</span>}
              </span>
              <span className="cz-evolve-call__dur">{c.status === 'running' ? '运行中' : fmtMs(c.durationMs)}</span>
              <span className="cz-evolve-call__at">{formatAbsoluteTime(c.startedAt)}</span>
              <button type="button" className="cz-evolve-link" onClick={() => onJump(c.sessionId)} title={c.sessionId}>
                <Icon name="open" size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
