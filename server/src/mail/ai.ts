// 邮件智能整理（MailAi）：批量模型分类/摘要/关键信息提取 + 本地验证码规则兜底 + 通知生成 + 用量入账
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EFFORTS, MAIL_CODE_TTL_MS } from '@cosyee/shared';
import type { CachePoint, DelegateEffort, Effort, LedgerAccountKind, LedgerBackend, MailAiRoute } from '@cosyee/shared';
import { createClaudeOneShot, runWithConcurrency } from '../evolve/triggerEval.js';
import { cachePointToRequest, emitLedgerRequest } from '../ledger/collect/common.js';
import { assetDir, readSkillAsset } from '../skillAssets.js';
import type { ClaudeTranslateDeps } from '../translate/claudeRunner.js';
import { NoTranslateAccountError, type TranslateQuotaHooks, type TranslateRun, type TranslateRunner, type TranslateRunnerFactory } from '../translate/engine.js';
import { fallbackKind } from '../translate/service.js';
import type { CachedMessageRow, MailCache } from './cache.js';
import type {
  MailAiConfig,
  MailCategory,
  MailCode,
  MailFact,
  MailNotice,
  MailNoticeKind,
} from './types.js';

export const MAIL_AI_BATCH_SIZE = 10;
export const MAIL_AI_CONCURRENCY = 2;
export const MAIL_AI_BODY_MAX_CHARS = 1500;
export const MAIL_NOTICE_MAX_AGE_MS = 24 * 60 * 60_000;
const MAIL_AI_TIMEOUT_MS = 60_000;
const MAIL_AI_THINKING_TIMEOUT_MS = 120_000;
const PROMPT_CACHE_TTL_MS = 30_000;
class MailAiTimeout extends Error {}

const asClaudeEffort = (e: DelegateEffort | null | undefined): Effort | null =>
  e && EFFORTS.some((x) => x.id === e) ? (e as Effort) : null;

const VALID_CATEGORIES = new Set<MailCategory>([
  'important',
  'code',
  'bill',
  'subscription',
  'social',
  'notification',
  'promo',
  'spam',
]);

/** 无法从磁盘读取 references/ai-triage.md 时的内置兜底提示词 */
export const DEFAULT_AI_TRIAGE_PROMPT = `# 邮件智能整理指南

你是用户的个人邮件整理助手。根据提供的邮件列表（每封包含 id、发件人、主题与正文节选），为每封邮件输出分类、一句话中文摘要、重要度、是否推送提醒、验证码和关键事实。

分类（category）必须为：important / code / bill / subscription / social / notification / promo / spam。
营销推广与群发 newsletter 归为 promo；钓鱼与诈骗归为 spam。
仅在验证码、账单到期、订阅续费或扣费、安全提醒、明显需要本人处理时将 notify 设为 true。
严格只输出一个 JSON 数组，每项包含 id, category, summary, importance(0-3), notify(bool), codes([{value,label}]), facts([{label,value}])。`;

/** HTML 转纯文本（去除 style/script 与标签，解码常见实体） */
export function htmlToPlainText(html: string): string {
  if (!html) return '';
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ───────────── 提示词读取（带 mtime 缓存） ─────────────

let cachedPrompt: { text: string; mtimeMs: number; checkedAt: number } | null = null;

export function loadAiTriagePrompt(now = Date.now()): string {
  if (cachedPrompt && now - cachedPrompt.checkedAt < PROMPT_CACHE_TTL_MS) {
    return cachedPrompt.text;
  }
  try {
    const root = assetDir('mail');
    if (root) {
      const full = path.join(root, 'references', 'ai-triage.md');
      const st = fs.statSync(full);
      if (cachedPrompt && cachedPrompt.mtimeMs === st.mtimeMs) {
        cachedPrompt.checkedAt = now;
        return cachedPrompt.text;
      }
      const text = readSkillAsset('mail', 'references/ai-triage.md');
      cachedPrompt = { text, mtimeMs: st.mtimeMs, checkedAt: now };
      return text;
    }
  } catch {
    // 读取失败时回退到内置常量
  }
  return DEFAULT_AI_TRIAGE_PROMPT;
}

// ───────────── 本地验证码规则兜底 ─────────────

const CODE_KEYWORD_RE =
  /(?:验证码|校验码|动态码|认证码|安全码|确认码|一次性密码|\b(?:verification\s+code|security\s+code|one[- ]time\s+(?:password|code)|passcode|auth(?:entication)?\s+code|otp|code)\b)/gi;

const NEGATIVE_PREFIX_RE =
  /(?:订单号|订单编号|单号|运单号|快递单号|交易号|流水号|发票号|工单号|编号|电话|手机|客服|热线|座机|传真|邮编|order\s*(?:no\.?|number|id|#)|tracking\s*(?:no\.?|number|#)?|invoice\s*(?:no\.?|number|#)?|tel(?:ephone)?|phone|mobile|hotline|call|fax|zip)\s*[:：#\-]?\s*$/i;

const CANDIDATE_CODE_RE =
  /(?<![A-Za-z0-9])(\d{4,8}|(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{6,8})(?![A-Za-z0-9])/g;

function looksLikeYear(val: string, text: string, idx: number): boolean {
  if (!/^(?:19|20)\d{2}$/.test(val)) return false;
  const after = text.slice(idx + val.length, idx + val.length + 3);
  const before = text.slice(Math.max(0, idx - 3), idx);
  if (/^\s*(?:年|[-/.]\d{1,2})/.test(after)) return true;
  if (/(?:\d{1,2}[-/.]|©|copyright\s*)$/i.test(before)) return true;
  return false;
}

function looksLikePhonePart(text: string, idx: number, len: number): boolean {
  const before = text.slice(Math.max(0, idx - 12), idx);
  const after = text.slice(idx + len, idx + len + 12);
  // 连字符/空格连接的电话号码段，如 400-800-1234、138-1234-5678、+86 13800138000
  if (/[+-]\s*$/.test(before) && /^\s*-\d{3,4}/.test(after)) return true;
  if (/\d{3,4}-\s*$/.test(before) || /^\s*-\d{3,4}/.test(after)) return true;
  if (/\+\d{1,3}[\s-]$/.test(before)) return true;
  return false;
}

/**
 * 本地规则提取验证码（模型关闭或调用失败时兜底）：
 * 在关键词附近匹配 4-8 位纯数字，或 6-8 位含数字的字母数字混合码，并过滤订单号/年份/电话号码。
 */
export function extractLocalCodes(subject: string, text: string): MailCode[] {
  const combined = `${subject}\n${text}`;
  const seen = new Set<string>();
  const out: MailCode[] = [];

  CODE_KEYWORD_RE.lastIndex = 0;
  let kwMatch: RegExpExecArray | null;
  while ((kwMatch = CODE_KEYWORD_RE.exec(combined)) !== null) {
    const kwStart = kwMatch.index;
    const kwEnd = kwStart + kwMatch[0].length;
    // 在关键词后 48 字符内优先找，若没找到再看关键词前 24 字符
    const windows: Array<{ start: number; end: number }> = [
      { start: kwEnd, end: Math.min(combined.length, kwEnd + 48) },
      { start: Math.max(0, kwStart - 24), end: kwStart },
    ];

    let foundForKw = false;
    for (const win of windows) {
      if (foundForKw) break;
      const slice = combined.slice(win.start, win.end);
      CANDIDATE_CODE_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = CANDIDATE_CODE_RE.exec(slice)) !== null) {
        const val = m[1]!;
        const absIdx = win.start + m.index;
        // 排除带负向标签前缀的订单号 / 电话号码等
        const immediateBefore = combined.slice(Math.max(0, absIdx - 24), absIdx);
        if (NEGATIVE_PREFIX_RE.test(immediateBefore)) continue;
        if (looksLikeYear(val, combined, absIdx)) continue;
        if (looksLikePhonePart(combined, absIdx, val.length)) continue;
        // 若是 6-8 位纯数字且紧接在金额符号后，排除
        if (/[$¥€£]\s*$/.test(immediateBefore)) continue;

        if (!seen.has(val)) {
          seen.add(val);
          out.push({ value: val, label: subject.trim() ? subject.trim().slice(0, 32) : '验证码' });
        }
        foundForKw = true;
        break;
      }
    }
  }
  return out;
}

// ───────────── JSON 容错解析 ─────────────

export interface ParsedAiItem {
  id: string;
  category: MailCategory;
  summary: string;
  importance: number;
  notify: boolean;
  codes: MailCode[];
  facts: MailFact[];
}

export interface ParsedAiBatch {
  results: Map<string, ParsedAiItem>;
  errors: Map<string, string>;
}

function sanitizeParsedItem(raw: unknown): ParsedAiItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o.id === 'string' ? o.id.trim() : '';
  const cat = typeof o.category === 'string' ? o.category.trim().toLowerCase() : '';
  if (!id || !VALID_CATEGORIES.has(cat as MailCategory)) return null;

  const summary = typeof o.summary === 'string' ? o.summary.trim().slice(0, 200) : '';
  const impNum = typeof o.importance === 'number' && Number.isFinite(o.importance) ? o.importance : 1;
  const importance = Math.max(0, Math.min(3, Math.round(impNum)));
  const notify = o.notify === true;

  const codes: MailCode[] = [];
  if (Array.isArray(o.codes)) {
    for (const c of o.codes) {
      if (!c || typeof c !== 'object') continue;
      const co = c as Record<string, unknown>;
      const value = typeof co.value === 'string' ? co.value.trim() : typeof co.value === 'number' ? String(co.value) : '';
      if (!value || value.length > 32) continue;
      const label = typeof co.label === 'string' && co.label.trim() ? co.label.trim().slice(0, 60) : undefined;
      codes.push(label ? { value, label } : { value });
    }
  }

  const facts: MailFact[] = [];
  if (Array.isArray(o.facts)) {
    for (const f of o.facts) {
      if (!f || typeof f !== 'object') continue;
      const fo = f as Record<string, unknown>;
      const label = typeof fo.label === 'string' ? fo.label.trim().slice(0, 40) : '';
      const value = typeof fo.value === 'string' ? fo.value.trim().slice(0, 120) : typeof fo.value === 'number' ? String(fo.value) : '';
      if (label && value) facts.push({ label, value });
    }
  }

  return { id, category: cat as MailCategory, summary, importance, notify, codes, facts };
}

/** 从损坏的数组文本里尽力提取单个合法 JSON 对象 */
function recoverObjectsFromText(body: string): unknown[] {
  const out: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let escape = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (inStr) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && start !== -1) {
        const chunk = body.slice(start, i + 1);
        try {
          out.push(JSON.parse(chunk));
        } catch { /* 跳过非法单个对象 */ }
        start = -1;
      }
    }
  }
  return out;
}

/** 容错解析模型返回的邮件整理 JSON 数组；单封缺失或非法写入 errors，同批其他邮件不受影响 */
export function parseAiTriageResponse(raw: string, expectedIds: readonly string[]): ParsedAiBatch {
  const results = new Map<string, ParsedAiItem>();
  const errors = new Map<string, string>();
  const expectedSet = new Set(expectedIds);

  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const body = (fenced ? fenced[1]! : trimmed).trim();

  let parsedList: unknown[] | null = null;
  const arrMatch = /\[[\s\S]*\]/.exec(body);
  if (arrMatch) {
    try {
      const parsed = JSON.parse(arrMatch[0]);
      if (Array.isArray(parsed)) parsedList = parsed;
    } catch {
      // 尝试去尾逗号后再解析
      try {
        const cleaned = arrMatch[0].replace(/,\s*([}\]])/g, '$1');
        const parsed = JSON.parse(cleaned);
        if (Array.isArray(parsed)) parsedList = parsed;
      } catch {
        parsedList = recoverObjectsFromText(arrMatch[0]);
      }
    }
  } else {
    const objMatch = /\{[\s\S]*\}/.exec(body);
    if (objMatch) {
      try {
        const parsed = JSON.parse(objMatch[0]);
        parsedList = Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        parsedList = recoverObjectsFromText(body);
      }
    }
  }

  if (parsedList) {
    for (const item of parsedList) {
      const clean = sanitizeParsedItem(item);
      if (clean && expectedSet.has(clean.id)) {
        results.set(clean.id, clean);
      }
    }
  }

  for (const id of expectedIds) {
    if (!results.has(id)) {
      errors.set(id, parsedList ? '模型返回缺失或字段非法' : '模型返回非合法 JSON');
    }
  }
  return { results, errors };
}

// ───────────── 用量记账 ─────────────

function recordMailUsage(
  point: CachePoint,
  meta: { backend: LedgerBackend; account?: string; accountKind?: LedgerAccountKind },
  now: () => number,
  effort: DelegateEffort | null = null,
): void {
  try {
    if (!point.id) return;
    const req = cachePointToRequest(point, {
      backend: meta.backend,
      id: `mail:${point.id}`,
      at: point.at ?? now(),
      account: meta.account || 'default',
      accountKind: meta.accountKind ?? fallbackKind(meta.backend),
      session: null,
      layer: 'mail',
      agent: null,
      toolUseId: null,
      effort,
    });
    emitLedgerRequest(req);
  } catch { /* 用量只为记账，绝不影响邮件整理 */ }
}

// ───────────── MailAi 类 ─────────────

export interface MailAiOptions {
  cache: MailCache;
  getConfig: () => MailAiConfig;
  claudeDeps?: ClaudeTranslateDeps;
  factory?: TranslateRunnerFactory;
  quota?: TranslateQuotaHooks;
  accountKind?: (backend: LedgerBackend, accountId: string) => LedgerAccountKind | null | undefined;
  /** 测试或自定义模型调用覆盖 */
  runModel?: (systemPrompt: string, userPrompt: string, signal: AbortSignal, route: MailAiRoute | null) => Promise<string>;
  onProcessed?: (accountId: string) => void;
  onNotice?: (notice: MailNotice) => void;
  now?: () => number;
  batchSize?: number;
  concurrency?: number;
}

export class MailAi {
  private readonly cache: MailCache;
  private readonly getConfig: () => MailAiConfig;
  private readonly claudeDeps: ClaudeTranslateDeps | null;
  private readonly factory?: TranslateRunnerFactory;
  private readonly quota?: TranslateQuotaHooks;
  private readonly accountKind?: MailAiOptions['accountKind'];
  private readonly customRunModel: MailAiOptions['runModel'];
  private readonly onProcessed?: MailAiOptions['onProcessed'];
  private readonly onNotice?: (notice: MailNotice) => void;
  private readonly now: () => number;
  private readonly batchSize: number;
  private readonly concurrency: number;
  private readonly queue = new Set<string>();
  private running: Promise<void> | null = null;
  private abortCtrl = new AbortController();
  private stopped = false;

  constructor(opts: MailAiOptions) {
    this.cache = opts.cache;
    this.getConfig = opts.getConfig;
    this.claudeDeps = opts.claudeDeps ?? null;
    this.factory = opts.factory;
    this.quota = opts.quota;
    this.accountKind = opts.accountKind;
    this.customRunModel = opts.runModel;
    this.onProcessed = opts.onProcessed;
    this.onNotice = opts.onNotice;
    this.now = opts.now ?? (() => Date.now());
    this.batchSize = opts.batchSize ?? MAIL_AI_BATCH_SIZE;
    this.concurrency = opts.concurrency ?? MAIL_AI_CONCURRENCY;
  }

  /** 将邮件 id 加入整理队列并异步触发处理 */
  enqueue(messageIds: readonly string[]): void {
    if (this.stopped || messageIds.length === 0) return;
    for (const id of messageIds) {
      if (id) this.queue.add(id);
    }
    if (!this.running) {
      this.running = this.drain().finally(() => {
        this.running = null;
        if (!this.stopped && this.queue.size > 0) {
          this.running = this.drain().finally(() => {
            this.running = null;
          });
        }
      });
    }
  }

  /** 直接处理指定邮件列表（可 await，便于测试与同步后等待） */
  async processMessages(messageIds: readonly string[]): Promise<void> {
    if (this.stopped || messageIds.length === 0) return;
    const cfg = this.getConfig();
    const items: Array<{ msg: CachedMessageRow; plainText: string }> = [];
    for (const id of messageIds) {
      const msg = this.cache.getMessage(id);
      if (!msg) continue;
      if (msg.ai) continue;
      if (msg.aiErr && msg.aiAttempts >= 2) continue;
      const body = this.cache.getBody(id);
      const rawText = body?.text?.trim()
        ? body.text.trim()
        : body?.html
          ? htmlToPlainText(body.html)
          : msg.snippet ?? '';
      items.push({ msg, plainText: rawText });
    }
    if (items.length === 0) return;

    // 模型关闭时：只跑本地验证码规则兜底
    if (!cfg.enabled) {
      for (const { msg, plainText } of items) {
        const localCodes = extractLocalCodes(msg.subject, plainText);
        if (localCodes.length > 0) {
          this.cache.saveLocalCodes(msg.id, localCodes);
          this.maybeEmitNotice(msg, {
            category: 'code',
            summary: msg.subject || '验证码邮件',
            notify: true,
            codes: localCodes,
          });
        }
      }
      return;
    }

    // 分批（每批 ≤10 封），限制并发 ≤2
    const batches: Array<Array<{ msg: CachedMessageRow; plainText: string }>> = [];
    for (let i = 0; i < items.length; i += this.batchSize) {
      batches.push(items.slice(i, i + this.batchSize));
    }

    const tasks = batches.map((batch) => async () => {
      await this.runBatch(batch, cfg.route);
      for (const accountId of new Set(batch.map(({ msg }) => msg.accountId))) this.onProcessed?.(accountId);
    });
    await runWithConcurrency(tasks, this.concurrency);
  }

  /** 等待当前队列处理完毕 */
  async flush(): Promise<void> {
    if (this.running) await this.running;
  }

  /** 供定期整理等任务复用模型调用（含换号、超时与 mail 层记账） */
  async runText(
    systemPrompt: string,
    userPrompt: string,
    route: MailAiRoute | null,
    signal?: AbortSignal,
  ): Promise<string> {
    if (this.stopped) throw new Error('已取消');
    const effSignal = signal ? AbortSignal.any([this.abortCtrl.signal, signal]) : this.abortCtrl.signal;
    return this.invokeModel(systemPrompt, userPrompt, effSignal, route);
  }

  stop(): void {
    this.stopped = true;
    this.queue.clear();
    this.abortCtrl.abort();
    this.abortCtrl = new AbortController();
  }

  private async drain(): Promise<void> {
    while (!this.stopped && this.queue.size > 0) {
      const batchIds = [...this.queue];
      this.queue.clear();
      try {
        await this.processMessages(batchIds);
      } catch {
        // 单个批次异常不影响队列生命周期
      }
    }
  }

  private async runBatch(
    batch: Array<{ msg: CachedMessageRow; plainText: string }>,
    route: MailAiRoute | null,
  ): Promise<void> {
    const { signal } = this.abortCtrl;
    if (this.stopped || signal.aborted) return;

    const payload = batch.map(({ msg, plainText }) => ({
      id: msg.id,
      from: msg.from ? (msg.from.name ? `${msg.from.name} <${msg.from.address}>` : msg.from.address) : '',
      subject: msg.subject,
      body: plainText.slice(0, MAIL_AI_BODY_MAX_CHARS),
    }));
    const systemPrompt = loadAiTriagePrompt(this.now());
    const userPrompt = `请整理以下 ${payload.length} 封邮件，严格输出 JSON 数组：\n\n${JSON.stringify(payload)}`;

    let rawText: string;
    try {
      rawText = await this.invokeModel(systemPrompt, userPrompt, signal, route);
    } catch (err) {
      if (signal.aborted) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      for (const { msg, plainText } of batch) {
        this.cache.updateAiError(msg.id, errMsg);
        // 模型失败时仍走本地验证码规则兜底
        const localCodes = extractLocalCodes(msg.subject, plainText);
        if (localCodes.length > 0) {
          this.cache.saveLocalCodes(msg.id, localCodes);
          this.maybeEmitNotice(msg, {
            category: 'code',
            summary: msg.subject || '验证码邮件',
            notify: true,
            codes: localCodes,
          });
        }
      }
      return;
    }
    if (signal.aborted) return;

    const expectedIds = batch.map((b) => b.msg.id);
    const parsed = parseAiTriageResponse(rawText, expectedIds);
    const ts = this.now();

    for (const { msg, plainText } of batch) {
      const res = parsed.results.get(msg.id);
      if (res) {
        // 补充本地规则检测到的验证码（模型漏提时兜底）
        const localCodes = extractLocalCodes(msg.subject, plainText);
        const codes = res.codes.length > 0 ? res.codes : localCodes;
        const notify = res.notify || codes.length > 0;
        this.cache.updateAiResult(msg.id, {
          category: res.category,
          summary: res.summary,
          importance: res.importance,
          codes,
          facts: res.facts,
          notify,
          aiAt: ts,
        });
        this.maybeEmitNotice(msg, {
          category: res.category,
          summary: res.summary,
          notify,
          codes,
        });
      } else {
        const errMsg = parsed.errors.get(msg.id) ?? '模型返回缺失';
        this.cache.updateAiError(msg.id, errMsg);
        const localCodes = extractLocalCodes(msg.subject, plainText);
        if (localCodes.length > 0) {
          this.cache.saveLocalCodes(msg.id, localCodes);
          this.maybeEmitNotice(msg, {
            category: 'code',
            summary: msg.subject || '验证码邮件',
            notify: true,
            codes: localCodes,
          });
        }
      }
    }
  }

  private async invokeModel(
    systemPrompt: string,
    userPrompt: string,
    signal: AbortSignal,
    route: MailAiRoute | null,
  ): Promise<string> {
    if (this.customRunModel) {
      return this.customRunModel(systemPrompt, userPrompt, signal, route);
    }
    if (!route) {
      if (!this.claudeDeps) throw new Error('未配置邮件整理模型依赖');
      const onUsage: TranslateRun['onUsage'] = (point, meta) => {
        recordMailUsage(point, meta, this.now, null);
      };
      const oneShot = createClaudeOneShot(this.claudeDeps, 'haiku', MAIL_AI_TIMEOUT_MS, onUsage);
      return oneShot(systemPrompt, userPrompt, signal);
    }

    const factory = this.factory;
    if (!factory) throw new Error('未配置邮件整理模型依赖');
    const effort = route.backend === 'claude' ? asClaudeEffort(route.effort) : route.effort;
    const timeoutMs = route.backend === 'claude' && (!effort || effort === 'low') ? MAIL_AI_TIMEOUT_MS : MAIL_AI_THINKING_TIMEOUT_MS;
    const exclude: string[] = [];
    let lastError: unknown;
    for (;;) {
      if (signal.aborted) throw new Error('已取消');
      let runner: TranslateRunner;
      try {
        runner = factory.create(route, { exclude: [...exclude], systemPrompt, rawMessage: true, effort });
      } catch (error) {
        throw exclude.length && error instanceof NoTranslateAccountError ? lastError : error;
      }
      const accountId = runner.accountId;
      let result: string;
      try {
        if (exclude.length && (!accountId || exclude.includes(accountId))) throw lastError;
        result = await this.runAttempt(runner, userPrompt, signal, timeoutMs, effort);
      } catch (error) {
        if (signal.aborted || error instanceof MailAiTimeout || !accountId || exclude.includes(accountId)) throw error;
        const message = error instanceof Error ? error.message : String(error);
        let exhausted = false;
        try {
          exhausted = this.quota?.noteFailure(route.backend, accountId, route.model, message) != null;
        } catch { /* 额度记忆失败时保留原始错误 */ }
        if (!exhausted) throw error;
        lastError = error;
        exclude.push(accountId);
        continue;
      } finally {
        runner.dispose();
      }
      if (accountId) {
        try {
          this.quota?.noteSuccess(route.backend, accountId, route.model);
        } catch { /* 额度记忆失败不影响整理结果 */ }
      }
      return result;
    }
  }

  private async runAttempt(
    runner: TranslateRunner, userPrompt: string, signal: AbortSignal, timeoutMs: number, effort: DelegateEffort | null,
  ): Promise<string> {
    const onUsage: TranslateRun['onUsage'] = (point, meta) => {
      const account = meta.account ?? runner.accountId;
      try {
        const accountKind = meta.accountKind ?? (account ? this.accountKind?.(meta.backend, account) : undefined);
        recordMailUsage(point, { ...meta, account, accountKind: accountKind ?? undefined }, this.now, effort);
      } catch { /* 用量只为记账 */ }
    };
    const ac = new AbortController();
    let rejectAttempt!: (error: Error) => void;
    const interrupted = new Promise<never>((_, reject) => { rejectAttempt = reject; });
    const interrupt = (error: Error) => {
      rejectAttempt(error);
      ac.abort();
    };
    const onAbort = () => interrupt(new Error('已取消'));
    if (signal.aborted) throw new Error('已取消');
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => interrupt(new MailAiTimeout('整理超时')), timeoutMs);
    try {
      const res = await Promise.race([interrupted, runner.run({
        lang: 'zh',
        text: userPrompt,
        signal: ac.signal,
        onDelta: () => {},
        onUsage,
      })]);
      return res.text;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** 满足条件时写入通知并回调广播（24 小时内 + 去重） */
  maybeEmitNotice(
    msg: Pick<CachedMessageRow, 'id' | 'accountId' | 'subject' | 'from' | 'date'>,
    info: { category: MailCategory; summary: string; notify: boolean; codes: MailCode[] },
  ): MailNotice | null {
    const hasCode = info.codes.length > 0;
    if (!info.notify && !hasCode) return null;

    const now = this.now();
    // 超过 24 小时的历史邮件不通知
    if (!msg.date || now - msg.date > MAIL_NOTICE_MAX_AGE_MS) return null;

    let kind: MailNoticeKind;
    if (hasCode) {
      kind = 'code';
    } else if (info.category === 'bill') {
      kind = 'bill';
    } else if (info.category === 'subscription') {
      kind = 'subscription';
    } else {
      kind = 'important';
    }

    const fromLabel = msg.from?.name || msg.from?.address || '(未知)';
    const title = info.summary.trim() || msg.subject.trim() || '(无主题)';
    const notice: MailNotice = {
      id: `mn_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      messageId: msg.id,
      accountId: msg.accountId,
      kind,
      from: fromLabel,
      title,
      ...(hasCode ? { code: info.codes[0]!.value, expiresAt: msg.date + MAIL_CODE_TTL_MS } : {}),
      createdAt: now,
      read: false,
    };

    const inserted = this.cache.insertNotice(notice);
    if (!inserted) return null;
    this.onNotice?.(notice);
    return notice;
  }
}
