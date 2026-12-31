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
import crypto from 'node:crypto';
import { SharedProbe } from './shared-probe.js';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AccountDedupeResult, AccountLastTest, AccountTestResult, DshAccountEntry, DshAccountList, DshLoginMethod, DshQuota } from '@cosyee/shared';
import { readDshVersion, resolveDsh } from '../delegate/dsh.js';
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
import { AuthFileRollbackError, lstat, replaceAuthFiles, cleanupEmptyAccountDirs } from './fs.js';
import { fault, vmStopped } from '../engine/contract.js';
import type { AccountPlace } from '@cosyee/shared';
import type { AccountRecord } from './database.js';
import type { AdapterInspection, AdapterLoginContext, AdapterLoginHandle, AdapterLoginOutcome } from './types.js';
import type { DshVmLogin } from './dsh-vm-login.js';
import { guestSessionRoot } from './guestSessions.js';
import type { GuestAccount } from '../vm/accountProtocol.js';
import { isolatedAccountsRoot, ownsVmDirectory } from './isolated.js';
import { commitStagedAccount, allocateStagingDir, cleanupStagingDirs, discardStagingDir, hasStagingMarker } from './loginStaging.js';
import {
  TEST_TIMEOUT_MS,
  cleanupDshSessionFile,
  toLastTest,
} from './reset-probe.js';
import { cleanLabel } from './label.js';

/** 平台授权链接 10 分钟有效，这里取同样的上限 */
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
  guest?: GuestAccount;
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

function observedQuota(row: AccountRecord): DshQuota | null {
  const quota = row.observation?.quota.value;
  return row.identityHash && row.observation?.login.status === 'loggedIn' && quota && 'wallets' in quota ? quota : null;
}

export type DshFetch = (url: string, init: RequestInit) => Promise<Response>;

interface StatusCache {
  generation: number;
  /** 探测结论：false = 服务端说凭据失效；null = 没法确认（自定义 Base URL） */
  valid: boolean | null;
  contact: string | null;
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
  adapter: { ctx: AdapterLoginContext; resolve(result: AdapterLoginOutcome): void; reject(error: Error): void };
  authorized: boolean;
  loginDir: string;
  target: LoginTarget | null;
  label: string;
  server: http.Server | null;
  authorizeId: string | null;
  verifier: string;
  abort: AbortController;
  finishing: boolean;
  cancelled: boolean;
}

export interface DshAccountsDeps {
  vmLogin?: DshVmLogin;
  guestQuota?(id: string, signal: AbortSignal): Promise<Record<string, unknown>>;
  vmRunning?(id: string): boolean;
  vmFetch?(id: string, url: string, init: RequestInit): Promise<Response>;
  store: StateStore;
  activeStagingDirs?(): ReadonlySet<string>;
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
  requestTimeoutMs?: number;
  /** 测试替换：执行一次性连通性测试 */
  runTest?: (o: { binPath: string; startVm?: boolean; account: DshAccountRef; signal: AbortSignal }) => Promise<AccountTestResult & { sessionId?: string }>;
  testTimeoutMs?: number;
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
  private quotaRunner?: import('./account-collector.js').QuotaRunner;
  bindQuotaRunner(run: import('./account-collector.js').QuotaRunner) { this.quotaRunner = run; }
  private readonly probing = new Map<string, { generation: number; credKey: string; result: Promise<boolean> }>();
  private readonly testing = new Map<string, SharedProbe<AccountTestResult>>();
  private readonly lastTests = new Map<string, AccountLastTest>();
  private readonly lastRunRefresh = new Map<string, { generation: number; at: number }>();
  private disposed = false;
  private readonly now: () => number;
  private readonly resolveFn: () => string | null;
  private readonly fetchFn: DshFetch;
  private readonly platform: string;
  private readonly api: string;
  private readonly requestTimeoutMs: number;
  private readonly testTimeoutMs: number;

  constructor(private readonly deps: DshAccountsDeps) {
    this.now = deps.now ?? Date.now;
    this.resolveFn = deps.resolveDsh ?? resolveDsh;
    this.fetchFn = deps.fetch ?? ((url, init) => fetch(url, init));
    this.platform = deps.platformOrigin ?? DSH_PLATFORM_ORIGIN;
    this.api = deps.apiOrigin ?? DSH_API_ORIGIN;
    this.requestTimeoutMs = deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.testTimeoutMs = deps.testTimeoutMs ?? TEST_TIMEOUT_MS;
  }

  private get db() {
    return this.deps.store.accountDb;
  }

  isLoggingIn(id: string): boolean {
    return this.pendingLogin?.id === id;
  }

  private projection?: { revision: number; list: StoredAccount[] };
  private get s() {
    const state = this.deps.store.state.dshAccounts, revision = this.db.revision;
    if (this.projection?.revision !== revision) {
      const list = [...state.list];
      for (const r of this.db.listFamily('dsh')) if (r.guest) list.push({ id: r.id, label: r.label,
        dir: guestSessionRoot(r.guest), createdAt: r.createdAt, identityHash: r.identityHash });
      this.projection = { revision, list };
    }
    return { active: state.active, list: this.projection.list };
  }

  private find(id: string): StoredAccount | undefined {
    return this.s.list.find((a) => a.id === id);
  }

  installed(): boolean {
    return this.resolveFn() !== null;
  }

  private place(id: string) {
    return this.db.placeOf({ family: 'dsh', id });
  }

  activeId(installed = this.installed()): string | null {
    const id = this.s.active;
    const host = installed || !this.s.list.some(a => this.place(a.id) === 'vm');
    const enabled = (key: string) => {
      const place = this.place(key);
      return (place === 'vm' || (host && place === 'host')) && !this.deps.store.isAccountDisabled('dsh', key);
    };
    if (id && this.find(id) && (enabled(id) || this.db.get({ family: 'dsh', id })?.directoryPlace)) return id;
    return this.s.list.find(a => enabled(a.id))?.id ?? null;
  }

  has(id: string): boolean {
    return !!this.find(id);
  }

  accountFor(id: string): DshAccountRef | null {
    const a = this.find(id);
    if (!a || !this.place(id)) return null;
    if (this.place(id) === 'vm') {
      const row = this.db.readable({ family: 'dsh', id });
      if (!row?.guest || row.observation?.login.status !== 'loggedIn') return null;
      return { id, dir: guestSessionRoot(row.guest), label: row.label, guest: row.guest };
    }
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
    return this.place(a.id) === 'host' ? readDshCredentials(a.dir) : null;
  }

  // 平台钱包要在重启后复核同一份凭据；仅比较证据，不用它判重。
  private evidence(dir: string, creds = readDshCredentials(dir), meta = readDshAccountMeta(dir)): string {
    if (!creds?.authMode) return '';
    return crypto.createHash('sha256')
      .update(JSON.stringify([creds.authMode, creds.authMode === 'account' ? creds.token : creds.apiKey,
        creds.deviceId, meta?.method, meta?.baseUrl])).digest('hex');
  }

  private credKey(dir: string, creds = readDshCredentials(dir), meta = readDshAccountMeta(dir)): string {
    const evidence = this.evidence(dir, creds, meta);
    const st = lstat(path.join(dir, DSH_CRED_FILE));
    const config = lstat(path.join(dir, DSH_ACCOUNT_META_FILE));
    return evidence && st ? `${st.mtimeMs}:${st.size}:${config?.mtimeMs ?? 0}:${evidence}` : '';
  }

  private walletCredential(key: string): string {
    return crypto.createHash('sha256').update(key).digest('hex');
  }

  /** 进程创建时捕获。短令牌变化只令旧进程失去回写资格，不改变账号身份。 */
  captureAccount(id: string): () => boolean {
    const key = { family: 'dsh' as const, id };
    const row = this.db.get(key);
    if (row?.place === 'vm') {
      const ready = !!row.guest && !row.disabled && !row.hiddenIdentity && !this.isLoggingIn(id) && !!this.accountFor(id);
      return () => {
        const current = this.db.readable(key);
        return ready && !this.disposed && !this.isLoggingIn(id) && current?.generation === row.generation && !current.disabled && !!current.guest;
      };
    }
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
    if (this.place(a.id) === 'vm') return !!this.accountFor(a.id);
    if (!this.creds(a)?.authMode) return false;
    if (this.currentCache(a)?.valid === false) return false;
    return true;
  }

  /** 本地只能确认登录方式，无法据此把旧余额归给当前身份。仅为空白观测补种。 */
  public async observeLocalLogin(id: string, generation: number, signal: AbortSignal): Promise<void> {
    if (id === 'default' || !ACCOUNT_ID_RE.test(id) || this.place(id) !== 'host') return;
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
    const installed = this.installed();
    const id = this.activeId(installed);
    if (!installed && (!id || this.place(id) !== 'vm')) return false;
    const a = id ? this.find(id) : undefined;
    return !!a && this.isLoggedIn(a);
  }

  init(): void {
    const id = this.activeId();
    if (id !== this.s.active) this.db.write([{ op: 'active', family: 'dsh', id }]);
    const activeLoginDirs = new Set(this.deps.activeStagingDirs?.());
    if (this.login) activeLoginDirs.add(pathKey(this.login.loginDir));
    cleanupStagingDirs({
      roots: [dshAccountsRoot(), isolatedAccountsRoot('dsh')],
      family: 'dsh',
      db: this.db,
      activeDirs: activeLoginDirs,
      isProtected: id => this.isDirProtected(id),
    });
    this.cleanupOrphanDirs();
  }

  isDirProtected(id: string): boolean {
    return this.runningCount(id) > 0 || !!this.deps.occupied?.(id);
  }

  private cleanupOrphanDirs(): void {
    cleanupEmptyAccountDirs(dshAccountsRoot(), this.now() - ORPHAN_MAX_AGE_MS, ACCOUNT_ID_RE, (name, full) => {
      const db = this.db;
      if (db.hasReservedId({ family: 'dsh', id: name }) || db.hasReservedDir(full)) return false;
      if (this.login && pathKey(this.login.loginDir) === pathKey(full)) return false;
      if (hasStagingMarker(full)) return false;
      return !lstat(path.join(full, DSH_CRED_FILE));
    });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.switching.then(fn);
    this.switching = run.then(() => {}, () => {});
    return run;
  }

  private walletState(dir: string, row?: AccountRecord) {
    const creds = readDshCredentials(dir);
    const meta = readDshAccountMeta(dir);
    const cached = row && this.cache.get(row.id);
    const digest = row?.observation?.walletCredential;
    const key = cached || digest ? this.credKey(dir, creds, meta) : '';
    const c = cached && cached.generation === row?.generation && key && cached.credKey === key ? cached : undefined;
    const loggedIn = !!creds?.authMode && c?.valid !== false;
    const matches = creds?.authMode === 'account' ? key && digest === this.walletCredential(key)
      : creds?.apiKey && !meta?.baseUrl && hashDshApiKey(creds.apiKey) === row?.identityHash;
    const quota = row && loggedIn && matches ? observedQuota(row) : null;
    return { creds, meta, c, loggedIn, quota };
  }

  walletVisible(row: AccountRecord, dir: string): boolean {
    if (row.place === 'vm') return !!row.guest && !row.api?.origin && !!observedQuota(row);
    return !!this.walletState(dir, row).quota;
  }

  private listState(a: StoredAccount, probe = false) {
    const row = this.db.get({ family: 'dsh', id: a.id });
    if (row?.place === 'vm') {
      const loggedIn = !!row.guest && row.observation?.login.status === 'loggedIn';
      const quota = loggedIn && !row.api?.origin ? observedQuota(row) : null;
      const checked = row.observation?.quota.checkedAt;
      if (probe && row.guest && !row.api?.origin && !row.disabled && this.deps.vmRunning?.(a.id) &&
          (!checked || this.now() - checked >= (quota ? QUOTA_TTL_MS : PROBE_FAIL_TTL_MS))) void this.triggerRefresh(a.id);
      return { creds: null, c: undefined, quota, loggedIn,
        meta: row.guest ? { method: 'apiKey' as const, baseUrl: row.api?.origin ?? null } : null };
    }
    const current = row?.dir === a.dir && row.removedAt === null && row.identityHash === a.identityHash;
    return this.walletState(a.dir, current ? row : undefined);
  }

  /** 委派跑完后余额变了：标记过期，下次列表 / 账本采集时重读 */
  noteRun(id: string): void {
    const c = this.cache.get(id);
    if (c) this.cache.set(id, { ...c, at: Math.min(c.at, this.now() - QUOTA_TTL_MS) });
  }

  /** 委派跑完一轮：余额标记过期；距上次轮末查询满 3 分钟才后台重读 */
  refreshAfterRun(id: string): void {
    if (!this.quotaRunner || !this.supportsSnapshotRefresh(id) || this.isLoggingIn(id)) return;
    const row = this.db.get({ family: 'dsh', id });
    if (!row || (!row.dir && !row.guest) || row.disabled || row.hiddenIdentity || row.removedAt !== null) return;
    this.noteRun(id);
    const now = this.now();
    const prev = this.lastRunRefresh.get(id);
    if (prev?.generation === row.generation && now - prev.at < RUN_REFRESH_GAP_MS) return;
    this.lastRunRefresh.set(id, { generation: row.generation, at: now });
    void this.scheduleRefresh(id, row.generation);
  }

  private partition(installed: boolean, opts: { probe?: boolean } = {}): { kept: DshAccountEntry[]; hiddenIds: string[] } {
    const active = this.activeId(installed);
    const rows = this.s.list.filter(a => installed || this.place(a.id) === 'vm').map((a, idx) => {
      const { creds, meta, c, loggedIn } = this.place(a.id) ? this.listState(a, opts.probe) : {
        creds: null, meta: null, c: undefined, loggedIn: this.db.get({ family: 'dsh', id: a.id })?.observation?.login.status === 'loggedIn',
      };
      if (opts.probe && creds?.authMode && this.shouldProbe(c, a.dir, creds)) void this.triggerRefresh(a.id);
      const authMode = creds?.authMode ?? meta?.method ?? null;
      return {
        idx,
        createdAt: a.createdAt,
        hash: authMode !== 'apiKey' && a.identityHash ? `${this.place(a.id)}:${a.identityHash}` : null,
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
    const installed = this.installed();
    if (opts.refresh && opts.probe !== false) {
      for (const a of this.s.list) {
        const c = this.cache.get(a.id);
        if (c) this.cache.set(a.id, { ...c, at: 0 });
      }
    }
    const { kept, hiddenIds } = this.partition(installed, { probe: opts.probe !== false });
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
      installed,
      list: kept,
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
    const place = this.place(id);
    return place === 'vm' || (place === 'host' && this.deps.hostBlocked?.(id) === undefined);
  }

  supportsSnapshotRefresh(id: string): boolean {
    return !this.disposed && this.networkReady(id) && !!this.find(id) && !this.deps.store.isAccountDisabled('dsh', id);
  }

  async triggerRefresh(id: string): Promise<void> {
    if (this.disposed || !ACCOUNT_ID_RE.test(id)) return;
    const row = this.db.get({ family: 'dsh', id });
    if (row && row.removedAt === null && !row.disabled) await this.scheduleRefresh(id, row.generation);
  }

  private scheduleRefresh(id: string, generation: number) {
    const run = (signal: AbortSignal) => this.refreshSnapshot(id, generation, signal);
    return this.quotaRunner?.(id, generation, false, run);
  }

  async refreshSnapshot(id: string, generation: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || !this.supportsSnapshotRefresh(id) || this.isLoggingIn(id)) return false;
    const key = { family: 'dsh' as const, id };
    const row = this.db.get(key);
    if (row?.place === 'vm') {
      if (!row.guest || row.api?.origin || row.generation !== generation || row.disabled || row.hiddenIdentity || row.removedAt !== null) return false;
      if (!this.deps.vmRunning?.(id)) throw new Error('虚拟机未运行');
      const at = this.now();
      const result = await this.deps.guestQuota?.(id, signal);
      const current = this.db.readable(key);
      if (!result || signal.aborted || this.disposed || !this.deps.vmRunning?.(id) || current?.generation !== generation || current.disabled || this.isLoggingIn(id)
        || current.guest?.generation !== row.guest.generation || (current.observation?.quota.checkedAt ?? -1) > at) return false;
      const quota = parseApiBalance(result.balance, at);
      if (!quota && result.loggedIn !== false) return false;
      this.db.write([{ op: 'observe', key, generation, value: { at, authMode: 'apiKey', login: { status: quota ? 'loggedIn' : 'invalid' },
        ...(quota ? { quota } : { quotaFailed: true }) } }]);
      this.deps.onChanged?.();
      return !!quota;
    }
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
      if (!current || current.generation !== generation || current.place !== row.place || current.disabled || current.removedAt !== null
        || current.hiddenIdentity || current.dir !== dir || current.identityHash !== row.identityHash) return false;
      const ok = res.kind === 'ok';
      const confirmed = ok ? apiHash ?? res.identityHash : null;
      if (confirmed && row.identityHash && confirmed !== row.identityHash) {
        if (current.observation?.walletCredential === this.walletCredential(credKey)) {
          this.db.write([{ op: 'observe', key, generation, value: { at, walletCredential: null } }], revision);
          this.cache.delete(id);
          this.deps.onChanged?.();
        }
        return false;
      }
      if ((current.observation?.login.checkedAt ?? -1) > at || (current.observation?.quota.checkedAt ?? -1) > at) return false;
      if (authMode !== 'apiKey' && confirmed && this.db.byIdentity('dsh', confirmed).some(a => a.id !== id && this.place(a.id) === row.place)) return false;
      if (ok && res.loggedIn && !confirmed) return false;
      // 平台未确认身份时不写新余额；已登记的客体账号仍记录失败时间。
      if (!ok && authMode === 'account') return false;
      const register = ok && res.loggedIn && !row.identityHash && !!confirmed;
      if (register && (this.inUse(id) || (current.observation?.lastTest?.at ?? -1) >= at
          || Object.values(current.observation?.profileAt ?? {}).some(t => t >= at))) return false;
      const nextGeneration = register ? generation + 1 : generation;
      const value = {
        at, authMode, origin: baseUrl ? new URL(baseUrl).origin : undefined,
        login: ok ? { status: res.loggedIn ? 'loggedIn' as const : 'invalid' as const } : undefined,
        email: ok ? res.contact ?? undefined : undefined,
        ...(ok && res.quota ? { quota: res.quota,
          walletCredential: authMode === 'account' ? this.walletCredential(credKey) : undefined } : { quotaFailed: quotaCapable }),
      };
      this.db.write([
        ...(register ? [{ op: 'patch' as const, key, patch: { identityHash: confirmed } }] : []),
        { op: 'observe', key, generation: nextGeneration, value },
      ], revision);
      const cached = this.cache.get(id);
      const prev = cached?.generation === nextGeneration && cached.credKey === credKey ? cached : undefined;
      const oldQuota = observedQuota(current);
      const next: StatusCache =
        res.kind === 'ok'
          ? {
              generation: nextGeneration,
              valid: res.loggedIn,
              contact: res.contact ?? prev?.contact ?? null,
              at: this.now(),
              ok: true,
              credKey,
            }
          : { generation: nextGeneration, valid: prev?.valid ?? null, contact: prev?.contact ?? null, at: this.now(), ok: false, credKey };
      this.cache.set(id, next);
      const saved = this.db.get(key);
      const quota = saved && observedQuota(saved);
      const changed =
        !prev ||
        prev.valid !== next.valid ||
        prev.contact !== next.contact ||
        JSON.stringify(oldQuota?.wallets ?? null) !== JSON.stringify(quota?.wallets ?? null) ||
        (oldQuota?.available ?? null) !== (quota?.available ?? null);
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
  private async requestJson(url: string, init: RequestInit, signal?: AbortSignal, vmId?: string): Promise<unknown> {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    let res: Response;
    try {
      const options: RequestInit = { ...init, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
      res = vmId === undefined ? await this.fetchFn(url, options) : await this.deps.vmFetch!(vmId, url, options);
    } catch (e) {
      if (vmId !== undefined && vmStopped(e)) throw e;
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
    } catch (e) {
      if (vmId !== undefined && vmStopped(e)) throw e;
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
  private async platformCall(pathname: string, init: { method: 'GET' | 'POST'; token?: string; body?: unknown }, signal?: AbortSignal, vmId?: string): Promise<unknown> {
    const headers: Record<string, string> = vmId !== undefined ? platformClientHeaders(null) : { ...this.clientHeaders() };
    if (init.token) headers['x-dsh-auth-token'] = init.token;
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    const raw = await this.requestJson(
      `${this.platform}${pathname}`,
      { method: init.method, headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) },
      signal, vmId,
    );
    const r = unwrapPlatform(raw);
    if (r.ok) return r.data;
    if (init.token && r.code === 40003) throw new DshPlatformError('unauthorized');
    throw new DshPlatformError('protocol', r.message ? `平台返回：${r.message.slice(0, 120)}` : undefined);
  }

  private async apiBalance(apiKey: string, signal?: AbortSignal, at = this.now(), vmId?: string): Promise<DshQuota | null> {
    const raw = await this.requestJson(`${this.api}/user/balance`, { method: 'GET', headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' } }, signal, vmId);
    return parseApiBalance(raw, at);
  }

  /** 探测一个账号目录：不调用模型 */
  async probeDir(dir: string, signal?: AbortSignal, at = this.now(), expectedKey?: string, vmId?: string): Promise<DshProbeResult> {
    if (vmId !== undefined || ownsVmDirectory('dsh', dir)) return { kind: 'error' };
    const creds = readDshCredentials(dir);
    const meta = readDshAccountMeta(dir);
    if (expectedKey && this.credKey(dir, creds, meta) !== expectedKey) return { kind: 'error' };
    if (!creds?.authMode) return { kind: 'ok', loggedIn: false, contact: null, quota: null, identityHash: null };
    try {
      if (creds.authMode === 'account' && creds.token) {
        const token = creds.token;
        const [profileRes, summaryRes] = await Promise.allSettled([
          this.platformCall('/auth-api/v0/users/current', { method: 'GET', token }, signal, vmId),
          this.platformCall('/api/v0/users/get_user_summary', { method: 'GET', token }, signal, vmId),
        ]);
        const profile = profileRes.status === 'fulfilled' ? parseAccountProfile(profileRes.value) : null;
        const identityHash = profile?.userId ? computeDshIdentityHash({ authMode: 'account', userId: profile.userId }) : null;
        const results = [profileRes, summaryRes];
        for (const r of results) {
          if (r.status === 'rejected' && vmStopped(r.reason)) throw r.reason;
        }
        if (results.some(r => r.status === 'rejected' && r.reason instanceof DshPlatformError && r.reason.kind === 'unauthorized')) {
          return { kind: 'ok', loggedIn: false, contact: null, quota: null, identityHash };
        }
        if (profileRes.status === 'rejected' && (vmId !== undefined || summaryRes.status === 'rejected')) return { kind: 'error' };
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
        const quota = await this.apiBalance(creds.apiKey, signal, at, vmId);
        return { kind: 'ok', loggedIn: true, contact: null, quota, identityHash: null };
      }
      return { kind: 'ok', loggedIn: false, contact: null, quota: null, identityHash: null };
    } catch (e) {
      if (vmStopped(e)) throw e;
      if (e instanceof DshPlatformError && e.kind === 'unauthorized') {
        return { kind: 'ok', loggedIn: false, contact: null, quota: null, identityHash: null };
      }
      return { kind: 'error' };
    }
  }

  // ───────────── 增删改 ─────────────

  clearActive(): Promise<void> {
    return this.serial(async () => {
      if (this.s.active === null) return;
      this.db.write([{ op: 'active', family: 'dsh', id: null }]);
      this.deps.onChanged?.();
    });
  }

  switchTo(id: string): Promise<void> {
    return this.serial(async () => {
      if (this.deps.store.isAccountDisabled('dsh', id)) throw new HttpError(400, '该账号已停用，先启用再切换');
      const a = this.find(id);
      if (!a) throw new HttpError(404, '账号不存在');
      const problem = this.db.directoryProblem({ family: 'dsh', id });
      if (problem) throw new HttpError(problem.code, problem.error);
      if (this.place(id) !== 'vm' && !fs.existsSync(a.dir)) throw new HttpError(410, '账号的数据目录不存在了，请移除后重新添加');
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
      const { hiddenIds } = this.partition(this.installed(), { probe: false });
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

  reloginProblem(id: string): string | null {
    const row = this.db.get({ family: 'dsh', id });
    if (id === 'default' || !row || row.removedAt !== null || row.hiddenIdentity) return '这个账号不支持重新登录';
    if (row.disabled) return '账号已停用，请先启用';
    if (row.place === 'vm') return null;
    if (!row.dir || !fs.statSync(row.dir, { throwIfNoEntry: false })?.isDirectory()) return '账号目录不存在，请重新添加';
    return this.deps.loginBlocked?.(id) ?? null;
  }

  async inspectAccountDir(dir: string, place: AccountPlace): Promise<AdapterInspection> {
    const creds = place === 'host' && !ownsVmDirectory('dsh', dir) ? readDshCredentials(dir) : null;
    if (!creds?.authMode) return { loggedIn: false, identityHash: null };
    if (creds.authMode === 'account') return { loggedIn: true, identityHash: null };
    const base = readDshAccountMeta(dir)?.baseUrl;
    return { loggedIn: !!creds.apiKey, identityHash: creds.apiKey ? hashDshApiKey(base ? `${creds.apiKey}@${base}` : creds.apiKey) : null };
  }

  private loginTarget(id: string, expected?: LoginTarget): LoginTarget {
    if (id === 'default' || !ACCOUNT_ID_RE.test(id)) throw new HttpError(404, '账号不存在');
    const key = { family: 'dsh' as const, id };
    try { assertAccountAvailable(this.db, key); }
    catch { throw new HttpError(409, '该账号正在清理'); }
    if (this.inUse(id, expected)) throw new HttpError(409, '该账号有任务正在执行');
    const row = this.db.get(key);
    if (!row?.dir || row.removedAt !== null || row.hiddenIdentity) throw new HttpError(404, '账号不存在');
    if (this.disposed || row.disabled || row.family !== key.family || row.id !== id ||
        (expected && (expected.id !== id || expected.generation !== row.generation || expected.dir !== row.dir))) {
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

  async beginAccountLogin(ctx: AdapterLoginContext): Promise<AdapterLoginHandle> {
    ctx.signal.throwIfAborted();
    if (this.disposed) throw new HttpError(503, '服务已关闭');
    if (ctx.route.place !== 'host' && ctx.route.place !== 'vm') throw new HttpError(409, '登录位置不可用');
    if (this.pendingLogin !== undefined) throw fault('CONFLICT', '已有一个登录正在进行，请完成或取消后再试', { retryable: true });
    if (ctx.method !== 'account' && ctx.method !== 'apiKey') throw new HttpError(400, 'method 只能是 account 或 apiKey');
    if (ctx.route.place === 'vm') throw new HttpError(409, '虚拟机不支持 DeepSeek 本机浏览器回调，请通过管理界面使用 API Key 登录');
    if (ctx.vmLogin || ownsVmDirectory('dsh', ctx.dir)) throw new HttpError(409, '登录位置与目录不符');
    else if (!this.resolveFn()) throw new HttpError(503, '没有安装 DeepSeek Harness（npm i -g @deepseek-ai/dsh）');
    if (ctx.mode === 'relogin') {
      const row = this.db.get({ family: 'dsh', id: ctx.accountId });
      if (row?.place !== ctx.route.place || row.dir !== ctx.dir) throw new HttpError(409, '账号位置已变化');
    }
    const problem = ctx.mode === 'relogin' && this.reloginProblem(ctx.accountId);
    if (problem) throw new HttpError(409, problem);
    const target = this.parseTarget(ctx.mode === 'relogin' ? ctx.accountId : undefined);
    const label = cleanLabel(ctx.label);
    const abort = new AbortController();
    let job: LoginJob | undefined;
    this.pendingLogin = target;
    const cancel = () => {
      if (abort.signal.aborted) return;
      abort.abort();
      if (job && !job.finishing) {
        job.cancelled = true;
        void this.finishLogin(job, '已取消');
      }
    };
    ctx.signal.addEventListener('abort', cancel, { once: true });
    const done = (async () => {
      if (ctx.method === 'apiKey') return this.apiKeyLogin(target, label, ctx.apiKey, ctx.baseUrl, ctx, abort.signal);
      return new Promise<AdapterLoginOutcome>((resolve, reject) => {
        job = this.startAccountLogin(target, label, { ctx, resolve, reject });
      });
    })().finally(() => {
      ctx.signal.removeEventListener('abort', cancel);
      this.pendingLogin = undefined;
      if (job && this.login === job) this.login = null;
      target?.use?.release();
      if (target) delete target.use;
    });
    return { done, cancel, cleanup: async () => { cancel(); await done.catch(() => {}); } };
  }

  private apiKeyLogin(target: LoginTarget | null, label: string, rawKey: unknown, rawBase: unknown, ctx: AdapterLoginContext, signal: AbortSignal): Promise<AdapterLoginOutcome> {
    if (typeof rawKey !== 'string' || !rawKey.trim()) throw new HttpError(400, '缺少 API Key');
    const apiKey = rawKey.trim();
    if (apiKey.length > API_KEY_MAX || /[\s\x00-\x1f\x7f]/.test(apiKey)) throw new HttpError(400, 'API Key 格式不对');
    if (rawBase !== undefined && rawBase !== null && typeof rawBase !== 'string') throw new HttpError(400, 'Base URL 不合法');
    const baseUrl = typeof rawBase === 'string' ? normalizeBaseUrl(rawBase) : null;
    if (baseUrl === undefined) throw new HttpError(400, 'Base URL 必须是 http(s) 地址，且不能带账号、查询参数');
    const hash = hashDshApiKey(baseUrl ? `${apiKey}@${baseUrl}` : apiKey);
    return this.serial(async () => {
      if (target) this.loginTarget(target.id, target);
      signal.throwIfAborted();
      let quota: DshQuota | null = null;
      if (!baseUrl) {
        try {
          quota = await this.apiBalance(apiKey, signal);
        } catch (e) {
          if (e instanceof DshPlatformError && e.kind === 'unauthorized') throw new HttpError(400, 'API Key 无效或已被删除');
          throw new HttpError(502, '无法连接 DeepSeek 验证 API Key，请检查网络后重试');
        }
      }
      if (this.disposed) throw new HttpError(503, '服务已关闭');
      signal.throwIfAborted();
      const tmp = !target ? ctx.dir : allocateStagingDir({ root: dshAccountsRoot(), family: 'dsh', db: this.db, mark: true, prepare: ensureDshHome }).dir;
      try {
        if (!target) ensureDshHome(tmp);
        fs.writeFileSync(path.join(tmp, DSH_CRED_FILE), renderApiKeyCredentials(apiKey), { mode: 0o600 });
        writeDshAccountMeta(tmp, { method: 'apiKey', baseUrl });
        return this.prepareLogin(tmp, target, label, hash, 'apiKey', null, quota, ctx);
      } catch (e) {
        if (target) await this.discardLogin(tmp);
        throw e instanceof HttpError ? e : new HttpError(500, e instanceof AuthFileRollbackError ? e.message : '保存 API Key 失败');
      }
    });
  }

  private discardLogin(dir: string) {
    return discardStagingDir({ dir, root: dshAccountsRoot(), family: 'dsh', db: () => this.db });
  }

  private prepareLogin(
    tmp: string, target: LoginTarget | null, label: string, hash: string | null, method: DshLoginMethod,
    contact: string | null, quota: DshQuota | null, ctx: AdapterLoginContext,
  ): AdapterLoginOutcome {
    const family = 'dsh' as const;
    const id = target?.id ?? path.basename(tmp);
    const key = { family, id };
    const baseUrl = readDshAccountMeta(tmp)?.baseUrl;
    const at = this.now();
    const value = {
      at, login: { status: 'loggedIn' as const, lastLoginAt: at }, authMode: method, email: contact,
      origin: baseUrl ? new URL(baseUrl).origin : null, ...(quota && { quota }),
    };
    const dir = target?.dir ?? tmp;
    const generation = target ? target.generation + 1 : 1;
    const result = {
      canCompareIdentity: method === 'account' && (!target || (readDshCredentials(target.dir)?.authMode
        ?? this.db.get({ family: 'dsh', id: target.id })?.observation?.authMode) !== 'apiKey'),
      dir, identityHash: hash, emailHint: contact?.includes('@') ? contact : null, label,
      sameIdentity: (id: string) => method !== 'apiKey' && !!hash && this.db.get({ family: 'dsh', id })?.identityHash === hash,
      afterCommit: () => {
        if (target) {
          this.probing.delete(id);
          this.lastTests.delete(id);
          this.lastRunRefresh.delete(id);
        }
        this.cache.set(id, { generation, valid: true, contact, at: quota ? at : 0, ok: true, credKey: this.credKey(dir) });
        this.deps.onChanged?.();
      },
    };
    if (!target) return {
      ...result,
      commitAccount: commit => {
        ctx.signal.throwIfAborted();
        const account = { id, label, dir, createdAt: at, ...(hash && { identityHash: hash }) };
        try {
          commitStagedAccount(this.db, { op: 'add', family, account }, [
            { op: 'observe', key, generation, value },
            ...(!this.s.active ? [{ op: 'active' as const, family, id }] : []),
          ], commit);
        } catch (e) {
          throw e instanceof HttpError ? e : new HttpError(500, '保存登录失败');
        }
      },
    };
    const guest = ctx.route.place === 'vm';
    const discard = () => { if (!guest) void this.discardLogin(tmp); };
    ctx.signal.addEventListener('abort', discard, { once: true });
    const check = () => {
      ctx.signal.throwIfAborted();
      this.loginTarget(id, target);
      if (this.db.get(key)?.place !== ctx.route.place || (guest && !ownsVmDirectory('dsh', dir))) {
        throw new HttpError(409, '账号位置已变化');
      }
    };
    return {
      ...result,
      swapCredentials: async commit => {
        ctx.signal.removeEventListener('abort', discard);
        try {
          // 句柄交付时已释放登录占用，异步换入期间重新独占目标，避免引擎读到半套凭据。
          if (this.pendingLogin !== undefined) throw new HttpError(409, '已有一个登录正在进行');
          target.use = acquireAccountUse(this.db, key) ?? undefined;
          if (!target.use) throw new HttpError(409, '该账号暂不可用');
          this.pendingLogin = target;
          check();
          this.deps.resetAccount?.(id);
          check();
          ensureDshHome(dir);
          const names = [DSH_CRED_FILE, DSH_ACCOUNT_META_FILE];
          await replaceAuthFiles(tmp, dir, names, names, commit);
        } finally {
          if (this.pendingLogin === target) this.pendingLogin = undefined;
          target.use?.release();
          delete target.use;
          if (!guest) await this.discardLogin(tmp);
        }
      },
      commitAccount: () => {
        this.deps.resetAccount?.(id);
        check();
        try {
          this.db.write([
            (target.identityHash ?? null) === hash
              ? { op: 'invalidate', key }
              : { op: 'patch', key, patch: { identityHash: hash } },
            { op: 'observe', key, generation, value },
          ]);
        } catch (e) {
          throw e instanceof HttpError ? e : new HttpError(500, '更新登录凭据失败');
        }
      },
    };
  }

  private startAccountLogin(target: LoginTarget | null, label: string, adapter: LoginJob['adapter']): LoginJob {
    const loginDir = !target ? adapter.ctx.dir : allocateStagingDir({ root: dshAccountsRoot(), family: 'dsh', db: this.db, mark: true, prepare: ensureDshHome }).dir;
    if (!target) ensureDshHome(loginDir);
    const verifier = b64url(crypto.randomBytes(32));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const oauthState = b64url(crypto.randomBytes(24));
    const job: LoginJob = {
      adapter, authorized: false,
      loginDir,
      target,
      label,
      server: null,
      authorizeId: null,
      verifier,
      abort: new AbortController(),
      finishing: false,
      cancelled: false,
    };
    this.login = job;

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
      if (callbackTaken || !job.authorizeId || job.finishing) {
        res.writeHead(410, { 'cache-control': 'no-store' }).end();
        return;
      }
      callbackTaken = true;
      void this.exchange(job, code, redirectUri).then(
        (completion) => {
          if (completion) res.writeHead(302, { location: completion, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end();
          else res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(resultPage(job.authorized));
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
          server.listen({ port: 0, host: '127.0.0.1', signal: job.abort.signal }, () => resolve());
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
        adapter.ctx.onWaiting({ authCode: 'none', url: authUrl, method: 'account' });
      } catch (e) {
        if (this.isTerminal(job)) return;
        await this.finishLogin(job, e instanceof DshPlatformError && e.kind !== 'network' ? '登录失败' : '无法连接 DeepSeek 开放平台，请检查网络后重试');
      }
    })();
    return job;
  }

  private isTerminal(job: LoginJob): boolean {
    return job.finishing;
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
        const profile = parseAccountProfile(await this.platformCall('/auth-api/v0/users/current', { method: 'GET', token }, job.abort.signal));
        if (profile) {
          contact = cleanText(profile.contact, CONTACT_MAX);
          hash = computeDshIdentityHash({ authMode: 'account', userId: profile.userId, contact: profile.contact });
        }
      } catch { /* 身份读不到不影响登录，后台探测再补 */ }
      await this.finishLogin(job, null, { hash, contact });
    } catch {
      await this.finishLogin(job, '登录失败');
    }
    return job.authorized ? completion : null;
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
    // 先停止接收新连接，给本次回调响应一点时间发完。
    server.close();
    setTimeout(() => {
      server.closeAllConnections?.();
    }, 1500).unref?.();
  }

  private async finishLogin(job: LoginJob, error: string | null, got?: { hash: string | null; contact: string | null }): Promise<void> {
    if (job.finishing) return;
    job.finishing = true;
    const fail = async (msg: string) => {
      job.abort.abort();
      this.cancelAuthorize(job);
      this.closeServer(job);
      if (job.target) await this.discardLogin(job.loginDir);
      job.adapter.reject(new Error(msg));
    };
    if (job.cancelled) return fail('已取消');
    if (error !== null) return fail(error);
    if (this.disposed) return fail('服务已关闭');
    this.closeServer(job);
    const creds = readDshCredentials(job.loginDir);
    if (creds?.authMode !== 'account') return fail('登录没有完成');
    const hash = got?.hash ?? null;
    try {
      const outcome = this.prepareLogin(job.loginDir, job.target, job.label, hash, 'account', got?.contact ?? null, null, job.adapter.ctx);
      job.authorized = true;
      job.adapter.resolve(outcome);
    } catch (e) {
      return fail(e instanceof HttpError || e instanceof AuthFileRollbackError ? e.message : '更新登录凭据失败');
    }
  }

  /** 一次性连通性测试（disabled 允许，同账号并发去重；测完清理本次会话文件） */
  testAccount(id: string, caller?: AbortSignal): Promise<AccountTestResult> {
    const a = this.find(id);
    if (!a) return Promise.reject(new HttpError(404, '账号不存在'));
    const place = this.place(id);
    const vm = place === 'vm';
    if (!place) return Promise.reject(new HttpError(409, '账号位置不可用'));
    if (vm && !this.db.readable({ family: 'dsh', id })?.guest) return Promise.reject(new HttpError(409, '请在管理界面重新登录虚拟机账号'));
    if (vm && !this.deps.vmRunning?.(id)) return Promise.reject(new HttpError(409, '虚拟机未运行'));
    const blocked = vm ? undefined : this.deps.hostBlocked?.(id);
    if (blocked) return Promise.reject(new HttpError(409, blocked));
    const binPath = vm ? '' : this.resolveFn();
    if (binPath === null) return Promise.reject(new HttpError(503, '没有安装 DeepSeek Harness（dsh）'));
    if (caller?.aborted) return Promise.reject(caller.reason);
    const existing = this.testing.get(id);
    if (existing) return existing.join(caller, () => this.testAccount(id, caller));
    const controller = caller && new AbortController();
    const signal = controller?.signal;

    const key = { family: 'dsh' as const, id };
    const row = this.db.get(key);
    if (this.disposed || !row || (!row.guest && row.dir !== a.dir) || this.isLoggingIn(id)) {
      return Promise.reject(new HttpError(409, '该账号暂不可用'));
    }
    const { generation } = row;
    const use = acquireAccountDiagnosticUse(this.db, key);
    if (!use || use.generation !== generation) {
      use?.release();
      return Promise.reject(new HttpError(409, '该账号暂不可用'));
    }
    const p = (async () => {
      if (!this.isLoggedIn(a)) throw new HttpError(400, '该账号还没有登录');
      const ref: DshAccountRef = { guest: row.guest, id: a.id, dir: a.dir, label: a.label || this.cache.get(a.id)?.contact || undefined };
      return this.execTestAccount(binPath, ref, vm, signal);
    })()
      .then((res) => {
        if (!this.disposed && this.db.get(key)?.generation === generation) {
          signal?.throwIfAborted();
          const lastTest = toLastTest(res, this.now());
          this.db.write([{ op: 'observe', key, generation, value: { at: lastTest.at, lastTest } }]);
          this.lastTests.set(id, lastTest);
          this.deps.onChanged?.();
        }
        return res;
      })
      .finally(() => {
        if (this.testing.get(id)?.work === p) this.testing.delete(id);
        use.release();
      });
    return SharedProbe.start(this.testing, id, p, controller, caller);
  }

  private async execTestAccount(binPath: string, ref: DshAccountRef, vm: boolean, signal?: AbortSignal): Promise<AccountTestResult> {
    const startMs = this.now();
    if (!this.deps.runTest) {
      return { ok: false, model: '', ms: Math.max(0, this.now() - startMs), error: '账号连通性测试不可用' };
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.testTimeoutMs);
    timer.unref?.();
    try {
      const res = await this.deps.runTest({ binPath, ...(vm && { startVm: false }), account: ref, signal: signal ? AbortSignal.any([ac.signal, signal]) : ac.signal });
      if (res.sessionId && ref.dir) cleanupDshSessionFile(ref.dir, res.sessionId);
      const { sessionId: _s, ...out } = res;
      if (ac.signal.aborted) {
        return {
          ok: false,
          model: out.model,
          ms: Math.max(0, this.now() - startMs),
          error: `测试超时（${Math.round(this.testTimeoutMs / 1000)}s）`,
        };
      }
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

  dispose(): void {
    this.disposed = true;
    if (this.login && !this.login.finishing) {
      this.login.cancelled = true;
      void this.finishLogin(this.login, '服务已关闭');
    }
  }
}
