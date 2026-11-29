// 委派路线的「额度用完」记忆：进程内记下哪个后端 / 账号 / 额度池已经用完、什么时候重置，
// 路线选择（routes.ts）据此把类型自己的路线判为暂时不可用、直接走默认路线，原因写给界面。
//
// 只认明确的额度信号，猜不准的一律不记（宁可多跑一次失败再回退，也不把能用的路线关掉）：
// - Claude 订阅：CLI 的 rate_limit_event（status = rejected，带 resetsAt / rateLimitType），
//   或报错文字「You've hit your 5-hour limit · resets 4:40am (America/Los_Angeles)」「Claude AI usage limit reached|<秒>」；
// - Antigravity（agy）：agyQuotaError 的提示（或 agy 原文 Individual / Third-party quota reached … Resets in 3h36m4s）、
//   账号状态里的额度快照（某组 5h / 每周桶已用 100% 且重置时间未到）；
// - Kiro（Claude 的 Kiro 账号与 Kiro CLI 共用一个 Kiro 账号）：kiro.rs 凭据被禁用且 disabledReason = QuotaExceeded；
// - 其它后端（Codex、CodeBuddy、DeepSeek、Pi、Kiro CLI）：报错里有明确的额度用完字样时按整个账号记。
//
// 额度池：
// - '*' = 整个账号（Claude 5 小时 / 每周总额度、Kiro 月额度、其它后端的额度错误）；
// - Claude：'opus' / 'sonnet'（rate_limit_event 的 seven_day_opus / seven_day_sonnet，或报错里点名 Opus / Sonnet 的每周额度），
//   只挡同族模型的路线；
// - agy：按模型族分两池（与 RetrieveUserQuotaSummary 的分组一致：「Gemini Models」/「Claude and GPT models」）——
//   模型 id（不分大小写）以 gemini 开头 → 'gemini'；其它任何模型（claude-*、gpt-*、gpt-oss-* 等）→ 'third-party'。
//   agy 报「Third-party quota reached」记 third-party；「Individual quota reached」记当时所用模型的池（没指定模型记 gemini）。
//
// 路线没指定模型（跟随账号默认 / 主会话）时不知道会落在哪个池：只有整个账号用完、或该后端的所有池都用完才挡。
// 记录到重置时间自动失效；解析不出重置时间按保守的 15 分钟失效。同一池后来成功跑完一次就清掉。
import type { AgyQuota } from '@cosyee/shared';

/** 整个账号 */
export const WHOLE_ACCOUNT = '*';
/** 解析不出重置时间时记录多久失效 */
export const QUOTA_UNKNOWN_RESET_MS = 15 * 60_000;

/** 各后端已知的全部额度池（路线没指定模型时，全部用完才挡） */
const KNOWN_POOLS: Record<string, readonly string[]> = { agy: ['gemini', 'third-party'] };

export type QuotaSource = 'event' | 'error' | 'snapshot';

export interface QuotaEntry {
  backend: string;
  accountId: string;
  /** '*' = 整个账号；其它见文件头 */
  pool: string;
  /** 额度重置时间（毫秒）；不知道为 null */
  resetsAt: number | null;
  /** 记录失效时间（= resetsAt，不知道时 = 记录时 + 15 分钟） */
  expiresAt: number;
  source: QuotaSource;
  at: number;
}

export interface QuotaBlock {
  pool: string;
  resetsAt: number | null;
  /** 给界面看的原因，如「额度已用完，约 4h32m 后重置」 */
  reason: string;
}

export interface QuotaRouteRef {
  backend: string;
  accountId: string;
  model?: string | null;
}

/** agy 模型 id 属于哪个额度池；没有模型为 null */
export function agyModelPool(model: string | null | undefined): 'gemini' | 'third-party' | null {
  const m = (model ?? '').trim().toLowerCase();
  if (!m) return null;
  return m.startsWith('gemini') ? 'gemini' : 'third-party';
}

/** Claude 模型 id / 别名的模型族（opus / sonnet / haiku / fable）；认不出为 null */
export function claudeModelFamily(model: string | null | undefined): string | null {
  const m = (model ?? '').trim().toLowerCase();
  if (!m) return null;
  return /(?:^|[-_ ])(opus|sonnet|haiku|fable)(?:$|[-_ \d[])/.exec(m)?.[1] ?? null;
}

/** 某后端某模型落在哪个额度池；null = 不知道（只按整个账号判断） */
export function routePool(backend: string, model: string | null | undefined): string | null {
  if (backend === 'agy') return agyModelPool(model);
  if (backend === 'claude') return claudeModelFamily(model);
  return null;
}

/** 剩余时长：「4h32m」「12m」「2d3h」；不到 1 分钟按 1 分钟 */
export function formatResetIn(ms: number): string {
  const min = Math.max(1, Math.ceil(ms / 60_000));
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h${min % 60 ? `${min % 60}m` : ''}`;
  const d = Math.floor(h / 24);
  return `${d}d${h % 24 ? `${h % 24}h` : ''}`;
}

const POOL_LABEL: Record<string, string> = {
  'agy:gemini': 'Gemini 模型',
  'agy:third-party': 'Claude 等第三方模型',
  'claude:opus': 'Opus 每周',
  'claude:sonnet': 'Sonnet 每周',
};

function blockReason(e: QuotaEntry, now: number): string {
  const what = e.pool === WHOLE_ACCOUNT ? '' : (POOL_LABEL[`${e.backend}:${e.pool}`] ?? '');
  const when = e.resetsAt !== null ? `，约 ${formatResetIn(e.resetsAt - now)} 后重置` : '，重置时间未知，稍后再试';
  return `${what}额度已用完${when}`;
}

export interface QuotaMemoryOptions {
  now?: () => number;
}

export class QuotaMemory {
  private readonly now: () => number;
  private readonly entries = new Map<string, QuotaEntry>();
  /** Kiro 账号最近一次查到的额度重置时间（毫秒） */
  private readonly kiroResets = new Map<string, number>();
  /** 重读 kiro.rs 凭据状态（KiroManager 注册）；Kiro 请求被拒、原因说不准时调一次，看是不是额度用完 */
  private kiroRefresh: ((accountId: string) => void) | null = null;

  constructor(opts: QuotaMemoryOptions = {}) {
    this.now = opts.now ?? Date.now;
  }

  private key(backend: string, accountId: string, pool: string): string {
    return `${backend}\0${accountId}\0${pool}`;
  }

  /** 记下一个额度池用完；resetsAt 已过或不合法当作不知道 */
  record(e: { backend: string; accountId: string; pool?: string | null; resetsAt?: number | null; source?: QuotaSource }): QuotaEntry {
    const now = this.now();
    const resetsAt = typeof e.resetsAt === 'number' && Number.isFinite(e.resetsAt) && e.resetsAt > now ? e.resetsAt : null;
    const entry: QuotaEntry = {
      backend: e.backend,
      accountId: e.accountId,
      pool: e.pool || WHOLE_ACCOUNT,
      resetsAt,
      expiresAt: resetsAt ?? now + QUOTA_UNKNOWN_RESET_MS,
      source: e.source ?? 'error',
      at: now,
    };
    this.entries.set(this.key(entry.backend, entry.accountId, entry.pool), entry);
    return entry;
  }

  /** 清掉记录：不给 pool 清整个账号的所有池；给了只清那个池；sources 限定只清这些来源 */
  clear(backend: string, accountId: string, pool?: string | null, sources?: readonly QuotaSource[]): void {
    for (const [k, e] of this.entries) {
      if (e.backend !== backend || e.accountId !== accountId) continue;
      if (pool && e.pool !== pool) continue;
      if (sources && !sources.includes(e.source)) continue;
      this.entries.delete(k);
    }
  }

  /** 全部清空（测试用） */
  reset(): void {
    this.entries.clear();
    this.kiroResets.clear();
  }

  /** 未过期的记录 */
  list(): QuotaEntry[] {
    const now = this.now();
    const out: QuotaEntry[] = [];
    for (const [k, e] of this.entries) {
      if (e.expiresAt <= now) this.entries.delete(k);
      else out.push({ ...e });
    }
    return out;
  }

  /** 这条路线是不是因为额度用完暂时不能用；能用返回 null */
  check(route: QuotaRouteRef): QuotaBlock | null {
    const now = this.now();
    const mine = this.list().filter((e) => e.backend === route.backend && e.accountId === route.accountId);
    if (!mine.length) return null;
    const pick = (es: QuotaEntry[]): QuotaBlock | null => {
      if (!es.length) return null;
      // 多个池都挡时报最晚重置的那个（那之前都用不了）；不知道重置时间的排最后
      const e = es.reduce((a, b) => ((b.resetsAt ?? Infinity) > (a.resetsAt ?? Infinity) ? b : a));
      return { pool: e.pool, resetsAt: e.resetsAt, reason: blockReason(e, now) };
    };
    const whole = mine.filter((e) => e.pool === WHOLE_ACCOUNT);
    if (whole.length) return pick(whole);
    const pool = routePool(route.backend, route.model);
    if (pool) return pick(mine.filter((e) => e.pool === pool));
    const known = KNOWN_POOLS[route.backend];
    if (known && known.every((p) => mine.some((e) => e.pool === p))) return pick(mine);
    return null;
  }

  // ───────────── 各后端的信号 ─────────────

  /**
   * 委派失败时调用：从报错文字里认出明确的额度用完（认不出不记，返回 null）。
   * model = 这次配置的模型（agy 的 Individual quota 按它归池）。
   */
  noteFailure(backend: string, accountId: string, model: string | null | undefined, message: string): QuotaEntry | null {
    if (backend === 'claude' && KIRO_REJECT_RE.test(message)) {
      // kiro.rs 额度用完时禁用凭据，之后的请求一律 401「No available credentials」：光看报错分不出是不是额度，去重读凭据状态
      try {
        this.kiroRefresh?.(accountId);
      } catch { /* ignore */ }
    }
    const hit = parseQuotaError(backend, message, model, this.now());
    return hit ? this.record({ backend, accountId, pool: hit.pool, resetsAt: hit.resetsAt, source: 'error' }) : null;
  }

  /** 委派正常跑完：同一池（没有模型时整个账号）用完的报错 / 事件记录作废（快照的由快照自己刷新） */
  noteSuccess(backend: string, accountId: string, model: string | null | undefined): void {
    const pool = routePool(backend, model);
    this.clear(backend, accountId, WHOLE_ACCOUNT, ['error', 'event']);
    if (pool) this.clear(backend, accountId, pool, ['error', 'event']);
  }

  /** Claude CLI 的 rate_limit_event（仅订阅账号；主会话与委派都会喂进来） */
  noteClaudeRateLimitEvent(ev: unknown, accountId: string, accountKind: string): QuotaEntry | null {
    if (accountKind !== 'subscription' || !isObj(ev) || ev.type !== 'rate_limit_event') return null;
    const info = ev.rate_limit_info;
    if (!isObj(info)) return null;
    const status = typeof info.status === 'string' ? info.status : '';
    if (status === 'allowed' || status === 'allowed_warning') {
      // 还能发请求：整个账号用完的记录不成立了（按模型的每周额度不受影响）
      this.clear('claude', accountId, WHOLE_ACCOUNT, ['error', 'event']);
      return null;
    }
    if (status !== 'rejected') return null;
    const type = String(info.rateLimitType ?? info.rate_limit_type ?? '');
    return this.record({
      backend: 'claude',
      accountId,
      pool: claudeLimitPool(type),
      resetsAt: toEpochMs(info.resetsAt ?? info.resets_at),
      source: 'event',
    });
  }

  /** agy 账号状态里的额度快照：某组已用 100% 且重置时间未到就记该池；没用完的池清掉旧记录 */
  noteAgyQuota(accountId: string, quota: AgyQuota | null | undefined): void {
    if (!quota) return;
    const now = this.now();
    for (const g of quota.groups) {
      const pool = /gemini/i.test(g.name) ? 'gemini' : 'third-party';
      const used = g.buckets.filter((b) => b.percent >= 100 && typeof b.resetsAt === 'number' && b.resetsAt > now);
      if (used.length) {
        const resetsAt = Math.max(...used.map((b) => b.resetsAt as number));
        this.record({ backend: 'agy', accountId, pool, resetsAt, source: 'snapshot' });
      } else if (quota.at >= now - 60_000) {
        // 新鲜的快照说这组还有额度：更早的报错记录作废
        for (const [k, e] of this.entries) {
          if (e.backend === 'agy' && e.accountId === accountId && e.pool === pool && e.at <= quota.at) this.entries.delete(k);
        }
      }
    }
  }

  /** KiroManager 注册：重读 kiro.rs 凭据状态（结果经 noteKiroCredential 回来） */
  setKiroRefresher(fn: ((accountId: string) => void) | null): void {
    this.kiroRefresh = fn;
  }

  /** 注销（只注销自己注册的那个） */
  unsetKiroRefresher(fn: (accountId: string) => void): void {
    if (this.kiroRefresh === fn) this.kiroRefresh = null;
  }

  /** Kiro 账号查到的额度（拿重置时间；用量是否超限不看——开了超额计费还能用） */
  noteKiroBalance(accountId: string, resetsAt: number | null): void {
    if (typeof resetsAt === 'number' && Number.isFinite(resetsAt)) this.kiroResets.set(accountId, resetsAt);
    else this.kiroResets.delete(accountId);
  }

  /**
   * kiro.rs 凭据状态：quota = 月额度用完（kiro.rs 已禁用该凭据），Claude 的 Kiro 账号与 Kiro CLI 都挡；
   * 其它状态清掉快照记录。没有重置时间按 15 分钟失效，下次读凭据状态再续。
   */
  noteKiroCredential(accountId: string, credential: string): void {
    for (const backend of ['claude', 'kirocli']) {
      if (credential === 'quota') {
        this.record({ backend, accountId, pool: WHOLE_ACCOUNT, resetsAt: this.kiroResets.get(accountId) ?? null, source: 'snapshot' });
      } else if (credential === 'ok') {
        this.clear(backend, accountId, WHOLE_ACCOUNT, ['snapshot']);
      }
    }
  }
}

// ───────────── 报错文字解析 ─────────────

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** 秒 / 毫秒 / ISO 字符串 → 毫秒；不合法为 null */
function toEpochMs(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/** rate_limit_event 的 rateLimitType → 额度池 */
function claudeLimitPool(type: string): string {
  const m = /^seven_day_(opus|sonnet)$/i.exec(type.trim());
  return m ? m[1]!.toLowerCase() : WHOLE_ACCOUNT;
}

/** 「3h36m4s」「12m 5s」→ 毫秒；解析不出为 null */
export function parseHms(s: string): number | null {
  const m = /^\s*(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?\s*$/i.exec(s);
  if (!m || !(m[1] || m[2] || m[3] || m[4])) return null;
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0)) * 1000;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** 某时区当前的墙上时间（按 UTC 编码的毫秒）；时区不认识返回 null */
function wallClock(now: number, tz: string | null): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      ...(tz ? { timeZone: tz } : {}),
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
    }).formatToParts(new Date(now));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  } catch {
    return null;
  }
}

/**
 * 「resets 4:40am (America/Los_Angeles)」「resets Oct 6, 1pm (Asia/Shanghai)」「try again at 5:12 PM」→ 毫秒（之后最近的那个时刻）。
 * 没写时区按本机时区；解析不出为 null。
 */
export function parseResetsClock(text: string, now: number): number | null {
  const m = /\b(?:resets?|try again)\s+(?:at\s+)?(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i.exec(text);
  if (!m) return null;
  let hour = Number(m[3]);
  const min = Number(m[4] ?? 0);
  const ap = m[5]?.toLowerCase();
  if (!ap && !m[4]) return null; // 光一个数字（如「resets 5」）不可信
  if (hour > 23 || min > 59 || (ap && (hour < 1 || hour > 12))) return null;
  if (ap === 'pm' && hour !== 12) hour += 12;
  if (ap === 'am' && hour === 12) hour = 0;
  const tz = m[6]?.trim() || null;
  const wall = wallClock(now, tz) ?? wallClock(now, null);
  if (wall === null) return null;
  const w = new Date(wall);
  let delta: number;
  if (m[1] && m[2]) {
    const mon = MONTHS.indexOf(m[1].toLowerCase());
    if (mon < 0) return null;
    let target = Date.UTC(w.getUTCFullYear(), mon, Number(m[2]), hour, min);
    if (target <= wall) target = Date.UTC(w.getUTCFullYear() + 1, mon, Number(m[2]), hour, min);
    delta = target - wall;
  } else {
    const target = Date.UTC(w.getUTCFullYear(), w.getUTCMonth(), w.getUTCDate(), hour, min);
    delta = target - wall;
    while (delta <= 0) delta += 86_400_000;
  }
  return now + delta;
}

/** 「try again in 2 days 3 hours」「try again in 45 minutes」→ 毫秒 */
function parseTryAgainIn(text: string, now: number): number | null {
  const m = /try again in\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)[\s,]*(?:and\s+)?)+)/i.exec(text);
  if (!m) return null;
  let ms = 0;
  for (const [, n, u] of m[1]!.matchAll(/(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi)) {
    const k = u!.toLowerCase()[0];
    ms += Number(n) * (k === 'd' ? 86_400_000 : k === 'h' ? 3_600_000 : k === 'm' ? 60_000 : 1000);
  }
  return ms > 0 ? now + ms : null;
}

/** Claude 订阅额度用完的报错（不含普通的 429 rate limit） */
const CLAUDE_LIMIT_RE = /\bhit your\b[^\n]*?\blimit\b|usage limit reached|\b(?:5-hour|five-hour|session|weekly|opus|sonnet)\b[^\n]{0,24}\blimit reached\b/i;
const CLAUDE_EPOCH_RE = /usage limit reached\|(\d{9,13})/i;
/** Claude 的 Kiro 账号请求被 kiro.rs 拒绝（claudeBackend 的提示），原因说不准 */
const KIRO_REJECT_RE = /被 kiro\.rs 拒绝/;

/** agy：第三方模型池 / 账号自己的额度（agyQuotaError 的中文提示或 agy 原文） */
const AGY_THIRD_PARTY_RE = /第三方模型额度已用完|Third-party quota reached/i;
const AGY_QUOTA_RE = /额度已用完|Individual quota reached/i;
const AGY_RESET_RE = /约\s*([0-9dhms ]+?)\s*后重置|Resets in\s+([0-9dhms ]+?)\s*(?:\.|$)/i;

/** 其它后端的明确额度用完字样 */
const GENERIC_QUOTA_RE =
  /额度已用完|额度已用尽|额度不足|quota (?:has been )?(?:exceeded|exhausted|reached)|insufficient[_ ]quota|exceeded your (?:current )?quota|usage ?limit (?:reached|exceeded)|usageLimitExceeded|hit your usage limit|reached (?:your|the) (?:monthly |daily |weekly )?(?:usage |request )?limit/i;

/**
 * 从一条委派报错里认出明确的额度用完：返回额度池与重置时间（毫秒，可能为 null）；认不出为 null。
 * 注意 Claude 的 Kiro 账号被 kiro.rs 拒绝（401/403）的提示列了「登录已失效、额度已用完，或…」几种可能，不算明确信号。
 */
export function parseQuotaError(
  backend: string,
  message: string,
  model: string | null | undefined,
  now: number,
): { pool: string; resetsAt: number | null } | null {
  const text = typeof message === 'string' ? message : '';
  if (!text.trim()) return null;
  if (backend === 'claude') {
    const ep = CLAUDE_EPOCH_RE.exec(text);
    if (ep) return { pool: WHOLE_ACCOUNT, resetsAt: toEpochMs(Number(ep[1])) };
    if (!CLAUDE_LIMIT_RE.test(text)) return null;
    // 「Opus weekly limit」只挡 Opus；「5-hour / weekly limit」整个账号
    const fam = /\bopus\b/i.test(text) ? 'opus' : /\bsonnet\b/i.test(text) ? 'sonnet' : WHOLE_ACCOUNT;
    return { pool: fam, resetsAt: parseResetsClock(text, now) };
  }
  if (backend === 'agy') {
    const third = AGY_THIRD_PARTY_RE.test(text);
    if (!third && !AGY_QUOTA_RE.test(text)) return null;
    const r = AGY_RESET_RE.exec(text);
    const span = r ? parseHms((r[1] ?? r[2] ?? '').trim()) : null;
    const pool = third ? 'third-party' : (agyModelPool(model) ?? 'gemini');
    return { pool, resetsAt: span !== null ? now + span : null };
  }
  if (!GENERIC_QUOTA_RE.test(text)) return null;
  return { pool: WHOLE_ACCOUNT, resetsAt: parseTryAgainIn(text, now) ?? parseResetsClock(text, now) };
}

/** 进程内共用的一份（路线选择、委派任务、Claude 事件、agy / Kiro 状态都读写它） */
export const delegateQuota = new QuotaMemory();
