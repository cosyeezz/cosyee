// 定时任务面板的纯函数：触发方式 / 状态 / 时长的文字化、默认配置、表单校验。不依赖 React，便于单测。
import type {
  ScheduleJobGroup,
  ScheduleJobLane,
  ScheduleJobSnapshot,
  ScheduleRunStatus,
  ScheduleTask,
  ScheduleTaskPayload,
  ScheduleTaskSpec,
  ScheduleTrigger,
} from '@cosyee/shared';
import type { IconName } from '../icons/Icon';

export type Tone = 'ok' | 'warn' | 'danger' | 'muted' | 'accent';

const pad = (n: number) => String(n).padStart(2, '0');
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const KIND_META: Record<ScheduleTaskPayload['kind'], { label: string; icon: IconName }> = {
  script: { label: '脚本', icon: 'terminal' },
  remind: { label: '提醒', icon: 'bell' },
  agent: { label: '智能体', icon: 'tool-agent' },
};

export const STATUS_META: Record<ScheduleRunStatus, { label: string; tone: Tone }> = {
  ok: { label: '成功', tone: 'ok' },
  fail: { label: '失败', tone: 'danger' },
  attention: { label: '需要介入', tone: 'warn' },
  timeout: { label: '超时', tone: 'danger' },
  skipped: { label: '已跳过', tone: 'muted' },
  cancelled: { label: '已取消', tone: 'muted' },
  pending_remote: { label: '等待对端', tone: 'accent' },
  running: { label: '运行中', tone: 'accent' },
};

export const GROUP_LABEL: Record<ScheduleJobGroup, string> = {
  account: '账号与额度',
  session: '会话',
  delegate: '委派与进程池',
  mail: '邮件',
  collab: '跨机协同',
  vault: '凭据保险箱',
  browser: '浏览器',
  tailnet: '网络',
  infra: '基础设施',
  user: '我的任务',
};

export const GROUP_ORDER: ScheduleJobGroup[] = ['account', 'session', 'delegate', 'mail', 'collab', 'vault', 'browser', 'tailnet', 'infra'];

export const LANE_LABEL: Record<ScheduleJobLane, string> = {
  process: '子进程',
  network: '网络',
  disk: '磁盘',
  memory: '内存',
  user: '用户',
  agent: '智能体',
};

export const COST_LABEL = { low: '低开销', medium: '中开销', high: '高开销' } as const;

/** 时长：850ms / 4.2s / 3 分 12 秒 / 2 小时 5 分 */
export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < SEC) return `${Math.round(ms)}ms`;
  if (ms < MIN) return `${(ms / SEC).toFixed(ms < 10 * SEC ? 1 : 0)}s`;
  if (ms < HOUR) {
    const m = Math.floor(ms / MIN);
    const s = Math.round((ms % MIN) / SEC);
    return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
  }
  const h = Math.floor(ms / HOUR);
  const m = Math.round((ms % HOUR) / MIN);
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
}

/** 间隔：每 30 秒 / 每 5 分钟 / 每 2 小时 / 每天 */
export function formatEvery(ms: number): string {
  if (ms % DAY === 0) return ms === DAY ? '每天' : `每 ${ms / DAY} 天`;
  if (ms % HOUR === 0) return ms === HOUR ? '每小时' : `每 ${ms / HOUR} 小时`;
  if (ms % MIN === 0) return ms === MIN ? '每分钟' : `每 ${ms / MIN} 分钟`;
  return `每 ${Math.round(ms / SEC)} 秒`;
}

const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** 具体时刻：今天 14:30 / 明天 09:00 / 12/24 09:00 / 2027/01/02 09:00 */
export function formatWhen(ts: number, now: number = Date.now()): string {
  const t = new Date(ts);
  const n = new Date(now);
  const hm = `${pad(t.getHours())}:${pad(t.getMinutes())}`;
  const diffDays = Math.round((dayStart(t) - dayStart(n)) / DAY);
  if (diffDays === 0) return `今天 ${hm}`;
  if (diffDays === 1) return `明天 ${hm}`;
  if (diffDays === -1) return `昨天 ${hm}`;
  if (t.getFullYear() === n.getFullYear()) return `${pad(t.getMonth() + 1)}/${pad(t.getDate())} ${hm}`;
  return `${t.getFullYear()}/${pad(t.getMonth() + 1)}/${pad(t.getDate())} ${hm}`;
}

/** 距现在：12 秒后 / 4 分钟后 / 3 小时后 / 2 天后；过去的返回「已到期」 */
export function formatUntil(ts: number, now: number = Date.now()): string {
  const d = ts - now;
  if (d <= 0) return '即将运行';
  if (d < MIN) return `${Math.max(1, Math.round(d / SEC))} 秒后`;
  if (d < HOUR) return `${Math.round(d / MIN)} 分钟后`;
  if (d < DAY) return `${Math.round(d / HOUR)} 小时后`;
  return `${Math.round(d / DAY)} 天后`;
}

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

/** 常见 cron 写成中文；认不出的原样返回表达式 */
export function describeCron(expr: string): string {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return expr;
  const [mi, h, dom, mon, dow] = f;
  const isNum = (s: string) => /^\d+$/.test(s);
  const at = isNum(mi) && isNum(h) ? `${pad(+h)}:${pad(+mi)}` : null;
  if (mi === '*' && h === '*' && dom === '*' && mon === '*' && dow === '*') return '每分钟';
  const step = /^\*\/(\d+)$/.exec(mi);
  if (step && h === '*' && dom === '*' && mon === '*' && dow === '*') return `每 ${step[1]} 分钟`;
  if (isNum(mi) && h === '*' && dom === '*' && mon === '*' && dow === '*') return `每小时第 ${+mi} 分`;
  if (at && dom === '*' && mon === '*') {
    if (dow === '*') return `每天 ${at}`;
    if (dow === '1-5') return `工作日 ${at}`;
    if (dow === '0,6' || dow === '6,0') return `周末 ${at}`;
    if (/^[0-6](,[0-6])*$/.test(dow)) return `每周${dow.split(',').map((d) => WEEK[+d]).join('、')} ${at}`;
  }
  if (at && isNum(dom) && mon === '*' && dow === '*') return `每月 ${+dom} 日 ${at}`;
  return expr;
}

export function describeTrigger(t: ScheduleTrigger, now: number = Date.now()): string {
  if (t.type === 'interval') return formatEvery(t.everyMs);
  if (t.type === 'cron') return describeCron(t.expr);
  return `${formatWhen(t.at, now)} 一次`;
}

/** 任务当前所处状态（列表圆点 + 详情徽标） */
export function taskStatus(task: ScheduleTask): { label: string; tone: Tone } {
  const s = task.state;
  if (s.lastStatus === 'running') return STATUS_META.running;
  if (s.lastStatus === 'pending_remote') return STATUS_META.pending_remote;
  if (!task.spec.enabled) return { label: s.stoppedReason ? '已停止' : '已暂停', tone: 'muted' };
  if (s.lastStatus === 'attention') return STATUS_META.attention;
  if (s.lastStatus === 'fail' || s.lastStatus === 'timeout') return { label: '最近失败', tone: 'danger' };
  if (s.nextAt == null) return { label: '已完成', tone: 'muted' };
  return { label: '等待中', tone: 'ok' };
}

/** 系统任务行的状态 */
export function jobTone(j: ScheduleJobSnapshot): Tone {
  if (j.kind === 'observe') return 'muted';
  if (j.running) return 'accent';
  if (j.lastError) return 'danger';
  if (j.paused || !j.enabled) return 'muted';
  return 'ok';
}

// ───────────── 表单默认值与校验 ─────────────

export function defaultPayload(kind: ScheduleTaskPayload['kind'], ctx: { sessionId?: string; cwd?: string }): ScheduleTaskPayload {
  if (kind === 'script') return { kind, shell: 'pwsh', command: '', ...(ctx.cwd ? { cwd: ctx.cwd } : {}) };
  if (kind === 'remind') return { kind, sessionId: ctx.sessionId ?? '', text: '' };
  return { kind, prompt: '', cwd: ctx.cwd ?? '', backend: 'claude', session: 'new' };
}

export function defaultSpec(ctx: { sessionId?: string; cwd?: string } = {}): ScheduleTaskSpec {
  return {
    name: '',
    enabled: true,
    trigger: { type: 'interval', everyMs: 5 * MIN },
    stop: { maxConsecutiveFailures: 5 },
    missed: 'skip',
    backoff: true,
    judge: { type: 'exit' },
    notify: { on: ['attention', 'stopped', 'failure'], channels: ['app'] },
    payload: defaultPayload('script', ctx),
    ...(ctx.sessionId ? { originSessionId: ctx.sessionId } : {}),
  };
}

/** 切换类型时，判定方式跟着换成该类型合理的默认值 */
export function judgeForKind(kind: ScheduleTaskPayload['kind']): ScheduleTaskSpec['judge'] {
  return kind === 'agent' ? { type: 'report' } : { type: 'exit' };
}

export type SpecErrors = Partial<Record<'name' | 'command' | 'session' | 'text' | 'prompt' | 'cwd' | 'every' | 'cron' | 'at' | 'pattern' | 'window' | 'vault', string>>;

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function validateSpec(spec: ScheduleTaskSpec, now: number = Date.now()): SpecErrors {
  const e: SpecErrors = {};
  if (!spec.name.trim()) e.name = '起个名字，方便在列表里认出它';
  const p = spec.payload;
  if (p.kind === 'script' && !p.command.trim()) e.command = '要运行的命令不能为空';
  if (p.kind === 'script' && p.vaultRefs?.some((r) => !r.itemId.trim() || !r.key.trim() || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(r.env))) {
    e.vault = '每条凭据都要填条目、字段和合法的环境变量名';
  }
  if (p.kind === 'remind') {
    if (!p.sessionId) e.session = '选择提醒发到哪个会话';
    if (!p.text.trim()) e.text = '提醒内容不能为空';
  }
  if (p.kind === 'agent') {
    if (!p.prompt.trim()) e.prompt = '告诉智能体每次要做什么';
    if (p.session === 'new' && !p.cwd.trim()) e.cwd = '新会话需要一个工作目录';
    if (p.session === 'reuse' && !p.sessionId) e.session = '选择要复用的会话';
  }
  const t = spec.trigger;
  if (t.type === 'interval' && !(t.everyMs >= 10 * SEC)) e.every = '间隔至少 10 秒';
  if (t.type === 'cron' && t.expr.trim().split(/\s+/).length !== 5) e.cron = '需要 5 段：分 时 日 月 周';
  if (t.type === 'once' && !(t.at > now)) e.at = '选一个将来的时间';
  if (spec.judge.type === 'match') {
    if (!spec.judge.pattern) e.pattern = '填写要匹配的正则';
    else {
      try { new RegExp(spec.judge.pattern, spec.judge.flags); } catch { e.pattern = '正则写法有误'; }
    }
  }
  if (spec.window && (!HM.test(spec.window.start) || !HM.test(spec.window.end))) e.window = '时间写成 HH:MM，例如 09:00';
  return e;
}

/** datetime-local 输入框的值 ↔ 时间戳（本地时区） */
export function toLocalInput(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export function fromLocalInput(v: string): number {
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : 0;
}

/** 把间隔拆成「数值 + 单位」给表单用 */
export type EveryUnit = 's' | 'm' | 'h' | 'd';
export const UNIT_MS: Record<EveryUnit, number> = { s: SEC, m: MIN, h: HOUR, d: DAY };
export function splitEvery(ms: number): { n: number; unit: EveryUnit } {
  for (const unit of ['d', 'h', 'm'] as const) if (ms >= UNIT_MS[unit] && ms % UNIT_MS[unit] === 0) return { n: ms / UNIT_MS[unit], unit };
  return { n: Math.round(ms / SEC), unit: 's' };
}

/** 系统任务：keyed 实例按 baseId 聚合成一行 */
export interface JobRow {
  baseId: string;
  title: string;
  group: ScheduleJobGroup;
  jobs: ScheduleJobSnapshot[];
  instanceTitles?: string[];
}

/** 仅在每个实例都有相同前缀和非空后缀时拆分标题。 */
export function splitJobTitles(titles: string[]) {
  if (titles.length < 2) return null;
  const separator = titles[0].indexOf('：');
  if (separator < 1) return null;
  const prefix = titles[0].slice(0, separator);
  if (!prefix.trim() || !titles.every((title) => title.startsWith(prefix + '：'))) return null;
  const suffixes = titles.map((title) => title.slice(separator + 1).trim());
  return suffixes.every(Boolean) ? { prefix, suffixes } : null;
}

export function groupJobs(jobs: ScheduleJobSnapshot[]): { group: ScheduleJobGroup; rows: JobRow[] }[] {
  const byBase = new Map<string, JobRow>();
  for (const j of jobs) {
    if (j.group === 'user') continue;
    const row = byBase.get(j.baseId);
    if (row) row.jobs.push(j);
    else byBase.set(j.baseId, { baseId: j.baseId, title: j.title, group: j.group, jobs: [j] });
  }
  const out = new Map<ScheduleJobGroup, JobRow[]>();
  for (const row of byBase.values()) {
    const split = splitJobTitles(row.jobs.map((j) => j.title));
    if (split) {
      row.title = split.prefix;
      row.instanceTitles = split.suffixes;
    }
    const list = out.get(row.group) ?? [];
    list.push(row);
    out.set(row.group, list);
  }
  return GROUP_ORDER.filter((g) => out.has(g)).map((group) => ({
    group,
    rows: out.get(group)!.sort((a, b) => a.title.localeCompare(b.title, 'zh')),
  }));
}

/** 一组实例里最早的下次运行时间 */
export function earliestNext(jobs: ScheduleJobSnapshot[]): number | null {
  let best: number | null = null;
  for (const j of jobs) if (j.nextAt != null && (best == null || j.nextAt < best)) best = j.nextAt;
  return best;
}
