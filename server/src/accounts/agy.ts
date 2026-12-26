// Antigravity CLI（agy）多账号管理：只管在 Cosyee 里登录的账号，不接管本机 agy 自己的登录。
// 每个账号一个独立数据目录（~/.cosyee/agy-accounts/<id>），通过 --gemini-dir <root> --app-data-dir <id>
// 与 AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 隔离，令牌存在该目录的 antigravity-oauth-token 文件里。
// 登录态以令牌文件是否存在为准；邮箱优先读令牌文件，探测结果经白名单合并到账号库。
// 有存活委派进程时直接读它的 language server，没有时后台起一次性 agy acp 探测并清理空会话。
// 列表与日志绝不下发 / 记录令牌、授权码；判重只存邮箱的 sha256 哈希。
import { proxyPending, waitProxyReady, assertProxyReady } from '../proxy/runtime.js';
import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { SharedProbe } from './shared-probe.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AccountDedupeResult, AccountLogin, AgyAccountEntry, AgyAccountList, AgyQuota, AgyResetProbeStatus, AgyTestResult } from '@cosyee/shared';
import { killTree, spawnSpec } from '../cli/process.js';
import { resolveAgy } from '../delegate/agy.js';
import { agyAccountsRoot, isSessionUuid, pathKey } from '../paths.js';
import { type Json, LineSplitter } from '../transcript.js';
import { ACCOUNT_ID_RE, HttpError, effectiveDefaultAccount, type StateStore, type StoredAccount } from '../workspaces.js';
import type { AccountChange } from './database.js';
import { accountUseCount, acquireAccountDiagnosticUse, acquireAccountUse, assertAccountAvailable, type AccountUseLease } from './account-purge.js';
import { mergeObservation, type AccountObservation, type ObservationSample } from './account-observation.js';
import { agyAccountArgs, agyAccountEnv, agyGeminiDir, agyLoginEnv } from './agy-env.js';
import { agyQuotaToSnapshot } from './agy-reset-probe.js';
import { ResetProbeScheduler } from './reset-probe.js';
import { type AgyStatus, fetchAgyStatus, findLsPort } from './agy-status.js';
import { hashEmail, lstat, mkdirPrivate, AuthFileRollbackError, replaceAuthFiles, retrySilently, cleanupEmptyAccountDirs, safeRemoveAccountDir, safeRemoveTreeSync } from './fs.js';
import { allocateStagingDir, cleanupStagingDirs, commitStagedAccount, discardStagingDir, hasStagingMarker, type LoginCommit } from './loginStaging.js';
import { stripAnsi, type VmLogin } from './index.js';
import { isIsolatedDir, isolatedAccountsRoot } from './isolated.js';
import type { AdapterInspection, AdapterLoginContext, AdapterLoginHandle, AdapterLoginOutcome } from './types.js';
import { EngineFault, fault } from '../engine/contract.js';
import { removeLink } from './links.js';
import { recordAgyQuotaSnapshot } from '../ledger/collect/agy.js';
import { delegateQuota } from '../delegate/quota.js';
import { cleanLabel } from './label.js';

const LOGIN_TIMEOUT_MS = 10 * 60_000;
/** 虚拟机里首次登录可能要先装好 Antigravity */
const VM_START_TIMEOUT_MS = 15 * 60_000;
const PROBE_TIMEOUT_MS = 15_000;
const TEST_TIMEOUT_MS = 60_000;
const PROBE_OK_TTL_MS = 30 * 60_000;
const PROBE_FAIL_TTL_MS = 60_000;
/** 账号菜单打开（list refresh）或有存活委派进程时，额度超过这么久没更新就刷新 */
const QUOTA_REFRESH_MS = 90_000;
/** 从 language server 读邮箱 / 额度最多等这么久，超时保留旧缓存 */
const STATUS_TIMEOUT_MS = 5_000;
/** 委派进程刚就绪时 language server 端口可能稍后才写进日志，做短延迟重试 */
const DEFAULT_LIVE_RETRY_DELAYS_MS = [500, 1500] as const;
const ORPHAN_MAX_AGE_MS = 60 * 60_000;
const CANCEL_KILL_GRACE_MS = 500;
const OUTPUT_MAX = 16 * 1024;
/** 令牌文件只读这么大，超过就不读邮箱 */
const TOKEN_FILE_MAX = 64 * 1024;
const TOKEN_FILE = 'antigravity-oauth-token';
const AUTH_STATE_FILE = 'acp-auth-state.json';
/** 虚拟机登录期间，原凭据改成这个后缀留在账号目录 */
const STASH_SUFFIX = '.cosyee-prev';
const RESET_PROBE_FILE = 'cosyee-reset-probe.json';
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

export { hashEmail };

export interface AgyAccountRef {
  id: string;
  /** 账号数据目录；null 只用于不接账号管理的场景（测试 / 旧调用），表示 agy 自己的默认目录 */
  dir: string | null;
  label?: string;
}

export interface AgyAccountsDeps {
  store: StateStore;
  activeStagingDirs?(): ReadonlySet<string>;
  /** 不能从本机替这个账号联网的原因；没给就不限制 */
  hostBlocked?: (accountId: string) => string | undefined;
  /** 某账号正在执行的委派任务数 */
  running?: (accountId: string) => number;
  /** 主会话或常驻池仍在占用，移除和重登前检查。 */
  occupied?: (id: string) => boolean;
  /** 某账号当前存活的 agy acp 委派进程 pid（有则优先直接读其 language server，不再另起探测进程） */
  livePids?: (accountId: string) => number[];
  /** 移除账号前停止该账号的空闲进程；仍有执行中任务返回 false */
  stopAccount?: (accountId: string, force?: boolean) => boolean;
  /** 重新登录后丢弃空闲进程、排空忙进程、清模型缓存 */
  resetAccount?: (accountId: string) => void;
  /** 账号列表 / 当前账号 / 额度或套餐变化时回调 */
  onChanged?: () => void;
  vmLogin?: Omit<VmLogin, 'profile'>;
  vmQuota?: (id: string, signal: AbortSignal, manual: boolean) => Promise<AgyQuota | null>;
  /** 供测试注入虚拟机连通性检查。 */
  vmTest?: (id: string, timeoutMs: number, signal?: AbortSignal) => Promise<Omit<AgyTestResult, 'quota'>>;
  /** 统一连通性测试入口（走新引擎一次性会话） */
  runTest?: (id: string, timeoutMs: number, signal?: AbortSignal) => Promise<Omit<AgyTestResult, 'quota'>>;
  /** 测试成功后实时回读最新额度（跳过 60 秒缓存，读失败不影响测试结果） */
  readTestQuota?: (id: string) => Promise<AgyQuota | null>;
  /** 测试替换：解析 agy 路径 */
  resolveAgy?: () => string | null;
  /** 测试替换：启动登录进程 */
  spawnLogin?: (agyPath: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  /** 测试替换：启动后台探测用的 agy acp 进程 */
  spawnProbe?: (agyPath: string, args: string[], env: NodeJS.ProcessEnv, cwd: string) => ChildProcess;
  /** 测试替换：从指定日志目录与 pid 读邮箱与额度 */
  probeStatus?: (logDir: string, pid: number | undefined) => Promise<AgyStatus | null>;
  /** 测试替换：时间源 */
  now?: () => number;
  /** 测试替换：登录超时 */
  loginTimeoutMs?: number;
  /** 测试替换：后台探测超时 */
  probeTimeoutMs?: number;
  /** 测试替换：连通性测试超时 */
  testTimeoutMs?: number;
  /** 测试替换：委派进程就绪后重试读额度的延迟序列（ms） */
  liveRetryDelaysMs?: readonly number[];
  /** 测试替换：重置探测调度定时器 */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface StatusCache {
  generation: number;
  /** 仅来自任务原址，不使用服务返回的邮箱认定本地身份。 */
  identityHash: string | null;
  plan: string | null;
  email: string | null;
  quota: AgyQuota | null;
  at: number;
  /** true = 成功拿到信息（TTL 30 分钟）；false = 读取失败（TTL 1 分钟） */
  ok: boolean;
}

export type ProbeResult =
  | { kind: 'ok'; plan: string | null; sessionId?: string; email?: string | null; quota?: AgyQuota | null }
  | { kind: 'error' };

interface AgyAttempt {
  ctx: AdapterLoginContext;
  finish(outcome?: AdapterLoginOutcome): void;
}

interface LoginJob {
  attempt?: AgyAttempt;
  closing?: boolean;
  state: AccountLogin;
  proc: ChildProcess | null;
  /** 本次登录实际写入的目录：添加账号是新账号目录，重新登录是临时目录 <root>/<临时id> */
  loginDir: string;
  /** 给已有账号重新登录时是它的 id；添加新账号时为 null */
  target: string | null;
  original: { generation: number; dir: string } | null;
  use?: AccountUseLease;
  label: string;
  output: string;
  /** 已提取的身份哈希（仅内存，绝不进错误文案） */
  identityHash: string | null;
  /** submitCode 只允许调用一次 */
  codeSubmitted: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  cancelTimer: ReturnType<typeof setTimeout> | null;
  finishing: boolean;
  abortReason: string | null;
  /** 虚拟机登录：直接写账号目录，进程退出并恢复或登记后才算收尾 */
  vm?: { settled: boolean; stashed?: boolean; stop(): void };
}

/** 从 agy acp --login 的输出里找 Google OAuth 登录页地址 */
export function findAgyLoginUrl(raw: string): string | null {
  const m = /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?[^\s"'<>\x07\x1b]+/.exec(raw)
    ?? /https:\/\/[^\s"'<>\x07\x1b]+\/o\/oauth2\/[^\s"'<>\x07\x1b]+/.exec(raw);
  if (!m) return null;
  try {
    const u = new URL(m[0]);
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

/** 从认证成功输出中提取邮箱的 sha256 哈希；找不到返回 null */
export function extractIdentityHash(raw: string): string | null {
  const m = /(?:Successfully authenticated|authenticated successfully) as\s+([^\s<>]+)/i.exec(raw);
  if (!m) return null;
  return hashEmail(m[1]);
}

/** 令牌文件必须是非空普通文件，不跟进链接，也不以短期令牌有效期判定注销。 */
function hasTokenFile(dir: string): boolean {
  const st = lstat(path.join(dir, TOKEN_FILE));
  return !!st?.isFile() && st.size > 0;
}

/** 仅解析本地 OAuth 登录证据，不把邮箱、文件存在或短令牌的过期时间当作授权结论。 */
function localLoginSample(dir: string, at: number): ObservationSample | undefined {
  const file = path.join(dir, TOKEN_FILE);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { at, login: { status: 'loggedOut' } };
  if (!stat.isFile() || !stat.size || stat.size > TOKEN_FILE_MAX) return;
  const data: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const token = 'token' in data ? data.token : data;
  const present = (value: unknown) => typeof value === 'string' && !!value.trim();
  const signedOut = ('logged_out' in data && data.logged_out === true)
    || ('logged_in' in data && data.logged_in === false);
  const credential = token && typeof token === 'object'
    && (('refresh_token' in token && present(token.refresh_token)) || ('access_token' in token && present(token.access_token)));
  if (signedOut && !credential) return { at, login: { status: 'loggedOut' } };
  if (signedOut || !credential) return;
  const email = 'id_token_email' in data && typeof data.id_token_email === 'string' ? data.id_token_email.trim() : '';
  return {
    at, login: { status: 'loggedIn' },
    ...(email.length <= 320 && EMAIL_RE.test(email) ? { email } : {}),
  };
}

const AUTH_FILES = [TOKEN_FILE, AUTH_STATE_FILE];
const stashOf = (dir: string, name: string) => path.join(dir, name + STASH_SUFFIX);

/** 恢复登录前的凭据；原来没有的文件一并删掉 */
function restoreAuth(dir: string): void {
  for (const name of AUTH_FILES) {
    fs.rmSync(path.join(dir, name), { force: true });
    if (lstat(stashOf(dir, name))) fs.renameSync(stashOf(dir, name), path.join(dir, name));
  }
}

/** 上次登录没有收尾（服务中途退出）时先换回原凭据 */
function recoverAuth(dir: string): void {
  if (AUTH_FILES.some(name => lstat(stashOf(dir, name)))) restoreAuth(dir);
}

function stashAuth(dir: string): void {
  recoverAuth(dir);
  const moved: string[] = [];
  try {
    for (const name of AUTH_FILES) {
      if (!lstat(path.join(dir, name))) continue;
      fs.renameSync(path.join(dir, name), stashOf(dir, name));
      moved.push(name);
    }
  } catch (e) {
    for (const name of moved) fs.renameSync(stashOf(dir, name), path.join(dir, name));
    throw e;
  }
}

function readResetProbeEnabled(dir: string): boolean {
  try {
    const raw = fs.readFileSync(path.join(dir, RESET_PROBE_FILE), 'utf8');
    const j = JSON.parse(raw) as { enabled?: unknown };
    return j?.enabled === true;
  } catch {
    return false;
  }
}

function writeResetProbeEnabled(dir: string, enabled: boolean): void {
  const file = path.join(dir, RESET_PROBE_FILE);
  try {
    if (enabled) {
      fs.writeFileSync(file, JSON.stringify({ enabled: true }) + '\n', 'utf8');
    } else if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  } catch { /* 写盘失败不阻塞内存调度 */ }
}

function formatRpcError(prefix: string, err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err && typeof (err as { message?: unknown }).message === 'string') {
    const msg = (err as { message: string }).message.trim();
    if (msg) return `${prefix}：${msg.slice(0, 160)}`;
  }
  const s = typeof err === 'string' ? err.trim() : '';
  return s ? `${prefix}：${s.slice(0, 160)}` : prefix;
}

const emailCache = new Map<string, { mtimeMs: number; size: number; email: string | null }>();

/** 从令牌文件里只取登录邮箱（id_token_email）；读不到返回 null。不跟进链接，绝不记录文件内容 */
export function readTokenEmail(dir: string): string | null {
  const file = path.join(dir, TOKEN_FILE);
  const st = lstat(file);
  if (!st || !st.isFile() || st.size > TOKEN_FILE_MAX) return null;
  const key = pathKey(file);
  const hit = emailCache.get(key);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.email;
  let email: string | null = null;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { id_token_email?: unknown };
    const v = typeof j?.id_token_email === 'string' ? j.id_token_email.trim() : '';
    if (v.length <= 320 && EMAIL_RE.test(v)) email = v;
  } catch { /* 格式不认识就当没有 */ }
  emailCache.set(key, { mtimeMs: st.mtimeMs, size: st.size, email });
  return email;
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

function defaultSpawnLogin(agyPath: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  const spec = spawnSpec(agyPath, args);
  assertProxyReady();
  return spawn(spec.command, spec.args, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: spec.verbatim,
  });
}

function defaultSpawnProbe(agyPath: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): ChildProcess {
  const spec = spawnSpec(agyPath, args);
  assertProxyReady();
  return spawn(spec.command, spec.args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: spec.verbatim,
  });
}

/**
 * 清理后台探测时 session/new 留下的空会话：
 * 只删除 accountDir/conversations/<sid>.db*（直接子文件）与 accountDir/brain/<sid>。
 * sid 必须匹配严格 UUID，路径必须落在该账号目录内、绝不跟进符号链接，失败静默。
 */
async function safeCleanupProbeSession(accountDir: string, sid: string): Promise<void> {
  if (!isSessionUuid(sid)) return;
  let accReal: string;
  try {
    accReal = fs.realpathSync(path.resolve(accountDir));
  } catch {
    return;
  }

  // 1) conversations/<sid>.db*（仅直接子文件）
  const convDir = path.join(accountDir, 'conversations');
  const convSt = lstat(convDir);
  if (convSt && !convSt.isSymbolicLink() && convSt.isDirectory()) {
    try {
      const convReal = fs.realpathSync(convDir);
      if (pathKey(convReal) === pathKey(path.join(accReal, 'conversations'))) {
        const prefix = `${sid}.db`;
        for (const name of fs.readdirSync(convDir)) {
          if (!name.startsWith(prefix)) continue;
          const full = path.join(convDir, name);
          const fst = lstat(full);
          if (!fst || fst.isSymbolicLink() || fst.isDirectory()) continue;
          await retrySilently(() => fs.unlinkSync(full));
        }
      }
    } catch { /* 静默 */ }
  }

  // 2) brain/<sid>
  const brainDir = path.join(accountDir, 'brain');
  const brainSt = lstat(brainDir);
  if (brainSt && !brainSt.isSymbolicLink() && brainSt.isDirectory()) {
    try {
      const brainReal = fs.realpathSync(brainDir);
      if (pathKey(brainReal) === pathKey(path.join(accReal, 'brain'))) {
        const target = path.join(brainDir, sid);
        const tst = lstat(target);
        if (tst) {
          if (tst.isSymbolicLink()) await retrySilently(() => removeLink(target));
          else await retrySilently(() => safeRemoveTreeSync(target));
        }
      }
    } catch { /* 静默 */ }
  }
}

export class AgyAccounts {
  private quotaRunner?: import('./account-collector.js').QuotaRunner;
  bindQuotaRunner(run: import('./account-collector.js').QuotaRunner) { this.quotaRunner = run; }

  private login: LoginJob | null = null;
  private switching: Promise<void> = Promise.resolve();
  private readonly cache = new Map<string, StatusCache>();
  private readonly probing = new Map<string, { generation: number; promise: Promise<boolean> }>();
  private readonly testing = new Map<string, SharedProbe<AgyTestResult>>();
  private readonly drainingTests = new Set<string>();
  /** 正在运行或挂起的探测清理任务（用于 dispose 与删目录前避让，不阻塞结果返回） */
  private readonly pendingCleanups = new Set<Promise<void>>();
  private readonly dirCleanups = new Map<string, Set<Promise<void>>>();
  private readonly probeCancels = new Set<() => void>();
  private readonly liveRetryCancels = new Set<() => void>();
  private readonly probeOwners = new Map<string, { generation: number; current: () => boolean }>();
  private readonly resetProbe: ResetProbeScheduler<AgyTestResult>;
  private disposed = false;
  private readonly now: () => number;
  private readonly resolveFn: () => string | null;
  private readonly loginTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly testTimeoutMs: number;
  private readonly liveRetryDelaysMs: readonly number[];

  constructor(private readonly deps: AgyAccountsDeps) {
    this.now = deps.now ?? Date.now;
    this.resolveFn = deps.resolveAgy ?? resolveAgy;
    this.loginTimeoutMs = deps.loginTimeoutMs ?? LOGIN_TIMEOUT_MS;
    this.probeTimeoutMs = deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    this.testTimeoutMs = deps.testTimeoutMs ?? TEST_TIMEOUT_MS;
    this.liveRetryDelaysMs = deps.liveRetryDelaysMs ?? DEFAULT_LIVE_RETRY_DELAYS_MS;
    this.resetProbe = new ResetProbeScheduler<AgyTestResult>({
      testAccount: (id) => this.runTestAccount(id, false),
      readWindow: async id => agyQuotaToSnapshot(await this.refreshQuotaNow(id), this.now()),
      getCachedWindow: id => {
        const hit = this.cache.get(id);
        return hit && this.available(id, hit.generation) ? agyQuotaToSnapshot(hit.quota, this.now()) : null;
      },
      extractWindow: (res, at) => agyQuotaToSnapshot(res.quota, at),
      backend: 'agy',
      defaultWindow: '5h',
      generationOf: id => this.probeGeneration(id),
      onChanged: (id, generation) => this.observeResetProbe(id, generation),
      now: this.now,
      setTimer: deps.setTimer,
      clearTimer: deps.clearTimer,
    });
  }

  private get s() {
    return this.deps.store.state.agyAccounts;
  }

  private find(id: string): StoredAccount | undefined {
    return id === 'default' ? undefined : this.s.list.find((a) => a.id === id);
  }

  private isolated(dir: string): boolean {
    return isIsolatedDir(dir, 'agy');
  }

  private vm(id: string): boolean {
    return this.deps.store.accountDb.placeOf({ family: 'agy', id }) === 'vm';
  }

  private usable(dir: string, id = path.basename(dir)): boolean {
    const place = this.deps.store.accountDb.placeOf({ family: 'agy', id });
    return !!place && this.isolated(dir) === (place === 'vm');
  }

  /** 本机进程和请求都须先核对目录，不能使用独立账号的凭据。 */
  private hostBin(dir: string): string | null {
    return this.isolated(dir) ? null : this.resolveFn();
  }

  private blocked(id: string): string | undefined {
    return this.vm(id) ? undefined : this.deps.hostBlocked?.(id);
  }

  /** 虚拟机账号不依赖本机安装。 */
  installed(): boolean {
    return this.s.list.some(a => this.vm(a.id)) || this.resolveFn() !== null;
  }

  /** 新的委派用哪个账号：记下的当前账号，没有（或已移除）就用最早添加的；一个账号都没有返回 null */
  activeId(): string | null {
    const id = this.s.active;
    const current = id && this.find(id);
    if (current && this.usable(current.dir, current.id) && !this.deps.store.isAccountDisabled('agy', current.id)) return current.id;
    return this.s.list.find(a => a.id !== 'default' && this.usable(a.dir) && !this.deps.store.isAccountDisabled('agy', a.id))?.id ?? null;
  }

  has(id: string): boolean {
    return !!this.find(id);
  }

  dirFor(id: string): string | undefined {
    return this.find(id)?.dir;
  }

  /** 按 id 取账号引用；不存在返回 null */
  accountFor(id: string): AgyAccountRef | null {
    const a = this.find(id);
    if (!a || !this.usable(a.dir)) return null;
    return { id: a.id, dir: a.dir, label: a.label };
  }

  /** 当前账号引用；一个账号都没有返回 null */
  activeAccount(): AgyAccountRef | null {
    const id = this.activeId();
    return id ? this.accountFor(id) : null;
  }

  /** 指定账号是否已登录：令牌文件在（不起进程探测）；账号不存在返回 null */
  loggedIn(id: string): boolean | null {
    const a = this.find(id);
    if (!a) return null;
    return this.usable(a.dir) && hasTokenFile(a.dir);
  }

  /** 当前账号是否可用：有账号且令牌文件在（不起进程探测） */
  activeLoggedIn(): boolean {
    if (!this.installed()) return false;
    const a = this.activeAccount();
    return !!a?.dir && hasTokenFile(a.dir);
  }

  /** 启动时对齐当前账号，清理遗留临时目录，并恢复已开启的重置探测计划 */
  init(): void {
    const id = this.activeId();
    if (this.s.active !== id) this.deps.store.accountDb.write([{ op: 'active', family: 'agy', id }]);
    const activeLoginDirs = new Set(this.deps.activeStagingDirs?.());
    if (this.login) activeLoginDirs.add(pathKey(this.login.loginDir));
    cleanupStagingDirs({
      roots: [agyAccountsRoot(), isolatedAccountsRoot('agy')],
      family: 'agy',
      db: this.deps.store.accountDb,
      activeDirs: activeLoginDirs,
    });
    this.cleanupOrphanDirs();
    for (const { dir, id } of this.s.list) {
      try {
        if (this.vm(id) && this.usable(dir, id)) recoverAuth(dir);
      } catch { console.warn('[agy] 恢复登录前的凭据失败'); }
    }
    for (const { id } of this.s.list) {
      const row = this.available(id);
      if (!row || row.hiddenIdentity) continue;
      const dir = row.dir;
      if (!dir || !lstat(dir)?.isDirectory()) continue;
      const enabled = this.probeSwitch(dir) ?? false;
      if (enabled && this.hostBin(dir) && hasTokenFile(dir) && this.captureAccount(id)()) {
        this.setResetProbe(id, true);
      } else if (enabled || row.observation?.resetProbe) {
        const change = this.probeChange(id, row.generation, row.observation,
          this.resetProbe.statusOf(id, enabled), this.now());
        if (change) this.deps.store.accountDb.write([change]);
      }
    }
  }

  /**
   * 清理 agyAccountsRoot 下名字符合 ACCOUNT_ID_RE、不在 list 里、且 1 小时以上未改动的真实目录（不跟进链接）。
   * 有令牌文件的目录一律不删：真正的残留只会是没登录成功的临时目录；有令牌说明是某份 state 里的真实账号
   * （另一份 state.json、手动挪动、测试只换了 stateFile 却读到真实根目录），删了就是把用户登出。
   */
  private cleanupOrphanDirs(): void {
    cleanupEmptyAccountDirs(agyAccountsRoot(), this.now() - ORPHAN_MAX_AGE_MS, ACCOUNT_ID_RE, (name, full) => {
      const db = this.deps.store.accountDb;
      if (db.hasReservedId({ family: 'agy', id: name }) || db.hasReservedDir(full)) return false;
      if (this.login && pathKey(this.login.loginDir) === pathKey(full)) return false;
      if (hasStagingMarker(full)) return false;
      return !hasTokenFile(full);
    });
  }

  /** 串行执行修改类操作 */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.switching.then(fn);
    this.switching = run.then(() => {}, () => {});
    return run;
  }

  /** 账号的身份哈希：已存哈希优先，其次令牌文件里的邮箱，最后探测缓存里的邮箱 */
  private identityHashOf(a: StoredAccount): string | null {
    return a.identityHash ?? (isIsolatedDir(a.dir, 'agy') ? null : hashEmail(readTokenEmail(a.dir))) ?? hashEmail(this.cache.get(a.id)?.email);
  }

  /** 把账号按身份哈希分为「列表保留项」与「去重隐藏项」；优先级 当前账号 > 最早添加；未知身份不去重 */
  private partition(opts: { probe?: boolean; refresh?: boolean } = {}): { kept: AgyAccountEntry[]; hiddenIds: string[] } {
    const active = this.activeId();
    const rows = this.s.list.filter(a => a.id !== 'default').map((a, idx) => {
      const usable = this.usable(a.dir);
      const loggedIn = usable && hasTokenFile(a.dir);
      const c = this.cache.get(a.id);
      if (opts.probe && loggedIn && !this.vm(a.id)) {
        const hasLive = (this.deps.livePids?.(a.id)?.length ?? 0) > 0;
        if (opts.refresh || this.shouldProbe(c) || (hasLive && this.quotaStale(c))) {
          void this.triggerRefresh(a.id, a.dir);
        }
      }
      return {
        idx,
        createdAt: a.createdAt,
        hash: usable ? this.identityHashOf(a) : null,
        entry: {
          id: a.id,
          label: a.label,
          plan: c?.plan ?? null,
          loggedIn,
          active: a.id === active,
          isDefault: false,
          running: this.deps.running?.(a.id) ?? 0,
          email: usable && !isIsolatedDir(a.dir, 'agy') ? readTokenEmail(a.dir) ?? c?.email ?? null : c?.email ?? null,
          quota: c?.quota ?? null,
        } satisfies AgyAccountEntry,
      };
    });
    const ordered = [...rows].sort((a, b) => Number(b.entry.active) - Number(a.entry.active) || a.createdAt - b.createdAt || a.idx - b.idx);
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
    kept.sort((a, b) => a.idx - b.idx);
    return { kept: kept.map((r) => r.entry), hiddenIds };
  }

  list(opts: { refresh?: boolean; probe?: boolean } = {}): AgyAccountList {
    if (!this.installed()) {
      return { installed: false, list: [], login: null };
    }
    const { kept, hiddenIds } = this.partition({ probe: opts.probe !== false, refresh: opts.refresh });
    for (const e of kept) if (this.deps.store.isAccountDisabled('agy', e.id)) e.disabled = true;
    for (const e of kept) e.showInQuota = this.deps.store.isShownInQuota('agy', e.id);
    for (const e of kept) {
      const mr = this.deps.store.getAccountMaxRunsOverride('agy', e.id);
      if (mr !== undefined) e.maxRuns = mr;
    }
    for (const e of kept) {
      const rp = this.resetProbe.statusOf(e.id);
      if (rp) e.resetProbe = rp;
    }
    const defId = effectiveDefaultAccount(this.deps.store.state.delegateDefaultAccounts.agy, kept);
    for (const e of kept) if (e.id === defId) e.delegateDefault = true;
    return {
      installed: true,
      list: kept,
      login: this.login ? { ...this.login.state } : null,
      ...(hiddenIds.length > 0 ? { duplicates: hiddenIds.length } : {}),
    };
  }

  private quotaStale(c: StatusCache | undefined): boolean {
    if (!c) return false;
    return this.now() - c.at >= QUOTA_REFRESH_MS;
  }

  private shouldProbe(c: StatusCache | undefined): boolean {
    if (!c) return true;
    const ttl = c.ok ? PROBE_OK_TTL_MS : PROBE_FAIL_TTL_MS;
    return this.now() - c.at >= ttl;
  }

  isLoggingIn(id: string): boolean {
    return this.login?.target === id && this.busy();
  }

  private available(id: string, generation?: number, manual = false) {
    if (this.disposed || id === 'default' || this.isLoggingIn(id) || !ACCOUNT_ID_RE.test(id)) return;
    const row = this.deps.store.accountDb.get({ family: 'agy', id });
    if (!row || row.removedAt !== null || (!manual && row.disabled) || !row.dir || !this.usable(row.dir)) return;
    if (generation === undefined || row.generation === generation) return row;
  }

  /** 任务边界直接读原址，同大小、同修改时间的凭据替换也必须识别。 */
  private taskEmail(dir: string): string | null | undefined {
    try {
      if (!fs.lstatSync(dir).isDirectory()) return;
      const file = path.join(dir, TOKEN_FILE);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return null;
      if (!stat.isFile() || !stat.size || stat.size > TOKEN_FILE_MAX) return;
      const data: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) return;
      if (('logged_out' in data && data.logged_out === true) || ('logged_in' in data && data.logged_in === false)) return;
      if (!('id_token_email' in data) || data.id_token_email == null) return null;
      if (typeof data.id_token_email !== 'string') return;
      const email = data.id_token_email.trim();
      if (!email) return null;
      if (email.length <= 320 && EMAIL_RE.test(email)) return email;
    } catch { return; }
  }

  private taskIdentity(id: string, manual: boolean) {
    try {
      const row = this.available(id, undefined, manual);
      if (!row?.dir || row.hiddenIdentity || row.observation?.login.status === 'loggedOut') return;
      const email = this.taskEmail(row.dir);
      if (email === undefined) return;
      const local = hashEmail(email);
      const registered = row.identityHash;
      if (registered && registered !== local) return;
      const hit = this.cache.get(id);
      if (hit?.generation === row.generation && hit.identityHash && hit.identityHash !== local) return;
      const observed = hashEmail(row.observation?.email);
      if (local && observed && observed !== local) return;
      return { generation: row.generation, dir: row.dir, registered, local };
    } catch { return; }
  }

  captureAccount(id: string): () => boolean {
    return this.captureTask(id, false);
  }

  private captureTask(id: string, manual: boolean): () => boolean {
    const start = this.taskIdentity(id, manual);
    if (!start) return () => false;
    // 一旦失去原身份的证据，只有新任务可以重新捕获，旧进程的回调不能复活。
    let valid = true;
    return () => {
      if (!valid) return false;
      const now = this.taskIdentity(id, manual);
      valid = !!now && now.generation === start.generation && now.dir === start.dir
        && now.registered === start.registered && now.local === start.local;
      return valid;
    };
  }

  async observeLocalLogin(id: string, generation: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.disposed) return;
    const db = this.deps.store.accountDb;
    const key = { family: 'agy', id } as const;
    const at = this.now();
    const current = () => {
      if (this.disposed || signal.aborted) return;
      const row = this.available(id, generation);
      if (!row || row.family !== key.family || row.id !== id || row.hiddenIdentity
        || (row.observation?.login.checkedAt ?? -1) >= at) return;
      try { assertAccountAvailable(db, key); } catch { return; }
      return row;
    };
    const dir = current()?.dir;
    if (!dir) return;
    const use = acquireAccountUse(db, key, 'collection');
    if (!use) return;
    try {
      let parent: fs.Stats;
      try {
        parent = await fs.promises.lstat(dir);
      } catch {
        // 整个目录不可访问时无法区分挂载故障和用户退出。
        return;
      }
      if (!parent.isDirectory() || current()?.dir !== dir) return;
      let value: ObservationSample | undefined;
      try { value = localLoginSample(dir, at); } catch { return; }
      const revision = db.revision;
      const row = current();
      if (!value || !row || row.dir !== dir) return;
      const identityHash = hashEmail(value.email);
      const old = row.observation;
      // 无邮箱的有效令牌只能为未登记身份的空行提供登录证据，不能重新启用旧身份的额度。
      if (value.login?.status === 'loggedIn' && !identityHash && (row.identityHash || old)) return;
      const changes: AccountChange[] = [];
      if (identityHash && identityHash !== row.identityHash) {
        if (this.runningCount(id) > 0 || accountUseCount(db, key, 'operation') > 0) return;
        if (Math.max(old?.quota.checkedAt ?? -1, old?.lastTest?.at ?? -1, old?.resetProbeAt ?? -1,
          ...Object.values(old?.profileAt ?? {})) >= at) return;
        changes.push({ op: 'patch', key, patch: { identityHash } });
        generation++;
      }
      changes.push({ op: 'observe', key, generation, value });
      if (value.login?.status === 'loggedIn') {
        // 只读原开关。换代后不能继承旧任务，展示状态不启动调度。
        const enabled = this.probeSwitch(dir) ?? false;
        const changed = generation !== row.generation;
        const status = changed ? { enabled, state: 'idle' as const, window: '5h' as const }
          : this.resetProbe.statusOf(id, enabled);
        const change = this.probeChange(id, generation, changed ? undefined : old, status, at);
        if (change) changes.push(change);
      }
      db.write(changes, revision);
      if (generation !== row.generation) {
        this.cache.delete(id);
        emailCache.delete(pathKey(path.join(dir, TOKEN_FILE)));
      }
    } finally {
      use.release();
    }
  }

  supportsSnapshotRefresh(id: string): boolean {
    const row = this.available(id);
    return !!row?.dir && hasTokenFile(row.dir) && (this.vm(id) ? !!this.deps.vmQuota : this.hostBin(row.dir) !== null && !this.blocked(id));
  }

  async refreshSnapshot(id: string, generation: number, signal: AbortSignal, manual = false): Promise<boolean> {
    if (signal.aborted) return false;
    const row = this.available(id, generation);
    if (!row?.dir || !hasTokenFile(row.dir)) return false;
    if (this.vm(id)) return this.refreshVm(id, row.dir, generation, signal, manual);
    if (!this.hostBin(row.dir) || this.blocked(id)) return false;
    const ok = await this.refresh(id, row.dir, generation, signal);
    return !signal.aborted && ok;
  }

  /** 虚拟机里取不到额度时保留原值，不算一次失败 */
  private async refreshVm(id: string, dir: string, g: number, signal: AbortSignal, manual: boolean): Promise<boolean> {
    const at = this.now();
    const current = this.captureAccount(id);
    try {
      const quota = await this.deps.vmQuota?.(id, signal, manual);
      return !!quota && !signal.aborted && this.applyStatus(id, dir, g, at, current, { ok: true, quota }, 'snapshot');
    } catch { return false; }
  }

  /** 用发起时的代次和时间拦截迟到结果；实际采集时间保留在 quota.at。 */
  private applyStatus(
    id: string,
    dir: string,
    g: number,
    started: number,
    current: () => boolean,
    res: { ok: boolean; plan?: string | null; email?: string | null; quota?: AgyQuota | null },
    source: 'probe' | 'test' | 'snapshot' = 'probe',
  ): boolean {
    if (!current()) return false;
    const row = this.available(id, g, source === 'test');
    if (!row || row.dir !== dir || (row.observation?.quota.checkedAt ?? -1) >= started) return false;
    if (res.quota && (row.observation?.quota.fetchedAt ?? -1) >= res.quota.at) return false;
    const tokenEmail = this.taskEmail(dir);
    if (tokenEmail === undefined) return false;
    const hash = hashEmail(tokenEmail);
    const hit = this.cache.get(id);
    const prev = hit?.generation === g && hit.identityHash === hash ? hit : undefined;
    const prevPlan = prev?.plan ?? null;
    const prior = hashEmail(row.observation?.email ?? prev?.email);
    if (!tokenEmail && prior && res.email && hashEmail(res.email) !== prior) return false;
    const prevEmail = tokenEmail ?? prev?.email ?? null;
    const prevQuotaGroups = prev?.quota?.groups ?? null;
    const now = this.now();
    if (!row.disabled) {
      const key = { family: 'agy', id } as const;
      const value: ObservationSample = {
        at: now, quota: res.quota ?? undefined, quotaFailed: !res.quota,
        email: tokenEmail ?? res.email ?? undefined, plan: res.plan ?? undefined,
      };
      if (res.ok) value.login = { status: 'loggedIn' };
      const changes: AccountChange[] = [];
      if (hash && res.ok && source === 'probe' && !row.identityHash && !row.observation) {
        changes.push({ op: 'patch', key, patch: { identityHash: hash } });
        g++;
      }
      changes.push({ op: 'observe', key, generation: g, value });
      if (!current()) return false;
      this.deps.store.accountDb.write(changes);
      // 仅这次首个可信样本可自行换代。后续副作用仍需核对新代次和原身份。
      if (g !== row.generation) {
        if (this.available(id, g)?.identityHash !== hash) return false;
        current = this.captureAccount(id);
      }
    }
    if (!current()) return false;
    const next: StatusCache = res.ok
      ? {
          generation: g, identityHash: hash,
          plan: res.plan !== undefined ? (res.plan ?? prevPlan) : prevPlan,
          email: tokenEmail ?? res.email ?? prev?.email ?? null,
          quota: res.quota ?? prev?.quota ?? null,
          at: now,
          ok: true,
        }
      : {
          generation: g, identityHash: hash,
          plan: prevPlan,
          email: prev?.email ?? null,
          quota: prev?.quota ?? null,
          at: now,
          ok: false,
        };
    this.cache.set(id, next);
    // 账本：拿到新额度就记一个快照（旁路，不影响缓存与通知）
    if (res.ok && res.quota && current()) recordAgyQuotaSnapshot(id, res.quota, 'probe');
    // 委派额度记忆：某组模型额度已用满、还没到重置时间，类型自己走这个账号这组模型的路线先改走默认
    if (res.ok && res.quota && current()) {
      try {
        delegateQuota.noteAgyQuota(id, res.quota);
      } catch { /* ignore */ }
    }

    const nextEmail = tokenEmail ?? next.email ?? null;
    const changed = prevPlan !== next.plan
      || prevEmail !== nextEmail
      || JSON.stringify(prevQuotaGroups) !== JSON.stringify(next.quota?.groups ?? null);
    if (changed) this.deps.onChanged?.();
    return res.ok && !!res.quota;
  }

  /** 依次尝试从该账号存活委派进程的 language server 读状态；读不到返回 null */
  private async readLiveStatus(
    id: string, generation: number, dir: string, pids: readonly number[], valid: () => boolean, signal?: AbortSignal,
    retry?: () => readonly number[] | null,
  ): Promise<AgyStatus | null> {
    if (!pids.length && !retry) return null;
    const use = acquireAccountUse(this.deps.store.accountDb, { family: 'agy', id }, 'collection');
    if (!use) return null;
    const read = async () => {
      const logDir = path.join(dir, 'log');
      const current = () => !signal?.aborted && valid() && this.available(id, generation)?.dir === dir;
      for (let attempt = 0; ; attempt++) {
        for (const pid of pids) {
          if (!current()) return null;
          const st = await this.readStatus(logDir, pid);
          if (!current()) return null;
          if (st && (st.quota || st.email)) return st;
        }
        const delay = this.liveRetryDelaysMs[attempt];
        if (!retry || delay === undefined || !await this.waitRetry(delay) || !current()) return null;
        const next = retry();
        if (!next) return null;
        pids = next;
      }
    };
    return read().finally(() => use.release());
  }

  /** 触发后台刷新（同账号并发去重）：有存活委派进程时直接读其 language server，否则起一次性探测进程 */
  async triggerRefresh(id: string, dir: string): Promise<void> {
    const row = this.available(id);
    if (row?.dir !== dir || !hasTokenFile(dir) || !this.hostBin(dir) || this.blocked(id)) return;
    if (this.quotaRunner) await this.quotaRunner(id, row.generation, false, signal => this.refresh(id, dir, row.generation, signal, 'probe'));
    else await this.refresh(id, dir, row.generation);
  }

  private refresh(id: string, dir: string, g: number, signal?: AbortSignal, source: 'snapshot' | 'probe' = signal ? 'snapshot' : 'probe'): Promise<boolean> {
    const existing = this.probing.get(id);
    if (!this.quotaRunner && existing?.generation === g) return existing.promise;
    const at = this.now();
    const current = this.captureAccount(id);
    const p = (async () => {
      const pids = this.deps.livePids?.(id) ?? [];
      if (pids.length > 0) {
        const st = await this.readLiveStatus(id, g, dir, pids, current, signal);
        return !signal?.aborted && this.applyStatus(id, dir, g, at, current,
          { ok: !!st, email: st?.email, quota: st?.quota }, source);
      }
      const res = await this.runProbe(dir, signal, { id, generation: g, current });
      return !signal?.aborted && this.applyStatus(id, dir, g, at, current, res.kind === 'ok'
        ? { ok: true, plan: res.plan, email: res.email, quota: res.quota }
        : { ok: false }, source);
    })().catch(() => false).finally(() => {
      if (this.probing.get(id)?.promise === p) this.probing.delete(id);
    });
    this.probing.set(id, { generation: g, promise: p });
    return p;
  }

  /**
   * 仅从存活委派进程刷新额度（不另起探测进程，跳过 90s TTL）：
   * 供新引擎 ACP 适配器在进程就绪（retry=true，等待日志写出端口）或一轮委派结束时调用。
   */
  async refreshFromLiveProc(id: string, pid?: number, opts: { retry?: boolean } = {}): Promise<void> {
    const acc = this.available(id);
    if (!acc?.dir || !hasTokenFile(acc.dir) || !this.hostBin(acc.dir) || this.blocked(id)) return;
    const dir = acc.dir;
    const g = acc.generation;
    const run = (signal?: AbortSignal) => this.refreshLive(id, dir, g, pid, !!opts.retry, signal);
    if (this.quotaRunner) await this.quotaRunner(id, g, false, run);
    else await run();
  }

  private refreshLive(id: string, dir: string, g: number, pid: number | undefined, retryPort: boolean, signal?: AbortSignal) {
    const existing = this.probing.get(id);
    if (!this.quotaRunner && existing?.generation === g) return existing.promise;
    const at = this.now();
    const current = this.captureAccount(id);
    const getPids = (): readonly number[] => (pid !== undefined ? [pid] : (this.deps.livePids?.(id) ?? []));
    const p = (async () => {
      const retry = () => {
        if (pid !== undefined && this.deps.livePids && !this.deps.livePids(id).includes(pid)) return null;
        return getPids();
      };
      const st = await this.readLiveStatus(id, g, dir, getPids(), current, signal, retryPort ? retry : undefined);
      return !signal?.aborted && !!st && this.applyStatus(id, dir, g, at, current, { ok: true, email: st.email, quota: st.quota });
    })().catch(() => false).finally(() => {
      if (this.probing.get(id)?.promise === p) this.probing.delete(id);
    });
    this.probing.set(id, { generation: g, promise: p });
    return p;
  }

  private waitRetry(ms: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let done = false;
      const cancel = () => {
        if (done) return;
        done = true;
        clearTimeout(t);
        this.liveRetryCancels.delete(cancel);
        resolve(false);
      };
      const t = setTimeout(() => {
        if (done) return;
        done = true;
        this.liveRetryCancels.delete(cancel);
        resolve(true);
      }, ms);
      t.unref?.();
      this.liveRetryCancels.add(cancel);
    });
  }

  private trackCleanup(dir: string, fn: () => Promise<void>): Promise<void> {
    const key = pathKey(dir);
    const p = fn().catch(() => {});
    this.pendingCleanups.add(p);
    let set = this.dirCleanups.get(key);
    if (!set) this.dirCleanups.set(key, (set = new Set()));
    set.add(p);
    void p.finally(() => {
      this.pendingCleanups.delete(p);
      set.delete(p);
      if (set.size === 0) this.dirCleanups.delete(key);
    });
    return p;
  }

  /** kill 只发出退出请求。即使还没拿到会话 ID，也要等进程、状态读取和会话清理全部结束。 */
  private trackProbe(
    dir: string, proc: ChildProcess, use: AccountUseLease | null, cancel: () => void, testId?: string,
  ) {
    let closed = false;
    const probe = {
      sid: null as string | null,
      reading: null as Promise<void> | null,
      stop: () => {
        this.probeCancels.delete(cancel);
        if (!closed) killProc(proc);
      },
    };
    this.probeCancels.add(cancel);
    if (testId) this.drainingTests.add(testId);
    const exited = new Promise<void>((resolve) => {
      const done = () => {
        closed = true;
        proc.off('exit', done);
        proc.off('close', done);
        resolve();
      };
      proc.once('exit', done);
      proc.once('close', done);
    });
    void this.trackCleanup(dir, async () => {
      try {
        await exited;
        cancel();
        await probe.reading;
        if (probe.sid && isSessionUuid(probe.sid)) await safeCleanupProbeSession(dir, probe.sid);
      } finally {
        if (testId) this.drainingTests.delete(testId);
        use?.release();
      }
    });
    return probe;
  }

  /** 等待某账号目录上正在执行的探测会话清理完成，避免与目录删除冲突 */
  private async waitDirCleanups(dir: string): Promise<void> {
    const set = this.dirCleanups.get(pathKey(dir));
    if (!set || set.size === 0) return;
    await Promise.allSettled([...set]);
  }

  /** 等待所有已调度的探测后台清理完成（测试 / 验证用） */
  async waitCleanups(): Promise<void> {
    while (this.pendingCleanups.size > 0) {
      await Promise.allSettled([...this.pendingCleanups]);
    }
  }

  /**
   * 一次性起 agy acp 做 initialize + session/new，读出套餐、邮箱与额度后立刻结束进程，
   * 并清理本次探测留下的 conversations/<sid>.db* 与 brain/<sid>。
   */
  async probeDir(
    dir: string, signal?: AbortSignal, target?: { id: string; generation: number },
  ): Promise<ProbeResult> {
    if (this.disposed || signal?.aborted) return { kind: 'error' };
    if (!target && this.busy() && this.login?.loginDir === dir) return this.runProbe(dir, signal, { login: this.login });
    const id = target?.id ?? path.basename(dir);
    const current = this.captureAccount(id);
    if (!current()) return { kind: 'error' };
    const generation = target?.generation ?? this.available(id)?.generation;
    if (generation === undefined) return { kind: 'error' };
    return this.runProbe(dir, signal, { id, generation, current });
  }

  /** 进程和外层写回共用发起时的校验，短暂读失败也不能被当作一次有效刷新。 */
  private async runProbe(
    dir: string, signal: AbortSignal | undefined,
    target: { id: string; generation: number; current: () => boolean } | { login: LoginJob },
  ): Promise<ProbeResult> {
    const agyPath = this.hostBin(dir);
    if (!agyPath || this.disposed || signal?.aborted) return { kind: 'error' };
    const current = () => 'id' in target
      ? target.current() && this.available(target.id, target.generation)?.dir === dir
      : this.login === target.login && this.busy() && !target.login.finishing;
    if (!current()) return { kind: 'error' };
    if (proxyPending()) await waitProxyReady();
    if (this.disposed || signal?.aborted || !current()) return { kind: 'error' };
    const cwd = os.tmpdir();
    const logDir = path.join(dir, 'log');
    const use = 'id' in target ? acquireAccountUse(this.deps.store.accountDb, { family: 'agy', id: target.id }, 'collection') : null;
    if ('id' in target && !use) return { kind: 'error' };
    let proc: ChildProcess;
    try {
      const args = ['acp', ...agyAccountArgs(dir)];
      proc = (this.deps.spawnProbe ?? defaultSpawnProbe)(agyPath, args, agyAccountEnv(dir), cwd);
    } catch {
      use?.release();
      return { kind: 'error' };
    }

    return new Promise<ProbeResult>((resolve) => {
      let settled = false;
      const splitter = new LineSplitter();

      const writeMsg = (msg: Json) => {
        try {
          proc.stdin?.write(JSON.stringify(msg) + '\n');
        } catch { /* 由 close 处理 */ }
      };

      const finish = (r: ProbeResult) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        clearTimeout(timer);
        probe.stop();
        resolve(r);
      };

      const abort = () => finish({ kind: 'error' });
      const probe = this.trackProbe(dir, proc, use, abort);
      const timer = setTimeout(abort, this.probeTimeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      timer.unref?.();

      proc.stdin?.on('error', () => {});
      proc.stderr?.on('data', (d: Buffer | string) => {
        if (/Authentication required/i.test(d.toString())) finish({ kind: 'error' });
      });
      proc.stdout?.on('data', (d: Buffer | string) => {
        for (const line of splitter.push(d)) {
          if (settled || probe.reading) return;
          if (!current()) return abort();
          let m: Json;
          try {
            m = JSON.parse(line);
          } catch {
            continue;
          }
          if (!m || typeof m !== 'object') continue;
          if (m.id === 1) {
            if (m.error) return finish({ kind: 'error' });
            writeMsg({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd, mcpServers: [] } });
          } else if (m.id === 2) {
            if (m.error) return finish({ kind: 'error' });
            const sid = typeof m.result?.sessionId === 'string' && m.result.sessionId ? m.result.sessionId : undefined;
            if (sid) probe.sid = sid;
            const tier = m.result?._meta?.antigravity?.tier;
            const plan = typeof tier?.name === 'string' && tier.name.trim() ? tier.name.trim() : null;
            // 进程还活着：顺带从 language server 读邮箱与额度，再结束
            probe.reading = this.readStatus(logDir, proc.pid).then((st) => {
              if (settled || !current()) return abort();
              finish({
                kind: 'ok',
                plan,
                ...(sid ? { sessionId: sid } : {}),
                ...(st?.email ? { email: st.email } : {}),
                ...(st?.quota ? { quota: st.quota } : {}),
              });
            }).catch(abort);
            return;
          }
        }
      });
      proc.on('error', () => finish({ kind: 'error' }));
      proc.on('close', abort);
      if (signal?.aborted || this.disposed) return abort();

      writeMsg({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'cosyee', version: '1' },
        },
      });
    });
  }

  /** 从进程的 language server 读邮箱与额度；任何失败返回 null */
  private async readStatus(logDir: string, pid: number | undefined): Promise<AgyStatus | null> {
    if (this.deps.probeStatus) return this.deps.probeStatus(logDir, pid).catch(() => null);
    const port = findLsPort(logDir, pid);
    if (port === null) return null;
    return fetchAgyStatus(port, STATUS_TIMEOUT_MS, this.now()).catch(() => null);
  }

  /** 立即读取某账号最新额度（不走 TTL，优先存活委派进程，否则起一次性 probeDir），同时更新缓存 */
  private async refreshQuotaNow(id: string): Promise<AgyQuota | null> {
    if (this.disposed) return null;
    const acc = this.available(id);
    if (!acc?.dir || !hasTokenFile(acc.dir) || !this.hostBin(acc.dir)) return null;
    const g = acc.generation;
    const at = this.now();
    const current = this.captureAccount(id);
    if (!current()) return null;
    const pids = this.deps.livePids?.(id) ?? [];
    if (pids.length > 0) {
      const st = await this.readLiveStatus(id, g, acc.dir, pids, current);
      if (st) {
        if (!current()) return null;
        return this.applyStatus(id, acc.dir, g, at, current, { ok: true, email: st.email, quota: st.quota })
          ? st.quota ?? null : null;
      }
    }
    if (!current()) return null;
    const res = await this.runProbe(acc.dir, undefined, { id, generation: g, current });
    if (res.kind === 'ok' && current()) {
      return this.applyStatus(id, acc.dir, g, at, current, { ok: true, plan: res.plan, email: res.email, quota: res.quota })
        ? res.quota ?? null : null;
    }
    return null;
  }

  /**
   * 一次性连通性测试（不复用 probeDir 的 TTL 缓存，disabled 账号也允许，同账号并发去重）：
   * 起 agy acp → initialize → session/new → 挑最便宜的 Gemini 组低强度模型 → session/set_model →
   * 发固定英文短问候 → 收集回复并回读最新额度 → 杀进程并清理 conversations/brain 垃圾。
   */
  testAccount(id: string, signal?: AbortSignal): Promise<AgyTestResult> {
    return this.runTestAccount(id, true, signal);
  }

  private runTestAccount(id: string, manual: boolean, caller?: AbortSignal): Promise<AgyTestResult> {
    if (this.isLoggingIn(id)) return Promise.reject(new HttpError(409, '该账号正在登录'));
    const stored = this.find(id);
    if (stored && !this.usable(stored.dir)) return Promise.reject(this.wrongMode());
    const row = this.available(id, undefined, manual);
    if (!row?.dir) return Promise.reject(new HttpError(404, '账号不存在'));
    const blocked = this.blocked(id);
    if (blocked) return Promise.reject(new HttpError(409, blocked));
    const dir = row.dir;
    const agyPath = this.hostBin(dir);
    const testFn = this.vm(id) ? (this.deps.vmTest ?? this.deps.runTest) : this.deps.runTest;
    if (this.vm(id) && !testFn) return Promise.reject(new HttpError(503, '虚拟机引擎不可用'));
    if (!this.vm(id) && !agyPath) return Promise.reject(new HttpError(503, '没有安装 Antigravity CLI（agy）'));
    if (!hasTokenFile(dir)) return Promise.reject(new HttpError(400, '该账号还没有登录'));

    if (caller?.aborted) return Promise.reject(caller.reason);
    const existing = this.testing.get(id);
    if (existing) return existing.join(caller, () => this.runTestAccount(id, manual, caller));
    const controller = caller && new AbortController();
    const signal = controller?.signal;

    const key = { family: 'agy', id } as const;
    if (this.drainingTests.has(id)) return Promise.reject(new HttpError(409, '该账号暂不可用'));
    const g = row.generation;
    const valid = this.captureTask(id, manual);
    const current = () => !signal?.aborted && valid();
    const p = this.execEngineTest(id, dir, g, manual, current, testFn && ((accountId, timeout) => testFn(accountId, timeout, signal)))
      .then((res) => {
        if (!current()) return { ok: false, model: '', ms: res.ms, error: '测试已失效', quota: null };
        if (this.available(id, g, true)) {
          if (manual) this.resetProbe.noteManualTest(id, res);
          const at = this.now();
          const lastTest = { at, ok: res.ok, model: res.model, ms: res.ms };
          this.deps.store.accountDb.write([{
            op: 'observe', key, generation: g, value: { at, lastTest },
          }]);
        }
        return res;
      })
      .finally(() => {
        if (this.testing.get(id)?.work === p) this.testing.delete(id);
      });
    return SharedProbe.start(this.testing, id, p, controller, caller);
  }

  private async execEngineTest(
    id: string,
    dir: string,
    gen: number,
    manual: boolean,
    current: () => boolean,
    testFn: ((id: string, timeoutMs: number) => Promise<Omit<AgyTestResult, 'quota'>>) | undefined,
  ): Promise<AgyTestResult> {
    const startMs = this.now();
    const db = this.deps.store.accountDb;
    const key = { family: 'agy', id } as const;
    const use = manual && db.get(key)?.disabled ? acquireAccountDiagnosticUse(db, key) : acquireAccountUse(db, key);
    if (!use) throw new HttpError(409, '该账号暂不可用');
    try {
      if (!testFn) {
        return {
          ok: false, model: '', ms: Math.max(0, this.now() - startMs),
          error: 'Antigravity 连通性测试不可用', quota: this.cache.get(id)?.quota ?? null,
        };
      }
      const res = await testFn(id, this.testTimeoutMs);
      let quota: AgyQuota | null = this.cache.get(id)?.quota ?? null;
      if (res.ok && !this.vm(id) && this.deps.readTestQuota && current()) {
        const freshQuota = await this.deps.readTestQuota(id).catch(() => null);
        if (freshQuota && current()) {
          this.applyStatus(id, dir, gen, startMs, current, { ok: true, quota: freshQuota }, 'test');
          quota = freshQuota;
        }
      }
      return { ...res, quota };
    } finally {
      use.release();
    }
  }

  /** 只允许账号目录自己的普通开关文件，异常时不恢复或修改计划。 */
  private probeSwitch(dir: string): boolean | undefined {
    try {
      const file = fs.lstatSync(path.join(dir, RESET_PROBE_FILE), { throwIfNoEntry: false });
      if (!file) return false;
      if (file.isFile() && file.nlink === 1) return readResetProbeEnabled(dir);
    } catch { return; }
  }

  private probeGeneration(id: string): number | undefined {
    try {
      const row = this.available(id);
      if (!row || row.hiddenIdentity) return;
      assertAccountAvailable(this.deps.store.accountDb, { family: 'agy', id });
      const owner = this.probeOwners.get(id);
      if (owner?.generation === row.generation && !owner.current()) return;
      return row.generation;
    } catch { return; } // 关库后的定时器不能再发起任务。
  }

  /** 重置状态独立计时，只比较实际可入库的白名单字段。 */
  private probeChange(id: string, generation: number, old: AccountObservation | undefined,
    status: AgyResetProbeStatus, now: number): AccountChange | undefined {
    const at = Math.max(now, (old?.resetProbeAt ?? -1) + 1);
    const resetProbe = mergeObservation('agy', undefined, { at, resetProbe: status }).resetProbe;
    if (!resetProbe || isDeepStrictEqual(old?.resetProbe, resetProbe)) return;
    return { op: 'observe', key: { family: 'agy', id }, generation, value: { at, resetProbe } };
  }

  private observeResetProbe(id: string, generation?: number): void {
    if (generation === undefined || this.disposed) return;
    const status = this.resetProbe.statusOf(id);
    if (this.probeGeneration(id) !== generation) return;
    const row = this.available(id, generation);
    if (!row || row.hiddenIdentity) return;
    const change = this.probeChange(id, generation, row.observation, status, this.now());
    if (status.state === 'idle' && !status.enabled) this.probeOwners.delete(id);
    if (!change || !this.deps.store.accountDb.write([change])) return;
    this.deps.onChanged?.();
  }

  private probeTarget(id: string, start: boolean): { dir: string; generation: number } {
    const row = this.available(id);
    if (!row || row.hiddenIdentity) {
      if (!this.disposed && !this.deps.store.accountDb.get({ family: 'agy', id })) throw new HttpError(404, '账号不存在');
      throw new HttpError(409, '该账号暂不可用');
    }
    const dir = row.dir;
    assertAccountAvailable(this.deps.store.accountDb, { family: 'agy', id });
    if (!dir || !lstat(dir)?.isDirectory()) throw new HttpError(404, '账号不存在');
    if (start && this.vm(id)) throw new HttpError(409, '虚拟机里的账号还不支持重置探测');
    const blocked = start ? this.blocked(id) : undefined;
    if (blocked) throw new HttpError(409, blocked);
    if (start && !hasTokenFile(dir)) throw new HttpError(400, '该账号还没有登录');
    const owner = this.probeOwners.get(id);
    if (owner && (owner.generation !== row.generation || !owner.current())) {
      this.resetProbe.remove(id);
      this.probeOwners.delete(id);
    }
    if (start && !this.probeOwners.has(id)) {
      const current = this.captureAccount(id);
      if (!current()) throw new HttpError(409, '该账号暂不可用');
      this.probeOwners.set(id, { generation: row.generation, current });
    }
    return { dir, generation: row.generation };
  }

  /** 增量请求不读取列表。旧调用方读取或序列化回执时才生成一次。 */
  private listReceipt(): AgyAccountList {
    let value: AgyAccountList | undefined;
    const read = () => value ??= this.list({ probe: false });
    return {
      get installed() { return read().installed; },
      get list() { return read().list; },
      get login() { return read().login; },
      get duplicates() { return read().duplicates; },
    };
  }

  setResetProbe(id: string, enabled: boolean): AgyAccountList {
    const { dir, generation } = this.probeTarget(id, enabled);
    const status = this.resetProbe.statusOf(id);
    try {
      const saved = this.probeSwitch(dir);
      if (saved === undefined) throw new Error();
      if (saved !== enabled) {
        writeResetProbeEnabled(dir, enabled);
        if (this.probeSwitch(dir) !== enabled) throw new Error();
      }
    } catch { throw new HttpError(500, '无法保存重置探测开关'); }
    if (this.probeGeneration(id) !== generation) throw new HttpError(409, '该账号暂不可用');
    if (status.enabled !== enabled || (enabled && status.state === 'idle')) {
      this.resetProbe.setEnabled(id, enabled);
    } else {
      this.observeResetProbe(id, generation);
    }
    return this.listReceipt();
  }

  runResetProbe(id: string): AgyResetProbeStatus {
    this.probeTarget(id, true);
    if (!this.resolveFn()) throw new HttpError(503, '没有安装 Antigravity CLI（agy）');
    return this.resetProbe.runNow(id);
  }

  clearActive(): Promise<void> {
    return this.serial(async () => {
      if (this.s.active === null) return;
      this.deps.store.accountDb.write([{ op: 'active', family: 'agy', id: null }]);
      this.deps.onChanged?.();
    });
  }

  /** 切换当前账号：只影响新的委派任务，不停任何进程 */
  switchTo(id: string): Promise<void> {
    return this.serial(async () => {
      const a = this.find(id);
      if (!a) throw new HttpError(404, '账号不存在');
      if (!this.usable(a.dir)) throw this.wrongMode();
      if (!fs.existsSync(a.dir)) throw new HttpError(410, '账号的数据目录不存在了，请移除后重新添加');
      if (this.deps.store.isAccountDisabled('agy', id)) throw new HttpError(400, '该账号已停用，先启用再切换');
      if (!hasTokenFile(a.dir)) throw new HttpError(400, '该账号还没有登录');
      if (id === this.activeId() && this.s.active === id) return;
      this.deps.store.accountDb.write([{ op: 'active', family: 'agy', id }]);
      this.deps.onChanged?.();
    });
  }

  setLabel(id: string, label: unknown): void {
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    this.deps.store.accountDb.write([{ op: 'patch', key: { family: 'agy', id }, patch: { label: cleanLabel(label) } }]);
    this.deps.onChanged?.();
  }

  /** 某账号正在执行的委派任务数 */
  runningCount(id: string): number {
    return this.deps.running?.(id) ?? 0;
  }

  private inUse(id: string, job?: LoginJob): boolean {
    return this.testing.has(id) || this.drainingTests.has(id) || this.runningCount(id) > 0 || !!this.deps.occupied?.(id)
      || accountUseCount(this.deps.store.accountDb, { family: 'agy', id }, 'operation') > (job?.use ? 1 : 0);
  }

  /** 移除当前账号时，优先回落到最早添加且可用的账号。 */
  private removeOne(id: string): void {
    if (!this.find(id)) throw new HttpError(404, '账号不存在');
    if (this.isLoggingIn(id)) throw new HttpError(409, '该账号正在登录');
    if (this.inUse(id) || this.deps.stopAccount?.(id) === false) {
      throw new HttpError(409, '该账号还有任务正在执行，请等它们结束后再移除');
    }
    const changes: AccountChange[] = [{ op: 'remove', key: { family: 'agy', id }, at: this.now() }];
    if (this.activeId() === id) {
      const next = this.s.list.find(a => a.id !== id && a.id !== 'default' && this.usable(a.dir)
        && !this.deps.store.isAccountDisabled('agy', a.id) && hasTokenFile(a.dir));
      changes.push({ op: 'active', family: 'agy', id: next?.id ?? null });
    }
    this.deps.store.accountDb.write(changes);
    this.probing.delete(id);
    this.cache.delete(id);
    this.resetProbe.remove(id);
  }

  remove(id: string, _opts?: { force?: boolean }): Promise<void> {
    return this.serial(async () => {
      this.removeOne(id);
      this.deps.onChanged?.();
    });
  }

  /**
   * 清理 list() 去重时隐藏的重复账号条目：按与 remove() 相同的规则逐条移除，
   * 正在登录 / 有执行中委派任务等不可删的跳过并计入 skipped，不抛错。
   */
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

  private wrongMode(): HttpError {
    return new HttpError(400, '请先选择运行位置，并确认账号目录与运行位置一致');
  }

  private active(): boolean {
    const st = this.login?.state.status;
    return st === 'starting' || st === 'waiting';
  }

  /** 虚拟机登录停止后对外立即结束，但进程退出、凭据恢复之前仍独占账号目录 */
  private busy(): boolean {
    return this.active() || this.login?.vm?.settled === false;
  }

  currentLogin(): AccountLogin | null {
    return this.login && this.active() ? { ...this.login.state } : null;
  }

  getLogin(loginId: string): AccountLogin {
    if (!this.login || this.login.state.loginId !== loginId) throw new HttpError(404, '登录已结束或不存在');
    return { ...this.login.state };
  }

  private reloginTarget(id: string, job?: LoginJob) {
    if (!ACCOUNT_ID_RE.test(id) || id === 'default') throw new HttpError(404, '账号不存在');
    const row = this.deps.store.accountDb.get({ family: 'agy', id });
    const dir = row?.dir;
    if (!row || row.removedAt !== null || !dir) throw new HttpError(404, '账号不存在');
    if (row.disabled) throw new HttpError(409, '该账号已停用');
    if (this.inUse(id, job) || this.probing.has(id) || this.dirCleanups.has(pathKey(dir))
      || accountUseCount(this.deps.store.accountDb, { family: 'agy', id }, 'collection') > 0) {
      throw new HttpError(409, '该账号有任务正在执行，请稍后再登录');
    }
    if (job && ((!job.attempt && this.login !== job) || this.disposed || job.abortReason || job.target !== id
      || job.original?.generation !== row.generation || job.original.dir !== dir)) {
      throw new HttpError(409, '登录已失效');
    }
    return { dir, generation: row.generation, identityHash: row.identityHash };
  }

  /** 添加账号（不传 accountId）或重新登录：后台运行 agy acp --login，不弹浏览器，等待粘贴授权码 */
  startLogin(opts: { place?: unknown; label?: unknown; accountId?: unknown }): AccountLogin {
    return this.launchLogin(opts);
  }

  reloginProblem(id: string): string | null {
    const row = this.deps.store.accountDb.get({ family: 'agy', id });
    if (!row || row.removedAt !== null) return '账号不存在';
    if (id === 'default') return '本机默认账号请在命令行重新登录';
    if (!row.dir || !lstat(row.dir)?.isDirectory()) return '账号的配置目录不存在了，请移除后重新添加';
    return this.usable(row.dir, id) ? null : this.wrongMode().message;
  }

  async inspectAccountDir(dir: string, _place: LoginCommit['place']): Promise<AdapterInspection> {
    const sample = localLoginSample(dir, this.now());
    return { loggedIn: sample?.login?.status === 'loggedIn', identityHash: hashEmail(sample?.email), emailHint: sample?.email };
  }

  async beginAccountLogin(ctx: AdapterLoginContext): Promise<AdapterLoginHandle> {
    ctx.signal.throwIfAborted();
    if (ctx.method && ctx.method !== 'oauth') throw new HttpError(400, '不支持的登录方式');
    let finish!: AgyAttempt['finish'];
    const result = new Promise<AdapterLoginOutcome | undefined>(resolve => { finish = resolve; });
    const state = this.launchLogin({ label: ctx.label, accountId: ctx.mode === 'relogin' ? ctx.accountId : undefined }, { ctx, finish });
    const job = this.login!;
    const stop = () => this.cancelLogin(state.loginId);
    ctx.signal.addEventListener('abort', stop, { once: true });
    if (ctx.signal.aborted) stop();
    const ended = result.then(() => { ctx.signal.removeEventListener('abort', stop); });
    const cancel = () => { stop(); return ended; };
    return { done: result.then(outcome => {
      if (!outcome) throw new Error(job.state.error ?? '登录失败');
      return outcome;
    }), submitCode: code => this.submitCode(state.loginId, code), cancel, cleanup: cancel };
  }

  private launchLogin(opts: { place?: unknown; label?: unknown; accountId?: unknown }, attempt?: AgyAttempt): AccountLogin {
    const ctx = attempt?.ctx;
    if ((this.busy() || this.login?.closing) && ctx) throw fault('CONFLICT', '已有一个登录正在进行，请完成或取消后再试', { retryable: true });
    if (this.disposed) throw new HttpError(409, '服务已关闭');
    if (this.busy()) throw new HttpError(409, '已有一个登录正在进行');

    let target: string | null = null;
    if (opts.accountId !== undefined && opts.accountId !== null) {
      if (typeof opts.accountId !== 'string') throw new HttpError(400, 'accountId 不合法');
      target = opts.accountId;
    }
    const vm = ctx ? ctx.route.place === 'vm' : target !== null ? this.vm(target) : opts.place === 'vm';
    if (vm) return this.startVmLogin(target, opts.label, attempt);
    const agyPath = this.resolveFn();
    if (!agyPath) throw new HttpError(503, '没有安装 Antigravity CLI（agy）');
    const blocked = target !== null ? this.blocked(target) : undefined;
    if (blocked) throw new HttpError(409, blocked);
    const original = target !== null ? this.reloginTarget(target) : null;
    if (original && (ctx ? original.dir !== ctx.dir || isIsolatedDir(original.dir, 'agy') : !this.usable(original.dir))) throw this.wrongMode();
    // 重新登录也先登录到临时目录，成功后再只替换令牌文件，失败不破坏原登录与会话记录
    const loginDir = ctx && !target ? ctx.dir : allocateStagingDir({ root: agyAccountsRoot(), family: 'agy', db: this.deps.store.accountDb, mark: !!ctx }).dir;

    const state: AccountLogin = { loginId: newId(), status: 'starting', url: null, accountId: target, error: null };
    const job: LoginJob = {
      attempt, state,
      proc: null,
      loginDir,
      target,
      original,
      label: cleanLabel(opts.label),
      output: '',
      identityHash: null,
      codeSubmitted: false,
      timer: null,
      cancelTimer: null,
      finishing: false,
      abortReason: null,
    };

    const args = ['acp', '--login', ...agyAccountArgs(loginDir)];
    const env = agyLoginEnv(loginDir);
    let proc: ChildProcess;
    try {
      if (target !== null) {
        const use = acquireAccountUse(this.deps.store.accountDb, { family: 'agy', id: target });
        if (!use) throw new HttpError(409, '该账号暂不可用');
        job.use = use;
      }
      proc = (this.deps.spawnLogin ?? defaultSpawnLogin)(agyPath, args, env);
    } catch (e) {
      job.use?.release();
      if (!ctx || target) void this.cleanupLoginDir(loginDir, agyAccountsRoot());
      if (e instanceof HttpError) throw e;
      throw new HttpError(500, '无法启动 agy 登录进程');
    }
    job.proc = proc;
    this.login = job;

    this.watchLogin(job, proc, url => url);
    proc.on('error', () => {
      if (ctx) { job.abortReason = '启动登录进程失败'; killProc(proc); }
      else void this.finishLogin(job, null, '启动登录进程失败');
    });
    proc.once('close', (code) => {
      job.closing = false;
      if (job.cancelTimer) clearTimeout(job.cancelTimer);
      if (ctx) void this.finishAttempt(job, job.abortReason ?? this.loginFailure(job, code));
      else void this.finishLogin(job, code, null);
    });
    if (ctx) return { ...state };
    job.timer = setTimeout(() => {
      void this.finishLogin(job, null, '登录超时');
      if (job.proc) killProc(job.proc);
    }, this.loginTimeoutMs);
    job.timer.unref?.();
    return { ...state };
  }

  /** 从登录命令的输出里等登录地址，expose 决定界面拿到什么地址 */
  private watchLogin(job: LoginJob, proc: ChildProcess, expose: (url: string) => string): void {
    const { state } = job;
    job.proc = proc;
    const onData = (d: Buffer | string) => {
      if (job.finishing || job.abortReason) return;
      const chunk = d.toString('utf8');
      if (job.output.length < OUTPUT_MAX) job.output += chunk;
      const cleanAll = stripAnsi(job.output);
      if (!state.url) {
        const url = findAgyLoginUrl(cleanAll) ?? findAgyLoginUrl(job.output);
        if (url) {
          state.url = expose(url);
          state.status = 'waiting';
          job.attempt?.ctx.onWaiting({ url: state.url, authCode: 'required' });
        }
      }
      if (!job.identityHash) {
        const h = extractIdentityHash(cleanAll);
        if (h) job.identityHash = h;
      }
    };

    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.stdin?.on('error', () => {});
  }

  /** 只登记独立目录，不启动进程、不发请求 */
  private createPending(label: unknown): string {
    const dir = allocateStagingDir({ root: isolatedAccountsRoot('agy'), family: 'agy', db: this.deps.store.accountDb, mark: false }).dir;
    const id = path.basename(dir);
    const at = this.now();
    try {
      if (!isIsolatedDir(dir, 'agy')) throw new Error('账号目录无效');
      this.deps.store.accountDb.write([
        { op: 'add', family: 'agy', account: { id, label: cleanLabel(label), dir, createdAt: at } },
        { op: 'observe', key: { family: 'agy', id }, generation: 1, value: { at, login: { status: 'loggedOut' } } },
      ]);
    } catch {
      void this.cleanupLoginDir(dir);
      throw new HttpError(500, '无法创建待登录账号');
    }
    this.deps.onChanged?.();
    return id;
  }

  private startVmLogin(target: string | null, label: unknown, attempt?: AgyAttempt): AccountLogin {
    const ctx = attempt?.ctx;
    if (target === null && !ctx) {
      // 登录必须走账号自己的网络，新账号还没有选，所以先登记
      return { loginId: newId(), status: 'failed', url: null, accountId: this.createPending(label),
        error: '账号已添加，还没有登录。请到「虚拟机与网络」给它选择网络，再点重新登录' };
    }
    const id = target ?? ctx!.accountId;
    const original = target ? this.reloginTarget(target) : null;
    if (original && (ctx ? original.dir !== ctx.dir || !isIsolatedDir(original.dir, 'agy') : !this.usable(original.dir))) throw this.wrongMode();
    const vm = this.deps.vmLogin;
    if (!vm || (!ctx && !vm.ready(id))) throw new HttpError(409, '请先到「虚拟机与网络」给这个账号选择网络，再重新登录');
    const use = target ? acquireAccountUse(this.deps.store.accountDb, { family: 'agy', id }) : undefined;
    if (target && !use) throw new HttpError(409, '该账号暂不可用');
    const abort = new AbortController();
    const job: LoginJob = {
      state: { loginId: newId(), status: 'starting', url: null, accountId: target, error: null },
      attempt, proc: null, loginDir: ctx?.dir ?? original!.dir, target, original, use: use ?? undefined, label: cleanLabel(label), output: '', identityHash: null,
      codeSubmitted: false, timer: null, cancelTimer: null, finishing: false, abortReason: null,
      vm: { settled: false, stop: () => abort.abort() },
    };
    this.login = job;
    void this.runVmLogin(job, id, vm, abort);
    return { ...job.state };
  }

  private async runVmLogin(job: LoginJob, id: string, vm: NonNullable<AgyAccountsDeps['vmLogin']>, abort: AbortController): Promise<void> {
    const { signal } = abort;
    const limit = (ms: number) => {
      if (job.attempt) return;
      if (job.timer) clearTimeout(job.timer);
      job.timer = setTimeout(() => this.stopVmLogin(job, '登录超时'), ms);
      job.timer.unref?.();
    };
    limit(VM_START_TIMEOUT_MS);
    let failure: string | null = null;
    let endPage: (() => Promise<void>) | undefined;
    try {
      if (job.target) {
        stashAuth(job.loginDir);
        job.vm!.stashed = true;
      }
      const proc = await vm.start(id, signal);
      const stop = () => { void proc.stop().catch(() => {}); };
      job.vm!.stop = () => { abort.abort(); stop(); };
      if (signal.aborted) stop();
      else {
        let page: string | null = null;
        try {
          const shown = vm.page({ accountId: id, label: job.label || this.find(id)?.label || id, loginId: job.state.loginId, flowId: job.attempt?.ctx.flowId, page: () => page });
          endPage = shown.end;
          this.watchLogin(job, proc.child, url => { page = url; return shown.url; });
          limit(this.loginTimeoutMs);
        } catch {
          failure = '无法打开虚拟机登录页面';
          stop();
        }
      }
      const { code } = await proc.exited.catch(async e => {
        const closed = new Promise<void>(resolve => proc.child.once('close', () => resolve()));
        stop();
        await closed;
        throw e;
      });
      failure ??= this.loginFailure(job, code);
    } catch (e) {
      failure = e instanceof EngineFault ? e.message : '无法在虚拟机里登录 Antigravity';
    }
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
    if (job.attempt) {
      await endPage?.().catch(() => {});
      return this.finishAttempt(job, job.abortReason ?? failure);
    }
    failure = job.abortReason ?? failure;
    if (failure === null) {
      try {
        const { email, hash, duplicate } = this.loginIdentity(job);
        if (duplicate) failure = '这个账号已经添加过了';
        else {
          this.prepareLogin(job, hash, email).commitAccount();
        }
      } catch { failure = '更新登录凭据失败'; }
    }
    try {
      if (failure !== null) {
        if (job.vm!.stashed) restoreAuth(job.loginDir);
      } else for (const name of AUTH_FILES) fs.rmSync(stashOf(job.loginDir, name), { force: true });
    } catch {
      if (failure !== null) failure = '登录失败，恢复原登录状态失败';
    }
    emailCache.delete(pathKey(path.join(job.loginDir, TOKEN_FILE)));
    if (failure === null) this.cache.delete(id);
    void endPage?.().catch(() => {});
    job.output = '';
    job.proc = null;
    job.state.url = null;
    job.state.status = failure === null ? 'done' : 'failed';
    job.state.error = failure;
    job.vm!.settled = true;
    try { job.use?.release(); } catch { /* 关停时账号库可能已关闭 */ }
    if (failure === null) this.deps.onChanged?.();
  }

  private stopVmLogin(job: LoginJob, reason: string): void {
    if (!job.vm || job.vm.settled || job.abortReason) return;
    job.abortReason = reason;
    job.state.status = 'failed';
    job.state.url = null;
    job.state.error = reason;
    job.vm.stop();
  }

  /** 登录命令退出后是否真的登录成功，成功返回 null */
  private loginFailure(job: LoginJob, code: number | null): string | null {
    const output = stripAnsi(job.output);
    if (code !== 0) {
      return /invalid_grant|Malformed auth code|token exchange failed/i.test(output)
        ? '授权码无效或已过期，请重新登录' : '登录进程异常退出';
    }
    if (this.disposed) return '服务已关闭';
    // 退出码 0：令牌文件写出来了才算登录成功（agy 没填授权码就回车也会以 0 退出）
    if (hasTokenFile(job.loginDir)) return null;
    return /login cancelled/i.test(output) ? '没有填写授权码，登录已取消' : '登录没有完成';
  }

  private loginIdentity(job: LoginJob) {
    const email = readTokenEmail(job.loginDir);
    const hash = hashEmail(email) ?? job.identityHash;
    const duplicate = !job.attempt && !!hash && this.s.list.some(a => a.id !== job.target && this.vm(a.id) === !!job.vm && this.usable(a.dir) && this.identityHashOf(a) === hash);
    return { email, hash, duplicate };
  }

  private saveRelogin(id: string, job: LoginJob, hash: string | null, email: string | null): void {
    const key = { family: 'agy', id } as const;
    const at = this.now();
    const db = this.deps.store.accountDb;
    const revision = db.revision;
    const row = this.reloginTarget(id, job);
    db.write([
      (row.identityHash ?? null) !== hash ? { op: 'patch', key, patch: { identityHash: hash } } : { op: 'invalidate', key },
      { op: 'observe', key, generation: row.generation + 1, value: { at, login: { status: 'loggedIn', lastLoginAt: at }, email } },
    ], revision);
  }

  /** 把浏览器页面上的授权码或完整回调 URL 写入 stdin（每次登录只允许提交一次） */
  submitCode(loginId: string, code: unknown): void {
    const job = this.login;
    if (!job || job.state.loginId !== loginId || !this.active() || job.finishing) {
      throw new HttpError(404, '登录已结束或不存在');
    }
    if (job.codeSubmitted) throw new HttpError(409, '已提交授权码，请等待登录完成');
    const c = typeof code === 'string' ? code.trim() : '';
    if (!c || c.length > 2000 || /[\r\n\x00-\x1f]/.test(c)) throw new HttpError(400, '授权码不合法');
    const stdin = job.proc?.stdin;
    if (!stdin || stdin.destroyed) throw new HttpError(409, '登录进程已退出');
    job.codeSubmitted = true;
    stdin.write(c + '\n');
  }

  cancelLogin(loginId: string): void {
    const job = this.login;
    if (!job || job.state.loginId !== loginId) return;
    if (job.vm) return this.stopVmLogin(job, '已取消');
    if (this.busy() && !job.abortReason) {
      job.abortReason = '已取消';
      const proc = job.proc;
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        job.cancelTimer = setTimeout(() => {
          job.cancelTimer = null;
          killProc(proc);
        }, CANCEL_KILL_GRACE_MS);
        job.cancelTimer.unref?.();
        try { proc.stdin?.end(); } catch { /* 等待强制结束 */ }
      }
      if (!job.attempt) void this.finishLogin(job, null, '已取消');
    }
  }

  private async finishLogin(job: LoginJob, code: number | null, error: string | null): Promise<void> {
    const st = job.state;
    const isTerminal = (): boolean => job.state.status === 'done' || job.state.status === 'failed';
    if (isTerminal()) return;
    // 换入期间只记录中断原因，原任务完成提交或回滚前不能放行下一次登录。
    if (job.finishing) {
      if (error !== null) job.abortReason ??= error;
      return;
    }
    job.finishing = true;
    const stopTimer = () => {
      if (job.timer) clearTimeout(job.timer);
      job.timer = null;
    };
    if (job.cancelTimer && (job.proc?.exitCode !== null || job.proc?.signalCode !== null)) {
      clearTimeout(job.cancelTimer);
      job.cancelTimer = null;
    }

    const cleanupTemp = () => {
      const p = job.proc;
      if (p && p.exitCode === null && p.signalCode === null) {
        job.closing = true;
        p.once('close', () => {
          if (job.cancelTimer) {
            clearTimeout(job.cancelTimer);
            job.cancelTimer = null;
          }
          void this.cleanupLoginDir(job.loginDir);
        });
      } else {
        void this.cleanupLoginDir(job.loginDir);
      }
    };

    const fail = (msg: string) => {
      if (isTerminal()) return;
      stopTimer();
      job.use?.release();
      st.status = 'failed';
      st.error = msg;
      cleanupTemp();
    };

    const failure = job.abortReason ?? error;
    if (failure !== null) return fail(failure);
    const invalid = this.loginFailure(job, code);
    if (invalid !== null) return fail(invalid);

    const { email, hash, duplicate } = this.loginIdentity(job);
    const prepared = this.prepareLogin(job, hash, email);
    if (duplicate) {
      return fail('这个账号已经添加过了');
    }

    if (job.target) {
      const id = job.target;
      try {
        // 旧入口在 close 回调内同步报告失效，不能等异步换入拒绝后再更新状态。
        this.reloginTarget(id, job);
        await prepared.swapCredentials!(() => { prepared.commitAccount(); stopTimer(); });
      } catch (e) {
        return fail(e instanceof AuthFileRollbackError ? e.message : job.abortReason ?? '更新登录凭据失败');
      }
      this.cache.delete(id);
      emailCache.delete(pathKey(path.join(job.original!.dir, TOKEN_FILE)));
      void this.cleanupLoginDir(job.loginDir);
      job.use?.release();
      st.status = 'done';
      st.error = null;
      this.deps.onChanged?.();
      return;
    }

    // 添加新账号
    const db = this.deps.store.accountDb;
    const dir = job.loginDir;
    const id = path.basename(dir);
    if (db.hasReservedId({ family: 'agy', id }) || db.hasReservedDir(dir)) {
      return fail('账号目录冲突，请重试');
    }
    try {
      prepared.commitAccount();
    } catch {
      return fail('保存登录状态失败');
    }
    stopTimer();
    st.accountId = id;
    st.status = 'done';
    st.error = null;
    this.deps.onChanged?.();
  }

  private async finishAttempt(job: LoginJob, failure: string | null): Promise<void> {
    const { finish } = job.attempt!;
    job.finishing = true;
    const root = job.vm ? isolatedAccountsRoot('agy') : agyAccountsRoot();
    let temp = job.target && !job.vm ? job.loginDir : undefined;
    let outcome: AdapterLoginOutcome | undefined;
    try {
      if (job.vm?.stashed && job.target) {
        // 虚拟机只能写原目录。把已完成的登录移到暂存目录后，立即还原原凭据。
        try {
          if (!failure) {
            temp = allocateStagingDir({ root, family: 'agy', db: this.deps.store.accountDb }).dir;
            for (const name of AUTH_FILES) {
              const file = path.join(job.loginDir, name);
              if (lstat(file)) fs.renameSync(file, path.join(temp, name));
            }
          }
        } finally { restoreAuth(job.loginDir); }
        if (temp) job.loginDir = temp;
      }
      if (!failure) {
        if (localLoginSample(job.loginDir, this.now())?.login?.status !== 'loggedIn') throw new Error('登录没有完成');
        const { email, hash } = this.loginIdentity(job);
        if (!hash) failure = '登录没有完成（无法确认账号身份）';
        else {
          const previousIdentityHash = job.target ? this.reloginTarget(job.target, job).identityHash ?? hashEmail(readTokenEmail(job.original!.dir)) : null;
          outcome = { ...this.prepareLogin(job, hash, email), previousIdentityHash };
        }
      }
    } catch { failure = '更新登录凭据失败'; }
    try { job.use?.release(); } catch { /* 关停时账号库可能已关闭 */ }
    job.use = undefined;
    job.proc = null;
    job.output = '';
    if (job.vm) job.vm.settled = true;
    Object.assign(job.state, { status: failure ? 'failed' : 'done', error: failure, url: null });
    try {
      if (temp && !outcome) await this.cleanupLoginDir(temp, root);
    } finally {
      if (this.login === job) this.login = null;
      finish(outcome);
    }
  }

  private prepareLogin(job: LoginJob, hash: string | null, email: string | null) {
    const ctx = job.attempt?.ctx;
    const db = this.deps.store.accountDb;
    const dir = job.original?.dir ?? job.loginDir;
    const id = job.target ?? ctx?.accountId ?? path.basename(dir);
    const commitAccount = (commit?: LoginCommit) => {
      if (this.disposed || ctx?.signal.aborted) throw new Error('登录已结束');
      if (job.target) {
        this.reloginTarget(id, job);
        this.deps.resetAccount?.(id);
        return this.saveRelogin(id, job, hash, email);
      }
      const at = this.now();
      const changes: AccountChange[] = [{ op: 'observe', key: { family: 'agy', id }, generation: 1, value: {
        at, login: { status: 'loggedIn', lastLoginAt: at }, email,
      } }];
      if (!this.s.active) changes.push({ op: 'active', family: 'agy', id: this.activeId() ?? id });
      commitStagedAccount(db, { op: 'add', family: 'agy', account: {
        id, label: job.label, dir, createdAt: at, ...(hash ? { identityHash: hash } : {}),
      } }, changes, commit);
    };
    const discard = () => this.cleanupLoginDir(job.loginDir, job.vm ? isolatedAccountsRoot('agy') : agyAccountsRoot()).catch(() => {});
    if (ctx && job.target) ctx.signal.addEventListener('abort', discard, { once: true });
    const swapCredentials = job.target ? async (commit: () => void) => {
      ctx?.signal.removeEventListener('abort', discard);
      try {
        this.reloginTarget(id, job);
        this.deps.resetAccount?.(id);
        // 部分版本只写令牌，不能沿用旧的认证状态。
        const hasState = lstat(path.join(job.loginDir, AUTH_STATE_FILE));
        const names = hasState ? AUTH_FILES : [TOKEN_FILE];
        this.reloginTarget(id, job);
        await replaceAuthFiles(job.loginDir, dir, names, names, commit, hasState ? [] : [AUTH_STATE_FILE]);
      } finally { if (ctx) await discard(); }
    } : undefined;
    return { dir, label: job.label, identityHash: hash, canCompareIdentity: true, emailHint: email, commitAccount, swapCredentials,
      afterCommit: () => {
        this.cache.delete(id);
        emailCache.delete(pathKey(path.join(dir, TOKEN_FILE)));
        this.deps.onChanged?.();
      } };
  }

  private async cleanupLoginDir(dir: string, root = this.isolated(dir) ? isolatedAccountsRoot('agy') : agyAccountsRoot()): Promise<void> {
    emailCache.delete(pathKey(path.join(dir, TOKEN_FILE)));
    await this.waitDirCleanups(dir);
    await discardStagingDir({ dir, root, family: 'agy', db: () => this.deps.store.accountDb });
  }

  /** 服务关闭时：结束进行中的登录与探测进程，停止重置探测调度，并触发探测残留清理 */
  dispose(): void {
    this.disposed = true;
    this.resetProbe.dispose();
    this.probeOwners.clear();
    for (const cancel of [...this.liveRetryCancels]) cancel();
    this.liveRetryCancels.clear();
    if (this.login?.vm) this.stopVmLogin(this.login, '服务已关闭');
    else if (this.login && this.busy()) {
      this.login.abortReason = '服务已关闭';
      if (this.login.cancelTimer) {
        clearTimeout(this.login.cancelTimer);
        this.login.cancelTimer = null;
      }
      if (!this.login.attempt) void this.finishLogin(this.login, null, '服务已关闭');
      if (this.login.proc) killProc(this.login.proc);
    }
    for (const fn of [...this.probeCancels]) fn();
    this.probeCancels.clear();
  }
}
