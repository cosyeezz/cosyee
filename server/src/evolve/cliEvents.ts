// CLI 执行事件（第 10 部分）：toolkit / offices / video / browser 的 CLI 在失败或慢调用时发来一条事件，
// 由服务端判定是不是 sys.* 异常（429 / 403 / 风控 / 超时 / 慢 / 反复失败），CLI 自己不能直接上报 sys.*。
// 事件里只有错误码、命令名、对象、次数、耗时和一小段错误文本摘录；摘录只拿来跑风控检测，不落盘。
import { CLI_CODE_POINTS, CLI_ENVELOPE_CONST, CLI_ENVELOPE_SKILLS, type CliEnvelopeSkill } from '../cliEnvelope.js';
import { detectRisk } from '../video/risk.js';

export interface CliEventInput {
  skill: CliEnvelopeSkill;
  cmd: string;
  object?: string;
  rc: number;
  ok: boolean;
  ms: number;
  /** 同一命令连续失败次数（CLI 本地计数） */
  streak: number;
  long: boolean;
  /** CLI 已识别的信封错误码（RATE_LIMITED / FORBIDDEN / RISK_CONTROL / TIMEOUT 等） */
  code?: string;
  rawCode?: string;
  sessionId?: string;
  taskId?: string;
  excerpt?: string;
  at: number;
}

const CMD_RE = /^[a-z][a-z0-9-]{0,30}$/;
const OBJECT_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

/** 校验并规整 POST /api/evolve/cli-event 的请求体；不合法返回错误文本 */
export function normalizeCliEvent(body: unknown, now = Date.now()): CliEventInput | string {
  if (!body || typeof body !== 'object') return '请求体必须是对象';
  const b = body as Record<string, unknown>;
  if (typeof b.skill !== 'string' || !(CLI_ENVELOPE_SKILLS as readonly string[]).includes(b.skill)) return `skill 只能是 ${CLI_ENVELOPE_SKILLS.join(' / ')}`;
  const num = (v: unknown, max: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(max, Math.floor(v))) : 0);
  const str = (v: unknown, re: RegExp): string | undefined => (typeof v === 'string' && re.test(v) ? v : undefined);
  const object = str(b.object, OBJECT_RE);
  const code = str(b.code, /^[A-Z_]{3,30}$/);
  const rawCode = str(b.rawCode, /^[A-Za-z0-9_]{1,40}$/);
  const sessionId = str(b.sessionId, ID_RE);
  const taskId = str(b.taskId, ID_RE);
  return {
    skill: b.skill as CliEnvelopeSkill,
    cmd: str(b.cmd, CMD_RE) ?? 'other',
    ...(object ? { object } : {}),
    rc: typeof b.rc === 'number' && Number.isFinite(b.rc) ? Math.trunc(b.rc) : 1,
    ok: b.ok === true,
    ms: num(b.ms, 24 * 3_600_000),
    streak: num(b.streak, 1000),
    long: b.long === true,
    ...(code ? { code } : {}),
    ...(rawCode ? { rawCode } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(typeof b.excerpt === 'string' && b.excerpt ? { excerpt: b.excerpt.slice(0, CLI_ENVELOPE_CONST.excerptMax) } : {}),
    at: typeof b.at === 'number' && Number.isFinite(b.at) && Math.abs(b.at - now) < 3_600_000 ? b.at : now,
  };
}

export interface CliJudgement {
  point: string;
  title: string;
  note: string;
  severe: boolean;
}

/** 服务端判定：一条事件可能同时命中几个点（如 429 且已连续失败 3 次） */
export function judgeCliEvent(e: CliEventInput): CliJudgement[] {
  const out: CliJudgement[] = [];
  const subject = `${e.skill} ${e.cmd}${e.object ? `（${e.object}）` : ''}`;
  let code = e.code && CLI_CODE_POINTS[e.code] ? e.code : '';
  if (!code && !e.ok && e.excerpt) {
    // CLI 没识别出来时，服务端用同一套风控检测再判一次
    const reason = detectRisk({ stderr: e.excerpt, body: e.excerpt });
    if (reason) code = /429/.test(reason) ? 'RATE_LIMITED' : /403/.test(reason) ? 'FORBIDDEN' : 'RISK_CONTROL';
  }
  if (code && !e.ok) {
    const label: Record<string, string> = { RATE_LIMITED: '请求被限流（429）', FORBIDDEN: '访问被拒绝（403）', RISK_CONTROL: '触发站点风控或验证码', TIMEOUT: '命令超时' };
    out.push({ point: CLI_CODE_POINTS[code]!, title: `${label[code]}：${subject}`, note: `错误码 ${code}，退出码 ${e.rc}，耗时 ${e.ms} ms`, severe: code !== 'TIMEOUT' });
  }
  if (!e.ok && e.streak >= CLI_ENVELOPE_CONST.retryLoopThreshold) {
    out.push({ point: 'sys.retry_loop', title: `同一命令连续失败 ${CLI_ENVELOPE_CONST.retryLoopThreshold} 次：${subject}`, note: `连续失败 ${e.streak} 次，最近错误码 ${e.code ?? e.rawCode ?? '-'}，退出码 ${e.rc}`, severe: false });
  }
  if (!e.long && e.ms >= CLI_ENVELOPE_CONST.slowMs) {
    out.push({ point: 'sys.slow_call', title: `命令很慢：${subject}`, note: `耗时 ${Math.round(e.ms / 1000)} 秒（阈值 ${Math.round(CLI_ENVELOPE_CONST.slowMs / 1000)} 秒）`, severe: false });
  }
  return out;
}
