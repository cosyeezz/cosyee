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
import { scheduler } from '../scheduler/index.js';
import { HttpError } from '../workspaces.js';
import { detectRisk } from '../video/risk.js';
import { withBackgroundTab } from './cdpTab.js';
import { isHeadlessHost as defaultIsHeadlessHost } from './chrome.js';
import type { BrowserCookie } from './manager.js';

const KEEP_LOGIN_JOB = 'browser.keepLogin.scan';
const SCAN_INTERVAL_MS = 5 * 60_000;
const DEFAULT_INTERVAL_HOURS = 24;
const MIN_INTERVAL_HOURS = 1;
const MAX_INTERVAL_HOURS = 24 * 30;
const JITTER_MAX_MS = 2 * 60 * 60_000;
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
  cookies(): Promise<BrowserCookie[]>;
}

export interface KeepLoginOptions {
  /** 持久化文件路径（<dataHome>/browser/keep-login.json） */
  file: string;
  getSession: (profile: string) => KeepLoginSessionLike;
  /** 状态从非 logged_out 变为 logged_out 时触发（同一次掉线只触发一次） */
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
  scanIntervalMs?: number;
}

interface StoredKeepLoginItem extends KeepLoginItem {
  /** 连续命中风控次数（ok 后清零），用于 6h / 24h / 72h 退避 */
  riskStreak?: number;
}

/** 域名匹配：host 等于 domain 或是其子域名 */
export function hostMatches(host: string, domain: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  const d = domain.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!h || !d) return false;
  return h === d || h.endsWith(`.${d}`);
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

/** 计算下次检查时间：now + intervalHours + [0, 2h) 随机抖动 */
export function computeNextDueAt(now: number, intervalHours: number, random: () => number = Math.random): number {
  const r = Math.min(Math.max(random(), 0), 1);
  return now + Math.round(intervalHours * 3_600_000 + r * JITTER_MAX_MS);
}

/** 计算风控退避时长（小时）：6h / 24h / 72h 递增 */
export function riskBackoffHours(streak: number): number {
  const idx = Math.max(0, Math.min(streak - 1, RISK_BACKOFF_HOURS.length - 1));
  return RISK_BACKOFF_HOURS[idx]!;
}

/** 从该域未过期持久 cookie 中取最早过期的时间戳（ms）；只读域名与过期时间，绝不保留 cookie 值 */
export function earliestCookieExpiryMs(
  cookies: readonly Pick<BrowserCookie, 'domain' | 'expires'>[],
  expectHost: string,
  nowMs: number,
): number | undefined {
  const host = expectHost.trim().toLowerCase();
  if (!host) return undefined;
  const nowSec = nowMs / 1000;
  let earliestSec = Infinity;
  for (const c of cookies) {
    if (typeof c.expires !== 'number' || !Number.isFinite(c.expires) || c.expires <= nowSec) continue;
    const d = (c.domain || '').trim().toLowerCase().replace(/^\./, '');
    if (!d) continue;
    if (host === d || host.endsWith(`.${d}`)) {
      if (c.expires < earliestSec) earliestSec = c.expires;
    }
  }
  return Number.isFinite(earliestSec) ? Math.round(earliestSec * 1000) : undefined;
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
  private stopped = false;
  private checkChain: Promise<void> = Promise.resolve();
  private tickRunning = false;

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
        valid.push(item);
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
    const profile = typeof input.profile === 'string' && input.profile.trim() ? input.profile.trim() : 'default';
    const expectHost =
      typeof input.expectHost === 'string' && input.expectHost.trim()
        ? input.expectHost.trim().toLowerCase().replace(/^\.+|\.+$/g, '')
        : host;
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : expectHost;
    const logoutHosts = input.logoutHosts !== undefined ? normalizeHostList(input.logoutHosts) : undefined;
    const source: KeepLoginSource = input.source === 'mail' ? 'mail' : 'manual';

    const existing = input.id ? this.items.find((i) => i.id === input.id) : undefined;
    if (existing) {
      existing.profile = profile;
      existing.name = name;
      existing.url = url;
      existing.expectHost = expectHost;
      if (logoutHosts !== undefined) existing.logoutHosts = logoutHosts;
      existing.intervalHours = normalizeIntervalHours(input.intervalHours, existing.intervalHours);
      if (typeof input.enabled === 'boolean') existing.enabled = input.enabled;
      if (input.source !== undefined) existing.source = source;
      if (input.mailAccountId !== undefined) {
        if (input.mailAccountId) existing.mailAccountId = input.mailAccountId;
        else delete existing.mailAccountId;
      }
      this.save();
      this.emitChanged();
      return stripInternal(existing);
    }

    const item: StoredKeepLoginItem = {
      id: input.id && input.id.trim() ? input.id.trim() : `kl_${crypto.randomBytes(6).toString('hex')}`,
      profile,
      name,
      url,
      expectHost,
      logoutHosts: logoutHosts ?? [],
      intervalHours: normalizeIntervalHours(input.intervalHours, DEFAULT_INTERVAL_HOURS),
      enabled: typeof input.enabled === 'boolean' ? input.enabled : true,
      source,
      ...(input.mailAccountId ? { mailAccountId: input.mailAccountId } : {}),
    };
    this.items.push(item);
    this.save();
    this.emitChanged();
    return stripInternal(item);
  }

  remove(id: string): boolean {
    if (typeof id !== 'string' || !id.trim()) throw new HttpError(400, '缺少 id');
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx < 0) return false;
    this.items.splice(idx, 1);
    this.save();
    this.emitChanged();
    return true;
  }

  /** 从邮箱账号列表同步 source:'mail' 条目（profile 用默认身份） */
  syncFromMail(accounts: readonly KeepLoginMailSyncAccount[]): void {
    const activeIds = new Set<string>();
    let changed = false;

    for (const acc of accounts) {
      if (!acc || !acc.id) continue;
      const rawUrl = typeof acc.webLoginUrl === 'string' ? acc.webLoginUrl.trim() : '';
      if (!acc.keepLogin || !rawUrl) continue;
      let normalized: { url: string; host: string };
      try {
        normalized = normalizeUrl(rawUrl);
      } catch {
        continue;
      }
      activeIds.add(acc.id);
      const existing = this.items.find((i) => i.source === 'mail' && i.mailAccountId === acc.id);
      const displayName = acc.email?.trim() || normalized.host;
      if (existing) {
        if (
          existing.name !== displayName ||
          existing.url !== normalized.url ||
          existing.expectHost !== normalized.host ||
          !existing.enabled ||
          existing.profile !== 'default'
        ) {
          existing.name = displayName;
          existing.url = normalized.url;
          existing.expectHost = normalized.host;
          existing.enabled = true;
          existing.profile = 'default';
          changed = true;
        }
      } else {
        this.items.push({
          id: `mail_${acc.id}`,
          profile: 'default',
          name: displayName,
          url: normalized.url,
          expectHost: normalized.host,
          logoutHosts: [],
          intervalHours: DEFAULT_INTERVAL_HOURS,
          enabled: true,
          source: 'mail',
          mailAccountId: acc.id,
        });
        changed = true;
      }
    }

    const beforeLen = this.items.length;
    this.items = this.items.filter((i) => i.source !== 'mail' || (i.mailAccountId !== undefined && activeIds.has(i.mailAccountId)));
    if (this.items.length !== beforeLen) changed = true;

    if (changed) {
      this.save();
      this.emitChanged();
    }
  }

  /** 启动 5 分钟定时扫描 */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    scheduler.register({
      id: KEEP_LOGIN_JOB,
      owner: 'browser.keepLogin',
      title: '扫描到期的登录态续期',
      group: 'browser',
      lane: 'network',
      cost: 'medium',
      schedule: { kind: 'interval', everyMs: this.opts.scanIntervalMs ?? SCAN_INTERVAL_MS },
      run: async () => { await this.runDueOnce(); },
    });
  }

  /** 停止定时扫描 */
  stop(): void {
    this.stopped = true;
    if (!this.started) return;
    this.started = false;
    scheduler.unregister(KEEP_LOGIN_JOB);
  }

  /** 串行化单次检查，确保同一时刻只跑一个 */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.checkChain.then(fn, fn);
    this.checkChain = next.then(() => undefined, () => undefined);
    return next;
  }

  /** 立即检查指定条目（忽略 nextDueAt / backoffUntil / enabled） */
  async checkNow(id: string): Promise<KeepLoginItem> {
    if (typeof id !== 'string' || !id.trim()) throw new HttpError(400, '缺少 id');
    const found = this.items.find((i) => i.id === id);
    if (!found) throw new HttpError(404, '未找到该保持登录条目');
    return this.enqueue(async () => {
      const item = this.items.find((i) => i.id === id);
      if (!item) throw new HttpError(404, '未找到该保持登录条目');
      const session = this.opts.getSession(item.profile);
      if (session.isUserControl()) {
        throw new HttpError(409, '用户正在操作内置浏览器，请先点「交还」后再检查');
      }
      await this.runSingleCheck(item, session);
      return stripInternal(item);
    });
  }

  /** 扫描并执行当前到期的条目（条件不满足时跳过、不写 lastCheckAt） */
  async runDueOnce(): Promise<number> {
    if (this.stopped || this.tickRunning) return 0;
    if (!this.canRunBackgroundScan()) return 0;
    this.tickRunning = true;
    let checked = 0;
    try {
      const dueIds = this.collectDueIds();
      for (const id of dueIds) {
        if (this.stopped) break;
        const ran = await this.enqueue(async () => {
          if (this.stopped) return false;
          const item = this.items.find((i) => i.id === id);
          if (!item || !item.enabled) return false;
          const now = this.now();
          if (item.backoffUntil && item.backoffUntil > now) return false;
          if (item.nextDueAt && item.nextDueAt > now) return false;

          const session = this.opts.getSession(item.profile);
          if (session.isUserControl() || session.displayState() === 'front') {
            return false;
          }
          await this.runSingleCheck(item, session);
          return true;
        });
        if (ran) checked += 1;
      }
    } finally {
      this.tickRunning = false;
    }
    return checked;
  }

  private collectDueIds(): string[] {
    const now = this.now();
    const out: string[] = [];
    for (const item of this.items) {
      if (!item.enabled) continue;
      if (item.backoffUntil && item.backoffUntil > now) continue;
      if (item.nextDueAt && item.nextDueAt > now) continue;
      out.push(item.id);
    }
    return out;
  }

  private async runSingleCheck(item: StoredKeepLoginItem, session: KeepLoginSessionLike): Promise<void> {
    const visit = this.opts.visitTab ?? defaultVisitTab;
    const prevResult = item.lastResult;
    const checkedAt = this.now();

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
      item.nextDueAt = computeNextDueAt(checkedAt, item.intervalHours, () => this.random());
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

    // 读取该域最早过期的未过期 cookie 时间作为辅助展示（只记时间，不存值）
    try {
      const cookies = await session.cookies();
      const exp = earliestCookieExpiryMs(cookies, item.expectHost, checkedAt);
      if (exp !== undefined) item.cookieExpiresAt = exp;
      else delete item.cookieExpiresAt;
    } catch {
      // 读取 cookie 失败不影响页面判定
    }

    let shouldNotifyLoggedOut = false;

    if (evaluation.result === 'ok') {
      item.lastResult = 'ok';
      delete item.error;
      delete item.riskStreak;
      delete item.backoffUntil;
      delete item.notifiedAt;
      item.nextDueAt = computeNextDueAt(checkedAt, item.intervalHours, () => this.random());
    } else if (evaluation.result === 'risk') {
      item.lastResult = 'risk';
      item.error = evaluation.reason ?? '触发站点风控';
      const streak = (item.riskStreak ?? 0) + 1;
      item.riskStreak = streak;
      const hours = riskBackoffHours(streak);
      item.backoffUntil = checkedAt + hours * 3_600_000;
      item.nextDueAt = item.backoffUntil;
    } else {
      // logged_out
      item.lastResult = 'logged_out';
      item.error = evaluation.reason;
      delete item.riskStreak;
      delete item.backoffUntil;
      item.nextDueAt = computeNextDueAt(checkedAt, item.intervalHours, () => this.random());
      if (prevResult !== 'logged_out' && !item.notifiedAt) {
        item.notifiedAt = checkedAt;
        shouldNotifyLoggedOut = true;
      }
    }

    this.save();
    this.emitChanged();
    if (shouldNotifyLoggedOut) {
      this.emitLoggedOut(stripInternal(item));
    }
  }
}
