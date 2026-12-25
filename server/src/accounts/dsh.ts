// DeepSeek Harness 多账号管理：只管在 Cosyee 里添加的账号，没有「本机默认账号」，绝不读写本机 ~/.dsh。
// 每个账号一个独立目录（~/.cosyee/dsh-accounts/<id>），作为该账号的 DSH_HOME（见 dsh-env.ts）。
// 添加方式：
// - account：DeepSeek 开放平台账号。与 dsh 自己的 /login 走同一套 OAuth PKCE：
//   POST /auth-api/v0/dsh/auth_init（redirect_uri 是本机 127.0.0.1 的临时回调）→ 用户在浏览器授权 →
//   回调带回 code → auth_exchange 换到令牌，按 dsh 的格式写进账号目录的 .credentials.yaml，回调页跳到平台的「已授权」页。
//   取消 / 超时调 auth_cancel 作废这次授权。
// - apiKey：DeepSeek API Key，可选自定义 Base URL（兼容接口的中转）；官方地址先调 /user/balance 验证。
// 登录态：凭据文件里有令牌 / API Key；后台再用 users/current、get_user_summary（开放平台账号）或 /user/balance（API Key）
// 确认有效并读余额（都不调用模型），仅持久化白名单观测。401 / 40003 = 凭据失效。
// 判重：开放平台账号用平台用户 id 的哈希，API Key 用 key（+ Base URL）的哈希；账号库里只存哈希。
import { spawn } from 'node:child_process';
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
import { accountUseCount, acquireAccountDiagnosticUse, acquireAccountUse, assertAccountAvailable, type AccountUseLease } from './account-purge.js';
import { AuthFileRollbackError, lstat, mkdirPrivate, replaceAuthFiles, cleanupEmptyAccountDirs, safeRemoveAccountDir } from './fs.js';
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
  generation: number;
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

interface LoginTarget {
  use?: AccountUseLease;
  id: string;
  dir: string;
  generation: number;
  identityHash?: string;
}

interface LoginJob {
  state: AccountLogin;
  method: DshLoginMethod;
  loginDir: string;
  target: LoginTarget | null;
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
  /** 不能从本机替这个账号联网的原因；没给就不限制 */
  hostBlocked?: (accountId: string) => string | undefined;
  /** 不能在本机重新登录的原因；添加新账号不检查 */
  loginBlocked?: (accountId: string) => string | undefined;
  occupied?: (id: string) => boolean;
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
  private pendingLogin?: LoginTarget | null;
  private switching: Promise<void> = Promise.resolve();
  private readonly cache = new Map<string, StatusCache>();
  private readonly probing = new Map<string, { generation: number; credKey: string; result: Promise<boolean> }>();
  private readonly testing = new Map<string, Promise<AccountTestResult>>();
  private readonly lastTests = new Map<string, AccountLastTest>();
  private readonly lastRunRefresh = new Map<string, { generation: number; at: number }>();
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

  private get db() {
    return this.deps.store.accountDb;
  }

  isLoggingIn(id: string): boolean {
    return this.pendingLogin?.id === id || (this.login?.target?.id === id && this.busy());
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
    if (id && this.find(id) && !this.deps.store.isAccountDisabled('dsh', id)) return id;
    return this.s.list.find((a) => !this.deps.store.isAccountDisabled('dsh', a.id))?.id ?? null;
  }

  has(id: string): boolean {
    return !!this.find(id);
  }

  accountFor(id: string): DshAccountRef | null {
    const a = this.find(id);
    if (!a) return null;
    return { id: a.id, dir: a.dir, label: a.label || this.currentCache(a)?.contact || undefined };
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

  // 仅在本进程比较请求所用凭据，随机密钥使摘要不能跨进程关联或用于账号判重。
  private readonly evidenceKey = crypto.randomBytes(32);

  private evidence(dir: string, creds = readDshCredentials(dir), meta = readDshAccountMeta(dir)): string {
    if (!creds?.authMode) return '';
    return crypto.createHmac('sha256', this.evidenceKey)
      .update(JSON.stringify([creds.authMode, creds.authMode === 'account' ? creds.token : creds.apiKey,
        creds.deviceId, meta?.method, meta?.baseUrl])).digest('hex');
  }

  private credKey(dir: string, creds = readDshCredentials(dir), meta = readDshAccountMeta(dir)): string {
    const evidence = this.evidence(dir, creds, meta);
    const st = lstat(path.join(dir, DSH_CRED_FILE));
    const config = lstat(path.join(dir, DSH_ACCOUNT_META_FILE));
    return evidence && st ? `${st.mtimeMs}:${st.size}:${config?.mtimeMs ?? 0}:${evidence}` : '';
  }

  /** 进程创建时捕获。短令牌变化只令旧进程失去回写资格，不改变账号身份。 */
  captureAccount(id: string): () => boolean {
    const key = { family: 'dsh' as const, id };
    const row = this.db.get(key);
    if (!row?.dir || row.disabled || row.hiddenIdentity || row.removedAt !== null || this.isLoggingIn(id) || this.disposed)
      return () => false;
    const { generation, dir, identityHash } = row;
    const before = this.evidence(dir);
    // 捕获时没有凭据证据，后续恢复也不能替旧进程补证。
    if (!before) return () => false;
    return () => {
      if (this.disposed || this.isLoggingIn(id)) return false;
      const current = this.db.get(key);
      if (!current || current.disabled || current.hiddenIdentity || current.removedAt !== null
          || current.generation !== generation || current.dir !== dir || current.identityHash !== identityHash) return false;
      const after = this.evidence(dir);
      return before === after;
    };
  }

  private currentCache(a: StoredAccount): StatusCache | undefined {
    const c = this.cache.get(a.id);
    if (!c || !c.credKey || c.credKey !== this.credKey(a.dir)) return;
    const row = this.db.get({ family: 'dsh', id: a.id });
    return row?.dir === a.dir && row.generation === c.generation && row.removedAt === null ? c : undefined;
  }

  /** 登录态：凭据在，且探测没说失效（探测结论只对探测时的那份凭据有效） */
  private isLoggedIn(a: StoredAccount): boolean {
    if (!this.creds(a)?.authMode) return false;
    if (this.currentCache(a)?.valid === false) return false;
    return true;
  }

  /** 本地只能确认登录方式，无法据此把旧余额归给当前身份。仅为空白观测补种。 */
  public async observeLocalLogin(id: string, generation: number, signal: AbortSignal): Promise<void> {
    if (id === 'default' || !ACCOUNT_ID_RE.test(id)) return;
    const key = { family: 'dsh' as const, id };
    const currentDir = () => {
      if (this.disposed || signal.aborted || this.isLoggingIn(id)) return;
      const row = this.db.get(key);
      if (row?.generation === generation && row.removedAt === null && !row.disabled && !row.hiddenIdentity
          && !row.observation) return row.dir;
    };
    const dir = currentDir();
    if (!dir) return;
    const at = this.now();
    const use = acquireAccountUse(this.db, key, 'collection');
    if (!use) return;
    try {
      const home = await fs.promises.lstat(dir).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
        return null;
      });
      if ((home && !home.isDirectory()) || currentDir() !== dir) return;
      let status: 'loggedIn' | 'loggedOut' = 'loggedOut';
      const st = fs.lstatSync(path.join(dir, DSH_CRED_FILE), { throwIfNoEntry: false });
      let authMode: DshCredentials['authMode'] = null;
      if (st) {
        if (!st.isFile()) return;
        authMode = readDshCredentials(dir)?.authMode ?? null;
        if (!authMode) return;
        status = 'loggedIn';
      }
      const cache = this.cache.get(id);
      if (status === 'loggedIn' && cache?.generation === generation && cache.valid === false && cache.credKey === this.credKey(dir)) return;
      if (currentDir() !== dir) return;
      this.db.write([{ op: 'observe', key, generation, value: { at, login: { status }, authMode: authMode ?? undefined } }]);
    } catch { /* 本地状态无法确认，保留原观测。 */ }
    finally { use.release(); }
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

  init(): void {
    const id = this.activeId();
    if (id !== this.s.active) this.db.write([{ op: 'active', family: 'dsh', id }]);
    this.cleanupOrphanDirs();
  }

  private cleanupOrphanDirs(): void {
    cleanupEmptyAccountDirs(dshAccountsRoot(), this.now() - ORPHAN_MAX_AGE_MS, ACCOUNT_ID_RE, (name, full) => {
      const db = this.db;
      if (db.hasReservedId({ family: 'dsh', id: name }) || db.hasReservedDir(full)) return false;
      if (this.login && pathKey(this.login.loginDir) === pathKey(full)) return false;
      return !lstat(path.join(full, DSH_CRED_FILE));
    });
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
      const c = this.currentCache(a);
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
    if (!this.supportsSnapshotRefresh(id) || this.isLoggingIn(id)) return;
    const row = this.db.get({ family: 'dsh', id });
    if (!row?.dir || row.disabled || row.hiddenIdentity || row.removedAt !== null) return;
    this.noteRun(id);
    const now = this.now();
    const prev = this.lastRunRefresh.get(id);
    if (prev?.generation === row.generation && now - prev.at < RUN_REFRESH_GAP_MS) return;
    this.lastRunRefresh.set(id, { generation: row.generation, at: now });
    void this.refreshSnapshot(id, row.generation, new AbortController().signal);
  }

  private partition(opts: { probe?: boolean } = {}): { kept: DshAccountEntry[]; hiddenIds: string[] } {
    const active = this.activeId();
    const rows = this.s.list.map((a, idx) => {
      const creds = this.creds(a);
      const meta = readDshAccountMeta(a.dir);
      const c = this.currentCache(a);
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
    if (opts.refresh && opts.probe !== false) {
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

  private networkReady(id: string): boolean {
    return this.deps.hostBlocked?.(id) === undefined;
  }

  supportsSnapshotRefresh(id: string): boolean {
    return !this.disposed && this.networkReady(id) && !!this.find(id) && !this.deps.store.isAccountDisabled('dsh', id);
  }

  async triggerRefresh(id: string): Promise<void> {
    if (this.disposed || !ACCOUNT_ID_RE.test(id)) return;
    const row = this.db.get({ family: 'dsh', id });
    if (row && row.removedAt === null && !row.disabled) await this.refreshSnapshot(id, row.generation, new AbortController().signal);
  }

  async refreshSnapshot(id: string, generation: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || !this.supportsSnapshotRefresh(id) || this.isLoggingIn(id)) return false;
    const key = { family: 'dsh' as const, id };
    const row = this.db.get(key);
    if (!row?.dir || row.generation !== generation || row.disabled || row.hiddenIdentity || row.removedAt !== null) return false;
    const dir = row.dir;
    const creds = readDshCredentials(dir);
    const meta = readDshAccountMeta(dir);
    const credKey = this.credKey(dir, creds, meta);
    if (!creds?.authMode || !credKey) return false;
    const existing = this.probing.get(id);
    if (existing?.generation === generation) return existing.credKey === credKey ? existing.result : false;
    const { authMode } = creds;
    const baseUrl = meta?.baseUrl;
    const apiHash = authMode === 'apiKey' && creds.apiKey
      ? hashDshApiKey(baseUrl ? `${creds.apiKey}@${baseUrl}` : creds.apiKey) : null;
    if (apiHash && row.identityHash && apiHash !== row.identityHash) return false;
    const quotaCapable = authMode === 'account' || (authMode === 'apiKey' && !baseUrl);
    const at = this.now();
    const use = acquireAccountUse(this.db, key, 'collection');
    if (!use) return false;
    const result = (async () => {
      const res = await this.probeDir(dir, signal, at, credKey);
      if (this.disposed || signal.aborted || this.isLoggingIn(id) || credKey !== this.credKey(dir)) return false;
      const revision = this.db.revision;
      const current = this.db.get(key);
      if (!current || current.generation !== generation || current.disabled || current.removedAt !== null
        || current.hiddenIdentity || current.dir !== dir || current.identityHash !== row.identityHash
        || (current.observation?.login.checkedAt ?? -1) > at
        || (current.observation?.quota.checkedAt ?? -1) > at) return false;
      const ok = res.kind === 'ok';
      const confirmed = ok ? apiHash ?? res.identityHash : null;
      if (confirmed && ((row.identityHash && confirmed !== row.identityHash) || this.duplicateOf(confirmed, id))) return false;
      if (ok && res.loggedIn && !confirmed) return false;
      // 平台未确认身份时，不把余额或新的采样时间拼给上次的账号。
      if (!ok && authMode === 'account') return false;
      const register = ok && res.loggedIn && !row.identityHash && !!confirmed;
      if (register && (this.inUse(id) || (current.observation?.lastTest?.at ?? -1) >= at
          || Object.values(current.observation?.profileAt ?? {}).some(t => t >= at))) return false;
      const nextGeneration = register ? generation + 1 : generation;
      const value = {
        at, authMode, origin: baseUrl ? new URL(baseUrl).origin : undefined,
        login: ok ? { status: res.loggedIn ? 'loggedIn' as const : 'invalid' as const } : undefined,
        email: ok ? res.contact ?? undefined : undefined,
        ...(ok && res.quota ? { quota: res.quota } : { quotaFailed: quotaCapable }),
      };
      this.db.write([
        ...(register ? [{ op: 'patch' as const, key, patch: { identityHash: confirmed } }] : []),
        { op: 'observe', key, generation: nextGeneration, value },
      ], revision);
      const cached = this.cache.get(id);
      const prev = cached?.generation === nextGeneration && cached.credKey === credKey ? cached : undefined;
      const next: StatusCache =
        res.kind === 'ok'
          ? {
              generation: nextGeneration,
              valid: res.loggedIn,
              contact: res.contact ?? prev?.contact ?? null,
              quota: res.quota ?? prev?.quota ?? null,
              at: this.now(),
              ok: true,
              credKey,
            }
          : { generation: nextGeneration, valid: prev?.valid ?? null, contact: prev?.contact ?? null, quota: prev?.quota ?? null, at: this.now(), ok: false, credKey };
      this.cache.set(id, next);
      const changed =
        !prev ||
        prev.valid !== next.valid ||
        prev.contact !== next.contact ||
        JSON.stringify(prev.quota?.wallets ?? null) !== JSON.stringify(next.quota?.wallets ?? null) ||
        (prev.quota?.available ?? null) !== (next.quota?.available ?? null);
      if (changed) this.deps.onChanged?.();
      return res.kind === 'ok' && (!quotaCapable || !res.loggedIn || !!res.quota);
    })().catch(() => false).finally(() => {
      if (this.probing.get(id)?.result === result) this.probing.delete(id);
      use.release();
    });
    this.probing.set(id, { generation, credKey, result });
    return result;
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

  private async apiBalance(apiKey: string, signal?: AbortSignal, at = this.now()): Promise<DshQuota | null> {
    const raw = await this.requestJson(`${this.api}/user/balance`, { method: 'GET', headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' } }, signal);
    return parseApiBalance(raw, at);
  }

  /** 探测一个账号目录：不调用模型 */
  async probeDir(dir: string, signal?: AbortSignal, at = this.now(), expectedKey?: string): Promise<DshProbeResult> {
    const creds = readDshCredentials(dir);
    const meta = readDshAccountMeta(dir);
    if (expectedKey && this.credKey(dir, creds, meta) !== expectedKey) return { kind: 'error' };
    if (!creds?.authMode) return { kind: 'ok', loggedIn: false, contact: null, quota: null, identityHash: null };
    try {
      if (creds.authMode === 'account' && creds.token) {
        const token = creds.token;
        const [profileRes, summaryRes] = await Promise.allSettled([
          this.platformCall('/auth-api/v0/users/current', { method: 'GET', token }, signal),
          this.platformCall('/api/v0/users/get_user_summary', { method: 'GET', token }, signal),
        ]);
        const profile = profileRes.status === 'fulfilled' ? parseAccountProfile(profileRes.value) : null;
        const identityHash = profile?.userId ? computeDshIdentityHash({ authMode: 'account', userId: profile.userId }) : null;
        for (const r of [profileRes, summaryRes]) {
          if (r.status === 'rejected' && r.reason instanceof DshPlatformError && r.reason.kind === 'unauthorized') {
            return { kind: 'ok', loggedIn: false, contact: null, quota: null, identityHash };
          }
        }
        if (profileRes.status === 'rejected' && summaryRes.status === 'rejected') return { kind: 'error' };
        const quota = summaryRes.status === 'fulfilled' ? parseAccountSummary(summaryRes.value, at) : null;
        return {
          kind: 'ok',
          loggedIn: true,
          contact: cleanText(profile?.contact ?? null, CONTACT_MAX),
          quota,
          identityHash,
        };
      }
      if (creds.authMode === 'apiKey' && creds.apiKey) {
        // 自定义 Base URL：中转没有统一的余额接口，只看凭据
        if (meta?.baseUrl) return { kind: 'ok', loggedIn: true, contact: null, quota: null, identityHash: null };
        const quota = await this.apiBalance(creds.apiKey, signal, at);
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
      this.db.write([{ op: 'active', family: 'dsh', id }]);
      this.deps.onChanged?.();
    });
  }

  setLabel(id: string, label: unknown): void {
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    this.db.write([{ op: 'patch', key: { family: 'dsh', id }, patch: { label: cleanLabel(label) } }]);
    this.deps.onChanged?.();
  }

  /** 某账号正在执行的委派任务数 */
  runningCount(id: string): number {
    return this.deps.running?.(id) ?? 0;
  }

  private inUse(id: string, target?: LoginTarget): boolean {
    return this.testing.has(id) || this.runningCount(id) > 0 || !!this.deps.occupied?.(id)
      || accountUseCount(this.db, { family: 'dsh', id }, 'operation') > (target?.use ? 1 : 0);
  }

  private removeOne(id: string): void {
    if (id === 'default') throw new HttpError(409, '不能移除本机账号');
    if (!this.find(id)) throw new HttpError(404, '账号不存在');
    if (this.isLoggingIn(id)) throw new HttpError(409, '该账号正在登录');
    if (this.inUse(id)) throw new HttpError(409, '该账号有任务正在执行，请等它们结束后再移除');
    if (this.deps.stopAccount && !this.deps.stopAccount(id)) throw new HttpError(409, '该账号还有委派任务正在执行');
    const family = 'dsh' as const;
    const next = this.s.active === id
      ? this.s.list.find((a) => a.id !== id && !this.deps.store.isAccountDisabled(family, a.id) && this.isLoggedIn(a))
      : undefined;
    const at = this.now();
    if (this.isLoggingIn(id) || this.inUse(id)) throw new HttpError(409, '该账号正在使用');
    this.db.write([
      { op: 'remove', key: { family, id }, at },
      ...(next ? [{ op: 'active' as const, family, id: next.id }] : []),
    ]);
    this.cache.delete(id);
    this.probing.delete(id);
    this.lastRunRefresh.delete(id);
    this.lastTests.delete(id);
  }

  remove(id: string, opts?: { force?: boolean }): Promise<void> {
    if (opts?.force) return Promise.reject(new HttpError(409, '不支持强制移除账号'));
    if (this.isLoggingIn(id)) return Promise.reject(new HttpError(409, '该账号正在登录'));
    return this.serial(async () => {
      this.removeOne(id);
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
          this.removeOne(id);
          removed++;
        } catch {
          skipped++;
        }
      }
      if (removed > 0) {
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

  currentLogin(): AccountLogin | null {
    return this.login && this.busy() ? structuredClone(this.login.state) : null;
  }

  getLogin(loginId: string): AccountLogin {
    if (!this.login || this.login.state.loginId !== loginId) throw new HttpError(404, '登录已结束或不存在');
    return { ...this.login.state };
  }

  private allocDir(): string {
    const root = dshAccountsRoot();
    let id = newId();
    while (this.db.hasReservedId({ family: 'dsh', id }) || this.db.hasReservedDir(path.join(root, id)) || fs.existsSync(path.join(root, id))) id = newId();
    const dir = path.join(root, id);
    mkdirPrivate(dir);
    ensureDshHome(dir);
    return dir;
  }

  private loginTarget(id: string, expected?: LoginTarget, job?: LoginJob): LoginTarget {
    if (id === 'default' || !ACCOUNT_ID_RE.test(id)) throw new HttpError(404, '账号不存在');
    const key = { family: 'dsh' as const, id };
    try { assertAccountAvailable(this.db, key); }
    catch { throw new HttpError(409, '该账号正在清理'); }
    if (this.inUse(id, expected)) throw new HttpError(409, '该账号有任务正在执行');
    const row = this.db.get(key);
    if (!row?.dir || row.removedAt !== null || row.hiddenIdentity) throw new HttpError(404, '账号不存在');
    if (this.disposed || row.disabled || row.family !== key.family || row.id !== id ||
        (expected && (expected.id !== id || expected.generation !== row.generation || expected.dir !== row.dir)) ||
        (job && (this.login !== job || job.cancelled || job.target !== expected)) ||
        (expected && !job && this.pendingLogin !== expected)) {
      throw new HttpError(409, '账号状态已变化，请重新登录');
    }
    return { id, dir: row.dir, generation: row.generation, identityHash: row.identityHash };
  }

  private parseTarget(accountId: unknown): LoginTarget | null {
    if (accountId === undefined || accountId === null) return null;
    if (typeof accountId !== 'string') throw new HttpError(400, 'accountId 不合法');
    const target = this.loginTarget(accountId);
    const use = acquireAccountUse(this.db, { family: 'dsh', id: accountId });
    if (!use) throw new HttpError(409, '该账号暂不可用');
    target.use = use;
    return target;
  }

  /** 添加账号（不传 accountId）或给已有账号重新登录 */
  startLogin(opts: { method?: unknown; label?: unknown; accountId?: unknown; apiKey?: unknown; baseUrl?: unknown }): AccountLogin | Promise<AccountLogin> {
    if (opts.method !== undefined && opts.method !== 'account' && opts.method !== 'apiKey') {
      throw new HttpError(400, 'method 只能是 account 或 apiKey');
    }
    const method: DshLoginMethod = opts.method === 'apiKey' ? 'apiKey' : 'account';
    if (!this.resolveFn()) throw new HttpError(503, '没有安装 DeepSeek Harness（npm i -g @deepseek-ai/dsh）');
    if (this.pendingLogin !== undefined || this.busy()) throw new HttpError(409, '已有一个登录正在进行');
    const label = cleanLabel(opts.label);
    const blocked = typeof opts.accountId === 'string' ? this.deps.loginBlocked?.(opts.accountId) : undefined;
    if (blocked) throw new HttpError(409, blocked);
    const target = this.parseTarget(opts.accountId);
    try {
      if (method === 'apiKey') {
        const result = this.apiKeyLogin(target, label, opts.apiKey, opts.baseUrl);
        this.pendingLogin = target;
        return result.finally(() => {
          this.pendingLogin = undefined;
          target?.use?.release();
        });
      }
      return this.startAccountLogin(target, label);
    } catch (e) {
      target?.use?.release();
      throw e;
    }
  }

  /** 已有账号用了同一个身份：返回冲突的账号 id */
  private duplicateOf(hash: string | null, except: string | null): boolean {
    return !!hash && this.db.byIdentity('dsh', hash).some((a) => a.id !== except);
  }

  /** API Key 登录：立即完成（成功返回终态，失败抛错） */
  private apiKeyLogin(target: LoginTarget | null, label: string, rawKey: unknown, rawBase: unknown): Promise<AccountLogin> {
    if (typeof rawKey !== 'string' || !rawKey.trim()) throw new HttpError(400, '缺少 API Key');
    const apiKey = rawKey.trim();
    if (apiKey.length > API_KEY_MAX || /[\s\x00-\x1f\x7f]/.test(apiKey)) throw new HttpError(400, 'API Key 格式不对');
    if (rawBase !== undefined && rawBase !== null && typeof rawBase !== 'string') throw new HttpError(400, 'Base URL 不合法');
    const baseUrl = typeof rawBase === 'string' ? normalizeBaseUrl(rawBase) : null;
    if (baseUrl === undefined) throw new HttpError(400, 'Base URL 必须是 http(s) 地址，且不能带账号、查询参数');
    const hash = hashDshApiKey(baseUrl ? `${apiKey}@${baseUrl}` : apiKey);
    return this.serial(async () => {
      if (target) this.loginTarget(target.id, target);
      if (this.duplicateOf(hash, target?.id ?? null)) throw new HttpError(409, '这个 API Key 已经添加过了');
      let quota: DshQuota | null = null;
      if (!baseUrl) {
        try {
          quota = await this.apiBalance(apiKey);
        } catch (e) {
          if (e instanceof DshPlatformError && e.kind === 'unauthorized') throw new HttpError(400, 'API Key 无效或已被删除');
          throw new HttpError(502, '无法连接 DeepSeek 验证 API Key，请检查网络后重试');
        }
      }
      if (this.disposed) throw new HttpError(503, '服务已关闭');
      const state: AccountLogin = { loginId: newId(), status: 'done', url: null, accountId: target?.id ?? null, error: null, method: 'apiKey' };
      const tmp = this.allocDir();
      try {
        fs.writeFileSync(path.join(tmp, DSH_CRED_FILE), renderApiKeyCredentials(apiKey), { mode: 0o600 });
        writeDshAccountMeta(tmp, { method: 'apiKey', baseUrl });
      } catch {
        await this.discardDir(tmp);
        throw new HttpError(500, '保存 API Key 失败');
      }
      const id = await this.commitLogin(tmp, target, label, hash, 'apiKey', null, quota).catch(async (e: unknown) => {
        await this.discardDir(tmp);
        throw e instanceof HttpError ? e : new HttpError(500, e instanceof AuthFileRollbackError ? e.message : '保存 API Key 失败');
      });
      state.accountId = id;
      this.login = this.idleJob(state, 'apiKey', target, label);
      return { ...state };
    });
  }

  private idleJob(state: AccountLogin, method: DshLoginMethod, target: LoginTarget | null, label: string): LoginJob {
    return { state, method, loginDir: '', target, label, timer: null, server: null, authorizeId: null, verifier: '', abort: new AbortController(), finishing: false, cancelled: false };
  }

  /**
   * 把临时目录里登录好的凭据落到账号上：
   * - 重新登录：只替换凭据文件和元信息（会话历史保留），临时目录删掉；
   * - 新账号：临时目录直接成为账号目录。
   * 返回账号 id。
   */
  private async commitLogin(
    tmp: string, target: LoginTarget | null, label: string, hash: string | null, method: DshLoginMethod,
    contact: string | null, quota: DshQuota | null, job?: LoginJob,
  ): Promise<string> {
    const family = 'dsh' as const;
    const id = target?.id ?? path.basename(tmp);
    const key = { family, id };
    const baseUrl = readDshAccountMeta(tmp)?.baseUrl;
    const at = this.now();
    const value = {
      at, login: { status: 'loggedIn' as const, lastLoginAt: at }, authMode: method, email: contact,
      origin: baseUrl ? new URL(baseUrl).origin : null, ...(quota && { quota }),
    };
    let dir = tmp;
    if (target) {
      this.loginTarget(id, target, job);
      dir = target.dir;
      if (this.deps.resetAccount) {
        this.deps.resetAccount(id);
        this.loginTarget(id, target, job);
      }
      ensureDshHome(dir);
      const names = [DSH_CRED_FILE, DSH_ACCOUNT_META_FILE];
      await replaceAuthFiles(tmp, dir, names, names, () => {
        this.deps.resetAccount?.(id);
        this.loginTarget(id, target, job);
        const generation = target.generation + 1;
        this.db.write([
          (target.identityHash ?? null) === hash
            ? { op: 'invalidate', key }
            : { op: 'patch', key, patch: { identityHash: hash } },
          { op: 'observe', key, generation, value },
        ]);
      });
      await this.discardDir(tmp);
      this.probing.delete(id);
      this.lastTests.delete(id);
      this.lastRunRefresh.delete(id);
    } else {
      this.db.write([
        { op: 'add', family, account: { id, label, dir, createdAt: at, ...(hash && { identityHash: hash }) } },
        { op: 'observe', key, generation: 1, value },
        ...(!this.s.active ? [{ op: 'active' as const, family, id }] : []),
      ]);
    }
    this.cache.set(id, { generation: target ? target.generation + 1 : 1, valid: true, contact, quota, at: quota ? at : 0, ok: true, credKey: this.credKey(dir) });
    this.deps.onChanged?.();
    return id;
  }

  private startAccountLogin(target: LoginTarget | null, label: string): AccountLogin {
    const loginDir = this.allocDir();
    const verifier = b64url(crypto.randomBytes(32));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const oauthState = b64url(crypto.randomBytes(24));
    const state: AccountLogin = { loginId: newId(), status: 'starting', url: null, accountId: target?.id ?? null, error: null, method: 'account' };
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
        await this.finishLogin(job, e instanceof DshPlatformError && e.kind !== 'network' ? '登录失败' : '无法连接 DeepSeek 开放平台，请检查网络后重试');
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
    } catch {
      await this.finishLogin(job, '登录失败');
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
    try {
      await this.completeLogin(job, error, got);
    } finally {
      job.target?.use?.release();
    }
  }

  private async completeLogin(job: LoginJob, error: string | null, got?: { hash: string | null; contact: string | null }): Promise<void> {
    const st = job.state;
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
    if (this.duplicateOf(hash, job.target?.id ?? null)) return fail('这个账号已经添加过了');
    let id: string;
    try {
      id = await this.commitLogin(job.loginDir, job.target, job.label, hash, 'account', got?.contact ?? null, null, job);
    } catch (e) {
      return fail(e instanceof HttpError || e instanceof AuthFileRollbackError ? e.message : '更新登录凭据失败');
    }
    st.accountId = id;
    st.status = 'done';
    st.error = null;
    this.deps.onChanged?.();
  }

  private async discardDir(dir: string): Promise<void> {
    if (!dir) return;
    try {
      if (this.db.hasReservedDir(dir)) return;
      await safeRemoveAccountDir(dir, dshAccountsRoot());
    } catch { /* 留着也无害，下次启动超过 1 小时会被清理 */ }
  }

  /** 一次性连通性测试（disabled 允许，同账号并发去重；测完清理本次会话文件） */
  testAccount(id: string): Promise<AccountTestResult> {
    const a = this.find(id);
    if (!a) return Promise.reject(new HttpError(404, '账号不存在'));
    const blocked = this.deps.hostBlocked?.(id);
    if (blocked) return Promise.reject(new HttpError(409, blocked));
    const binPath = this.resolveFn();
    if (!binPath) return Promise.reject(new HttpError(503, '没有安装 DeepSeek Harness（dsh）'));
    const existing = this.testing.get(id);
    if (existing) return existing;

    const key = { family: 'dsh' as const, id };
    const row = this.db.get(key);
    if (this.disposed || !row || row.dir !== a.dir || this.isLoggingIn(id)) {
      return Promise.reject(new HttpError(409, '该账号暂不可用'));
    }
    const { generation } = row;
    const use = acquireAccountDiagnosticUse(this.db, key);
    if (!use || use.generation !== generation) {
      use?.release();
      return Promise.reject(new HttpError(409, '该账号暂不可用'));
    }
    const pending: Promise<void>[] = [];
    const p = (async () => {
      if (!this.isLoggedIn(a)) throw new HttpError(400, '该账号还没有登录');
      const ref: DshAccountRef = { id: a.id, dir: a.dir, label: a.label || this.cache.get(a.id)?.contact || undefined };
      return this.execTestAccount(binPath, ref, pending);
    })()
      .then((res) => {
        if (!this.disposed && this.db.get(key)?.generation === generation) {
          const lastTest = toLastTest(res, this.now());
          this.db.write([{ op: 'observe', key, generation, value: { at: lastTest.at, lastTest } }]);
          this.lastTests.set(id, lastTest);
          this.deps.onChanged?.();
        }
        return res;
      })
      .finally(() => {
        if (this.testing.get(id) === p) this.testing.delete(id);
        // 测试结果可以先返回，所有子进程关闭、会话补清结束后才归还目录。
        if (pending.length) void Promise.allSettled(pending).then(() => use.release());
        else use.release();
      });
    this.testing.set(id, p);
    return p;
  }

  private async execTestAccount(binPath: string, ref: DshAccountRef, pending: Promise<void>[]): Promise<AccountTestResult> {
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
      } catch {
        return {
          ok: false,
          model: '',
          ms: Math.max(0, this.now() - startMs),
          error: ac.signal.aborted
            ? `测试超时（${Math.round(this.testTimeoutMs / 1000)}s）`
            : '账号连通性测试失败',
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
    const pool = new AcpPool({
      flavor: testFlavor,
      spawn: new Proxy(spawn, {
        apply(start, _receiver, args: Parameters<typeof spawn>) {
          const child = start(...args);
          pending.push(new Promise<void>((done) => child.once('close', () => done())));
          return child;
        },
      }),
    });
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
    } catch {
      return {
        ok: false,
        model: actualModel || chosenModel,
        ms: Math.max(0, this.now() - startMs),
        error: ac.signal.aborted
          ? `测试超时（${Math.round(this.testTimeoutMs / 1000)}s）`
          : '账号连通性测试失败',
      };
    } finally {
      clearTimeout(timer);
      if (sid) pool.forgetSession(ref.id, sid);
      pool.dispose(true);
      if (sid && ref.dir) {
        const dir = ref.dir, s = sid;
        pending.push(new Promise<void>((done) => {
          const delays = [1000, 3000, 10000];
          let remaining = delays.length + 1;
          cleanupSessionSoon(() => {
            try {
              return cleanupDshSessionFile(dir, s);
            } finally {
              if (--remaining === 0) done();
            }
          }, delays);
        }));
      }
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
