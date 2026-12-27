// 新建 / 编辑定时任务的表单对话框。四段：做什么 → 什么时候 → 怎么算成功、何时停 → 通知谁；时段窗口、超时等收在「更多选项」。
// 类型切换时 payload 换成该类型的默认值、判定方式跟着换；cron 输入时防抖请求服务端预览接下来 3 次的运行时间。
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  ScheduleJudge,
  ScheduleNotifyChannel,
  ScheduleNotifyEvent,
  ScheduleTaskPayload,
  ScheduleTaskSpec,
  ScheduleVaultRef,
} from '@cosyee/shared';
import { scheduledViaSession } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { Button, Chip, Dialog, IconButton, SegmentedControl, Select, Switch, TextField } from '../kit';
import type { ModelSources } from '../context/ModelRoutePicker';
import { AgentRoutePicker } from './AgentRoutePicker';
import { SessionSelect } from './SessionSelect';
import {
  UNIT_MS,
  defaultPayload,
  formatWhen,
  fromLocalInput,
  judgeForKind,
  splitEvery,
  toLocalInput,
  validateSpec,
  type EveryUnit,
  type SpecErrors,
} from './taskFormat';
import type { TaskSessionOption } from './types';

type Kind = ScheduleTaskPayload['kind'];

const KIND_ITEMS = [
  { value: 'script', label: '脚本' },
  { value: 'remind', label: '提醒' },
  { value: 'agent', label: '智能体' },
] as const;
const TRIGGER_ITEMS = [
  { value: 'interval', label: '间隔' },
  { value: 'cron', label: 'Cron' },
  { value: 'once', label: '单次' },
] as const;
const UNIT_OPTIONS = [
  { value: 's', label: '秒' },
  { value: 'm', label: '分钟' },
  { value: 'h', label: '小时' },
  { value: 'd', label: '天' },
];
const JUDGE_OPTIONS = [
  { value: 'exit', label: '退出码为 0 算成功' },
  { value: 'match', label: '输出匹配正则算成功' },
  { value: 'report', label: '智能体主动汇报' },
  { value: 'change', label: '输出有变化才算有事' },
];
const CRON_PRESETS = [
  { expr: '0 * * * *', label: '每小时' },
  { expr: '0 9 * * *', label: '每天 9:00' },
  { expr: '0 9 * * 1-5', label: '工作日 9:00' },
  { expr: '*/10 * * * *', label: '每 10 分钟' },
];
const EVENTS: { value: ScheduleNotifyEvent; label: string }[] = [
  { value: 'success', label: '成功' },
  { value: 'attention', label: '需要介入' },
  { value: 'failure', label: '失败' },
  { value: 'stopped', label: '自动停止' },
];
const CHANNELS: { value: ScheduleNotifyChannel; label: string }[] = [
  { value: 'app', label: '应用内' },
  { value: 'session', label: '发回会话' },
  { value: 'system', label: '系统通知' },
];
const DAYS = ['日', '一', '二', '三', '四', '五', '六'];
/** Radix Select 不允许空字符串当选项值 */
const LOCAL = '__local__';

export interface TaskFormProps {
  /** 编辑时传原配置；新建传默认配置 */
  initial: ScheduleTaskSpec;
  editing: boolean;
  modelSources: ModelSources | null;
  sessions: readonly TaskSessionOption[];
  machines?: readonly string[];
  previewCron(expr: string): Promise<number[]>;
  onSubmit(spec: ScheduleTaskSpec): Promise<void>;
  onClose(): void;
}

function Field({ label, htmlFor, error, hint, children, wide }: { label: string; htmlFor?: string; error?: string; hint?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <div className={`ui-field cz-tasks-form__field${wide ? ' is-wide' : ''}${error ? ' is-invalid' : ''}`}>
      <label className="cz-tasks-form__label" htmlFor={htmlFor}>{label}</label>
      {children}
      {error ? <span className="ui-field__error">{error}</span> : hint ? <span className="ui-field__hint">{hint}</span> : null}
    </div>
  );
}

const toggle = <T,>(list: readonly T[], v: T): T[] => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

export function TaskForm({ initial, editing, modelSources, sessions, machines, previewCron, onSubmit, onClose }: TaskFormProps) {
  const [spec, setSpec] = useState<ScheduleTaskSpec>(initial);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [more, setMore] = useState(() => !!(initial.window || initial.timeoutMs || initial.machine || initial.stop.until));
  const [every, setEvery] = useState(() => splitEvery(initial.trigger.type === 'interval' ? initial.trigger.everyMs : 5 * 60_000));
  const [cronTimes, setCronTimes] = useState<{ expr: string; times: number[]; error?: string } | null>(null);
  const dirty = useMemo(() => JSON.stringify(spec) !== JSON.stringify(initial), [spec, initial]);
  const errors: SpecErrors = touched ? validateSpec(spec) : {};
  const p = spec.payload;
  const t = spec.trigger;
  const set = (patch: Partial<ScheduleTaskSpec>) => setSpec((s) => ({ ...s, ...patch }));
  const setPayload = (next: ScheduleTaskPayload) => setSpec((s) => ({ ...s, payload: next }));

  const ctx = { sessionId: initial.originSessionId, cwd: sessions[0]?.cwd };
  const changeKind = (kind: Kind) => {
    if (kind === p.kind) return;
    setSpec((s) => ({ ...s, payload: defaultPayload(kind, ctx), judge: judgeForKind(kind) }));
  };

  // cron 预览：输入停 300ms 后问服务端（服务端与调度器同一套解析，结果最可信）
  const cronExpr = t.type === 'cron' ? t.expr.trim() : '';
  const seq = useRef(0);
  useEffect(() => {
    if (!cronExpr) { setCronTimes(null); return; }
    const my = ++seq.current;
    const timer = window.setTimeout(() => {
      previewCron(cronExpr)
        .then((times) => { if (my === seq.current) setCronTimes({ expr: cronExpr, times }); })
        .catch((e) => { if (my === seq.current) setCronTimes({ expr: cronExpr, times: [], error: e instanceof Error ? e.message : String(e) }); });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [cronExpr, previewCron]);

  const submit = async () => {
    setTouched(true);
    const errs = validateSpec(spec);
    if (Object.keys(errs).length || (t.type === 'cron' && cronTimes?.error)) return;
    setBusy(true);
    setErr(null);
    try {
      await onSubmit({ ...spec, name: spec.name.trim() });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  const vaultRefs = p.kind === 'script' ? p.vaultRefs ?? [] : [];
  const setVault = (refs: ScheduleVaultRef[]) => p.kind === 'script' && setPayload({ ...p, vaultRefs: refs.length ? refs : undefined });
  const judgeOptions = JUDGE_OPTIONS.filter((o) => (p.kind === 'agent' ? o.value !== 'exit' && o.value !== 'match' : o.value !== 'report'));
  const notifySession = spec.notify.channels.includes('session');

  return (
    <Dialog
      title={editing ? '编辑定时任务' : '新建定时任务'}
      size="lg"
      dismiss="form"
      busy={busy}
      guard={dirty ? { text: '放弃这次修改？', keep: '继续编辑', discard: '放弃' } : null}
      onClose={onClose}
      className="cz-tasks-form"
      footer={(d) => (
        <>
          {err && <span className="cz-tasks-form__err" role="alert">{err}</span>}
          <Button variant="ghost" onClick={() => d.close()}>取消</Button>
          <Button variant="primary" loading={busy} onClick={() => void submit()}>{editing ? '保存' : '创建任务'}</Button>
        </>
      )}
    >
      <form className="cz-tasks-form__body" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        {/* ── 做什么 ── */}
        <section className="cz-tasks-form__sec">
          <Field label="名称" htmlFor="cz-task-name" error={errors.name}>
            <TextField id="cz-task-name" data-autofocus value={spec.name} invalid={!!errors.name} placeholder="例如：Oracle ARM 抢机" maxLength={80} onChange={(e) => set({ name: e.target.value })} />
          </Field>
          <Field label="类型">
            <SegmentedControl size="sm" items={KIND_ITEMS} value={p.kind} onChange={changeKind} aria-label="任务类型" />
          </Field>

          {p.kind === 'script' && (
            <>
              <Field label="命令" htmlFor="cz-task-cmd" error={errors.command} wide>
                <div className="cz-tasks-form__cmd">
                  <SegmentedControl size="sm" items={[{ value: 'pwsh', label: 'PowerShell' }, { value: 'bash', label: 'Bash' }]} value={p.shell} onChange={(shell) => setPayload({ ...p, shell })} aria-label="Shell" />
                  <textarea id="cz-task-cmd" className="ui-textarea cz-tasks-form__code" rows={4} spellCheck={false} value={p.command} aria-invalid={!!errors.command || undefined} placeholder={p.shell === 'pwsh' ? 'oci compute instance launch …' : 'curl -fsS https://…'} onChange={(e) => setPayload({ ...p, command: e.target.value })} />
                </div>
              </Field>
              <Field label="工作目录" htmlFor="cz-task-cwd" hint="留空用服务启动目录" wide>
                <TextField id="cz-task-cwd" value={p.cwd ?? ''} placeholder="F:/projects/oracle" onChange={(e) => setPayload({ ...p, cwd: e.target.value || undefined })} />
              </Field>
              <Field label="凭据注入" error={errors.vault} hint="从隐私取值注入成环境变量，明文不会写进运行记录" wide>
                <div className="cz-tasks-vault">
                  {vaultRefs.map((r, i) => (
                    <div key={i} className="cz-tasks-vault__row">
                      <TextField size="sm" value={r.itemId} placeholder="条目 ID" aria-label="隐私条目 ID" onChange={(e) => setVault(vaultRefs.map((x, j) => (j === i ? { ...x, itemId: e.target.value } : x)))} />
                      <TextField size="sm" value={r.key} placeholder="字段" aria-label="字段名" onChange={(e) => setVault(vaultRefs.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))} />
                      <TextField size="sm" className="cz-tasks-mono" value={r.env} placeholder="ENV_NAME" aria-label="环境变量名" onChange={(e) => setVault(vaultRefs.map((x, j) => (j === i ? { ...x, env: e.target.value.toUpperCase() } : x)))} />
                      <IconButton size="sm" aria-label="移除这条凭据" title="移除" onClick={() => setVault(vaultRefs.filter((_, j) => j !== i))}><Icon name="close" size={13} /></IconButton>
                    </div>
                  ))}
                  <Button size="sm" variant="ghost" onClick={() => setVault([...vaultRefs, { itemId: '', key: '', env: '' }])}><Icon name="plus" size={13} />添加凭据</Button>
                </div>
              </Field>
            </>
          )}

          {p.kind === 'remind' && (
            <>
              <Field label="发到会话" error={errors.session} wide>
                <SessionSelect value={p.sessionId} sessions={sessions} invalid={!!errors.session} onChange={(sessionId) => setPayload({ ...p, sessionId })} />
              </Field>
              <Field label="提醒内容" htmlFor="cz-task-text" error={errors.text} wide>
                <textarea id="cz-task-text" className="ui-textarea" rows={3} value={p.text} aria-invalid={!!errors.text || undefined} placeholder="该检查 Oracle 实例是否创建成功了" onChange={(e) => setPayload({ ...p, text: e.target.value })} />
              </Field>
            </>
          )}

          {p.kind === 'agent' && (
            <>
              <Field label="每次要做的事" htmlFor="cz-task-prompt" error={errors.prompt} hint="运行时会自动附上汇报说明，权限固定为自动；需要人工处理时会标记「需要介入」并通知你" wide>
                <textarea id="cz-task-prompt" className="ui-textarea" rows={4} value={p.prompt} aria-invalid={!!errors.prompt || undefined} placeholder="检查仓库 CI 是否有失败的流水线，有就总结原因" onChange={(e) => setPayload({ ...p, prompt: e.target.value })} />
              </Field>
              <Field label="运行配置" wide>
                <AgentRoutePicker value={p} onChange={setPayload} modelSources={modelSources} newTask={!editing} />
              </Field>
              <Field label="会话">
                <SegmentedControl size="sm" items={[{ value: 'new', label: '每次新开' }, { value: 'reuse', label: '复用一个' }]} value={p.session} onChange={(session) => setPayload({ ...p, session })} aria-label="会话方式" />
              </Field>
              {p.session === 'reuse' ? (
                <Field label="复用的会话" error={errors.session}>
                  <SessionSelect value={p.sessionId ?? ''} sessions={sessions} invalid={!!errors.session} onChange={(sessionId) => setPayload({ ...p, sessionId })} />
                </Field>
              ) : (
                <Field label="工作目录" htmlFor="cz-task-acwd" error={errors.cwd}>
                  <TextField id="cz-task-acwd" value={p.cwd} invalid={!!errors.cwd} placeholder="F:/projects/app" onChange={(e) => setPayload({ ...p, cwd: e.target.value })} />
                </Field>
              )}
              {!scheduledViaSession(p.backend) && (
                <label className="cz-tasks-form__switch">
                  <Switch size="sm" checked={!!p.readOnly} onCheckedChange={(v) => setPayload({ ...p, readOnly: v || undefined })} />
                  <span>只读运行（尽力拦写入，不保证拦住）</span>
                </label>
              )}
            </>
          )}
        </section>

        {/* ── 什么时候 ── */}
        <section className="cz-tasks-form__sec">
          <h3 className="cz-tasks-form__h">触发</h3>
          <Field label="方式">
            <SegmentedControl
              size="sm"
              items={TRIGGER_ITEMS}
              value={t.type}
              aria-label="触发方式"
              onChange={(type) => {
                if (type === t.type) return;
                if (type === 'interval') set({ trigger: { type, everyMs: every.n * UNIT_MS[every.unit] }, missed: 'skip' });
                if (type === 'cron') set({ trigger: { type, expr: '0 9 * * *' }, missed: 'once' });
                if (type === 'once') set({ trigger: { type, at: Date.now() + 60 * 60_000 }, missed: 'once' });
              }}
            />
          </Field>
          {t.type === 'interval' && (
            <Field label="每隔" error={errors.every}>
              <div className="cz-tasks-form__every">
                <TextField
                  type="number"
                  min={1}
                  inputMode="numeric"
                  value={String(every.n)}
                  invalid={!!errors.every}
                  aria-label="间隔数值"
                  onChange={(e) => {
                    const n = Math.max(0, Math.floor(Number(e.target.value) || 0));
                    setEvery({ n, unit: every.unit });
                    set({ trigger: { ...t, everyMs: n * UNIT_MS[every.unit] } });
                  }}
                />
                <Select
                  value={every.unit}
                  options={UNIT_OPTIONS}
                  aria-label="间隔单位"
                  onValueChange={(u) => {
                    const unit = u as EveryUnit;
                    setEvery({ n: every.n, unit });
                    set({ trigger: { ...t, everyMs: every.n * UNIT_MS[unit] } });
                  }}
                />
              </div>
            </Field>
          )}
          {t.type === 'cron' && (
            <Field label="Cron 表达式" htmlFor="cz-task-cron" error={errors.cron ?? cronTimes?.error} wide>
              <TextField id="cz-task-cron" className="cz-tasks-mono" value={t.expr} invalid={!!(errors.cron || cronTimes?.error)} placeholder="分 时 日 月 周" spellCheck={false} onChange={(e) => set({ trigger: { type: 'cron', expr: e.target.value } })} />
              <div className="cz-tasks-form__presets">
                {CRON_PRESETS.map((c) => (
                  <Chip key={c.expr} size="sm" selected={t.expr.trim() === c.expr} onClick={() => set({ trigger: { type: 'cron', expr: c.expr } })}>{c.label}</Chip>
                ))}
              </div>
              {cronTimes && !cronTimes.error && cronTimes.times.length > 0 && (
                <ol className="cz-tasks-form__preview" aria-label="接下来的运行时间">
                  {cronTimes.times.map((ts) => <li key={ts}>{formatWhen(ts)}</li>)}
                </ol>
              )}
            </Field>
          )}
          {t.type === 'once' && (
            <Field label="运行时间" htmlFor="cz-task-at" error={errors.at}>
              <TextField id="cz-task-at" type="datetime-local" value={t.at ? toLocalInput(t.at) : ''} invalid={!!errors.at} onChange={(e) => set({ trigger: { type: 'once', at: fromLocalInput(e.target.value) } })} />
            </Field>
          )}
          {t.type !== 'once' && (
            <Field label="错过的运行">
              <SegmentedControl size="sm" items={[{ value: 'skip', label: '跳过' }, { value: 'once', label: '补跑一次' }]} value={spec.missed} onChange={(missed) => set({ missed })} aria-label="错过的运行" />
            </Field>
          )}
        </section>

        {/* ── 结果与停止 ── */}
        <section className="cz-tasks-form__sec">
          <h3 className="cz-tasks-form__h">结果与停止</h3>
          {p.kind !== 'remind' && (
            <Field label="判定" error={errors.pattern} wide={spec.judge.type === 'match'}>
              <Select
                value={spec.judge.type}
                options={judgeOptions}
                aria-label="判定方式"
                onValueChange={(type) => set({ judge: (type === 'match' ? { type, pattern: '' } : { type }) as ScheduleJudge })}
              />
              {spec.judge.type === 'match' && (
                <TextField className="cz-tasks-mono" value={spec.judge.pattern} invalid={!!errors.pattern} placeholder="例如 Created|PROVISIONING" spellCheck={false} aria-label="匹配正则" onChange={(e) => set({ judge: { type: 'match', pattern: e.target.value } })} />
              )}
            </Field>
          )}
          {t.type !== 'once' && (
            <label className="cz-tasks-form__switch is-wide">
              <Switch size="sm" checked={!!spec.stop.onSuccess} onCheckedChange={(v) => set({ stop: { ...spec.stop, onSuccess: v || undefined } })} />
              <span>成功一次后自动停止<em>适合抢机、等待某件事发生</em></span>
            </label>
          )}
          {t.type !== 'once' && (
            <Field label="最多运行" hint="留空不限次数">
              <TextField type="number" min={1} inputMode="numeric" value={spec.stop.maxRuns ? String(spec.stop.maxRuns) : ''} suffix="次" placeholder="不限" aria-label="最多运行次数" onChange={(e) => set({ stop: { ...spec.stop, maxRuns: Math.floor(Number(e.target.value)) || undefined } })} />
            </Field>
          )}
          <Field label="连续失败暂停" hint="达到后自动暂停并通知">
            <TextField type="number" min={1} inputMode="numeric" value={spec.stop.maxConsecutiveFailures ? String(spec.stop.maxConsecutiveFailures) : ''} suffix="次" placeholder="不暂停" aria-label="连续失败多少次后暂停" onChange={(e) => set({ stop: { ...spec.stop, maxConsecutiveFailures: Math.floor(Number(e.target.value)) || undefined } })} />
          </Field>
        </section>

        {/* ── 通知 ── */}
        <section className="cz-tasks-form__sec">
          <h3 className="cz-tasks-form__h">通知</h3>
          <Field label="什么时候" wide>
            <div className="cz-tasks-form__chips" role="group" aria-label="通知时机">
              {EVENTS.map((ev) => (
                <Chip key={ev.value} size="sm" selected={spec.notify.on.includes(ev.value)} aria-pressed={spec.notify.on.includes(ev.value)} onClick={() => set({ notify: { ...spec.notify, on: toggle(spec.notify.on, ev.value) } })}>{ev.label}</Chip>
              ))}
            </div>
          </Field>
          <Field label="通知到" wide>
            <div className="cz-tasks-form__chips" role="group" aria-label="通知渠道">
              {CHANNELS.map((ch) => (
                <Chip key={ch.value} size="sm" selected={spec.notify.channels.includes(ch.value)} aria-pressed={spec.notify.channels.includes(ch.value)} onClick={() => set({ notify: { ...spec.notify, channels: toggle(spec.notify.channels, ch.value) } })}>{ch.label}</Chip>
              ))}
            </div>
          </Field>
          {notifySession && (
            <Field label="发回的会话" wide>
              <SessionSelect value={spec.notify.sessionId ?? spec.originSessionId ?? ''} sessions={sessions} onChange={(sessionId) => set({ notify: { ...spec.notify, sessionId } })} />
            </Field>
          )}
        </section>

        {/* ── 更多选项 ── */}
        <section className="cz-tasks-form__sec">
          <button type="button" className="cz-tasks-form__more" aria-expanded={more} onClick={() => setMore((m) => !m)}>
            <Icon name="chevron-right" size={12} />更多选项
          </button>
          {more && (
            <>
              <label className="cz-tasks-form__switch is-wide">
                <Switch size="sm" checked={!!spec.window} onCheckedChange={(v) => set({ window: v ? { start: '09:00', end: '18:00' } : undefined })} />
                <span>只在指定时段运行</span>
              </label>
              {spec.window && (
                <Field label="时段" error={errors.window} wide>
                  <div className="cz-tasks-form__window">
                    <TextField size="sm" className="cz-tasks-mono" value={spec.window.start} aria-label="开始时间" placeholder="09:00" onChange={(e) => set({ window: { ...spec.window!, start: e.target.value } })} />
                    <span className="cz-tasks-form__to">至</span>
                    <TextField size="sm" className="cz-tasks-mono" value={spec.window.end} aria-label="结束时间" placeholder="18:00" onChange={(e) => set({ window: { ...spec.window!, end: e.target.value } })} />
                    <div className="cz-tasks-form__days" role="group" aria-label="星期">
                      {DAYS.map((d, i) => {
                        const days = spec.window!.days ?? [0, 1, 2, 3, 4, 5, 6];
                        const on = days.includes(i);
                        return (
                          <Chip key={d} size="sm" selected={on} aria-pressed={on} onClick={() => {
                            const next = toggle(days, i).sort();
                            set({ window: { ...spec.window!, days: next.length === 7 ? undefined : next } });
                          }}>{d}</Chip>
                        );
                      })}
                    </div>
                  </div>
                </Field>
              )}
              {t.type !== 'once' && (
                <Field label="截止时间" hint="到点后自动停止">
                  <TextField type="datetime-local" value={spec.stop.until ? toLocalInput(spec.stop.until) : ''} aria-label="截止时间" onChange={(e) => set({ stop: { ...spec.stop, until: e.target.value ? fromLocalInput(e.target.value) : undefined } })} />
                </Field>
              )}
              <Field label="单次超时" hint="超时记为失败">
                <TextField type="number" min={1} inputMode="numeric" value={spec.timeoutMs ? String(Math.round(spec.timeoutMs / 60_000)) : ''} suffix="分钟" placeholder="默认" aria-label="单次超时分钟数" onChange={(e) => set({ timeoutMs: (Math.floor(Number(e.target.value)) || 0) * 60_000 || undefined })} />
              </Field>
              {p.kind !== 'remind' && (
                <Field label="运行机器" hint="对端用自己隐私里的凭据">
                  <Select
                    value={spec.machine ?? LOCAL}
                    options={[{ value: LOCAL, label: '本机' }, ...(machines ?? []).map((m) => ({ value: m, label: m }))]}
                    aria-label="运行机器"
                    onValueChange={(m) => set({ machine: m === LOCAL ? undefined : m })}
                  />
                </Field>
              )}
              <label className="cz-tasks-form__switch is-wide">
                <Switch size="sm" checked={spec.backoff !== false} onCheckedChange={(v) => set({ backoff: v })} />
                <span>失败后逐步拉长重试间隔</span>
              </label>
            </>
          )}
        </section>
      </form>
    </Dialog>
  );
}
