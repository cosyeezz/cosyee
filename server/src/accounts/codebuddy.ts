// CodeBuddy Code 多账号管理：只管在 Cosyee 里添加的账号，没有「本机默认账号」，绝不改本机 CodeBuddy 自己的登录。
// 每个账号一个独立目录（~/.cosyee/codebuddy-accounts/<id>），作为该账号的假 home（见 codebuddy-env.ts）。
// 添加方式：
// - browser：在全新的空目录里起 codebuddy --acp，initialize → authenticate {methodId:'internal'}，
//   CLI 用 _codebuddy.ai/authUrl 通知给出登录链接，authenticate 请求一直挂着直到网页登录完成。
//   注意：对已经登录的 home 调 authenticate 会先把它登出，所以只在空目录里调。
// - importLocal：把本机 CodeBuddy 的凭据文件复制进账号目录（只读本机文件，不改动它）。复制后两边共用同一个登录会话。
// 登录态：凭据文件在、没有 .logged-out 标记、有 accessToken 且 refresh 未过期（不起进程）；
// 昵称 / 账号类型从凭据文件读（只取 account.uid / nickname / type，绝不读出令牌、手机号），
// 后台再用 _codebuddy.ai/getUserInfo（不调用模型）确认登录有效、补企业名，结果只放内存。
// 判重：只存 account.uid 的 sha256 哈希。
import { formatSpawnCmd, recordChild } from '../childRegistry.js';
import { proxyPending, waitProxyReady, assertProxyReady } from '../proxy/runtime.js';
import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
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
import { killTree, watchProxyChild } from '../claude/bin.js';
import { withGatewayDomainEnv } from '../proxy/env.js';
import { AcpPool } from '../delegate/acpPool.js';
import { codebuddySpawnSpec, resolveCodeBuddy } from '../delegate/codebuddy.js';
import { type CodeBuddyModel, codebuddyAcpFlavor, parseCodeBuddyModels } from '../delegate/codebuddyAcp.js';
import type { CodeBuddyQuota } from '../delegate/usage/codebuddyUsage.js';
import { rejectPermissionResult } from '../translate/acpRunner.js';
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
import { loadQuotaFile, saveQuotaFile, scanTranscriptQuota } from './codebuddy-quota.js';
import { lstat, mkdirPrivate, replaceAuthFiles, retrySilently, safeRemoveAccountDir } from './fs.js';
import {
  TEST_PROMPT,
  TEST_REPLY_MAX,
  TEST_TIMEOUT_MS,
  cleanupCodeBuddySessionFile,
  cleanupSessionSoon,
  cleanupCodeBuddyProjectDir,
  pickCodeBuddyTestModel,
  toLastTest,
} from './reset-probe.js';

const LABEL_MAX = 40;
/** CLI 自己的网页登录超时约 5 分钟，这里多留一点 */
const LOGIN_TIMEOUT_MS = 6 * 60_000;
const PROBE_TIMEOUT_MS = 20_000;
const PROBE_OK_TTL_MS = 30 * 60_000;
const PROBE_FAIL_TTL_MS = 60_000;
const ORPHAN_MAX_AGE_MS = 60 * 60_000;
/** 凭据文件只读这么大 */
const CRED_FILE_MAX = 256 * 1024;
const NICK_MAX = 60;
/** 每账号回填 transcript 额度的最小间隔 */
const QUOTA_SCAN_TTL_MS = 5 * 60_000;

export interface CodeBuddyAccountRef {
  id: string;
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

interface CredParsed {
  info: CodeBuddyCredInfo;
  /** refresh 令牌过期时间（毫秒）；随时间变化，不能把结论缓存 */
  refreshExp: number | null;
}

const credCache = new Map<string, { key: string; parsed: CredParsed }>();

/** 解析凭据文件；now 用于判断 refresh 过期。不跟进链接，绝不记录文件内容 */
export function readCredFile(file: string, now = Date.now()): CodeBuddyCredInfo {
  const st = lstat(file);
  if (!st || !st.isFile() || st.size > CRED_FILE_MAX) return NONE;
  const loggedOut = !!lstat(path.join(path.dirname(file), `${CODEBUDDY_CRED_FILE}.logged-out`));
  const ck = `${st.mtimeMs}:${st.size}:${loggedOut ? 1 : 0}`;
  const hit = credCache.get(pathKey(file));
  let parsed: CredParsed;
  if (hit && hit.key === ck) {
    parsed = hit.parsed;
  } else {
    parsed = { info: NONE, refreshExp: null };
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8')) as Json;
      const acc = j?.account && typeof j.account === 'object' ? j.account : {};
      const auth = j?.auth && typeof j.auth === 'object' ? j.auth : {};
      const hasToken = typeof auth.accessToken === 'string' && auth.accessToken.length > 0;
      parsed = {
        info: {
          loggedIn: hasToken && !loggedOut,
          uidHash: hashUid(acc.uid),
          nickname: cleanText(acc.nickname, NICK_MAX),
          type: cleanText(acc.type, 30),
        },
        refreshExp: typeof auth.refreshExpiresAt === 'number' && auth.refreshExpiresAt > 0 ? auth.refreshExpiresAt : null,
      };
    } catch { /* 格式不认识就当没登录 */ }
    credCache.set(pathKey(file), { key: ck, parsed });
  }
  if (parsed.info.loggedIn && parsed.refreshExp !== null && parsed.refreshExp <= now) return { ...parsed.info, loggedIn: false };
  return parsed.info;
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

interface LoginJob {
  state: AccountLogin;
  method: CodeBuddyLoginMethod;
  proc: ChildProcess | null;
  loginDir: string;
  target: string | null;
  label: string;
  timer: ReturnType<typeof setTimeout> | null;
  finishing: boolean;
  cancelled: boolean;
}

export interface CodeBuddyAccountsDeps {
  store: StateStore;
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

function cleanLabel(v: unknown): string {
  return typeof v === 'string' ? v.replace(/[\r\n\t]+/g, ' ').trim().slice(0, LABEL_MAX) : '';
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

function defaultSpawnAcp(binPath: string, env: NodeJS.ProcessEnv, cwd: string): ChildProcess {
  const spec = codebuddySpawnSpec(binPath, ['--acp']);
  assertProxyReady();
  const proc = spawn(spec.command, spec.args, {
    cwd,
    env: withGatewayDomainEnv(env),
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
  private switching: Promise<void> = Promise.resolve();
  private readonly cache = new Map<string, StatusCache>();
  private readonly gen = new Map<string, number>();
  private readonly probing = new Map<string, Promise<void>>();
  private readonly testing = new Map<string, Promise<AccountTestResult>>();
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
    if (id && this.find(id)) return id;
    return this.s.list[0]?.id ?? null;
  }

  has(id: string): boolean {
    return !!this.find(id);
  }

  accountFor(id: string): CodeBuddyAccountRef | null {
    const a = this.find(id);
    if (!a) return null;
    return { id: a.id, dir: a.dir, label: a.label || this.cred(a).nickname || undefined };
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
    return st ? `${st.mtimeMs}:${st.size}` : '';
  }

  /** 登录态：凭据有效，且探测没说失效（探测结论只对探测时的那份凭据有效） */
  private isLoggedIn(a: StoredAccount): boolean {
    if (!this.cred(a).loggedIn) return false;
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
    const root = codebuddyAccountsRoot();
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
      if (lstat(credFileIn(full))) continue;
      void safeRemoveAccountDir(full, root).catch(() => {});
    }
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

  private quotaOf(id: string): CodeBuddyQuotaObserved[] {
    const m = this.quota.get(id);
    if (!m) return [];
    const now = this.now();
    return [...m.values()].filter((q) => q.resetAt === null || q.resetAt > now).sort((a, b) => b.at - a.at);
  }

  private persistQuota(): void {
    if (this.deps.quotaFile) saveQuotaFile(this.deps.quotaFile, this.quota, this.now());
  }

  /** 委派用量帧里观测到额度百分比（AcpPool 用量适配器经 setCodeBuddyQuotaSink 调进来） */
  noteQuota(id: string, q: CodeBuddyQuota): void {
    if (this.disposed || !this.find(id)) return;
    let m = this.quota.get(id);
    if (!m) this.quota.set(id, (m = new Map()));
    const prev = m.get(q.model);
    m.set(q.model, { model: q.model, percent: q.percent, resetAt: q.resetAt, at: this.now() });
    if (!prev || prev.percent !== q.percent || prev.resetAt !== q.resetAt) {
      this.persistQuota();
      this.deps.onChanged?.();
    }
  }

  /** 后台从 CLI transcript 回填各模型最新额度（每账号节流，不阻塞 list）；返回是否有新数据并入 */
  async backfillQuota(id: string): Promise<boolean> {
    const a = this.find(id);
    if (!a || this.disposed || this.quotaScanning.has(id)) return false;
    const t = this.now();
    const last = this.quotaScanAt.get(id);
    if (last !== undefined && t - last < QUOTA_SCAN_TTL_MS) return false;
    this.quotaScanAt.set(id, t);
    this.quotaScanning.add(id);
    try {
      const found = await scanTranscriptQuota(a.dir, this.now());
      if (this.disposed || !this.find(id)) return false;
      let m = this.quota.get(id);
      let changed = false;
      for (const q of found) {
        const prev = m?.get(q.model);
        if (prev && prev.at >= q.at) continue;
        if (!m) this.quota.set(id, (m = new Map()));
        m.set(q.model, q);
        if (!prev || prev.percent !== q.percent || prev.resetAt !== q.resetAt) changed = true;
      }
      if (changed) this.persistQuota();
      return changed;
    } catch {
      return false;
    } finally {
      this.quotaScanning.delete(id);
    }
  }

  /** 列表请求时后台刷新积分余额（服务端节流，不阻塞响应；刷新到新值就推一次变更） */
  private refreshCreditsInBackground(id: string): void {
    const fn = this.deps.refreshCredits;
    if (!fn || this.disposed) return;
    void fn(id).then(
      (changed) => {
        if (changed && !this.disposed) this.deps.onChanged?.();
      },
      () => {},
    );
  }

  private partition(opts: { probe?: boolean } = {}): { kept: CodeBuddyAccountEntry[]; hiddenIds: string[] } {
    const active = this.activeId();
    const rows = this.s.list.map((a, idx) => {
      const cred = this.cred(a);
      const c = this.cache.get(a.id);
      if (opts.probe && cred.loggedIn && this.shouldProbe(c, a.dir)) void this.triggerRefresh(a.id);
      return {
        idx,
        createdAt: a.createdAt,
        hash: this.identityHashOf(a),
        entry: {
          id: a.id,
          label: a.label,
          plan: planName(cred.type, c?.enterprise ?? null),
          loggedIn: this.isLoggedIn(a),
          active: a.id === active,
          isDefault: false,
          running: this.deps.running?.(a.id) ?? 0,
          nickname: cred.nickname ?? c?.nickname ?? null,
          source: a.source ?? null,
          quota: this.quotaOf(a.id),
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

  list(opts: { refresh?: boolean } = {}): CodeBuddyAccountList {
    const local = this.localInfo();
    const localImport = {
      available: local.loggedIn,
      nickname: local.loggedIn ? local.nickname : null,
      added: !!local.uidHash && this.s.list.some((a) => this.identityHashOf(a) === local.uidHash),
    };
    if (!this.installed()) return { installed: false, list: [], login: null, localImport };
    if (opts.refresh) {
      for (const a of this.s.list) {
        const c = this.cache.get(a.id);
        if (c && this.now() - c.at >= PROBE_FAIL_TTL_MS) this.cache.set(a.id, { ...c, at: 0 });
      }
    }
    const { kept, hiddenIds } = this.partition({ probe: true });
    for (const e of kept) {
      if (e.loggedIn) this.refreshCreditsInBackground(e.id);
      void this.backfillQuota(e.id).then(
        (changed) => {
          if (changed && !this.disposed) this.deps.onChanged?.();
        },
        () => {},
      );
      const cr = this.deps.creditsOf?.(e.id);
      if (cr) e.credits = cr;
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

  private bumpGen(id: string): void {
    this.gen.set(id, (this.gen.get(id) ?? 0) + 1);
  }

  /** 后台确认登录有效（同账号并发去重） */
  triggerRefresh(id: string): Promise<void> {
    if (this.disposed || !this.installed()) return Promise.resolve();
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
          ? { enterprise: res.enterprise, nickname: res.nickname, valid: res.loggedIn, at: this.now(), ok: true, credKey: key }
          : { enterprise: prev?.enterprise ?? null, nickname: prev?.nickname ?? null, valid: prev?.valid ?? null, at: this.now(), ok: false, credKey: key };
      this.cache.set(id, next);
      let changed = !prev || prev.valid !== next.valid || prev.enterprise !== next.enterprise || prev.nickname !== next.nickname;
      if (res.kind === 'ok' && res.uidHash && !acc.identityHash) {
        acc.identityHash = res.uidHash;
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

  /** 起一次性 codebuddy --acp：initialize → _codebuddy.ai/getUserInfo（不调用模型、不建会话），读完就结束进程 */
  async probeDir(dir: string): Promise<CodeBuddyProbeResult> {
    if (proxyPending()) await waitProxyReady();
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
    const rpc = new MiniRpc(proc);
    let timer: ReturnType<typeof setTimeout> | undefined;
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
      rpc.close(new Error('done'));
      this.activeProbes.delete(proc);
      killProc(proc);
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
    await safeRemoveAccountDir(a.dir, codebuddyAccountsRoot());
    this.s.list = this.s.list.filter((x) => x.id !== id);
    this.deps.store.clearDelegateDefaultAccount('codebuddy', id);
    this.deps.store.clearAccountDisabled('codebuddy', id);
    this.deps.store.clearAccountMaxRuns('codebuddy', id);
    this.bumpGen(id);
    this.cache.delete(id);
    this.quota.delete(id);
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
    const root = codebuddyAccountsRoot();
    let id = newId();
    while (this.find(id) || fs.existsSync(path.join(root, id))) id = newId();
    const dir = path.join(root, id);
    mkdirPrivate(dir);
    return dir;
  }

  private parseTarget(accountId: unknown): string | null {
    if (accountId === undefined || accountId === null) return null;
    if (typeof accountId !== 'string') throw new HttpError(400, 'accountId 不合法');
    if (!this.find(accountId)) throw new HttpError(404, '账号不存在');
    return accountId;
  }

  /** 添加账号（不传 accountId）或给已有账号重新登录 */
  startLogin(opts: { method?: unknown; label?: unknown; accountId?: unknown }): AccountLogin | Promise<AccountLogin> {
    const method: CodeBuddyLoginMethod = opts.method === 'importLocal' ? 'importLocal' : 'browser';
    if (opts.method !== undefined && opts.method !== 'browser' && opts.method !== 'importLocal') {
      throw new HttpError(400, 'method 只能是 browser 或 importLocal');
    }
    const bin = this.resolveFn();
    if (!bin) throw new HttpError(503, '没有安装 CodeBuddy Code（npm i -g @tencent-ai/codebuddy-code）');
    if (this.busy()) throw new HttpError(409, '已有一个登录正在进行');
    const target = this.parseTarget(opts.accountId);
    if (method === 'importLocal') return this.importLocal(target, cleanLabel(opts.label));
    if (proxyPending()) return waitProxyReady().then(() => this.startLogin(opts));
    return this.startBrowserLogin(bin, target, cleanLabel(opts.label));
  }

  /** 复制本机登录：立即完成（成功 / 失败都直接返回终态） */
  private importLocal(target: string | null, label: string): Promise<AccountLogin> {
    return this.serial(async () => {
      const src = this.localFile();
      const info = readCredFile(src, this.now());
      if (!info.loggedIn) throw new HttpError(400, '本机 CodeBuddy 没有登录，或者登录已失效');
      if (info.uidHash && this.s.list.some((a) => a.id !== target && this.identityHashOf(a) === info.uidHash)) {
        throw new HttpError(409, '这个账号已经添加过了');
      }
      const st = lstat(src);
      if (!st || st.isSymbolicLink() || !st.isFile()) throw new HttpError(400, '本机 CodeBuddy 的凭据文件不可读');
      const state: AccountLogin = { loginId: newId(), status: 'done', url: null, accountId: target, error: null };

      if (target) {
        const a = this.find(target);
        if (!a) throw new HttpError(404, '账号不存在');
        const tmp = this.allocDir();
        try {
          fs.copyFileSync(src, path.join(tmp, CODEBUDDY_CRED_FILE));
          this.deps.resetAccount?.(a.id);
          const credDir = path.join(a.dir, credDirRel());
          mkdirPrivate(credDir);
          await replaceAuthFiles(tmp, credDir, [CODEBUDDY_CRED_FILE], CODEBUDDY_CRED_FILE);
          await this.clearLogoutMarkers(credDir);
          this.deps.resetAccount?.(a.id);
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(500, '复制本机登录失败，原登录未受影响');
        } finally {
          await this.discardDir(tmp);
        }
        if (info.uidHash) a.identityHash = info.uidHash;
        a.source = 'importLocal';
        this.deps.store.save();
        this.bumpGen(a.id);
        this.cache.delete(a.id);
        this.deps.onChanged?.();
        void this.triggerRefresh(a.id);
        this.login = { state, method: 'importLocal', proc: null, loginDir: '', target, label, timer: null, finishing: false, cancelled: false };
        return { ...state };
      }

      const dir = this.allocDir();
      try {
        const credDir = path.join(dir, credDirRel());
        mkdirPrivate(credDir);
        fs.copyFileSync(src, path.join(credDir, CODEBUDDY_CRED_FILE));
        try {
          fs.chmodSync(path.join(credDir, CODEBUDDY_CRED_FILE), 0o600);
        } catch { /* Windows 忽略 */ }
        ensureCodeBuddySettings(dir);
      } catch {
        await this.discardDir(dir);
        throw new HttpError(500, '复制本机登录失败');
      }
      const id = path.basename(dir);
      this.s.list.push({
        id,
        label,
        dir,
        createdAt: this.now(),
        source: 'importLocal',
        ...(info.uidHash ? { identityHash: info.uidHash } : {}),
      });
      this.syncActive();
      this.deps.store.save();
      state.accountId = id;
      this.login = { state, method: 'importLocal', proc: null, loginDir: dir, target: null, label, timer: null, finishing: false, cancelled: false };
      this.deps.onChanged?.();
      void this.triggerRefresh(id);
      return { ...state };
    });
  }

  private async clearLogoutMarkers(credDir: string): Promise<void> {
    for (const m of CODEBUDDY_LOGGED_OUT_MARKERS) {
      const f = path.join(credDir, m);
      const st = lstat(f);
      if (st && !st.isDirectory()) await retrySilently(() => fs.unlinkSync(f));
    }
  }

  /** 网页登录：在全新的空目录里起 codebuddy --acp 调 authenticate，拿到登录链接后等用户在浏览器里完成 */
  private startBrowserLogin(bin: string, target: string | null, label: string): AccountLogin {
    // 重新登录也先登录到新的空目录（authenticate 对已登录的目录会先登出），成功后只替换凭据文件
    const loginDir = this.allocDir();
    ensureCodeBuddySettings(loginDir);
    const state: AccountLogin = { loginId: newId(), status: 'starting', url: null, accountId: target, error: null };
    const job: LoginJob = { state, method: 'browser', proc: null, loginDir, target, label, timer: null, finishing: false, cancelled: false };
    let proc: ChildProcess;
    try {
      proc = (this.deps.spawnAcp ?? defaultSpawnAcp)(bin, codebuddyAccountEnv(loginDir), os.tmpdir());
    } catch (e) {
      void this.discardDir(loginDir);
      throw new HttpError(500, `无法启动 codebuddy：${e instanceof Error ? e.message : String(e)}`);
    }
    job.proc = proc;
    this.login = job;
    const rpc = new MiniRpc(proc);
    rpc.onNotify = (method, params) => {
      if (method !== '_codebuddy.ai/authUrl' || state.url) return;
      const url = cleanAuthUrl(params?.authUrl);
      if (url) {
        state.url = url;
        if (state.status === 'starting') state.status = 'waiting';
        this.deps.onChanged?.();
      }
    };
    proc.on('close', () => void this.finishLogin(job, rpc, '登录进程意外退出'));
    job.timer = setTimeout(() => void this.finishLogin(job, rpc, '登录超时'), this.loginTimeoutMs);
    job.timer.unref?.();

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
        await this.finishLogin(job, rpc, /timeout|超时/i.test(msg) ? '登录超时' : `登录失败：${msg.replace(/https?:\/\/\S+/g, '[url]').slice(0, 160)}`);
      }
    })();
    return { ...state };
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
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    const stop = () => {
      rpc?.close(new Error('done'));
      if (job.proc) killProc(job.proc);
    };
    const fail = async (msg: string) => {
      stop();
      st.status = 'failed';
      st.error = msg;
      await this.discardDir(job.loginDir);
      this.deps.onChanged?.();
    };
    if (job.cancelled) return fail('已取消');
    if (error !== null) return fail(error);
    if (this.disposed) return fail('服务已关闭');
    stop();

    const info = readAccountCred(job.loginDir, this.now());
    if (!info.loggedIn) return fail('登录没有完成');
    const hash = info.uidHash;
    if (hash && this.s.list.some((a) => a.id !== job.target && this.identityHashOf(a) === hash)) {
      return fail('这个账号已经添加过了');
    }
    if (job.target) {
      const a = this.find(job.target);
      if (!a) return fail('账号不存在');
      this.deps.resetAccount?.(a.id);
      try {
        const credDir = path.join(a.dir, credDirRel());
        mkdirPrivate(credDir);
        await replaceAuthFiles(path.join(job.loginDir, credDirRel()), credDir, [CODEBUDDY_CRED_FILE], CODEBUDDY_CRED_FILE);
        await this.clearLogoutMarkers(credDir);
      } catch {
        return fail('更新登录凭据失败，原登录未受影响');
      }
      this.deps.resetAccount?.(a.id);
      await this.discardDir(job.loginDir);
      if (hash) a.identityHash = hash;
      a.source = 'browser';
      this.deps.store.save();
      this.bumpGen(a.id);
      this.cache.delete(a.id);
      st.status = 'done';
      st.error = null;
      this.deps.onChanged?.();
      return;
    }
    const dir = job.loginDir;
    const id = path.basename(dir);
    if (this.s.list.some((x) => x.id === id || pathKey(x.dir) === pathKey(dir))) return fail('账号目录冲突，请重试');
    this.s.list.push({
      id,
      label: job.label,
      dir,
      createdAt: this.now(),
      source: 'browser',
      ...(hash ? { identityHash: hash } : {}),
    });
    this.syncActive();
    this.deps.store.save();
    st.accountId = id;
    st.status = 'done';
    st.error = null;
    this.deps.onChanged?.();
  }

  private async discardDir(dir: string): Promise<void> {
    if (!dir) return;
    if (this.s.list.some((a) => pathKey(a.dir) === pathKey(dir))) return;
    try {
      await safeRemoveAccountDir(dir, codebuddyAccountsRoot());
    } catch { /* 留着也无害，下次启动超过 1 小时会被清理 */ }
  }

  /** 一次性连通性测试（disabled 允许，同账号并发去重；保留 usage.quota → noteQuota 副作用；测完删本次会话文件） */
  testAccount(id: string): Promise<AccountTestResult> {
    const a = this.find(id);
    if (!a) return Promise.reject(new HttpError(404, '账号不存在'));
    const binPath = this.resolveFn();
    if (!binPath) return Promise.reject(new HttpError(503, '没有安装 CodeBuddy Code'));
    if (!this.isLoggedIn(a)) return Promise.reject(new HttpError(400, '该账号还没有登录'));

    const existing = this.testing.get(id);
    if (existing) return existing;

    const ref: CodeBuddyAccountRef = { id: a.id, dir: a.dir, label: a.label || this.cred(a).nickname || undefined };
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

  private async execTestAccount(binPath: string, ref: CodeBuddyAccountRef): Promise<AccountTestResult> {
    const startMs = this.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.testTimeoutMs);
    timer.unref?.();

    if (this.deps.runTest) {
      try {
        const res = await this.deps.runTest({ binPath, account: ref, signal: ac.signal });
        if (res.sessionId && ref.dir) cleanupCodeBuddySessionFile(ref.dir, res.sessionId);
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

    let rawModels: CodeBuddyModel[] = [];
    let currentModelId: string | null = null;
    const testFlavor = {
      ...codebuddyAcpFlavor,
      handlePermissionRequest: (params: Json) => rejectPermissionResult(params),
      parseModels: (models: Json | undefined, at: number) => {
        const parsed = parseCodeBuddyModels(models);
        if (parsed.length) rawModels = parsed;
        if (typeof models?.currentModelId === 'string' && models.currentModelId) currentModelId = models.currentModelId;
        return codebuddyAcpFlavor.parseModels(models, at);
      },
    };
    const pool = new AcpPool({ flavor: testFlavor });
    // 一次性工作目录：测完连同它在 .codebuddy/projects 下的会话目录一起删
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-cbtest-'));
    let sid: string | undefined;
    let chosenModel = '';
    let actualModel = '';
    let replyText = '';
    try {
      try {
        await pool.models({ binPath, cwd, account: ref, signal: ac.signal });
      } catch { /* 拉模型失败时走默认模型 */ }
      const picked = pickCodeBuddyTestModel(rawModels, currentModelId);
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
      if (ref.dir) {
        const dir = ref.dir, s = sid, base = path.basename(cwd);
        cleanupSessionSoon(() => (s ? cleanupCodeBuddySessionFile(dir, s) : 0) + cleanupCodeBuddyProjectDir(dir, base));
      }
      cleanupSessionSoon(() => { fs.rmSync(cwd, { recursive: true, force: true }); return 0; });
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
