// 邮件定期整理服务（MailDigest）：
// 按北京时间排期（每日/每周），一次性 setTimeout + unref；启动时若最近一个应完成周期缺失则延迟 2 分钟补做一次；
// 生成时先 ai.flush()，仅使用已有单封摘要（无则用 snippet 并标「未整理」），不读正文；
// 超过单批上限时按 40 封一批 map-reduce 汇总，落库 digests / digest_entries 并广播 mail.digest。
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  beijingDateKey,
  beijingDayStartMs,
  beijingWeekdayIndex,
} from '../checkin/time.js';
import { assetDir, readSkillAsset } from '../skillAssets.js';
import type { MailAi } from './ai.js';
import type { CachedMessageRow, MailCache } from './cache.js';
import type {
  MailAiRoute,
  MailDigestConfig,
  MailDigestContent,
  MailDigestDetail,
  MailDigestEvent,
  MailDigestGroup,
  MailDigestHighlight,
  MailDigestKind,
  MailDigestStats,
  MailSettings,
} from './types.js';

export const MAIL_DIGEST_MAX_MESSAGES = 200;
export const MAIL_DIGEST_BATCH_SIZE = 40;
export const MAIL_DIGEST_CATCHUP_DELAY_MS = 2 * MINUTE_MS;
const PROMPT_CACHE_TTL_MS = 30_000;
const MAX_TIMEOUT_MS = 2_000_000_000; // 安全低于 2^31-1

/** 无法从磁盘读取 references/ai-digest.md 时的内置兜底提示词 */
export const DEFAULT_AI_DIGEST_PROMPT = `# 邮件定期整理指南

你是用户的个人邮件整理助手。根据提供的周期内邮件摘要列表（每封包含 id、发件人、主题、时间、分类、重要度与摘要），输出结构化的中文定期整理报告。
严格只输出一个 JSON 对象，包含：
- overview: 2-4 句整体概览
- highlights: [{ text: string, messageIds: string[] }]
- groups: [{ title: string, items: [{ messageId: string, line: string }] }]
不要编造未提及的事实，每条 item 必须引用输入中的原始 id。`;

// ───────────── 提示词读取（带 mtime 缓存） ─────────────

let cachedDigestPrompt: { text: string; mtimeMs: number; checkedAt: number } | null = null;

export function resetDigestPromptCache(): void {
  cachedDigestPrompt = null;
}

export function loadAiDigestPrompt(now = Date.now(), assetDirOverride?: string | null): string {
  if (assetDirOverride === undefined && cachedDigestPrompt && now - cachedDigestPrompt.checkedAt < PROMPT_CACHE_TTL_MS) {
    return cachedDigestPrompt.text;
  }
  try {
    const root = assetDirOverride !== undefined ? assetDirOverride : assetDir('mail');
    if (root) {
      const full = path.join(root, 'references', 'ai-digest.md');
      const st = fs.statSync(full);
      if (assetDirOverride === undefined && cachedDigestPrompt && cachedDigestPrompt.mtimeMs === st.mtimeMs) {
        cachedDigestPrompt.checkedAt = now;
        return cachedDigestPrompt.text;
      }
      const text =
        assetDirOverride !== undefined
          ? fs.readFileSync(full, 'utf8')
          : readSkillAsset('mail', 'references/ai-digest.md');
      if (assetDirOverride === undefined) {
        cachedDigestPrompt = { text, mtimeMs: st.mtimeMs, checkedAt: now };
      }
      return text;
    }
  } catch {
    // 读取失败时回退到内置常量
  }
  return DEFAULT_AI_DIGEST_PROMPT;
}

// ───────────── 北京时间周期与排期计算 ─────────────

export interface DigestPeriod {
  kind: MailDigestKind;
  periodKey: string;
  periodStart: number;
  periodEnd: number;
  title: string;
}

/** 计算下一次定时触发的 UTC 毫秒时间戳；frequency === 'off' 返回 null */
export function computeNextDigestTriggerMs(now: number, cfg: MailDigestConfig): number | null {
  if (cfg.frequency === 'off') return null;
  const todayStart = beijingDayStartMs(now);
  const timeOffset = cfg.hour * HOUR_MS + cfg.minute * MINUTE_MS;

  if (cfg.frequency === 'daily') {
    const todayTrigger = todayStart + timeOffset;
    return todayTrigger > now ? todayTrigger : todayTrigger + DAY_MS;
  }

  // weekly: weekday 0=周一 .. 6=周日
  const todayIdx = beijingWeekdayIndex(now);
  const mondayStart = todayStart - todayIdx * DAY_MS;
  const thisWeekTrigger = mondayStart + cfg.weekday * DAY_MS + timeOffset;
  return thisWeekTrigger > now ? thisWeekTrigger : thisWeekTrigger + 7 * DAY_MS;
}

/** 计算截至 now 最近一个应完成的周期（供定时触发与启动补做使用）；frequency === 'off' 返回 null */
export function computeLatestCompletedDigestPeriod(now: number, cfg: MailDigestConfig): DigestPeriod | null {
  if (cfg.frequency === 'off') return null;
  const todayStart = beijingDayStartMs(now);
  const timeOffset = cfg.hour * HOUR_MS + cfg.minute * MINUTE_MS;

  if (cfg.frequency === 'daily') {
    const todayTrigger = todayStart + timeOffset;
    const periodEnd = now >= todayTrigger ? todayTrigger : todayTrigger - DAY_MS;
    const periodStart = periodEnd - DAY_MS;
    const dateKey = beijingDateKey(periodEnd);
    return {
      kind: 'daily',
      periodKey: `daily:${dateKey}`,
      periodStart,
      periodEnd,
      title: `每日邮件整理 · ${dateKey}`,
    };
  }

  const todayIdx = beijingWeekdayIndex(now);
  const mondayStart = todayStart - todayIdx * DAY_MS;
  const thisWeekTrigger = mondayStart + cfg.weekday * DAY_MS + timeOffset;
  const periodEnd = now >= thisWeekTrigger ? thisWeekTrigger : thisWeekTrigger - 7 * DAY_MS;
  const periodStart = periodEnd - 7 * DAY_MS;
  const endDateKey = beijingDateKey(periodEnd);
  const startDateKey = beijingDateKey(periodStart);
  return {
    kind: 'weekly',
    periodKey: `weekly:${endDateKey}`,
    periodStart,
    periodEnd,
    title: `每周邮件整理 · ${startDateKey} ~ ${beijingDateKey(periodEnd - 1)}`,
  };
}

function buildManualPeriod(now: number, kind: MailDigestKind, id: string): DigestPeriod {
  const span = kind === 'weekly' ? 7 * DAY_MS : DAY_MS;
  const periodEnd = now;
  const periodStart = now - span;
  const dateKey = beijingDateKey(periodEnd);
  const title =
    kind === 'weekly'
      ? `每周邮件整理 · ${beijingDateKey(periodStart)} ~ ${dateKey}`
      : `每日邮件整理 · ${dateKey}`;
  return {
    kind,
    periodKey: `manual:${kind}:${id}`,
    periodStart,
    periodEnd,
    title,
  };
}

// ───────────── JSON 容错解析 ─────────────

export function parseDigestJson(
  raw: string,
  validIds: ReadonlySet<string>,
  stats: MailDigestStats,
): { content: MailDigestContent | null; error: string | null } {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const body = (fenced ? fenced[1]! : trimmed).trim();
  const objMatch = /\{[\s\S]*\}/.exec(body);
  if (!objMatch) {
    return { content: null, error: '模型返回非合法 JSON' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(objMatch[0]);
  } catch {
    try {
      const cleaned = objMatch[0].replace(/,\s*([}\]])/g, '$1');
      parsed = JSON.parse(cleaned);
    } catch {
      return { content: null, error: '模型返回 JSON 解析失败' };
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { content: null, error: '模型返回格式不是 JSON 对象' };
  }
  const o = parsed as Record<string, unknown>;

  const overview = typeof o.overview === 'string' ? o.overview.trim().slice(0, 1000) : '';

  const highlights: MailDigestHighlight[] = [];
  if (Array.isArray(o.highlights)) {
    for (const h of o.highlights) {
      if (!h || typeof h !== 'object') continue;
      const ho = h as Record<string, unknown>;
      const text = typeof ho.text === 'string' ? ho.text.trim().slice(0, 300) : '';
      if (!text) continue;
      const messageIds = Array.isArray(ho.messageIds)
        ? ho.messageIds
            .filter((x): x is string => typeof x === 'string' && validIds.has(x))
            .slice(0, 20)
        : [];
      highlights.push({ text, messageIds });
    }
  }

  const groups: MailDigestGroup[] = [];
  if (Array.isArray(o.groups)) {
    for (const g of o.groups) {
      if (!g || typeof g !== 'object') continue;
      const go = g as Record<string, unknown>;
      const title = typeof go.title === 'string' ? go.title.trim().slice(0, 80) : '';
      if (!title || !Array.isArray(go.items)) continue;
      const items: Array<{ messageId: string; line: string }> = [];
      for (const it of go.items) {
        if (!it || typeof it !== 'object') continue;
        const io = it as Record<string, unknown>;
        const messageId =
          typeof io.messageId === 'string'
            ? io.messageId.trim()
            : typeof io.id === 'string'
              ? io.id.trim()
              : '';
        const line = typeof io.line === 'string' ? io.line.trim().slice(0, 200) : '';
        if (messageId && validIds.has(messageId) && line) {
          items.push({ messageId, line });
        }
      }
      if (items.length > 0) {
        groups.push({ title, items });
      }
    }
  }

  if (!overview && highlights.length === 0 && groups.length === 0) {
    return { content: null, error: '模型返回缺少有效整理内容' };
  }

  return {
    content: {
      overview: overview || `本期共整理 ${stats.included} 封邮件。`,
      highlights,
      groups,
      stats,
    },
    error: null,
  };
}

// ───────────── MailDigest 服务类 ─────────────

export interface MailDigestOptions {
  cache: MailCache;
  ai: MailAi | null;
  getSettings: () => MailSettings;
  onDigest?: (event: MailDigestEvent) => void;
  now?: () => number;
  catchupDelayMs?: number;
  batchSize?: number;
  maxMessages?: number;
  /** 可选自定义模型调用（测试注入） */
  runText?: (systemPrompt: string, userPrompt: string, route: MailAiRoute | null) => Promise<string>;
}

function formatMessageForPrompt(m: CachedMessageRow) {
  const from = m.from ? (m.from.name ? `${m.from.name} <${m.from.address}>` : m.from.address) : '';
  const hasSummary = Boolean(m.ai?.summary?.trim());
  const summaryText = hasSummary
    ? m.ai!.summary.trim()
    : m.snippet?.trim()
      ? `【未整理】${m.snippet.trim()}`
      : '【未整理】';
  return {
    id: m.id,
    from,
    subject: m.subject,
    date: beijingDateKey(m.date),
    category: m.ai?.category ?? 'unknown',
    importance: m.ai?.importance ?? 1,
    summary: summaryText,
    ...(m.ai?.facts?.length ? { facts: m.ai.facts } : {}),
  };
}

function describeRouteModel(route: MailAiRoute | null): string {
  if (!route) return 'auto:haiku';
  return `${route.backend}:${route.model || 'default'}`;
}

export class MailDigest {
  private readonly cache: MailCache;
  private readonly ai: MailAi | null;
  private readonly getSettings: () => MailSettings;
  private readonly onDigest?: (event: MailDigestEvent) => void;
  private readonly now: () => number;
  private readonly catchupDelayMs: number;
  private readonly batchSize: number;
  private readonly maxMessages: number;
  private readonly customRunText?: MailDigestOptions['runText'];

  private timer: ReturnType<typeof setTimeout> | null = null;
  private catchupTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private stopped = false;
  private inflight: Promise<MailDigestDetail> | null = null;

  constructor(opts: MailDigestOptions) {
    this.cache = opts.cache;
    this.ai = opts.ai;
    this.getSettings = opts.getSettings;
    this.onDigest = opts.onDigest;
    this.now = opts.now ?? (() => Date.now());
    this.catchupDelayMs = opts.catchupDelayMs ?? MAIL_DIGEST_CATCHUP_DELAY_MS;
    this.batchSize = opts.batchSize ?? MAIL_DIGEST_BATCH_SIZE;
    this.maxMessages = opts.maxMessages ?? MAIL_DIGEST_MAX_MESSAGES;
    this.customRunText = opts.runText;
  }

  /** 启动定期整理调度；若最近一个应完成周期无记录则延迟 2 分钟补做一次 */
  start(): void {
    this.stopped = false;
    this.started = true;
    this.scheduleCatchupIfMissed();
    this.scheduleNext();
  }

  /** 停止定时器 */
  stop(): void {
    this.stopped = true;
    this.started = false;
    this.clearTimers();
  }

  /** 设置变更后重新排期（不重复触发启动补做） */
  reschedule(): void {
    if (!this.started || this.stopped) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const cfg = this.getSettings().digest;
    if (cfg.frequency === 'off') {
      if (this.catchupTimer) {
        clearTimeout(this.catchupTimer);
        this.catchupTimer = null;
      }
      return;
    }
    this.scheduleNext();
  }

  private clearTimers(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.catchupTimer) {
      clearTimeout(this.catchupTimer);
      this.catchupTimer = null;
    }
  }

  private scheduleCatchupIfMissed(): void {
    if (this.catchupTimer) {
      clearTimeout(this.catchupTimer);
      this.catchupTimer = null;
    }
    const cfg = this.getSettings().digest;
    if (cfg.frequency === 'off') return;
    const latest = computeLatestCompletedDigestPeriod(this.now(), cfg);
    if (!latest) return;
    if (this.cache.hasDigestForPeriod(latest.periodKey)) return;

    const delay = Math.max(0, this.catchupDelayMs);
    this.catchupTimer = setTimeout(() => {
      this.catchupTimer = null;
      if (this.stopped || !this.started) return;
      const curCfg = this.getSettings().digest;
      if (curCfg.frequency === 'off') return;
      if (this.cache.hasDigestForPeriod(latest.periodKey)) return;
      void this.runPeriod(latest, curCfg.route).catch(() => {});
    }, delay);
    this.catchupTimer.unref?.();
  }

  private scheduleNext(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.stopped || !this.started) return;
    const cfg = this.getSettings().digest;
    if (cfg.frequency === 'off') return;

    const now = this.now();
    const nextTrigger = computeNextDigestTriggerMs(now, cfg);
    if (nextTrigger === null) return;
    const rawDelay = Math.max(1000, nextTrigger - now);
    const delay = Math.min(rawDelay, MAX_TIMEOUT_MS);

    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopped || !this.started) return;
      if (rawDelay > MAX_TIMEOUT_MS) {
        this.scheduleNext();
        return;
      }
      const curCfg = this.getSettings().digest;
      if (curCfg.frequency === 'off') return;
      const period = computeLatestCompletedDigestPeriod(this.now(), curCfg);
      const task =
        period && !this.cache.hasDigestForPeriod(period.periodKey)
          ? this.runPeriod(period, curCfg.route).catch(() => {})
          : Promise.resolve();
      void task.finally(() => {
        if (!this.stopped && this.started) {
          this.scheduleNext();
        }
      });
    }, delay);
    this.timer.unref?.();
  }

  /** 手动立即生成一份整理（daily / weekly） */
  async runNow(kind: MailDigestKind = 'daily'): Promise<MailDigestDetail> {
    const id = `md_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const period = buildManualPeriod(this.now(), kind, id);
    const route = this.getSettings().digest.route;
    return this.runPeriod(period, route, id);
  }

  private async runPeriod(
    period: DigestPeriod,
    route: MailAiRoute | null,
    explicitId?: string,
  ): Promise<MailDigestDetail> {
    if (this.inflight) {
      await this.inflight.catch(() => {});
    }
    const p = this.executePeriod(period, route, explicitId).finally(() => {
      if (this.inflight === p) this.inflight = null;
    });
    this.inflight = p;
    return p;
  }

  private async executePeriod(
    period: DigestPeriod,
    route: MailAiRoute | null,
    explicitId?: string,
  ): Promise<MailDigestDetail> {
    const id = explicitId ?? `md_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

    // 先等当前单封 AI 整理队列完成
    if (this.ai) {
      await this.ai.flush().catch(() => {});
    }

    const candidates = this.cache.listDigestCandidates({
      since: period.periodStart,
      until: period.periodEnd,
      limit: this.maxMessages,
    });

    const stats: MailDigestStats = {
      total: candidates.total,
      included: candidates.items.length,
      filtered: candidates.filteredCount,
      byCategory: candidates.byCategory,
    };

    const entries = candidates.items.map((m, idx) => ({
      ord: idx,
      messageId: m.id,
      accountId: m.accountId,
      subject: m.subject,
      fromName: m.from?.name ?? '',
      fromAddr: m.from?.address ?? '',
      date: m.date,
      category: m.ai?.category ?? null,
      importance: m.ai?.importance ?? 1,
      summary: m.ai?.summary?.trim() || (m.snippet?.trim() ? `【未整理】${m.snippet.trim()}` : '【未整理】'),
    }));

    const createdAt = this.now();

    if (candidates.items.length === 0) {
      const overview =
        candidates.filteredCount > 0
          ? `本期无有效邮件（已过滤 ${candidates.filteredCount} 封广告/垃圾邮件）。`
          : '本期没有收到邮件。';
      const content: MailDigestContent = {
        overview,
        highlights: [],
        groups: [],
        stats,
      };
      this.cache.saveDigest({
        id,
        kind: period.kind,
        periodKey: period.periodKey,
        periodStart: period.periodStart,
        periodEnd: period.periodEnd,
        createdAt,
        status: 'empty',
        title: period.title,
        overview,
        content,
        model: null,
        error: null,
        messageCount: 0,
        entries: [],
      });
      return this.cache.getDigest(id)!;
    }

    const validIds = new Set(candidates.items.map((m) => m.id));
    const systemPrompt = loadAiDigestPrompt(createdAt);
    const modelLabel = describeRouteModel(route);

    try {
      const rawJson = await this.generateDigestText(systemPrompt, period, candidates.items, stats, route);
      const { content, error } = parseDigestJson(rawJson, validIds, stats);
      if (!content || error) {
        this.cache.saveDigest({
          id,
          kind: period.kind,
          periodKey: period.periodKey,
          periodStart: period.periodStart,
          periodEnd: period.periodEnd,
          createdAt,
          status: 'error',
          title: period.title,
          overview: '',
          content: null,
          model: modelLabel,
          error: error ?? '模型返回解析失败',
          messageCount: candidates.items.length,
          entries,
        });
        return this.cache.getDigest(id)!;
      }

      this.cache.saveDigest({
        id,
        kind: period.kind,
        periodKey: period.periodKey,
        periodStart: period.periodStart,
        periodEnd: period.periodEnd,
        createdAt,
        status: 'ready',
        title: period.title,
        overview: content.overview,
        content,
        model: modelLabel,
        error: null,
        messageCount: candidates.items.length,
        entries,
      });

      this.onDigest?.({ id, title: period.title, kind: period.kind });
      return this.cache.getDigest(id)!;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.cache.saveDigest({
        id,
        kind: period.kind,
        periodKey: period.periodKey,
        periodStart: period.periodStart,
        periodEnd: period.periodEnd,
        createdAt,
        status: 'error',
        title: period.title,
        overview: '',
        content: null,
        model: modelLabel,
        error: errMsg.slice(0, 500),
        messageCount: candidates.items.length,
        entries,
      });
      return this.cache.getDigest(id)!;
    }
  }

  private async invokeText(systemPrompt: string, userPrompt: string, route: MailAiRoute | null): Promise<string> {
    if (this.customRunText) {
      return this.customRunText(systemPrompt, userPrompt, route);
    }
    if (!this.ai) {
      throw new Error('未配置邮件整理模型依赖');
    }
    return this.ai.runText(systemPrompt, userPrompt, route);
  }

  private async generateDigestText(
    systemPrompt: string,
    period: DigestPeriod,
    items: readonly CachedMessageRow[],
    stats: MailDigestStats,
    route: MailAiRoute | null,
  ): Promise<string> {
    const formatted = items.map(formatMessageForPrompt);
    const metaHeader = `报告标题：${period.title}\n统计：总计 ${stats.total} 封，纳入整理 ${stats.included} 封，已过滤广告/垃圾 ${stats.filtered} 封。`;

    // 单批（≤ batchSize）直接汇总输出最终 JSON
    if (formatted.length <= this.batchSize) {
      const userPrompt = `${metaHeader}\n\n请整理以下 ${formatted.length} 封邮件，严格输出 JSON 对象：\n\n${JSON.stringify(formatted)}`;
      return this.invokeText(systemPrompt, userPrompt, route);
    }

    // 多批 map-reduce：每批 30-50 封（默认 40 封）先提炼分组要点，再汇总成最终 JSON
    const batches: Array<typeof formatted> = [];
    for (let i = 0; i < formatted.length; i += this.batchSize) {
      batches.push(formatted.slice(i, i + this.batchSize));
    }

    const partials: string[] = [];
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i]!;
      const mapPrompt = `${metaHeader}\n\n这是第 ${i + 1}/${batches.length} 批邮件（共 ${batch.length} 封）。请按主题分组提炼要点和重要事项，每条保留原始 messageId，输出紧凑 JSON（含 highlights 与 groups）：\n\n${JSON.stringify(batch)}`;
      const partial = await this.invokeText(systemPrompt, mapPrompt, route);
      partials.push(`### 第 ${i + 1} 批整理结果\n${partial}`);
    }

    const reducePrompt = `${metaHeader}\n\n以下是 ${batches.length} 批邮件的分批整理结果，请合并去重，输出最终完整的一份 JSON 对象（包含 overview、highlights、groups，保留所有关键邮件的原始 messageId）：\n\n${partials.join('\n\n')}`;
    return this.invokeText(systemPrompt, reducePrompt, route);
  }
}
