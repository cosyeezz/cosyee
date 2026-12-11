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
// 记录到重置时间自动失效；解析不出重置时间按保守的 15 分钟失效。同一池后来成功跑完一次就清掉（不管记录来自哪里）。
// 记录有变化（含到期失效）会通知订阅者，server.ts 据此广播 subagents.changed 让界面刷新。
import type { AgyQuota } from '@cosyee/shared';

import { scheduler } from '../scheduler/index.js';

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
  /** 直接指定额度池（如 'gemini' / 'third-party' / 'opus' / 'sonnet'）；指定时优先于 routePool(backend, model) */
  pool?: string | null;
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
  if (backend === 'codebuddy') return codebuddyModelPool(model);
  return null;
}

/** CodeBuddy 按模型独立的额度池：池名 = 模型 id（小写）；没有模型为 null */
export function codebuddyModelPool(model: string | null | undefined): string | null {
  const m = (model ?? '').trim().toLowerCase();
  return m && !m.startsWith('<') ? m : null;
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
  const what = e.pool === WHOLE_ACCOUNT ? '' : (POOL_LABEL[`${e.backend}:${e.pool}`] ?? (e.backend === 'codebuddy' ? `${e.pool} 模型` : ''));
  const when = e.resetsAt !== null ? `，约 ${formatResetIn(e.resetsAt - now)} 后重置` : '，重置时间未知，稍后再试';
  return `${what}额度已用完${when}`;
}

/** 给账号选项标注用的额度状态 */
export interface QuotaAccountState {
  /** true = 不指定模型的路线也会被挡（整个账号用完，或所有池都用完）；false = 只有部分模型的额度用完 */
  exhausted: boolean;
  resetsAt: number | null;
  /** 部分额度用完时是哪些（如「Opus 每周」）；整个账号用完时为空串 */
  scope: string;
}

export interface QuotaMemoryOptions {
  now?: () => number;
}

let quotaScheduleSequence = 0;

export class QuotaMemory {
  private readonly now: () => number;
  private readonly entries = new Map<string, QuotaEntry>();
  /** Kiro 账号最近一次查到的额度重置时间（毫秒） */
  private readonly kiroResets = new Map<string, number>();
  /** 重读 kiro.rs 凭据状态（KiroManager 注册）；Kiro 请求被拒、原因说不准时调一次，看是不是额度用完 */
  private kiroRefresh: ((accountId: string) => void) | null = null;
  /** agy 各池最近一次成功跑完的时间：不比它晚采集的额度快照不能再把这个池记成用完 */
  private readonly successAt = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private readonly expiryJobId = `delegate.quota-expiry:${++quotaScheduleSequence}`;

  constructor(opts: QuotaMemoryOptions = {}) {
    this.now = opts.now ?? Date.now;
  }

  private key(backend: string, accountId: string, pool: string): string {
    return `${backend}\0${accountId}\0${pool}`;
  }

  /**
   * 订阅记录变化：新增、移除（含到期失效）、重置时间变了才算，重复记同样的内容不通知。
   * throttleMs 内的多次变化合并成一次回调；返回退订函数。
   */
  subscribe(fn: () => void, throttleMs = 1000): () => void {
    let timer: NodeJS.Timeout | null = null;
    const run = () => {
      timer = null;
      try {
        fn();
      } catch { /* 订阅方出错不影响额度记忆 */ }
    };
    const listener = () => {
      if (timer) return;
      timer = setTimeout(run, Math.max(0, throttleMs));
      timer.unref?.();
    };
    this.listeners.add(listener);
    this.armExpiry();
    return () => {
      this.listeners.delete(listener);
      if (timer) clearTimeout(timer);
      timer = null;
      if (!this.listeners.size) this.armExpiry();
    };
  }

  private changed(): void {
    for (const l of this.listeners) l();
    this.armExpiry();
  }

  /** 有订阅者时给最早到期的记录定个时：到点没人查询也能通知界面 */
  private armExpiry(): void {
    if (!this.listeners.size || !this.entries.size) {
      scheduler.unregister(this.expiryJobId);
      return;
    }
    let next = Infinity;
    for (const e of this.entries.values()) next = Math.min(next, e.expiresAt);
    const delay = Math.min(2_147_000_000, Math.max(1000, next - this.now()));
    scheduler.register({
      id: this.expiryJobId,
      owner: 'delegate:quota',
      title: '委派额度记录到期',
      group: 'delegate',
      lane: 'memory',
      cost: 'low',
      schedule: { kind: 'once', at: Date.now() + delay },
      run: () => {
        if (!this.prune()) this.armExpiry();
      },
    });
  }

  /** 删掉到期的记录；删了返回 true（并通知订阅者） */
  private prune(): boolean {
    const now = this.now();
    let removed = false;
    for (const [k, e] of this.entries) {
      if (e.expiresAt > now) continue;
      this.entries.delete(k);
      removed = true;
    }
    if (removed) this.changed();
    return removed;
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
    const key = this.key(entry.backend, entry.accountId, entry.pool);
    const old = this.entries.get(key);
    this.entries.set(key, entry);
    if (!old || old.expiresAt <= now || old.resetsAt !== entry.resetsAt) this.changed();
    return entry;
  }

  /** 清掉记录：不给 pool 清整个账号的所有池；给了只清那个池；sources 限定只清这些来源 */
  clear(backend: string, accountId: string, pool?: string | null, sources?: readonly QuotaSource[]): void {
    let removed = false;
    for (const [k, e] of this.entries) {
      if (e.backend !== backend || e.accountId !== accountId) continue;
      if (pool && e.pool !== pool) continue;
      if (sources && !sources.includes(e.source)) continue;
      this.entries.delete(k);
      removed = true;
    }
    if (removed) this.changed();
  }

  /** 全部清空（测试用） */
  reset(): void {
    const had = this.entries.size > 0;
    this.entries.clear();
    this.kiroResets.clear();
    this.successAt.clear();
    if (had) this.changed();
  }

  /** 未过期的记录 */
  list(): QuotaEntry[] {
    this.prune();
    return [...this.entries.values()].map((e) => ({ ...e }));
  }

  /** 一个账号现在的额度状态（界面标注账号选项用）；没有记录返回 null */
  accountState(backend: string, accountId: string): QuotaAccountState | null {
    const mine = this.list().filter((e) => e.backend === backend && e.accountId === accountId);
    if (!mine.length) return null;
    const whole = this.check({ backend, accountId, model: null });
    if (whole) return { exhausted: true, resetsAt: whole.resetsAt, scope: '' };
    // 部分池用完：列出是哪些，重置时间报最早的那个
    const scope = mine.map((e) => POOL_LABEL[`${backend}:${e.pool}`] ?? e.pool).join('、');
    const resets = mine.map((e) => e.resetsAt).filter((t): t is number => t !== null);
    return { exhausted: false, resetsAt: resets.length ? Math.min(...resets) : null, scope };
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
    const pool = route.pool || routePool(route.backend, route.model);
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

  /** 委派正常跑完：这是直接证据，同一池（没有模型时整个账号）用完的记录不管来源（含快照记的）全部作废 */
  noteSuccess(backend: string, accountId: string, model: string | null | undefined): void {
    const pool = routePool(backend, model);
    if (backend === 'agy' && pool) this.successAt.set(this.key(backend, accountId, pool), this.now());
    this.clear(backend, accountId, WHOLE_ACCOUNT);
    if (pool) this.clear(backend, accountId, pool);
    // Claude 的 Kiro 账号与 Kiro CLI 用同一份 Kiro 凭据：一边跑通了，另一边照凭据状态记的也作废
    const sibling = backend === 'claude' ? 'kirocli' : backend === 'kirocli' ? 'claude' : null;
    if (sibling) this.clear(sibling, accountId, WHOLE_ACCOUNT, ['snapshot']);
  }

  /**
   * Claude CLI 的 rate_limit_event（仅订阅账号；主会话与委派都会喂进来）。
   * 顶层 status 只说一个窗口 / 整体情况，unifiedWindows 里每个窗口另有自己的 status：
   * 被拒的窗口记进各自的额度池；只清掉有窗口明确可用的池；整个账号的记录要这次事件里没有任何窗口被拒才清。
   * 返回记下的记录（有多条时返回第一条），没记返回 null。
   */
  noteClaudeRateLimitEvent(ev: unknown, accountId: string, accountKind: string): QuotaEntry | null {
    if (accountKind !== 'subscription' || !isObj(ev) || ev.type !== 'rate_limit_event') return null;
    const info = ev.rate_limit_info;
    if (!isObj(info)) return null;
    const { rejected, allowed } = claudeEventPools(info);
    let first: QuotaEntry | null = null;
    for (const [pool, resetsAt] of rejected) {
      const entry = this.record({ backend: 'claude', accountId, pool, resetsAt, source: 'event' });
      first ??= entry;
    }
    for (const pool of allowed) {
      if (rejected.has(pool) || (pool === WHOLE_ACCOUNT && rejected.has(WHOLE_ACCOUNT))) continue;
      this.clear('claude', accountId, pool, ['error', 'event']);
    }
    return first;
  }

  /** agy 账号状态里的额度快照：某组已用 100% 且重置时间未到就记该池；没用完的池清掉旧记录 */
  noteAgyQuota(accountId: string, quota: AgyQuota | null | undefined): void {
    if (!quota) return;
    const now = this.now();
    for (const g of quota.groups) {
      const pool = /gemini/i.test(g.name) ? 'gemini' : 'third-party';
      const used = g.buckets.filter((b) => b.percent >= 100 && typeof b.resetsAt === 'number' && b.resetsAt > now);
      if (used.length) {
        // 这个池在快照采集之后成功跑过：快照是旧的，别又记成用完
        if (quota.at <= (this.successAt.get(this.key('agy', accountId, pool)) ?? -Infinity)) continue;
        const resetsAt = Math.max(...used.map((b) => b.resetsAt as number));
        this.record({ backend: 'agy', accountId, pool, resetsAt, source: 'snapshot' });
      } else if (quota.at >= now - 60_000) {
        // 新鲜的快照说这组还有额度：更早的报错记录作废
        const k = this.key('agy', accountId, pool);
        const e = this.entries.get(k);
        if (e && e.at <= quota.at) {
          this.entries.delete(k);
          this.changed();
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

/** unifiedWindows 里认得的窗口（整个账号的 5 小时 / 每周，按模型的每周）；oauth_apps、overage 等特殊桶不决定能不能跑 */
const CLAUDE_WINDOW_RE = /^(?:five_hour|5h|session|seven_day|7d|weekly|weekly_all|seven_day_(?:opus|sonnet))$/i;

/** 一条 rate_limit_info 里各额度池的情况：rejected = 池 → 重置时间（同池多个窗口取最晚的），allowed = 有窗口明确可用的池 */
function claudeEventPools(info: Record<string, unknown>): { rejected: Map<string, number | null>; allowed: Set<string> } {
  const rejected = new Map<string, number | null>();
  const allowed = new Set<string>();
  const ok = (st: unknown) => st === 'allowed' || st === 'allowed_warning';
  // 正在用超额计费时，窗口即使标着 rejected 请求也照样放行
  const overage = info.isUsingOverage === true && ok(info.status);
  const note = (pool: string, status: unknown, resetsAt: number | null) => {
    if (ok(status) || (overage && status === 'rejected')) {
      allowed.add(pool);
    } else if (status === 'rejected') {
      const cur = rejected.get(pool) ?? null;
      rejected.set(pool, resetsAt === null ? cur : Math.max(cur ?? 0, resetsAt));
    }
  };
  const topType = String(info.rateLimitType ?? info.rate_limit_type ?? '');
  // 顶层点名 oauth_apps / overage 这类特殊桶时不按它记
  if (!topType || CLAUDE_WINDOW_RE.test(topType.trim())) {
    note(claudeLimitPool(topType), info.status, toEpochMs(info.resetsAt ?? info.resets_at));
  }
  if (isObj(info.unifiedWindows)) {
    for (const [key, win] of Object.entries(info.unifiedWindows)) {
      if (!isObj(win) || !CLAUDE_WINDOW_RE.test(key.trim())) continue;
      note(claudeLimitPool(key), win.status, toEpochMs(win.resetsAt ?? win.resets_at));
    }
  }
  // 顶层说可用也算整个账号可用的证据（顶层指的可能只是某个模型窗口）
  if (ok(info.status)) allowed.add(WHOLE_ACCOUNT);
  return { rejected, allowed };
}

/** 「3h36m4s」「12m 5s」→ 毫秒；解析不出为 null */
export function parseHms(s: string): number | null {
  const m = /^\s*(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?\s*$/i.exec(s);
  if (!m || !(m[1] || m[2] || m[3] || m[4])) return null;
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0)) * 1000;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** 报错里常见的时区缩写 → IANA 时区。CST / IST 等一个缩写对应多个时区的故意不收（认不出就按未知处理） */
const ZONE_ABBR: Record<string, string> = {
  pt: 'America/Los_Angeles', pst: 'America/Los_Angeles', pdt: 'America/Los_Angeles',
  mt: 'America/Denver', mst: 'America/Denver', mdt: 'America/Denver',
  ct: 'America/Chicago', cdt: 'America/Chicago',
  et: 'America/New_York', est: 'America/New_York', edt: 'America/New_York',
  akst: 'America/Anchorage', akdt: 'America/Anchorage', hst: 'Pacific/Honolulu',
  utc: 'UTC', gmt: 'UTC', z: 'UTC',
  bst: 'Europe/London', cet: 'Europe/Paris', cest: 'Europe/Paris',
  jst: 'Asia/Tokyo', kst: 'Asia/Seoul', hkt: 'Asia/Hong_Kong', sgt: 'Asia/Singapore',
  aest: 'Australia/Sydney', aedt: 'Australia/Sydney',
};

/** 某时刻在某时区的墙上时间（按 UTC 编码的毫秒，精确到秒） */
type WallClock = (at: number) => number;

/** tz = null 按本机时区；写了但认不出的时区返回 null（绝不悄悄按本机时区算） */
function zoneClock(tz: string | null): WallClock | null {
  let name: string | null = null;
  if (tz !== null) {
    const t = tz.trim();
    const fixed = /^(?:(?:utc|gmt)\s*)?([+-])\s*(\d{1,2})(?::?(\d{2}))?$/i.exec(t);
    if (fixed) {
      const h = Number(fixed[2]);
      const m = Number(fixed[3] ?? 0);
      if (h > 14 || m > 59) return null;
      const offset = (fixed[1] === '-' ? -1 : 1) * (h * 60 + m) * 60_000;
      return (at) => Math.floor(at / 1000) * 1000 + offset;
    }
    // 只放行缩写表与「地区/城市」写法：Intl 自己认的部分缩写（如 EST）是不带夏令时的固定偏移
    name = ZONE_ABBR[t.toLowerCase()] ?? (t.includes('/') ? t : null);
    if (name === null) return null;
  }
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      ...(name ? { timeZone: name } : {}),
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
    });
  } catch {
    return null;
  }
  return (at) => {
    const parts = fmt.formatToParts(new Date(at));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  };
}

/**
 * 某时区的一个墙上时间对应的时刻（升序）：偏移按目标时刻附近的算，跨夏令时切换不会差一小时。
 * 回拨日同一墙上时间有两个时刻；跳过的那一小时不存在，按切换前的偏移顺延。
 */
function wallToEpochs(clock: WallClock, wall: number): number[] {
  const offsetAt = (at: number) => clock(at) - at;
  const before = offsetAt(wall - 86_400_000);
  const after = offsetAt(wall + 86_400_000);
  const hits = [...new Set([wall - before, wall - after])].filter((at) => clock(at) === wall).sort((a, b) => a - b);
  return hits.length ? hits : [wall - before];
}

/**
 * 「resets 4:40am (America/Los_Angeles)」「resets Oct 6, 1pm (Asia/Shanghai)」「try again at 5:12 PM PT」→ 毫秒（之后最近的那个时刻）。
 * 没写时区按本机时区；写了认不出的时区、或整体解析不出为 null（调用方按保守的 15 分钟失效）。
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
  // 时区写在括号里，或紧跟在时间后面（只认全大写的缩写与 UTC / GMT±n，免得把后面的单词当时区）
  const bare = m[6] === undefined
    ? /^[ \t]*((?:UTC|GMT)(?:[ \t]*[+-][ \t]*\d{1,2}(?::?\d{2})?)?|[A-Z]{1,4}T)(?![A-Za-z])/.exec(text.slice(m.index + m[0].length))
    : null;
  const clock = zoneClock(m[6]?.trim() || bare?.[1] || null);
  if (!clock) return null;
  const w = new Date(clock(now));
  const firstAfterNow = (wall: number) => wallToEpochs(clock, wall).find((at) => at > now) ?? null;
  if (m[1] && m[2]) {
    const mon = MONTHS.indexOf(m[1].toLowerCase());
    if (mon < 0) return null;
    const on = (year: number) => firstAfterNow(Date.UTC(year, mon, Number(m[2]), hour, min));
    return on(w.getUTCFullYear()) ?? on(w.getUTCFullYear() + 1);
  }
  // 按日历日往后找（不是加 24 小时：夏令时切换那天只有 23 / 25 小时）
  for (let d = 0; d <= 2; d++) {
    const at = firstAfterNow(Date.UTC(w.getUTCFullYear(), w.getUTCMonth(), w.getUTCDate() + d, hour, min));
    if (at !== null) return at;
  }
  return null;
}

/**
 * CodeBuddy 的「将在 2026-12-05 00:23:11 UTC+8 重置」→ 毫秒。
 * 兼容 UTC+08:00 / UTC+8 / 无秒 / 全角冒号；没写时区按 UTC+8（服务端是国内的）；已过期或解析不出为 null。
 */
export function parseCnResetClock(text: string, now: number): number | null {
  const m = /(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?[ T　]*(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?\s*(?:(?:UTC|GMT)\s*(?:([+-])\s*(\d{1,2})(?:[:：]?(\d{2}))?)?)?\s*(?:将?)?重置/i.exec(text);
  if (!m) return null;
  const [mon, day, hour, min, sec] = [m[2], m[3], m[4], m[5], m[6] ?? '0'].map(Number) as [number, number, number, number, number];
  if (mon < 1 || mon > 12 || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59) return null;
  const sign = m[7] === '-' ? -1 : 1;
  const offsetMin = m[7] ? sign * (Number(m[8]) * 60 + Number(m[9] ?? 0)) : /UTC|GMT/i.test(m[0]) ? 0 : 480;
  const at = Date.UTC(Number(m[1]), mon - 1, day, hour, min, sec) - offsetMin * 60_000;
  return Number.isFinite(at) && at > now ? at : null;
}

/** CodeBuddy 429 的两类：model = 按模型的额度（6004 / quota_token_limit，有重置时刻）；account = 积分用尽（14018，无重置时刻） */
export function codebuddyQuotaKind(text: string): 'model' | 'account' | null {
  if (/频率限制|切换其他模型|\b6004\b|quota_token_limit/i.test(text)) return 'model';
  if (/\b14018\b|quota_balance_exhausted|额度已用尽/i.test(text)) return 'account';
  return null;
}

/** 「try again in 2 days 3 hours」「try again in 45 minutes」→ 毫秒 */
export function parseTryAgainIn(text: string, now: number): number | null {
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
// 「… limit reached」后面必须是结束或标点：「Session limit reached is now surfaced in the UI」这种正文不算
export const CLAUDE_LIMIT_RE = /\bhit your\b[^\n]*?\blimit\b|usage limit reached(?=\s*(?:$|[.。:：!！,，;；·∙•|(（\[{\-—…]))|\b(?:5-hour|five-hour|session|weekly|opus|sonnet)\b[^\n]{0,24}\blimit reached(?=\s*(?:$|[.。:：!！,，;；·∙•|(（\[{\-—…]))/i;
const CLAUDE_EPOCH_RE = /usage limit reached\|(\d{9,13})/i;
/** Claude 的 Kiro 账号请求被 kiro.rs 拒绝（claudeBackend 的提示），原因说不准 */
const KIRO_REJECT_RE = /被 kiro\.rs 拒绝/;

/** agy：第三方模型池 / 账号自己的额度（agyQuotaError 的中文提示或 agy 原文） */
const AGY_THIRD_PARTY_RE = /第三方模型额度已用完|Third-party quota reached/i;
const AGY_QUOTA_RE = /额度已用完|Individual quota reached(?=\s*(?:$|[.。:：!！,，;；·∙•|(（\[{\-—…]))/i;
const AGY_RESET_RE = /约\s*([0-9dhms ]+?)\s*后重置|Resets in\s+([0-9dhms ]+?)\s*(?:\.|$)/i;

/** 其它后端的明确额度用完字样 */
/** Claude API 账号的标准余额 / 额度报错（只认 API 原文；Kiro 被拒的提示原因说不准，不在此列） */
const CLAUDE_API_QUOTA_RE = /credit balance is too low|insufficient (?:account )?(?:balance|credits?|funds)|exceeded your (?:current )?quota|insufficient[_ ]quota|\b402 payment required\b/i;

export const GENERIC_QUOTA_RE =
  /额度已用完|额度已用尽|额度不足|quota (?:has been )?(?:exceeded|exhausted|reached)|insufficient[_ ]quota|exceeded your (?:current )?quota|usage ?limit (?:reached|exceeded)|usageLimitExceeded|hit your usage limit|insufficient (?:account )?(?:balance|credits?|funds)|credit balance is too low|余额不足|\b402 payment required\b|^(?:http\s*)?402\b|reached (?:your|the) (?:monthly |daily |weekly )?(?:usage |request )?limit/i;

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
    // 不是订阅的用量上限：API 账号的标准额度 / 余额提示（credit balance is too low 等）也记下，整个账号先跳过
    if (!CLAUDE_LIMIT_RE.test(text)) return CLAUDE_API_QUOTA_RE.test(text) ? { pool: WHOLE_ACCOUNT, resetsAt: null } : null;
    // 「Opus weekly limit」只挡 Opus；「5-hour / weekly limit」整个账号
    const fam = /\bopus\b/i.test(text) ? 'opus' : /\bsonnet\b/i.test(text) ? 'sonnet' : WHOLE_ACCOUNT;
    return { pool: fam, resetsAt: parseResetsClock(text, now) };
  }
  if (backend === 'agy') {
    const third = AGY_THIRD_PARTY_RE.test(text);
    if (!third && !AGY_QUOTA_RE.test(text)) return GENERIC_QUOTA_RE.test(text) ? { pool: WHOLE_ACCOUNT, resetsAt: null } : null;
    const r = AGY_RESET_RE.exec(text);
    const span = r ? parseHms((r[1] ?? r[2] ?? '').trim()) : null;
    const pool = third ? 'third-party' : (agyModelPool(model) ?? 'gemini');
    return { pool, resetsAt: span !== null ? now + span : null };
  }
  if (backend === 'codebuddy' && codebuddyQuotaKind(text) === 'model') {
    // 按模型独立的额度：只挡这个账号的这个模型；拿不到模型时退回整个账号（带真实重置时刻）
    return { pool: codebuddyModelPool(model) ?? WHOLE_ACCOUNT, resetsAt: parseCnResetClock(text, now) };
  }
  if (!GENERIC_QUOTA_RE.test(text)) return null;
  return { pool: WHOLE_ACCOUNT, resetsAt: parseTryAgainIn(text, now) ?? parseResetsClock(text, now) };
}

/** 进程内共用的一份（路线选择、委派任务、Claude 事件、agy / Kiro 状态都读写它） */
export const delegateQuota = new QuotaMemory();
