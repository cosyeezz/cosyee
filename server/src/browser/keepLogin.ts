import { isWaitingPage, settledPage, wasWaiting, WAITING_FOR_VERIFICATION, type LoadedPage } from './keepLoginPage.js';
// 内置浏览器登录态保持与自动续期（KeepLoginService）。
// 定时用后台隐藏标签访问登记的站点以续期会话，判定掉线/风控并广播通知。
// 持久化文件 <dataHome>/browser/keep-login.json（0600，原子写），绝不保存 cookie 值或页面正文。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  BrowserDisplay,
  KeepLoginInput,
  KeepLoginGroup,
  KeepLoginItem,
  KeepLoginMailSyncAccount,
  KeepLoginResult,
  KeepLoginSource,
  SocialPlatform,
} from '@cosyee/shared';
import { ScheduleError } from '../scheduler/spec.js';
import { scheduler } from '../scheduler/index.js';
import { HttpError } from '../workspaces.js';
import { detectRisk } from '../video/risk.js';
import { withBackgroundTab } from './cdpTab.js';
import { isHeadlessHost as defaultIsHeadlessHost } from './chrome.js';
import type { BrowserCookie } from './manager.js';
import { SOCIAL_SITES, loggedInFrom } from './sites.js';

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
const MAX_PROFILE_NOTE_LEN = 80;
const SITE_KEY_RE = /^(social|host):\S+$/;

export const DEFAULT_LOGOUT_HOSTS: readonly string[] = [
  'accounts.google.com',
  'login.live.com',
  'login.microsoftonline.com',
  // iCloud 网页登录表单在 idmsa.apple.com 的 iframe 里
  'idmsa.apple.com',
  'appleid.apple.com',
];

/** 标题里直接出现即视为登录页 */
const LOGIN_TITLE_RE = /(?:sign\s*in|log\s*in|登录|登入)/i;

/** 正文前 3000 字里出现强登录墙提示即视为已掉线 */
const LOGIN_WALL_STRONG_RE = /(?:enter\s+your\s+password|session\s+has\s+expired|your\s+session\s+(?:has\s+)?expired|sign\s*in\s+to\s+continue|please\s+sign\s*in|please\s+log\s*in|choose\s+an\s+account|use\s+another\s+account|请重新登录|登录已过期|会话已过期|请先登录|请输入密码|扫码登录|密码登录)/i;

/** 较短页面（<800 字）出现通用登录词也判登录墙，避免长正文（如收件箱邮件主题）误报 */
const LOGIN_WALL_SHORT_RE = /(?:sign\s*in|log\s*in|(?<!退出|注销)登录)/i;
const SHORT_PAGE_LEN = 800;

export interface PageCheckSnapshot {
  signedIn?: boolean;
  account?: string;
  complete?: boolean;
  finalUrl: string;
  title: string;
  text: string;
  status: number | null;
}

export interface EvaluateTarget {
  account?: string;
  expectHost: string;
  logoutHosts?: readonly string[];
}

export interface PageEvaluation {
  result: 'ok' | 'logged_out' | 'risk' | 'unconfirmed';
  reason?: string;
}

export interface KeepLoginSessionLike {
  isUserControl(): boolean;
  displayState(): BrowserDisplay;
  cdpUrl(): Promise<string>;
  runLoginFlow?(url: string, plan: LoginPlan, signal: AbortSignal): Promise<KeepLoginLoginResult>;
  cookies(runningOnly?: boolean): Promise<BrowserCookie[]>;
  loadedLoginPage?(targetId: string): Promise<LoadedPage | undefined>;
}

/** 社交站点固定条目用到的登录态与冷却（video 服务创建后经 setSocial 注入） */
export interface KeepLoginSocial {
  /** 读站点登录态（不启动浏览器，有缓存） */
  states(profile: string): Promise<{ states: Partial<Record<SocialPlatform, boolean | null>> }>;
  /** 站点冷却截止时间（ms）；没在冷却返回 null 或过去的时间 */
  cooldownUntil(p: SocialPlatform): number | null;
  /** 续期命中风控时让站点进入冷却 */
  markBlocked(p: SocialPlatform, reason: string): void;
}

/** 需要登录的社交站点（公众号等免登录站点不列） */
const SOCIAL_LOGIN_SITES = SOCIAL_SITES.filter(s => s.login === 'cookie');

function normalizeGroups(input: unknown): KeepLoginGroup[] {
  if (!Array.isArray(input)) throw new HttpError(400, '分组必须是数组');
  if (input.length > 30) throw new HttpError(400, '最多 30 个分组');
  const names = new Set<string>();
  const ids = new Set(['__other__']);
  const assigned = new Set<string>();
  return input.map(group => {
    const name = typeof group?.name === 'string' ? group.name.trim() : '';
    if (!name || name.length > 20) throw new HttpError(400, '分组名须为 1–20 字');
    if (names.has(name)) throw new HttpError(400, '分组名重复');
    names.add(name);
    let id = typeof group.id === 'string' ? group.id.trim() : '';
    while (!id || ids.has(id)) id = 'g_' + crypto.randomBytes(6).toString('hex');
    ids.add(id);
    const sites: string[] = [];
    for (const key of Array.isArray(group.sites) ? group.sites : []) {
      if (typeof key !== 'string' || !SITE_KEY_RE.test(key) || assigned.has(key)) continue;
      sites.push(key);
      assigned.add(key);
      if (sites.length === 200) break;
    }
    return { id, name, sites };
  });
}
const socialId = (p: SocialPlatform, profile = 'default') => profile === 'default' ? 'social_' + p : 'social_' + profile + '_' + p;

function siteKeyOf(item: Pick<KeepLoginItem, 'source' | 'platform' | 'expectHost'>): string {
  return item.source === 'social' && item.platform ? 'social:' + item.platform : 'host:' + item.expectHost;
}

function normalizeProfileNotes(input: unknown): Record<string, Record<string, string>> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out: Record<string, Record<string, string>> = {};
  for (const [key, rawByProfile] of Object.entries(input as Record<string, unknown>)) {
    if (!SITE_KEY_RE.test(key) || !rawByProfile || typeof rawByProfile !== 'object' || Array.isArray(rawByProfile)) continue;
    const byProfile: Record<string, string> = {};
    for (const [rawProfile, rawNote] of Object.entries(rawByProfile as Record<string, unknown>)) {
      const profile = rawProfile.trim();
      if (!profile || typeof rawNote !== 'string') continue;
      const note = rawNote.trim();
      if (!note || note.length > MAX_PROFILE_NOTE_LEN) continue;
      byProfile[profile] = note;
    }
    if (Object.keys(byProfile).length) out[key] = byProfile;
  }
  return out;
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
  social?: KeepLoginSocial;
  /** 补齐社交站点固定条目（正式服务开启；单测按需开启） */
  socialSites?: boolean;
  listProfiles?: () => string[];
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
  if (isWaitingPage(snap)) return { result: 'risk', reason: WAITING_FOR_VERIFICATION };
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

  // Google 的登录入口和个人主页分属两个域名。仅凭主页地址无法确认当前账号。
  if ((target.expectHost === 'accounts.google.com' || target.expectHost === 'myaccount.google.com') &&
      URL.canParse(finalUrl) && new URL(finalUrl).origin === 'https://myaccount.google.com') {
    const email = extractAccountFromTitle(snap.account ?? '');
    if (snap.complete && snap.signedIn && status != null && status >= 200 && status < 300 &&
        email && email.toLowerCase() === target.account?.trim().toLowerCase()) {
      return { result: 'ok' };
    }
    return { result: 'unconfirmed', reason: '未确认当前 Google 账号' };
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

function sameKey(a: KeepLoginItem, b: Pick<KeepLoginItem, 'profile' | 'expectHost' | 'account'>) {
  return a.profile === b.profile && a.expectHost === b.expectHost && a.account?.toLowerCase() === b.account?.toLowerCase();
}

function canMerge(a: KeepLoginItem, b: KeepLoginItem) {
  if (!sameKey(a, b)) return false;
  if (a.source === 'social' || b.source === 'social') return a.id === b.id;
  if (a.id.startsWith('vault_') || b.id.startsWith('vault_')) return a.id === b.id;
  return true;
}

function cookieInfo(raw: BrowserCookie[], host: string) {
  return raw.filter(c => hostMatches(host, c.domain))
    .map(({ name, domain, expires, httpOnly }) => ({
      name, domain, expiresAt: expires > 0 ? Math.round(expires * 1000) : null, httpOnly,
    }));
}

function updateCookies(item: StoredKeepLoginItem, cookies: ReturnType<typeof cookieInfo>, checkedAt: number) {
  item.cookies = cookies;
  selectCookie(item, checkedAt);
  const selected = item.loginCookie ?? item.detectedCookie;
  item.cookies = cookies.sort((a, b) => Number(b.name === selected) - Number(a.name === selected)).slice(0, 50);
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
    settledPage,
    { timeoutMs: opts.timeoutMs, dwellMs: opts.dwellMs },
  );
}

export class KeepLoginService {
  private readonly opts: KeepLoginOptions;
  private siteGroups?: KeepLoginGroup[];
  private profileNotes: Record<string, Record<string, string>> = {};
  private items: StoredKeepLoginItem[] = [];
  private started = false;
  private readonly pendingPages = new Map<string, NodeJS.Timeout>();
  private loggingIn = false;
  private checkChain: Promise<void> = Promise.resolve();
  private get engine() { return this.opts.scheduler ?? scheduler; }

  constructor(opts: KeepLoginOptions) {
    this.opts = opts;
    this.load();
    if (opts.socialSites) this.ensureSocial();
  }

  /** video 服务创建后注入社交站点登录态与冷却 */
  setSocial(social: KeepLoginSocial): void {
    this.opts.social = social;
  }

  /** 补齐社交站点固定条目：已存在只修正站点信息，保留开关与检查结果 */
  private ensureSocial(profiles?: string[]): void {
    let changed = false;
    const ps = [...new Set(['default', ...(this.opts.listProfiles?.() ?? []), ...(profiles ?? [])])];
    for (const profile of ps) for (const site of SOCIAL_LOGIN_SITES) {
      const id = socialId(site.platform, profile);
      const fixed = { url: site.home, expectHost: site.cookieDomain, name: site.name, source: 'social' as const,
        platform: site.platform, profile, siteLabel: site.name };
      const existing = this.items.find(i => i.id === id);
      if (existing) {
        if ((Object.keys(fixed) as (keyof typeof fixed)[]).some(k => existing[k] !== fixed[k])) {
          Object.assign(existing, fixed);
          changed = true;
        }
        continue;
      }
      changed = true;
      const item = { id, ...fixed, logoutHosts: [], intervalHours: DEFAULT_INTERVAL_HOURS, enabled: true };
      this.items.push(item);
      this.register(item);
    }
    if (changed) {
      const order = (i: StoredKeepLoginItem) => i.source === 'social' ? 0 : 1;
      this.items.sort((a, b) => order(a) - order(b));
      try { this.save(); } catch (e) { console.warn('[keep-login] 写入社交站点条目失败:', e); }
    }
  }

  private socialCooldown(item: KeepLoginItem): number | null {
    if (!item.platform || !this.opts.social) return null;
    const until = this.opts.social.cooldownUntil(item.platform);
    return until && until > this.now() ? until : null;
  }

  /** 社交站点是否已登录（读不到 = null，不阻止续期） */
  private async socialLoggedIn(item: StoredKeepLoginItem): Promise<boolean | null> {
    if (!item.platform || !this.opts.social) return null;
    try {
      return (await this.opts.social.states(item.profile)).states[item.platform] ?? null;
    } catch { return null; }
  }

  /** 列表接口：社交条目附加登录态与冷却 */
  async listView(profile?: string): Promise<KeepLoginItem[]> {
    const items = this.list(profile);
    if (!this.opts.social || !items.some(i => i.source === 'social')) return items;
    const byProfile = new Map<string, Partial<Record<SocialPlatform, boolean | null>>>();
    for (const p of new Set(items.filter(i => i.source === 'social').map(i => i.profile))) {
      try { byProfile.set(p, (await this.opts.social.states(p)).states); } catch { byProfile.set(p, {}); }
    }
    return items.map(i => {
      if (i.source !== 'social' || !i.platform) return i;
      return { ...i, socialLoggedIn: byProfile.get(i.profile)?.[i.platform] ?? null, cooldownUntil: this.socialCooldown(i) };
    });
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
      this.profileNotes = {};
      return;
    }
    try {
      const raw = fs.readFileSync(this.opts.file, 'utf8');
      const parsed = JSON.parse(raw) as { items?: unknown; groups?: unknown; profileNotes?: unknown };
      if (parsed?.groups !== undefined) {
        try { this.siteGroups = normalizeGroups(parsed.groups); }
        catch (e) { console.warn('[keep-login] 忽略无效分组:', e); }
      }
      this.profileNotes = parsed?.profileNotes !== undefined ? normalizeProfileNotes(parsed.profileNotes) : {};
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
        const source: KeepLoginSource = e.source === 'mail' || e.source === 'social' ? e.source : 'manual';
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
          ...(typeof e.platform === 'string' && e.platform ? { platform: e.platform as SocialPlatform } : {}),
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
        for (const key of ['alias', 'account', 'loginCookie', 'detectedCookie', 'vaultItemId', 'otpItemId'] as const) {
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
        if (source === 'social' && !SOCIAL_LOGIN_SITES.some(s => s.platform === item.platform)) continue;
        const duplicate = valid.find(i => canMerge(i, item));
        if (duplicate) mergeLinks(duplicate, item);
        else valid.push(item);
      }
      this.items = valid;
    } catch (e) {
      console.warn('[keep-login] 读取 keep-login.json 失败，使用空列表:', e);
      this.items = [];
      this.profileNotes = {};
    }
  }

  private save(): void {
    const dir = path.dirname(this.opts.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.opts.file}.${process.pid}.${Date.now()}.tmp`;
    const payload = {
      items: this.items,
      groups: this.siteGroups,
      ...(Object.keys(this.profileNotes).length ? { profileNotes: this.profileNotes } : {}),
    };
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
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

  private toPublic(item: StoredKeepLoginItem): KeepLoginItem {
    const pub = stripInternal(item);
    const profileNote = this.profileNotes[siteKeyOf(item)]?.[item.profile];
    return profileNote ? { ...pub, profileNote } : pub;
  }

  list(profile?: string): KeepLoginItem[] {
    if (this.opts.socialSites) this.ensureSocial();
    const p = profile?.trim();
    const list = p ? this.items.filter((i) => i.profile === p) : this.items;
    return list.map(i => this.toPublic(i));
  }

  groups(): KeepLoginGroup[] {
    return this.siteGroups ?? [{ id: 'social', name: '社交站点', sites: SOCIAL_LOGIN_SITES.map(s => 'social:' + s.platform) }];
  }

  setGroups(input: unknown): KeepLoginGroup[] {
    const previous = this.siteGroups;
    this.siteGroups = normalizeGroups(input);
    try { this.save(); }
    catch (e) { this.siteGroups = previous; throw e; }
    this.emitChanged();
    return this.siteGroups;
  }

  setProfileNote(id: string, rawNote: unknown): string | undefined {
    if (this.opts.socialSites) this.ensureSocial();
    const item = this.get(id);
    if (typeof rawNote !== 'string') throw new HttpError(400, '备注必须是字符串');
    const note = rawNote.trim();
    if (note.length > MAX_PROFILE_NOTE_LEN) throw new HttpError(400, `备注最多 ${MAX_PROFILE_NOTE_LEN} 字`);
    const key = siteKeyOf(item);
    const previous = this.profileNotes;
    const next: Record<string, Record<string, string>> = { ...previous };
    const byProfile = { ...(previous[key] ?? {}) };
    if (note) {
      byProfile[item.profile] = note;
      next[key] = byProfile;
    } else {
      delete byProfile[item.profile];
      if (Object.keys(byProfile).length) next[key] = byProfile;
      else delete next[key];
    }
    this.profileNotes = next;
    try { this.save(); }
    catch (e) { this.profileNotes = previous; throw e; }
    this.emitChanged();
    return note || undefined;
  }

  private pruneSiteProfileNote(target: Pick<KeepLoginItem, 'source' | 'platform' | 'expectHost' | 'profile'>): void {
    const key = siteKeyOf(target);
    if (this.items.some(i => i.profile === target.profile && siteKeyOf(i) === key)) return;
    const byProfile = this.profileNotes[key];
    if (!byProfile || !(target.profile in byProfile)) return;
    const nextByProfile = { ...byProfile };
    delete nextByProfile[target.profile];
    const next = { ...this.profileNotes };
    if (Object.keys(nextByProfile).length) next[key] = nextByProfile;
    else delete next[key];
    this.profileNotes = next;
  }

  private pruneProfileNotes(profileId: string): void {
    let changed = false;
    const next: Record<string, Record<string, string>> = {};
    for (const [key, byProfile] of Object.entries(this.profileNotes)) {
      if (!(profileId in byProfile)) {
        next[key] = byProfile;
        continue;
      }
      changed = true;
      const rest = { ...byProfile };
      delete rest[profileId];
      if (Object.keys(rest).length) next[key] = rest;
    }
    if (changed) this.profileNotes = next;
  }

  upsert(input: KeepLoginInput): KeepLoginItem {
    if (!input || typeof input !== 'object') throw new HttpError(400, '请求体不合法');
    const fixed = typeof input.id === 'string' ? this.items.find(i => i.id === input.id && i.source === 'social') : undefined;
    if (fixed) {
      // 社交站点固定条目：站点信息不可改，只接受别名、开关、指定 cookie、凭据关联与检查间隔
      input = { id: fixed.id, url: fixed.url, expectHost: fixed.expectHost, name: fixed.name, alias: input.alias, profile: fixed.profile,
        ...(fixed.account ? { account: fixed.account } : {}),
        ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
        ...(input.intervalHours !== undefined ? { intervalHours: input.intervalHours } : {}),
        ...(typeof input.loginCookie === 'string' ? { loginCookie: input.loginCookie } : {}),
        ...(typeof input.vaultItemId === 'string' ? { vaultItemId: input.vaultItemId } : {}),
        ...(typeof input.otpItemId === 'string' ? { otpItemId: input.otpItemId } : {}) };
    } else if (input.source === 'social') throw new HttpError(400, '社交站点条目是固定的，不能新建');
    const { url, host } = normalizeUrl(input.url);
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    const byId = this.items.find(i => i.id === id);
    const profile = typeof input.profile === 'string' && input.profile.trim() ? input.profile.trim() : byId?.profile ?? 'default';
    const expectHost = normalizeHostList([input.expectHost])[0] ?? (byId?.url === url ? byId.expectHost : host);
    const account = typeof input.account === 'string' ? input.account.trim() || undefined : byId?.account;
    const existing = byId ?? this.items.find(i => !id.startsWith('vault_') && !(input.source === 'mail' && i.id.startsWith('vault_'))
      && sameKey(i, { profile, expectHost, account }));
    if (!fixed && existing?.source === 'social') throw new KeepLoginConflict('social_fixed', existing.name + ' 已在社交站点里');
    const item: StoredKeepLoginItem = {
      ...existing,
      id: existing?.id ?? (id || 'kl_' + crypto.randomBytes(6).toString('hex')),
      profile, url, expectHost, account, siteLabel: siteLabelFor(expectHost),
      alias: typeof input.alias === 'string' ? input.alias.trim() || undefined : existing?.alias,
      name: typeof input.name === 'string' && input.name.trim() ? input.name.trim() : existing?.name ?? expectHost,
      logoutHosts: input.logoutHosts === undefined ? existing?.logoutHosts ?? [] : normalizeHostList(input.logoutHosts),
      intervalHours: normalizeIntervalHours(input.intervalHours, existing?.intervalHours),
      enabled: typeof input.enabled === 'boolean' ? input.enabled : existing?.enabled ?? true,
      source: fixed ? 'social' : input.source === 'mail' ? 'mail' : existing?.source === 'social' ? 'manual' : existing?.source ?? 'manual',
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
    if (existing && (existing.profile !== item.profile || siteKeyOf(existing) !== siteKeyOf(item))) {
      this.pruneSiteProfileNote(existing);
    }
    this.register(item, typeof input.enabled === 'boolean');
    this.save();
    this.emitChanged();
    return this.toPublic(item);
  }

  private mergeDuplicate(item: StoredKeepLoginItem) {
    const other = this.items.find(i => i !== item && canMerge(i, item));
    if (!other || other.source === 'social') return;
    mergeLinks(item, other);
    this.items.splice(this.items.indexOf(other), 1);
    if (this.started) this.engine.unregister(jobId(other.id));
  }

  remove(id: string): boolean {
    if (typeof id !== 'string' || !id.trim()) throw new HttpError(400, '缺少 id');
    const idx = this.items.findIndex(i => i.id === id);
    if (idx < 0) return false;
    if (this.items[idx]!.source === 'social') {
      throw new KeepLoginConflict('social_fixed', '社交站点固定显示，不需要时可以暂停');
    }
    const [removed] = this.items.splice(idx, 1);
    if (this.started) this.engine.unregister(jobId(id));
    this.pruneSiteProfileNote(removed!);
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
      const profile = acc.profile?.trim() || 'default';
      if (existing && existing.url === normalized.url && existing.name === name && existing.profile === profile
        && existing.expectHost === normalized.host && existing.account === (account || undefined)) continue;
      this.upsert({ id: existing?.id ?? 'mail_' + acc.id, profile, source: 'mail', account, name,
        mailAccountId: acc.id, url: normalized.url, expectHost: normalized.host });
    }
    for (const item of [...this.items]) {
      if (item.source === 'mail' && !active.has(item.mailAccountId ?? '')) this.remove(item.id);
    }
  }

  syncFromVaultLogins(
    accounts: Array<{ id: string; title?: string; url?: string; username?: string; profile?: string; otpItemId?: string }>,
    existingVaultIds?: ReadonlySet<string>,
  ): void {
    const active = new Set<string>();
    for (const acc of accounts) {
      const profile = acc.profile?.trim();
      if (!acc.id || !profile || !acc.url) continue;
      let normalized;
      try { normalized = normalizeUrl(acc.url); } catch { continue; }
      active.add(acc.id);
      const { url, host: expectHost } = normalized;
      const account = acc.username?.trim() || undefined;
      const name = acc.title?.trim() || expectHost;
      const item = this.items.find(i => i.source === 'manual' && i.vaultItemId === acc.id)
        ?? this.items.find(i => i.source === 'manual' && !i.vaultItemId && sameKey(i, { profile, expectHost, account }));
      const otpItemId = acc.otpItemId ?? item?.otpItemId;
      if (item?.vaultItemId === acc.id && item.profile === profile && item.url === url && item.expectHost === expectHost
        && item.account === account && item.name === name && item.otpItemId === otpItemId) continue;
      this.upsert({ id: item?.id ?? 'vault_' + acc.id, source: 'manual', vaultItemId: acc.id, profile, url, expectHost,
        account: account ?? '', name, otpItemId, enabled: item?.enabled ?? true });
    }
    for (const item of [...this.items]) {
      if (item.source !== 'manual' || !item.vaultItemId) continue;
      // 手动关联的凭据可以没有浏览器身份，只有完整快照才能确认它已删除。
      if ((item.id.startsWith('vault_') && !active.has(item.vaultItemId))
        || (existingVaultIds && !existingVaultIds.has(item.vaultItemId))) this.remove(item.id);
    }
  }

  removeProfile(profileId: string): void {
    if (!profileId || profileId === 'default') return;
    for (const item of [...this.items]) if (item.profile === profileId) {
      this.items.splice(this.items.indexOf(item), 1);
      if (this.started) this.engine.unregister(jobId(item.id));
    }
    this.pruneProfileNotes(profileId);
    this.save();
    this.emitChanged();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const item of this.items) this.register(item);
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    for (const timer of this.pendingPages.values()) clearTimeout(timer);
    this.pendingPages.clear();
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
        const cooldown = this.socialCooldown(item);
        if (cooldown) {
          item.nextDueAt = cooldown;
          ctx.skip('站点冷却中');
        } else if (item.source === 'social' && await this.socialLoggedIn(item) === false) {
          this.markSocialLoggedOut(item, now);
          ctx.skip('未登录，跳过');
        } else if (!this.canRunBackgroundScan()) {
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

  /** 社交站点没登录：不访问页面、不发掉线提醒，按间隔再看 */
  private markSocialLoggedOut(item: StoredKeepLoginItem, now: number) {
    const changed = item.lastResult !== 'logged_out' || item.error !== '未登录';
    item.lastResult = 'logged_out';
    item.error = '未登录';
    delete item.renewState;
    item.nextDueAt = now + item.intervalHours * 3_600_000;
    if (changed) { this.save(); this.emitChanged(); }
  }

  private assertAvailable(item: StoredKeepLoginItem, login = false) {
    if (item.backoffUntil && item.backoffUntil > this.now()) {
      throw new KeepLoginConflict('risk_backoff', '风控退避至 ' + new Date(item.backoffUntil).toISOString());
    }
    const cooldown = this.socialCooldown(item);
    if (cooldown) throw new KeepLoginConflict('site_cooldown', '站点冷却至 ' + new Date(cooldown).toISOString());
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
      const session = this.assertAvailable(item);
      if (item.source === 'social' && await this.socialLoggedIn(item) === false) {
        this.markSocialLoggedOut(item, this.now());
      } else await this.runSingleCheck(item, session, true);
      this.reschedule(item);
      return this.toPublic(item);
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

  private waitingItems(profile: string, origin: string) {
    return this.items.filter(item => item.profile === profile && item.enabled && (
      (item.lastResult === 'risk' && wasWaiting(item.error, item.title) && new URL(item.url).origin === origin) ||
      (origin === 'https://myaccount.google.com' && !!item.account &&
        ['accounts.google.com', 'myaccount.google.com'].includes(item.expectHost) &&
        (item.lastResult === 'logged_out' || item.lastResult === 'error' || !item.lastResult))
    ));
  }

  observeTabs(profile: string, tabs: readonly { targetId: string; url: string }[]) {
    if (!this.started || !this.items.some(i => i.profile === profile && i.enabled)) return;
    for (const { targetId, url } of tabs) {
      if (!URL.canParse(url)) continue;
      const origin = new URL(url).origin;
      const key = profile + ':' + targetId;
      if (this.pendingPages.has(key) || !this.waitingItems(profile, origin).length) continue;
      // 同次导航可能多次通知标题、加载状态和页签列表变化。
      const schedule = (delay: number, retry: boolean) => setTimeout(() => {
        void this.enqueue(() => this.recoverPage(profile, targetId, origin))
          .then(loading => {
            // DOMContentLoaded 可能晚于标题变化，且后续不一定还有标题事件。
            if (loading && retry && this.started && this.pendingPages.get(key) === timer) {
              this.pendingPages.set(key, schedule(4500, false));
            } else this.pendingPages.delete(key);
          })
          .catch(() => this.pendingPages.delete(key));
      }, delay);
      const timer = schedule(1500, true);
      this.pendingPages.set(key, timer);
    }
  }

  private async recoverPage(profile: string, targetId: string, origin: string) {
    if (!this.started || !this.waitingItems(profile, origin).length) return;
    const session = this.opts.getSession(profile);
    const page = await session.loadedLoginPage?.(targetId);
    if (page && !page.complete) return true;
    if (!page?.complete || !page.signedIn || !page.text.trim() || !page.status ||
        page.status < 200 || page.status >= 300 || new URL(page.finalUrl).origin !== origin) return;
    const raw = await session.cookies(true);
    if (!this.started) return;
    const now = this.now();
    for (const item of this.waitingItems(profile, origin)) {
      if (!(page.startedAt > (item.lastCheckAt ?? 0)) || page.startedAt > now ||
          evaluateKeepLoginPage(page, item).result !== 'ok') continue;
      const account = extractAccountFromTitle(page.account) ?? extractAccountFromTitle(page.title);
      if (item.account && item.account.toLowerCase() !== account?.toLowerCase()) continue;
      if (item.platform && loggedInFrom(raw, item.platform) !== true) continue;
      const cookies = cookieInfo(raw.filter(c => !!c.value), item.expectHost);
      if (!pickLoginCookie(cookies, item.expectHost, item.loginCookie, now).name) continue;
      item.lastCheckAt = now;
      item.lastResult = 'ok';
      item.title = page.title;
      delete item.finalUrl;
      delete item.riskStreak;
      delete item.backoffUntil;
      delete item.error;
      delete item.notifiedAt;
      updateCookies(item, cookies, now);
      item.nextDueAt = this.next(item);
      this.save();
      this.reschedule(item);
      this.emitChanged();
    }
  }

  private applyRisk(item: StoredKeepLoginItem, now: number, reason: string) {
    item.lastResult = 'risk';
    item.error = reason;
    item.riskStreak = (item.riskStreak ?? 0) + 1;
    item.backoffUntil = now + riskBackoffHours(item.riskStreak) * 3_600_000;
    item.nextDueAt = item.backoffUntil;
    if (item.source === 'social' && item.platform) {
      try { this.opts.social?.markBlocked(item.platform, reason); } catch { /* 冷却写不了不影响退避 */ }
    }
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

    let evaluation = evaluateKeepLoginPage(snap, {
      account: item.account,
      expectHost: item.expectHost,
      logoutHosts: item.logoutHosts,
    });

    item.lastCheckAt = checkedAt;
    item.finalUrl = snap.finalUrl;
    item.title = snap.title;

    const account = !item.account && evaluation.result === 'ok' && extractAccountFromTitle(snap.title);
    if (!this.items.includes(item)) return;
    try {
      const raw = await session.cookies();
      // 社交站点以登录 Cookie 为准（与面板一致），页面文案只用来识别风控
      if (item.platform && evaluation.result !== 'risk') {
        const loggedIn = loggedInFrom(raw, item.platform);
        if (loggedIn === true) evaluation = { result: 'ok' };
        else if (loggedIn === false) evaluation = { result: 'logged_out', reason: evaluation.reason ?? '登录 Cookie 已失效' };
      }
      updateCookies(item, cookieInfo(raw, item.expectHost), checkedAt);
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
    } else if (evaluation.result === 'unconfirmed') {
      item.lastResult = 'error';
      item.error = evaluation.reason;
      delete item.backoffUntil;
      delete item.renewState;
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
    if (notify) this.emitLoggedOut(this.toPublic(item));
  }
}
