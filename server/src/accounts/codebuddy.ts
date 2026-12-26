// CodeBuddy Code 多账号管理：只管在 Cosyee 里添加的账号，没有「本机默认账号」，绝不改本机 CodeBuddy 自己的登录。
// 每个账号一个独立目录（~/.cosyee/codebuddy-accounts/<id>），作为该账号的假 home（见 codebuddy-env.ts）。
// 添加方式：
// - browser：在全新的空目录里起 codebuddy --acp，initialize → authenticate {methodId:'internal'}，
//   CLI 用 _codebuddy.ai/authUrl 通知给出登录链接，authenticate 请求一直挂着直到网页登录完成。
//   注意：对已经登录的 home 调 authenticate 会先把它登出，所以只在空目录里调。
// - importLocal：把本机 CodeBuddy 的凭据文件复制进账号目录（只读本机文件，不改动它）。复制后两边共用同一个登录会话。
// 登录态：凭据文件在、没有 .logged-out 标记、有 accessToken 且 refresh 未过期（不起进程）；
// 昵称 / 账号类型从凭据文件读（只取 account.uid / nickname / type，绝不读出令牌、手机号），
// 后台再用 _codebuddy.ai/getUserInfo（不调用模型）确认登录有效、补企业名，仅持久化白名单观测。
// 判重：只存 account.uid 的 sha256 哈希。
import { formatSpawnCmd, recordChild } from '../childRegistry.js';
import { proxyPending, waitProxyReady, assertProxyReady } from '../proxy/runtime.js';
import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { SharedProbe } from './shared-probe.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AccountDedupeResult,
  AccountLastTest,
  AccountLogin,
  AccountTestResult,
  CodeBuddyAccountEntry,
  CodeBuddyCredits,
  CodeBuddyAccountList,
  CodeBuddyLoginMethod,
  CodeBuddyQuotaObserved,
} from '@cosyee/shared';
import { killTree, watchProxyChild } from '../cli/process.js';
import { isTesting } from '../engine/runtime/diagnostic.js';
import { withGatewayDomainEnv } from '../proxy/env.js';
import { codebuddySpawnSpec, resolveCodeBuddy } from '../delegate/codebuddy.js';
import type { CodeBuddyQuota } from '../engine/adapters/codebuddy/requestUsage.js';
import { codebuddyAccountsRoot, pathKey } from '../paths.js';
import { type Json, LineSplitter } from '../transcript.js';
import { ACCOUNT_ID_RE, HttpError, effectiveDefaultAccount, type StateStore, type StoredAccount } from '../workspaces.js';
import {
  CODEBUDDY_CRED_FILE,
  CODEBUDDY_LOGGED_OUT_MARKERS,
  codebuddyAccountEnv,
  credDirRel,
  credFileIn,
  ensureCodeBuddySettings,
  localCredFile,
} from './codebuddy-env.js';
import { currentModelQuota, loadQuotaFile, saveQuotaFile, scanTranscriptQuota } from './codebuddy-quota.js';
import type { AccountRecord } from './database.js';
import { accountUseCount, acquireAccountDiagnosticUse, acquireAccountUse, assertAccountAvailable, type AccountUseLease } from './account-purge.js';
import { AuthFileRollbackError, lstat, mkdirPrivate, replaceAuthFiles, cleanupEmptyAccountDirs } from './fs.js';
import { fault } from '../engine/contract.js';
import type { AccountPlace } from '@cosyee/shared';
import type { AdapterInspection, AdapterLoginContext, AdapterLoginHandle, AdapterLoginOutcome } from './types.js';
import { commitStagedAccount, allocateStagingDir, cleanupStagingDirs, discardStagingDir, hasStagingMarker } from './loginStaging.js';
import {
  TEST_TIMEOUT_MS,
  cleanupCodeBuddySessionFile,
  toLastTest,
} from './reset-probe.js';
import { cleanLabel } from './label.js';

/** CLI 自己的网页登录超时约 5 分钟，这里多留一点 */
const LOGIN_TIMEOUT_MS = 6 * 60_000;
const PROBE_TIMEOUT_MS = 20_000;
const PROBE_OK_TTL_MS = 30 * 60_000;
const PROBE_FAIL_TTL_MS = 60_000;
const ORPHAN_MAX_AGE_MS = 60 * 60_000;
/** 凭据文件只读这么大 */
const CRED_FILE_MAX = 256 * 1024;
const NICK_MAX = 60;
const REFERENCED_IDENTITY_ERROR = '该账号已被主账号引用，请使用原身份重新登录';
/** 每账号回填 transcript 额度的最小间隔 */
const QUOTA_SCAN_TTL_MS = 5 * 60_000;

export interface CodeBuddyAccountRef {
  id: string;
  generation?: number;
  dir: string | null;
  label?: string;
}

/** 从凭据文件读出的、可以放心使用的信息（绝不含令牌、手机号） */
export interface CodeBuddyCredInfo {
  /** 凭据有效（有 accessToken、没登出标记、refresh 没过期） */
  loggedIn: boolean;
  /** account.uid 的 sha256 */
  uidHash: string | null;
  nickname: string | null;
  /** account.type（personal / enterprise / …） */
  type: string | null;
}

const NONE: CodeBuddyCredInfo = { loggedIn: false, uidHash: null, nickname: null, type: null };

export function hashUid(uid: unknown): string | null {
  if (typeof uid !== 'string' || !uid.trim()) return null;
  return crypto.createHash('sha256').update(`codebuddy:${uid.trim()}`).digest('hex');
}

function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, max);
  return s || null;
}

/** UID 必须来自当前文件。原地覆盖可能保留大小、时间和文件号，不能靠 stat 命中旧身份。 */
export function readCredFile(file: string, now = Date.now()): CodeBuddyCredInfo {
  const st = lstat(file);
  if (!st?.isFile() || st.size > CRED_FILE_MAX) return NONE;
  try {
    const loggedOut = !!fs.lstatSync(path.join(path.dirname(file), `${CODEBUDDY_CRED_FILE}.logged-out`), { throwIfNoEntry: false });
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as Json;
    const acc = j?.account && typeof j.account === 'object' ? j.account : {};
    const auth = j?.auth && typeof j.auth === 'object' ? j.auth : {};
    const expired = typeof auth.refreshExpiresAt === 'number' && auth.refreshExpiresAt > 0 && auth.refreshExpiresAt <= now;
    return {
      loggedIn: typeof auth.accessToken === 'string' && auth.accessToken.length > 0 && !loggedOut && !expired,
      uidHash: hashUid(acc.uid),
      nickname: cleanText(acc.nickname, NICK_MAX),
      type: cleanText(acc.type, 30),
    };
  } catch { return NONE; }
}

/** 账号目录（假 home）里的凭据 */
export function readAccountCred(home: string, now = Date.now()): CodeBuddyCredInfo {
  return readCredFile(credFileIn(home), now);
}

/** 账号类型的显示名 */
export function planName(type: string | null, enterprise?: string | null): string | null {
  if (enterprise) return enterprise;
  if (!type) return null;
  if (type === 'personal') return '个人版';
  if (type === 'enterprise' || type === 'team') return '企业版';
  return type;
}

interface StatusCache {
  generation: number;
  /** getUserInfo 返回的企业名 */
  enterprise: string | null;
  nickname: string | null;
  /** 探测结论：false = 服务端说没登录（凭据失效） */
  valid: boolean | null;
  at: number;
  ok: boolean;
  /** 探测时凭据文件的指纹：文件变了（重新登录 / CLI 刷新令牌）就作废 valid */
  credKey: string;
}

export type CodeBuddyProbeResult =
  | { kind: 'ok'; loggedIn: boolean; nickname: string | null; enterprise: string | null; uidHash: string | null }
  | { kind: 'error' };

interface LoginTarget {
  adapter?: boolean;
  use?: AccountUseLease;
  originalUidHash?: string | null;
  id: string;
  dir: string;
  generation: number;
  identityHash?: string;
}

interface LoginJob {
  closed?: Promise<void>;
  adapter?: { ctx: AdapterLoginContext; resolve(result: AdapterLoginOutcome): void; reject(error: Error): void };
  state: AccountLogin;
  method: CodeBuddyLoginMethod;
  proc: ChildProcess | null;
  loginDir: string;
  target: LoginTarget | null;
  label: string;
  timer: ReturnType<typeof setTimeout> | null;
  finishing: boolean;
  cancelled: boolean;
}

export interface CodeBuddyAccountsDeps {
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
  /** 积分余额快照（签到服务缓存）；没有为 null */
  creditsOf?: (accountId: string) => CodeBuddyCredits | null;
  /** 后台节流刷新积分余额；有更新返回 true。失败自己吞掉 */
  refreshCredits?: (accountId: string) => Promise<boolean>;
  /** 测试替换 */
  resolveCodeBuddy?: () => string | null;
  /** 测试替换：起 codebuddy --acp（登录 / 探测共用） */
  spawnAcp?: (binPath: string, env: NodeJS.ProcessEnv, cwd: string) => ChildProcess;
  /** 测试替换：本机凭据文件路径 */
  localCredFile?: () => string;
  /** 额度观测持久化文件（只存 accountId→[{model, percent, resetAt, at}]）；不给就不落盘 */
  quotaFile?: string;
  now?: () => number;
  loginTimeoutMs?: number;
  probeTimeoutMs?: number;
  /** 测试替换：执行一次性连通性测试 */
  runTest?: (o: { binPath: string; account: CodeBuddyAccountRef; signal: AbortSignal }) => Promise<AccountTestResult & { sessionId?: string }>;
  testTimeoutMs?: number;
}

function newId(): string {
  return crypto.randomBytes(5).toString('hex');
}

function killProc(proc: ChildProcess): void {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  if (proc.pid) {
    killTree(proc.pid);
    return;
  }
  try {
    proc.kill();
  } catch { /* 已退出 */ }
}

/** 构造 CodeBuddy 登录/探测 ACP 进程的启动环境（遵循网关域名规则） */
export function codebuddyAcpSpawnEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return withGatewayDomainEnv({ ...env });
}

function defaultSpawnAcp(binPath: string, env: NodeJS.ProcessEnv, cwd: string): ChildProcess {
  const spec = codebuddySpawnSpec(binPath, ['--acp']);
  assertProxyReady();
  const proc = spawn(spec.command, spec.args, {
    cwd,
    env: codebuddyAcpSpawnEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: spec.verbatim,
  });
  if (proc.pid) recordChild(proc.pid, 'acp', formatSpawnCmd(spec.command, spec.args), { backend: 'codebuddy', direct: false });
  watchProxyChild(proc);
  return proc;
}

/** 最小 JSON-RPC 客户端（登录 / 探测进程用） */
class MiniRpc {
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  private readonly splitter = new LineSplitter();
  closed = false;
  onNotify: ((method: string, params: Json) => void) | null = null;

  constructor(readonly proc: ChildProcess) {
    proc.stdin?.on('error', () => {});
    proc.stdout?.on('data', (d: Buffer | string) => {
      for (const line of this.splitter.push(d)) this.onLine(line);
    });
    proc.stderr?.on('data', () => {});
    const gone = () => this.close(new Error('进程已退出'));
    proc.on('error', gone);
    proc.on('close', gone);
  }

  private onLine(line: string): void {
    let m: Json;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (!m || typeof m !== 'object') return;
    const hasId = m.id !== undefined && m.id !== null;
    if (typeof m.method === 'string') {
      if (hasId) {
        // agent → client 的请求一律不支持（登录 / 探测用不到权限、提问）
        this.write({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
      } else {
        try {
          this.onNotify?.(m.method, m.params ?? {});
        } catch { /* ignore */ }
      }
      return;
    }
    if (!hasId) return;
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    if (m.error) p.reject(new Error(typeof m.error?.message === 'string' ? m.error.message : 'error'));
    else p.resolve(m.result ?? {});
  }

  private write(msg: Json): void {
    try {
      this.proc.stdin?.write(JSON.stringify(msg) + '\n');
    } catch { /* 由 close 处理 */ }
  }

  request(method: string, params: Json): Promise<Json> {
    if (this.closed) return Promise.reject(new Error('进程已退出'));
    const id = ++this.seq;
    return new Promise<Json>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  close(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
}

const INIT_PARAMS: Json = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: 'cosyee', version: '1' },
};

/** 登录链接只认 https 且是腾讯 / CodeBuddy 的域名 */
export function cleanAuthUrl(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:') return null;
    if (!/(^|\.)(tencent\.com|codebuddy\.(cn|ai)|qq\.com|cloud\.tencent\.com)$/i.test(u.hostname)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export class CodeBuddyAccounts {
  private login: LoginJob | null = null;
  private pendingLogin?: LoginTarget | null;
  private switching: Promise<void> = Promise.resolve();
  private readonly cache = new Map<string, StatusCache>();
  private readonly probing = new Map<string, { generation: number; credKey: string; result: Promise<boolean> }>();
  private readonly testing = new Map<string, SharedProbe<AccountTestResult>>();
  private readonly lastTests = new Map<string, AccountLastTest>();
  private readonly activeProbes = new Set<ChildProcess>();
  private readonly quota: Map<string, Map<string, CodeBuddyQuotaObserved>> = new Map();
  private readonly quotaScanAt = new Map<string, number>();
  private readonly quotaScanning = new Set<string>();
  private disposed = false;
  private readonly now: () => number;
  private readonly resolveFn: () => string | null;
  private readonly localFile: () => string;
  private readonly loginTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly testTimeoutMs: number;

  constructor(private readonly deps: CodeBuddyAccountsDeps) {
    this.now = deps.now ?? Date.now;
    this.resolveFn = deps.resolveCodeBuddy ?? resolveCodeBuddy;
    this.localFile = deps.localCredFile ?? localCredFile;
    this.loginTimeoutMs = deps.loginTimeoutMs ?? LOGIN_TIMEOUT_MS;
    this.probeTimeoutMs = deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    this.testTimeoutMs = deps.testTimeoutMs ?? TEST_TIMEOUT_MS;
    if (deps.quotaFile) this.quota = loadQuotaFile(deps.quotaFile, this.now());
  }

  private get db() {
    return this.deps.store.accountDb;
  }

  isLoggingIn(id: string): boolean {
    return this.pendingLogin?.id === id || (this.login?.target?.id === id && this.busy());
  }

  private get s() {
    return this.deps.store.state.codebuddyAccounts;
  }

  private find(id: string): StoredAccount | undefined {
    return this.s.list.find((a) => a.id === id);
  }

  installed(): boolean {
    return this.resolveFn() !== null;
  }

  activeId(): string | null {
    const id = this.s.active;
    const enabled = (key: string) => this.deps.store.accountDb.placeOf({ family: 'codebuddy', id: key }) === 'host' && !this.deps.store.isAccountDisabled('codebuddy', key);
    if (id && this.find(id) && enabled(id)) return id;
    return this.s.list.find(a => enabled(a.id))?.id ?? null;
  }

  has(id: string): boolean {
    return !!this.find(id);
  }

  accountFor(id: string): CodeBuddyAccountRef | null {
    if (!ACCOUNT_ID_RE.test(id)) return null;
    const row = this.db.get({ family: 'codebuddy', id });
    if (!row?.dir || (row.disabled && !isTesting('codebuddy', id)) || row.removedAt !== null || row.hiddenIdentity) return null;
    const cred = readAccountCred(row.dir, this.now());
    const expected = this.expectedIdentity(row);
    // 手动测试放行停用账号时，启动前检查看不到它没登录，在这里补上
    if (row.disabled && !cred.loggedIn) return null;
    if (!cred.uidHash || (expected && expected !== cred.uidHash) || this.isLoggingIn(id)) return null;
    if (!row.identityHash) this.legacySources.set(id, { generation: row.generation, hash: cred.uidHash });
    return { id, generation: row.generation, dir: row.dir, label: row.label || cred.nickname || undefined };
  }

  activeAccount(): CodeBuddyAccountRef | null {
    const id = this.activeId();
    return id ? this.accountFor(id) : null;
  }

  private cred(a: StoredAccount): CodeBuddyCredInfo {
    return readAccountCred(a.dir, this.now());
  }

  private credKey(dir: string): string {
    const st = lstat(credFileIn(dir));
    return st ? `${st.dev}:${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}` : '';
  }

  /** 登录态：凭据有效，且探测没说失效（探测结论只对探测时的那份凭据有效） */
  private isLoggedIn(a: StoredAccount): boolean {
    const row = this.db.get({ family: 'codebuddy', id: a.id });
    const cred = this.cred(a);
    if (!row || !cred.loggedIn) return false;
    const expected = this.expectedIdentity(row);
    if (expected && expected !== cred.uidHash) return false;
    const c = this.cache.get(a.id);
    if (c?.generation === row.generation && c.valid === false && c.credKey === this.credKey(a.dir)) return false;
    return true;
  }

  // v1 缺少持久化哈希时，在同一代次内固定第一次核实的来源，不保留原始 UID。
  private readonly legacySources = new Map<string, { generation: number; hash: string }>();

  private expectedIdentity(row: AccountRecord): string | undefined {
    const prior = this.legacySources.get(row.id);
    return row.identityHash ?? (prior?.generation === row.generation ? prior.hash : undefined);
  }

  private matchesIdentity(row: AccountRecord, cred = row.dir ? readAccountCred(row.dir, this.now()) : NONE): boolean {
    if (!row.dir || row.disabled || row.hiddenIdentity || row.removedAt !== null || this.isLoggingIn(row.id)
        || !cred.uidHash || !cred.loggedIn) return false;
    const expected = this.expectedIdentity(row);
    if (expected) return expected === cred.uidHash;
    // v1 的首次可靠证据只用于本进程核对，不能证明历史额度归属。
    this.legacySources.set(row.id, { generation: row.generation, hash: cred.uidHash });
    return true;
  }

  verifySource(id: string, uid?: string): boolean {
    if (this.disposed || id === 'default' || !ACCOUNT_ID_RE.test(id) || this.isLoggingIn(id) || !this.networkReady(id)) return false;
    const key = { family: 'codebuddy' as const, id };
    try {
      assertAccountAvailable(this.db, key);
      const row = this.db.get(key);
      if (!row?.dir || row.removedAt !== null || row.disabled || row.hiddenIdentity) return false;
      // refresh 过期时仍可核对 UID。是否重试认证由网关决定。
      const file = credFileIn(row.dir);
      if (fs.lstatSync(file + '.logged-out', { throwIfNoEntry: false })) return false;
      const hash = readCredFile(file, this.now()).uidHash;
      if (!hash || (uid !== undefined && hashUid(uid) !== hash)) return false;
      if (row.identityHash) return row.identityHash === hash;
      const prior = this.legacySources.get(id);
      if (prior?.generation === row.generation) return prior.hash === hash;
      this.legacySources.set(id, { generation: row.generation, hash });
      return true;
    } catch { return false; }
  }

  /** 用本地 UID 核对已有身份，读取失败不能当作退出。 */
  public async observeLocalLogin(id: string, generation: number, signal: AbortSignal): Promise<void> {
    if (id === 'default' || !ACCOUNT_ID_RE.test(id)) return;
    const key = { family: 'codebuddy' as const, id };
    const at = this.now();
    const current = () => {
      if (this.disposed || signal.aborted || this.isLoggingIn(id)) return;
      const row = this.db.get(key);
      if (row?.generation === generation && row.removedAt === null && !row.disabled && !row.hiddenIdentity
          && (row.observation?.login.checkedAt ?? -1) < at) return row;
    };
    const initial = current();
    const dir = initial?.dir;
    if (!initial || !dir) return;
    const use = acquireAccountUse(this.db, key, 'collection');
    if (!use) return;
    try {
      const home = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (home && !home.isDirectory()) return;
      let status: 'loggedIn' | 'loggedOut' | 'invalid' = 'loggedOut';
      let hash: string | null = null;
      let parent = dir;
      for (const part of credDirRel().split(path.sep)) {
        parent = path.join(parent, part);
        const st = fs.lstatSync(parent, { throwIfNoEntry: false });
        if (!st) break;
        if (!st.isDirectory()) return;
      }
      const file = credFileIn(dir);
      const initialKey = this.credKey(dir);
      const marker = fs.lstatSync(file + '.logged-out', { throwIfNoEntry: false });
      if (marker && !marker.isFile()) return;
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (st && !marker) {
        if (!st.isFile()) return;
        const cred = readCredFile(file, at);
        if (!cred.loggedIn) return;
        hash = cred.uidHash;
        status = 'loggedIn';
      }
      const latestHome = await fs.promises.lstat(dir).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
        return null;
      });
      if ((latestHome && !latestHome.isDirectory()) || home?.ino !== latestHome?.ino) return;
      const revision = this.db.revision;
      const row = current();
      if (row?.dir !== dir) return;
      if (initialKey !== this.credKey(dir) || row.identityHash !== initial.identityHash
          || !!marker !== !!fs.lstatSync(file + '.logged-out', { throwIfNoEntry: false })) return;
      if (status === 'loggedIn') {
        const latest = readCredFile(file, this.now());
        if (!latest.loggedIn || latest.uidHash !== hash) return;
      }
      const old = row.observation;
      const expected = this.expectedIdentity(row);
      if (hash && !row.identityHash && expected && expected !== hash && !this.db.hasCodeBuddyReference(id)) return;
      if (!hash || hash === row.identityHash) {
        const cache = this.cache.get(id);
        if (status === 'loggedIn' && cache?.generation === generation && cache.valid === false && cache.credKey === this.credKey(dir)) return;
        if (old?.login.checkedAt != null || (!hash && status === 'loggedIn' && (old || expected))) return;
        this.db.write([{ op: 'observe', key, generation, value: { at, login: { status } } }], revision);
        return;
      }
      if (this.inUse(id) || Math.max(old?.quota.checkedAt ?? -1, old?.credits?.checkedAt ?? -1,
          old?.lastTest?.at ?? -1, ...Object.values(old?.profileAt ?? {})) >= at) return;
      const blocked = expected && expected !== hash && this.db.hasCodeBuddyReference(id);
      if (blocked) {
        // 主账号仍绑定原身份。仅作废旧观测，绝不把外部换入的 UID 登记为这个源。
        if (old?.login.status === 'invalid' && !old.quota.value && !old.credits?.value) return;
        status = 'invalid';
      }
      this.db.write([
        blocked ? { op: 'invalidate', key } : { op: 'patch', key, patch: { identityHash: hash } },
        { op: 'observe', key, generation: generation + 1, value: { at, login: { status } } },
      ], revision);
      if (blocked && !row.identityHash) this.legacySources.set(id, { generation: generation + 1, hash: expected });
      else this.legacySources.delete(id);
      this.cache.delete(id);
      this.lastTests.delete(id);
      this.quotaScanAt.delete(id);
      if (this.quota.delete(id)) this.persistQuota();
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
    if (id !== this.s.active) this.db.write([{ op: 'active', family: 'codebuddy', id }]);
    const activeLoginDirs = new Set(this.deps.activeStagingDirs?.());
    if (this.login) activeLoginDirs.add(pathKey(this.login.loginDir));
    cleanupStagingDirs({
      roots: [codebuddyAccountsRoot()],
      family: 'codebuddy',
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
    cleanupEmptyAccountDirs(codebuddyAccountsRoot(), this.now() - ORPHAN_MAX_AGE_MS, ACCOUNT_ID_RE, (name, full) => {
      const db = this.db;
      if (db.hasReservedId({ family: 'codebuddy', id: name }) || db.hasReservedDir(full)) return false;
      if (this.login && pathKey(this.login.loginDir) === pathKey(full)) return false;
      if (hasStagingMarker(full)) return false;
      return !lstat(credFileIn(full));
    });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.switching.then(fn);
    this.switching = run.then(() => {}, () => {});
    return run;
  }

  private identityHashOf(a: StoredAccount): string | null {
    return a.identityHash ?? this.cred(a).uidHash;
  }

  /** 本机 CodeBuddy 的登录（只读） */
  private localInfo(): CodeBuddyCredInfo {
    try {
      return readCredFile(this.localFile(), this.now());
    } catch {
      return NONE;
    }
  }

  private quotaOf(row: AccountRecord): CodeBuddyQuotaObserved[] {
    return row.identityHash ? currentModelQuota(row.observation?.quota.value, this.now()) : [];
  }

  // 文件只是兼容输出。只持久化 SQL 已接纳的本代样本，旧文件不参与合并。
  private syncQuota(row: AccountRecord): boolean {
    const current = this.db.get({ family: 'codebuddy', id: row.id });
    if (!current || current.generation !== row.generation || !this.matchesIdentity(current)) return false;
    const before = this.quotaOf(row);
    const after = this.quotaOf(current);
    if (!after.length) return false;
    this.quota.set(row.id, new Map(after.map(q => [q.model, q])));
    const changed = after.some(q => !before.some(p => p.model === q.model && p.percent === q.percent && p.resetAt === q.resetAt));
    if (changed) this.persistQuota();
    return changed;
  }

  private persistQuota(): void {
    if (this.deps.quotaFile) saveQuotaFile(this.deps.quotaFile, this.quota, this.now());
  }

  /** 委派用量帧里观测到额度百分比（由引擎 host observeQuota 调进来） */
  noteQuota(id: string, q: CodeBuddyQuota, generation?: number): void {
    if (this.disposed || !ACCOUNT_ID_RE.test(id)) return;
    const key = { family: 'codebuddy' as const, id };
    const row = this.db.get(key);
    if (!row?.identityHash || row.disabled || row.removedAt !== null || row.hiddenIdentity || this.isLoggingIn(id)
        || (generation !== undefined && generation !== row.generation) || !this.matchesIdentity(row)) return;
    const at = this.now();
    const item = { model: q.model, percent: q.percent, resetAt: q.resetAt, at };
    this.db.write([{ op: 'observe', key, generation: row.generation, value: { at, quota: [item] } }]);
    if (this.syncQuota(row)) this.deps.onChanged?.();
  }

  /** 后台从 CLI transcript 回填各模型最新额度（每账号节流，不阻塞 list）；返回是否有新数据并入 */
  async backfillQuota(id: string): Promise<boolean> {
    const a = this.find(id);
    if (!a || this.disposed || this.quotaScanning.has(id)) return false;
    const t = this.now();
    const last = this.quotaScanAt.get(id);
    if (last !== undefined && t - last < QUOTA_SCAN_TTL_MS) return false;
    const key = { family: 'codebuddy' as const, id };
    const row = this.db.get(key);
    if (!row?.identityHash || row.dir !== a.dir || !this.matchesIdentity(row)) return false;
    const use = acquireAccountUse(this.db, key, 'collection');
    if (!use) return false;
    this.quotaScanAt.set(id, t);
    this.quotaScanning.add(id);
    try {
      // transcript 不带 UID。换代后，不能重新导入这次身份核对之前的额度。
      const since = row.generation > 1 ? row.observation?.login.checkedAt : 0;
      if (since == null) return false;
      const found = (await scanTranscriptQuota(a.dir, t)).filter(q => q.at >= since && q.at <= t);
      if (this.disposed || !found.length || this.isLoggingIn(id)) return false;
      const current = this.db.get(key);
      if (!current || current.disabled || current.removedAt !== null || current.generation !== row.generation
          || current.dir !== row.dir || current.identityHash !== row.identityHash || !this.matchesIdentity(current)) return false;
      this.db.write([{ op: 'observe', key, generation: row.generation, value: { at: t, quota: found } }]);
      return this.syncQuota(row);
    } catch {
      return false;
    } finally {
      this.quotaScanning.delete(id);
      use.release();
    }
  }

  /** 积分保留独立采样时间。未核实的旧源不能借一次登录探测刷新历史余额。 */
  private sampledCredits(row: AccountRecord, started: number): CodeBuddyCredits | undefined {
    if (!row.identityHash) return;
    const sample = this.deps.creditsOf?.(row.id);
    if (!sample || sample.at > this.now() || sample.at <= (row.observation?.credits?.checkedAt ?? -1)
        || (row.generation > 1 && sample.at < (row.observation?.login.checkedAt ?? started))) return;
    return sample;
  }

  /** 列表请求时后台刷新积分余额（服务端节流，不阻塞响应；刷新到新值就推一次变更） */
  private refreshCreditsInBackground(id: string): void {
    const fn = this.deps.refreshCredits;
    if (!fn || this.disposed || this.isLoggingIn(id)) return;
    const key = { family: 'codebuddy' as const, id };
    const row = this.db.get(key);
    if (!row?.identityHash || !this.matchesIdentity(row)) return;
    const started = this.now();
    const use = acquireAccountUse(this.db, key, 'collection');
    if (!use) return;
    void (async () => {
      const changed = await fn(id);
      if (this.disposed || this.isLoggingIn(id)) return;
      const current = this.db.get(key);
      if (!current || current.disabled || current.removedAt !== null || current.generation !== row.generation
          || (current.observation?.credits?.checkedAt ?? -1) > started || !this.matchesIdentity(current)) return;
      const credits = this.sampledCredits(current, started);
      if (!credits) return;
      const latest = this.db.get(key);
      if (latest?.generation !== row.generation || latest.dir !== row.dir || latest.identityHash !== row.identityHash
          || !this.matchesIdentity(latest)) return;
      this.db.write([{ op: 'observe', key, generation: row.generation, value: { at: credits.at, credits } }]);
      if (changed) this.deps.onChanged?.();
    })().catch(() => {}).finally(() => use.release());
  }

  private partition(opts: { probe?: boolean } = {}): { kept: CodeBuddyAccountEntry[]; hiddenIds: string[] } {
    const active = this.activeId();
    const rows = this.s.list.map((a, idx) => {
      const row = this.db.get({ family: 'codebuddy', id: a.id });
      const local = this.cred(a);
      const trusted = row && row.dir === a.dir && this.matchesIdentity(row, local);
      const cred = trusted ? local : NONE;
      const cached = this.cache.get(a.id);
      const c = trusted && cached?.generation === row.generation && cached.credKey === this.credKey(a.dir) ? cached : undefined;
      if (opts.probe && cred.loggedIn && this.shouldProbe(c, a.dir)) void this.triggerRefresh(a.id);
      return {
        idx,
        createdAt: a.createdAt,
        hash: (row && this.expectedIdentity(row)) ?? cred.uidHash,
        entry: {
          id: a.id,
          label: a.label,
          plan: planName(cred.type, c?.enterprise ?? null),
          loggedIn: cred.loggedIn && c?.valid !== false,
          active: a.id === active,
          isDefault: false,
          running: this.deps.running?.(a.id) ?? 0,
          nickname: cred.nickname ?? c?.nickname ?? null,
          source: a.source ?? null,
          quota: trusted ? this.quotaOf(row) : [],
          ...(trusted && row.identityHash && row.observation?.credits?.value
            ? { credits: row.observation.credits.value } : {}),
        } satisfies CodeBuddyAccountEntry,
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

  private lastImport?: CodeBuddyAccountList['localImport'];

  /** 初始化和账号变化时采样；快照读取不能扫描凭据文件。 */
  cachedImportStatus() {
    return this.lastImport ?? this.localImportStatus();
  }

  localImportStatus() {
    const local = this.localInfo();
    return this.lastImport = {
      available: local.loggedIn,
      nickname: local.loggedIn ? local.nickname : null,
      added: !!local.uidHash && this.s.list.some((a) => this.identityHashOf(a) === local.uidHash),
    };
  }

  list(opts: { refresh?: boolean; probe?: boolean } = {}): CodeBuddyAccountList {
    const localImport = this.localImportStatus();
    if (!this.installed()) return { installed: false, list: [], login: null, localImport };
    if (opts.refresh && opts.probe !== false) {
      for (const a of this.s.list) {
        const c = this.cache.get(a.id);
        if (c && this.now() - c.at >= PROBE_FAIL_TTL_MS) this.cache.set(a.id, { ...c, at: 0 });
      }
    }
    const { kept, hiddenIds } = this.partition({ probe: opts.probe !== false });
    for (const e of kept) {
      if (opts.probe !== false && e.loggedIn) {
        this.refreshCreditsInBackground(e.id);
        void this.backfillQuota(e.id).then((changed) => {
          if (changed && !this.disposed) this.deps.onChanged?.();
        });
      }
    }
    for (const e of kept) if (this.deps.store.isAccountDisabled('codebuddy', e.id)) e.disabled = true;
    for (const e of kept) e.showInQuota = this.deps.store.isShownInQuota('codebuddy', e.id);
    for (const e of kept) {
      const mr = this.deps.store.getAccountMaxRunsOverride('codebuddy', e.id);
      if (mr !== undefined) e.maxRuns = mr;
    }
    const defId = effectiveDefaultAccount(this.deps.store.state.delegateDefaultAccounts.codebuddy, kept);
    for (const e of kept) {
      if (e.id === defId) e.delegateDefault = true;
      const lt = this.lastTests.get(e.id);
      if (lt) e.lastTest = { ...lt };
    }
    return {
      installed: true,
      list: kept,
      login: this.login ? { ...this.login.state } : null,
      localImport,
      ...(hiddenIds.length > 0 ? { duplicates: hiddenIds.length } : {}),
    };
  }

  /** 只读枚举去重后的账号（不触发 CLI 探测、不依赖 CLI 是否已安装），供签到服务等消费 */
  listRaw(): Array<{ id: string; dir: string; label: string; nickname: string | null }> {
    const { kept } = this.partition({ probe: false });
    const out: Array<{ id: string; dir: string; label: string; nickname: string | null }> = [];
    for (const e of kept) {
      const a = this.find(e.id);
      if (a) out.push({ id: a.id, dir: a.dir, label: a.label, nickname: e.nickname ?? null });
    }
    return out;
  }

  private shouldProbe(c: StatusCache | undefined, dir: string): boolean {
    if (!c) return true;
    if (c.credKey !== this.credKey(dir)) return true;
    const ttl = c.ok ? PROBE_OK_TTL_MS : PROBE_FAIL_TTL_MS;
    return this.now() - c.at >= ttl;
  }

  private networkReady(id: string): boolean {
    return this.deps.hostBlocked?.(id) === undefined;
  }

  supportsSnapshotRefresh(id: string): boolean {
    return !this.disposed && this.networkReady(id) && !!this.find(id) && this.installed() && !this.deps.store.isAccountDisabled('codebuddy', id);
  }

  async triggerRefresh(id: string): Promise<void> {
    if (this.disposed || !ACCOUNT_ID_RE.test(id)) return;
    const row = this.db.get({ family: 'codebuddy', id });
    if (row && row.removedAt === null && !row.disabled) await this.refreshSnapshot(id, row.generation, new AbortController().signal);
  }

  async refreshSnapshot(id: string, generation: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || !this.supportsSnapshotRefresh(id) || this.isLoggingIn(id)) return false;
    const key = { family: 'codebuddy' as const, id };
    const row = this.db.get(key);
    if (!row?.dir || row.generation !== generation) return false;
    const dir = row.dir;
    const credKey = this.credKey(dir);
    const cred = readAccountCred(dir, this.now());
    if (!this.matchesIdentity(row, cred)) {
      if (row.disabled || row.hiddenIdentity || row.removedAt !== null || cred.loggedIn
          || (cred.uidHash && this.expectedIdentity(row) && cred.uidHash !== this.expectedIdentity(row))) return false;
      // 文件确实缺失或有明确登出标记时，只更新登录状态。过期、解析失败和读异常均保留原值。
      try {
        const file = credFileIn(dir);
        const marker = fs.lstatSync(file + '.logged-out', { throwIfNoEntry: false });
        if (marker ? !marker.isFile() : fs.lstatSync(file, { throwIfNoEntry: false })) return false;
        assertAccountAvailable(this.db, key);
        const at = this.now();
        if ((row.observation?.login.checkedAt ?? -1) > at) return false;
        this.db.write([{ op: 'observe', key, generation, value: { at, login: { status: 'loggedOut' } } }]);
        return true;
      } catch { return false; }
    }
    const existing = this.probing.get(id);
    if (existing?.generation === generation) return existing.credKey === credKey ? existing.result : false;
    const at = this.now();
    const use = acquireAccountUse(this.db, key, 'collection');
    if (!use) return false;
    let closed: Promise<void> | undefined;
    const result = (async () => {
      const res = await this.probeDir(dir, signal, (done) => { closed = done; });
      if (this.disposed || signal.aborted || this.isLoggingIn(id) || credKey !== this.credKey(dir)) return false;
      const revision = this.db.revision;
      const current = this.db.get(key);
      if (!current || current.generation !== generation || current.dir !== dir || current.identityHash !== row.identityHash
        || !this.matchesIdentity(current) || (res.kind === 'ok' && res.loggedIn && res.uidHash !== cred.uidHash)
        || (current.observation?.login.checkedAt ?? -1) > at) return false;
      const register = !row.identityHash && res.kind === 'ok' && res.loggedIn && !!res.uidHash;
      const nextGeneration = register ? generation + 1 : generation;
      if (res.kind === 'ok') {
        if (!row.identityHash && (!register || this.inUse(id)
            || Math.max(current.observation?.quota.checkedAt ?? -1, current.observation?.credits?.checkedAt ?? -1,
              current.observation?.lastTest?.at ?? -1, ...Object.values(current.observation?.profileAt ?? {})) >= at)) return false;
        const credits = res.loggedIn ? this.sampledCredits(current, at) : undefined;
        if (signal.aborted || this.disposed || !this.matchesIdentity(current) || credKey !== this.credKey(dir)) return false;
        this.db.write([
          ...(register ? [{ op: 'patch' as const, key, patch: { identityHash: cred.uidHash } }] : []),
          { op: 'observe', key, generation: nextGeneration, value: {
            at, login: { status: res.loggedIn ? 'loggedIn' : 'invalid' },
            nickname: res.nickname ?? cred.nickname ?? undefined,
            plan: planName(cred.type, res.enterprise) ?? undefined,
          } },
          ...(credits ? [{ op: 'observe' as const, key, generation, value: { at: credits.at, credits } }] : []),
        ], revision);
      }
      const cached = this.cache.get(id);
      const prev = cached?.generation === nextGeneration && cached.credKey === credKey ? cached : undefined;
      const next: StatusCache =
        res.kind === 'ok'
          ? { generation: nextGeneration, enterprise: res.enterprise, nickname: res.nickname, valid: res.loggedIn, at: this.now(), ok: true, credKey }
          : { generation: nextGeneration, enterprise: prev?.enterprise ?? null, nickname: prev?.nickname ?? null, valid: prev?.valid ?? null, at: this.now(), ok: false, credKey };
      this.cache.set(id, next);
      const changed = !prev || prev.valid !== next.valid || prev.enterprise !== next.enterprise || prev.nickname !== next.nickname;
      if (changed) this.deps.onChanged?.();
      return res.kind === 'ok';
    })().catch(() => false).finally(() => {
      if (this.probing.get(id)?.result === result) this.probing.delete(id);
      // 超时/取消可以先返回，进程关闭前目录仍被占用。
      if (closed) void closed.then(() => use.release());
      else use.release();
    });
    this.probing.set(id, { generation, credKey, result });
    return result;
  }

  /** 起一次性 codebuddy --acp：initialize → _codebuddy.ai/getUserInfo（不调用模型、不建会话），读完就结束进程 */
  async probeDir(dir: string, signal?: AbortSignal, onSpawn?: (closed: Promise<void>) => void): Promise<CodeBuddyProbeResult> {
    if (proxyPending()) await waitProxyReady({ signal });
    if (signal?.aborted || this.disposed) return { kind: 'error' };
    const bin = this.resolveFn();
    if (!bin) return Promise.resolve({ kind: 'error' });
    ensureCodeBuddySettings(dir);
    let proc: ChildProcess;
    try {
      proc = (this.deps.spawnAcp ?? defaultSpawnAcp)(bin, codebuddyAccountEnv(dir), os.tmpdir());
    } catch {
      return Promise.resolve({ kind: 'error' });
    }
    this.activeProbes.add(proc);
    const closed = new Promise<void>((resolve) => proc.once('close', () => {
      this.activeProbes.delete(proc);
      resolve();
    }));
    onSpawn?.(closed);
    const rpc = new MiniRpc(proc);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => rpc.close(new Error('cancelled'));
    signal?.addEventListener('abort', abort, { once: true });
    const work = (async (): Promise<CodeBuddyProbeResult> => {
      await rpc.request('initialize', INIT_PARAMS);
      const r = await rpc.request('_codebuddy.ai/getUserInfo', {});
      const u = r?.userInfo && typeof r.userInfo === 'object' ? r.userInfo : null;
      if (!u || (typeof u.userId !== 'string' && typeof u.userNickname !== 'string')) {
        return { kind: 'ok', loggedIn: false, nickname: null, enterprise: null, uidHash: null };
      }
      return {
        kind: 'ok',
        loggedIn: true,
        nickname: cleanText(u.userNickname, NICK_MAX) ?? cleanText(u.userName, NICK_MAX),
        enterprise: cleanText(u.enterpriseName, 60),
        uidHash: hashUid(u.userId),
      };
    })();
    const timeout = new Promise<CodeBuddyProbeResult>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'error' }), this.probeTimeoutMs);
      timer.unref?.();
    });
    return Promise.race([work.catch((): CodeBuddyProbeResult => ({ kind: 'error' })), timeout]).finally(() => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      rpc.close(new Error('done'));
      killProc(proc);
    });
  }

  clearActive(): Promise<void> {
    return this.serial(async () => {
      if (this.s.active === null) return;
      this.db.write([{ op: 'active', family: 'codebuddy', id: null }]);
      this.deps.onChanged?.();
    });
  }

  switchTo(id: string): Promise<void> {
    return this.serial(async () => {
      if (this.deps.store.isAccountDisabled('codebuddy', id)) throw new HttpError(400, '该账号已停用，先启用再切换');
      const a = this.find(id);
      if (!a) throw new HttpError(404, '账号不存在');
      if (!fs.existsSync(a.dir)) throw new HttpError(410, '账号的数据目录不存在了，请移除后重新添加');
      if (!this.cred(a).loggedIn) throw new HttpError(400, '该账号还没有登录');
      if (id === this.activeId() && this.s.active === id) return;
      this.db.write([{ op: 'active', family: 'codebuddy', id }]);
      this.deps.onChanged?.();
    });
  }

  setLabel(id: string, label: unknown): void {
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    this.db.write([{ op: 'patch', key: { family: 'codebuddy', id }, patch: { label: cleanLabel(label) } }]);
    this.deps.onChanged?.();
  }

  /** 某账号正在执行的委派任务数 */
  runningCount(id: string): number {
    return this.deps.running?.(id) ?? 0;
  }

  private inUse(id: string, target?: LoginTarget): boolean {
    return this.testing.has(id) || this.runningCount(id) > 0 || !!this.deps.occupied?.(id)
      || accountUseCount(this.db, { family: 'codebuddy', id }, 'operation') > (target?.use ? 1 : 0);
  }

  private removeOne(id: string): void {
    if (id === 'default') throw new HttpError(409, '不能移除本机账号');
    if (!this.find(id)) throw new HttpError(404, '账号不存在');
    if (this.isLoggingIn(id)) throw new HttpError(409, '该账号正在登录');
    if (this.inUse(id)) throw new HttpError(409, '该账号有任务正在执行，请等它们结束后再移除');
    if (this.db.hasCodeBuddyReference(id)) throw new HttpError(409, '该账号仍被主账号引用，无法移除');
    if (this.deps.stopAccount && !this.deps.stopAccount(id)) throw new HttpError(409, '该账号还有委派任务正在执行');
    const family = 'codebuddy' as const;
    const next = this.s.active === id
      ? this.s.list.find((a) => a.id !== id && !this.deps.store.isAccountDisabled(family, a.id) && this.isLoggedIn(a))
      : undefined;
    const at = this.now();
    if (this.isLoggingIn(id) || this.inUse(id)) throw new HttpError(409, '该账号正在使用');
    if (this.db.hasCodeBuddyReference(id)) throw new HttpError(409, '该账号仍被主账号引用，无法移除');
    this.db.write([
      { op: 'remove', key: { family, id }, at },
      ...(next ? [{ op: 'active' as const, family, id: next.id }] : []),
    ]);
    this.cache.delete(id);
    this.probing.delete(id);
    this.quota.delete(id);
    this.quotaScanAt.delete(id);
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

  reloginProblem(id: string): string | null {
    const row = this.db.get({ family: 'codebuddy', id });
    if (id === 'default' || !row || row.removedAt !== null || row.hiddenIdentity) return '这个账号不支持重新登录';
    if (row.place === 'vm') return 'CodeBuddy 账号只能在本机登录';
    if (!row.dir || !fs.statSync(row.dir, { throwIfNoEntry: false })?.isDirectory()) return '账号目录不存在，请重新添加';
    return null;
  }

  async inspectAccountDir(dir: string, place: AccountPlace): Promise<AdapterInspection> {
    if (place !== 'host') return { loggedIn: false, identityHash: null };
    const info = readAccountCred(dir, this.now());
    return { loggedIn: info.loggedIn, identityHash: info.uidHash };
  }

  private loginTarget(id: string, expected?: LoginTarget, job?: LoginJob): LoginTarget {
    if (id === 'default' || !ACCOUNT_ID_RE.test(id)) throw new HttpError(404, '账号不存在');
    const key = { family: 'codebuddy' as const, id };
    try { assertAccountAvailable(this.db, key); }
    catch { throw new HttpError(409, '该账号正在清理'); }
    if (this.inUse(id, expected)) throw new HttpError(409, '该账号有任务正在执行');
    const row = this.db.get(key);
    if (!row?.dir || row.removedAt !== null || row.hiddenIdentity) throw new HttpError(404, '账号不存在');
    if (this.disposed || row.disabled || row.family !== key.family || row.id !== id ||
        (expected && (expected.id !== id || expected.generation !== row.generation || expected.dir !== row.dir)) ||
        (job && (this.login !== job || job.cancelled || job.target !== expected)) ||
        (expected && !expected.adapter && !job && this.pendingLogin !== expected)) {
      throw new HttpError(409, '账号状态已变化，请重新登录');
    }
    if (expected) return expected;
    return { id, dir: row.dir, generation: row.generation, identityHash: row.identityHash };
  }

  private parseTarget(accountId: unknown): LoginTarget | null {
    if (accountId === undefined || accountId === null) return null;
    if (typeof accountId !== 'string') throw new HttpError(400, 'accountId 不合法');
    const target = this.loginTarget(accountId);
    // 旧库可能未登记哈希，凭据过期也保留 UID。换入后绝不能从新文件反推旧身份。
    const prior = this.legacySources.get(accountId);
    target.originalUidHash = target.identityHash ?? (prior?.generation === target.generation
      ? prior.hash : readAccountCred(target.dir, this.now()).uidHash);
    const use = acquireAccountUse(this.db, { family: 'codebuddy', id: accountId });
    if (!use) throw new HttpError(409, '该账号暂不可用');
    target.use = use;
    return target;
  }

  async beginAccountLogin(ctx: AdapterLoginContext): Promise<AdapterLoginHandle> {
    ctx.signal.throwIfAborted();
    if (this.pendingLogin !== undefined || this.busy()) throw fault('CONFLICT', '已有一个登录正在进行，请完成或取消后再试', { retryable: true });
    if (ctx.method !== 'browser' && ctx.method !== 'importLocal') throw new HttpError(400, 'method 只能是 browser 或 importLocal');
    const bin = this.resolveFn();
    if (!bin) throw new HttpError(503, '没有安装 CodeBuddy Code（npm i -g @tencent-ai/codebuddy-code）');
    const problem = ctx.mode === 'relogin' && this.reloginProblem(ctx.accountId);
    if (problem) throw new HttpError(409, problem);
    const target = this.parseTarget(ctx.mode === 'relogin' ? ctx.accountId : undefined);
    if (target) target.adapter = true;
    const label = cleanLabel(ctx.label);
    this.pendingLogin = target;
    const abort = new AbortController();
    let job: LoginJob | undefined;
    const cancel = () => {
      if (abort.signal.aborted) return;
      abort.abort();
      // authenticate 已返回但进程尚未 close 时，仍须阻止交付重登凭据。
      if (job && this.login === job) {
        job.cancelled = true;
        void this.finishLogin(job, null, '已取消');
      }
    };
    ctx.signal.addEventListener('abort', cancel, { once: true });
    const done = (async () => {
      if (ctx.method === 'browser' && proxyPending()) await waitProxyReady({ signal: abort.signal });
      if (abort.signal.aborted || this.disposed) throw new Error('已取消');
      if (target) this.loginTarget(target.id, target);
      if (ctx.method === 'importLocal') return this.prepareImport(target, label, ctx);
      return new Promise<AdapterLoginOutcome>((resolve, reject) => {
        job = this.startBrowserLogin(bin, target, label, { ctx, resolve, reject });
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

  /** 添加账号（不传 accountId）或给已有账号重新登录 */
  startLogin(opts: { method?: unknown; label?: unknown; accountId?: unknown }): AccountLogin | Promise<AccountLogin> {
    const method: CodeBuddyLoginMethod = opts.method === 'importLocal' ? 'importLocal' : 'browser';
    if (opts.method !== undefined && opts.method !== 'browser' && opts.method !== 'importLocal') {
      throw new HttpError(400, 'method 只能是 browser 或 importLocal');
    }
    const bin = this.resolveFn();
    if (!bin) throw new HttpError(503, '没有安装 CodeBuddy Code（npm i -g @tencent-ai/codebuddy-code）');
    if (this.pendingLogin !== undefined || this.busy()) throw new HttpError(409, '已有一个登录正在进行');
    const label = cleanLabel(opts.label);
    const blocked = typeof opts.accountId === 'string' ? this.deps.loginBlocked?.(opts.accountId) : undefined;
    if (blocked) throw new HttpError(409, blocked);
    const target = this.parseTarget(opts.accountId);
    if (method === 'importLocal') {
      this.pendingLogin = target;
      return this.importLocal(target, label).finally(() => {
        this.pendingLogin = undefined;
        target?.use?.release();
      });
    }
    if (proxyPending()) {
      this.pendingLogin = target;
      return waitProxyReady().then(() => {
        if (this.disposed) throw new HttpError(503, '服务已关闭');
        if (target) this.loginTarget(target.id, target);
        return { ...this.startBrowserLogin(bin, target, label).state };
      }).catch((e) => {
        target?.use?.release();
        throw e;
      }).finally(() => { this.pendingLogin = undefined; });
    }
    try {
      return { ...this.startBrowserLogin(bin, target, label).state };
    } catch (e) {
      target?.use?.release();
      throw e;
    }
  }

  private prepareLogin(tmp: string, label: string, source: CodeBuddyLoginMethod, info: CodeBuddyCredInfo, target: LoginTarget | null, ctx?: AdapterLoginContext, job?: LoginJob): AdapterLoginOutcome {
    const dir = target?.dir ?? tmp;
    const family = 'codebuddy' as const;
    const id = target?.id ?? path.basename(dir);
    const key = { family, id };
    const at = this.now();
    const value = {
      at, login: { status: 'loggedIn' as const, lastLoginAt: at },
      nickname: info.nickname, plan: planName(info.type, null),
    };
    const result = { dir, label, identityHash: info.uidHash, canCompareIdentity: true, previousIdentityHash: target?.originalUidHash,
      sameIdentity: (id: string) => !!info.uidHash && this.db.get({ family: 'codebuddy', id })?.identityHash === info.uidHash };
    if (!target) return {
      ...result,
      commitAccount: commit => {
        ctx?.signal.throwIfAborted();
        const account = { id, label: commit.label, dir, source, createdAt: at, ...(info.uidHash && { identityHash: info.uidHash }) };
        commitStagedAccount(this.db, { op: 'add', family, account }, [
          { op: 'observe', key, generation: 1, value },
          ...(!this.s.active ? [{ op: 'active' as const, family, id }] : []),
        ], ctx ? commit : undefined);
      },
      afterCommit: () => this.deps.onChanged?.(),
    };
    const a = target;
    const check = () => {
      ctx?.signal.throwIfAborted();
      this.loginTarget(a.id, a, ctx ? undefined : job);
      if (this.db.hasCodeBuddyReference(a.id) && (!a.originalUidHash || a.originalUidHash !== info.uidHash)) {
        throw new HttpError(409, REFERENCED_IDENTITY_ERROR);
      }
      if (!ctx && info.uidHash && this.db.byIdentity('codebuddy', info.uidHash).some((other) => other.id !== a.id)) {
        throw new HttpError(409, '这个账号已经添加过了');
      }
    };
    const discard = () => { void this.discardLogin(tmp); };
    ctx?.signal.addEventListener('abort', discard, { once: true });
    return {
      ...result,
      swapCredentials: async commit => {
        ctx?.signal.removeEventListener('abort', discard);
        try {
          check();
          this.deps.resetAccount?.(id);
          check();
          await replaceAuthFiles(path.join(tmp, credDirRel()), path.join(dir, credDirRel()), [CODEBUDDY_CRED_FILE], CODEBUDDY_CRED_FILE, commit, CODEBUDDY_LOGGED_OUT_MARKERS);
        } finally { await this.discardLogin(tmp); }
      },
      commitAccount: () => {
        this.deps.resetAccount?.(id);
        check();
        const installed = readAccountCred(dir, this.now());
        if (!installed.loggedIn || installed.uidHash !== info.uidHash) throw new HttpError(409, '登录凭据已变化，请重新登录');
        this.db.write([
          { op: 'patch', key, patch: { identityHash: info.uidHash, source } },
          ...((target.identityHash ?? null) === info.uidHash ? [{ op: 'invalidate' as const, key }] : []),
          { op: 'observe', key, generation: target.generation + 1, value },
        ]);
      },
      afterCommit: () => {
        this.probing.delete(id);
        this.cache.delete(id);
        this.lastTests.delete(id);
        this.quotaScanAt.delete(id);
        if (this.quota.delete(id)) this.persistQuota();
        this.deps.onChanged?.();
      },
    };
  }

  private discardLogin(dir: string) {
    return discardStagingDir({ dir, root: codebuddyAccountsRoot(), family: 'codebuddy', db: () => this.db });
  }

  private async commitLegacy(outcome: AdapterLoginOutcome): Promise<string> {
    const id = path.basename(outcome.dir);
    const commit = () => { outcome.commitAccount({ id, dir: outcome.dir, place: 'host', label: outcome.label ?? '', identityHash: outcome.identityHash, replaces: [] }); };
    if (outcome.swapCredentials) await outcome.swapCredentials(commit);
    else commit();
    return id;
  }

  /** 复制本机登录：立即完成（成功 / 失败都直接返回终态） */
  private importLocal(target: LoginTarget | null, label: string): Promise<AccountLogin> {
    return this.serial(async () => {
      if (target) this.loginTarget(target.id, target);
      const outcome = this.prepareImport(target, label);
      const state: AccountLogin = { loginId: newId(), status: 'done', url: null, accountId: target?.id ?? null, error: null };
      try {
        state.accountId = target?.id ?? path.basename(outcome.dir);
        await this.commitLegacy(outcome);
      } catch (e) {
        if (!target) await this.discardLogin(outcome.dir);
        if (e instanceof HttpError && e.status === 409) throw e;
        throw new HttpError(500, e instanceof AuthFileRollbackError ? e.message : target ? '复制本机登录失败' : '保存账号信息失败');
      }
      this.login = { state, method: 'importLocal', proc: null, loginDir: target ? '' : outcome.dir, target, label, timer: null, finishing: false, cancelled: false };
      outcome.afterCommit?.();
      return { ...state };
    });
  }

  private prepareImport(target: LoginTarget | null, label: string, ctx?: AdapterLoginContext): AdapterLoginOutcome {
    const src = this.localFile();
    const info = readCredFile(src, this.now());
    if (!info.loggedIn) throw new HttpError(400, '本机 CodeBuddy 没有登录，或者登录已失效');
    if (!ctx && info.uidHash && this.db.byIdentity('codebuddy', info.uidHash).some(a => a.id !== target?.id)) throw new HttpError(409, '这个账号已经添加过了');
    const st = lstat(src);
    if (!st || st.isSymbolicLink() || !st.isFile()) throw new HttpError(400, '本机 CodeBuddy 的凭据文件不可读');
    const dir = ctx && !target ? ctx.dir : allocateStagingDir({ root: codebuddyAccountsRoot(), family: 'codebuddy', db: this.db, mark: !!ctx }).dir;
    try {
      const credDir = path.join(dir, credDirRel());
      mkdirPrivate(credDir);
      const file = path.join(credDir, CODEBUDDY_CRED_FILE);
      fs.copyFileSync(src, file);
      try { fs.chmodSync(file, 0o600); } catch { /* Windows 忽略 */ }
      if (!target) ensureCodeBuddySettings(dir);
      const copied = readAccountCred(dir, this.now());
      if (!copied.loggedIn || copied.uidHash !== info.uidHash) throw new HttpError(409, '登录凭据已变化，请重新登录');
      return this.prepareLogin(dir, label, 'importLocal', copied, target, ctx);
    } catch (e) {
      if (!ctx || target) void this.discardLogin(dir);
      throw e instanceof HttpError ? e : new HttpError(500, '复制本机登录失败');
    }
  }

  /** 网页登录：在全新的空目录里起 codebuddy --acp 调 authenticate，拿到登录链接后等用户在浏览器里完成 */
  private startBrowserLogin(bin: string, target: LoginTarget | null, label: string, adapter?: LoginJob['adapter']): LoginJob {
    // 重新登录也先登录到新的空目录（authenticate 对已登录的目录会先登出），成功后只替换凭据文件
    const loginDir = adapter && !target ? adapter.ctx.dir : allocateStagingDir({ root: codebuddyAccountsRoot(), family: 'codebuddy', db: this.db, mark: !!adapter }).dir;
    const state: AccountLogin = { loginId: newId(), status: 'starting', url: null, accountId: target?.id ?? null, error: null };
    const job: LoginJob = { adapter, state, method: 'browser', proc: null, loginDir, target, label, timer: null, finishing: false, cancelled: false };
    let proc: ChildProcess;
    try {
      ensureCodeBuddySettings(loginDir);
      proc = (this.deps.spawnAcp ?? defaultSpawnAcp)(bin, codebuddyAccountEnv(loginDir), os.tmpdir());
    } catch {
      if (!adapter || target) void this.discardLogin(loginDir);
      throw new HttpError(500, '无法启动 CodeBuddy');
    }
    job.proc = proc;
    job.closed = new Promise(resolve => proc.once('close', () => resolve()));
    this.login = job;
    const rpc = new MiniRpc(proc);
    rpc.onNotify = (method, params) => {
      if (method !== '_codebuddy.ai/authUrl' || state.url) return;
      const url = cleanAuthUrl(params?.authUrl);
      if (url) {
        state.url = url;
        if (state.status === 'starting') state.status = 'waiting';
        if (adapter) adapter.ctx.onWaiting({ authCode: 'none', url, method: job.method });
        else this.deps.onChanged?.();
      }
    };
    proc.on('close', () => void this.finishLogin(job, rpc, '登录进程意外退出'));
    if (!adapter) {
      job.timer = setTimeout(() => void this.finishLogin(job, rpc, '登录超时'), this.loginTimeoutMs);
      job.timer.unref?.();
    }

    void (async () => {
      try {
        const ini = await rpc.request('initialize', INIT_PARAMS);
        const methods: Json[] = Array.isArray(ini?.authMethods) ? ini.authMethods : [];
        const m = methods.find((x) => x?.id === 'internal') ?? methods.find((x) => typeof x?.id === 'string' && /oauth|browser|web|login/i.test(x.id));
        if (!m) throw new Error('这个版本的 CodeBuddy 不支持网页登录');
        await rpc.request('authenticate', { methodId: m.id });
        await this.finishLogin(job, rpc, null);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await this.finishLogin(job, rpc, /timeout|超时/i.test(msg) ? '登录超时' : '登录失败');
      }
    })();
    return job;
  }

  cancelLogin(loginId: string): void {
    const job = this.login;
    if (!job || job.state.loginId !== loginId || !this.busy()) return;
    job.cancelled = true;
    void this.finishLogin(job, null, '已取消');
  }

  private async finishLogin(job: LoginJob, rpc: MiniRpc | null, error: string | null): Promise<void> {
    const st = job.state;
    const terminal = () => st.status === 'done' || st.status === 'failed';
    if (terminal() || job.finishing) return;
    job.finishing = true;
    try {
      await this.completeLogin(job, rpc, error);
    } finally {
      if (!job.adapter) job.target?.use?.release();
    }
  }

  private async completeLogin(job: LoginJob, rpc: MiniRpc | null, error: string | null): Promise<void> {
    const st = job.state;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    rpc?.close(new Error('done'));
    if (job.proc) killProc(job.proc);
    await job.closed;
    const fail = async (msg: string) => {
      st.status = 'failed';
      st.error = msg;
      if (!job.adapter || job.target) await this.discardLogin(job.loginDir);
      if (job.adapter) job.adapter.reject(new Error(msg));
      else this.deps.onChanged?.();
    };
    if (job.cancelled) return fail('已取消');
    if (error !== null) return fail(error);
    if (this.disposed) return fail('服务已关闭');
    const info = readAccountCred(job.loginDir, this.now());
    if (!info.loggedIn) return fail('登录没有完成');
    const hash = info.uidHash;
    if (!job.adapter && hash && this.db.byIdentity('codebuddy', hash).some((a) => a.id !== job.target?.id)) {
      return fail('这个账号已经添加过了');
    }
    let outcome: AdapterLoginOutcome;
    try {
      outcome = this.prepareLogin(job.loginDir, job.label, 'browser', info, job.target, job.adapter?.ctx, job);
      if (job.adapter) {
        st.status = 'done';
        job.adapter.resolve(outcome);
        return;
      }
      const id = await this.commitLegacy(outcome);
      st.accountId = job.target?.id ?? id;
    } catch (e) {
      if (e instanceof AuthFileRollbackError || (e instanceof HttpError && (job.adapter || e.message === REFERENCED_IDENTITY_ERROR))) return fail(e.message);
      return fail(job.target ? '更新登录凭据失败' : '保存账号信息失败');
    }
    st.status = 'done';
    st.error = null;
    outcome.afterCommit?.();
  }

  /** 一次性连通性测试（disabled 允许，同账号并发去重；保留 usage.quota → noteQuota 副作用；测完删本次会话文件） */
  testAccount(id: string, caller?: AbortSignal): Promise<AccountTestResult> {
    const a = this.find(id);
    if (!a) return Promise.reject(new HttpError(404, '账号不存在'));
    const blocked = this.deps.hostBlocked?.(id);
    if (blocked) return Promise.reject(new HttpError(409, blocked));
    const binPath = this.resolveFn();
    if (!binPath) return Promise.reject(new HttpError(503, '没有安装 CodeBuddy Code'));
    if (caller?.aborted) return Promise.reject(caller.reason);
    const existing = this.testing.get(id);
    if (existing) return existing.join(caller, () => this.testAccount(id, caller));
    const controller = caller && new AbortController();
    const signal = controller?.signal;

    const key = { family: 'codebuddy' as const, id };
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
    const p = (async () => {
      if (!this.isLoggedIn(a)) throw new HttpError(400, '该账号还没有登录');
      const ref: CodeBuddyAccountRef = { id: a.id, dir: a.dir, label: a.label || this.cred(a).nickname || undefined, generation };
      return this.execTestAccount(binPath, ref, signal);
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

  private async execTestAccount(binPath: string, ref: CodeBuddyAccountRef, signal?: AbortSignal): Promise<AccountTestResult> {
    const startMs = this.now();
    if (!this.deps.runTest) {
      return { ok: false, model: '', ms: Math.max(0, this.now() - startMs), error: '账号连通性测试不可用' };
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.testTimeoutMs);
    timer.unref?.();
    try {
      const res = await this.deps.runTest({ binPath, account: ref, signal: signal ? AbortSignal.any([ac.signal, signal]) : ac.signal });
      if (res.sessionId && ref.dir) cleanupCodeBuddySessionFile(ref.dir, res.sessionId);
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
    if (this.login && this.busy()) {
      this.login.cancelled = true;
      void this.finishLogin(this.login, null, '服务已关闭');
      if (this.login.proc) killProc(this.login.proc);
    }
    for (const p of [...this.activeProbes]) killProc(p);
    this.activeProbes.clear();
  }
}
