// 委派执行失败分类：把一次后端执行失败归为 quota / auth / rate_limit / transient / fatal / cancelled，
// 决定是同账号退避重试、立即换账号迁移续接，还是直接失败。
import type { SetupNeed } from '@cosyee/shared';
import { codebuddyQuotaKind, formatResetIn, parseHms, parseQuotaError, parseResetsClock, parseTryAgainIn } from './quota.js';

export type DelegateFailureKind = 'quota' | 'auth' | 'rate_limit' | 'transient' | 'fatal' | 'cancelled';

/** transient / rate_limit 同账号重试的退避序列（5s / 20s / 60s，最多 3 次） */
export const TRANSIENT_RETRY_DELAYS_MS = [5_000, 20_000, 60_000] as const;
/** 同账号最多重试次数 */
export const MAX_SAME_ACCOUNT_RETRIES = 3;
/** rate_limit 带 resetsAt 时最多原地等待 2 分钟；超过则按 quota 立即换账号 */
export const RATE_LIMIT_MAX_WAIT_MS = 2 * 60_000;

export interface FailureClassification {
  kind: DelegateFailureKind;
  /** 可解析出的重置时间（毫秒，用于 quota / rate_limit） */
  resetsAt: number | null;
  /** 仅 quota 时为额度池（'*' / 'opus' / 'sonnet' / 'gemini' / 'third-party'） */
  pool: string | null;
  /** 简短中文原因标签（用于进度、续接提示、fallbackNote） */
  label: string;
}

export interface ClassifyFailureInput {
  backend: string;
  message: string;
  model?: string | null;
  now?: number;
  /** 用户取消或外部 AbortSignal 中止 */
  aborted?: boolean;
  /** 整任务 2 小时超时 */
  jobTimeout?: boolean;
  /** 失败是因为缺配置（见 SetupIssue）：同账号重试没有用，不按文案猜 */
  setup?: SetupNeed;
}

const CANCELLED_RE = /^(?:已取消|用户已停止|aborted|cancelled by user)$/i;

const RATE_LIMIT_RE =
  /\b429\b|too many requests|rate[_ ]?limit(?: ?(?:reached|exceeded|error)|_error|_exceeded|ed|\b)|throttl(?:ed|ing)|请求过于频繁|限流/i;

const AUTH_RE = new RegExp(
  [
    String.raw`\b(?:401|403)\b[^\n]{0,200}?(?:unauthori[sz]ed|forbidden|authentication|invalid|expired|credentials?|permission|被.*拒绝)`,
    String.raw`^(?:http\s*)?(?:401|403)\b`,
    String.raw`unauthori[sz]ed`,
    String.raw`authentication[_ ]?(?:error|failed|fails|required)`,
    String.raw`failed to authenticate`,
    String.raw`invalid (?:x-)?api[-_ ]?key`,
    String.raw`incorrect api key`,
    String.raw`(?:api key|(?:access|oauth|auth|authentication|refresh) token) (?:is |has )?(?:expired|invalid|been revoked|revoked)`,
    String.raw`not logged in`,
    String.raw`verification required|verify your (?:account|identity)`,
    String.raw`please (?:run /login|(?:log|sign) ?in)`,
    String.raw`no available credentials`,
    String.raw`credential(?:s)? (?:expired|invalid|disabled|missing)`,
    String.raw`account (?:removed|deleted|disabled|suspended|banned|not found)`,
    String.raw`认证失败|鉴权失败|未登录|请先登录|登录(?:状态|凭据)?已(?:过期|失效)`,
    String.raw`账号(?:已移除|不存在|不可用|未登录|已停用|被禁用)|没有已登录账号`,
    String.raw`被 kiro\.rs 拒绝`,
  ].join('|'),
  'i',
);

const AGY_MODEL_NOT_READY_RE = /failed to construct executor|plan model not specified|模型配置未就绪/i;
const FATAL_RE = new RegExp(
  [
    String.raw`prompt is too long`,
    String.raw`context[_ ]?(?:length|window)[_ ]?(?:exceeded|limit)`,
    String.raw`maximum context length`,
    String.raw`too many tokens`,
    String.raw`input (?:is )?too long`,
    String.raw`request (?:entity )?too large`,
    String.raw`\b413\b`,
    String.raw`safeguards`,
    String.raw`\baup\b`,
    String.raw`usage policy`,
    String.raw`content[_ ]?(?:policy|filter|moderation)`,
    String.raw`violat(?:es?|ing) (?:our |the )?(?:policy|policies|terms|guidelines)`,
    String.raw`safety (?:filter|policy|block)`,
    String.raw`model[_ ]?not[_ ]?found`,
    String.raw`invalid[_ ]?request[_ ]?error`,
    String.raw`unsupported model`,
    String.raw`\b400 bad request\b`,
    String.raw`\bENOENT\b`,
    String.raw`未安装|当前不可用`,
  ].join('|'),
  'i',
);

const TRANSIENT_RE = new RegExp(
  [
    String.raw`overloaded`,
    String.raw`\b(?:500|502|503|504|520|521|522|524|529)\b`,
    String.raw`internal server error`,
    String.raw`bad gateway`,
    String.raw`service unavailable`,
    String.raw`gateway timeout`,
    String.raw`server[_ ]error`,
    String.raw`\bapi_error\b`,
    String.raw`temporarily unavailable`,
    // Antigravity 上游接口偶发的 404（同一会话稍后重试即可成功）
    String.raw`requested entity was not found|NOT_FOUND \(code 404\)`,
    String.raw`ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|ERR_SOCKET_CLOSED|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|ERR_TLS`,
    String.raw`fetch failed|socket hang up|connection reset|connection closed|connection refused|broken pipe|network(?: error| disconnected| unreachable)?|getaddrinfo|\btls\b|\bssl\b|\bdns\b`,
    String.raw`网络(?:错误|异常|断开|断了|超时|不可达|连接失败)`,
    String.raw`timed? ?out|请求超时|连接超时|响应超时|等待超时|卡死|无响应|stalled`,
    String.raw`exited unexpectedly|process exited|child process[^\n]{0,40}exit|premature close|stream ended unexpectedly`,
    String.raw`进程(?:意外)?退出|进程已(?:关闭|终止|崩溃)|后端没有返回任何内容就结束了|后端中途取消了这一轮`,
  ].join('|'),
  'i',
);

const RETRY_AFTER_RE =
  /(?:retry[- ]?after|retry in|wait|等待)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?|秒|分钟)?/i;
const RESETS_IN_RE = /resets? in\s+([0-9dhms ]+?)(?:\s*[.。,，;；)]|$)/i;

/** 从限流报错中提取重置时间（epoch ms）；解析不出返回 null */
export function parseRateLimitReset(text: string, now: number): number | null {
  const tryIn = parseTryAgainIn(text, now);
  if (tryIn !== null) return tryIn;

  const ra = RETRY_AFTER_RE.exec(text);
  if (ra) {
    const val = Number(ra[1]);
    if (Number.isFinite(val) && val > 0) {
      const u = (ra[2] ?? 's').toLowerCase();
      if (u === 'ms' || u.startsWith('milli')) return now + Math.round(val);
      if (u === 'm' || u.startsWith('min') || u === '分钟') return now + Math.round(val * 60_000);
      // 裸大数字可能是 epoch 秒
      if (!ra[2] && val > 1e9) return val < 1e12 ? Math.round(val * 1000) : Math.round(val);
      return now + Math.round(val * 1000);
    }
  }

  const ri = RESETS_IN_RE.exec(text);
  if (ri) {
    const ms = parseHms(ri[1]!.trim());
    if (ms !== null && ms > 0) return now + ms;
  }

  return parseResetsClock(text, now);
}

/**
 * 将一次委派后端执行失败归类为 quota / auth / rate_limit / transient / fatal / cancelled。
 * 优先级：cancelled > quota > rate_limit > auth > fatal > transient > fatal（兜底）。
 */
export function classifyFailure(input: ClassifyFailureInput): FailureClassification {
  const now = input.now ?? Date.now();
  const text = typeof input.message === 'string' ? input.message.trim() : '';

  if (input.jobTimeout) {
    return { kind: 'cancelled', resetsAt: null, pool: null, label: '执行超时' };
  }
  if (input.aborted || CANCELLED_RE.test(text)) {
    return { kind: 'cancelled', resetsAt: null, pool: null, label: '已取消' };
  }

  if (input.setup) {
    return input.setup === 'account' || input.setup === 'login'
      ? { kind: 'auth', resetsAt: null, pool: null, label: '账号不可用' }
      : { kind: 'fatal', resetsAt: null, pool: null, label: '缺少配置' };
  }

  const quotaHit = parseQuotaError(input.backend, text, input.model ?? null, now);
  if (quotaHit) {
    let label = '额度已用完';
    if (input.backend === 'codebuddy') {
      const cb = codebuddyQuotaKind(text);
      if (cb === 'account') label = '积分已用完';
      else if (cb === 'model') {
        label = quotaHit.resetsAt !== null ? `模型额度已用完（${formatResetIn(quotaHit.resetsAt - now)}后重置）` : '模型额度已用完';
      }
    }
    return { kind: 'quota', resetsAt: quotaHit.resetsAt, pool: quotaHit.pool, label };
  }

  if (RATE_LIMIT_RE.test(text)) {
    const resetsAt = parseRateLimitReset(text, now);
    return { kind: 'rate_limit', resetsAt, pool: null, label: '触发限流' };
  }

  if (AUTH_RE.test(text)) {
    return { kind: 'auth', resetsAt: null, pool: null, label: '认证失效' };
  }

  if (input.backend === 'agy' && AGY_MODEL_NOT_READY_RE.test(text)) {
    return { kind: 'transient', resetsAt: null, pool: null, label: '模型配置未就绪' };
  }

  if (FATAL_RE.test(text)) {
    return { kind: 'fatal', resetsAt: null, pool: null, label: '不可重试错误' };
  }

  if (TRANSIENT_RE.test(text)) {
    return { kind: 'transient', resetsAt: null, pool: null, label: '临时错误' };
  }

  return { kind: 'fatal', resetsAt: null, pool: null, label: '执行失败' };
}
