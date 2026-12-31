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
import { SharedProbe } from './shared-probe.js';
import { safeModelId } from './model-id.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PI_CUSTOM_PROVIDER,
  PI_PROVIDERS,
  type AccountDedupeResult,
  type AccountLastTest,
  type AccountLoginPrompt,
  type AccountTestResult,
  type LedgerAccountKind,
  type PiAccountEntry,
  type PiAccountList,
  type PiLoginMethod,
} from '@cosyee/shared';
import { killTree } from '../cli/process.js';
import { isTesting } from '../engine/runtime/diagnostic.js';
import { resolveNodeBin } from '../engine/runtime/nodeBin.js';
import { sanitizeLogLine } from '../cli/command.js';
import { piAiProvidersDir, resolvePiInfo, type PiInfo } from '../delegate/pi.js';
import { parseHelperLine, piGuestLoginArgs, PI_LOGIN_HELPER_SOURCE } from '../delegate/piLoginHelper.js';
import { piAccountsRoot, pathKey } from '../paths.js';
import { ACCOUNT_ID_RE, HttpError, PI_PROVIDER_RE, effectiveDefaultAccount, type PiStoredAccount, type StateStore } from '../workspaces.js';
import { accountUseCount, acquireAccountDiagnosticUse, acquireAccountUse, assertAccountAvailable, type AccountUseLease } from './account-purge.js';
import { replaceAuthFiles, cleanupEmptyAccountDirs } from './fs.js';
import { EngineFault, fault, type DriverProcess } from '../engine/contract.js';
import type { VmLogin } from './index.js';
import { isolatedAccountsRoot, isIsolatedDir, vmAccountRoot } from './isolated.js';
import type { AccountPlace } from '@cosyee/shared';
import type { AdapterInspection, AdapterLoginContext, AdapterLoginHandle, AdapterLoginOutcome } from './types.js';
import { commitStagedAccount, allocateStagingDir, cleanupStagingDirs, discardStagingDir, hasStagingMarker, verifyStagingMarker } from './loginStaging.js';
import { ensurePiAgentDir, piAccountEnv } from './pi-env.js';
import {
  authFile,
  fetchPiModelsCatalog,
  fetchPiModelsList,
  managePiCustomModels,
  PiModelManagementError,
  normalizeBaseUrl,
  normalizePiFetchResult,
  parseModelIds,
  PI_CAPABILITIES_FILE,
  PiModelsFetchError,
  preparePiCustomModels,
  parseCredential,
  piIdentity,
  planOf,
  PI_OAUTH_MODULES,
  providerName,
  readCustomModels,
  readPiCustomRange,
  readPiCredential,
  readObject,
  writePiCredential,
  plainPiAccountDir,
  type PiFetch,
  ensurePiCustomCapabilities,
  type PiCatalogModel,
  type PiCustomRange,
} from './pi-status.js';
import {
  TEST_TIMEOUT_MS,
  toLastTest,
} from './reset-probe.js';
import { cleanLabel } from './label.js';

const ORPHAN_MAX_AGE_MS = 60 * 60_000;
const ANSWER_MAX = 8192;
/** Pi 账号认证失败标记的有效期：过期后再试一次（凭据可能在外面刷新过） */
const AUTH_ERROR_TTL = 15 * 60_000;
const MODELS_FETCH_TIMEOUT_MS = 15_000;
const METHODS: readonly PiLoginMethod[] = ['oauth', 'apiKey', 'custom'];

import { guestSessionRoot } from './guestSessions.js';
import type { GuestAccount } from '../vm/accountProtocol.js';

interface PiAccountRef {
  guest?: GuestAccount;
  id: string;
  generation?: number;
  /** PI_CODING_AGENT_DIR */
  dir: string;
  /** auth.json 里的提供方 id；运行时只用这个提供方的模型 */
  provider: string;
  label?: string;
}

interface PiAccountSource {
  active(): PiAccountRef | null;
  accountFor(id: string): PiAccountRef | null;
  /** 账号是否已登录（看凭据文件与最近的认证失败，不起进程不联网）；账号不存在为 null */
  loggedIn(id: string): boolean | null;
  /** 运行报认证失败：标记账号需要重新登录 */
  noteAuthError?(id: string, message: string): void;
  /** 运行成功（拿到过模型回复）：清除认证失败标记 */
  noteAuthOk?(id: string): void;
  /** 持有到进程真实关闭。模型查询只占用目录，不计入执行任务数。 */
  track?(id: string, generation?: number, purpose?: 'run' | 'models'): () => void;
  captureAccount?(id: string): () => boolean;
}

export interface PiAccountsDeps {
  guestProbe?(id: string, request?: Parameters<typeof managePiCustomModels>[1], signal?: AbortSignal): Promise<Record<string, unknown>>;
  store: StateStore;
  activeStagingDirs?(): ReadonlySet<string>;
  /** 不能从本机替这个账号联网的原因；没给就不限制 */
  hostBlocked?: (accountId: string) => string | undefined;
  /** 该账号运行在虚拟机里（走新引擎，不受 hostBlocked 与本机 CLI 缺失阻断） */
  isVmAccount?: (accountId: string) => boolean;
  vmRunning?: (id: string) => boolean;
  vmFetch?(id: string, url: string, init: RequestInit): Promise<Response>;
  /** 不能在本机重新登录的原因；添加新账号不检查 */
  loginBlocked?: (accountId: string) => string | undefined;
  vmLogin?: Pick<VmLogin, 'page'> & {
    start(id: string, signal: AbortSignal, argv: readonly string[]): Promise<DriverProcess>;
    fetch(id: string, url: string, init: RequestInit): Promise<Response>;
  };
  /** 只读 Pi 快照索引的当前账号。服务尚未就绪时返回 null。 */
  snapshotActiveId?: () => string | null;
  occupied?: (id: string) => boolean;
  /** 账号列表 / 当前账号 / 登录态变化时回调 */
  onChanged?: () => void;
  /** 重新登录 / 移除后丢掉该账号的模型缓存 */
  resetAccount?: (accountId: string) => void;
  /** 兼容既有依赖注入，软移除不会中断运行中的任务 */
  stopAccount?: (accountId: string) => void | Promise<void>;
  /** 测试替换 */
  resolvePi?: () => PiInfo | null;
  accountsRoot?: () => string;
  spawnHelper?: (args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  /** 自定义接口：普通 /models 全量列表（测试可注入 string[] 或能力对象） */
  fetchModels?: (baseUrl: string, apiKey: string) => Promise<unknown>;
  now?: () => number;
  baseEnv?: NodeJS.ProcessEnv;
  /** 测试替换：执行一次性连通性测试 */
  runTest?: (o: { info: PiInfo | null; account: PiAccountRef; signal: AbortSignal }) => Promise<AccountTestResult>;
  testTimeoutMs?: number;
}

interface LoginTarget {
  place?: AccountPlace;
  use?: AccountUseLease;
  id: string;
  dir: string;
  generation: number;
  identityHash?: string;
  authType?: PiLoginMethod;
  provider: string;
}

interface AdapterAttempt {
  ctx: AdapterLoginContext;
  resolve(result: AdapterLoginOutcome): void;
  reject(error: Error): void;
}

interface LoginJob {
  adapter: AdapterAttempt;
  closed?: Promise<void>;
  vm?: { abort: AbortController; page?: ReturnType<VmLogin['page']> };
  state: { url: string | null; userCode: string | null; prompt: AccountLoginPrompt | null; progress: string | null };
  method: PiLoginMethod;
  provider: string;
  proc: ChildProcess | null;
  loginDir: string;
  target: LoginTarget | null;
  label: string;
  baseUrl: string | null;
  error: string | null;
  finishing: boolean;
  cancelled: boolean;
  /** 辅助脚本已报告 done（凭据已写入 auth.json） */
  succeeded?: boolean;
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
  return spawn(resolveNodeBin(), args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}

function fetchHttpError(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  if (e instanceof PiModelsFetchError) {
    if (e.kind === 'auth') return new HttpError(400, `接口拒绝了这个 Key（HTTP ${e.status}）`);
    if (e.kind === 'http') return new HttpError(400, `读取模型列表失败（HTTP ${e.status}），请手动填写模型`);
    if (e.kind === 'too_large') return new HttpError(400, '模型列表太大，请手动填写模型');
    if (e.kind === 'invalid') return new HttpError(400, `读取模型列表失败（${e.message}），请手动填写模型`);
  }
  return new HttpError(400, '连接接口失败，请检查地址，或手动填写模型');
}

function safeGuestDir(dir: string): boolean {
  if (!isIsolatedDir(dir, 'pi')) return false;
  try { plainPiAccountDir(dir, vmAccountRoot('pi')); return true; }
  catch { return false; }
}

/** API Key 的基本校验：去空白、长度、不能有控制字符 */
function cleanKey(v: unknown): string {
  if (typeof v !== 'string') throw new HttpError(400, '缺少 API Key');
  const k = v.trim();
  if (!k || k.length > 1024 || /[\r\n\x00-\x1f\x7f\s]/.test(k)) throw new HttpError(400, 'API Key 格式不合法');
  return k;
}

export class PiAccounts implements PiAccountSource {
  private readingSnapshotActive = false;
  private login: LoginJob | null = null;
  private serialQ: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly authErrors = new Map<string, string>();
  /** 记下认证失败的时间：过了 AUTH_ERROR_TTL 自动失效，凭据在外面刷新过也能重新用上 */
  private readonly authErrorAt = new Map<string, number>();
  private readonly runningCount = new Map<string, number>();
  // 运行回调只带 id，跨代并发时等旧任务退出再采信，避免旧错误污染新登录。
  private readonly runs = new Map<string, Set<{ generation: number; identity: string | null }>>();
  private readonly testing = new Map<string, SharedProbe<AccountTestResult>>();
  private readonly lastTests = new Map<string, AccountLastTest>();
  private readonly now: () => number;
  private readonly resolveFn: () => PiInfo | null;
  private readonly rootFn: () => string;
  private readonly testTimeoutMs: number;
  private readonly baseEnv: NodeJS.ProcessEnv;

  constructor(private readonly deps: PiAccountsDeps) {
    this.now = deps.now ?? Date.now;
    this.resolveFn = deps.resolvePi ?? (() => resolvePiInfo());
    this.rootFn = deps.accountsRoot ?? piAccountsRoot;
    this.testTimeoutMs = deps.testTimeoutMs ?? TEST_TIMEOUT_MS;
    this.baseEnv = deps.baseEnv ?? process.env;
  }

  private get db() {
    return this.deps.store.accountDb;
  }

  isLoggingIn(id: string): boolean {
    return this.login?.target?.id === id;
  }

  private projection?: { revision: number; list: PiStoredAccount[] };
  private get s() {
    const state = this.deps.store.state.piAccounts;
    const revision = this.db.revision;
    if (this.projection?.revision === revision) return { active: state.active, list: this.projection.list };
    const guests: PiStoredAccount[] = [];
    for (const r of this.db.listFamily('pi')) if (r.guest && r.provider && r.authType) guests.push({
      id: r.id, label: r.label, provider: r.provider, authType: r.authType, createdAt: r.createdAt,
      dir: guestSessionRoot(r.guest), identityHash: r.identityHash, baseUrl: r.api?.origin });
    const list = guests.length ? [...state.list, ...guests] : state.list;
    this.projection = { revision, list };
    return { active: state.active, list };
  }

  private find(id: string): PiStoredAccount | undefined {
    return this.s.list.find((a) => a.id === id);
  }

  installed(): boolean {
    return this.resolveFn() !== null;
  }

  // ───────────── PiAccountSource ─────────────

  /** 显式默认优先，未绑定时复用快照的登录排序。这里只读内存，执行资格仍由 accountFor 校验。 */
  activeId(): string | null {
    const { active, list } = this.s;
    const place = (id: string) => this.db.placeOf({ family: 'pi', id });
    const hasVm = list.some(a => place(a.id) === 'vm');
    const host = !hasVm || this.installed();
    const enabled = (id: string) => (place(id) === 'vm' || (host && place(id) === 'host')) && !this.deps.store.isAccountDisabled('pi', id);
    if (active && this.find(active) && (enabled(active) || this.db.get({ family: 'pi', id: active })?.directoryPlace)) return active;
    if (this.readingSnapshotActive) return null;
    if (this.deps.snapshotActiveId) {
      this.readingSnapshotActive = true;
      try {
        const id = this.deps.snapshotActiveId();
        if (id && this.find(id) && enabled(id)) return id;
      } finally {
        this.readingSnapshotActive = false;
      }
    }
    if (!hasVm) return list.find(a => enabled(a.id))?.id ?? null;
    const candidates = list.filter(a => enabled(a.id));
    return (candidates.find(a => {
      const status = this.db.get({ family: 'pi', id: a.id })?.observation?.login.status ?? 'unknown';
      return status === 'loggedIn' || (place(a.id) === 'vm' && status === 'unknown');
    }) ?? candidates[0])?.id ?? null;
  }

  active(): PiAccountRef | null {
    const id = this.activeId();
    return id ? this.accountFor(id) : null;
  }

  /** 仅用于执行。展示和手工登录仍按原本的账号记录读取。 */
  private executionTarget(id: string) {
    if (this.disposed || typeof id !== 'string' || !ACCOUNT_ID_RE.test(id) || id === 'default' || this.isLoggingIn(id)) return null;
    const key = { family: 'pi' as const, id };
    try {
      assertAccountAvailable(this.db, key);
      const row = this.db.readable(key);
      if (row?.place === 'vm') {
        if (!row.guest || !row.provider || row.hiddenIdentity || row.disabled && !isTesting('pi', id) || !this.loggedIn(id)) return null;
        const ref: PiAccountRef = { id, guest: row.guest, dir: guestSessionRoot(row.guest), provider: row.provider, label: row.label, generation: row.generation };
        return { ref, generation: row.generation, identity: row.identityHash ?? null };
      }
      if (!row?.dir || !row.provider || row.family !== key.family || row.id !== id ||
          row.removedAt !== null || (row.disabled && !isTesting('pi', id)) || row.hiddenIdentity !== undefined) return null;
      const { dir, provider, generation } = row;
      // 快照的同身份胜者优先当前账号，再按创建时间、位置、ID 排序。只查同哈希行。
      if (row.authType === 'oauth' && row.identityHash && this.s.active !== id) {
        const peers = this.db.byIdentity('pi', row.identityHash);
        if (peers.length > 1) {
          const active = this.activeId();
          for (const peer of peers) {
            if (active === id || peer.id === id) continue;
            const other = this.db.get(peer);
            if (other && other.place !== row.place) continue;
            if (!other || other.id === active ||
                (other.createdAt - row.createdAt || other.position - row.position || (other.id < id ? -1 : 1)) < 0) return null;
          }
        }
      }
      const cred = readPiCredential(dir, provider);
      if (!cred || (row.authType === 'oauth') !== (cred.type === 'oauth')) return null;
      const identity = piIdentity(provider, cred).identity;
      if (row.identityHash && row.identityHash !== identity) return null;
      const ref: PiAccountRef = { id, dir, provider, generation, label: row.label || providerName(provider, row.baseUrl) };
      return { ref, identity, generation };
    } catch { return null; }
  }

  accountFor(id: string): PiAccountRef | null {
    return this.executionTarget(id)?.ref ?? null;
  }

  /** 延迟执行前核对原账号，不重新解析默认账号，不持有原始凭据。 */
  captureAccount(id: string): () => boolean {
    const initial = this.executionTarget(id);
    if (!initial) return () => false;
    return () => {
      const current = this.executionTarget(id);
      return !!current && current.generation === initial.generation && current.ref.dir === initial.ref.dir
        && current.ref.provider === initial.ref.provider && current.identity === initial.identity;
    };
  }

  loggedIn(id: string): boolean | null {
    if (typeof id !== 'string' || !ACCOUNT_ID_RE.test(id) || id === 'default') return null;
    const a = this.db.readable({ family: 'pi', id });
    if (a?.place === 'vm') return !!a.guest && a.observation?.login.status === 'loggedIn';
    if (!a?.dir || !a.provider || a.removedAt !== null) return null;
    if (this.authErrorFresh(id)) return false;
    return readPiCredential(a.dir, a.provider) !== null;
  }

  supportsSnapshotRefresh(_id: string): boolean {
    return false;
  }

  async refreshSnapshot(_id: string, _generation: number, _signal: AbortSignal): Promise<boolean> {
    // Pi 没有额度接口。只接收登录和实际运行产生的认证状态。
    return false;
  }

  /** 迁移或重新启用时只读本地凭据。文件不可读或格式不明不能证明已经登出。 */
  public async observeLocalLogin(id: string, generation: number, signal: AbortSignal): Promise<void> {
    if (id === 'default' || !ACCOUNT_ID_RE.test(id)) return;
    const key = { family: 'pi' as const, id };
    const at = this.now();
    const initial = this.db.readable(key);
    if (initial?.place === 'vm') {
      if (!initial.guest || initial.disabled || initial.generation !== generation || !this.deps.vmRunning?.(id)) return;
      const status = await this.deps.guestProbe?.(id, undefined, signal).catch(() => null);
      if (!signal.aborted && status?.loggedIn && this.db.get(key)?.generation === generation)
        this.observeAuth(id, initial.api || status.identityHash === initial.identityHash ? 'loggedIn' : 'invalid');
      return;
    }
    const current = () => {
      if (this.disposed || signal.aborted || this.isLoggingIn(id)) return;
      try { assertAccountAvailable(this.db, key); } catch { return; }
      const row = this.db.readable(key);
      if (!row?.dir || !row.provider || row.family !== key.family || row.id !== id || row.generation !== generation ||
          row.disabled || row.hiddenIdentity || row.removedAt !== null || (row.observation?.login.checkedAt ?? -1) >= at) return;
      if (row.place !== 'host') return;
      return { dir: row.dir, provider: row.provider, identityHash: row.identityHash, observation: row.observation };
    };
    const target = current();
    if (!target) return;
    const { dir, provider } = target;
    let status: 'loggedIn' | 'loggedOut' | 'invalid';
    let identity: string | null = null;
    try {
      const parent = await fs.promises.lstat(dir).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e;
        return null;
      });
      if (parent && !parent.isDirectory()) return;
      const beforeRead = current();
      if (beforeRead?.dir !== dir || beforeRead.provider !== provider) return;
      const file = authFile(dir);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) {
        status = 'loggedOut';
      } else {
        if (!parent || !stat.isFile()) return;
        // 只读一次，同一份凭据同时用于确认登录和计算身份。
        const auth = readObject(file);
        if (!auth) return;
        if (!Object.hasOwn(auth, provider)) {
          status = 'loggedOut';
        } else {
          const cred = parseCredential(auth[provider]);
          if (!cred) return;
          identity = piIdentity(provider, cred).identity;
          // 过期令牌不能单独证明本地换号，尤其不能据此抹去既有身份和观测。
          if (cred.type === 'oauth' && cred.expires !== null && cred.expires <= at
              && identity !== beforeRead.identityHash && (beforeRead.identityHash || beforeRead.observation)) return;
          // 与 loggedIn 同一规则，短令牌过期由 Pi 处理，不触发续期或清除认证错误。
          const failedAt = this.authErrorAt.get(id);
          status = failedAt !== undefined && at - failedAt < AUTH_ERROR_TTL ? 'invalid' : 'loggedIn';
        }
      }
    } catch { return; }
    const revision = this.db.revision;
    const latest = current();
    if (latest?.dir !== dir || latest.provider !== provider) return;
    const old = latest.observation;
    if (!identity && status !== 'loggedOut' && (latest.identityHash || old)) return;
    if (identity && identity !== latest.identityHash) {
      if (this.inUse(id) || Math.max(old?.lastTest?.at ?? -1, ...Object.values(old?.profileAt ?? {})) >= at) return;
      this.db.write([
        { op: 'patch', key, patch: { identityHash: identity } },
        { op: 'observe', key, generation: generation + 1, value: { at, login: { status: 'loggedIn' } } },
      ], revision);
      this.authErrors.delete(id);
      this.authErrorAt.delete(id);
      this.lastTests.delete(id);
      return;
    }
    this.db.write([{ op: 'observe', key, generation, value: { at, login: { status } } }], revision);
  }

  private observeAuth(id: string, status: 'loggedIn' | 'invalid'): boolean {
    if (this.disposed || this.isLoggingIn(id) || !this.find(id)) return false;
    const key = { family: 'pi' as const, id };
    const row = this.db.readable(key);
    if (!row?.provider || row.removedAt !== null || (row.place === 'vm' ? !row.guest : !row.dir)) return false;
    const identity = row.guest ? row.identityHash : piIdentity(row.provider, readPiCredential(row.dir!, row.provider)).identity;
    if (identity && row.identityHash && identity !== row.identityHash) return false;
    for (const run of this.runs.get(id) ?? []) {
      if (run.generation !== row.generation || (run.identity && identity && run.identity !== identity)) return false;
    }
    const at = this.now();
    if ((row.observation?.login.checkedAt ?? -1) > at) return false;
    if (!row.disabled) this.db.write([{ op: 'observe', key, generation: row.generation, value: { at, login: { status } } }]);
    return true;
  }

  noteAuthError(id: string, message: string): void {
    if (!this.observeAuth(id, 'invalid')) return;
    const msg = this.isGuest(id) ? '认证失败，请在管理界面重新登录' : sanitizeLogLine(message).slice(0, 300) || '认证失败';
    this.authErrorAt.set(id, this.now());
    if (this.authErrors.get(id) === msg) return;
    this.authErrors.set(id, msg);
    this.notify();
  }

  noteAuthOk(id: string): void {
    if (!this.observeAuth(id, 'loggedIn')) return;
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

  track(id: string, generation?: number, purpose: 'run' | 'models' = 'run'): () => void {
    const target = this.executionTarget(id);
    if (!target || (generation !== undefined && generation !== target.generation)) throw new Error('Pi 账号已失效');
    const lease = acquireAccountUse(this.db, { family: 'pi', id });
    if (!lease || lease.generation !== target.generation) {
      lease?.release();
      throw new Error('Pi 账号已失效');
    }
    // 模型目录读取同样占用目录，但不增加运行计数或触发列表变更。
    if (purpose === 'models') return () => lease.release();
    const run = { generation: target.generation, identity: target.identity };
    const runs = this.runs.get(id) ?? new Set<typeof run>();
    runs.add(run);
    this.runs.set(id, runs);
    this.runningCount.set(id, (this.runningCount.get(id) ?? 0) + 1);
    this.notify();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      lease.release();
      runs.delete(run);
      if (!runs.size) this.runs.delete(id);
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
      this.db.write([{ op: 'active', family: 'pi', id: null }]);
    }
    const activeLoginDirs = new Set(this.deps.activeStagingDirs?.());
    if (this.login) activeLoginDirs.add(pathKey(this.login.loginDir));
    cleanupStagingDirs({
      roots: [this.rootFn(), isolatedAccountsRoot('pi')],
      family: 'pi',
      db: this.db,
      activeDirs: activeLoginDirs,
      isProtected: id => this.isDirProtected(id),
    });
    this.cleanupOrphanDirs();
  }

  isDirProtected(id: string): boolean {
    return this.running(id) > 0 || !!this.deps.occupied?.(id);
  }

  private cleanupOrphanDirs(): void {
    cleanupEmptyAccountDirs(this.rootFn(), this.now() - ORPHAN_MAX_AGE_MS, ACCOUNT_ID_RE, (name, full) => {
      const db = this.db;
      if (db.hasReservedId({ family: 'pi', id: name }) || db.hasReservedDir(full)) return false;
      if (this.login && pathKey(this.login.loginDir) === pathKey(full)) return false;
      if (hasStagingMarker(full)) return false;
      return !fs.existsSync(path.join(full, 'auth.json'));
    });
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
    const row = this.db.get({ family: 'pi', id: a.id });
    const unsafe = row?.place !== 'host' || !!row.directoryPlace;
    const cred = unsafe ? null : readPiCredential(a.dir, a.provider);
    const authError = this.authErrorFresh(a.id) ? (this.authErrors.get(a.id) ?? null) : null;
    const { email } = piIdentity(a.provider, cred);
    return {
      id: a.id,
      label: a.label,
      provider: a.provider,
      providerName: providerName(a.provider, a.baseUrl),
      authType: a.authType,
      plan: planOf(a.provider, a.authType),
      loggedIn: row?.place === 'vm' ? !!row.guest && row.observation?.login.status === 'loggedIn' : row?.directoryPlace ? row.observation?.login.status === 'loggedIn' : cred !== null && !authError,
      authError: row?.place === 'vm' ? (row.guest && row.observation?.login.status === 'loggedIn' ? null : '请在管理界面重新登录') : row?.directoryPlace ? null : cred === null ? '凭据文件不见了，请重新登录' : authError,
      active: a.id === activeId,
      running: this.running(a.id),
      email,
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
      const h = r.a.authType === 'oauth' && r.a.identityHash && `${this.db.placeOf({ family: 'pi', id: r.a.id })}:${r.a.identityHash}`;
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
    const installed = this.installed();
    const activeId = this.activeId();
    const { kept: allKept, hiddenIds } = this.partition();
    const kept = installed ? allKept : allKept.filter((a) => this.isGuest(a.id));
    if (!installed && !kept.length) return { installed: false, list: [] };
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
      installed,
      list,
      ...(hiddenIds.length ? { duplicates: hiddenIds.length } : {}),
    };
  }

  clearActive(): Promise<void> {
    return this.serial(async () => {
      if (this.s.active === null) return;
      this.db.write([{ op: 'active', family: 'pi', id: null }]);
      this.notify();
    });
  }

  switchTo(id: string): Promise<void> {
    return this.serial(async () => {
      if (this.deps.store.isAccountDisabled('pi', id)) throw new HttpError(400, '该账号已停用，先启用再切换');
      const a = this.find(id);
      if (!a) throw new HttpError(404, '账号不存在');
      const problem = this.db.directoryProblem({ family: 'pi', id });
      if (problem) throw new HttpError(problem.code, problem.error);
      if (!this.isGuest(id) && !fs.existsSync(a.dir)) throw new HttpError(410, '账号的数据目录不存在了，请移除后重新添加');
      if (this.isGuest(id) ? !this.loggedIn(id) : !readPiCredential(a.dir, a.provider)) throw new HttpError(400, '该账号还没有登录，请重新登录');
      if (this.s.active === id) return;
      this.db.write([{ op: 'active', family: 'pi', id }]);
      this.notify();
    });
  }

  setLabel(id: string, label: unknown): void {
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    this.db.write([{ op: 'patch', key: { family: 'pi', id }, patch: { label: cleanLabel(label) } }]);
    this.notify();
  }

  private inUse(id: string, target?: LoginTarget): boolean {
    return this.testing.has(id) || this.running(id) > 0 || !!this.deps.occupied?.(id)
      || accountUseCount(this.db, { family: 'pi', id }, 'operation') > (target?.use ? 1 : 0);
  }

  private removeOne(id: string): void {
    if (id === 'default') throw new HttpError(409, '不能移除本机账号');
    if (!this.find(id)) throw new HttpError(404, '账号不存在');
    if (this.isLoggingIn(id)) throw new HttpError(409, '该账号正在登录');
    if (this.inUse(id)) throw new HttpError(409, '该账号有任务正在执行，请等它们结束后再移除');
    const family = 'pi' as const;
    const next = this.s.active === id
      ? this.s.list.find((a) => a.id !== id && !this.deps.store.isAccountDisabled(family, a.id) && this.loggedIn(a.id))
      : undefined;
    const at = this.now();
    if (this.isLoggingIn(id) || this.inUse(id)) throw new HttpError(409, '该账号正在使用');
    this.db.write([
      { op: 'remove', key: { family, id }, at },
      ...(next ? [{ op: 'active' as const, family, id: next.id }] : []),
    ]);
    this.authErrors.delete(id);
    this.authErrorAt.delete(id);
    this.deps.resetAccount?.(id);
    this.lastTests.delete(id);
  }

  remove(id: string, opts?: { force?: boolean }): Promise<void> {
    if (opts?.force) return Promise.reject(new HttpError(409, '不支持强制移除账号'));
    if (this.isLoggingIn(id)) return Promise.reject(new HttpError(409, '该账号正在登录'));
    return this.serial(async () => {
      this.removeOne(id);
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
          this.removeOne(id);
          removed++;
        } catch {
          skipped++;
        }
      }
      if (removed > 0) {
        this.notify();
      }
      return { removed, skipped };
    });
  }

  // ───────────── 登录 ─────────────

  isGuest(id: string): boolean {
    return this.db.placeOf({ family: 'pi', id }) === 'vm' || !!this.deps.isVmAccount?.(id);
  }

  private modelRequest(id: string): PiFetch {
    const { vmFetch, vmRunning } = this.deps;
    if (!vmFetch || !vmRunning?.(id)) throw new PiModelManagementError('虚拟机模型读取不可用');
    return (url, init) => vmFetch(id, url, init);
  }

  async prepareGuestModels(id: string, dir: string, refresh: boolean) {
    const account = this.accountFor(id);
    if (account?.guest) return;
    if (account?.dir !== dir || this.db.placeOf({ family: 'pi', id }) !== 'vm') throw new PiModelManagementError('虚拟机账号不可用');
    if (account.provider !== PI_CUSTOM_PROVIDER || !this.deps.vmRunning?.(id)) return;
    await ensurePiCustomCapabilities(dir, refresh, vmAccountRoot('pi'), this.modelRequest(id));
  }

  async manageModels(id: string, request: Parameters<typeof managePiCustomModels>[1]) {
    const account = this.accountFor(id);
    if (!account) throw new HttpError(409, 'Pi 账号不可用，请检查登录和启用状态');
    if (account.provider !== PI_CUSTOM_PROVIDER) throw new HttpError(400, '只能管理自定义接口账号的模型');
    const vm = this.db.placeOf({ family: 'pi', id }) === 'vm';
    const network = request.action === 'preview' || (request.action === 'save' && request.range === 'auto');
    const blocked = !vm && network ? this.deps.hostBlocked?.(id) : undefined;
    if (blocked) throw new HttpError(409, blocked);
    const release = this.track(id, account.generation, 'models');
    try {
      if (account.guest) {
        if (!this.deps.vmRunning?.(id)) throw new PiModelManagementError('虚拟机未运行');
        const value = await this.deps.guestProbe?.(id, request);
        if (!Array.isArray(value?.models) || !['auto','specified'].includes(String(value.range))) throw new PiModelManagementError('读取虚拟机模型失败');
        if (request.action === 'save') this.deps.resetAccount?.(id);
        return { range: value.range as PiCustomRange, models: value.models.filter(id => typeof id === 'string' && /^[\w.:/-]{1,160}$/.test(id) && safeModelId(id, '')) as string[] };
      }
      const root = vm ? vmAccountRoot('pi') : this.rootFn();
      if (vm && network && !this.deps.vmRunning?.(id)) {
        if (request.action === 'save') throw new PiModelManagementError('虚拟机未运行，无法同步模型');
        return await managePiCustomModels(account.dir, { action: 'read' }, root);
      }
      const result = await managePiCustomModels(account.dir, request, root, vm && network ? this.modelRequest(id) : undefined);
      if (request.action === 'save') this.deps.resetAccount?.(id);
      return result;
    } catch (error) {
      if (error instanceof PiModelManagementError) throw new HttpError(400, error.message);
      throw new HttpError(500, '操作 Pi 模型列表失败，请重试');
    } finally {
      release();
    }
  }

  reloginProblem(id: string): string | null {
    const row = this.db.get({ family: 'pi', id });
    if (id === 'default' || !row?.provider || row.removedAt !== null || row.hiddenIdentity) return '这个账号不支持重新登录';
    if (row.place === 'vm') return null;
    if (!row.dir || !fs.statSync(row.dir, { throwIfNoEntry: false })?.isDirectory()) return '账号目录不存在，请重新添加';
    return this.deps.loginBlocked?.(id) ?? null;
  }

  async inspectAccountDir(dir: string, place: AccountPlace): Promise<AdapterInspection> {
    if (place === 'vm') return { loggedIn: false, identityHash: null };
    const auth = readObject(authFile(dir));
    for (const [provider, raw] of Object.entries(auth ?? {})) {
      const cred = parseCredential(raw);
      if (!cred) continue;
      const { identity, email } = piIdentity(provider, cred);
      return { loggedIn: true, identityHash: identity, emailHint: email };
    }
    return { loggedIn: false, identityHash: null };
  }

  private loginTarget(id: string, expected?: LoginTarget, job?: LoginJob): LoginTarget {
    if (id === 'default' || !ACCOUNT_ID_RE.test(id)) throw new HttpError(404, '账号不存在');
    const key = { family: 'pi' as const, id };
    try { assertAccountAvailable(this.db, key); }
    catch { throw new HttpError(409, '该账号正在清理'); }
    if (this.inUse(id, expected)) throw new HttpError(409, '该账号有任务正在执行');
    const row = this.db.get(key);
    if (!row?.dir || row.removedAt !== null || row.hiddenIdentity || !row.provider) throw new HttpError(404, '账号不存在');
    if (this.disposed || row.disabled || row.family !== key.family || row.id !== id ||
        (expected && (expected.id !== id || expected.place !== row.place || expected.generation !== row.generation || expected.dir !== row.dir || expected.provider !== row.provider)) ||
        (job && (job.cancelled || job.target !== expected))) {
      throw new HttpError(409, '账号状态已变化，请重新登录');
    }
    return { id, place: row.place, dir: row.dir, generation: row.generation, identityHash: row.identityHash, authType: row.authType, provider: row.provider };
  }

  /**
   * 添加账号 / 重新登录（传 accountId）：
   * - oauth {provider}：提供方必须支持订阅登录；
   * - apiKey {provider, apiKey}；
   * - custom {baseUrl, apiKey, models?}：models 留空时新账号自动读取，重登沿用原范围模式。
   * 重新登录时提供方沿用原账号的（自定义接口账号只能用 custom 重新填）。
   */
  async beginAccountLogin(ctx: AdapterLoginContext): Promise<AdapterLoginHandle> {
    ctx.signal.throwIfAborted();
    if (ctx.route.place === 'vm') throw new HttpError(409, '请在管理界面通过虚拟机账号仓库登录');
    let attempt!: AdapterAttempt;
    const done = new Promise<AdapterLoginOutcome>((resolve, reject) => { attempt = { ctx, resolve, reject }; });
    const job = this.runLogin(attempt);
    const cancel = () => {
      if (job.cancelled || job.finishing) return;
      job.cancelled = true;
      this.terminateJobProc(job);
      void this.finishLogin(job, '已取消');
    };
    ctx.signal.addEventListener('abort', cancel, { once: true });
    if (ctx.signal.aborted) cancel();
    return {
      done,
      submitAnswer: answer => {
        const data = answer as { promptId?: unknown; value?: unknown } | null;
        this.answer(job, data?.promptId ?? job.state.prompt?.id, typeof answer === 'string' ? answer : data?.value);
      },
      cancel,
      cleanup: async () => {
        cancel();
        await done.catch(() => {});
        ctx.signal.removeEventListener('abort', cancel);
      },
    };
  }

  private runLogin(adapter: AdapterAttempt): LoginJob {
    const opts = adapter.ctx;
    const guest = opts.route.place === 'vm';
    const info = guest ? null : this.resolveFn();
    if (!guest && !info) throw new HttpError(503, '没有安装 Pi');
    if (this.disposed) throw new HttpError(409, '服务已关闭');
    if (this.login) throw fault('CONFLICT', '已有一个登录正在进行，请完成或取消后再试', { retryable: true });
    const method = opts.method;
    if (typeof method !== 'string' || !(METHODS as readonly string[]).includes(method)) throw new HttpError(400, '登录方式必须是 oauth、apiKey 或 custom');

    let target: LoginTarget | null = null;
    if (opts.mode === 'relogin') {
      const blocked = this.reloginProblem(opts.accountId);
      if (blocked) throw new HttpError(409, blocked);
      target = this.loginTarget(opts.accountId);
      if (target.dir !== opts.dir || target.place !== opts.route.place) throw new HttpError(409, '账号位置已变化');
    }
    const vm = guest ? this.deps.vmLogin : undefined;
    const registered = opts.vmLogin?.dir;
    if (guest && (!vm || (method === 'custom' && !vm.fetch))) throw new HttpError(503, '虚拟机登录不可用');
    if (guest && (!registered || !safeGuestDir(registered) || !verifyStagingMarker(registered, 'pi', opts.flowId).ok
      || (target ? pathKey(registered) === pathKey(opts.dir) : registered !== opts.dir))) {
      throw new HttpError(409, '虚拟机登录目录不可用');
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
      // 公开快照只记录 origin，重登从原模型文件取完整接口地址。
      const rawBaseUrl = typeof opts.baseUrl === 'string' && opts.baseUrl.trim()
        ? opts.baseUrl
        : target ? readCustomModels(target.dir)?.baseUrl ?? '' : '';
      if (!rawBaseUrl) throw new HttpError(400, '请填写接口地址');
      baseUrl = normalizeBaseUrl(rawBaseUrl);
      if (!baseUrl) throw new HttpError(400, '接口地址必须以 http 或 https 开头');
      const rawModels = opts.extra?.models;
      models = parseModelIds(typeof rawModels === 'string' || Array.isArray(rawModels) ? rawModels : '');
    }

    let oauthModule: string | null = null;
    if (method === 'oauth' && info) {
      const dir = piAiProvidersDir(info);
      const mod = PI_OAUTH_MODULES[provider]!;
      const file = dir ? path.join(dir, mod.file) : null;
      if (!file || !fs.existsSync(file)) throw new HttpError(503, '找不到 Pi 的登录模块，请在组件页重新安装 Pi');
      oauthModule = file;
    }

    const loginDir = guest ? registered! : !target ? opts.dir
      : allocateStagingDir({ root: this.rootFn(), family: 'pi', db: this.db, mark: true, prepare: ensurePiAgentDir }).dir;
    if (!target || guest) ensurePiAgentDir(loginDir);
    const state: LoginJob['state'] = { url: null, userCode: null, prompt: null, progress: null };
    const job: LoginJob = {
      adapter, state, vm: vm ? { abort: new AbortController() } : undefined,
      method: method as PiLoginMethod,
      provider,
      proc: null,
      loginDir,
      target,
      label: cleanLabel(opts.label),
      baseUrl,
      error: null,
      finishing: false,
      cancelled: false,
    };
    if (target) {
      const use = acquireAccountUse(this.db, { family: 'pi', id: target.id });
      if (!use) {
        if (!guest) void discardStagingDir({ dir: loginDir, root: this.rootFn(), family: 'pi', db: () => this.db });
        throw new HttpError(409, '该账号暂不可用');
      }
      target.use = use;
    }
    this.login = job;

    if (vm && job.vm) {
      job.closed = this.runVmHelper(job, vm, job.vm, apiKey).catch(e => {
        job.error = e instanceof EngineFault && e.code === 'VM_CLI_REQUIRED' ? e.message : '虚拟机登录失败';
      });
    }
    if (method === 'oauth') {
      if (job.closed) {
        void job.closed.then(() => this.finishLogin(job, job.error));
        return job;
      }
      try {
        this.launchOauth(job, oauthModule!);
      } catch {
        this.login = null;
        target?.use?.release();
        if (target) void this.discardLogin(job);
        throw new HttpError(500, '无法启动登录');
      }
    } else {
      state.progress = method === 'custom' && !models.length ? '正在读取接口的模型列表…' : '正在保存凭据…';
      this.waiting(job);
      void (async () => {
        try {
          if (job.closed) {
            await job.closed;
            if (job.error || job.cancelled) return await this.finishLogin(job, job.error);
          }
          if (method === 'custom') {
            const targetAccount = job.target;
            const existingIds = targetAccount ? readCustomModels(targetAccount.dir)?.models ?? [] : [];
            const existingRange = targetAccount ? readPiCustomRange(targetAccount.dir) : null;
            const explicitIds = models;
            const injected = vm ? undefined : this.deps.fetchModels;
            const request: PiFetch | undefined = vm ? (url, init) => vm.fetch(opts.accountId, url, init) : undefined;
            const signal = job.vm?.abort.signal;
            // 客体登录即使保留旧范围或手填模型也必须验证新密钥，不得用缓存掩盖出口故障。
            const pullList = () => fetchPiModelsList(baseUrl!, apiKey!, MODELS_FETCH_TIMEOUT_MS, signal, request);
            const verified = vm ? await pullList().catch(e => { throw fetchHttpError(e); }) : undefined;
            if (job.cancelled || this.disposed || this.login !== job) return;
            let ids: string[] = [];
            let catalog: PiCatalogModel[] = [];
            let range: PiCustomRange | undefined;
            const hasDeclared = (list: PiCatalogModel[]) => list.some((m) => m.declared !== false);
            const pullInjected = async (): Promise<PiCatalogModel[]> => normalizePiFetchResult(await injected!(baseUrl!, apiKey!));
            const pullCatalog = async (): Promise<PiCatalogModel[]> => {
              try { return await fetchPiModelsCatalog(baseUrl!, apiKey!, MODELS_FETCH_TIMEOUT_MS, signal, request); }
              catch (e) {
                if (vm && e instanceof PiModelsFetchError && (e.kind === 'network' || e.kind === 'auth')) throw fetchHttpError(e);
                return [];
              }
            };
            if (explicitIds.length) {
              // 指定模型不扩展范围；本机只尝试能力目录，客体已另行验证密钥。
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
                const list = verified ?? await pullList().catch(() => []);
                ids = list.length ? list : existingIds;
                if (list.length && !job.cancelled && !this.disposed && this.login === job) {
                  this.loginTarget(targetAccount.id, targetAccount, job);
                  catalog = await pullCatalog();
                }
              }
            } else {
              // 新账号（或无既有模型）的普通自动列表：普通 /models 取全量 + 能力目录按 id 合并
              range = 'auto';
              if (injected) {
                const norm = await pullInjected();
                ids = norm.map((m) => m.id);
                catalog = norm;
              } else {
                try { ids = verified ?? await pullList(); }
                catch (e) { throw fetchHttpError(e); }
                if (this.disposed || job.cancelled || this.login !== job) return;
                if (targetAccount) this.loginTarget(targetAccount.id, targetAccount, job);
                if (ids.length) catalog = await pullCatalog();
              }
              if (!ids.length) throw new HttpError(400, '接口没有返回模型，请手动填写模型');
            }
            ids = ids.filter(id => safeModelId(id, apiKey!));
            if (!ids.length) throw new HttpError(400, '接口没有返回模型，请手动填写模型');
            if (this.disposed || job.cancelled || this.login !== job) return;
            if (targetAccount) this.loginTarget(targetAccount.id, targetAccount, job);
            if (vm && (!safeGuestDir(loginDir) || (targetAccount && !safeGuestDir(targetAccount.dir)))) {
              throw new HttpError(409, '虚拟机账号目录或凭据文件不安全');
            }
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
          if (!vm) writePiCredential(loginDir, provider, { type: 'api_key', key: apiKey! });
          await this.finishLogin(job, null);
        } catch (e) {
          await this.finishLogin(job, e instanceof HttpError ? e.message : '保存登录失败');
        }
      })();
    }
    return job;
  }

  private async runVmHelper(job: LoginJob, vm: NonNullable<PiAccountsDeps['vmLogin']>, state: NonNullable<LoginJob['vm']>, key: string | null) {
    const ctx = job.adapter.ctx;
    const signal = AbortSignal.any([ctx.signal, state.abort.signal]);
    const argv = piGuestLoginArgs(job.provider, job.method === 'oauth' ? PI_OAUTH_MODULES[job.provider] : undefined);
    const proc = await vm.start(ctx.accountId, signal, argv);
    job.proc = proc.child;
    const closed = new Promise<void>(resolve => proc.child.once('close', () => resolve()));
    try {
      this.listenHelper(job, proc.child);
      signal.throwIfAborted();
      if (ctx.vmLogin?.browser === 'vm') {
        state.page = vm.page({ accountId: ctx.accountId, flowId: ctx.flowId, label: job.label || ctx.accountId, page: () => job.state.url });
      }
      if (key) proc.child.stdin!.end(JSON.stringify({ provider: job.provider, apiKey: key }) + '\n');
      if ((await proc.exited).code !== 0) job.error = '虚拟机登录失败';
    } catch {
      this.terminateJobProc(job);
      await proc.exited.catch(() => closed);
      job.error = '虚拟机登录失败';
    } finally {
      await state.page?.end().catch(() => {});
    }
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
    job.closed = new Promise(resolve => proc.once('close', () => resolve()));
    this.listenHelper(job, proc);
    proc.on('close', (code) => {
      // Windows 上 Node 退出时偶发 libuv 断言崩溃（0xC0000409），凭据已写好就按成功处理
      if ((code === 0 || job.succeeded) && !job.cancelled) void this.finishLogin(job, null);
      else if (code === 2 || job.cancelled) void this.finishLogin(job, '已取消');
      else void this.finishLogin(job, job.error || `登录进程异常退出（${code ?? '?'}）`);
    });
  }

  private listenHelper(job: LoginJob, proc: ChildProcess): void {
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
  }

  private onHelperLine(job: LoginJob, line: string): void {
    const m = parseHelperLine(line);
    if (!m || job.finishing) return;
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
        break;
      }
      case 'prompt_done':
        if (st.prompt?.id === m.id) st.prompt = null;
        break;
      case 'url':
        if (/^https?:\/\//i.test(m.url)) {
          st.url = m.url;
          if (m.instructions) st.progress = sanitizeLogLine(m.instructions).slice(0, 300);
        }
        break;
      case 'device':
        st.userCode = m.userCode.slice(0, 64);
        if (/^https?:\/\//i.test(m.url)) st.url = m.url;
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
        job.error = m.message === 'cancelled' ? '已取消' : '登录失败';
        changed = false;
        break;
      case 'done':
        job.succeeded = true;
        changed = false;
        break;
    }
    if (changed) this.waiting(job);
  }

  private waiting(job: LoginJob): void {
    const { url, userCode, prompt, progress } = job.state;
    job.adapter.ctx.onWaiting({ authCode: 'none', url: job.vm ? (url && job.vm.page?.url) || null : url, userCode, prompt, progress, method: job.method });
  }

  /** 回答登录流程的问题 */
  private answer(job: LoginJob, promptId: unknown, value: unknown): void {
    if (this.login !== job || job.finishing) throw new HttpError(409, '登录已结束');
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
    this.waiting(job);
  }

  private terminateJobProc(job: LoginJob): void {
    if (job.vm) {
      // sandboxSpawn 将取消转为 vm.stop；runVmHelper 仍等 proc.exited。
      job.vm.abort.abort();
      return;
    }
    const proc = job.proc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    try {
      proc.stdin?.write(`${JSON.stringify({ t: 'cancel' })}\n`);
      proc.stdin?.end();
    } catch { /* ignore */ }
    killProc(proc);
  }

  private async finishLogin(job: LoginJob, error: string | null): Promise<void> {
    if (job.finishing) return;
    job.finishing = true;
    try {
      if (job.closed) {
        if (error && !job.cancelled) this.terminateJobProc(job);
        await job.closed;
      }
      await this.completeLogin(job, error);
    } finally {
      job.target?.use?.release();
      if (job.target) delete job.target.use;
      if (this.login === job) this.login = null;
    }
  }

  private discardLogin(job: LoginJob) {
    // 客体暂存归门面，换入或回滚完成后由门面清理。
    if (job.vm) return;
    return discardStagingDir({ dir: job.loginDir, root: this.rootFn(), family: 'pi', db: () => this.db });
  }

  private async completeLogin(job: LoginJob, error: string | null): Promise<void> {
    const fail = async (msg: string) => {
      if (job.target) await this.discardLogin(job);
      job.adapter.reject(new Error(msg));
    };
    if (job.cancelled) return fail('已取消');
    if (error !== null) return fail(error);
    if (this.disposed) return fail('服务已关闭');

    if (job.vm && (!safeGuestDir(job.loginDir) || (job.target && !safeGuestDir(job.target.dir)))) {
      return fail('虚拟机账号目录或凭据文件不安全');
    }
    const cred = readPiCredential(job.loginDir, job.provider);
    if (!cred) return fail('登录没有完成（没有拿到凭据）');
    const { identity, email } = piIdentity(job.provider, cred);
    job.adapter.resolve(this.prepareLogin(job, identity, email));
  }

  private prepareLogin(job: LoginJob, identity: string | null, email: string | null): AdapterLoginOutcome {
    const authType: PiLoginMethod = job.method;
    const baseUrl = job.baseUrl ? new URL(job.baseUrl).origin : undefined;
    const family = 'pi' as const;
    const at = this.now();
    const value = {
      at, login: { status: 'loggedIn' as const, lastLoginAt: at }, email,
      name: providerName(job.provider, baseUrl), plan: planOf(job.provider, authType), origin: baseUrl,
    };
    const sameIdentity = (id: string) => authType === 'oauth' && !!identity && this.db.get({ family, id })?.identityHash === identity;
    const stored = job.target;
    if (stored) {
      const key = { family, id: stored.id } as const;
      const names = job.method === 'custom' ? ['auth.json', 'models.json', PI_CAPABILITIES_FILE] : ['auth.json'];
      const discard = () => { void this.discardLogin(job); };
      const signal = job.adapter.ctx.signal;
      signal.addEventListener('abort', discard, { once: true });
      return {
        previousIdentityHash: stored.identityHash ?? piIdentity(stored.provider, readPiCredential(stored.dir, stored.provider)).identity,
        canCompareIdentity: authType === 'oauth' && stored.authType !== 'apiKey' && stored.authType !== 'custom',
        dir: stored.dir, identityHash: identity, sameIdentity, emailHint: email, label: job.label,
        swapCredentials: async commit => {
          signal.removeEventListener('abort', discard);
          try {
            signal.throwIfAborted();
            // 句柄交付时已释放登录占用，异步换入期间重新独占目标，避免引擎读到半套凭据。
            if (this.login) throw new HttpError(409, '已有一个登录正在进行');
            stored.use = acquireAccountUse(this.db, key) ?? undefined;
            if (!stored.use) throw new HttpError(409, '该账号暂不可用');
            this.login = job;
            this.loginTarget(stored.id, stored, job);
            this.deps.resetAccount?.(stored.id);
            this.loginTarget(stored.id, stored, job);
            if (job.vm && (!safeGuestDir(job.loginDir) || !safeGuestDir(stored.dir))) {
              throw new HttpError(409, '虚拟机账号目录或凭据文件不安全');
            }
            await replaceAuthFiles(job.loginDir, stored.dir, names, names, commit);
          } finally {
            if (this.login === job) this.login = null;
            stored.use?.release();
            delete stored.use;
            await this.discardLogin(job);
          }
        },
        commitAccount: () => {
          signal.throwIfAborted();
          this.loginTarget(stored.id, stored, job);
          try {
            this.db.write([
              { op: 'patch', key, patch: { identityHash: identity, authType, baseUrl: baseUrl ?? null } },
              ...((stored.identityHash ?? null) === identity ? [{ op: 'invalidate' as const, key }] : []),
              { op: 'observe', key, generation: stored.generation + 1, value },
            ]);
          } catch (e) {
            throw e instanceof HttpError ? e : new HttpError(500, '更新登录凭据失败');
          }
        },
        afterCommit: () => {
          this.authErrors.delete(stored.id);
          this.authErrorAt.delete(stored.id);
          this.lastTests.delete(stored.id);
          this.notify();
        },
      };
    }

    const dir = job.loginDir;
    const id = path.basename(dir);
    const sameProvider = this.s.list.filter((a) => a.provider === job.provider).length;
    const label = job.label || (email ? '' : sameProvider ? cleanLabel(`${providerName(job.provider, baseUrl)} ${sameProvider + 1}`) : '');
    const account: PiStoredAccount = {
      id, label, dir, createdAt: at, provider: job.provider, authType,
      ...(baseUrl ? { baseUrl } : {}),
      ...(identity ? { identityHash: identity } : {}),
    };
    return {
      canCompareIdentity: authType === 'oauth',
      dir, identityHash: identity, sameIdentity, emailHint: email, label,
      commitAccount: commit => {
        job.adapter.ctx.signal.throwIfAborted();
        try {
          // 门面用编号兜底；Pi 的空标签需保留，展示时才按提供方命名。
          commitStagedAccount(this.db, { op: 'add', family, account }, [
            { op: 'observe', key: { family, id }, generation: 1, value },
            ...(!this.s.active ? [{ op: 'active' as const, family, id }] : []),
          ], commit);
        } catch (e) {
          throw e instanceof HttpError ? e : new HttpError(500, '保存账号信息失败');
        }
      },
      afterCommit: () => this.notify(),
    };
  }

  /** 一次性连通性测试（disabled 允许，同账号并发去重；--no-session 不留会话文件） */
  testAccount(id: string, caller?: AbortSignal): Promise<AccountTestResult> {
    const a = this.find(id);
    if (!a) return Promise.reject(new HttpError(404, '账号不存在'));
    const vm = this.isGuest(id);
    const blocked = vm ? undefined : this.deps.hostBlocked?.(id);
    if (blocked) return Promise.reject(new HttpError(409, blocked));
    const info = vm ? null : this.resolveFn();
    if (!info && !vm) return Promise.reject(new HttpError(503, '没有安装 Pi'));
    if (caller?.aborted) return Promise.reject(caller.reason);
    const existing = this.testing.get(id);
    if (existing) return existing.join(caller, () => this.testAccount(id, caller));
    const controller = caller && new AbortController();
    const signal = controller?.signal;

    const key = { family: 'pi' as const, id };
    const row = this.db.get(key);
    if (row?.directoryPlace || (row?.place === 'vm' || vm) && !row?.guest) return Promise.reject(new HttpError(409, '请在管理界面重新登录虚拟机账号'));
    if (vm && !this.deps.vmRunning?.(id)) return Promise.reject(new HttpError(409, '虚拟机未运行'));
    if (this.disposed || !row || (!row.guest && row.dir !== a.dir) || this.isLoggingIn(id) || row.provider !== a.provider) {
      return Promise.reject(new HttpError(409, '该账号暂不可用'));
    }
    const { generation } = row;
    const use = acquireAccountDiagnosticUse(this.db, key);
    if (!use || use.generation !== generation) {
      use?.release();
      return Promise.reject(new HttpError(409, '该账号暂不可用'));
    }
    const p = (async () => {
      if (!row.guest && !readPiCredential(a.dir, a.provider)) throw new HttpError(400, '该账号还没有登录');
      const ref: PiAccountRef = { guest: row.guest, id: a.id, dir: a.dir, provider: a.provider, label: a.label || providerName(a.provider, a.baseUrl) };
      return this.execTestAccount(info, ref, signal);
    })()
      .then((res) => {
        if (!signal?.aborted && !this.disposed && this.db.get(key)?.generation === generation) {
          const lastTest = toLastTest(res, this.now());
          this.db.write([{ op: 'observe', key, generation, value: { at: lastTest.at, lastTest } }]);
          this.lastTests.set(id, lastTest);
          if (res.ok) this.noteAuthOk(id);
          this.notify();
        }
        return res;
      })
      .finally(() => {
        if (this.testing.get(id)?.work === p) this.testing.delete(id);
        use.release();
      });
    return SharedProbe.start(this.testing, id, p, controller, caller);
  }

  private async execTestAccount(info: PiInfo | null, ref: PiAccountRef, signal?: AbortSignal): Promise<AccountTestResult> {
    const startMs = this.now();
    if (!this.deps.runTest) {
      return { ok: false, model: '', ms: Math.max(0, this.now() - startMs), error: '账号连通性测试不可用' };
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.testTimeoutMs);
    timer.unref?.();
    try {
      const res = await this.deps.runTest({ info, account: ref, signal: signal ? AbortSignal.any([ac.signal, signal]) : ac.signal });
      if (ac.signal.aborted) {
        return {
          ok: false,
          model: res.model,
          ms: Math.max(0, this.now() - startMs),
          error: `测试超时（${Math.round(this.testTimeoutMs / 1000)}s）`,
        };
      }
      return res;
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
    if (this.login && !this.login.finishing) {
      const job = this.login;
      job.cancelled = true;
      if (job.vm) this.terminateJobProc(job);
      else if (job.proc) killProc(job.proc);
      void this.finishLogin(job, '服务已关闭');
    }
    this.disposed = true;
  }
}
