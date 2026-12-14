// Antigravity CLI（agy）多账号管理：只管在 Cosyee 里登录的账号，不接管本机 agy 自己的登录。
// 每个账号一个独立数据目录（~/.cosyee/agy-accounts/<id>），通过 --gemini-dir <root> --app-data-dir <id>
// 与 AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 隔离，令牌存在该目录的 antigravity-oauth-token 文件里。
// 登录态以令牌文件是否存在为准；邮箱优先读令牌文件的 id_token_email，探测结果可作补充，不落盘。
// 套餐与额度仅放内存缓存：有存活委派进程时直接读它的 language server，没有时后台起一次性 agy acp 探测并清理空会话。
// 列表与日志绝不下发 / 记录令牌、授权码；判重只存邮箱的 sha256 哈希。
import { proxyPending, waitProxyReady, assertProxyReady } from '../proxy/runtime.js';
import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AccountDedupeResult, AccountLogin, AgyAccountEntry, AgyAccountList, AgyQuota, AgyResetProbeStatus, AgyTestResult } from '@cosyee/shared';
import { killTree, spawnSpec } from '../claude/bin.js';
import { resolveAgy } from '../delegate/agy.js';
import { agyQuotaError, agyUpstreamError } from '../delegate/agyAcp.js';
import { parseAvailable } from '../delegate/models.js';
import { agyAccountsRoot, isSessionUuid, pathKey } from '../paths.js';
import { type Json, LineSplitter } from '../transcript.js';
import { ACCOUNT_ID_RE, HttpError, effectiveDefaultAccount, type StateStore, type StoredAccount } from '../workspaces.js';
import { AGY_DELEGATE_AGENT_NAME, agyAccountArgs, agyAccountEnv, agyGeminiDir, agyLoginEnv, ensureAgyDelegateAgent } from './agy-env.js';
import { AGY_TEST_PROMPT, AgyResetProbeScheduler, pickAgyTestModel } from './agy-reset-probe.js';
import { type AgyStatus, fetchAgyStatus, findLsPort } from './agy-status.js';
import { hashEmail, lstat, mkdirPrivate, replaceAuthFiles as replaceAuthFilesIn, retrySilently, safeRemoveAccountDir, safeRemoveTreeSync } from './fs.js';
import { stripAnsi } from './index.js';
import { removeLink } from './links.js';
import { recordAgyQuotaSnapshot } from '../ledger/collect/agy.js';
import { delegateQuota } from '../delegate/quota.js';

const LABEL_MAX = 40;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 15_000;
const TEST_TIMEOUT_MS = 60_000;
const TEST_REPLY_MAX = 200;
const PROBE_OK_TTL_MS = 30 * 60_000;
const PROBE_FAIL_TTL_MS = 60_000;
/** 账号菜单打开（list refresh）或有存活委派进程时，额度超过这么久没更新就刷新 */
const QUOTA_REFRESH_MS = 90_000;
/** 从 language server 读邮箱 / 额度最多等这么久，超时保留旧缓存 */
const STATUS_TIMEOUT_MS = 5_000;
const PROBE_CLEANUP_FALLBACK_MS = 1500;
/** 委派进程刚就绪时 language server 端口可能稍后才写进日志，做短延迟重试 */
const DEFAULT_LIVE_RETRY_DELAYS_MS = [500, 1500] as const;
const ORPHAN_MAX_AGE_MS = 60 * 60_000;
const CANCEL_KILL_GRACE_MS = 500;
const OUTPUT_MAX = 16 * 1024;
/** 令牌文件只读这么大，超过就不读邮箱 */
const TOKEN_FILE_MAX = 64 * 1024;
const TOKEN_FILE = 'antigravity-oauth-token';
const AUTH_STATE_FILE = 'acp-auth-state.json';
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
  /** 某账号正在执行的委派任务数 */
  running?: (accountId: string) => number;
  /** 某账号当前存活的 agy acp 委派进程 pid（有则优先直接读其 language server，不再另起探测进程） */
  livePids?: (accountId: string) => number[];
  /** 移除账号前停止该账号的空闲进程；仍有执行中任务返回 false */
  stopAccount?: (accountId: string, force?: boolean) => boolean;
  /** 重新登录后丢弃空闲进程、排空忙进程、清模型缓存 */
  resetAccount?: (accountId: string) => void;
  /** 账号列表 / 当前账号 / 额度或套餐变化时回调 */
  onChanged?: () => void;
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

interface LoginJob {
  state: AccountLogin;
  proc: ChildProcess | null;
  /** 本次登录实际写入的目录：添加账号是新账号目录，重新登录是临时目录 <root>/<临时id> */
  loginDir: string;
  /** 给已有账号重新登录时是它的 id；添加新账号时为 null */
  target: string | null;
  label: string;
  output: string;
  /** 已提取的身份哈希（仅内存，绝不进错误文案） */
  identityHash: string | null;
  /** submitCode 只允许调用一次 */
  codeSubmitted: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  cancelTimer: ReturnType<typeof setTimeout> | null;
  finishing: boolean;
  cancelled: boolean;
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

/** 清洗进程退出前的末行，避免泄露邮箱、URL、授权码或令牌 */
function sanitizeErrorTail(raw: string): string {
  const lines = stripAnsi(raw)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const last = lines[lines.length - 1] ?? '';
  if (!last) return '';
  const cleaned = last
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\b(?:4\/[0-9A-Za-z_-]{10,}|ya29\.[0-9A-Za-z._-]{10,}|1\/\/[0-9A-Za-z._-]{10,})\b/g, '[redacted]')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim();
  return cleaned.slice(0, 160);
}

/** 是否存在令牌文件（只检查存在性） */
function hasTokenFile(dir: string): boolean {
  try {
    return fs.existsSync(path.join(dir, TOKEN_FILE));
  } catch {
    return false;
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

/** 只把新登录的令牌与认证状态文件原子替换进原目录（不碰 conversations/、brain/ 等），失败回滚 */
async function replaceAuthFiles(tempDir: string, targetDir: string): Promise<void> {
  await replaceAuthFilesIn(tempDir, targetDir, [TOKEN_FILE, AUTH_STATE_FILE], TOKEN_FILE);
}

export class AgyAccounts {
  private login: LoginJob | null = null;
  private switching: Promise<void> = Promise.resolve();
  private readonly cache = new Map<string, StatusCache>();
  /** 每个账号的缓存代数：重新登录 / 移除时递增，早于它启动的刷新返回时丢弃 */
  private readonly gen = new Map<string, number>();
  private readonly probing = new Map<string, Promise<void>>();
  private readonly testing = new Map<string, Promise<AgyTestResult>>();
  private readonly activeProbes = new Set<ChildProcess>();
  /** 正在运行或挂起的探测清理任务（用于 dispose 与删目录前避让，不阻塞结果返回） */
  private readonly pendingCleanups = new Set<Promise<void>>();
  private readonly dirCleanups = new Map<string, Set<Promise<void>>>();
  private readonly pendingProbeCleanups = new Set<() => void>();
  private readonly liveRetryCancels = new Set<() => void>();
  private readonly resetProbe: AgyResetProbeScheduler;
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
    this.resetProbe = new AgyResetProbeScheduler({
      testAccount: (id) => this.runTestAccount(id, false),
      readQuota: (id) => this.refreshQuotaNow(id),
      getCachedQuota: (id) => this.cache.get(id)?.quota ?? null,
      onChanged: () => this.deps.onChanged?.(),
      now: this.now,
      setTimer: deps.setTimer,
      clearTimer: deps.clearTimer,
    });
  }

  private get s() {
    return this.deps.store.state.agyAccounts;
  }

  private find(id: string): StoredAccount | undefined {
    return this.s.list.find((a) => a.id === id);
  }

  installed(): boolean {
    return this.resolveFn() !== null;
  }

  /** 新的委派用哪个账号：记下的当前账号，没有（或已移除）就用最早添加的；一个账号都没有返回 null */
  activeId(): string | null {
    const id = this.s.active;
    if (id && this.find(id)) return id;
    return this.s.list[0]?.id ?? null;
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
    if (!a) return null;
    return { id: a.id, dir: a.dir, label: a.label };
  }

  /** 当前账号引用；一个账号都没有返回 null */
  activeAccount(): AgyAccountRef | null {
    const id = this.activeId();
    return id ? this.accountFor(id) : null;
  }

  /** 指定账号是否已登录：令牌文件在（不起进程探测）；账号不存在返回 null */
  loggedIn(id: string): boolean | null {
    const a = this.accountFor(id);
    if (!a) return null;
    return !!a.dir && hasTokenFile(a.dir);
  }

  /** 当前账号是否可用：有账号且令牌文件在（不起进程探测） */
  activeLoggedIn(): boolean {
    if (!this.installed()) return false;
    const a = this.activeAccount();
    return !!a?.dir && hasTokenFile(a.dir);
  }

  /** 把记下的当前账号对齐到 activeId()（旧数据里 active 为 null 表示默认账号，现在改成第一个添加的账号） */
  private syncActive(): boolean {
    const id = this.activeId();
    if (this.s.active === id) return false;
    this.s.active = id;
    return true;
  }

  /** 启动时调用：对齐当前账号，清理遗留临时目录，并恢复已开启的重置探测计划 */
  init(): void {
    if (this.syncActive()) this.deps.store.save();
    this.cleanupOrphanDirs();
    if (this.installed()) {
      for (const a of this.s.list) {
        if (hasTokenFile(a.dir) && readResetProbeEnabled(a.dir)) {
          this.resetProbe.setEnabled(a.id, true);
        }
      }
    }
  }

  /**
   * 清理 agyAccountsRoot 下名字符合 ACCOUNT_ID_RE、不在 list 里、且 1 小时以上未改动的真实目录（不跟进链接）。
   * 有令牌文件的目录一律不删：真正的残留只会是没登录成功的临时目录；有令牌说明是某份 state 里的真实账号
   * （另一份 state.json、手动挪动、测试只换了 stateFile 却读到真实根目录），删了就是把用户登出。
   */
  private cleanupOrphanDirs(): void {
    const root = agyAccountsRoot();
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
      if (hasTokenFile(full)) continue;
      void safeRemoveAccountDir(full, root).catch(() => {});
    }
  }

  /** 串行执行修改类操作 */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.switching.then(fn);
    this.switching = run.then(() => {}, () => {});
    return run;
  }

  /** 账号的身份哈希：已存哈希优先，其次令牌文件里的邮箱，最后探测缓存里的邮箱 */
  private identityHashOf(a: StoredAccount): string | null {
    return a.identityHash ?? hashEmail(readTokenEmail(a.dir)) ?? hashEmail(this.cache.get(a.id)?.email);
  }

  /** 把账号按身份哈希分为「列表保留项」与「去重隐藏项」；优先级 当前账号 > 最早添加；未知身份不去重 */
  private partition(opts: { probe?: boolean; refresh?: boolean } = {}): { kept: AgyAccountEntry[]; hiddenIds: string[] } {
    const active = this.activeId();
    const rows = this.s.list.map((a, idx) => {
      const loggedIn = hasTokenFile(a.dir);
      const c = this.cache.get(a.id);
      if (opts.probe && loggedIn) {
        const hasLive = (this.deps.livePids?.(a.id)?.length ?? 0) > 0;
        if (opts.refresh || this.shouldProbe(c) || (hasLive && this.quotaStale(c))) {
          void this.triggerRefresh(a.id, a.dir);
        }
      }
      return {
        idx,
        createdAt: a.createdAt,
        hash: this.identityHashOf(a),
        entry: {
          id: a.id,
          label: a.label,
          plan: c?.plan ?? null,
          loggedIn,
          active: a.id === active,
          isDefault: false,
          running: this.deps.running?.(a.id) ?? 0,
          email: readTokenEmail(a.dir) ?? c?.email ?? null,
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

  private bumpGen(id: string): void {
    this.gen.set(id, (this.gen.get(id) ?? 0) + 1);
  }

  /** 将一次读取结果合并进内存缓存；读不到的字段保留旧缓存；变化时通知 onChanged */
  private applyStatus(
    id: string,
    dir: string,
    g: number,
    res: { ok: boolean; plan?: string | null; email?: string | null; quota?: AgyQuota | null },
  ): void {
    if (this.disposed || (this.gen.get(id) ?? 0) !== g) return;
    const acc = this.find(id);
    if (!acc) return;
    const prev = this.cache.get(id);
    const prevPlan = prev?.plan ?? null;
    const tokenEmail = readTokenEmail(dir);
    const prevEmail = tokenEmail ?? prev?.email ?? null;
    const prevQuotaGroups = prev?.quota?.groups ?? null;
    const now = this.now();
    const next: StatusCache = res.ok
      ? {
          plan: res.plan !== undefined ? (res.plan ?? prevPlan) : prevPlan,
          email: res.email ?? prev?.email ?? null,
          quota: res.quota ?? prev?.quota ?? null,
          at: now,
          ok: true,
        }
      : {
          plan: prevPlan,
          email: prev?.email ?? null,
          quota: prev?.quota ?? null,
          at: now,
          ok: false,
        };
    this.cache.set(id, next);
    // 账本：拿到新额度就记一个快照（旁路，不影响缓存与通知）
    if (res.ok && res.quota) recordAgyQuotaSnapshot(id, res.quota, 'probe');
    // 委派额度记忆：某组模型额度已用满、还没到重置时间，类型自己走这个账号这组模型的路线先改走默认
    if (res.ok && res.quota) {
      try {
        delegateQuota.noteAgyQuota(id, res.quota);
      } catch { /* ignore */ }
    }

    let identityChanged = false;
    if (res.ok && next.email && !acc.identityHash) {
      const h = hashEmail(next.email);
      if (h) {
        acc.identityHash = h;
        this.deps.store.save();
        identityChanged = true;
      }
    }
    const nextEmail = tokenEmail ?? next.email ?? null;
    const changed = identityChanged
      || prevPlan !== next.plan
      || prevEmail !== nextEmail
      || JSON.stringify(prevQuotaGroups) !== JSON.stringify(next.quota?.groups ?? null);
    if (changed) this.deps.onChanged?.();
  }

  /** 依次尝试从该账号存活委派进程的 language server 读状态；读不到返回 null */
  private async readLiveStatus(dir: string, pids: readonly number[]): Promise<AgyStatus | null> {
    if (!pids.length) return null;
    const logDir = path.join(dir, 'log');
    for (const pid of pids) {
      const st = await this.readStatus(logDir, pid);
      if (st && (st.quota || st.email)) return st;
    }
    return null;
  }

  /** 触发后台刷新（同账号并发去重）：有存活委派进程时直接读其 language server，否则起一次性探测进程 */
  triggerRefresh(id: string, dir: string): Promise<void> {
    if (this.disposed || !this.installed()) return Promise.resolve();
    const existing = this.probing.get(id);
    if (existing) return existing;
    const g = this.gen.get(id) ?? 0;
    const p = (async () => {
      const pids = this.deps.livePids?.(id) ?? [];
      if (pids.length > 0) {
        const st = await this.readLiveStatus(dir, pids);
        if (st) this.applyStatus(id, dir, g, { ok: true, email: st.email, quota: st.quota });
        else this.applyStatus(id, dir, g, { ok: false });
        return;
      }
      const res = await this.probeDir(dir);
      if (res.kind === 'ok') {
        this.applyStatus(id, dir, g, { ok: true, plan: res.plan, email: res.email ?? null, quota: res.quota ?? null });
      } else {
        this.applyStatus(id, dir, g, { ok: false });
      }
    })().finally(() => {
      if (this.probing.get(id) === p) this.probing.delete(id);
    });
    this.probing.set(id, p);
    return p;
  }

  /**
   * 仅从存活委派进程刷新额度（不另起探测进程，跳过 90s TTL）：
   * 供 AcpPool 在进程就绪（retry=true，等待日志写出端口）或一轮委派结束时调用。
   */
  refreshFromLiveProc(id: string, pid?: number, opts: { retry?: boolean } = {}): Promise<void> {
    if (this.disposed || !this.installed()) return Promise.resolve();
    const acc = this.find(id);
    if (!acc || !hasTokenFile(acc.dir)) return Promise.resolve();
    const existing = this.probing.get(id);
    if (existing) return existing;
    const dir = acc.dir;
    const g = this.gen.get(id) ?? 0;
    const getPids = (): readonly number[] => (pid !== undefined ? [pid] : (this.deps.livePids?.(id) ?? []));
    const p = (async () => {
      let st = await this.readLiveStatus(dir, getPids());
      if (!st && opts.retry) {
        for (const ms of this.liveRetryDelaysMs) {
          const alive = await this.waitRetry(ms);
          if (!alive || this.disposed || (this.gen.get(id) ?? 0) !== g || !this.find(id)) return;
          if (pid !== undefined && this.deps.livePids && !this.deps.livePids(id).includes(pid)) return;
          st = await this.readLiveStatus(dir, getPids());
          if (st) break;
        }
      }
      if (st) this.applyStatus(id, dir, g, { ok: true, email: st.email, quota: st.quota });
    })().finally(() => {
      if (this.probing.get(id) === p) this.probing.delete(id);
    });
    this.probing.set(id, p);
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
  async probeDir(dir: string): Promise<ProbeResult> {
    const agyPath = this.resolveFn();
    if (!agyPath) return Promise.resolve({ kind: 'error' });
    const cwd = os.tmpdir();
    const args = ['acp', ...agyAccountArgs(dir)];
    const logDir = path.join(dir, 'log');
    if (proxyPending()) await waitProxyReady();
    const env = agyAccountEnv(dir);
    let proc: ChildProcess;
    try {
      proc = (this.deps.spawnProbe ?? defaultSpawnProbe)(agyPath, args, env, cwd);
    } catch {
      return Promise.resolve({ kind: 'error' });
    }
    this.activeProbes.add(proc);

    return new Promise<ProbeResult>((resolve) => {
      let settled = false;
      let closed = false;
      let cleanupStarted = false;
      let probedSid: string | null = null;
      let cleanupFallbackTimer: ReturnType<typeof setTimeout> | null = null;
      const splitter = new LineSplitter();

      const runCleanup = () => {
        if (cleanupStarted) return;
        cleanupStarted = true;
        if (cleanupFallbackTimer) {
          clearTimeout(cleanupFallbackTimer);
          cleanupFallbackTimer = null;
        }
        this.pendingProbeCleanups.delete(forceCleanup);
        if (probedSid && isSessionUuid(probedSid)) {
          const sid = probedSid;
          void this.trackCleanup(dir, () => safeCleanupProbeSession(dir, sid));
        }
      };

      const scheduleCleanupAfterExit = () => {
        if (!(probedSid && isSessionUuid(probedSid))) {
          this.pendingProbeCleanups.delete(forceCleanup);
          return;
        }
        if (closed || proc.exitCode !== null || proc.signalCode !== null) {
          runCleanup();
          return;
        }
        proc.once('close', () => runCleanup());
        cleanupFallbackTimer = setTimeout(() => runCleanup(), PROBE_CLEANUP_FALLBACK_MS);
        cleanupFallbackTimer.unref?.();
      };

      const forceCleanup = () => {
        this.activeProbes.delete(proc);
        killProc(proc);
        scheduleCleanupAfterExit();
      };
      this.pendingProbeCleanups.add(forceCleanup);

      proc.once('close', () => {
        closed = true;
        this.activeProbes.delete(proc);
      });

      const writeMsg = (msg: Json) => {
        try {
          proc.stdin?.write(JSON.stringify(msg) + '\n');
        } catch { /* 由 close 处理 */ }
      };

      const finish = (r: ProbeResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeProbes.delete(proc);
        killProc(proc);
        scheduleCleanupAfterExit();
        resolve(r);
      };

      const timer = setTimeout(() => finish({ kind: 'error' }), this.probeTimeoutMs);
      timer.unref?.();

      proc.stdin?.on('error', () => {});
      proc.stderr?.on('data', (d: Buffer | string) => {
        if (/Authentication required/i.test(d.toString())) finish({ kind: 'error' });
      });
      proc.stdout?.on('data', (d: Buffer | string) => {
        for (const line of splitter.push(d)) {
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
            if (sid) probedSid = sid;
            const tier = m.result?._meta?.antigravity?.tier;
            const plan = typeof tier?.name === 'string' && tier.name.trim() ? tier.name.trim() : null;
            // 进程还活着：顺带从 language server 读邮箱与额度，再结束
            void this.readStatus(logDir, proc.pid).then((st) => {
              finish({
                kind: 'ok',
                plan,
                ...(sid ? { sessionId: sid } : {}),
                ...(st?.email ? { email: st.email } : {}),
                ...(st?.quota ? { quota: st.quota } : {}),
              });
            });
            return;
          }
        }
      });
      proc.on('error', () => finish({ kind: 'error' }));
      proc.on('close', () => finish({ kind: 'error' }));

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
    if (this.disposed || !this.installed()) return null;
    const acc = this.find(id);
    if (!acc || !hasTokenFile(acc.dir)) return null;
    const g = this.gen.get(id) ?? 0;
    const pids = this.deps.livePids?.(id) ?? [];
    if (pids.length > 0) {
      const st = await this.readLiveStatus(acc.dir, pids);
      if (st) {
        this.applyStatus(id, acc.dir, g, { ok: true, email: st.email, quota: st.quota });
        return st.quota ?? null;
      }
    }
    const res = await this.probeDir(acc.dir);
    if (res.kind === 'ok') {
      this.applyStatus(id, acc.dir, g, { ok: true, plan: res.plan, email: res.email ?? null, quota: res.quota ?? null });
      return res.quota ?? null;
    }
    return null;
  }

  /**
   * 一次性连通性测试（不复用 probeDir 的 TTL 缓存，disabled 账号也允许，同账号并发去重）：
   * 起 agy acp → initialize → session/new → 挑最便宜的 Gemini 组低强度模型 → session/set_model →
   * 发固定英文短问候 → 收集回复并回读最新额度 → 杀进程并清理 conversations/brain 垃圾。
   */
  testAccount(id: string): Promise<AgyTestResult> {
    return this.runTestAccount(id, true);
  }

  private runTestAccount(id: string, manual: boolean): Promise<AgyTestResult> {
    const acc = this.find(id);
    if (!acc) return Promise.reject(new HttpError(404, '账号不存在'));
    const agyPath = this.resolveFn();
    if (!agyPath) return Promise.reject(new HttpError(503, '没有安装 Antigravity CLI（agy）'));
    if (!hasTokenFile(acc.dir)) return Promise.reject(new HttpError(400, '该账号还没有登录'));

    const existing = this.testing.get(id);
    if (existing) return existing;

    const dir = acc.dir;
    const ref: AgyAccountRef = { id: acc.id, dir: acc.dir, label: acc.label };
    const g = this.gen.get(id) ?? 0;
    const p = this.execTestAccount(agyPath, id, dir, ref, g)
      .then((res) => {
        if (manual && !this.disposed) this.resetProbe.noteManualTest(id, res);
        return res;
      })
      .finally(() => {
        if (this.testing.get(id) === p) this.testing.delete(id);
      });
    this.testing.set(id, p);
    return p;
  }

  private async execTestAccount(
    agyPath: string,
    id: string,
    dir: string,
    ref: AgyAccountRef,
    gen: number,
  ): Promise<AgyTestResult> {
    const startMs = this.now();
    const cwd = os.tmpdir();
    ensureAgyDelegateAgent(agyGeminiDir(dir));
    const args = ['acp', '--dangerously-skip-permissions', '--agent', AGY_DELEGATE_AGENT_NAME, ...agyAccountArgs(dir)];
    const logDir = path.join(dir, 'log');
    if (proxyPending()) await waitProxyReady();
    const env = agyAccountEnv(dir);
    let proc: ChildProcess;
    try {
      proc = (this.deps.spawnProbe ?? defaultSpawnProbe)(agyPath, args, env, cwd);
    } catch (e) {
      return Promise.resolve({
        ok: false,
        model: '',
        ms: Math.max(0, this.now() - startMs),
        error: `无法启动 agy：${e instanceof Error ? e.message : String(e)}`,
        quota: this.cache.get(id)?.quota ?? null,
      });
    }
    this.activeProbes.add(proc);

    return new Promise<AgyTestResult>((resolve) => {
      let settled = false;
      let closed = false;
      let cleanupStarted = false;
      let probedSid: string | null = null;
      let plan: string | null = null;
      let currentModelId: string | null = null;
      let chosenModel = '';
      let actualModel = '';
      let replyText = '';
      let cleanupFallbackTimer: ReturnType<typeof setTimeout> | null = null;
      const splitter = new LineSplitter();

      const runCleanup = () => {
        if (cleanupStarted) return;
        cleanupStarted = true;
        if (cleanupFallbackTimer) {
          clearTimeout(cleanupFallbackTimer);
          cleanupFallbackTimer = null;
        }
        this.pendingProbeCleanups.delete(forceCleanup);
        if (probedSid && isSessionUuid(probedSid)) {
          const sid = probedSid;
          void this.trackCleanup(dir, () => safeCleanupProbeSession(dir, sid));
        }
      };

      const scheduleCleanupAfterExit = () => {
        if (!(probedSid && isSessionUuid(probedSid))) {
          this.pendingProbeCleanups.delete(forceCleanup);
          return;
        }
        if (closed || proc.exitCode !== null || proc.signalCode !== null) {
          runCleanup();
          return;
        }
        proc.once('close', () => runCleanup());
        cleanupFallbackTimer = setTimeout(() => runCleanup(), PROBE_CLEANUP_FALLBACK_MS);
        cleanupFallbackTimer.unref?.();
      };

      const forceCleanup = () => {
        this.activeProbes.delete(proc);
        killProc(proc);
        scheduleCleanupAfterExit();
      };
      this.pendingProbeCleanups.add(forceCleanup);

      proc.once('close', () => {
        closed = true;
        this.activeProbes.delete(proc);
      });

      const writeMsg = (msg: Json) => {
        try {
          proc.stdin?.write(JSON.stringify(msg) + '\n');
        } catch { /* 由 close 处理 */ }
      };

      const finish = (r: AgyTestResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeProbes.delete(proc);
        killProc(proc);
        scheduleCleanupAfterExit();
        resolve(r);
      };

      const failImmediate = (error: string) => {
        finish({
          ok: false,
          model: actualModel || chosenModel,
          ms: Math.max(0, this.now() - startMs),
          error,
          quota: this.cache.get(id)?.quota ?? null,
        });
      };

      const sendPrompt = () => {
        writeMsg({
          jsonrpc: '2.0',
          id: 4,
          method: 'session/prompt',
          params: { sessionId: probedSid, prompt: [{ type: 'text', text: AGY_TEST_PROMPT }] },
        });
      };

      const timer = setTimeout(
        () => failImmediate(`测试超时（${Math.round(this.testTimeoutMs / 1000)}s）`),
        this.testTimeoutMs,
      );
      timer.unref?.();

      proc.stdin?.on('error', () => {});
      proc.stderr?.on('data', (d: Buffer | string) => {
        if (/Authentication required/i.test(d.toString())) failImmediate('登录已失效，请重新登录');
      });

      const handleLine = (line: string) => {
        if (settled) return;
        let m: Json;
        try {
          m = JSON.parse(line);
        } catch {
          return;
        }
        if (!m || typeof m !== 'object') return;

        // 通知：收集回复文字
        if (m.method === 'session/update') {
          if (probedSid && m.params?.sessionId === probedSid) {
            const u = m.params?.update;
            if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && typeof u.content.text === 'string') {
              replyText += u.content.text;
            }
          }
          return;
        }
        // agent -> client 请求：测试流程不执行工具，直接回方法未实现避免挂起
        if (typeof m.method === 'string' && m.id !== undefined && m.id !== null) {
          writeMsg({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
          return;
        }

        const rid = typeof m.id === 'string' && /^\d+$/.test(m.id) ? Number(m.id) : m.id;
        if (rid === 1) {
          if (m.error) return failImmediate(formatRpcError('初始化失败', m.error));
          writeMsg({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd, mcpServers: [] } });
        } else if (rid === 2) {
          if (m.error) return failImmediate(formatRpcError('建立会话失败', m.error));
          const sid = typeof m.result?.sessionId === 'string' && m.result.sessionId ? m.result.sessionId : null;
          if (!sid) return failImmediate('建立会话失败：未返回 sessionId');
          probedSid = sid;
          const tier = m.result?._meta?.antigravity?.tier;
          plan = typeof tier?.name === 'string' && tier.name.trim() ? tier.name.trim() : null;
          const available = parseAvailable(m.result?.models);
          currentModelId = typeof m.result?.models?.currentModelId === 'string' && m.result.models.currentModelId
            ? m.result.models.currentModelId
            : null;
          chosenModel = pickAgyTestModel(available, currentModelId) ?? '';
          if (chosenModel && chosenModel !== currentModelId) {
            writeMsg({ jsonrpc: '2.0', id: 3, method: 'session/set_model', params: { sessionId: sid, modelId: chosenModel } });
          } else {
            actualModel = chosenModel || currentModelId || '';
            sendPrompt();
          }
        } else if (rid === 3) {
          if (m.error) {
            if (currentModelId && currentModelId !== chosenModel) {
              actualModel = currentModelId;
              sendPrompt();
              return;
            }
            return failImmediate(formatRpcError('切换模型失败', m.error));
          }
          actualModel = chosenModel;
          sendPrompt();
        } else if (rid === 4) {
          const trimmedReply = replyText.trim();
          const reply = trimmedReply ? trimmedReply.slice(0, TEST_REPLY_MAX) : undefined;
          let error: string | undefined;
          if (m.error) {
            error = formatRpcError('请求失败', m.error);
          } else {
            const quotaErr = agyQuotaError(replyText, ref);
            const upstreamErr = agyUpstreamError(replyText);
            if (quotaErr) error = quotaErr;
            else if (upstreamErr) error = upstreamErr;
          }
          const ok = !error;
          const ms = Math.max(0, this.now() - startMs);
          // 进程还活着：回读最新额度并更新 list 缓存，再结束进程
          void this.readStatus(logDir, proc.pid).then((st) => {
            if (st || plan) {
              this.applyStatus(id, dir, gen, {
                ok: true,
                plan,
                email: st?.email ?? null,
                quota: st?.quota ?? null,
              });
            }
            const quota = st?.quota ?? this.cache.get(id)?.quota ?? null;
            finish({
              ok,
              model: actualModel || chosenModel,
              ms,
              ...(reply ? { reply } : {}),
              ...(error ? { error } : {}),
              quota,
            });
          });
        }
      };

      proc.stdout?.on('data', (d: Buffer | string) => {
        for (const line of splitter.push(d)) handleLine(line);
      });
      proc.on('error', () => failImmediate('测试进程启动失败'));
      proc.on('close', () => {
        for (const line of splitter.flush()) handleLine(line);
        if (!settled) failImmediate('测试进程异常退出');
      });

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

  /** 开关某账号的 5h 窗口重置探测，持久化到账号目录并立即重算调度计划 */
  setResetProbe(id: string, enabled: boolean): AgyAccountList {
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    if (enabled && !hasTokenFile(a.dir)) throw new HttpError(400, '该账号还没有登录');
    writeResetProbeEnabled(a.dir, enabled);
    this.resetProbe.setEnabled(id, enabled);
    return this.list({ probe: false });
  }

  /** 手动立即执行一轮重置探测（不依赖开关，立即返回更新后的 resetProbe 状态） */
  runResetProbe(id: string): AgyResetProbeStatus {
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    if (!this.resolveFn()) throw new HttpError(503, '没有安装 Antigravity CLI（agy）');
    if (!hasTokenFile(a.dir)) throw new HttpError(400, '该账号还没有登录');
    return this.resetProbe.runNow(id);
  }

  /** 切换当前账号：只影响新的委派任务，不停任何进程 */
  switchTo(id: string): Promise<void> {
    return this.serial(async () => {
      const a = this.find(id);
      if (!a) throw new HttpError(404, '账号不存在');
      if (!fs.existsSync(a.dir)) throw new HttpError(410, '账号的数据目录不存在了，请移除后重新添加');
      if (this.deps.store.isAccountDisabled('agy', id)) throw new HttpError(400, '该账号已停用，先启用再切换');
      if (!hasTokenFile(a.dir)) throw new HttpError(400, '该账号还没有登录');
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

  /** 实际移除单个账号（需在 serial 内调用；不落盘、不发通知）。移除当前账号后改用剩下最早添加的 */
  private async removeOne(id: string, force = false): Promise<void> {
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    if (this.login && this.login.target === id && this.busy()) throw new HttpError(409, '该账号正在登录');
    const running = this.deps.running?.(id) ?? 0;
    if (running > 0 && !force) throw new HttpError(409, `该账号有 ${running} 个委派任务正在执行，请等它们结束后再移除`);
    if (this.deps.stopAccount && !(force ? this.deps.stopAccount(id, true) : this.deps.stopAccount(id))) {
      throw new HttpError(409, '该账号还有委派任务正在执行，请等它们结束后再移除');
    }
    await this.waitDirCleanups(a.dir);
    await safeRemoveAccountDir(a.dir, agyAccountsRoot());
    this.s.list = this.s.list.filter((x) => x.id !== id);
    this.deps.store.clearDelegateDefaultAccount('agy', id);
    this.deps.store.clearAccountDisabled('agy', id);
    this.deps.store.clearAccountMaxRuns('agy', id);
    this.bumpGen(id);
    this.cache.delete(id);
    this.resetProbe.remove(id);
    this.syncActive();
  }

  /** 移除账号：正在登录 409；有执行中任务时默认 409，force:true 则先中断再移除 */
  remove(id: string, opts?: { force?: boolean }): Promise<void> {
    return this.serial(async () => {
      await this.removeOne(id, opts?.force === true);
      this.deps.store.save();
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

  private allocAccountDir(root: string): string {
    let id = newId();
    while (this.find(id) || fs.existsSync(path.join(root, id))) id = newId();
    const dir = path.join(root, id);
    mkdirPrivate(dir);
    return dir;
  }

  /** 添加账号（不传 accountId）或重新登录：后台运行 agy acp --login，不弹浏览器，等待粘贴授权码 */
  startLogin(opts: { label?: unknown; accountId?: unknown }): AccountLogin {
    const agyPath = this.resolveFn();
    if (!agyPath) throw new HttpError(503, '没有安装 Antigravity CLI（agy）');
    if (this.busy()) throw new HttpError(409, '已有一个登录正在进行');

    let target: string | null = null;
    if (opts.accountId !== undefined && opts.accountId !== null) {
      if (typeof opts.accountId !== 'string') throw new HttpError(400, 'accountId 不合法');
      if (!this.find(opts.accountId)) throw new HttpError(404, '账号不存在');
      target = opts.accountId;
    }
    // 重新登录也先登录到临时目录，成功后再只替换令牌文件，失败不破坏原登录与会话记录
    const loginDir = this.allocAccountDir(agyAccountsRoot());

    const state: AccountLogin = { loginId: newId(), status: 'starting', url: null, accountId: target, error: null };
    const job: LoginJob = {
      state,
      proc: null,
      loginDir,
      target,
      label: cleanLabel(opts.label),
      output: '',
      identityHash: null,
      codeSubmitted: false,
      timer: null,
      cancelTimer: null,
      finishing: false,
      cancelled: false,
    };

    const args = ['acp', '--login', ...agyAccountArgs(loginDir)];
    const env = agyLoginEnv(loginDir);
    let proc: ChildProcess;
    try {
      proc = (this.deps.spawnLogin ?? defaultSpawnLogin)(agyPath, args, env);
    } catch (e) {
      void this.discardDir(loginDir);
      throw new HttpError(500, `无法启动 agy：${e instanceof Error ? e.message : String(e)}`);
    }
    job.proc = proc;
    this.login = job;

    const onData = (d: Buffer | string) => {
      const chunk = d.toString('utf8');
      if (job.output.length < OUTPUT_MAX) job.output += chunk;
      const cleanAll = stripAnsi(job.output);
      if (!state.url) {
        const url = findAgyLoginUrl(cleanAll) ?? findAgyLoginUrl(job.output);
        if (url) {
          state.url = url;
          state.status = 'waiting';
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
    proc.on('error', () => void this.finishLogin(job, null, '启动登录进程失败'));
    proc.on('close', (code) => void this.finishLogin(job, code, null));
    job.timer = setTimeout(() => {
      void this.finishLogin(job, null, '登录超时');
      if (job.proc) killProc(job.proc);
    }, this.loginTimeoutMs);
    job.timer.unref?.();
    return { ...state };
  }

  /** 把浏览器页面上的授权码或完整回调 URL 写入 stdin（每次登录只允许提交一次） */
  submitCode(loginId: string, code: unknown): void {
    const job = this.login;
    if (!job || job.state.loginId !== loginId || !this.busy() || job.finishing) {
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
    if (this.busy()) {
      job.cancelled = true;
      const proc = job.proc;
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.stdin?.end();
        } catch { /* ignore */ }
        job.cancelTimer = setTimeout(() => {
          job.cancelTimer = null;
          killProc(proc);
        }, CANCEL_KILL_GRACE_MS);
        job.cancelTimer.unref?.();
      }
      void this.finishLogin(job, null, '已取消');
    }
  }

  private async finishLogin(job: LoginJob, code: number | null, error: string | null): Promise<void> {
    const st = job.state;
    const isTerminal = (): boolean => job.state.status === 'done' || job.state.status === 'failed';
    if (isTerminal()) return;
    if (job.finishing && error === null) return;
    job.finishing = true;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    if (job.cancelTimer && (job.proc?.exitCode !== null || job.proc?.signalCode !== null)) {
      clearTimeout(job.cancelTimer);
      job.cancelTimer = null;
    }

    const cleanupTemp = () => {
      const p = job.proc;
      if (p && p.exitCode === null && p.signalCode === null) {
        p.once('close', () => {
          if (job.cancelTimer) {
            clearTimeout(job.cancelTimer);
            job.cancelTimer = null;
          }
          void this.discardDir(job.loginDir);
        });
      } else {
        void this.discardDir(job.loginDir);
      }
    };

    const fail = (msg: string) => {
      if (isTerminal()) return;
      st.status = 'failed';
      st.error = msg;
      cleanupTemp();
    };

    if (job.cancelled || error !== null || code !== 0) {
      if (error !== null) return fail(error);
      const cleanOut = stripAnsi(job.output);
      if (/invalid_grant|Malformed auth code|token exchange failed/i.test(cleanOut)) {
        return fail('授权码无效或已过期，请重新登录');
      }
      const tail = sanitizeErrorTail(job.output);
      return fail(tail || '登录进程异常退出');
    }
    if (this.disposed) return fail('服务已关闭');

    // 退出码 0：令牌文件写出来了才算登录成功（agy 没填授权码就回车也会以 0 退出）
    if (!hasTokenFile(job.loginDir)) {
      return fail(/login cancelled/i.test(stripAnsi(job.output)) ? '没有填写授权码，登录已取消' : '登录没有完成');
    }

    // 重复账号判重（基于邮箱 sha256 哈希，不存 / 不暴露邮箱）；优先取登录输出，缺失时用令牌文件里的邮箱
    const hash = job.identityHash ?? hashEmail(readTokenEmail(job.loginDir));
    if (hash && this.s.list.some((a) => a.id !== job.target && this.identityHashOf(a) === hash)) {
      return fail('这个账号已经添加过了');
    }

    if (job.target) {
      const a = this.find(job.target);
      if (!a) return fail('账号不存在');
      // 替换令牌前先停该账号空闲进程 / 排空忙进程 / 清模型缓存
      this.deps.resetAccount?.(a.id);
      try {
        await replaceAuthFiles(job.loginDir, a.dir);
      } catch {
        return fail('更新登录凭据失败，原登录未受影响');
      }
      // 替换成功后再重置一次，防止替换期间新起的进程拿着旧令牌
      this.deps.resetAccount?.(a.id);
      await this.discardDir(job.loginDir);
      if (job.cancelled || this.disposed || isTerminal()) return;
      if (hash) a.identityHash = hash;
      this.deps.store.save();
      this.bumpGen(a.id);
      this.cache.delete(a.id);
      st.status = 'done';
      st.error = null;
      this.deps.onChanged?.();
      return;
    }

    // 添加新账号
    const dir = job.loginDir;
    const id = path.basename(dir);
    if (this.s.list.some((x) => x.id === id || pathKey(x.dir) === pathKey(dir))) {
      return fail('账号目录冲突，请重试');
    }
    // 没填备注名就留空：菜单里显示登录的邮箱
    this.s.list.push({
      id,
      label: job.label,
      dir,
      createdAt: this.now(),
      ...(hash ? { identityHash: hash } : {}),
    });
    // 第一个账号自动成为当前账号
    this.syncActive();
    this.deps.store.save();
    st.accountId = id;
    st.status = 'done';
    st.error = null;
    this.deps.onChanged?.();
  }

  /** 丢弃未登记的新账号 / 临时目录（只删 agyAccountsRoot 下、未登记的直接子目录） */
  private async discardDir(dir: string): Promise<void> {
    if (this.s.list.some((a) => pathKey(a.dir) === pathKey(dir))) return;
    await this.waitDirCleanups(dir);
    try {
      await safeRemoveAccountDir(dir, agyAccountsRoot());
    } catch { /* 留着也无害，下次启动超过 1 小时会被清理 */ }
  }

  /** 服务关闭时：结束进行中的登录与探测进程，停止重置探测调度，并触发探测残留清理 */
  dispose(): void {
    this.disposed = true;
    this.resetProbe.dispose();
    for (const cancel of [...this.liveRetryCancels]) cancel();
    this.liveRetryCancels.clear();
    if (this.login && this.busy()) {
      this.login.cancelled = true;
      if (this.login.cancelTimer) {
        clearTimeout(this.login.cancelTimer);
        this.login.cancelTimer = null;
      }
      void this.finishLogin(this.login, null, '服务已关闭');
      if (this.login.proc) killProc(this.login.proc);
    }
    for (const fn of [...this.pendingProbeCleanups]) fn();
    this.pendingProbeCleanups.clear();
    for (const p of [...this.activeProbes]) killProc(p);
    this.activeProbes.clear();
  }
}
