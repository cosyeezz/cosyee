// 工具箱「定时任务」：居中模态，两个页签。
// 我的任务：左列表（状态点 + 名称 + 触发方式 + 下次运行）、右详情（关键数字、配置摘要、运行历史、操作）；≤600px 只显示一栏，选中进详情。
// 系统任务：服务端统一调度器里的全部后台定时逻辑（见 SystemJobs）。
// 数据经 TasksClient 取（默认走 api.schedule*），收到 schedule.changed 或断线重连时重新拉取；dev 预览页注入假 client。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ScheduleJobSnapshot, ScheduleRunRecord, ScheduleTask, ScheduleTaskRun, ScheduleTaskSpec } from '@cosyee/shared';
import { api, socket } from '../../core/api';
import { Icon } from '../icons/Icon';
import { Button, IconButton, SegmentedControl, StatusDot } from '../kit';
import { ConfirmActionButton } from '../sidebar/ActionButtons';
import { useDismiss } from '../sidebar/useDismiss';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import { inertLeaving, useAlwaysPresence } from '../twofa/motion';
import { useMediaQuery } from '../layout/useMediaQuery';
import { SystemJobs } from './SystemJobs';
import { TaskForm } from './TaskForm';
import type { ModelSources } from '../context/ModelRoutePicker';
import { TaskRuns } from './TaskRuns';
import { KIND_META, defaultSpec, describeCron, describeTrigger, formatUntil, formatWhen, taskStatus } from './taskFormat';
import type { TaskSessionOption } from './types';
import './TasksPanel.css';

export interface TasksClient {
  list(): Promise<ScheduleTask[]>;
  create(spec: ScheduleTaskSpec): Promise<ScheduleTask>;
  update(id: string, spec: ScheduleTaskSpec): Promise<ScheduleTask>;
  remove(id: string): Promise<void>;
  pause(id: string): Promise<void>;
  resume(id: string): Promise<void>;
  runNow(id: string): Promise<void>;
  runs(id: string, limit?: number): Promise<ScheduleTaskRun[]>;
  runDetail(runId: string): Promise<ScheduleTaskRun>;
  cronPreview(expr: string, n?: number): Promise<number[]>;
  internal(): Promise<ScheduleJobSnapshot[]>;
  internalHistory(id: string): Promise<ScheduleRunRecord[]>;
  internalAction(id: string, action: 'pause' | 'resume' | 'run'): Promise<void>;
  machines?(): Promise<string[]>;
  /** 订阅变更推送，返回取消函数 */
  subscribe?(onChange: () => void): () => void;
}

const defaultClient: TasksClient = {
  list: () => api.scheduleTasks(),
  create: (spec) => api.scheduleCreate(spec),
  update: (id, spec) => api.scheduleUpdate(id, spec),
  remove: (id) => api.scheduleDelete(id),
  pause: (id) => api.schedulePause(id),
  resume: (id) => api.scheduleResume(id),
  runNow: (id) => api.scheduleRunNow(id),
  runs: (id, limit) => api.scheduleRuns(id, limit),
  runDetail: (runId) => api.scheduleRunDetail(runId),
  cronPreview: (expr, n) => api.scheduleCronPreview(expr, n),
  internal: () => api.scheduleInternal(),
  internalHistory: (id) => api.scheduleInternalHistory(id),
  internalAction: (id, action) => api.scheduleInternalAction(id, action),
  subscribe: (onChange) => {
    const off1 = socket.on((m) => { if (m.t === 'schedule.changed') onChange(); });
    const off2 = socket.onReconnect(onChange);
    return () => { off1(); off2(); };
  },
};

export interface TasksPanelProps {
  open: boolean;
  onClose: () => void;
  sessions: TaskSessionOption[];
  modelSources: ModelSources | null;
  onOpenSession?: (sessionId: string) => void;
  /** 新建任务时默认的「原会话」（通知发回、提醒目标） */
  currentSessionId?: string;
  client?: TasksClient;
  /** 预览页用：初始页签 */
  initialTab?: Tab;
}

type Tab = 'mine' | 'system';
const TABS = [
  { value: 'mine', label: '我的任务' },
  { value: 'system', label: '系统任务' },
] as const;

const TRIGGERS = 'cosyee-titlebar, [data-toolbox-trigger], .cz-shell__expand';
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function useNow(ms: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return now;
}

function nextLine(task: ScheduleTask, now: number): string {
  const s = task.state;
  if (s.lastStatus === 'running') return '正在运行';
  if (!task.spec.enabled) return s.stoppedReason ?? '已暂停';
  if (s.nextAt == null) return '不再运行';
  return `${formatUntil(s.nextAt, now)}`;
}

/** 配置摘要：一行一项，只列和默认不同、对理解任务有用的 */
function summaryRows(task: ScheduleTask, sessions: TaskSessionOption[]): { k: string; v: string; mono?: boolean }[] {
  const { spec } = task;
  const p = spec.payload;
  const sessionName = (id?: string) => sessions.find((s) => s.id === id)?.title || (id ? '（会话已不存在）' : '—');
  const rows: { k: string; v: string; mono?: boolean }[] = [];
  const t = spec.trigger;
  rows.push({ k: '触发', v: t.type === 'cron' ? `${describeCron(t.expr)}（${t.expr}）` : describeTrigger(t) });
  if (spec.window) {
    const days = spec.window.days ? `周${spec.window.days.map((d) => '日一二三四五六'[d]).join('')} ` : '';
    rows.push({ k: '时段', v: `${days}${spec.window.start}–${spec.window.end}` });
  }
  if (p.kind === 'script') {
    rows.push({ k: p.shell === 'pwsh' ? 'PowerShell' : 'Bash', v: p.command, mono: true });
    if (p.cwd) rows.push({ k: '目录', v: p.cwd, mono: true });
    if (p.vaultRefs?.length) rows.push({ k: '凭据', v: p.vaultRefs.map((r) => r.env).join('、') });
  } else if (p.kind === 'remind') {
    rows.push({ k: '发到', v: sessionName(p.sessionId) });
    rows.push({ k: '内容', v: p.text });
  } else {
    rows.push({ k: '提示词', v: p.prompt });
    rows.push({ k: '运行', v: [p.backend, p.model || '账号默认模型', p.effort, p.readOnly ? '只读' : ''].filter(Boolean).join(' · ') });
    rows.push({ k: '会话', v: p.session === 'reuse' ? `复用「${sessionName(p.sessionId)}」` : `每次新开 · ${p.cwd}` });
  }
  const judge = { exit: '退出码为 0 算成功', match: `输出匹配 /${spec.judge.type === 'match' ? spec.judge.pattern : ''}/`, report: '智能体主动汇报', change: '输出有变化才算有事' }[spec.judge.type];
  if (p.kind !== 'remind') rows.push({ k: '判定', v: judge });
  const stops = [
    spec.stop.onSuccess ? '成功一次即停' : '',
    spec.stop.maxRuns ? `最多 ${spec.stop.maxRuns} 次` : '',
    spec.stop.until ? `${formatWhen(spec.stop.until)} 截止` : '',
    spec.stop.maxConsecutiveFailures ? `连续失败 ${spec.stop.maxConsecutiveFailures} 次暂停` : '',
  ].filter(Boolean);
  if (stops.length) rows.push({ k: '停止', v: stops.join('，') });
  if (spec.machine) rows.push({ k: '机器', v: spec.machine });
  return rows;
}

export default function TasksPanel({ open, onClose, sessions, modelSources, onOpenSession, currentSessionId, client = defaultClient, initialTab = 'mine' }: TasksPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = useAlwaysPresence(open, panelRef, 140);
  const narrow = useMediaQuery('(max-width: 600px)');
  const now = useNow(15_000);

  const [tab, setTab] = useState<Tab>(initialTab);
  const [tasks, setTasks] = useState<ScheduleTask[] | null>(null);
  const [jobs, setJobs] = useState<ScheduleJobSnapshot[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [jobsErr, setJobsErr] = useState<string | null>(null);
  const [selId, setSelId] = useState<string | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [runs, setRuns] = useState<ScheduleTaskRun[] | null>(null);
  const [runsLoading, setRunsLoading] = useState(false);
  const [form, setForm] = useState<{ spec: ScheduleTaskSpec; id?: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actErr, setActErr] = useState<string | null>(null);
  const [machines, setMachines] = useState<string[]>([]);

  // 表单对话框开着时，面板自身不响应外部点击 / 焦点圈（交给对话框）
  useFocusTrap(panelRef, open && !leaving && !form);
  useDismiss(open && !leaving && !form, panelRef, onClose, { ignore: TRIGGERS });

  const loadTasks = useCallback(() => {
    client.list()
      .then((list) => { setTasks(list); setErr(null); })
      .catch((e) => setErr(errText(e)));
  }, [client]);
  const loadJobs = useCallback(() => {
    client.internal()
      .then((list) => { setJobs(list); setJobsErr(null); })
      .catch((e) => setJobsErr(errText(e)));
  }, [client]);

  const selected = useMemo(() => tasks?.find((t) => t.id === selId) ?? null, [tasks, selId]);

  const loadRuns = useCallback((id: string) => {
    setRunsLoading(true);
    client.runs(id, 50)
      .then((r) => setRuns(r))
      .catch(() => setRuns((cur) => cur ?? []))
      .finally(() => setRunsLoading(false));
  }, [client]);

  const selRef = useRef<string | null>(null);
  selRef.current = selId;
  const refresh = useCallback(() => {
    loadTasks();
    loadJobs();
    if (selRef.current) loadRuns(selRef.current);
  }, [loadTasks, loadJobs, loadRuns]);

  useEffect(() => {
    if (!open) return;
    refresh();
    client.machines?.().then(setMachines).catch(() => {});
    return client.subscribe?.(refresh);
  }, [open, client, refresh]);

  // 系统任务页签每 5 秒刷新一次（运行中 / 下次运行在变）；只在可见时轮询
  useEffect(() => {
    if (!open || tab !== 'system') return;
    const t = window.setInterval(loadJobs, 5000);
    return () => window.clearInterval(t);
  }, [open, tab, loadJobs]);

  // 默认选中第一个；被删后换到第一个
  useEffect(() => {
    if (!tasks) return;
    if (!selId || !tasks.some((t) => t.id === selId)) setSelId(tasks[0]?.id ?? null);
  }, [tasks, selId]);

  useEffect(() => {
    setRuns(null);
    if (selId) loadRuns(selId);
  }, [selId, loadRuns]);

  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setActErr(null);
    try {
      await fn();
      refresh();
    } catch (e) {
      setActErr(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const submitForm = async (spec: ScheduleTaskSpec) => {
    const saved = form?.id ? await client.update(form.id, spec) : await client.create(spec);
    setForm(null);
    setSelId(saved.id);
    if (narrow) setDetailOpen(true);
    refresh();
  };

  const previewCron = useCallback((expr: string) => client.cronPreview(expr, 3), [client]);

  const newTask = () => {
    const cur = sessions.find((s) => s.id === currentSessionId);
    setForm({ spec: defaultSpec({ sessionId: currentSessionId, cwd: cur?.cwd }) });
  };

  if (!mounted) return null;

  const stat = selected ? taskStatus(selected) : null;
  const showList = !narrow || !detailOpen;
  const showDetail = !narrow || detailOpen;
  const activeCount = tasks?.filter((t) => t.spec.enabled && t.state.nextAt != null).length ?? 0;
  const soonest = tasks?.filter((t) => t.spec.enabled && t.state.nextAt != null).sort((a, b) => a.state.nextAt! - b.state.nextAt!)[0];

  return createPortal(
    <div className={`cz-tasks-scrim${leaving ? ' is-leaving' : ''}`}>
      <div ref={panelRef} className={`cz-tasks${leaving ? ' is-leaving' : ''}`} role="dialog" aria-modal="true" aria-label="定时任务" {...inertLeaving(leaving)}>
        <header className="cz-tasks-head">
          <span className="cz-tasks-head__ic"><Icon name="schedule" size={17} /></span>
          <div className="cz-tasks-head__info">
            <div className="cz-tasks-head__title">定时任务</div>
            <div className="cz-tasks-head__sub">
              {tab === 'system'
                ? '服务端所有后台定时逻辑，统一排队限流'
                : activeCount
                  ? `${activeCount} 个在排期${soonest ? ` · 最近：${soonest.spec.name} ${formatUntil(soonest.state.nextAt!, now)}` : ''}`
                  : '按时运行脚本、提醒会话或让智能体做例行检查'}
            </div>
          </div>
          <SegmentedControl size="sm" items={TABS} value={tab} onChange={setTab} aria-label="页签" className="cz-tasks-head__tabs" />
          <IconButton onClick={onClose} title="关闭" aria-label="关闭定时任务"><Icon name="close" size={16} /></IconButton>
        </header>

        {tab === 'system' ? (
          <div className="cz-tasks-body is-single">
            <SystemJobs
              jobs={jobs}
              error={jobsErr}
              onChanged={loadJobs}
              client={{ history: (id) => client.internalHistory(id), action: (id, a) => client.internalAction(id, a) }}
            />
          </div>
        ) : err && !tasks ? (
          <div className="cz-tasks-body is-single">
            <div className="cz-tasks-empty">
              <p className="cz-tasks-empty__title">取不到任务列表</p>
              <p className="cz-tasks-empty__desc">{err}</p>
              <Button onClick={loadTasks}><Icon name="refresh" size={14} />重试</Button>
            </div>
          </div>
        ) : tasks && !tasks.length ? (
          <div className="cz-tasks-body is-single">
            <div className="cz-tasks-empty">
              <span className="cz-tasks-empty__ic"><Icon name="schedule" size={22} /></span>
              <p className="cz-tasks-empty__title">还没有定时任务</p>
              <p className="cz-tasks-empty__desc">定时跑脚本（抢机、保活、巡检）、到点提醒某个会话，或让智能体做例行检查。也可以直接在对话里让 AI 帮你建。</p>
              <Button variant="primary" onClick={newTask}><Icon name="plus" size={14} />新建任务</Button>
            </div>
          </div>
        ) : (
          <div className="cz-tasks-body">
            {showList && (
              <aside className="cz-tasks-list">
                <div className="cz-tasks-list__top">
                  <Button size="sm" variant="primary" onClick={newTask}><Icon name="plus" size={13} />新建任务</Button>
                </div>
                <ul className="cz-tasks-list__items" aria-label="任务列表">
                  {!tasks && [0, 1, 2].map((i) => <li key={i} className="ui-skeleton cz-tasks-list__skel" />)}
                  {tasks?.map((t) => {
                    const st = taskStatus(t);
                    return (
                      <li key={t.id}>
                        <button
                          type="button"
                          className={`cz-tasks-item${t.id === selId ? ' is-selected' : ''}${!t.spec.enabled ? ' is-off' : ''}`}
                          aria-current={t.id === selId || undefined}
                          onClick={() => { setSelId(t.id); if (narrow) setDetailOpen(true); }}
                        >
                          <span className="cz-tasks-item__ic"><Icon name={KIND_META[t.spec.payload.kind].icon} size={14} /></span>
                          <span className="cz-tasks-item__main">
                            <span className="cz-tasks-item__name">{t.spec.name}</span>
                            <span className="cz-tasks-item__sub">{describeTrigger(t.spec.trigger, now)} · {nextLine(t, now)}</span>
                          </span>
                          <StatusDot tone={st.tone} title={st.label} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </aside>
            )}
            {showDetail && selected && stat && (
              <section className="cz-tasks-detail" aria-label={selected.spec.name}>
                <div className="cz-tasks-detail__head">
                  {narrow && (
                    <IconButton size="sm" aria-label="返回列表" title="返回" onClick={() => setDetailOpen(false)}><Icon name="chevron-left" size={14} /></IconButton>
                  )}
                  <div className="cz-tasks-detail__titles">
                    <h2 className="cz-tasks-detail__name">{selected.spec.name}</h2>
                    <span className={`cz-tasks-detail__state is-${stat.tone}`}><StatusDot tone={stat.tone} />{stat.label}{selected.state.stoppedReason ? ` · ${selected.state.stoppedReason}` : ''}</span>
                  </div>
                  <div className="cz-tasks-detail__acts">
                    <Button size="sm" loading={busy === 'run'} disabled={selected.state.lastStatus === 'running'} onClick={() => void act('run', () => client.runNow(selected.id))}>
                      <Icon name="play" size={13} />立即运行
                    </Button>
                    <IconButton
                      size="sm"
                      variant="neutral"
                      aria-label={selected.spec.enabled ? '暂停' : '恢复'}
                      title={selected.spec.enabled ? '暂停' : '恢复'}
                      disabled={busy === 'toggle'}
                      onClick={() => void act('toggle', () => (selected.spec.enabled ? client.pause(selected.id) : client.resume(selected.id)))}
                    >
                      <Icon name={selected.spec.enabled ? 'pause' : 'play'} size={13} />
                    </IconButton>
                    <IconButton size="sm" variant="neutral" aria-label="编辑" title="编辑" onClick={() => setForm({ spec: selected.spec, id: selected.id })}>
                      <Icon name="pencil" size={13} />
                    </IconButton>
                    <ConfirmActionButton
                      icon="trash"
                      label="删除任务"
                      confirmText={`删除「${selected.spec.name}」？`}
                      note="运行记录一起删除，不能恢复"
                      requireConfirm
                      onConfirm={() => void act('del', () => client.remove(selected.id))}
                    />
                  </div>
                </div>
                {actErr && <p className="cz-tasks-detail__err" role="alert">{actErr}</p>}

                <div className="cz-tasks-detail__scroll">
                  <div className="cz-tasks-kpis">
                    <div className="cz-tasks-kpi is-main">
                      <span className="cz-tasks-kpi__l">下次运行</span>
                      <span className="cz-tasks-kpi__n">{selected.spec.enabled && selected.state.nextAt != null ? formatWhen(selected.state.nextAt, now) : '—'}</span>
                      {selected.spec.enabled && selected.state.nextAt != null && <span className="cz-tasks-kpi__s">{formatUntil(selected.state.nextAt, now)}</span>}
                    </div>
                    <div className="cz-tasks-kpi">
                      <span className="cz-tasks-kpi__l">已运行</span>
                      <span className="cz-tasks-kpi__n">{selected.state.runCount}<small> 次</small></span>
                      {selected.state.lastRunAt && <span className="cz-tasks-kpi__s">上次 {formatWhen(selected.state.lastRunAt, now)}</span>}
                    </div>
                    <div className={`cz-tasks-kpi${selected.state.consecutiveFailures ? ' is-danger' : ''}`}>
                      <span className="cz-tasks-kpi__l">连续失败</span>
                      <span className="cz-tasks-kpi__n">{selected.state.consecutiveFailures}<small> 次</small></span>
                      {selected.spec.stop.maxConsecutiveFailures && <span className="cz-tasks-kpi__s">到 {selected.spec.stop.maxConsecutiveFailures} 次暂停</span>}
                    </div>
                  </div>

                  <dl className="cz-tasks-spec">
                    <div className="cz-tasks-spec__row">
                      <dt>类型</dt>
                      <dd>{KIND_META[selected.spec.payload.kind].label}</dd>
                    </div>
                    {summaryRows(selected, sessions).map((r) => (
                      <div key={r.k} className="cz-tasks-spec__row">
                        <dt>{r.k}</dt>
                        <dd className={r.mono ? 'cz-tasks-mono' : undefined}>{r.v}</dd>
                      </div>
                    ))}
                  </dl>

                  <h3 className="cz-tasks-detail__h">运行记录</h3>
                  <TaskRuns runs={runs} loading={runsLoading} loadDetail={(id) => client.runDetail(id)} onOpenSession={onOpenSession} />
                </div>
              </section>
            )}
          </div>
        )}
      </div>
      {form && (
        <TaskForm
          initial={form.spec}
          editing={!!form.id}
          modelSources={modelSources}
          sessions={sessions}
          machines={machines}
          previewCron={previewCron}
          onSubmit={submitForm}
          onClose={() => setForm(null)}
        />
      )}
    </div>,
    document.body,
  );
}
