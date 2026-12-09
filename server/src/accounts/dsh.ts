// DeepSeek Harness 多账号管理：只管在 Cosyee 里添加的账号，没有「本机默认账号」，绝不读写本机 ~/.dsh。
// 每个账号一个独立目录（~/.cosyee/dsh-accounts/<id>），作为该账号的 DSH_HOME（见 dsh-env.ts）。
// 添加方式：
// - account：DeepSeek 开放平台账号。与 dsh 自己的 /login 走同一套 OAuth PKCE：
//   POST /auth-api/v0/dsh/auth_init（redirect_uri 是本机 127.0.0.1 的临时回调）→ 用户在浏览器授权 →
//   回调带回 code → auth_exchange 换到令牌，按 dsh 的格式写进账号目录的 .credentials.yaml，回调页跳到平台的「已授权」页。
//   取消 / 超时调 auth_cancel 作废这次授权。
// - apiKey：DeepSeek API Key，可选自定义 Base URL（兼容接口的中转）；官方地址先调 /user/balance 验证。
// 登录态：凭据文件里有令牌 / API Key；后台再用 users/current、get_user_summary（开放平台账号）或 /user/balance（API Key）
// 确认有效并读余额（都不调用模型），结果只放内存。401 / 40003 = 凭据失效。
// 判重：开放平台账号用平台用户 id 的哈希，API Key 用 key（+ Base URL）的哈希；state.json 里只存哈希。
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AccountDedupeResult, AccountLastTest, AccountLogin, AccountTestResult, DshAccountEntry, DshAccountList, DshLoginMethod, DshQuota } from '@cosyee/shared';
import { AcpPool } from '../delegate/acpPool.js';
import { readDshVersion, resolveDsh } from '../delegate/dsh.js';
import { dshAcpFlavor } from '../delegate/dshAcp.js';
import { rejectPermissionResult } from '../translate/acpRunner.js';
import type { Json } from '../transcript.js';
import { dshAccountsRoot, pathKey } from '../paths.js';
import { ACCOUNT_ID_RE, HttpError, effectiveDefaultAccount, type StateStore, type StoredAccount } from '../workspaces.js';
import { ensureDshHome } from './dsh-env.js';
import {
  baseUrlDisplay,
  computeDshIdentityHash,
  DSH_ACCOUNT_META_FILE,
  DSH_API_ORIGIN,
  DSH_CRED_FILE,
  DSH_PLATFORM_ORIGIN,
  type DshCredentials,
  hashDshApiKey,
  normalizeBaseUrl,
  parseAccountProfile,
  parseAccountSummary,
  parseApiBalance,
  readDshAccountMeta,
  readDshCredentials,
  renderAccountCredentials,
  renderApiKeyCredentials,
  unwrapPlatform,
  writeDshAccountMeta,
} from './dsh-status.js';
import { lstat, mkdirPrivate, replaceAuthFiles, safeRemoveAccountDir } from './fs.js';
import {
  TEST_PROMPT,
  TEST_REPLY_MAX,
  TEST_TIMEOUT_MS,
  cleanupDshSessionFile,
  cleanupSessionSoon,
  pickDshTestModel,
  toLastTest,
} from './reset-probe.js';

const LABEL_MAX = 40;
/** 平台授权链接 10 分钟有效，这里取同样的上限 */
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const PROBE_OK_TTL_MS = 30 * 60_000;
const PROBE_FAIL_TTL_MS = 60_000;
/** 余额变化快（按量扣费），列表刷新时超过这个时间就重读 */
const QUOTA_TTL_MS = 90_000;
/** 委派跑完一轮后的最小重读间隔（3 分钟） */
const RUN_REFRESH_GAP_MS = 180_000;
const ORPHAN_MAX_AGE_MS = 60 * 60_000;
const BODY_MAX = 64 * 1024;
const CONTACT_MAX = 80;
const API_KEY_MAX = 512;

export interface DshAccountRef {
  id: string;
  dir: string;
  label?: string;
}

/** 平台请求失败的分类：unauthorized = 凭据失效；其它 = 网络 / 协议问题（不改登录态） */
export class DshPlatformError extends Error {
  constructor(readonly kind: 'unauthorized' | 'network' | 'protocol', message?: string) {
    super(message ?? `dsh platform: ${kind}`);
  }
}

export type DshFetch = (url: string, init: RequestInit) => Promise<Response>;

interface StatusCache {
  /** 探测结论：false = 服务端说凭据失效；null = 没法确认（自定义 Base URL） */
  valid: boolean | null;
  contact: string | null;
  quota: DshQuota | null;
  at: number;
  ok: boolean;
  /** 探测时凭据文件的指纹：文件变了（重新登录）就作废结论 */
  credKey: string;
}

export type DshProbeResult =
  | { kind: 'ok'; loggedIn: boolean; contact: string | null; quota: DshQuota | null; identityHash: string | null }
  | { kind: 'error' };

interface LoginJob {
  state: AccountLogin;
  method: DshLoginMethod;
  loginDir: string;
  target: string | null;
  label: string;
  timer: ReturnType<typeof setTimeout> | null;
  server: http.Server | null;
  authorizeId: string | null;
  verifier: string;
  abort: AbortController;
  finishing: boolean;
  cancelled: boolean;
}

export interface DshAccountsDeps {
  store: StateStore;
  running?: (accountId: string) => number;
  stopAccount?: (accountId: string, force?: boolean) => boolean;
  resetAccount?: (accountId: string) => void;
  onChanged?: () => void;
  /** 测试替换 */
  resolveDsh?: () => string | null;
  fetch?: DshFetch;
  platformOrigin?: string;
  apiOrigin?: string;
  now?: () => number;
  loginTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** 测试替换：执行一次性连通性测试 */
  runTest?: (o: { binPath: string; account: DshAccountRef; signal: AbortSignal }) => Promise<AccountTestResult & { sessionId?: string }>;
  testTimeoutMs?: number;
}

function newId(): string {
  return crypto.randomBytes(5).toString('hex');
}

function cleanLabel(v: unknown): string {
  return typeof v === 'string' ? v.replace(/[\r\n\t]+/g, ' ').trim().slice(0, LABEL_MAX) : '';
}

function cleanText(v: string | null, max: number): string | null {
  if (!v) return null;
  const s = v.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, max);
  return s || null;
}

const b64url = (buf: Buffer): string => buf.toString('base64url');

/** 平台返回的浏览器链接只认平台自己的域名和固定路径（同 dsh 的 browserUrl） */
export function platformBrowserUrl(raw: unknown, origin: string, pathname: string): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    if (u.origin !== origin || u.pathname !== pathname || u.username || u.password || u.hash) return null;
    return u.href;
  } catch {
    return null;
  }
}

/** 开放平台的客户端标识头（与 dsh 网页登录一致；不带任何用户信息） */
export function platformClientHeaders(version: string | null): Record<string, string> {
  return {
    'x-client-bundle-id': '',
    'x-client-platform': 'web',
    'x-client-version': version ?? '0.0.0',
    'x-client-locale': 'zh_CN',
    'x-client-timezone-offset': String(-new Date().getTimezoneOffset() * 60),
  };
}

const resultPage = (ok: boolean): string => {
  const msg = ok ? 'DeepSeek 账号已添加到 Cosyee，可以关闭此页面。' : '登录没有完成，请关闭此页面，回到 Cosyee 重试。';
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Cosyee</title><body style="font:15px system-ui;padding:40px;color:#333"><p>${msg}</p></body></html>`;
};

export class DshAccounts {
  private login: LoginJob | null = null;
  private switching: Promise<void> = Promise.resolve();
  private readonly cache = new Map<string, StatusCache>();
  private readonly gen = new Map<string, number>();
  private readonly probing = new Map<string, Promise<void>>();
  private readonly testing = new Map<string, Promise<AccountTestResult>>();
  private readonly lastTests = new Map<string, AccountLastTest>();
  private readonly lastRunRefresh = new Map<string, number>();
  private disposed = false;
  private readonly now: () => number;
  private readonly resolveFn: () => string | null;
  private readonly fetchFn: DshFetch;
  private readonly platform: string;
  private readonly api: string;
  private readonly loginTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly testTimeoutMs: number;

  constructor(private readonly deps: DshAccountsDeps) {
    this.now = deps.now ?? Date.now;
    this.resolveFn = deps.resolveDsh ?? resolveDsh;
    this.fetchFn = deps.fetch ?? ((url, init) => fetch(url, init));
    this.platform = deps.platformOrigin ?? DSH_PLATFORM_ORIGIN;
    this.api = deps.apiOrigin ?? DSH_API_ORIGIN;
    this.loginTimeoutMs = deps.loginTimeoutMs ?? LOGIN_TIMEOUT_MS;
    this.requestTimeoutMs = deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.testTimeoutMs = deps.testTimeoutMs ?? TEST_TIMEOUT_MS;
  }

  private get s() {
    return this.deps.store.state.dshAccounts;
  }

  private find(id: string): StoredAccount | undefined {
    return this.s.list.find((a) => a.id === id);
  }

  installed(): boolean {
    return this.resolveFn() !== null;
  }

  activeId(): string | null {
    const id = this.s.active;
    if (id && this.find(id)) return id;
    return this.s.list[0]?.id ?? null;
  }

  has(id: string): boolean {
    return !!this.find(id);
  }

  accountFor(id: string): DshAccountRef | null {
    const a = this.find(id);
    if (!a) return null;
    return { id: a.id, dir: a.dir, label: a.label || this.cache.get(a.id)?.contact || undefined };
  }

  activeAccount(): DshAccountRef | null {
    const id = this.activeId();
    return id ? this.accountFor(id) : null;
  }

  /** 账号的计费方式（账本用）：都是按量计费 */
  kindOf(_id: string): 'api' {
    return 'api';
  }

  private creds(a: StoredAccount): DshCredentials | null {
    return readDshCredentials(a.dir);
  }

  private credKey(dir: string): string {
    const st = lstat(path.join(dir, DSH_CRED_FILE));
    const meta = lstat(path.join(dir, DSH_ACCOUNT_META_FILE));
    return st ? `${st.mtimeMs}:${st.size}:${meta?.mtimeMs ?? 0}` : '';
  }

  /** 登录态：凭据在，且探测没说失效（探测结论只对探测时的那份凭据有效） */
  private isLoggedIn(a: StoredAccount): boolean {
    if (!this.creds(a)?.authMode) return false;
    const c = this.cache.get(a.id);
    if (c && c.valid === false && c.credKey === this.credKey(a.dir)) return false;
    return true;
  }

  loggedIn(id: string): boolean | null {
    const a = this.find(id);
    if (!a) return null;
    return this.isLoggedIn(a);
  }

  activeLoggedIn(): boolean {
    if (!this.installed()) return false;
    const id = this.activeId();
    const a = id ? this.find(id) : undefined;
    return !!a && this.isLoggedIn(a);
  }

  private syncActive(): boolean {
    const id = this.activeId();
    if (this.s.active === id) return false;
    this.s.active = id;
    return true;
  }

  init(): void {
    if (this.syncActive()) this.deps.store.save();
    this.cleanupOrphanDirs();
  }

  private cleanupOrphanDirs(): void {
    const root = dshAccountsRoot();
    let names: string[];
    try {
      names = fs.readdirSync(root);
    } catch {
      return;
    }
    const cutoff = this.now() - ORPHAN_MAX_AGE_MS;
    for (const name of names) {
      if (!ACCOUNT_ID_RE.test(name)) continue;
      const full = path.join(root, name);
      if (this.s.list.some((a) => a.id === name || pathKey(a.dir) === pathKey(full))) continue;
      if (this.login && pathKey(this.login.loginDir) === pathKey(full)) continue;
      const st = lstat(full);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
      if (st.mtimeMs >= cutoff) continue;
      // 有凭据文件的不删：残留只会是没登录成功的临时目录，有凭据说明是某份 state 里的真实账号
      if (lstat(path.join(full, DSH_CRED_FILE))) continue;
      void safeRemoveAccountDir(full, root).catch(() => {});
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.switching.then(fn);
    this.switching = run.then(() => {}, () => {});
    return run;
  }

  /** 余额快照（账本采集用）：只给已登录、读到过余额的账号 */
  quotaSnapshots(): { id: string; label: string; quota: DshQuota }[] {
    const out: { id: string; label: string; quota: DshQuota }[] = [];
    for (const a of this.s.list) {
      const c = this.cache.get(a.id);
      if (!c?.quota || !this.isLoggedIn(a)) continue;
      out.push({ id: a.id, label: a.label || c.contact || a.id, quota: c.quota });
    }
    return out;
  }

  /** 委派跑完后余额变了：标记过期，下次列表 / 账本采集时重读 */
  noteRun(id: string): void {
    const c = this.cache.get(id);
    if (c) this.cache.set(id, { ...c, at: Math.min(c.at, this.now() - QUOTA_TTL_MS) });
  }

  /** 委派跑完一轮：余额标记过期；距上次轮末查询满 3 分钟才后台重读 */
  refreshAfterRun(id: string): void {
    this.noteRun(id);
    const now = this.now();
    const prev = this.lastRunRefresh.get(id);
    if (prev !== undefined && now - prev < RUN_REFRESH_GAP_MS) return;
    this.lastRunRefresh.set(id, now);
    void this.triggerRefresh(id);
  }

  private partition(opts: { probe?: boolean } = {}): { kept: DshAccountEntry[]; hiddenIds: string[] } {
    const active = this.activeId();
    const rows = this.s.list.map((a, idx) => {
      const creds = this.creds(a);
      const meta = readDshAccountMeta(a.dir);
      const c = this.cache.get(a.id);
      if (opts.probe && creds?.authMode && this.shouldProbe(c, a.dir, creds)) void this.triggerRefresh(a.id);
      const authMode = creds?.authMode ?? meta?.method ?? null;
      const loggedIn = this.isLoggedIn(a);
      return {
        idx,
        createdAt: a.createdAt,
        hash: a.identityHash ?? null,
        entry: {
          id: a.id,
          label: a.label,
          plan: null,
          loggedIn,
          active: a.id === active,
          isDefault: false,
          running: this.deps.running?.(a.id) ?? 0,
          email: authMode === 'account' ? (c?.contact ?? null) : null,
          authMode,
          baseUrl: authMode === 'apiKey' ? baseUrlDisplay(meta?.baseUrl ?? null) : null,
          quota: loggedIn ? (c?.quota ?? null) : null,
        } satisfies DshAccountEntry,
      };
    });
    const ordered = [...rows].sort((x, y) => Number(y.entry.active) - Number(x.entry.active) || x.createdAt - y.createdAt || x.idx - y.idx);
    const seen = new Set<string>();
    const kept: typeof rows = [];
    const hiddenIds: string[] = [];
    for (const r of ordered) {
      if (r.hash) {
        if (seen.has(r.hash)) {
          hiddenIds.push(r.entry.id);
          continue;
        }
        seen.add(r.hash);
      }
      kept.push(r);
    }
    kept.sort((x, y) => x.idx - y.idx);
    return { kept: kept.map((r) => r.entry), hiddenIds };
  }

  list(opts: { refresh?: boolean; probe?: boolean } = {}): DshAccountList {
    if (!this.installed()) return { installed: false, list: [], login: null };
    if (opts.refresh) {
      for (const a of this.s.list) {
        const c = this.cache.get(a.id);
        if (c) this.cache.set(a.id, { ...c, at: 0 });
      }
    }
    const { kept, hiddenIds } = this.partition({ probe: opts.probe !== false });
    for (const e of kept) if (this.deps.store.isAccountDisabled('dsh', e.id)) e.disabled = true;
    for (const e of kept) e.showInQuota = this.deps.store.isShownInQuota('dsh', e.id);
    for (const e of kept) {
      const mr = this.deps.store.getAccountMaxRunsOverride('dsh', e.id);
      if (mr !== undefined) e.maxRuns = mr;
    }
    const defId = effectiveDefaultAccount(this.deps.store.state.delegateDefaultAccounts.dsh, kept);
    for (const e of kept) {
      if (e.id === defId) e.delegateDefault = true;
      const lt = this.lastTests.get(e.id);
      if (lt) e.lastTest = { ...lt };
    }
    return {
      installed: true,
      list: kept,
      login: this.login ? { ...this.login.state } : null,
      ...(hiddenIds.length > 0 ? { duplicates: hiddenIds.length } : {}),
    };
  }

  private shouldProbe(c: StatusCache | undefined, dir: string, creds: DshCredentials): boolean {
    if (!c || c.at === 0) return true;
    if (c.credKey !== this.credKey(dir)) return true;
    const age = this.now() - c.at;
    if (!c.ok) return age >= PROBE_FAIL_TTL_MS;
    // 能读余额的（开放平台账号 / 官方 API Key）余额过期就重读；自定义 Base URL 没有余额接口
    const quotaCapable = creds.authMode === 'account' || !readDshAccountMeta(dir)?.baseUrl;
    if (quotaCapable && c.valid !== false && age >= QUOTA_TTL_MS) return true;
    return age >= PROBE_OK_TTL_MS;
  }

  private bumpGen(id: string): void {
    this.gen.set(id, (this.gen.get(id) ?? 0) + 1);
  }

  /** 后台确认登录有效并读余额（同账号并发去重） */
  triggerRefresh(id: string): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const a = this.find(id);
    if (!a) return Promise.resolve();
    const existing = this.probing.get(id);
    if (existing) return existing;
    const g = this.gen.get(id) ?? 0;
    const dir = a.dir;
    const key = this.credKey(dir);
    const p = (async () => {
      const res = await this.probeDir(dir);
      if (this.disposed || (this.gen.get(id) ?? 0) !== g) return;
      const acc = this.find(id);
      if (!acc) return;
      const prev = this.cache.get(id);
      const next: StatusCache =
        res.kind === 'ok'
          ? {
              valid: res.loggedIn,
              contact: res.contact ?? prev?.contact ?? null,
              quota: res.loggedIn ? res.quota : null,
              at: this.now(),
              ok: true,
              credKey: key,
            }
          : { valid: prev?.valid ?? null, contact: prev?.contact ?? null, quota: prev?.quota ?? null, at: this.now(), ok: false, credKey: key };
      this.cache.set(id, next);
      let changed =
        !prev ||
        prev.valid !== next.valid ||
        prev.contact !== next.contact ||
        JSON.stringify(prev.quota?.wallets ?? null) !== JSON.stringify(next.quota?.wallets ?? null) ||
        (prev.quota?.available ?? null) !== (next.quota?.available ?? null);
      if (res.kind === 'ok' && res.identityHash && !acc.identityHash) {
        acc.identityHash = res.identityHash;
        this.deps.store.save();
        changed = true;
      }
      if (changed) this.deps.onChanged?.();
    })().finally(() => {
      if (this.probing.get(id) === p) this.probing.delete(id);
    });
    this.probing.set(id, p);
    return p;
  }

  // ───────────── 平台请求 ─────────────

  private clientHeaders(): Record<string, string> {
    const bin = this.resolveFn();
    return platformClientHeaders(bin ? readDshVersion(bin) : null);
  }

  /** 发请求读 JSON（限长、不跟随跳转）；401 → unauthorized */
  private async requestJson(url: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    let res: Response;
    try {
      res = await this.fetchFn(url, { ...init, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch {
      throw new DshPlatformError('network');
    }
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      throw new DshPlatformError('unauthorized');
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new DshPlatformError('network', `HTTP ${res.status}`);
    }
    let text: string;
    try {
      text = await res.text();
    } catch {
      throw new DshPlatformError('network');
    }
    if (text.length > BODY_MAX) throw new DshPlatformError('protocol');
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new DshPlatformError('protocol');
    }
  }

  /** 开放平台请求：解外壳；40003 = 令牌失效 */
  private async platformCall(pathname: string, init: { method: 'GET' | 'POST'; token?: string; body?: unknown }, signal?: AbortSignal): Promise<unknown> {
    const headers: Record<string, string> = { ...this.clientHeaders() };
    if (init.token) headers['x-dsh-auth-token'] = init.token;
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    const raw = await this.requestJson(
      `${this.platform}${pathname}`,
      { method: init.method, headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) },
      signal,
    );
    const r = unwrapPlatform(raw);
    if (r.ok) return r.data;
    if (init.token && r.code === 40003) throw new DshPlatformError('unauthorized');
    throw new DshPlatformError('protocol', r.message ? `平台返回：${r.message.slice(0, 120)}` : undefined);
  }

  private async apiBalance(apiKey: string): Promise<DshQuota | null> {
    const raw = await this.requestJson(`${this.api}/user/balance`, { method: 'GET', headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' } });
    return parseApiBalance(raw, this.now());
  }

  /** 探测一个账号目录：不调用模型 */
  async probeDir(dir: string): Promise<DshProbeResult> {
    const creds = readDshCredentials(dir);
    if (!creds?.authMode) return { kind: 'ok', loggedIn: false, contact: null, quota: null, identityHash: null };
    const meta = readDshAccountMeta(dir);
    try {
      if (creds.authMode === 'account' && creds.token) {
        const token = creds.token;
        const [profileRes, summaryRes] = await Promise.allSettled([
          this.platformCall('/auth-api/v0/users/current', { method: 'GET', token }),
          this.platformCall('/api/v0/users/get_user_summary', { method: 'GET', token }),
        ]);
        for (const r of [profileRes, summaryRes]) {
          if (r.status === 'rejected' && r.reason instanceof DshPlatformError && r.reason.kind === 'unauthorized') {
            return { kind: 'ok', loggedIn: false, contact: null, quota: null, identityHash: null };
          }
        }
        if (profileRes.status === 'rejected' && summaryRes.status === 'rejected') return { kind: 'error' };
        const profile = profileRes.status === 'fulfilled' ? parseAccountProfile(profileRes.value) : null;
        const quota = summaryRes.status === 'fulfilled' ? parseAccountSummary(summaryRes.value, this.now()) : null;
        return {
          kind: 'ok',
          loggedIn: true,
          contact: cleanText(profile?.contact ?? null, CONTACT_MAX),
          quota,
          identityHash: profile ? computeDshIdentityHash({ authMode: 'account', userId: profile.userId, contact: profile.contact }) : null,
        };
      }
      if (creds.authMode === 'apiKey' && creds.apiKey) {
        // 自定义 Base URL：中转没有统一的余额接口，只看凭据
        if (meta?.baseUrl) return { kind: 'ok', loggedIn: true, contact: null, quota: null, identityHash: null };
        const quota = await this.apiBalance(creds.apiKey);
        return { kind: 'ok', loggedIn: true, contact: null, quota, identityHash: null };
      }
      return { kind: 'ok', loggedIn: false, contact: null, quota: null, identityHash: null };
    } catch (e) {
      if (e instanceof DshPlatformError && e.kind === 'unauthorized') {
        return { kind: 'ok', loggedIn: false, contact: null, quota: null, identityHash: null };
      }
      return { kind: 'error' };
    }
  }

  // ───────────── 增删改 ─────────────

  switchTo(id: string): Promise<void> {
    return this.serial(async () => {
      if (this.deps.store.isAccountDisabled('dsh', id)) throw new HttpError(400, '该账号已停用，先启用再切换');
      const a = this.find(id);
      if (!a) throw new HttpError(404, '账号不存在');
      if (!fs.existsSync(a.dir)) throw new HttpError(410, '账号的数据目录不存在了，请移除后重新添加');
      if (!this.creds(a)?.authMode) throw new HttpError(400, '该账号还没有登录');
      if (id === this.activeId() && this.s.active === id) return;
      this.s.active = id;
      this.deps.store.save();
      this.deps.onChanged?.();
    });
  }

  setLabel(id: string, label: unknown): void {
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    a.label = cleanLabel(label);
    this.deps.store.save();
    this.deps.onChanged?.();
  }

  /** 移除开放平台账号时顺手让平台作废令牌（尽力而为，不阻塞移除） */
  private logoutToken(dir: string): void {
    const creds = readDshCredentials(dir);
    if (creds?.authMode !== 'account' || !creds.token) return;
    void this.platformCall('/auth-api/v0/users/logout', { method: 'POST', token: creds.token }).catch(() => {});
  }

  /** 某账号正在执行的委派任务数 */
  runningCount(id: string): number {
    return this.deps.running?.(id) ?? 0;
  }

  private async removeOne(id: string, force = false): Promise<void> {
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    if (this.login && this.login.target === id && this.busy()) throw new HttpError(409, '该账号正在登录');
    const running = this.deps.running?.(id) ?? 0;
    if (running > 0 && !force) throw new HttpError(409, `该账号有 ${running} 个委派任务正在执行，请等它们结束后再移除`);
    if (this.deps.stopAccount && !(force ? this.deps.stopAccount(id, true) : this.deps.stopAccount(id))) {
      throw new HttpError(409, '该账号还有委派任务正在执行，请等它们结束后再移除');
    }
    await this.probing.get(id)?.catch(() => {});
    this.logoutToken(a.dir);
    await safeRemoveAccountDir(a.dir, dshAccountsRoot());
    this.s.list = this.s.list.filter((x) => x.id !== id);
    this.deps.store.clearDelegateDefaultAccount('dsh', id);
    this.deps.store.clearAccountDisabled('dsh', id);
    this.deps.store.clearAccountMaxRuns('dsh', id);
    this.bumpGen(id);
    this.cache.delete(id);
    this.lastTests.delete(id);
    this.syncActive();
  }

  remove(id: string, opts?: { force?: boolean }): Promise<void> {
    return this.serial(async () => {
      await this.removeOne(id, opts?.force === true);
      this.deps.store.save();
      this.deps.onChanged?.();
    });
  }

  dedupe(): Promise<AccountDedupeResult> {
    return this.serial(async () => {
      if (!this.installed()) return { removed: 0, skipped: 0 };
      const { hiddenIds } = this.partition({ probe: false });
      let removed = 0;
      let skipped = 0;
      for (const id of hiddenIds) {
        try {
          await this.removeOne(id);
          removed++;
        } catch {
          skipped++;
        }
      }
      if (removed > 0) {
        this.deps.store.save();
        this.deps.onChanged?.();
      }
      return { removed, skipped };
    });
  }

  // ───────────── 登录 ─────────────

  private busy(): boolean {
    const st = this.login?.state.status;
    return st === 'starting' || st === 'waiting';
  }

  getLogin(loginId: string): AccountLogin {
    if (!this.login || this.login.state.loginId !== loginId) throw new HttpError(404, '登录已结束或不存在');
    return { ...this.login.state };
  }

  private allocDir(): string {
    const root = dshAccountsRoot();
    let id = newId();
    while (this.find(id) || fs.existsSync(path.join(root, id))) id = newId();
    const dir = path.join(root, id);
    mkdirPrivate(dir);
    ensureDshHome(dir);
    return dir;
  }

  private parseTarget(accountId: unknown): string | null {
    if (accountId === undefined || accountId === null) return null;
    if (typeof accountId !== 'string') throw new HttpError(400, 'accountId 不合法');
    if (!this.find(accountId)) throw new HttpError(404, '账号不存在');
    return accountId;
  }

  /** 添加账号（不传 accountId）或给已有账号重新登录 */
  startLogin(opts: { method?: unknown; label?: unknown; accountId?: unknown; apiKey?: unknown; baseUrl?: unknown }): AccountLogin | Promise<AccountLogin> {
    if (opts.method !== undefined && opts.method !== 'account' && opts.method !== 'apiKey') {
      throw new HttpError(400, 'method 只能是 account 或 apiKey');
    }
    const method: DshLoginMethod = opts.method === 'apiKey' ? 'apiKey' : 'account';
    if (!this.resolveFn()) throw new HttpError(503, '没有安装 DeepSeek Harness（npm i -g @deepseek-ai/dsh）');
    if (this.busy()) throw new HttpError(409, '已有一个登录正在进行');
    const target = this.parseTarget(opts.accountId);
    const label = cleanLabel(opts.label);
    if (method === 'apiKey') return this.apiKeyLogin(target, label, opts.apiKey, opts.baseUrl);
    return this.startAccountLogin(target, label);
  }

  /** 已有账号用了同一个身份：返回冲突的账号 id */
  private duplicateOf(hash: string | null, except: string | null): boolean {
    return !!hash && this.s.list.some((a) => a.id !== except && a.identityHash === hash);
  }

  /** API Key 登录：立即完成（成功返回终态，失败抛错） */
  private apiKeyLogin(target: string | null, label: string, rawKey: unknown, rawBase: unknown): Promise<AccountLogin> {
    if (typeof rawKey !== 'string' || !rawKey.trim()) throw new HttpError(400, '缺少 API Key');
    const apiKey = rawKey.trim();
    if (apiKey.length > API_KEY_MAX || /[\s\x00-\x1f\x7f]/.test(apiKey)) throw new HttpError(400, 'API Key 格式不对');
    if (rawBase !== undefined && rawBase !== null && typeof rawBase !== 'string') throw new HttpError(400, 'Base URL 不合法');
    const baseUrl = typeof rawBase === 'string' ? normalizeBaseUrl(rawBase) : null;
    if (baseUrl === undefined) throw new HttpError(400, 'Base URL 必须是 http(s) 地址，且不能带账号、查询参数');
    const hash = hashDshApiKey(baseUrl ? `${apiKey}@${baseUrl}` : apiKey);
    return this.serial(async () => {
      if (this.duplicateOf(hash, target)) throw new HttpError(409, '这个 API Key 已经添加过了');
      if (!baseUrl) {
        try {
          await this.apiBalance(apiKey);
        } catch (e) {
          if (e instanceof DshPlatformError && e.kind === 'unauthorized') throw new HttpError(400, 'API Key 无效或已被删除');
          throw new HttpError(502, '无法连接 DeepSeek 验证 API Key，请检查网络后重试');
        }
      }
      const state: AccountLogin = { loginId: newId(), status: 'done', url: null, accountId: target, error: null, method: 'apiKey' };
      const tmp = this.allocDir();
      try {
        fs.writeFileSync(path.join(tmp, DSH_CRED_FILE), renderApiKeyCredentials(apiKey), { mode: 0o600 });
        writeDshAccountMeta(tmp, { method: 'apiKey', baseUrl });
      } catch {
        await this.discardDir(tmp);
        throw new HttpError(500, '保存 API Key 失败');
      }
      const id = await this.commitLogin(tmp, target, label, hash, 'apiKey').catch(async (e: unknown) => {
        await this.discardDir(tmp);
        throw e instanceof HttpError ? e : new HttpError(500, '保存 API Key 失败，原登录未受影响');
      });
      state.accountId = id;
      this.login = this.idleJob(state, 'apiKey', target, label);
      void this.triggerRefresh(id);
      return { ...state };
    });
  }

  private idleJob(state: AccountLogin, method: DshLoginMethod, target: string | null, label: string): LoginJob {
    return { state, method, loginDir: '', target, label, timer: null, server: null, authorizeId: null, verifier: '', abort: new AbortController(), finishing: false, cancelled: false };
  }

  /**
   * 把临时目录里登录好的凭据落到账号上：
   * - 重新登录：只替换凭据文件和元信息（会话历史保留），临时目录删掉；
   * - 新账号：临时目录直接成为账号目录。
   * 返回账号 id。
   */
  private async commitLogin(tmp: string, target: string | null, label: string, hash: string | null, method: DshLoginMethod): Promise<string> {
    if (target) {
      const a = this.find(target);
      if (!a) throw new HttpError(404, '账号不存在');
      this.deps.resetAccount?.(a.id);
      ensureDshHome(a.dir);
      await replaceAuthFiles(tmp, a.dir, [DSH_CRED_FILE, DSH_ACCOUNT_META_FILE], DSH_CRED_FILE);
      this.deps.resetAccount?.(a.id);
      await this.discardDir(tmp);
      if (hash) a.identityHash = hash;
      else delete a.identityHash;
      this.deps.store.save();
      this.bumpGen(a.id);
      this.cache.delete(a.id);
      this.deps.onChanged?.();
      return a.id;
    }
    const id = path.basename(tmp);
    if (this.s.list.some((x) => x.id === id || pathKey(x.dir) === pathKey(tmp))) throw new HttpError(500, '账号目录冲突，请重试');
    this.s.list.push({ id, label, dir: tmp, createdAt: this.now(), ...(hash ? { identityHash: hash } : {}) });
    void method;
    this.syncActive();
    this.deps.store.save();
    this.deps.onChanged?.();
    return id;
  }

  /** 开放平台账号：本机起临时回调 → auth_init 拿授权链接 → 等浏览器回调 → auth_exchange 换令牌 */
  private startAccountLogin(target: string | null, label: string): AccountLogin {
    const loginDir = this.allocDir();
    const verifier = b64url(crypto.randomBytes(32));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const oauthState = b64url(crypto.randomBytes(24));
    const state: AccountLogin = { loginId: newId(), status: 'starting', url: null, accountId: target, error: null, method: 'account' };
    const job: LoginJob = {
      state,
      method: 'account',
      loginDir,
      target,
      label,
      timer: null,
      server: null,
      authorizeId: null,
      verifier,
      abort: new AbortController(),
      finishing: false,
      cancelled: false,
    };
    this.login = job;
    job.timer = setTimeout(() => void this.finishLogin(job, '登录超时'), this.loginTimeoutMs);
    job.timer.unref?.();

    let redirectUri = '';
    let callbackTaken = false;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method !== 'GET' || url.pathname !== '/oauth/callback') {
        res.writeHead(404, { 'cache-control': 'no-store' }).end();
        return;
      }
      const code = url.searchParams.get('code');
      const got = url.searchParams.get('state') ?? '';
      const okState = got.length === oauthState.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(oauthState));
      if (!okState || !code || url.searchParams.getAll('code').length !== 1) {
        res.writeHead(400, { 'cache-control': 'no-store' }).end();
        return;
      }
      if (callbackTaken || state.status !== 'waiting') {
        res.writeHead(410, { 'cache-control': 'no-store' }).end();
        return;
      }
      callbackTaken = true;
      void this.exchange(job, code, redirectUri).then(
        (completion) => {
          if (completion) res.writeHead(302, { location: completion, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end();
          else res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(resultPage(state.status === 'done'));
        },
        () => res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(resultPage(false)),
      );
    });
    job.server = server;
    server.on('error', () => void this.finishLogin(job, '本机登录回调启动失败'));

    void (async () => {
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(0, '127.0.0.1', () => resolve());
        });
        const port = (server.address() as AddressInfo).port;
        redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
        const init = (await this.platformCall(
          '/auth-api/v0/dsh/auth_init',
          {
            method: 'POST',
            body: { code_challenge: challenge, code_challenge_method: 'S256', state: oauthState, redirect_uri: redirectUri, locale: 'zh_CN', login_source: 'web' },
          },
          job.abort.signal,
        )) as Record<string, unknown> | null;
        const authUrl = platformBrowserUrl(init?.authorize_url, this.platform, '/dsh/authorize');
        if (!authUrl || typeof init?.authorize_id !== 'string' || !init.authorize_id) throw new DshPlatformError('protocol');
        job.authorizeId = init.authorize_id;
        if (this.isTerminal(job)) {
          this.cancelAuthorize(job);
          return;
        }
        const expiresIn = typeof init.expires_in === 'number' && init.expires_in > 0 ? init.expires_in * 1000 : this.loginTimeoutMs;
        if (expiresIn < this.loginTimeoutMs && job.timer) {
          clearTimeout(job.timer);
          job.timer = setTimeout(() => void this.finishLogin(job, '登录超时'), expiresIn);
          job.timer.unref?.();
        }
        state.url = authUrl;
        state.status = 'waiting';
        this.deps.onChanged?.();
      } catch (e) {
        if (this.isTerminal(job)) return;
        const msg = e instanceof DshPlatformError && e.kind !== 'network' ? e.message : '无法连接 DeepSeek 开放平台，请检查网络后重试';
        await this.finishLogin(job, `登录失败：${msg.replace(/https?:\/\/\S+/g, '[url]').replace(/^dsh platform: /, '').slice(0, 160)}`);
      }
    })();
    return { ...state };
  }

  private isTerminal(job: LoginJob): boolean {
    return job.finishing || job.state.status === 'done' || job.state.status === 'failed';
  }

  /** 回调到了：换令牌、读身份、落盘。返回浏览器要跳转的「已授权」页（拿不到就返回 null） */
  private async exchange(job: LoginJob, code: string, redirectUri: string): Promise<string | null> {
    if (this.isTerminal(job)) return null;
    let completion: string | null = null;
    try {
      const deviceId = crypto.randomUUID();
      const r = (await this.platformCall(
        '/auth-api/v0/dsh/auth_exchange',
        {
          method: 'POST',
          body: {
            code,
            code_verifier: job.verifier,
            redirect_uri: redirectUri,
            device_id: deviceId,
            device_model: `${os.platform()}-${os.arch()}`,
            os_version: `${os.platform()} ${os.release()}`,
          },
        },
        job.abort.signal,
      )) as Record<string, unknown> | null;
      const token = typeof r?.token === 'string' && /^[\x21-\x7e]+$/.test(r.token) ? r.token : null;
      if (!token) throw new DshPlatformError('protocol');
      const done = platformBrowserUrl(r?.authorized_url, this.platform, '/dsh/authorized');
      if (done) {
        const u = new URL(done);
        u.searchParams.set('login_source', 'web');
        completion = u.href;
      }
      job.authorizeId = null;
      if (this.isTerminal(job)) return null;
      fs.writeFileSync(path.join(job.loginDir, DSH_CRED_FILE), renderAccountCredentials(token, deviceId, this.platform), { mode: 0o600 });
      writeDshAccountMeta(job.loginDir, { method: 'account', baseUrl: null });
      let contact: string | null = null;
      let hash: string | null = null;
      try {
        const profile = parseAccountProfile(await this.platformCall('/auth-api/v0/users/current', { method: 'GET', token }));
        if (profile) {
          contact = cleanText(profile.contact, CONTACT_MAX);
          hash = computeDshIdentityHash({ authMode: 'account', userId: profile.userId, contact: profile.contact });
        }
      } catch { /* 身份读不到不影响登录，后台探测再补 */ }
      await this.finishLogin(job, null, { hash, contact });
    } catch (e) {
      const msg = e instanceof DshPlatformError && e.kind !== 'network' ? e.message.replace(/^dsh platform: /, '') : '网络错误';
      await this.finishLogin(job, `登录失败：${msg.slice(0, 160)}`);
    }
    return job.state.status === 'done' ? completion : null;
  }

  cancelLogin(loginId: string): void {
    const job = this.login;
    if (!job || job.state.loginId !== loginId || !this.busy()) return;
    job.cancelled = true;
    void this.finishLogin(job, '已取消');
  }

  /** 作废还没用掉的授权（取消 / 超时 / 失败时），尽力而为 */
  private cancelAuthorize(job: LoginJob): void {
    const authorizeId = job.authorizeId;
    if (!authorizeId) return;
    job.authorizeId = null;
    void this.platformCall('/auth-api/v0/dsh/auth_cancel', { method: 'POST', body: { authorize_id: authorizeId, code_verifier: job.verifier } }).catch(() => {});
  }

  private closeServer(job: LoginJob): void {
    const server = job.server;
    if (!server) return;
    job.server = null;
    // 回调响应可能还挂着（302 跳转）：给它一点时间发完再关
    setTimeout(() => {
      server.close();
      server.closeAllConnections?.();
    }, 1500).unref?.();
  }

  private async finishLogin(job: LoginJob, error: string | null, got?: { hash: string | null; contact: string | null }): Promise<void> {
    const st = job.state;
    if (st.status === 'done' || st.status === 'failed' || job.finishing) return;
    job.finishing = true;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    const fail = async (msg: string) => {
      job.abort.abort();
      this.cancelAuthorize(job);
      this.closeServer(job);
      st.status = 'failed';
      st.error = msg;
      await this.discardDir(job.loginDir);
      this.deps.onChanged?.();
    };
    if (job.cancelled) return fail('已取消');
    if (error !== null) return fail(error);
    if (this.disposed) return fail('服务已关闭');
    this.closeServer(job);
    const creds = readDshCredentials(job.loginDir);
    if (creds?.authMode !== 'account') return fail('登录没有完成');
    const hash = got?.hash ?? null;
    if (this.duplicateOf(hash, job.target)) return fail('这个账号已经添加过了');
    let id: string;
    try {
      id = await this.commitLogin(job.loginDir, job.target, job.label, hash, 'account');
    } catch (e) {
      return fail(e instanceof HttpError ? e.message : '更新登录凭据失败，原登录未受影响');
    }
    this.cache.set(id, { valid: true, contact: got?.contact ?? null, quota: null, at: 0, ok: true, credKey: this.credKey(this.find(id)?.dir ?? job.loginDir) });
    st.accountId = id;
    st.status = 'done';
    st.error = null;
    this.deps.onChanged?.();
    void this.triggerRefresh(id);
  }

  private async discardDir(dir: string): Promise<void> {
    if (!dir) return;
    if (this.s.list.some((a) => pathKey(a.dir) === pathKey(dir))) return;
    try {
      await safeRemoveAccountDir(dir, dshAccountsRoot());
    } catch { /* 留着也无害，下次启动超过 1 小时会被清理 */ }
  }

  /** 一次性连通性测试（disabled 允许，同账号并发去重；测完清理本次会话文件） */
  testAccount(id: string): Promise<AccountTestResult> {
    const a = this.find(id);
    if (!a) return Promise.reject(new HttpError(404, '账号不存在'));
    const binPath = this.resolveFn();
    if (!binPath) return Promise.reject(new HttpError(503, '没有安装 DeepSeek Harness（dsh）'));
    if (!this.isLoggedIn(a)) return Promise.reject(new HttpError(400, '该账号还没有登录'));

    const existing = this.testing.get(id);
    if (existing) return existing;

    const ref: DshAccountRef = { id: a.id, dir: a.dir, label: a.label || this.cache.get(a.id)?.contact || undefined };
    const p = this.execTestAccount(binPath, ref)
      .then((res) => {
        if (!this.disposed) {
          this.lastTests.set(id, toLastTest(res, this.now()));
          this.deps.onChanged?.();
        }
        return res;
      })
      .finally(() => {
        if (this.testing.get(id) === p) this.testing.delete(id);
      });
    this.testing.set(id, p);
    return p;
  }

  private async execTestAccount(binPath: string, ref: DshAccountRef): Promise<AccountTestResult> {
    const startMs = this.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.testTimeoutMs);
    timer.unref?.();

    if (this.deps.runTest) {
      try {
        const res = await this.deps.runTest({ binPath, account: ref, signal: ac.signal });
        if (res.sessionId && ref.dir) cleanupDshSessionFile(ref.dir, res.sessionId);
        const { sessionId: _s, ...out } = res;
        return out;
      } catch (e) {
        return {
          ok: false,
          model: '',
          ms: Math.max(0, this.now() - startMs),
          error: ac.signal.aborted
            ? `测试超时（${Math.round(this.testTimeoutMs / 1000)}s）`
            : e instanceof Error ? e.message : String(e),
        };
      } finally {
        clearTimeout(timer);
      }
    }

    const testFlavor = {
      ...dshAcpFlavor,
      handlePermissionRequest: (params: Json) => rejectPermissionResult(params),
      preparePromptText: (text: string) => text,
    };
    const pool = new AcpPool({ flavor: testFlavor });
    const cwd = os.tmpdir();
    let sid: string | undefined;
    let chosenModel = '';
    let actualModel = '';
    let replyText = '';
    try {
      let modelList = null;
      try {
        modelList = await pool.models({ binPath, cwd, account: ref, signal: ac.signal });
      } catch {
        modelList = null;
      }
      const picked = pickDshTestModel(modelList);
      chosenModel = picked.model ?? '';
      const runRes = await pool.run({
        binPath,
        account: ref,
        cwd,
        prompt: TEST_PROMPT,
        defaults: { model: picked.model, effort: picked.effort },
        signal: ac.signal,
        onSession: (s) => { sid = s; },
        onModel: (m) => { actualModel = m.model; },
        onUpdate: (u) => {
          if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && typeof u.content.text === 'string') {
            replyText += u.content.text;
          }
        },
      });
      const rawReply = (replyText || runRes.response || '').trim();
      const reply = rawReply ? rawReply.slice(0, TEST_REPLY_MAX) : undefined;
      return {
        ok: true,
        model: actualModel || chosenModel,
        ms: Math.max(0, this.now() - startMs),
        ...(reply ? { reply } : {}),
      };
    } catch (e) {
      return {
        ok: false,
        model: actualModel || chosenModel,
        ms: Math.max(0, this.now() - startMs),
        error: ac.signal.aborted
          ? `测试超时（${Math.round(this.testTimeoutMs / 1000)}s）`
          : e instanceof Error ? e.message : String(e),
      };
    } finally {
      clearTimeout(timer);
      if (sid) pool.forgetSession(ref.id, sid);
      pool.dispose(true);
      if (sid && ref.dir) { const dir = ref.dir, s = sid; cleanupSessionSoon(() => cleanupDshSessionFile(dir, s)); }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.login && this.busy()) {
      this.login.cancelled = true;
      void this.finishLogin(this.login, '服务已关闭');
    }
  }
}
