// 内置浏览器登录态保持与自动续期（KeepLoginService）。
// 定时用后台隐藏标签访问登记的站点以续期会话，判定掉线/风控并广播通知。
// 持久化文件 <dataHome>/browser/keep-login.json（0600，原子写），绝不保存 cookie 值或页面正文。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  BrowserDisplay,
  KeepLoginInput,
  KeepLoginItem,
  KeepLoginMailSyncAccount,
  KeepLoginResult,
  KeepLoginSource,
} from '@cosyee/shared';
import { ScheduleError } from '../scheduler/spec.js';
import { scheduler } from '../scheduler/index.js';
import { HttpError } from '../workspaces.js';
import { detectRisk } from '../video/risk.js';
import { withBackgroundTab } from './cdpTab.js';
import { isHeadlessHost as defaultIsHeadlessHost } from './chrome.js';
import type { BrowserCookie } from './manager.js';

import { computeNextRefreshAt, expiryRefreshAt, extractAccountFromTitle, hostMatches, pickLoginCookie, renewalResult, siteLabelFor } from './keepLoginCookies.js';
import type { LoginPlan } from './keepLoginFlow.js';
import type { KeepLoginLoginResult } from '@cosyee/shared';

export { hostMatches };
const KEEP_LOGIN_JOB = 'browser.keepLogin.refresh';
const jobId = (id: string) => KEEP_LOGIN_JOB + ':' + id;

export class KeepLoginConflict extends HttpError {
  constructor(readonly code: string, message: string) { super(409, message); }
}

const DEFAULT_INTERVAL_HOURS = 24;
const MIN_INTERVAL_HOURS = 1;
const MAX_INTERVAL_HOURS = 24 * 30;
const TAB_TIMEOUT_MS = 45_000;
const TAB_DWELL_MS: [number, number] = [2_000, 4_000];
const RISK_BACKOFF_HOURS = [6, 24, 72] as const;
const TEXT_SNIPPET_LIMIT = 3_000;

export const DEFAULT_LOGOUT_HOSTS: readonly string[] = [
  'accounts.google.com',
  'login.live.com',
  'login.microsoftonline.com',
];

/** 标题里直接出现即视为登录页 */
const LOGIN_TITLE_RE = /(?:sign\s*in|log\s*in|登录|登入)/i;

/** 正文前 3000 字里出现强登录墙提示即视为已掉线 */
const LOGIN_WALL_STRONG_RE = /(?:enter\s+your\s+password|session\s+has\s+expired|your\s+session\s+(?:has\s+)?expired|sign\s*in\s+to\s+continue|please\s+sign\s*in|please\s+log\s*in|choose\s+an\s+account|use\s+another\s+account|请重新登录|登录已过期|会话已过期|请先登录|请输入密码|扫码登录|密码登录)/i;

/** 较短页面（<800 字）出现通用登录词也判登录墙，避免长正文（如收件箱邮件主题）误报 */
const LOGIN_WALL_SHORT_RE = /(?:sign\s*in|log\s*in|登录)/i;
const SHORT_PAGE_LEN = 800;

export interface PageCheckSnapshot {
  finalUrl: string;
  title: string;
  text: string;
  status: number | null;
}

export interface EvaluateTarget {
  expectHost: string;
  logoutHosts?: readonly string[];
}

export interface PageEvaluation {
  result: 'ok' | 'logged_out' | 'risk';
  reason?: string;
}

export interface KeepLoginSessionLike {
  isUserControl(): boolean;
  displayState(): BrowserDisplay;
  cdpUrl(): Promise<string>;
  runLoginFlow?(url: string, plan: LoginPlan, signal: AbortSignal): Promise<KeepLoginLoginResult>;
  cookies(): Promise<BrowserCookie[]>;
}

export interface KeepLoginOptions {
  /** 持久化文件路径（<dataHome>/browser/keep-login.json） */
  file: string;
  getSession: (profile: string) => KeepLoginSessionLike;
  /** 掉线或续期未生效时发出一次 browser.login 提醒 */
  onLoggedOut?: (item: KeepLoginItem) => void;
  /** 任何条目或检查结果变化时触发 */
  onChanged?: () => void;
  /** 测试注入：替换后台标签访问 */
  visitTab?: (
    cdpUrl: string,
    url: string,
    opts: { timeoutMs: number; dwellMs: [number, number] },
  ) => Promise<PageCheckSnapshot>;
  now?: () => number;
  random?: () => number;
  platform?: NodeJS.Platform;
  isHeadlessHost?: () => boolean;
  scheduler?: Pick<typeof scheduler, 'upsertKeyed' | 'pause' | 'resume' | 'unregister' | 'reschedule'>;
}

interface StoredKeepLoginItem extends KeepLoginItem {
  /** 连续命中风控次数（ok 后清零），用于 6h / 24h / 72h 退避 */
  riskStreak?: number;
}

export function extractHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** 纯函数：根据后台标签访问结果判定登录态（ok / logged_out / risk） */
export function evaluateKeepLoginPage(snap: PageCheckSnapshot, target: EvaluateTarget): PageEvaluation {
  const finalUrl = snap.finalUrl || '';
  const title = snap.title || '';
  const text = (snap.text || '').slice(0, TEXT_SNIPPET_LIMIT);
  const status = snap.status;

  // 1. 明确的限流 / 拒绝状态码直接判风控
  if (status === 412) return { result: 'risk', reason: 'HTTP 412 触发平台风控拦截' };
  if (status === 429) return { result: 'risk', reason: 'HTTP 429 请求过于频繁' };
  if (status === 403) return { result: 'risk', reason: 'HTTP 403 访问被拒绝' };

  const finalHost = extractHost(finalUrl);

  // 2. 落到已知或自定义登录页域名 → logged_out（先于风控检测，避免 accounts.google.com/.../challenge 被误判为风控）
  const logoutHosts = [...DEFAULT_LOGOUT_HOSTS, ...(target.logoutHosts ?? [])];
  if (finalHost && logoutHosts.some((h) => hostMatches(finalHost, h))) {
    return { result: 'logged_out', reason: `已跳转到登录页（${finalHost}）` };
  }

  // 3. 风控检测（验证码页 / 412 / 461 / 风控文案）
  const riskReason = detectRisk({
    url: finalUrl,
    ...(status !== null ? { status } : {}),
    body: `<title>${title}</title>\n${text}`,
  });
  if (riskReason) {
    return { result: 'risk', reason: riskReason };
  }

  // 4. 最终主机名不匹配 expectHost（允许子域匹配）→ logged_out
  if (target.expectHost && (!finalHost || !hostMatches(finalHost, target.expectHost))) {
    return {
      result: 'logged_out',
      reason: finalHost ? `跳转到了非预期域名（${finalHost}）` : '页面未停留在预期域名',
    };
  }

  // 5. URL 正常但标题或正文明显是登录墙 → logged_out
  if (LOGIN_TITLE_RE.test(title)) {
    return { result: 'logged_out', reason: '页面标题显示需要登录' };
  }
  if (LOGIN_WALL_STRONG_RE.test(text)) {
    return { result: 'logged_out', reason: '页面正文提示需要重新登录' };
  }
  const trimmedText = text.trim();
  if (trimmedText.length > 0 && trimmedText.length < SHORT_PAGE_LEN && LOGIN_WALL_SHORT_RE.test(trimmedText)) {
    return { result: 'logged_out', reason: '页面呈现登录入口' };
  }

  return { result: 'ok' };
}

/** 计算风控退避时长（小时）：6h / 24h / 72h 递增 */
export function riskBackoffHours(streak: number): number {
  const idx = Math.max(0, Math.min(streak - 1, RISK_BACKOFF_HOURS.length - 1));
  return RISK_BACKOFF_HOURS[idx]!;
}

function sameKey(a: KeepLoginItem, b: KeepLoginItem) {
  return a.profile === b.profile && a.expectHost === b.expectHost && a.account?.toLowerCase() === b.account?.toLowerCase();
}

function selectCookie(item: StoredKeepLoginItem, now: number) {
  const pick = pickLoginCookie(item.cookies ?? [], item.expectHost, item.loginCookie, now);
  item.detectedCookie = item.loginCookie ? undefined : pick.name;
  item.expiryKind = pick.kind;
  item.cookieExpiresAt = pick.expiresAt;
}

function mergeLinks(item: StoredKeepLoginItem, other: StoredKeepLoginItem) {
  if (other.mailAccountId) {
    item.mailAccountId = other.mailAccountId;
    item.source = 'mail';
  }
  item.loginCookie ??= other.loginCookie;
  item.vaultItemId ??= other.vaultItemId;
  item.otpItemId ??= other.otpItemId;
  item.enabled &&= other.enabled;
  item.backoffUntil = Math.max(item.backoffUntil ?? 0, other.backoffUntil ?? 0) || undefined;
  item.lastRefreshAt = Math.max(item.lastRefreshAt ?? 0, other.lastRefreshAt ?? 0) || undefined;
  item.riskStreak = Math.max(item.riskStreak ?? 0, other.riskStreak ?? 0) || undefined;
}

function normalizeUrl(raw: unknown): { url: string; host: string } {
  if (typeof raw !== 'string') throw new HttpError(400, '缺少 url');
  const trimmed = raw.trim();
  if (!trimmed) throw new HttpError(400, 'url 不能为空');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, 'url 格式不合法');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'url 仅支持 http/https');
  }
  return { url: parsed.toString(), host: parsed.hostname.toLowerCase() };
}

function normalizeHostList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out = new Set<string>();
  for (const item of input) {
    if (typeof item !== 'string') continue;
    const h = item.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
    if (h) out.add(h);
  }
  return [...out];
}

function normalizeIntervalHours(input: unknown, fallback = DEFAULT_INTERVAL_HOURS): number {
  if (input === undefined || input === null) return fallback;
  const n = Number(input);
  if (!Number.isFinite(n)) throw new HttpError(400, 'intervalHours 不合法');
  return Math.max(MIN_INTERVAL_HOURS, Math.min(MAX_INTERVAL_HOURS, Math.round(n)));
}

function stripInternal(item: StoredKeepLoginItem): KeepLoginItem {
  const { riskStreak: _ignored, ...pub } = item;
  return { ...pub, logoutHosts: [...pub.logoutHosts] };
}

async function defaultVisitTab(
  cdpUrl: string,
  url: string,
  opts: { timeoutMs: number; dwellMs: [number, number] },
): Promise<PageCheckSnapshot> {
  return withBackgroundTab(
    cdpUrl,
    url,
    async (tab) => {
      const evaluated = await tab
        .evaluate<{ title: string; text: string }>(
          `({ title: document.title || '', text: (document.body && document.body.innerText || '').slice(0, ${TEXT_SNIPPET_LIMIT}) })`,
        )
        .catch(() => ({ title: '', text: '' }));
      const finalUrl = await tab.url().catch(() => '');
      return {
        finalUrl,
        title: typeof evaluated?.title === 'string' ? evaluated.title : '',
        text: typeof evaluated?.text === 'string' ? evaluated.text : '',
        status: tab.status(),
      };
    },
    { timeoutMs: opts.timeoutMs, dwellMs: opts.dwellMs },
  );
}

export class KeepLoginService {
  private readonly opts: KeepLoginOptions;
  private items: StoredKeepLoginItem[] = [];
  private started = false;
  private loggingIn = false;
  private checkChain: Promise<void> = Promise.resolve();
  private get engine() { return this.opts.scheduler ?? scheduler; }

  constructor(opts: KeepLoginOptions) {
    this.opts = opts;
    this.load();
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private random(): number {
    return this.opts.random ? this.opts.random() : Math.random();
  }

  private platform(): NodeJS.Platform {
    return this.opts.platform ?? process.platform;
  }

  private isHeadless(): boolean {
    return this.opts.isHeadlessHost ? this.opts.isHeadlessHost() : defaultIsHeadlessHost(this.platform());
  }

  /** 是否允许后台自动扫描（Windows 隐藏窗口或无界面主机；macOS / 有桌面 Linux 会弹窗，跳过） */
  private canRunBackgroundScan(): boolean {
    return this.platform() === 'win32' || this.isHeadless();
  }

  private load(): void {
    if (!fs.existsSync(this.opts.file)) {
      this.items = [];
      return;
    }
    try {
      const raw = fs.readFileSync(this.opts.file, 'utf8');
      const parsed = JSON.parse(raw) as { items?: unknown };
      if (!Array.isArray(parsed?.items)) {
        this.items = [];
        return;
      }
      const valid: StoredKeepLoginItem[] = [];
      for (const entry of parsed.items) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        if (typeof e.id !== 'string' || !e.id) continue;
        if (typeof e.url !== 'string' || !e.url) continue;
        const host = typeof e.expectHost === 'string' && e.expectHost ? e.expectHost.toLowerCase() : extractHost(e.url);
        const source: KeepLoginSource = e.source === 'mail' ? 'mail' : 'manual';
        const item: StoredKeepLoginItem = {
          id: e.id,
          profile: typeof e.profile === 'string' && e.profile.trim() ? e.profile.trim() : 'default',
          name: typeof e.name === 'string' && e.name.trim() ? e.name.trim() : host || e.url,
          url: e.url,
          expectHost: host,
          logoutHosts: normalizeHostList(e.logoutHosts),
          intervalHours:
            typeof e.intervalHours === 'number' && Number.isFinite(e.intervalHours)
              ? Math.max(MIN_INTERVAL_HOURS, Math.min(MAX_INTERVAL_HOURS, Math.round(e.intervalHours)))
              : DEFAULT_INTERVAL_HOURS,
          enabled: typeof e.enabled === 'boolean' ? e.enabled : true,
          source,
          ...(typeof e.mailAccountId === 'string' && e.mailAccountId ? { mailAccountId: e.mailAccountId } : {}),
          ...(typeof e.lastCheckAt === 'number' && Number.isFinite(e.lastCheckAt) ? { lastCheckAt: e.lastCheckAt } : {}),
          ...(e.lastResult === 'ok' || e.lastResult === 'logged_out' || e.lastResult === 'risk' || e.lastResult === 'error'
            ? { lastResult: e.lastResult as KeepLoginResult }
            : {}),
          ...(typeof e.finalUrl === 'string' ? { finalUrl: e.finalUrl } : {}),
          ...(typeof e.title === 'string' ? { title: e.title } : {}),
          ...(typeof e.cookieExpiresAt === 'number' && Number.isFinite(e.cookieExpiresAt)
            ? { cookieExpiresAt: e.cookieExpiresAt }
            : {}),
          ...(typeof e.error === 'string' ? { error: e.error } : {}),
          ...(typeof e.notifiedAt === 'number' && Number.isFinite(e.notifiedAt) ? { notifiedAt: e.notifiedAt } : {}),
          ...(typeof e.backoffUntil === 'number' && Number.isFinite(e.backoffUntil) ? { backoffUntil: e.backoffUntil } : {}),
          ...(typeof e.nextDueAt === 'number' && Number.isFinite(e.nextDueAt) ? { nextDueAt: e.nextDueAt } : {}),
          ...(typeof e.riskStreak === 'number' && Number.isFinite(e.riskStreak) && e.riskStreak > 0
            ? { riskStreak: Math.floor(e.riskStreak) }
            : {}),
        };
        item.siteLabel = siteLabelFor(host);
        for (const key of ['account', 'loginCookie', 'detectedCookie', 'vaultItemId', 'otpItemId'] as const) {
          if (typeof e[key] === 'string' && e[key].trim()) item[key] = e[key].trim();
        }
        if (!item.account && source === 'mail') item.account = extractAccountFromTitle(item.name);
        if (e.expiryKind === 'cookie' || e.expiryKind === 'session') item.expiryKind = e.expiryKind;
        if (e.renewState === 'extended' || e.renewState === 'unchanged') item.renewState = e.renewState;
        if (typeof e.deferredSince === 'number') item.deferredSince = e.deferredSince;
        item.lastRefreshAt = typeof e.lastRefreshAt === 'number' ? e.lastRefreshAt : item.lastCheckAt;
        if (Array.isArray(e.cookies)) {
          item.cookies = e.cookies.filter(c => typeof c?.name === 'string' && typeof c.domain === 'string'
            && (c.expiresAt === null || Number.isFinite(c.expiresAt)) && typeof c.httpOnly === 'boolean')
            .slice(0, 50).map(({ name, domain, expiresAt, httpOnly }) => ({ name, domain, expiresAt, httpOnly }));
        }
        const duplicate = valid.find(i => sameKey(i, item));
        if (duplicate) mergeLinks(duplicate, item);
        else valid.push(item);
      }
      this.items = valid;
    } catch (e) {
      console.warn('[keep-login] 读取 keep-login.json 失败，使用空列表:', e);
      this.items = [];
    }
  }

  private save(): void {
    const dir = path.dirname(this.opts.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.opts.file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ items: this.items }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.opts.file);
  }

  private emitChanged(): void {
    try {
      this.opts.onChanged?.();
    } catch { /* ignore */ }
  }

  private emitLoggedOut(item: KeepLoginItem): void {
    try {
      this.opts.onLoggedOut?.(item);
    } catch { /* ignore */ }
  }

  list(profile?: string): KeepLoginItem[] {
    const p = profile?.trim();
    const list = p ? this.items.filter((i) => i.profile === p) : this.items;
    return list.map(stripInternal);
  }

  upsert(input: KeepLoginInput): KeepLoginItem {
    if (!input || typeof input !== 'object') throw new HttpError(400, '请求体不合法');
    const { url, host } = normalizeUrl(input.url);
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    const byId = this.items.find(i => i.id === id);
    const profile = typeof input.profile === 'string' && input.profile.trim() ? input.profile.trim() : byId?.profile ?? 'default';
    const expectHost = normalizeHostList([input.expectHost])[0] ?? (byId?.url === url ? byId.expectHost : host);
    const account = typeof input.account === 'string' ? input.account.trim() || undefined : byId?.account;
    const existing = byId ?? this.items.find(i => i.profile === profile && i.expectHost === expectHost
      && i.account?.toLowerCase() === account?.toLowerCase());
    const item: StoredKeepLoginItem = {
      ...existing,
      id: existing?.id ?? (id || 'kl_' + crypto.randomBytes(6).toString('hex')),
      profile, url, expectHost, account, siteLabel: siteLabelFor(expectHost),
      name: typeof input.name === 'string' && input.name.trim() ? input.name.trim() : existing?.name ?? expectHost,
      logoutHosts: input.logoutHosts === undefined ? existing?.logoutHosts ?? [] : normalizeHostList(input.logoutHosts),
      intervalHours: normalizeIntervalHours(input.intervalHours, existing?.intervalHours),
      enabled: typeof input.enabled === 'boolean' ? input.enabled : existing?.enabled ?? true,
      source: input.source === 'mail' ? 'mail' : existing?.source ?? 'manual',
      mailAccountId: typeof input.mailAccountId === 'string' && input.mailAccountId || existing?.mailAccountId,
    };
    if (existing && !sameKey(item, existing)) {
      delete item.cookies;
      delete item.vaultItemId;
      delete item.otpItemId;
      delete item.loginCookie;
      delete item.renewState;
      delete item.notifiedAt;
      delete item.lastResult;
      delete item.title;
      delete item.finalUrl;
      delete item.error;
      delete item.nextDueAt;
      selectCookie(item, this.now());
    }
    if (existing) this.items[this.items.indexOf(existing)] = item;
    else this.items.push(item);
    this.mergeDuplicate(item);
    for (const key of ['loginCookie', 'vaultItemId', 'otpItemId'] as const) {
      if (typeof input[key] === 'string') item[key] = input[key].trim() || undefined;
    }
    if (item.loginCookie !== existing?.loginCookie) {
      if (item.renewState === 'unchanged') {
        delete item.notifiedAt;
        if (item.error === '续期未生效') delete item.error;
      }
      delete item.renewState;
      selectCookie(item, this.now());
    }
    if (item.lastCheckAt !== undefined && (item.loginCookie !== existing?.loginCookie || existing?.intervalHours !== item.intervalHours)) {
      item.nextDueAt = this.next(item);
    }
    this.register(item, typeof input.enabled === 'boolean');
    this.save();
    this.emitChanged();
    return stripInternal(item);
  }

  private mergeDuplicate(item: StoredKeepLoginItem) {
    const other = this.items.find(i => i !== item && sameKey(i, item));
    if (!other) return;
    mergeLinks(item, other);
    this.items.splice(this.items.indexOf(other), 1);
    if (this.started) this.engine.unregister(jobId(other.id));
  }

  remove(id: string): boolean {
    if (typeof id !== 'string' || !id.trim()) throw new HttpError(400, '缺少 id');
    const idx = this.items.findIndex(i => i.id === id);
    if (idx < 0) return false;
    this.items.splice(idx, 1);
    if (this.started) this.engine.unregister(jobId(id));
    this.save();
    this.emitChanged();
    return true;
  }

  syncFromMail(accounts: readonly KeepLoginMailSyncAccount[]): void {
    const active = new Set<string>();
    for (const acc of accounts) {
      if (!acc?.id || !acc.keepLogin || !acc.webLoginUrl) continue;
      let normalized;
      try { normalized = normalizeUrl(acc.webLoginUrl); } catch { continue; }
      active.add(acc.id);
      const existing = this.items.find(i => i.source === 'mail' && i.mailAccountId === acc.id);
      const account = acc.email?.trim() || '';
      const name = account || normalized.host;
      if (existing && existing.url === normalized.url && existing.name === name && existing.profile === 'default'
        && existing.expectHost === normalized.host && existing.account === (account || undefined)) continue;
      this.upsert({ id: existing?.id ?? 'mail_' + acc.id, profile: 'default', source: 'mail', account, name,
        mailAccountId: acc.id, url: normalized.url, expectHost: normalized.host });
    }
    for (const item of [...this.items]) {
      if (item.source === 'mail' && !active.has(item.mailAccountId ?? '')) this.remove(item.id);
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const item of this.items) this.register(item);
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    for (const item of this.items) this.engine.unregister(jobId(item.id));
  }

  private next(item: StoredKeepLoginItem) {
    return computeNextRefreshAt(item, this.now(), () => this.random());
  }

  private schedule(item: StoredKeepLoginItem) {
    return { kind: 'nextAt' as const, nextAt: () => item.nextDueAt ?? null };
  }

  private register(item: StoredKeepLoginItem, explicit = false) {
    if (!this.started) return;
    const now = this.now();
    item.nextDueAt = Math.max(item.nextDueAt ?? now + Math.round((1 + this.random() * 4) * 60_000),
      item.backoffUntil ?? 0, (item.lastRefreshAt ?? -Infinity) + 1_800_000);
    const id = this.engine.upsertKeyed({
      id: KEEP_LOGIN_JOB, owner: 'browser.keepLogin',
      title: '登录态续期：' + (item.account ? item.siteLabel + ' · ' + item.account : item.name),
      group: 'browser', lane: 'network', cost: 'medium', overlap: 'skip', timeoutMs: 90_000,
      schedule: this.schedule(item), initialAt: item.nextDueAt,
      onPauseChange: paused => {
        item.enabled = !paused;
        this.save();
        this.emitChanged();
      },
      beforeManualRun: () => {
        try { this.assertAvailable(item); }
        catch (e) {
          if (e instanceof KeepLoginConflict) throw new ScheduleError(e.status, e.code, e.message);
          throw e;
        }
      },
      run: ctx => this.enqueue(async () => {
        if (ctx.signal.aborted || !this.started || !this.items.includes(item)) return;
        const now = this.now();
        if (ctx.manual) this.assertAvailable(item);
        else if (!item.enabled || (item.nextDueAt ?? 0) > now) {
          ctx.skip('已暂停或尚未到期');
          ctx.setNextAt(item.nextDueAt ?? null);
          return;
        }
        if (!this.canRunBackgroundScan()) {
          item.nextDueAt = now + 1_800_000;
          ctx.skip('当前主机不支持后台访问');
        } else {
          const session = this.opts.getSession(item.profile);
          if (session.isUserControl() || session.displayState() === 'front') {
            const first = item.deferredSince === undefined;
            item.deferredSince ??= now;
            item.nextDueAt = now + 60_000;
            if (first) { this.save(); this.emitChanged(); }
            ctx.skip('用户正在操作');
          } else {
            await this.runSingleCheck(item, session, !!ctx.manual);
          }
        }
        ctx.setNextAt(item.nextDueAt ?? null);
      }),
    }, item.id);
    if (!item.enabled) this.engine.pause(id);
    else if (explicit) this.engine.resume(id);
    this.engine.reschedule(id, this.schedule(item));
  }

  /** 串行化单次检查，确保同一时刻只跑一个 */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.checkChain.then(fn, fn);
    this.checkChain = next.then(() => undefined, () => undefined);
    return next;
  }

  get(id: string) {
    if (typeof id !== 'string' || !id.trim()) throw new HttpError(400, '缺少 id');
    const item = this.items.find(i => i.id === id);
    if (!item) throw new HttpError(404, '未找到该保持登录条目');
    return item;
  }

  private assertAvailable(item: StoredKeepLoginItem, login = false) {
    if (item.backoffUntil && item.backoffUntil > this.now()) {
      throw new KeepLoginConflict('risk_backoff', '风控退避至 ' + new Date(item.backoffUntil).toISOString());
    }
    const session = this.opts.getSession(item.profile);
    if (session.isUserControl() || (!login && session.displayState() === 'front')) {
      throw new KeepLoginConflict('browser_busy', '用户正在操作内置浏览器');
    }
    return session;
  }

  async checkNow(id: string): Promise<KeepLoginItem> {
    this.assertAvailable(this.get(id));
    return this.enqueue(async () => {
      const item = this.get(id);
      await this.runSingleCheck(item, this.assertAvailable(item), true);
      this.reschedule(item);
      return stripInternal(item);
    });
  }

  private reschedule(item: StoredKeepLoginItem) {
    if (this.started && this.items.includes(item)) this.engine.reschedule(jobId(item.id), this.schedule(item));
  }

  async login(id: string, resolve: (item: KeepLoginItem) => Promise<LoginPlan | null>): Promise<KeepLoginLoginResult> {
    if (this.loggingIn) throw new KeepLoginConflict('login_busy', '已有一键登录正在进行');
    const item = this.get(id);
    this.assertAvailable(item, true);
    this.loggingIn = true;
    try {
      return await this.enqueue(async () => {
        const session = this.assertAvailable(item, true);
        if (!session.runLoginFlow || !this.items.includes(item)) return { ok: false, step: 'open', message: '无法启动登录' };
        let result: KeepLoginLoginResult;
        try {
          const plan = await resolve(stripInternal(item));
          if (!plan || !this.items.includes(item)) return { ok: false, step: 'credentials', message: '请检查关联凭据' };
          result = await session.runLoginFlow(item.url, plan, AbortSignal.timeout(90_000));
        } catch {
          return { ok: false, step: 'login', message: '登录中断，请在浏览器中手动完成' };
        }
        if (this.items.includes(item)) {
          if (result.ok) await this.runSingleCheck(item, session, true);
          else if (result.step === 'risk') {
            this.applyRisk(item, this.now(), result.message);
            this.save();
            this.emitChanged();
          }
          this.reschedule(item);
        }
        return result;
      });
    } finally { this.loggingIn = false; }
  }

  private applyRisk(item: StoredKeepLoginItem, now: number, reason: string) {
    item.lastResult = 'risk';
    item.error = reason;
    item.riskStreak = (item.riskStreak ?? 0) + 1;
    item.backoffUntil = now + riskBackoffHours(item.riskStreak) * 3_600_000;
    item.nextDueAt = item.backoffUntil;
  }

  private async runSingleCheck(item: StoredKeepLoginItem, session: KeepLoginSessionLike, manual: boolean): Promise<void> {
    const visit = this.opts.visitTab ?? defaultVisitTab;
    const prevResult = item.lastResult;
    const checkedAt = this.now();
    const oldExpiry = item.cookieExpiresAt;
    const due = !manual && expiryRefreshAt(item) <= checkedAt;
    item.lastRefreshAt = checkedAt;
    delete item.deferredSince;

    let snap: PageCheckSnapshot;
    try {
      const cdp = await session.cdpUrl();
      snap = await visit(cdp, item.url, { timeoutMs: TAB_TIMEOUT_MS, dwellMs: TAB_DWELL_MS });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      item.lastCheckAt = checkedAt;
      item.error = msg;
      // 超时 / 导航失败不覆盖上次 ok / logged_out 判断
      if (prevResult !== 'ok' && prevResult !== 'logged_out') {
        item.lastResult = 'error';
      }
      item.nextDueAt = this.next(item);
      this.save();
      this.emitChanged();
      return;
    }

    const evaluation = evaluateKeepLoginPage(snap, {
      expectHost: item.expectHost,
      logoutHosts: item.logoutHosts,
    });

    item.lastCheckAt = checkedAt;
    item.finalUrl = snap.finalUrl;
    item.title = snap.title;

    const account = !item.account && evaluation.result === 'ok' && extractAccountFromTitle(snap.title);
    if (!this.items.includes(item)) return;
    try {
      const cookies = (await session.cookies()).filter(c => hostMatches(item.expectHost, c.domain))
        .map(({ name, domain, expires, httpOnly }) => ({
          name, domain, expiresAt: expires > 0 ? Math.round(expires * 1000) : null, httpOnly,
        }));
      item.cookies = cookies;
      selectCookie(item, checkedAt);
      const selected = item.loginCookie ?? item.detectedCookie;
      item.cookies = cookies.sort((a, b) => Number(b.name === selected) - Number(a.name === selected)).slice(0, 50);
    } catch { /* 读取失败保留上次结果 */ }
    if (!this.items.includes(item)) return;

    let notify = false;
    if (evaluation.result === 'ok') {
      item.lastResult = 'ok';
      delete item.error;
      delete item.riskStreak;
      delete item.backoffUntil;
      if (due && oldExpiry !== undefined) item.renewState = renewalResult(oldExpiry, item.cookieExpiresAt);
      else if (manual || oldExpiry !== item.cookieExpiresAt) delete item.renewState;
      if (item.renewState === 'unchanged') {
        item.error = '续期未生效';
        notify = item.notifiedAt === undefined;
      } else delete item.notifiedAt;
      item.nextDueAt = this.next(item);
    } else if (evaluation.result === 'risk') {
      this.applyRisk(item, checkedAt, evaluation.reason ?? '触发站点风控');
    } else {
      item.lastResult = 'logged_out';
      item.error = evaluation.reason;
      delete item.renewState;
      delete item.riskStreak;
      delete item.backoffUntil;
      item.nextDueAt = this.next(item);
      notify = prevResult !== 'logged_out' || item.notifiedAt === undefined;
    }
    if (notify) item.notifiedAt = checkedAt;
    if (account) {
      item.account = account;
      this.mergeDuplicate(item);
      this.register(item);
    }
    this.save();
    this.emitChanged();
    if (notify) this.emitLoggedOut(stripInternal(item));
  }
}
