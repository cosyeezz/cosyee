// 「系统任务」页签：服务端所有后台定时逻辑的实时清单（统一调度器的 snapshot）。
// 顶部四个数字（总数 / 运行中 / 出错 / 已暂停）；下面按模块分组，按对象创建的任务聚合成一行「×N」，点开看实例；
// 任务或实例点开看最近 20 次执行。关键任务（账本落盘、信箱重投）只读；强实时轮询未收编，只做登记展示。
import { useEffect, useMemo, useState } from 'react';
import type { ScheduleJobSnapshot, ScheduleRunRecord } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { IconButton, StatusDot } from '../kit';
import {
  COST_LABEL,
  GROUP_LABEL,
  LANE_LABEL,
  earliestNext,
  formatDuration,
  formatEvery,
  formatUntil,
  formatWhen,
  groupJobs,
  jobTone,
  type JobRow,
} from './taskFormat';

export interface SystemJobsClient {
  history(id: string): Promise<ScheduleRunRecord[]>;
  action(id: string, action: 'pause' | 'resume' | 'run'): Promise<void>;
}

function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return now;
}

function nextText(j: ScheduleJobSnapshot, now: number) {
  if (j.kind === 'observe') return j.intervalMs ? formatEvery(j.intervalMs) : '外部轮询';
  if (j.running) return '运行中';
  if (j.paused) return '已暂停';
  if (!j.enabled) return '未启用';
  if (j.nextAt == null) return '待唤醒';
  return formatUntil(j.nextAt, now);
}

function History({ id, client }: { id: string; client: SystemJobsClient }) {
  const [list, setList] = useState<ScheduleRunRecord[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    client.history(id).then((h) => alive && setList(h)).catch((e) => alive && setErr(e instanceof Error ? e.message : String(e)));
    return () => { alive = false; };
  }, [id, client]);
  if (err) return <p className="cz-tasks-sys__note">取不到执行记录：{err}</p>;
  if (!list) return <p className="cz-tasks-sys__note">加载中…</p>;
  if (!list.length) return <p className="cz-tasks-sys__note">本次启动后还没执行过</p>;
  return (
    <ol className="cz-tasks-sys__hist">
      {[...list].reverse().map((r, i) => (
        <li key={`${r.startedAt}-${i}`}>
          <StatusDot tone={r.status === 'ok' ? 'ok' : r.status === 'skipped' ? 'muted' : 'danger'} />
          <span className="cz-tasks-sys__hist-when">{formatWhen(r.startedAt)}</span>
          <span className="cz-tasks-sys__hist-dur">{r.status === 'skipped' ? '跳过（上次未结束）' : formatDuration(r.endedAt - r.startedAt)}</span>
          {r.error && <span className="cz-tasks-sys__hist-err" title={r.error}>{r.error}</span>}
        </li>
      ))}
    </ol>
  );
}

function JobLine({ row, instance, now, client, busy, onAction }: { row: JobRow; instance?: boolean; now: number; client: SystemJobsClient; busy: string | null; onAction: (id: string, a: 'pause' | 'resume' | 'run') => void }) {
  const [open, setOpen] = useState(false);
  const single = row.jobs.length === 1 ? row.jobs[0] : null;
  const head = single ?? row.jobs[0];
  const observe = head.kind === 'observe';
  const errors = row.jobs.filter((j) => j.lastError).length;
  const running = row.jobs.some((j) => j.running);
  const tone = single ? jobTone(single) : running ? 'accent' : errors ? 'danger' : 'ok';
  const next = single ? nextText(single, now) : (() => { const n = earliestNext(row.jobs); return n == null ? '待唤醒' : formatUntil(n, now); })();
  const lastDur = single?.lastDurationMs ?? null;

  return (
    <li className={`cz-tasks-sys__row${open ? ' is-open' : ''}`}>
      <div className="cz-tasks-sys__line">
        <button type="button" className="cz-tasks-sys__main" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <StatusDot tone={tone} />
          <span className="cz-tasks-sys__title" title={row.title}>
            {row.title}
            {!single && <span className="cz-tasks-sys__count">×{row.jobs.length}</span>}
          </span>
          {observe ? (
            <span className="ui-badge cz-tasks-sys__tag">未收编 · 强实时</span>
          ) : head.critical ? (
            <span className="cz-tasks-sys__lock" title="关键任务，不能暂停"><Icon name="lock" size={12} /></span>
          ) : null}
          {instance && single?.lastError && <span className="cz-tasks-sys__inst-error" title={single.lastError}>出错</span>}
          {!instance && <span className="cz-tasks-sys__meta">{LANE_LABEL[head.lane]} · {COST_LABEL[head.cost]}</span>}
          <span className={`cz-tasks-sys__next${single?.paused ? ' is-muted' : ''}`}>{next}</span>
          {!instance && <span className="cz-tasks-sys__dur">{lastDur != null ? formatDuration(lastDur) : ''}</span>}
        </button>
        <span className="cz-tasks-sys__acts">
          {single && !observe && !single.critical && (
            <>
              {!single.paused && (
                <IconButton size="sm" aria-label={`立即运行 ${row.title}`} title="立即运行" disabled={busy === single.id || single.running} onClick={() => onAction(single.id, 'run')}>
                  <Icon name="play" size={13} />
                </IconButton>
              )}
              <IconButton
                size="sm"
                aria-label={single.paused ? `恢复 ${row.title}` : `暂停 ${row.title}`}
                title={single.paused ? '恢复' : '暂停'}
                disabled={busy === single.id}
                onClick={() => onAction(single.id, single.paused ? 'resume' : 'pause')}
              >
                <Icon name={single.paused ? 'restore' : 'pause'} size={13} />
              </IconButton>
            </>
          )}
        </span>
      </div>
      {open && (
        <div className="cz-tasks-sys__detail">
          {head.note && <p className="cz-tasks-sys__note">{head.note}</p>}
          {single?.lastError && <p className="cz-tasks-sys__err">{single.lastError}</p>}
          {single ? (
            !observe && <History id={single.id} client={client} />
          ) : (
            <ul className="cz-tasks-sys__inst">
              {row.jobs.map((j, i) => (
                <JobLine
                  key={j.id}
                  row={{ ...row, title: row.instanceTitles?.[i] ?? (j.title === row.title ? j.key ?? j.id : j.title), jobs: [j] }}
                  instance
                  now={now}
                  client={client}
                  busy={busy}
                  onAction={onAction}
                />
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

export function SystemJobs({ jobs, error, client, onChanged }: { jobs: ScheduleJobSnapshot[] | null; error: string | null; client: SystemJobsClient; onChanged: () => void }) {
  const now = useNow();
  const [busy, setBusy] = useState<string | null>(null);
  const [actErr, setActErr] = useState<string | null>(null);
  const groups = useMemo(() => (jobs ? groupJobs(jobs) : []), [jobs]);
  const stats = useMemo(() => {
    const list = (jobs ?? []).filter((j) => j.group !== 'user');
    return {
      total: list.length,
      running: list.filter((j) => j.running).length,
      errors: list.filter((j) => j.lastError).length,
      paused: list.filter((j) => j.paused).length,
    };
  }, [jobs]);

  const act = (id: string, a: 'pause' | 'resume' | 'run') => {
    setBusy(id);
    setActErr(null);
    client.action(id, a)
      .then(onChanged)
      .catch((e) => setActErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(null));
  };

  if (error && !jobs) return <div className="cz-tasks-empty"><p className="cz-tasks-empty__title">取不到系统任务</p><p className="cz-tasks-empty__desc">{error}</p></div>;
  if (!jobs) {
    return (
      <div className="cz-tasks-sys" aria-busy="true">
        {[0, 1, 2, 3, 4].map((i) => <div key={i} className="ui-skeleton cz-tasks-runs__skel" />)}
      </div>
    );
  }

  return (
    <div className="cz-tasks-sys">
      <div className="cz-tasks-sys__stats">
        <div className="cz-tasks-stat"><span className="cz-tasks-stat__n">{stats.total}</span><span className="cz-tasks-stat__l">后台任务</span></div>
        <div className="cz-tasks-stat"><span className="cz-tasks-stat__n">{stats.running}</span><span className="cz-tasks-stat__l">运行中</span></div>
        <div className={`cz-tasks-stat${stats.errors ? ' is-danger' : ''}`}><span className="cz-tasks-stat__n">{stats.errors}</span><span className="cz-tasks-stat__l">最近出错</span></div>
        <div className="cz-tasks-stat"><span className="cz-tasks-stat__n">{stats.paused}</span><span className="cz-tasks-stat__l">已暂停</span></div>
      </div>
      {actErr && <p className="cz-tasks-sys__err" role="alert">{actErr}</p>}
      {groups.map((g) => (
        <section key={g.group} className="cz-tasks-sys__group">
          <h3 className="cz-tasks-sys__gh">{GROUP_LABEL[g.group]}</h3>
          <ul className="cz-tasks-sys__list">
            {g.rows.map((row) => <JobLine key={row.baseId} row={row} now={now} client={client} busy={busy} onAction={act} />)}
          </ul>
        </section>
      ))}
    </div>
  );
}
