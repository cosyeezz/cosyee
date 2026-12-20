// Pi 多账号管理：只有在 Cosyee 里添加的账号（没有「默认账号」，不碰本机 ~/.pi）。
// 每个账号一个独立的 PI_CODING_AGENT_DIR（~/.cosyee/pi-accounts/<id>），里面是 auth.json（一个提供方的凭据）、
// 自定义接口的 models.json，以及委派会话。三种添加方式：
// - oauth：后台跑 Pi 自带的 pi-ai 提供方登录流程（piLoginHelper），把登录链接 / 设备码 / 要回答的问题交给前端；
// - apiKey：Key 直接写进账号目录的 auth.json（不进命令行、不进日志）；
// - custom：自定义 OpenAI 兼容接口，地址写 models.json，Key 写 auth.json，模型列表按用户填的或 GET /models。
// 登录态：auth.json 里有该提供方的凭据，且最近一次运行没有报认证失败（Pi 自己会刷新 OAuth 令牌）。Pi 没有额度接口。
// 绝不对外返回或记录令牌 / Key；判重只存哈希。
import { proxyPending, waitProxyReady, assertProxyReady } from '../proxy/runtime.js';
import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PI_CUSTOM_PROVIDER,
  PI_PROVIDERS,
  type AccountDedupeResult,
  type AccountLastTest,
  type AccountLogin,
  type AccountLoginPrompt,
  type AccountTestResult,
  type LedgerAccountKind,
  type PiAccountEntry,
  type PiAccountList,
  type PiLoginMethod,
} from '@cosyee/shared';
import { killTree } from '../claude/bin.js';
import { sanitizeLogLine } from '../delegate/agyCli.js';
import { piAiProvidersDir, piSpawnSpec, resolvePiInfo, type PiInfo } from '../delegate/pi.js';
import { parsePiModels, type PiAccountRef, type PiAccountSource } from '../delegate/piBackend.js';
import { parseHelperLine, PI_LOGIN_HELPER_SOURCE } from '../delegate/piLoginHelper.js';
import { PiRpcProcess } from '../delegate/piRpc.js';
import { piAccountsRoot, pathKey } from '../paths.js';
import { ACCOUNT_ID_RE, HttpError, PI_PROVIDER_RE, effectiveDefaultAccount, type PiStoredAccount, type StateStore } from '../workspaces.js';
import { lstat, mkdirPrivate, replaceAuthFiles, safeRemoveAccountDir } from './fs.js';
import { ensurePiAgentDir, piAccountEnv } from './pi-env.js';
import {
  authFile,
  fetchPiModelsCatalog,
  fetchPiModelsList,
  normalizeBaseUrl,
  normalizePiFetchResult,
  parseModelIds,
  PI_CAPABILITIES_FILE,
  PiModelsFetchError,
  preparePiCustomModels,
  piIdentity,
  planOf,
  PI_OAUTH_MODULES,
  providerName,
  readCustomModels,
  readPiCustomRange,
  readPiCredential,
  writePiCredential,
  type PiCatalogModel,
  type PiCustomRange,
} from './pi-status.js';
import {
  TEST_PROMPT,
  TEST_REPLY_MAX,
  TEST_TIMEOUT_MS,
  pickPiTestModel,
  toLastTest,
} from './reset-probe.js';

const LABEL_MAX = 40;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const ORPHAN_MAX_AGE_MS = 60 * 60_000;
const CANCEL_KILL_GRACE_MS = 1500;
const ANSWER_MAX = 8192;
/** Pi 账号认证失败标记的有效期：过期后再试一次（凭据可能在外面刷新过） */
const AUTH_ERROR_TTL = 15 * 60_000;
const MODELS_FETCH_TIMEOUT_MS = 15_000;
const METHODS: readonly PiLoginMethod[] = ['oauth', 'apiKey', 'custom'];

export interface PiAccountsDeps {
  store: StateStore;
  /** 账号列表 / 当前账号 / 登录态变化时回调 */
  onChanged?: () => void;
  /** 重新登录 / 移除后丢掉该账号的模型缓存 */
  resetAccount?: (accountId: string) => void;
  /** 强制移除前中断正在执行的委派任务 */
  stopAccount?: (accountId: string) => void | Promise<void>;
  /** 测试替换 */
  resolvePi?: () => PiInfo | null;
  accountsRoot?: () => string;
  spawnHelper?: (args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  /** 自定义接口：普通 /models 全量列表（测试可注入 string[] 或能力对象） */
  fetchModels?: (baseUrl: string, apiKey: string) => Promise<unknown>;
  now?: () => number;
  loginTimeoutMs?: number;
  baseEnv?: NodeJS.ProcessEnv;
  /** 测试替换：执行一次性连通性测试 */
  runTest?: (o: { info: PiInfo; account: PiAccountRef; signal: AbortSignal }) => Promise<AccountTestResult>;
  testTimeoutMs?: number;
}

interface LoginJob {
  state: AccountLogin;
  method: PiLoginMethod;
  provider: string;
  proc: ChildProcess | null;
  loginDir: string;
  target: string | null;
  label: string;
  baseUrl: string | null;
  error: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  cancelTimer: ReturnType<typeof setTimeout> | null;
  finishing: boolean;
  cancelled: boolean;
  /** 辅助脚本已报告 done（凭据已写入 auth.json） */
  succeeded?: boolean;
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
  } catch { /* ignore */ }
}

function defaultSpawnHelper(args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  assertProxyReady();
  return spawn(process.execPath, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}

function fetchHttpError(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  if (e instanceof PiModelsFetchError) {
    if (e.kind === 'auth') return new HttpError(400, `接口拒绝了这个 Key（HTTP ${e.status}）`);
    if (e.kind === 'http') return new HttpError(400, `读取模型列表失败（HTTP ${e.status}），请手动填写模型`);
    if (e.kind === 'too_large') return new HttpError(400, '模型列表太大，请手动填写模型');
    if (e.kind === 'invalid') return new HttpError(400, `读取模型列表失败（${e.message}），请手动填写模型`);
  }
  return new HttpError(400, `连接接口失败（${e instanceof Error ? e.message : String(e)}），请检查地址，或手动填写模型`);
}

/** API Key 的基本校验：去空白、长度、不能有控制字符 */
function cleanKey(v: unknown): string {
  if (typeof v !== 'string') throw new HttpError(400, '缺少 API Key');
  const k = v.trim();
  if (!k || k.length > 1024 || /[\r\n\x00-\x1f\x7f\s]/.test(k)) throw new HttpError(400, 'API Key 格式不合法');
  return k;
}

export class PiAccounts implements PiAccountSource {
  private login: LoginJob | null = null;
  private serialQ: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly authErrors = new Map<string, string>();
  /** 记下认证失败的时间：过了 AUTH_ERROR_TTL 自动失效，凭据在外面刷新过也能重新用上 */
  private readonly authErrorAt = new Map<string, number>();
  private readonly runningCount = new Map<string, number>();
  private readonly testing = new Map<string, Promise<AccountTestResult>>();
  private readonly lastTests = new Map<string, AccountLastTest>();
  private readonly now: () => number;
  private readonly resolveFn: () => PiInfo | null;
  private readonly rootFn: () => string;
  private readonly loginTimeoutMs: number;
  private readonly testTimeoutMs: number;
  private readonly baseEnv: NodeJS.ProcessEnv;

  constructor(private readonly deps: PiAccountsDeps) {
    this.now = deps.now ?? Date.now;
    this.resolveFn = deps.resolvePi ?? (() => resolvePiInfo());
    this.rootFn = deps.accountsRoot ?? piAccountsRoot;
    this.loginTimeoutMs = deps.loginTimeoutMs ?? LOGIN_TIMEOUT_MS;
    this.testTimeoutMs = deps.testTimeoutMs ?? TEST_TIMEOUT_MS;
    this.baseEnv = deps.baseEnv ?? process.env;
  }

  private get s() {
    return this.deps.store.state.piAccounts;
  }

  private find(id: string): PiStoredAccount | undefined {
    return this.s.list.find((a) => a.id === id);
  }

  installed(): boolean {
    return this.resolveFn() !== null;
  }

  // ───────────── PiAccountSource ─────────────

  /** 当前账号 id：设置过且还在 → 它；否则列表里第一个已登录的；都没有 → 第一个；空列表为 null */
  activeId(): string | null {
    const id = this.s.active;
    if (id && this.find(id)) return id;
    const first = this.s.list.find((a) => this.loggedIn(a.id) === true) ?? this.s.list[0];
    return first?.id ?? null;
  }

  active(): PiAccountRef | null {
    const id = this.activeId();
    return id ? this.accountFor(id) : null;
  }

  accountFor(id: string): PiAccountRef | null {
    const a = this.find(id);
    if (!a) return null;
    return { id: a.id, dir: a.dir, provider: a.provider, label: a.label || providerName(a.provider, a.baseUrl) };
  }

  loggedIn(id: string): boolean | null {
    const a = this.find(id);
    if (!a) return null;
    if (this.authErrorFresh(id)) return false;
    return readPiCredential(a.dir, a.provider) !== null;
  }

  noteAuthError(id: string, message: string): void {
    if (!this.find(id)) return;
    const msg = sanitizeLogLine(message).slice(0, 300) || '认证失败';
    this.authErrorAt.set(id, this.now());
    if (this.authErrors.get(id) === msg) return;
    this.authErrors.set(id, msg);
    this.notify();
  }

  noteAuthOk(id: string): void {
    this.authErrorAt.delete(id);
    if (this.authErrors.delete(id)) this.notify();
  }

  /** 认证失败标记还在有效期内（过期就清掉，下次运行再试一次） */
  private authErrorFresh(id: string): boolean {
    if (!this.authErrors.has(id)) return false;
    const at = this.authErrorAt.get(id) ?? 0;
    if (this.now() - at < AUTH_ERROR_TTL) return true;
    this.authErrors.delete(id);
    this.authErrorAt.delete(id);
    // 状态变了（未登录 → 可再试）：界面也要刷新；放到下一拍，免得在读取状态的途中触发
    queueMicrotask(() => this.notify());
    return false;
  }

  track(id: string): () => void {
    this.runningCount.set(id, (this.runningCount.get(id) ?? 0) + 1);
    this.notify();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (this.runningCount.get(id) ?? 1) - 1;
      if (n <= 0) this.runningCount.delete(id);
      else this.runningCount.set(id, n);
      this.notify();
    };
  }

  running(id: string): number {
    return this.runningCount.get(id) ?? 0;
  }

  /** 账号计费类型（账本用）：订阅登录 = subscription；API Key / 自定义接口 = api */
  accountKind(accountId: string): LedgerAccountKind {
    return this.find(accountId)?.authType === 'oauth' ? 'subscription' : 'api';
  }

  /** 账号的显示信息（账本用） */
  accountInfo(accountId: string): { label: string; provider: string } | null {
    const a = this.find(accountId);
    if (!a) return null;
    return { label: a.label || providerName(a.provider, a.baseUrl), provider: a.provider };
  }

  // ───────────── 启动 / 列表 ─────────────

  /** 启动时：校验当前账号，清理遗留的未登记临时目录 */
  init(): void {
    if (this.s.active && !this.find(this.s.active)) {
      this.s.active = null;
      this.deps.store.save();
    }
    this.cleanupOrphanDirs();
  }

  private cleanupOrphanDirs(): void {
    const root = this.rootFn();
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
      if (!st || st.isSymbolicLink() || !st.isDirectory() || st.mtimeMs >= cutoff) continue;
      // 有 auth.json 的不删：残留只会是没登录成功的临时目录，有凭据说明是某份 state 里的真实账号
      if (fs.existsSync(path.join(full, 'auth.json'))) continue;
      void safeRemoveAccountDir(full, root).catch(() => {});
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.serialQ.then(fn);
    this.serialQ = run.then(() => {}, () => {});
    return run;
  }

  private notify(): void {
    if (this.disposed) return;
    try {
      this.deps.onChanged?.();
    } catch { /* ignore */ }
  }

  private entryOf(a: PiStoredAccount, activeId: string | null): PiAccountEntry {
    const cred = readPiCredential(a.dir, a.provider);
    const authError = this.authErrorFresh(a.id) ? (this.authErrors.get(a.id) ?? null) : null;
    const { email } = piIdentity(a.provider, cred);
    return {
      id: a.id,
      label: a.label,
      provider: a.provider,
      providerName: providerName(a.provider, a.baseUrl),
      authType: a.authType,
      plan: planOf(a.provider, a.authType),
      loggedIn: cred !== null && !authError,
      authError: cred === null ? '凭据文件不见了，请重新登录' : authError,
      active: a.id === activeId,
      running: this.running(a.id),
      email,
      quota: null,
    };
  }

  /** 去重：同一个身份只留一个（当前账号 > 最早添加）；没有身份哈希的不去重 */
  private partition(): { kept: PiStoredAccount[]; hiddenIds: string[] } {
    const activeId = this.activeId();
    const rows = this.s.list.map((a, idx) => ({ a, idx }));
    const ordered = [...rows].sort((x, y) => Number(y.a.id === activeId) - Number(x.a.id === activeId) || x.a.createdAt - y.a.createdAt || x.idx - y.idx);
    const seen = new Set<string>();
    const kept: typeof rows = [];
    const hiddenIds: string[] = [];
    for (const r of ordered) {
      const h = r.a.identityHash;
      if (h) {
        if (seen.has(h)) {
          hiddenIds.push(r.a.id);
          continue;
        }
        seen.add(h);
      }
      kept.push(r);
    }
    kept.sort((x, y) => x.idx - y.idx);
    return { kept: kept.map((r) => r.a), hiddenIds };
  }

  list(): PiAccountList {
    if (!this.installed()) return { installed: false, list: [], login: this.login ? { ...this.login.state } : null };
    const activeId = this.activeId();
    const { kept, hiddenIds } = this.partition();
    const list = kept.map((a) => this.entryOf(a, activeId));
    for (const e of list) if (this.deps.store.isAccountDisabled('pi', e.id)) e.disabled = true;
    for (const e of list) e.showInQuota = this.deps.store.isShownInQuota('pi', e.id);
    for (const e of list) {
      const mr = this.deps.store.getAccountMaxRunsOverride('pi', e.id);
      if (mr !== undefined) e.maxRuns = mr;
    }
    const defId = effectiveDefaultAccount(this.deps.store.state.delegateDefaultAccounts.pi, list);
    for (const e of list) {
      if (e.id === defId) e.delegateDefault = true;
      const lt = this.lastTests.get(e.id);
      if (lt) e.lastTest = { ...lt };
    }
    return {
      installed: true,
      list,
      login: this.login ? { ...this.login.state } : null,
      ...(hiddenIds.length ? { duplicates: hiddenIds.length } : {}),
    };
  }

  switchTo(id: string): Promise<void> {
    return this.serial(async () => {
      if (this.deps.store.isAccountDisabled('pi', id)) throw new HttpError(400, '该账号已停用，先启用再切换');
      const a = this.find(id);
      if (!a) throw new HttpError(404, '账号不存在');
      if (!fs.existsSync(a.dir)) throw new HttpError(410, '账号的数据目录不存在了，请移除后重新添加');
      if (!readPiCredential(a.dir, a.provider)) throw new HttpError(400, '该账号还没有登录');
      if (this.s.active === id) return;
      this.s.active = id;
      this.deps.store.save();
      this.notify();
    });
  }

  setLabel(id: string, label: unknown): void {
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    a.label = cleanLabel(label);
    this.deps.store.save();
    this.notify();
  }

  private async removeOne(id: string, force = false): Promise<void> {
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    if (this.login && this.login.target === id && this.busy()) throw new HttpError(409, '该账号正在登录');
    const running = this.running(id);
    if (running > 0) {
      if (!force) throw new HttpError(409, `该账号有 ${running} 个委派任务正在执行，请等它们结束后再移除`);
      await this.deps.stopAccount?.(id);
      this.runningCount.delete(id);
    }
    await safeRemoveAccountDir(a.dir, this.rootFn());
    this.authErrors.delete(id);
    this.lastTests.delete(id);
    this.s.list = this.s.list.filter((x) => x.id !== id);
    this.deps.store.clearDelegateDefaultAccount('pi', id);
    this.deps.store.clearAccountDisabled('pi', id);
    this.deps.store.clearAccountMaxRuns('pi', id);
    if (this.s.active === id) {
      const next = this.s.list.find(
        (x) => !this.deps.store.isAccountDisabled('pi', x.id) && this.loggedIn(x.id) === true,
      );
      this.s.active = next ? next.id : null;
    }
    this.deps.resetAccount?.(id);
  }

  remove(id: string, opts?: { force?: boolean }): Promise<void> {
    return this.serial(async () => {
      await this.removeOne(id, opts?.force === true);
      this.deps.store.save();
      this.notify();
    });
  }

  dedupe(): Promise<AccountDedupeResult> {
    return this.serial(async () => {
      const { hiddenIds } = this.partition();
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
        this.notify();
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

  private allocTempDir(): string {
    const root = this.rootFn();
    let id = newId();
    while (this.find(id) || fs.existsSync(path.join(root, id))) id = newId();
    const dir = path.join(root, id);
    mkdirPrivate(dir);
    ensurePiAgentDir(dir);
    return dir;
  }

  /**
   * 添加账号 / 重新登录（传 accountId）：
   * - oauth {provider}：提供方必须支持订阅登录；
   * - apiKey {provider, apiKey}；
   * - custom {baseUrl, apiKey, models?}：models 不填就 GET {baseUrl}/models。
   * 重新登录时提供方沿用原账号的（自定义接口账号只能用 custom 重新填）。
   */
  startLogin(opts: { method?: unknown; provider?: unknown; label?: unknown; accountId?: unknown; apiKey?: unknown; baseUrl?: unknown; models?: unknown }): AccountLogin {
    const info = this.resolveFn();
    if (!info) throw new HttpError(503, '没有安装 Pi');
    if (this.busy()) throw new HttpError(409, '已有一个登录正在进行');
    const method = opts.method;
    if (typeof method !== 'string' || !(METHODS as readonly string[]).includes(method)) throw new HttpError(400, '登录方式必须是 oauth、apiKey 或 custom');

    let target: PiStoredAccount | null = null;
    if (opts.accountId !== undefined && opts.accountId !== null) {
      if (typeof opts.accountId !== 'string') throw new HttpError(400, 'accountId 不合法');
      target = this.find(opts.accountId) ?? null;
      if (!target) throw new HttpError(404, '账号不存在');
    }

    let provider: string;
    if (method === 'custom') {
      if (target && target.provider !== PI_CUSTOM_PROVIDER) throw new HttpError(400, '这个账号不是自定义接口账号');
      provider = PI_CUSTOM_PROVIDER;
    } else {
      const p = target ? target.provider : opts.provider;
      if (typeof p !== 'string' || !PI_PROVIDER_RE.test(p)) throw new HttpError(400, '请选择模型提供方');
      if (p === PI_CUSTOM_PROVIDER) throw new HttpError(400, '自定义接口账号请用 custom 方式登录');
      const meta = PI_PROVIDERS.find((x) => x.id === p);
      if (!meta) throw new HttpError(400, '不支持这个模型提供方');
      if (method === 'oauth' && (!meta.oauth || !PI_OAUTH_MODULES[p])) throw new HttpError(400, `${meta.name} 不支持订阅登录，请用 API Key`);
      if (method === 'apiKey' && !meta.apiKey) throw new HttpError(400, `${meta.name} 只支持订阅登录`);
      provider = p;
    }

    let apiKey: string | null = null;
    let baseUrl: string | null = null;
    let models: string[] = [];
    if (method === 'apiKey' || method === 'custom') apiKey = cleanKey(opts.apiKey);
    if (method === 'custom') {
      // 重登时未重新填地址可沿用原账号的接口地址（模型范围与能力同样保留）
      const rawBaseUrl = typeof opts.baseUrl === 'string' && opts.baseUrl.trim()
        ? opts.baseUrl
        : target?.baseUrl ?? '';
      if (!rawBaseUrl) throw new HttpError(400, '请填写接口地址');
      baseUrl = normalizeBaseUrl(rawBaseUrl);
      if (!baseUrl) throw new HttpError(400, '接口地址必须是 http(s):// 开头的网址');
      models = parseModelIds(typeof opts.models === 'string' || Array.isArray(opts.models) ? (opts.models as string | string[]) : '');
    }

    let oauthModule: string | null = null;
    if (method === 'oauth') {
      const dir = piAiProvidersDir(info);
      const mod = PI_OAUTH_MODULES[provider]!;
      const file = dir ? path.join(dir, mod.file) : null;
      if (!file || !fs.existsSync(file)) throw new HttpError(503, '找不到 Pi 的登录模块，请在组件页重新安装 Pi');
      oauthModule = file;
    }

    const loginDir = this.allocTempDir();
    const state: AccountLogin = {
      loginId: newId(),
      status: 'starting',
      url: null,
      userCode: null,
      provider,
      prompt: null,
      progress: null,
      accountId: target?.id ?? null,
      error: null,
    };
    const job: LoginJob = {
      state,
      method: method as PiLoginMethod,
      provider,
      proc: null,
      loginDir,
      target: target?.id ?? null,
      label: cleanLabel(opts.label),
      baseUrl,
      error: null,
      timer: null,
      cancelTimer: null,
      finishing: false,
      cancelled: false,
    };
    this.login = job;

    if (method === 'oauth') {
      try {
        this.launchOauth(job, oauthModule!);
      } catch (e) {
        this.login = null;
        void this.discardDir(loginDir);
        throw new HttpError(500, `无法启动登录：${e instanceof Error ? e.message : String(e)}`);
      }
      job.timer = setTimeout(() => {
        void this.finishLogin(job, '登录超时');
        this.terminateJobProc(job, true);
      }, this.loginTimeoutMs);
      job.timer.unref?.();
    } else {
      state.progress = method === 'custom' && !models.length ? '正在读取接口的模型列表…' : '正在保存凭据…';
      void (async () => {
        try {
          if (method === 'custom') {
            const targetAccount = job.target ? this.find(job.target) : null;
            const existingIds = targetAccount ? readCustomModels(targetAccount.dir)?.models ?? [] : [];
            const existingRange = targetAccount ? readPiCustomRange(targetAccount.dir) : null;
            const explicitIds = models;
            const injected = this.deps.fetchModels;
            let ids: string[] = [];
            let catalog: PiCatalogModel[] = [];
            let range: PiCustomRange | undefined;
            const hasDeclared = (list: PiCatalogModel[]) => list.some((m) => m.declared !== false);
            const pullInjected = async (): Promise<PiCatalogModel[]> => normalizePiFetchResult(await injected!(baseUrl!, apiKey!));
            const pullCatalog = async (): Promise<PiCatalogModel[]> => {
              try { return await fetchPiModelsCatalog(baseUrl!, apiKey!, MODELS_FETCH_TIMEOUT_MS); } catch { return []; }
            };
            if (explicitIds.length) {
              // 指定模型范围：不扩展列表；只尝试能力目录，失败不挡登录（注入的旧 fetchModels 仍按原约定不调用）
              range = 'specified';
              ids = explicitIds;
              if (!injected) catalog = await pullCatalog();
            } else if (targetAccount && existingIds.length && existingRange !== 'auto') {
              // 旧账号（无范围记录）或指定范围：保留原模型范围，只尝试刷新能力
              range = existingRange ?? undefined;
              ids = existingIds;
              if (injected) {
                try { catalog = await pullInjected(); } catch { catalog = []; }
              } else {
                catalog = await pullCatalog();
              }
            } else if (targetAccount && existingIds.length && existingRange === 'auto') {
              // 普通自动列表重登：普通 /models 取全量，另取能力目录合并；失败回退保留原范围
              range = 'auto';
              if (injected) {
                try {
                  const norm = await pullInjected();
                  ids = norm.map((m) => m.id);
                  catalog = norm;
                } catch {
                  ids = existingIds;
                  catalog = [];
                }
                if (!ids.length) ids = existingIds;
              } else {
                const [listRes, capRes] = await Promise.allSettled([
                  fetchPiModelsList(baseUrl!, apiKey!, MODELS_FETCH_TIMEOUT_MS),
                  fetchPiModelsCatalog(baseUrl!, apiKey!, MODELS_FETCH_TIMEOUT_MS),
                ]);
                ids = listRes.status === 'fulfilled' && listRes.value.length ? listRes.value : existingIds;
                if (capRes.status === 'fulfilled') catalog = capRes.value;
              }
            } else {
              // 新账号（或无既有模型）的普通自动列表：普通 /models 取全量 + 能力目录按 id 合并
              range = 'auto';
              if (injected) {
                const norm = await pullInjected();
                ids = norm.map((m) => m.id);
                catalog = norm;
              } else {
                const [listRes, capRes] = await Promise.allSettled([
                  fetchPiModelsList(baseUrl!, apiKey!, MODELS_FETCH_TIMEOUT_MS),
                  fetchPiModelsCatalog(baseUrl!, apiKey!, MODELS_FETCH_TIMEOUT_MS),
                ]);
                if (listRes.status === 'rejected') throw fetchHttpError(listRes.reason);
                ids = listRes.value;
                if (capRes.status === 'fulfilled') catalog = capRes.value;
              }
              if (!ids.length) throw new HttpError(400, '接口没有返回模型，请手动填写模型');
            }
            if (!ids.length) throw new HttpError(400, '接口没有返回模型，请手动填写模型');
            const fetchedCap = hasDeclared(catalog);
            preparePiCustomModels({
              dir: loginDir,
              baseUrl: baseUrl!,
              ids,
              catalog,
              sourceDir: targetAccount?.dir ?? null,
              ...(range ? { range } : {}),
              ...(fetchedCap ? { checkedAt: Date.now() } : {}),
            });
          }
          writePiCredential(loginDir, provider, { type: 'api_key', key: apiKey! });
          await this.finishLogin(job, null);
        } catch (e) {
          await this.finishLogin(job, e instanceof Error ? e.message : String(e));
        }
      })();
    }
    this.notify();
    return { ...state };
  }

  private launchOauth(job: LoginJob, modulePath: string): void {
    const mod = PI_OAUTH_MODULES[job.provider]!;
    const env = piAccountEnv(job.loginDir, this.baseEnv);
    env.COSYEE_PI_LOGIN_MODULE = modulePath;
    env.COSYEE_PI_LOGIN_EXPORT = mod.exportName;
    env.COSYEE_PI_LOGIN_PROVIDER = job.provider;
    env.COSYEE_PI_LOGIN_AUTH = authFile(job.loginDir);
    const proc = (this.deps.spawnHelper ?? defaultSpawnHelper)(['--input-type=module', '-e', PI_LOGIN_HELPER_SOURCE], env);
    job.proc = proc;
    let buf = '';
    proc.stdout?.setEncoding?.('utf8');
    proc.stdout?.on('data', (d: Buffer | string) => {
      buf += d.toString();
      if (buf.length > 1024 * 1024) buf = '';
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) this.onHelperLine(job, line);
      }
    });
    proc.stderr?.on('data', () => { /* 不记录：可能含敏感信息 */ });
    proc.stdin?.on('error', () => {});
    proc.on('error', () => void this.finishLogin(job, '启动登录进程失败'));
    proc.on('close', (code) => {
      if (job.cancelTimer) {
        clearTimeout(job.cancelTimer);
        job.cancelTimer = null;
      }
      // Windows 上 Node 退出时偶发 libuv 断言崩溃（0xC0000409），凭据已写好就按成功处理
      if ((code === 0 || job.succeeded) && !job.cancelled) void this.finishLogin(job, null);
      else if (code === 2 || job.cancelled) void this.finishLogin(job, '已取消');
      else void this.finishLogin(job, job.error || `登录进程异常退出（${code ?? '?'}）`);
    });
  }

  private onHelperLine(job: LoginJob, line: string): void {
    const m = parseHelperLine(line);
    if (!m || job.state.status === 'done' || job.state.status === 'failed') return;
    const st = job.state;
    let changed = true;
    switch (m.t) {
      case 'prompt': {
        const kind: AccountLoginPrompt['kind'] = m.kind === 'select' ? 'select' : m.kind === 'secret' ? 'secret' : m.kind === 'manual_code' ? 'code' : 'text';
        st.prompt = {
          id: m.id,
          kind,
          message: sanitizeLogLine(m.message).slice(0, 500),
          placeholder: m.placeholder ? m.placeholder.slice(0, 200) : null,
          options: kind === 'select' && m.options ? m.options.slice(0, 20).map((o) => ({ id: o.id.slice(0, 100), label: o.label.slice(0, 200), description: o.description ? o.description.slice(0, 300) : null })) : null,
        };
        st.status = 'waiting';
        break;
      }
      case 'prompt_done':
        if (st.prompt?.id === m.id) st.prompt = null;
        break;
      case 'url':
        if (/^https?:\/\//i.test(m.url)) {
          st.url = m.url;
          if (m.instructions) st.progress = sanitizeLogLine(m.instructions).slice(0, 300);
          st.status = 'waiting';
        }
        break;
      case 'device':
        st.userCode = m.userCode.slice(0, 64);
        if (/^https?:\/\//i.test(m.url)) st.url = m.url;
        st.status = 'waiting';
        break;
      case 'info':
        if (m.message) st.progress = sanitizeLogLine(m.message).slice(0, 300);
        if (!st.url) {
          const link = m.links.find((l) => /^https?:\/\//i.test(l));
          if (link) st.url = link;
        }
        break;
      case 'progress':
        st.progress = sanitizeLogLine(m.message).slice(0, 300) || null;
        break;
      case 'error':
        job.error = m.message === 'cancelled' ? '已取消' : sanitizeLogLine(m.message).slice(0, 300) || '登录失败';
        changed = false;
        break;
      case 'done':
        job.succeeded = true;
        changed = false;
        break;
    }
    if (changed) this.notify();
  }

  /** 回答登录流程的问题 */
  answer(loginId: string, promptId: unknown, value: unknown): void {
    const job = this.login;
    if (!job || job.state.loginId !== loginId) throw new HttpError(404, '登录已结束或不存在');
    if (!this.busy()) throw new HttpError(409, '登录已结束');
    const p = job.state.prompt;
    if (!p || typeof promptId !== 'string' || p.id !== promptId) throw new HttpError(409, '这个问题已经过期了，请刷新');
    if (typeof value !== 'string' || value.length > ANSWER_MAX) throw new HttpError(400, '回答不合法');
    if (p.kind === 'select' && !(p.options ?? []).some((o) => o.id === value)) throw new HttpError(400, '请选择一个选项');
    try {
      job.proc?.stdin?.write(`${JSON.stringify({ t: 'answer', id: p.id, value: value.trim() })}\n`);
    } catch {
      throw new HttpError(500, '登录进程已退出');
    }
    job.state.prompt = null;
    this.notify();
  }

  private terminateJobProc(job: LoginJob, hard = false): void {
    const proc = job.proc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    try {
      proc.stdin?.write(`${JSON.stringify({ t: 'cancel' })}\n`);
      proc.stdin?.end();
    } catch { /* ignore */ }
    if (hard) {
      killProc(proc);
      return;
    }
    if (!job.cancelTimer) {
      job.cancelTimer = setTimeout(() => {
        job.cancelTimer = null;
        killProc(proc);
      }, CANCEL_KILL_GRACE_MS);
      job.cancelTimer.unref?.();
    }
  }

  cancelLogin(loginId: string): void {
    const job = this.login;
    if (!job || job.state.loginId !== loginId || !this.busy()) return;
    job.cancelled = true;
    this.terminateJobProc(job);
    void this.finishLogin(job, '已取消');
  }

  private async finishLogin(job: LoginJob, error: string | null): Promise<void> {
    const st = job.state;
    const terminal = (): boolean => st.status === 'done' || st.status === 'failed';
    if (terminal() || job.finishing) return;
    job.finishing = true;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    const fail = (msg: string): void => {
      if (terminal()) return;
      st.status = 'failed';
      st.error = msg;
      st.prompt = null;
      st.progress = null;
      const p = job.proc;
      if (p && p.exitCode === null && p.signalCode === null) p.once('close', () => void this.discardDir(job.loginDir));
      else void this.discardDir(job.loginDir);
      this.notify();
    };
    if (job.cancelled) return fail('已取消');
    if (error !== null) return fail(error);
    if (this.disposed) return fail('服务已关闭');

    const cred = readPiCredential(job.loginDir, job.provider);
    if (!cred) return fail('登录没有完成（没有拿到凭据）');
    const { identity, email } = piIdentity(job.provider, cred);
    if (identity && this.s.list.some((a) => a.id !== job.target && a.identityHash === identity)) return fail('这个账号已经添加过了');

    const authType: PiLoginMethod = job.method;
    if (job.target) {
      const stored = this.find(job.target);
      if (!stored) return fail('账号不存在');
      this.deps.resetAccount?.(stored.id);
      try {
        await replaceAuthFiles(
          job.loginDir,
          stored.dir,
          job.method === 'custom' ? ['auth.json', 'models.json', PI_CAPABILITIES_FILE] : ['auth.json', 'models.json'],
          'auth.json',
        );
      } catch {
        return fail('更新登录凭据失败，原登录未受影响');
      }
      await this.discardDir(job.loginDir);
      if (terminal()) return;
      stored.authType = authType;
      if (job.baseUrl) stored.baseUrl = job.baseUrl;
      if (identity) stored.identityHash = identity;
      else delete stored.identityHash;
      this.authErrors.delete(stored.id);
      this.deps.store.save();
      st.status = 'done';
      st.error = null;
      st.prompt = null;
      st.progress = null;
      this.notify();
      return;
    }

    const dir = job.loginDir;
    const id = path.basename(dir);
    if (this.s.list.some((x) => x.id === id || pathKey(x.dir) === pathKey(dir))) return fail('账号目录冲突，请重试');
    const sameProvider = this.s.list.filter((a) => a.provider === job.provider).length;
    const label = job.label || (email ? '' : sameProvider ? `${providerName(job.provider, job.baseUrl)} ${sameProvider + 1}` : '');
    this.s.list.push({
      id,
      label,
      dir,
      createdAt: this.now(),
      provider: job.provider,
      authType,
      ...(job.baseUrl ? { baseUrl: job.baseUrl } : {}),
      ...(identity ? { identityHash: identity } : {}),
    });
    if (!this.s.active || !this.find(this.s.active)) this.s.active = id;
    this.deps.store.save();
    st.accountId = id;
    st.status = 'done';
    st.error = null;
    st.prompt = null;
    st.progress = null;
    this.notify();
  }

  private async discardDir(dir: string): Promise<void> {
    if (this.s.list.some((a) => pathKey(a.dir) === pathKey(dir))) return;
    try {
      await safeRemoveAccountDir(dir, this.rootFn());
    } catch { /* 下次启动超过 1 小时会被清理 */ }
  }

  /** 一次性连通性测试（disabled 允许，同账号并发去重；--no-session 不留会话文件） */
  testAccount(id: string): Promise<AccountTestResult> {
    const a = this.find(id);
    if (!a) return Promise.reject(new HttpError(404, '账号不存在'));
    const info = this.resolveFn();
    if (!info) return Promise.reject(new HttpError(503, '没有安装 Pi'));
    if (!readPiCredential(a.dir, a.provider)) return Promise.reject(new HttpError(400, '该账号还没有登录'));

    const existing = this.testing.get(id);
    if (existing) return existing;

    const ref: PiAccountRef = { id: a.id, dir: a.dir, provider: a.provider, label: a.label || providerName(a.provider, a.baseUrl) };
    const p = this.execTestAccount(info, ref)
      .then((res) => {
        if (!this.disposed) {
          this.lastTests.set(id, toLastTest(res, this.now()));
          if (res.ok) this.noteAuthOk(id);
          this.notify();
        }
        return res;
      })
      .finally(() => {
        if (this.testing.get(id) === p) this.testing.delete(id);
      });
    this.testing.set(id, p);
    return p;
  }

  private async execTestAccount(info: PiInfo, ref: PiAccountRef): Promise<AccountTestResult> {
    const startMs = this.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.testTimeoutMs);
    timer.unref?.();

    if (this.deps.runTest) {
      try {
        return await this.deps.runTest({ info, account: ref, signal: ac.signal });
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

    ensurePiAgentDir(ref.dir);
    const cwd = os.tmpdir();
    const args = [
      '--mode', 'rpc',
      '--offline',
      '--no-session',
      '--no-tools', '--no-skills', '--no-extensions', '--no-mcp',
      '--no-context-files', '--no-prompt-templates', '--no-themes', '--no-approve',
      '--thinking', 'off',
    ];
    const spec = piSpawnSpec(info, args);
    let onEvent: ((ev: Record<string, unknown>) => void) | null = null;
    if (proxyPending()) await waitProxyReady();
    const proc = new PiRpcProcess(
      { command: spec.command, args: spec.args, verbatim: spec.verbatim, cwd, env: piAccountEnv(ref.dir, this.baseEnv) },
      { onEvent: (ev) => onEvent?.(ev) },
    );

    let chosenModel = '';
    let actualModel = '';
    try {
      const stateRes = await proc.request('get_state', {}, Math.min(30_000, this.testTimeoutMs));
      if (!stateRes.success) throw new Error(stateRes.error || 'Pi 启动失败');
      const stateModel =
        stateRes.data && typeof stateRes.data === 'object' && !Array.isArray(stateRes.data)
          ? (stateRes.data as Record<string, unknown>).model
          : null;
      const currentModelId =
        stateModel && typeof stateModel === 'object' && !Array.isArray(stateModel) && typeof (stateModel as Record<string, unknown>).id === 'string'
          ? String((stateModel as Record<string, unknown>).id)
          : null;

      let models: ReturnType<typeof parsePiModels> = [];
      try {
        const availRes = await proc.request('get_available_models', {}, 15_000);
        if (availRes.success) models = parsePiModels(availRes.data, ref.provider);
      } catch { /* 查不到模型列表时退回 currentModelId */ }

      const picked = pickPiTestModel(models, currentModelId);
      chosenModel = picked ?? currentModelId ?? '';
      if (picked && picked !== currentModelId) {
        const setRes = await proc.request('set_model', { provider: ref.provider, modelId: picked }, 15_000);
        if (setRes.success) actualModel = picked;
        else actualModel = currentModelId ?? '';
      } else {
        actualModel = chosenModel;
      }

      const reply = await new Promise<string>((resolve, reject) => {
        let text = '';
        let streamed = false;
        let errMsg = '';
        let settled = false;
        const done = (fn: () => void) => {
          if (settled) return;
          settled = true;
          onEvent = null;
          ac.signal.removeEventListener('abort', onAbort);
          fn();
        };
        const onAbort = () => {
          proc.write({ type: 'abort', id: 'acct-test-abort' });
          done(() => reject(new Error(`测试超时（${Math.round(this.testTimeoutMs / 1000)}s）`)));
        };
        if (ac.signal.aborted) return onAbort();
        ac.signal.addEventListener('abort', onAbort, { once: true });
        void proc.exited.then(() => done(() => reject(new Error(proc.exitMessage() || 'Pi 测试进程异常退出'))));

        onEvent = (ev) => {
          if (ev.type === 'message_start') streamed = false;
          if (ev.type === 'message_update') {
            const ae = ev.assistantMessageEvent && typeof ev.assistantMessageEvent === 'object' ? (ev.assistantMessageEvent as Record<string, unknown>) : null;
            if (ae?.type === 'text_delta' && typeof ae.delta === 'string' && ae.delta) {
              streamed = true;
              text += ae.delta;
            }
            return;
          }
          if (ev.type === 'message_end') {
            const m = ev.message && typeof ev.message === 'object' ? (ev.message as Record<string, unknown>) : null;
            if (!m || m.role !== 'assistant') return;
            if (typeof m.model === 'string' && m.model) actualModel = m.model;
            if (m.stopReason === 'error') errMsg = typeof m.errorMessage === 'string' && m.errorMessage ? m.errorMessage : 'Pi 测试失败';
            if (!streamed && Array.isArray(m.content)) {
              for (const c of m.content) {
                if (c && typeof c === 'object' && (c as Record<string, unknown>).type === 'text' && typeof (c as Record<string, unknown>).text === 'string') {
                  text += String((c as Record<string, unknown>).text);
                }
              }
            }
            return;
          }
          if (ev.type === 'agent_settled' || ev.type === 'agent_end') {
            if (errMsg && !text) done(() => reject(new Error(`Pi：${errMsg}`)));
            else done(() => resolve(text));
          }
        };

        proc.request('prompt', { message: TEST_PROMPT }, this.testTimeoutMs).then(
          (res) => {
            if (!res.success) done(() => reject(new Error(`Pi：${res.error || '拒绝了请求'}`)));
          },
          (e) => done(() => reject(e instanceof Error ? e : new Error(String(e)))),
        );
      });

      const trimmed = reply.trim();
      return {
        ok: true,
        model: actualModel || chosenModel,
        ms: Math.max(0, this.now() - startMs),
        ...(trimmed ? { reply: trimmed.slice(0, TEST_REPLY_MAX) } : {}),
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
      proc.dispose();
    }
  }

  dispose(): void {
    if (this.login && this.busy()) {
      const job = this.login;
      job.cancelled = true;
      if (job.proc) killProc(job.proc);
      void this.finishLogin(job, '服务已关闭');
    }
    this.disposed = true;
  }
}
