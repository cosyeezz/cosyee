// OpenAI Codex CLI 多账号管理：默认账号 + 在 Cosyee 里添加的独立账号。
// 每个账号（含默认账号，id 为 default）有独立的 CODEX_HOME（~/.cosyee/codex-accounts/<id>），不复用 ~/.codex；登录凭据用 `-c cli_auth_credentials_store="file"` 落在 auth.json。
// 支持三种登录：deviceAuth（设备码）、chatgpt（浏览器 OAuth via app-server）、apiKey（stdin 传给 --with-api-key）。
// 绝不对外返回或记录 token / apiKey；判重只存哈希。
import { assertProxyReady } from '../proxy/runtime.js';
import { type ChildProcess, spawn } from 'node:child_process';
import { SharedProbe } from './shared-probe.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AccountDedupeResult, AccountLastTest, AccountTestResult, CodexAccountEntry, CodexAccountList, CodexLoginMethod, CodexQuota, LedgerAccountKind, ResetProbeStatus } from '@cosyee/shared';
import { killTree, spawnSpec, watchProxyChild } from '../cli/process.js';
import { type CodexInfo, resolveCodexInfo } from '../delegate/codex.js';
import { type CodexAccountInfo, N } from '../engine/adapters/codex/protocol.js';
import { JsonRpcConnection } from '../delegate/jsonRpc.js';
import { recordCodexRateLimits } from '../ledger/collect/codex.js';
import { EngineFault, type DriverProcess } from '../engine/contract.js';
import { codexAccountsRoot, codexDefaultAccountHome, pathKey } from '../paths.js';
import { ACCOUNT_ID_RE, HttpError, effectiveDefaultAccount, type StateStore, type StoredAccount } from '../workspaces.js';
import type { AccountChange } from './database.js';
import { quotaBinding } from './quota-binding.js';
import { mergeObservation, type AccountObservation, type ObservationSample } from './account-observation.js';
import { accountUseCount, acquireAccountDiagnosticUse, acquireAccountUse, assertAccountAvailable, type AccountUseLease } from './account-purge.js';
import { codexAccountArgs, codexAccountEnv, ensureCodexHome } from './codex-env.js';
import {
  CODEX_AUTH_FILE,
  type CodexAuthMeta,
  computeCodexIdentityHash,
  hasCodexAuthFile,
  hashApiKey,
  mergeCodexQuota,
  parseCodexRateLimits,
  readAuthJsonMeta,
} from './codex-status.js';
import { lstat, mkdirPrivate, AuthFileRollbackError, replaceAuthFiles, cleanupEmptyAccountDirs } from './fs.js';
import { allocateStagingDir, cleanupStagingDirs, commitStagedAccount, discardStagingDir, hasStagingMarker, verifyStagingMarker } from './loginStaging.js';
import { AccountBusyFault, type AdapterLoginContext, type AdapterLoginHandle, type AdapterLoginOutcome } from './types.js';
import type { AccountPlace } from '@cosyee/shared';
import { isolatedAccountsRoot, isIsolatedDir } from './isolated.js';
import { DEFAULT_ID, stripAnsi, type VmLogin } from './index.js';
import {
  ResetProbeScheduler,
  TEST_TIMEOUT_MS,
  codexQuotaToSnapshot,
  readResetSample,
  readResetProbeEnabled,
  toLastTest,
  writeResetProbeEnabled,
} from './reset-probe.js';
import { freshFullQuota, QUOTA_RETRY_MS } from './account-observation.js';
import { cleanLabel } from './label.js';

const ORPHAN_MAX_AGE_MS = 60 * 60_000;
const CANCEL_KILL_GRACE_MS = 500;
const OUTPUT_MAX = 16 * 1024;
const PROBE_OK_TTL_MS = 30 * 60_000;
const PROBE_FAIL_TTL_MS = 60_000;
const CHATGPT_RPC_TIMEOUT_MS = 30_000;

const CLIENT_INFO = { name: 'cosyee', title: 'Cosyee', version: '1' };
const LOGIN_METHODS: readonly CodexLoginMethod[] = ['chatgpt', 'deviceAuth', 'apiKey'];

import { guestSessionRoot } from './guestSessions.js';
import type { GuestAccount } from '../vm/accountProtocol.js';

interface CodexAccountRef {
  guest?: GuestAccount;
  api?: boolean;
  id: string;
  generation?: number;
  /** CODEX_HOME 目录；null = 沿用宿主环境（委派账号都带独立目录，含默认账号） */
  dir: string | null;
  label?: string;
}

interface CodexAccountSource {
  active(): CodexAccountRef;
  /** 账号已移除返回 null */
  accountFor(id: string): CodexAccountRef | null;
  /** 探测中或未知返回 'unknown' */
  activeLoggedIn(): boolean | 'unknown';
  /** 指定账号是否已登录（不起进程不联网）；账号不存在返回 null */
  loggedIn?(id: string): boolean | 'unknown' | null;
}

export interface CodexAccountsDeps {
  store: StateStore;
  activeStagingDirs?(): ReadonlySet<string>;
  /** 不能从本机替这个账号联网的原因；没给就不限制 */
  hostBlocked?: (accountId: string) => string | undefined;
  /** 该账号运行在虚拟机里（走新引擎，不受 hostBlocked 与本机 CLI 缺失阻断） */
  isVmAccount?: (accountId: string) => boolean;
  vmRunning?: (id: string) => boolean;
  vmLogin?: Omit<VmLogin, 'profile'>;
  guestStatus?(id: string, signal: AbortSignal): Promise<Record<string, unknown>>;
  /** 不能在本机重新登录的原因；添加新账号不检查 */
  loginBlocked?: (accountId: string) => string | undefined;
  /** 某账号正在执行的委派任务数 */
  running?: (accountId: string) => number;
  /** 主会话或常驻池仍在占用，移除和重登前检查。 */
  occupied?: (id: string) => boolean;
  /** 移除前只停空闲进程；仍有执行中任务返回 false */
  stopAccount?: (accountId: string, force?: boolean) => boolean;
  /** 重新登录后丢弃空闲进程、排空忙进程、清模型缓存 */
  resetAccount?: (accountId: string) => void;
  /** 探测登录态（通常接 pool.readAccount） */
  readAccount?: (o: { execPath: string; cwd: string; account: CodexAccountRef; signal?: AbortSignal }) => Promise<CodexAccountInfo>;
  /** 探测限额（通常接 pool.readRateLimitsRaw，返回原始 GetAccountRateLimitsResponse） */
  readRateLimits?: (o: { execPath: string; cwd: string; account: CodexAccountRef; signal?: AbortSignal }) => Promise<unknown>;
  /** 账号列表 / 当前账号 / 探测结果变化时回调 */
  onChanged?: () => void;
  /** 测试替换：解析 codex */
  resolveCodex?: () => CodexInfo | null;
  /** 测试替换：默认账号目录（默认 <账号根目录>/default） */
  baseHome?: () => string;
  /** 测试替换：额外账号根目录（默认 codexAccountsRoot） */
  accountsRoot?: () => string;
  /** 测试替换：启动登录子进程 */
  spawnLogin?: (execPath: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  /** 测试替换：时间源 */
  now?: () => number;
  /** 测试替换：进程环境基底 */
  baseEnv?: NodeJS.ProcessEnv;
  /** 测试替换：执行一次性连通性测试 */
  runTest?: (o: { execPath: string; account: CodexAccountRef; isSubscription: boolean; startVm?: boolean; signal: AbortSignal }) => Promise<AccountTestResult & { quota?: CodexQuota | null }>;
  /** 测试替换：连通性测试超时 */
  testTimeoutMs?: number;
  /** 测试替换：重置探测调度定时器 */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface ProbeCache {
  generation: number;
  loggedIn: boolean;
  email: string | null;
  authMode: 'chatgpt' | 'apiKey' | null;
  planType: string | null;
  accountId: string | null;
  probedAt: number;
  identityHash: string | null;
}

interface LoginJob {
  adapter: {
    ctx: AdapterLoginContext;
    resolve: (result: AdapterLoginOutcome) => void;
    reject: (error: Error) => void;
  };
  vm?: { abort: AbortController; process?: DriverProcess; page?: ReturnType<VmLogin['page']> };
  closed: Promise<void>;
  ended: boolean;
  url: string | null;
  userCode: string | null;
  method: CodexLoginMethod;
  proc: ChildProcess | null;
  conn: JsonRpcConnection | null;
  rpcLoginId: string | null;
  loginDir: string;
  /** 给已有账号（含 'default'）重新登录时是它的 id；添加新账号时为 null */
  target: string | null;
  original: { generation: number; dir: string } | null;
  use?: AccountUseLease;
  label: string;
  output: string;
  /** apiKey 登录时只保存哈希，不保存原文 */
  apiKeyHash: string | null;
  cancelTimer: ReturnType<typeof setTimeout> | null;
  finishing: boolean;
  abortReason: string | null;
}

/** 从 `codex login --device-auth` 输出中提取验证链接与一次性设备码 */
export function findCodexDeviceAuth(raw: string): { url: string | null; userCode: string | null } {
  const clean = stripAnsi(raw);
  const urlMatch =
    /https:\/\/[^\s"'<>\x07\x1b]*\/device[^\s"'<>\x07\x1b]*/i.exec(clean) ??
    /https:\/\/auth\.openai\.com\/[^\s"'<>\x07\x1b]+/i.exec(clean) ??
    /https:\/\/[^\s"'<>\x07\x1b]+/i.exec(clean);
  let url: string | null = null;
  if (urlMatch) {
    try {
      const u = new URL(urlMatch[0]);
      if (u.protocol === 'https:') url = u.toString();
    } catch { /* ignore */ }
  }

  let userCode: string | null = null;
  // 优先在 "one-time code" / "code" 提示语之后匹配形如 XXXX-XXXXX 的设备码
  const afterPrompt = /(?:one-time code|enter(?:\s+this)?\s+(?:one-time\s+)?code|user code)[^\n]*\r?\n\s*([A-Z0-9]{4,6}-[A-Z0-9]{4,6})\b/i.exec(clean);
  if (afterPrompt) {
    userCode = afterPrompt[1]!.toUpperCase();
  } else {
    // 兜底：独立一行的大写字母数字连字符码（排除日期/版本号）
    const lineMatch = /^\s*([A-Z0-9]{4,6}-[A-Z0-9]{4,6})\s*$/m.exec(clean);
    if (lineMatch) userCode = lineMatch[1]!.toUpperCase();
  }
  return { url, userCode };
}

function describeDeviceAuthError(raw: string): string | null {
  const clean = stripAnsi(raw);
  if (/(?:device[\s_-]*(?:auth|code)|device_auth).*(?:not enabled|disabled|not allowed|not supported|forbidden|403|unauthorized_client)/i.test(clean)
    || /(?:enable|turn on)\s+device\s+code/i.test(clean)) {
    return '该账号或工作区未开启设备码登录：请在 ChatGPT 安全设置中开启「设备代码登录」，或改用浏览器登录 / API Key';
  }
  return null;
}

function describePort1455Error(msg: string): string | null {
  if (/1455|EADDRINUSE|address already in use|os error (?:10048|48|98)/i.test(msg)) {
    return '本地回调端口 1455 已被占用：请关闭其它正在登录的 Codex 进程后重试，或改用设备码登录';
  }
  return null;
}

/** 隐藏标记可能只是 local。缺失、读取失败或不完整的身份都不能证明本机已换号。 */
function changedLocalIdentity(hidden: string, meta: CodexAuthMeta | null): boolean {
  if (!/^[0-9a-f]{64}$/i.test(hidden) || !meta?.authMode) return false;
  const previous = hidden.toLowerCase();
  if (meta.authMode === 'chatgpt') {
    // 旧文件可能只提供邮箱或工作区，后来补齐字段不代表换号。
    if (!meta.email || !meta.accountId || computeCodexIdentityHash({ email: meta.email }) === previous
      || computeCodexIdentityHash({ accountId: meta.accountId }) === previous) return false;
  }
  const hash = computeCodexIdentityHash(meta);
  return !!hash && hash !== previous;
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

function defaultSpawnLogin(execPath: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  const spec = spawnSpec(execPath, args);
  assertProxyReady();
  const proc = spawn(spec.command, spec.args, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: spec.verbatim,
  });
  watchProxyChild(proc);
  return proc;
}

export class CodexAccounts implements CodexAccountSource {
  private quotaRunner?: import('./account-collector.js').QuotaRunner;
  private readonly pendingProbes = new Map<string, number>();
  bindQuotaRunner(run: import('./account-collector.js').QuotaRunner) {
    if (this.disposed) return;
    this.quotaRunner = run;
    for (const [id, generation] of this.pendingProbes) {
      this.resetProbe.restore(id, generation);
    }
    this.pendingProbes.clear();
  }

  private login: LoginJob | null = null;
  private switching: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly cache = new Map<string, ProbeCache>();
  private readonly probing = new Map<string, { generation: number; quota: boolean; signal?: AbortSignal; promise: Promise<boolean> }>();
  private readonly testing = new Map<string, SharedProbe<AccountTestResult & { quota?: CodexQuota | null }>>();
  private readonly lastTests = new Map<string, { generation: number; value: AccountLastTest }>();
  private readonly now: () => number;
  private readonly resolveFn: () => CodexInfo | null;
  private readonly defaultHomeFn: () => string;
  private readonly accountsRootFn: () => string;
  private readonly testTimeoutMs: number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly probeOwners = new Map<string, { generation: number; current: () => boolean }>();
  private readonly resetProbe: ResetProbeScheduler<AccountTestResult & { quota?: CodexQuota | null }>;

  constructor(private readonly deps: CodexAccountsDeps) {
    this.now = deps.now ?? Date.now;
    this.resolveFn = deps.resolveCodex ?? (() => resolveCodexInfo());
    this.accountsRootFn = deps.accountsRoot ?? codexAccountsRoot;
    this.defaultHomeFn = deps.baseHome ?? (() => codexDefaultAccountHome(this.accountsRootFn()));
    this.testTimeoutMs = deps.testTimeoutMs ?? TEST_TIMEOUT_MS;
    this.baseEnv = deps.baseEnv ?? process.env;
    this.resetProbe = new ResetProbeScheduler<AccountTestResult & { quota?: CodexQuota | null }>({
      testAccount: (id, manual) => this.runTestAccount(id, false, undefined, manual),
      paused: id => this.vmStopped(id),
      readWindow: async (id, alive) => {
        const q = await this.refreshQuotaNow(id, false, undefined, alive);
        return codexQuotaToSnapshot(q, this.now());
      },
      getCachedWindow: (id) => codexQuotaToSnapshot(this.observedQuota(id), this.now()),
      extractWindow: (res, at) => codexQuotaToSnapshot(res.quota, at),
      backend: 'codex',
      defaultWindow: '5h',
      generationOf: id => this.probeGeneration(id),
      onChanged: (id, generation) => this.observeResetProbe(id, generation),
      now: this.now,
      setTimer: deps.setTimer,
      clearTimer: deps.clearTimer,
    });
  }

  private get s() {
    return this.deps.store.state.codexAccounts;
  }

  private find(id: string): StoredAccount | undefined {
    return this.s.list.find((a) => a.id === id);
  }

  installed(): boolean {
    return this.resolveFn() !== null;
  }

  private cached(id: string): ProbeCache | undefined {
    const hit = this.cache.get(id);
    if (!hit) return;
    if (this.deps.store.accountDb.get({ family: 'codex', id })?.generation === hit.generation) return hit;
    this.cache.delete(id);
  }

  private codexLocalIdentity(): string {
    const meta = readAuthJsonMeta(this.defaultHomeFn());
    return (meta && computeCodexIdentityHash(meta)) ?? 'local';
  }

  /** 本机默认账号是否应在列表中可见：本机目录有 auth 文件且未被用户移除（换了另一个本机账号时自动失效） */
  isDefaultVisible(): boolean {
    if (!this.deps.store.accountDb.readable({ family: 'codex', id: DEFAULT_ID })) return false;
    const dir = this.defaultHomeFn();
    if (!lstat(dir)?.isDirectory() || !hasCodexAuthFile(dir)) return false;
    const hidden = this.deps.store.getHiddenLocalAccount('codex');
    return !hidden || changedLocalIdentity(hidden, readAuthJsonMeta(dir));
  }

  private guestRow(id: string) {
    if (!ACCOUNT_ID_RE.test(id)) return;
    const row = this.deps.store.accountDb.get({ family: 'codex', id });
    return row?.guest?.engine === 'codex' && row.removedAt === null ? row : undefined;
  }

  private guestRows() {
    return this.deps.store.accountDb.listFamily('codex').filter(r => r.guest);
  }

  private firstUsableAccount(excludeId?: string, host = this.installed()): string | null {
    if (
      host && excludeId !== DEFAULT_ID &&
      this.isDefaultVisible() &&
      this.deps.store.accountDb.placeOf({ family: 'codex', id: DEFAULT_ID }) === 'host' && !this.deps.store.isAccountDisabled('codex', DEFAULT_ID) &&
      this.cached(DEFAULT_ID)?.loggedIn !== false
    ) {
      return DEFAULT_ID;
    }
    for (const a of this.s.list) {
      if (a.id === excludeId) continue;
      const place = this.deps.store.accountDb.placeOf({ family: 'codex', id: a.id });
      if (!host || place !== 'host' || this.deps.store.isAccountDisabled('codex', a.id)) continue;
      if (!fs.existsSync(a.dir) || !hasCodexAuthFile(a.dir)) continue;
      if (this.cached(a.id)?.loggedIn === false) continue;
      return a.id;
    }
    return this.guestRows().find(r => r.id !== excludeId && !r.disabled && r.observation?.login.status === 'loggedIn')?.id ?? null;
  }

  /** 某账号正在执行的委派任务数 */
  runningCount(id: string): number {
    return this.deps.running?.(id) ?? 0;
  }

  /** 没有可选账号时返回 null，不回退到未登记或已隐藏的本机目录。 */
  activeId(): string | null {
    const id = this.s.active;
    if (id && (this.find(id) || this.guestRow(id)) && this.isVmAccount(id) && !this.deps.store.isAccountDisabled('codex', id)) return id;
    // 纯本机安装沿用原有选择，不为查活跃 ID 额外解析 CLI。
    return this.selectActive((!this.guestRows().length && !this.s.list.some(a => this.isVmAccount(a.id))) || this.installed());
  }

  private selectActive(host: boolean): string | null {
    const id = this.s.active;
    if (id && (this.find(id) || this.guestRow(id)) && !this.deps.store.isAccountDisabled('codex', id)) {
      const place = this.deps.store.accountDb.placeOf({ family: 'codex', id });
      if (place === 'vm' || (host && place === 'host') || this.deps.store.accountDb.get({ family: 'codex', id })?.directoryPlace) return id;
    }
    if (host && this.isDefaultVisible() && !this.deps.store.isAccountDisabled('codex', DEFAULT_ID)
      && this.deps.store.accountDb.placeOf({ family: 'codex', id: DEFAULT_ID }) === 'host') return DEFAULT_ID;
    return this.firstUsableAccount(undefined, host);
  }

  /** CodexAccountSource.active() */
  active(): CodexAccountRef {
    const id = this.activeId();
    const account = id && this.accountFor(id);
    if (!account) throw new HttpError(409, '没有可用账号，请添加或选择账号');
    return account;
  }

  private defaultRef(): CodexAccountRef {
    return { id: DEFAULT_ID, dir: this.defaultHomeFn() };
  }

  /** CodexAccountSource.accountFor(id) */
  accountFor(id: string): CodexAccountRef | null {
    if (id === DEFAULT_ID) return this.isDefaultVisible() ? this.defaultRef() : null;
    const row = this.guestRow(id);
    if (row?.guest) return { id, dir: guestSessionRoot(row.guest), label: row.label, guest: row.guest, api: !!row.api, generation: row.generation };
    const a = this.find(id);
    if (!a || this.deps.store.accountDb.placeOf({ family: 'codex', id }) !== 'host') return null;
    return { id: a.id, dir: a.dir, label: a.label };
  }

  private dirForMeta(id: string): string | null {
    if (id === DEFAULT_ID) return this.defaultHomeFn();
    const row = this.deps.store.accountDb.readable({ family: 'codex', id });
    return row?.place === 'host' ? row.dir : null;
  }

  private cacheValid(c: ProbeCache): boolean {
    const ttl = c.loggedIn ? PROBE_OK_TTL_MS : PROBE_FAIL_TTL_MS;
    return this.now() - c.probedAt < ttl;
  }

  private observedQuota(id: string, meta = this.readLocalMeta(id)): CodexQuota | null {
    const row = this.available(id);
    const value = row?.observation?.quota.value;
    if (!row || !value || !('groups' in value) || !('fetchedAt' in value) || row.observation?.login.status !== 'loggedIn') return null;
    const cached = this.cache.get(id);
    const identity = row.identityHash ?? (cached?.generation === row.generation ? cached.identityHash : null);
    if (row.guest) return !row.api && identity ? value : null;
    if (!identity || meta?.authMode !== 'chatgpt' || computeCodexIdentityHash(meta) !== identity) return null;
    return value;
  }

  private readonly rollback = new Map<string, { generation: number; since: number }>();

  private probeFloor(o?: AccountObservation): number {
    return Math.max(o?.quota.checkedAt ?? -1, o?.login.checkedAt ?? -1);
  }

  private quotaValid(id: string, dispatch: boolean): boolean {
    const row = this.available(id);
    if (!row) return false;
    const o = row.observation;
    const now = this.now();
    if (this.probeFloor(o) <= now) {
      this.rollback.delete(id);
      return o?.fullFailureAt !== undefined ? now - o.fullFailureAt < QUOTA_RETRY_MS : freshFullQuota(o?.quota.fullAt, now);
    }
    // 回拨时按代次限流，不能因每次写入推进了逻辑时间而重新起算。
    const tick = performance.now();
    const last = this.rollback.get(id);
    if (last?.generation !== row.generation) {
      this.rollback.set(id, { generation: row.generation, since: tick });
      return true;
    }
    if (freshFullQuota(last.since, tick)) return true;
    if (dispatch) last.since = tick;
    return false;
  }

  /** 指定账号是否已登录（同步、不阻塞）：true / false / 'unknown'；账号不存在返回 null */
  loggedIn(id: string): boolean | 'unknown' | null {
    const acc = this.accountFor(id);
    if (!acc) return null;
    if (acc.guest) return this.guestRow(id)?.observation?.login.status === 'loggedIn';
    const hit = this.cached(id);
    if (hit && this.cacheValid(hit)) return hit.loggedIn;
    // 账号目录都是独立的、凭据强制落文件：没有 auth.json 就是没登录
    if (!acc.dir || !hasCodexAuthFile(acc.dir)) return false;
    // 默认账号未缓存时触发后台探测（只查登录态，不顺带查额度），不阻塞当前调用
    if (id === DEFAULT_ID && this.installed()) void this.triggerProbe(acc, false, false);
    const dir = this.dirForMeta(id);
    if (dir && hasCodexAuthFile(dir)) {
      const meta = readAuthJsonMeta(dir);
      if (meta?.authMode) return true;
    }
    return 'unknown';
  }

  /** CodexAccountSource.activeLoggedIn() */
  activeLoggedIn(): boolean | 'unknown' {
    const id = this.activeId();
    if (!id || (!this.isVmAccount(id) && !this.installed())) return false;
    const res = this.loggedIn(id);
    return res === null ? false : res;
  }

  /** 启动时调用：校验活跃账号目录，并清理遗留的未登记临时目录 */
  init(): void {
    // 换号后的解除隐藏与本地登录观测一起提交，不能先清掉隐藏标记。
    const current = this.s.active && this.find(this.s.active);
    let active = this.s.active && this.guestRow(this.s.active) ? this.s.active : current && fs.existsSync(current.dir) ? current.id : null;
    if (!active && !this.isDefaultVisible()) active = this.firstUsableAccount();
    if (active !== this.s.active) this.deps.store.accountDb.write([{ op: 'active', family: 'codex', id: active }]);
    const activeLoginDirs = new Set(this.deps.activeStagingDirs?.());
    if (this.login) activeLoginDirs.add(pathKey(this.login.loginDir));
    cleanupStagingDirs({
      roots: [this.accountsRootFn(), isolatedAccountsRoot('codex')],
      family: 'codex',
      db: this.deps.store.accountDb,
      activeDirs: activeLoginDirs,
      isProtected: id => this.isDirProtected(id),
    });
    this.cleanupOrphanDirs();
    // 恢复 Codex 订阅账号的重置探测开关
    const allIds = [...(this.isDefaultVisible() ? [DEFAULT_ID] : []), ...this.s.list.map((a) => a.id), ...this.guestRows().map(a => a.id)];
    for (const id of allIds) {
      const row = this.available(id);
      if (!row || row.hiddenIdentity) continue;
      const dir = row.guest ? guestSessionRoot(row.guest) : id === DEFAULT_ID ? this.defaultHomeFn() : row.dir;
      if (!dir || !lstat(dir)?.isDirectory()) continue;
      const enabled = readResetProbeEnabled(dir);
      if (enabled && (row.guest ? !row.api : this.taskAuth(dir)?.authMode === 'chatgpt') && (this.isVmAccount(id) || this.installed()) && this.captureAccount(id)()) {
        this.setResetProbe(id, true);
      } else if (enabled || row.observation?.resetProbe) {
        const change = this.probeChange(id, row.generation, row.observation,
          this.resetProbe.statusOf(id, enabled), this.now());
        if (change) this.deps.store.accountDb.write([change]);
      }
    }
  }

  isDirProtected(id: string): boolean {
    return this.runningCount(id) > 0 || !!this.deps.occupied?.(id);
  }

  private cleanupOrphanDirs(): void {
    cleanupEmptyAccountDirs(this.accountsRootFn(), this.now() - ORPHAN_MAX_AGE_MS, ACCOUNT_ID_RE, (name, full) => {
      if (name === DEFAULT_ID || pathKey(full) === pathKey(this.defaultHomeFn())) return false;
      const db = this.deps.store.accountDb;
      if (db.hasReservedId({ family: 'codex', id: name }) || db.hasReservedDir(full)) return false;
      if (this.login && pathKey(this.login.loginDir) === pathKey(full)) return false;
      if (hasStagingMarker(full)) return false;
      return !hasCodexAuthFile(full);
    });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.switching.then(fn);
    this.switching = run.then(() => {}, () => {});
    return run;
  }

  private notify(): void {
    if (this.disposed) return;
    try {
      this.deps.onChanged?.();
    } catch { /* ignore */ }
  }

  /** 账号计费类型（账本用）：apiKey 账号返回 'api'，其余返回 'subscription' */
  accountKind(accountId: string): LedgerAccountKind {
    if (this.guestRow(accountId)?.api) return 'api';
    const authMode = this.cached(accountId)?.authMode ?? this.readLocalMeta(accountId)?.authMode ?? null;
    return authMode === 'apiKey' ? 'api' : 'subscription';
  }

  isLoggingIn(id: string): boolean {
    return this.login?.target === id;
  }

  private available(id: string, generation?: number, manual = false) {
    if (this.disposed || this.isLoggingIn(id) || !ACCOUNT_ID_RE.test(id)) return;
    const row = this.deps.store.accountDb.readable({ family: 'codex', id });
    if (!row || row.removedAt !== null || (!manual && row.disabled) || row.hiddenIdentity || (row.place === 'vm' && !row.guest)) return;
    if (generation === undefined || row.generation === generation) return row;
  }

  /** null 表示确实没有本地文件，无法安全读取或识别则返回 undefined。 */
  private taskAuth(dir: string): CodexAuthMeta | null | undefined {
    try {
      const parent = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!parent) return null;
      if (!parent.isDirectory()) return;
      const file = fs.lstatSync(path.join(dir, CODEX_AUTH_FILE), { throwIfNoEntry: false });
      if (!file) return null;
      if (!file.isFile()) return;
      const meta = readAuthJsonMeta(dir);
      if (meta?.authMode && computeCodexIdentityHash(meta)) return meta;
    } catch { return; }
  }

  private taskIdentity(id: string, manual: boolean) {
    try {
      const row = this.available(id, undefined, manual);
      if (!row || row.observation?.login.status === 'loggedOut') return;
      if (row.guest) return { generation: row.generation, dir: null, registered: row.identityHash, local: row.identityHash ?? null };
      const dir = id === DEFAULT_ID ? this.defaultHomeFn() : row.dir;
      if (!dir) return;
      const meta = this.taskAuth(dir);
      if (meta === undefined) return;
      const local = meta && computeCodexIdentityHash(meta);
      const registered = row.identityHash;
      const hit = this.cache.get(id);
      const cached = hit?.generation === row.generation ? hit : undefined;
      if ((registered && registered !== local) || (cached?.identityHash && cached.identityHash !== local)) return;
      if (cached?.loggedIn === false || (cached?.authMode && meta && cached.authMode !== meta.authMode)) return;
      if (row.observation?.authMode && row.observation.authMode !== meta?.authMode
        && (meta || row.observation.authMode === 'apiKey')) return;
      if (row.observation?.email && row.observation.email.toLowerCase() !== meta?.email?.toLowerCase()) return;
      return { generation: row.generation, dir, registered, local };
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

  /** 启动和重新启用时只读本地登录信息。API Key 也能登记登录态，无需启动额度采集。 */
  async observeLocalLogin(id: string, generation: number, signal: AbortSignal): Promise<void> {
    if (this.disposed || signal.aborted || !ACCOUNT_ID_RE.test(id) || this.vmStopped(id)) return;
    const db = this.deps.store.accountDb;
    const key = { family: 'codex', id } as const;
    const at = this.now();
    const current = () => {
      if (this.disposed || signal.aborted || this.isLoggingIn(id)) return;
      try { assertAccountAvailable(db, key); } catch { return; }
      const row = db.get(key);
      if (!row || row.family !== key.family || row.id !== id || row.generation !== generation
        || row.removedAt !== null || row.disabled || (row.observation?.login.checkedAt ?? -1) >= at) return;
      if (row.hiddenIdentity && id !== DEFAULT_ID) return;
      return row;
    };
    const original = current();
    if (!original) return;
    if (original.place === 'vm' && !original.guest) return;
    if (original.guest) {
      const status = await this.deps.guestStatus?.(id, signal).catch(() => null);
      if (!current() || this.vmStopped(id) || status?.loggedIn !== true || (original.api ? status.authMode !== 'apiKey' : status.identityHash !== original.identityHash)) return;
      db.write([{ op: 'observe', key, generation, value: { at, login: { status: 'loggedIn' }, authMode: original.api ? 'apiKey' : 'chatgpt' } }]);
      return;
    }
    const dir = original.dir ?? (id === DEFAULT_ID ? this.defaultHomeFn() : null);
    if (!dir) return;

    // 只有 ENOENT 确认未登录。链接、权限错误、写入中的文件及无法识别的身份保留旧观测。
    const use = original.hiddenIdentity ? null : acquireAccountUse(db, key, 'collection');
    if (!use && !original.hiddenIdentity) return;
    let parent: fs.Stats | undefined;
    try {
      parent = await fs.promises.lstat(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return;
    } finally {
      use?.release();
    }
    if (!current() || (parent && !parent.isDirectory())) return;
    let meta: CodexAuthMeta | null = null;
    if (parent) {
      let file: fs.Stats | undefined;
      try {
        file = fs.lstatSync(path.join(dir, CODEX_AUTH_FILE), { throwIfNoEntry: false });
      } catch { return; }
      if (file) {
        if (!file.isFile()) return;
        try { meta = readAuthJsonMeta(dir); } catch { return; }
        if (!meta?.authMode || !computeCodexIdentityHash(meta)) return;
      }
    }

    if (signal.aborted || this.disposed || this.vmStopped(id)) return;
    const revision = db.revision;
    const row = current();
    if (!row || row.dir !== original.dir || row.hiddenIdentity !== original.hiddenIdentity) return;
    const changes: AccountChange[] = [];
    const old = row.observation;
    const identityHash = meta && computeCodexIdentityHash(meta);
    if (meta && (!identityHash || !/^[0-9a-f]{64}$/.test(identityHash))) return;
    if (row.hiddenIdentity) {
      if (!identityHash || !changedLocalIdentity(row.hiddenIdentity, meta)) return;
      changes.push({ op: 'hideLocal', family: 'codex', identity: null, identityHash });
    } else if (identityHash) {
      if (row.identityHash !== identityHash) {
        // 本机旧身份可能只有部分字段。独立目录则只有哈希一致才可继承观测。
        if (id === DEFAULT_ID && row.identityHash && !changedLocalIdentity(row.identityHash, meta)) return;
        changes.push({ op: 'patch', key, patch: { identityHash } });
      }
    } else {
      if (old?.login.status === 'loggedOut' && (id === DEFAULT_ID || (!row.identityHash && !old.quota.value))) return;
      if (row.identityHash) changes.push({ op: 'patch', key, patch: { identityHash: null } });
      else if (old || id !== DEFAULT_ID) changes.push({ op: 'invalidate', key });
    }
    if (changes.length) {
      if (this.runningCount(id) > 0 || accountUseCount(db, key, 'operation') > 0) return;
      // patch 和解除隐藏都会自行作废旧代次。不能用迟到的本地读取清掉较新的观测。
      if (Math.max(old?.quota.checkedAt ?? -1, old?.lastTest?.at ?? -1, old?.resetProbeAt ?? -1,
        ...Object.values(old?.profileAt ?? {})) >= at) return;
      generation++;
    }
    changes.push({ op: 'observe', key, generation, value: this.localLoginSample(at, meta) });
    if (meta?.authMode === 'chatgpt') {
      // 只读原开关。换代后不能继承旧任务，展示状态不启动调度。
      const enabled = readResetProbeEnabled(dir);
      const changed = generation !== row.generation;
      const status = changed ? { enabled, state: 'idle' as const, window: '5h' as const }
        : this.resetProbe.statusOf(id, enabled);
      const change = this.probeChange(id, generation, changed ? undefined : old, status, at);
      if (change) changes.push(change);
    }
    db.write(changes, revision);
  }

  private localLoginSample(at: number, meta: CodexAuthMeta | null): ObservationSample {
    const value: ObservationSample = { at, login: { status: meta ? 'loggedIn' : 'loggedOut' } };
    if (meta?.authMode) {
      value.authMode = meta.authMode;
      // API Key 没有订阅资料。ChatGPT 缺失的字段仍保留之前确认的值。
      value.email = meta.authMode === 'apiKey' ? null : meta.email ?? undefined;
      value.plan = value.planType = meta.authMode === 'apiKey' ? null : meta.planType ?? undefined;
    }
    return value;
  }

  private isVmAccount(id: string): boolean {
    return this.deps.isVmAccount?.(id) ?? this.deps.store.accountDb.placeOf({ family: 'codex', id }) === 'vm';
  }

  private vmStopped(id: string): boolean {
    return this.isVmAccount(id) && !this.deps.vmRunning?.(id);
  }

  private snapshotTarget(id: string, generation?: number) {
    if ((!this.deps.readAccount && !this.deps.readRateLimits) || (!this.isVmAccount(id) && this.deps.hostBlocked?.(id))) return;
    const row = this.available(id, generation);
    if (!row) return;
    if (row.guest) {
      if (row.api || !row.identityHash) return;
      const meta: CodexAuthMeta = { authMode: 'chatgpt', accountId: null, email: null, apiKeyHash: null, planType: null };
      return { ref: { id, dir: null, label: row.label, guest: row.guest }, meta, generation: row.generation };
    }
    const dir = id === DEFAULT_ID ? this.defaultHomeFn() : row.dir;
    if (!dir) return;
    const meta = readAuthJsonMeta(dir);
    if (meta?.authMode !== 'chatgpt') return;
    if (id === DEFAULT_ID && row.identityHash && computeCodexIdentityHash(meta) !== row.identityHash) return;
    return { ref: { id, dir, label: row.label }, meta, generation: row.generation };
  }

  supportsSnapshotRefresh(id: string): boolean {
    return !!this.snapshotTarget(id) && (this.isVmAccount(id) || this.installed());
  }

  async refreshSnapshot(id: string, generation: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    const target = this.snapshotTarget(id, generation);
    if (!target) return false;
    const ok = await this.triggerProbe(target.ref, true, true, signal, target);
    return !signal.aborted && ok;
  }

  /** 写入额度。queriedAt 是完整查询的发起时刻；不传表示 account/rateLimits/updated 推送，只更新带到的窗口，不算完整采集 */
  noteRateLimits(accountId: string, raw: unknown, generation?: number, queriedAt?: number): void {
    const at = queriedAt ?? this.now();
    let row;
    try { row = this.available(accountId, generation); } catch { return; }
    if (!row || this.vmStopped(accountId) || row.observation?.login.status === 'loggedOut' || row.observation?.authMode === 'apiKey'
      || (row.observation?.quota.checkedAt ?? -1) >= at
      || Math.max(row.observation?.login.checkedAt ?? -1, ...Object.values(row.observation?.profileAt ?? {})) > at) return;
    const hit = this.cache.get(accountId);
    const prev = hit?.generation === row.generation ? hit : undefined;
    const dir = accountId === DEFAULT_ID ? this.defaultHomeFn() : row.dir;
    if (!dir && !row.guest) return;
    const meta = row.guest ? { authMode: 'chatgpt' as const, email: row.observation?.email, accountId: null, planType: null } : this.taskAuth(dir!);
    if (meta === undefined || meta?.authMode === 'apiKey' || prev?.authMode === 'apiKey' || prev?.loggedIn === false) return;
    const identityHash = row.guest ? row.identityHash ?? null : meta && computeCodexIdentityHash(meta);
    if ((row.identityHash && row.identityHash !== identityHash) || (prev && prev.identityHash !== identityHash)) return;
    // 兼容旧版无本机凭据的首次事件；不允许用未知身份续写已有观测。
    if (!meta && (prev || row.observation)) return;
    if (row.observation?.email && row.observation.email.toLowerCase() !== meta?.email?.toLowerCase()) return;
    if (row.observation?.quota.value && !row.identityHash && !prev?.identityHash) return;
    const base = (row.observation?.quota.value as CodexQuota | null | undefined) ?? null;
    const binding = quotaBinding({ ...row, dir });
    const merged = queriedAt === undefined ? mergeCodexQuota(base, raw, at) : parseCodexRateLimits(raw, at);
    if (!merged || merged === base) return;
    const current = this.taskIdentity(accountId, false);
    if (!current || current.dir !== dir || current.generation !== row.generation || current.local !== identityHash) return;
    this.deps.store.accountDb.write([{
      op: 'observe', key: { family: 'codex', id: accountId }, generation: row.generation,
      value: {
        quotaBinding: queriedAt !== undefined ? binding : row.observation?.quotaBinding && row.observation.quotaBinding !== binding ? null : undefined,
        at, quota: merged, partialQuota: queriedAt === undefined, planType: merged.planType ?? undefined, plan: merged.planType ?? undefined,
        login: { status: 'loggedIn' }, email: prev?.email ?? meta?.email ?? undefined,
        authMode: prev?.authMode ?? meta?.authMode ?? 'chatgpt',
      },
    }]);
    const savedQuota = this.available(accountId, row.generation)?.observation?.quota;
    if (savedQuota?.checkedAt !== at || savedQuota.fetchedAt !== at) return;
    if (prev) {
      if (merged.planType && !prev.planType) prev.planType = merged.planType;
    } else {
      this.cache.set(accountId, {
        generation: row.generation,
        loggedIn: true,
        email: meta?.email ?? null,
        authMode: meta?.authMode ?? 'chatgpt',
        planType: merged.planType ?? meta?.planType ?? null,
        accountId: meta?.accountId ?? null,
        probedAt: at,
        identityHash,
      });
    }
    try {
      const parsed = parseCodexRateLimits(raw, at);
      if (parsed) recordCodexRateLimits(accountId, 'subscription', parsed, 'event');
    } catch { /* 采集异常不影响缓存更新 */ }
    this.notify();
  }

  private readLocalMeta(id: string): CodexAuthMeta | null {
    const dir = this.dirForMeta(id);
    return dir ? readAuthJsonMeta(dir) : null;
  }

  private identityHashOf(id: string, stored?: StoredAccount): string | null {
    if (stored?.identityHash) return stored.identityHash;
    const cached = this.cached(id)?.identityHash;
    if (cached) return cached;
    const meta = this.readLocalMeta(id);
    return meta ? computeCodexIdentityHash(meta) : null;
  }

  /** 后台探测单个账号（单飞，不阻塞 list()） */
  private triggerProbe(
    acc: CodexAccountRef, force: boolean, quota = true, signal?: AbortSignal,
    target?: { generation: number; meta: CodexAuthMeta },
  ): Promise<boolean> {
    if (this.disposed || (!this.deps.readAccount && !this.deps.readRateLimits)) return Promise.resolve(false);
    const vm = this.isVmAccount(acc.id);
    const started = Date.now();
    if (vm ? !this.deps.vmRunning?.(acc.id) : this.deps.hostBlocked?.(acc.id)) return Promise.resolve(false);
    const row = target ?? this.available(acc.id);
    if (!row || signal?.aborted) return Promise.resolve(false);
    const existing = this.probing.get(acc.id);
    if (!signal && !this.quotaRunner) return Promise.resolve(false);
    if (existing?.generation === row.generation && !existing.signal?.aborted && (!quota || (target && existing.quota))) return existing.promise;
    const hit = this.cached(acc.id);
    const needAccount = force || !hit || !this.cacheValid(hit);
    const needQuota = quota && (force || ((!hit || (hit.loggedIn && hit.authMode !== 'apiKey')) && !this.quotaValid(acc.id, !!signal)));
    // 冷启动没有登录缓存时也不能反复发起必被未来观测拒写的登录检查。
    if (!needQuota && (!needAccount || (!force && 'observation' in row && this.probeFloor(row.observation) > this.now()))) return Promise.resolve(false);
    if (this.quotaRunner && needQuota && !signal) {
      return this.quotaRunner(acc.id, row.generation, force, lifetime =>
        this.available(acc.id, row.generation) ? this.triggerProbe(acc, force, quota, lifetime, target) : Promise.resolve(false));
    }
    const info = vm ? null : this.resolveFn();
    if ((!info && !vm) || !this.available(acc.id, row.generation)) return Promise.resolve(false);
    const use = acquireAccountUse(this.deps.store.accountDb, { family: 'codex', id: acc.id }, 'collection');
    if (!use) return Promise.resolve(false);
    // 从检查虚拟机状态起只给一次预算，账号、额度和客体内的 RPC 共用取消信号。
    const deadline = vm && needQuota ? new AbortController() : undefined;
    const timer = deadline && setTimeout(() => deadline.abort(), Math.max(0, 20_000 - (Date.now() - started)));
    if (deadline) signal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    const p = this.doProbe(info?.execPath ?? '', acc, needAccount, needQuota, row.generation, signal, target?.meta)
      .catch(() => false)
      .finally(() => {
        clearTimeout(timer);
        use.release();
        if (this.probing.get(acc.id)?.promise === p) this.probing.delete(acc.id);
      });
    this.probing.set(acc.id, { generation: row.generation, quota: needQuota, signal, promise: p });
    return p;
  }

  private async doProbe(
    execPath: string, acc: CodexAccountRef, needAccount: boolean, needQuota: boolean,
    generation: number, signal?: AbortSignal, meta = this.readLocalMeta(acc.id),
  ): Promise<boolean> {
    const cwd = os.homedir();
    const initial = this.available(acc.id, generation);
    if (!initial || signal?.aborted || !meta?.authMode) return false;
    const identityHash = initial.guest ? initial.identityHash : computeCodexIdentityHash(meta);
    if (!identityHash || !/^[0-9a-f]{64}$/.test(identityHash)) return false;
    if (initial.guest) {
      const status = await this.deps.guestStatus?.(acc.id, signal ?? new AbortController().signal);
      if (status?.identityHash !== identityHash || this.vmStopped(acc.id) || signal?.aborted) return false;
    }
    // 旧进程可能仍绑定上一身份。先按原址重验并隔离旧观测，下一代再采集。
    if (acc.id !== DEFAULT_ID && initial.identityHash !== identityHash && (initial.identityHash || initial.observation)) {
      await this.observeLocalLogin(acc.id, generation, signal ?? new AbortController().signal);
      return false;
    }
    const hit = this.cached(acc.id);
    const prev = hit?.identityHash === identityHash && (acc.id === DEFAULT_ID || initial.identityHash === identityHash)
      ? hit : undefined;
    // 只跨过发起时已知的未来观测，等待中到达的更新仍优先。
    const now = this.now();
    const floor = this.probeFloor(initial.observation);
    const at = needQuota && floor > now ? floor + 1 : now;
    const current = () => !signal?.aborted && this.available(acc.id, generation);
    const binding = quotaBinding({ ...initial, dir: acc.dir });
    const sample: ObservationSample = { at, quotaBinding: binding };
    let loggedIn = prev?.loggedIn ?? Boolean(meta?.authMode);
    let email = meta?.email ?? prev?.email ?? null;
    let authMode = meta?.authMode ?? prev?.authMode ?? null;
    let planType = meta?.planType ?? prev?.planType ?? null;
    const chatgptAccountId = meta?.accountId ?? prev?.accountId ?? null;
    let probedAt = prev?.probedAt ?? at;

    if (needAccount && this.deps.readAccount) {
      try {
        const res = await this.deps.readAccount({ execPath, cwd, account: acc, signal });
        if (!current() || !res) return false;
        probedAt = this.now();
        if (res.account) {
          if (res.account.type !== meta.authMode) return false;
          loggedIn = true;
          if (res.account.type === 'chatgpt') {
            authMode = 'chatgpt';
            if ('email' in res.account && res.account.email) {
              if (meta.email && meta.email.toLowerCase() !== res.account.email.toLowerCase()) return false;
              email = res.account.email;
            }
            if ('planType' in res.account && res.account.planType) planType = res.account.planType;
          } else if (res.account.type === 'apiKey') {
            authMode = 'apiKey';
          }
        } else {
          loggedIn = false;
        }
        sample.login = { status: loggedIn ? 'loggedIn' : 'loggedOut' };
        if (loggedIn) {
          sample.email = email ?? undefined;
          sample.authMode = authMode ?? undefined;
          sample.planType = sample.plan = planType ?? undefined;
        }
      } catch {
        if (!current()) return false;
        probedAt = this.now();
      }
    }

    let quota: CodexQuota | null = null;
    if (loggedIn && authMode !== 'apiKey' && needQuota && this.deps.readRateLimits) {
      try {
        const raw = await this.deps.readRateLimits({ execPath, cwd, account: acc, signal });
        if (raw == null && this.isVmAccount(acc.id)) return false;
        const parsed = parseCodexRateLimits(raw, at);
        if (parsed?.groups.length) {
          sample.quota = quota = parsed;
          if (parsed.planType) sample.planType = sample.plan = planType = parsed.planType;
        } else {
          sample.quotaFailed = true;
        }
      } catch {
        sample.quotaFailed = true;
      }
    }

    if (!current() || this.vmStopped(acc.id)) return false;
    const latest = acc.dir ? this.taskAuth(acc.dir) : null;
    if (!initial.guest && (!latest?.authMode || computeCodexIdentityHash(latest) !== identityHash)) return false;
    const db = this.deps.store.accountDb;
    const revision = db.revision;
    const row = current();
    if (!row || (acc.id !== DEFAULT_ID && row.dir !== acc.dir)) return false;
    if (sample.quota && binding !== quotaBinding({ ...row, dir: acc.dir })) return false;
    if (acc.id === DEFAULT_ID && row.identityHash && identityHash !== row.identityHash) return false;
    const old = row.observation;
    if (this.probeFloor(old) > at || old?.quota.checkedAt === at) return false;
    if (!sample.login && !sample.quota && !sample.quotaFailed) return false;
    if (!sample.login && sample.quota && authMode) {
      sample.login = { status: 'loggedIn' };
      sample.email = email ?? undefined;
      sample.authMode = authMode;
    }
    const key = { family: 'codex', id: acc.id } as const;
    const changes: AccountChange[] = [];
    if (acc.id !== DEFAULT_ID && row.identityHash !== identityHash) {
      // 仅允许空行随首个样本登记身份。采集期间出现的观测不能被先发请求清掉。
      if (row.identityHash || old) return false;
      if (this.runningCount(acc.id) > 0 || accountUseCount(db, key, 'operation') > 0) return false;
      changes.push({ op: 'patch', key, patch: { identityHash } });
      generation++;
    }
    changes.push({ op: 'observe', key, generation, value: sample });
    db.write(changes, revision);
    if (sample.quota && quota) {
      try { recordCodexRateLimits(acc.id, 'subscription', quota, 'probe'); } catch { /* ignore */ }
    }
    this.cache.set(acc.id, {
      generation,
      loggedIn,
      email,
      authMode,
      planType,
      accountId: chatgptAccountId,
      probedAt,
      identityHash,
    });

    this.notify();
    return !sample.quotaFailed;
  }

  /** 等待所有正在进行的后台探测完成（测试用） */
  async waitForProbes(): Promise<void> {
    while (this.probing.size > 0) await Promise.all([...this.probing.values()].map(p => p.promise));
  }

  /** 把账号分为「保留项」与「去重隐藏项」；优先级 当前账号 > 默认账号 > 最早添加；未知身份不去重 */
  private partition(host: boolean): { kept: CodexAccountEntry[]; hiddenIds: string[] } {
    const active = this.selectActive(host);

    const buildEntry = (id: string, isDefault: boolean, label: string, stored?: StoredAccount): {
      idx: number;
      createdAt: number;
      hash: string | null;
      vm: boolean;
      entry: CodexAccountEntry;
    } => {
      const row = stored && this.deps.store.accountDb.get({ family: 'codex', id });
      if (row?.directoryPlace || row?.place === 'vm') return {
        idx: 0, createdAt: row.createdAt, hash: row.identityHash ?? null, vm: row.place === 'vm',
        entry: { id, label, plan: row.observation?.plan ?? null, planType: row.observation?.plan ?? null,
          loggedIn: row.place !== 'vm' && row.observation?.login.status === 'loggedIn', active: id === active, isDefault,
          running: this.deps.running?.(id) ?? 0, email: null, authMode: null },
      };
      const c = this.cached(id);
      const meta = this.readLocalMeta(id);
      let loggedIn: boolean | null;
      if (c && this.cacheValid(c)) {
        loggedIn = c.loggedIn;
      } else if (!hasCodexAuthFile(stored?.dir ?? this.defaultHomeFn())) {
        loggedIn = false;
      } else if (meta?.authMode) {
        loggedIn = true;
      } else {
        loggedIn = null;
      }
      const planType = c?.planType ?? meta?.planType ?? null;
      const authMode = c?.authMode ?? meta?.authMode ?? null;
      const email = c?.email ?? meta?.email ?? null;
      const vm = !isDefault && this.isVmAccount(id);
      return {
        idx: 0,
        createdAt: stored?.createdAt ?? 0,
        hash: authMode === 'apiKey' ? null : this.identityHashOf(id, stored), vm,
        entry: {
          id,
          label: isDefault ? '' : label,
          plan: planType,
          loggedIn,
          active: id === active,
          isDefault,
          running: this.deps.running?.(id) ?? 0,
          email,
          authMode,
          planType,
        },
      };
    };

    const rows = [
      ...(host && this.isDefaultVisible() ? [buildEntry(DEFAULT_ID, true, '')] : []),
      ...this.s.list.filter(a => host || this.isVmAccount(a.id)).map((a) => buildEntry(a.id, false, a.label, a)),
      ...this.guestRows().map(row => ({ idx: 0, createdAt: row.createdAt, vm: true, hash: row.api ? null : row.identityHash ?? null,
        entry: { id: row.id, label: row.label, plan: row.observation?.plan ?? null, planType: row.observation?.plan ?? null,
          loggedIn: row.observation?.login.status === 'loggedIn', active: row.id === active, isDefault: false,
          disabled: row.disabled, running: this.runningCount(row.id), email: row.observation?.email ?? null,
          authMode: row.api ? 'apiKey' as const : 'chatgpt' as const } as CodexAccountEntry })),
    ].map((r, idx) => ({ ...r, idx }));

    const ordered = [...rows].sort(
      (a, b) =>
        Number(b.entry.active) - Number(a.entry.active) ||
        Number(b.entry.isDefault) - Number(a.entry.isDefault) ||
        a.createdAt - b.createdAt ||
        a.idx - b.idx,
    );

    const seen = new Set<string>();
    const kept: typeof rows = [];
    const hiddenIds: string[] = [];
    for (const r of ordered) {
      if (r.hash) {
        const key = `${r.vm}:${r.hash}`;
        if (seen.has(key)) {
          hiddenIds.push(r.entry.id);
          continue;
        }
        seen.add(key);
      }
      kept.push(r);
    }
    kept.sort((a, b) => a.idx - b.idx);
    return { kept: kept.map((r) => r.entry), hiddenIds };
  }

  /** 返回账号列表（不阻塞）；按需在后台触发探测 */
  list(opts: { refresh?: boolean; probe?: boolean } = {}): CodexAccountList {
    const host = this.installed();
    if (!host && !this.s.list.some(a => this.isVmAccount(a.id)) && !this.guestRows().length) return { installed: false, list: [] };
    const refresh = Boolean(opts.refresh);
    // 后台触发探测（单飞，不阻塞返回）
    if (opts.probe !== false) {
      if (host && this.isDefaultVisible()) {
        const def = this.defaultRef();
        void this.triggerProbe(def, refresh);
      }
      for (const row of this.guestRows()) {
        if (row.api || this.vmStopped(row.id)) continue;
        const target = this.snapshotTarget(row.id, row.generation);
        if (target) void this.triggerProbe(target.ref, refresh, true, undefined, target);
      }
      for (const a of this.s.list) {
        if (host && this.deps.store.accountDb.placeOf({ family: 'codex', id: a.id }) === 'host' && (hasCodexAuthFile(a.dir) || refresh)) {
          void this.triggerProbe({ id: a.id, dir: a.dir, label: a.label }, refresh);
        }
      }
    }
    const { kept, hiddenIds } = this.partition(host);
    for (const e of kept) if (this.deps.store.isAccountDisabled('codex', e.id)) e.disabled = true;
    for (const e of kept) e.showInQuota = this.deps.store.isShownInQuota('codex', e.id);
    for (const e of kept) {
      const mr = this.deps.store.getAccountMaxRunsOverride('codex', e.id);
      if (mr !== undefined) e.maxRuns = mr;
    }
    const defId = effectiveDefaultAccount(this.deps.store.state.delegateDefaultAccounts.codex, kept);
    for (const e of kept) {
      if (e.id === defId) e.delegateDefault = true;
      if (e.loggedIn !== false && e.authMode !== 'apiKey') {
        e.resetProbe = this.resetProbe.statusOf(e.id);
      }
      const lt = this.lastTests.get(e.id);
      if (lt && lt.generation === this.deps.store.accountDb.get({ family: 'codex', id: e.id })?.generation) {
        e.lastTest = { ...lt.value };
      }
    }
    return {
      installed: host,
      list: kept,
      ...(hiddenIds.length > 0 ? { duplicates: hiddenIds.length } : {}),
    };
  }

  /** 切换当前账号：只影响新的委派任务，不停任何进程 */
  switchTo(id: string): Promise<void> {
    return this.serial(async () => {
      if (this.deps.store.isAccountDisabled('codex', id)) throw new HttpError(400, '该账号已停用，先启用再切换');
      if (id === DEFAULT_ID) {
        const db = this.deps.store.accountDb;
        const key = { family: 'codex', id } as const;
        const revision = db.revision;
        assertAccountAvailable(db, key);
        const row = db.get(key);
        if (!row || row.removedAt !== null || row.disabled) throw new HttpError(404, '账号不存在');
        if (this.isLoggingIn(id)) throw new HttpError(409, '该账号正在登录');
        const dir = this.defaultHomeFn();
        const meta = lstat(dir)?.isDirectory() ? readAuthJsonMeta(dir) : null;
        const identityHash = meta?.authMode && computeCodexIdentityHash(meta);
        if (!identityHash || !/^[0-9a-f]{64}$/.test(identityHash) || this.cached(id)?.loggedIn === false) {
          throw new HttpError(400, '该账号还没有登录');
        }
        const changes: AccountChange[] = [];
        if (row.hiddenIdentity || row.identityHash !== identityHash) {
          const previous = row.hiddenIdentity ?? row.identityHash;
          if (previous && !changedLocalIdentity(previous, meta)) throw new HttpError(404, '账号不存在');
          if (this.runningCount(id) > 0 || accountUseCount(db, key, 'operation') > 0) {
            throw new HttpError(409, '该账号还有任务正在执行');
          }
          changes.push(row.hiddenIdentity
            ? { op: 'hideLocal', family: 'codex', identity: null, identityHash }
            : { op: 'patch', key, patch: { identityHash } });
          changes.push({ op: 'observe', key, generation: row.generation + 1, value: this.localLoginSample(this.now(), meta) });
        }
        if (this.s.active !== null) changes.push({ op: 'active', family: 'codex', id: null });
        if (!changes.length) return;
        db.write(changes, revision);
        this.notify();
        return;
      }
      const a = this.find(id);
      if (!a && !this.guestRow(id)) throw new HttpError(404, '账号不存在');
      const problem = this.deps.store.accountDb.directoryProblem({ family: 'codex', id });
      if (problem) throw new HttpError(problem.code, problem.error);
      if (a && !fs.existsSync(a.dir)) throw new HttpError(410, '账号的数据目录不存在了，请移除后重新添加');
      if (a ? !hasCodexAuthFile(a.dir) : this.loggedIn(id) !== true) throw new HttpError(400, '该账号还没有登录');
      if (this.s.active === id) return;
      this.deps.store.accountDb.write([{ op: 'active', family: 'codex', id }]);
      this.notify();
    });
  }

  setLabel(id: string, label: unknown): void {
    if (id === DEFAULT_ID) throw new HttpError(400, '默认账号不能修改备注名');
    const a = this.find(id);
    if (!a && !this.guestRow(id)) throw new HttpError(404, '账号不存在');
    this.deps.store.accountDb.write([{ op: 'patch', key: { family: 'codex', id }, patch: { label: cleanLabel(label) } }]);
    this.notify();
  }

  private inUse(id: string, job?: LoginJob): boolean {
    return this.testing.has(id) || this.runningCount(id) > 0 || !!this.deps.occupied?.(id)
      || accountUseCount(this.deps.store.accountDb, { family: 'codex', id }, 'operation') > (job?.use ? 1 : 0);
  }

  private removeOne(id: string): void {
    const local = id === DEFAULT_ID;
    if (local ? !this.isDefaultVisible() : !this.find(id) && !this.guestRow(id)) throw new HttpError(404, '账号不存在');
    if (this.isLoggingIn(id)) throw new HttpError(409, '该账号正在登录');
    if (this.inUse(id) || this.deps.stopAccount?.(id) === false) {
      throw new HttpError(409, '该账号还有任务正在执行，请等它们结束后再移除');
    }
    const changes: AccountChange[] = [local
      ? { op: 'hideLocal', family: 'codex', identity: this.codexLocalIdentity() }
      : { op: 'remove', key: { family: 'codex', id }, at: this.now() }];
    if (this.activeId() === id) {
      const next = this.firstUsableAccount(id);
      changes.push({ op: 'active', family: 'codex', id: next === DEFAULT_ID ? null : next });
    }
    this.deps.store.accountDb.write(changes);
    this.cache.delete(id);
    this.probing.delete(id);
    this.resetProbe.remove(id);
    this.pendingProbes.delete(id);
    this.rollback.delete(id);
    this.lastTests.delete(id);
  }

  remove(id: string, _opts?: { force?: boolean }): Promise<void> {
    return this.serial(async () => {
      this.removeOne(id);
      this.notify();
    });
  }

  dedupe(): Promise<AccountDedupeResult> {
    return this.serial(async () => {
      const { hiddenIds } = this.partition(this.installed());
      let removed = 0;
      let skipped = 0;
      for (const id of hiddenIds) {
        if (id === DEFAULT_ID) {
          skipped++;
          continue;
        }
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

  private reloginTarget(id: string, job?: LoginJob) {
    if (!ACCOUNT_ID_RE.test(id)) throw new HttpError(404, '账号不存在');
    const row = this.deps.store.accountDb.get({ family: 'codex', id });
    const dir = id === DEFAULT_ID ? this.defaultHomeFn() : row?.dir;
    if (!row || row.removedAt !== null || !dir) throw new HttpError(404, '账号不存在');
    if (row.disabled) throw new HttpError(409, '该账号已停用');
    if (this.inUse(id, job) || this.probing.has(id)) {
      throw new HttpError(409, '该账号有任务正在执行，请稍后再登录');
    }
    if (job && (this.disposed || job.abortReason || job.adapter.ctx.signal.aborted || job.target !== id
      || job.adapter.ctx.route.place !== (row.place ?? 'host') || job.original?.generation !== row.generation || job.original.dir !== dir)) {
      throw new HttpError(409, '登录已失效');
    }
    return { dir, place: row.place ?? 'host', generation: row.generation, identityHash: row.identityHash, hiddenIdentity: row.hiddenIdentity };
  }

  private defaultAccountLabel(): string {
    const used = new Set(this.s.list.map((a) => a.label));
    for (let n = this.s.list.length + 2; ; n++) {
      const cand = `账号 ${n}`;
      if (!used.has(cand)) return cand;
    }
  }

  reloginProblem(id: string): string | null {
    const row = this.deps.store.accountDb.get({ family: 'codex', id });
    if (row?.guest && row.removedAt === null) return row.disabled ? '账号已停用' : null;
    if (!row || row.removedAt !== null || (id !== DEFAULT_ID && (!row.dir || !lstat(row.dir)?.isDirectory()))) {
      return '找不到这个账号的登录目录';
    }
    if (row.disabled) return '账号已停用，请先启用';
    if (row.place === 'vm') return isIsolatedDir(row.dir, 'codex') ? null : '账号目录不在虚拟机隔离区';
    return this.deps.loginBlocked?.(id) ?? null;
  }

  async inspectAccountDir(dir: string, _place: AccountPlace) {
    const meta = readAuthJsonMeta(dir);
    if (!meta?.authMode || (meta.authMode === 'apiKey' ? !meta.apiKeyHash : !meta.email && !meta.accountId)) {
      return { loggedIn: false, identityHash: null };
    }
    return { loggedIn: true, identityHash: computeCodexIdentityHash(meta), emailHint: meta.email };
  }

  async beginAccountLogin(opts: AdapterLoginContext): Promise<AdapterLoginHandle> {
    opts.signal.throwIfAborted();
    let resolve!: (value: AdapterLoginOutcome) => void;
    let reject!: (error: Error) => void;
    const done = new Promise<AdapterLoginOutcome>((ok, fail) => { resolve = ok; reject = fail; });
    const adapter = { ctx: opts, resolve, reject };
    const guest = opts.route.place === 'vm';
    if (guest && (opts.method === 'chatgpt' || (opts.method === 'deviceAuth' && opts.vmLogin?.browser !== 'vm')))
      throw new HttpError(409, '虚拟机登录不能使用本机浏览器，请选择虚拟机设备码或 API Key');
    const info = guest ? null : this.resolveFn();
    if (!guest && !info) throw new HttpError(503, '没有安装 Codex CLI');
    if (this.disposed) throw new HttpError(409, '服务已关闭');
    if (this.login) throw new AccountBusyFault('已有一个登录正在进行，请完成或取消后再试');

    const method = opts.method;
    if (typeof method !== 'string' || !(LOGIN_METHODS as readonly string[]).includes(method)) {
      throw new HttpError(400, '登录方式必须是 chatgpt、deviceAuth 或 apiKey');
    }

    const target = opts.mode === 'relogin' ? opts.accountId : null;
    const blocked = target !== null ? this.reloginProblem(target) : null;
    if (blocked) throw new HttpError(409, blocked);
    const original = target !== null ? this.reloginTarget(target) : null;

    let apiKey: string | null = null;
    if (method === 'apiKey') {
      if (typeof opts.apiKey !== 'string') throw new HttpError(400, '缺少 API Key');
      const k = opts.apiKey.trim();
      if (!k || k.length > 512 || /[\r\n\x00-\x1f]/.test(k)) throw new HttpError(400, 'API Key 格式不合法');
      apiKey = k;
    }

    if (target && original?.dir !== opts.dir) throw new HttpError(409, '账号目录已变化');
    if (original && original.place !== opts.route.place) {
      throw new HttpError(409, '账号位置已变化');
    }
    const vm = guest ? this.deps.vmLogin : undefined;
    const registered = opts.vmLogin?.dir;
    if (guest && (!vm || !registered || !isIsolatedDir(registered, 'codex') || !verifyStagingMarker(registered, 'codex', opts.flowId).ok
      || (target ? pathKey(registered) === pathKey(opts.dir) : registered !== opts.dir))) {
      throw new HttpError(409, '虚拟机登录目录不可用');
    }
    const loginDir = guest ? registered! : !target ? opts.dir : allocateStagingDir({
      root: this.accountsRootFn(), family: 'codex', db: this.deps.store.accountDb, mark: true, prepare: ensureCodexHome,
    }).dir;
    if (!target || guest) ensureCodexHome(loginDir);

    let onClose!: () => void;
    const job: LoginJob = {
      vm: vm ? { abort: new AbortController() } : undefined,
      adapter, ended: false, closed: new Promise<void>(resolve => { onClose = resolve; }),
      url: null, userCode: null,
      method: method as CodexLoginMethod,
      proc: null,
      conn: null,
      rpcLoginId: null,
      loginDir,
      target,
      original,
      label: cleanLabel(opts.label),
      output: '',
      apiKeyHash: apiKey ? hashApiKey(apiKey) : null,
      cancelTimer: null,
      finishing: false,
      abortReason: null,
    };

    const closed = () => {
      job.ended = true;
      if (job.cancelTimer) clearTimeout(job.cancelTimer);
      onClose();
      if ((!job.target || job.abortReason) && this.login === job) this.login = null;
    };
    this.login = job;
    try {
      if (target !== null && !original?.hiddenIdentity) {
        const use = acquireAccountUse(this.deps.store.accountDb, { family: 'codex', id: target });
        if (!use) throw new HttpError(409, '该账号暂不可用');
        job.use = use;
      }
      if (vm && job.vm) {
        const signal = AbortSignal.any([opts.signal, job.vm.abort.signal]);
        const proc = await vm.start(opts.accountId, signal);
        job.vm.process = proc;
        job.proc = proc.child;
        void this.watchVmExit(job, proc, closed);
        signal.throwIfAborted();
        if (opts.vmLogin?.browser === 'vm') {
          job.vm.page = vm.page({ accountId: opts.accountId, label: job.label || opts.accountId, flowId: opts.flowId, page: () => job.url });
        }
      } else {
        const args = [...codexAccountArgs(loginDir), ...method === 'chatgpt' ? ['app-server', '--listen', 'stdio://']
          : ['login', method === 'apiKey' ? '--with-api-key' : '--device-auth']];
        job.proc = (this.deps.spawnLogin ?? defaultSpawnLogin)(info!.execPath, args, codexAccountEnv(loginDir, this.baseEnv));
        job.proc.once('close', closed);
      }
      if (method === 'deviceAuth') this.launchDeviceAuth(job, job.proc);
      else if (method === 'apiKey') this.launchApiKey(job, job.proc, apiKey!);
      else this.launchChatGpt(job, job.proc);
    } catch (e) {
      if (job.vm?.process) {
        job.finishing = true;
        job.abortReason = '无法启动虚拟机登录';
        this.terminateJobProc(job);
        await job.closed;
      }
      if (this.login === job) this.login = null;
      job.use?.release();
      if (target && !guest) void discardStagingDir({ dir: loginDir, root: this.accountsRootFn(), family: 'codex', db: () => this.deps.store.accountDb });
      if (e instanceof HttpError || e instanceof EngineFault) throw e;
      throw new HttpError(500, '无法启动 Codex 登录进程');
    }

    const cancel = () => {
      this.cancelJob(job);
      return job.closed;
    };
    opts.signal.addEventListener('abort', cancel, { once: true });
    if (opts.signal.aborted) void cancel();
    return { done, cancel, cleanup: () => {
      opts.signal.removeEventListener('abort', cancel);
      if (!job.finishing) return cancel();
      return job.closed;
    } };
  }

  private async watchVmExit(job: LoginJob, proc: DriverProcess, closed: () => void): Promise<void> {
    // 客体退出以 exited 为准，代理 child 的 close 可能先到，也可能后到。
    const childEnd = new Promise<void>(resolve => proc.child.once('close', () => resolve()));
    let code: number | null;
    try {
      ({ code } = await proc.exited);
    } catch {
      this.terminateJobProc(job);
      await childEnd;
      job.abortReason ??= '虚拟机登录进程已断开';
      code = -1;
    }
    await job.vm?.page?.end().catch(() => {});
    closed();
    if (!job.finishing) {
      const error = job.method === 'chatgpt' ? describePort1455Error(job.output) ?? 'ChatGPT 登录未完成' : null;
      await this.finishLogin(job, code, error);
    }
  }

  private launchDeviceAuth(job: LoginJob, proc: ChildProcess): void {
    const onData = (d: Buffer | string) => {
      if (job.finishing) return;
      const chunk = d.toString('utf8');
      if (job.output.length < OUTPUT_MAX) job.output += chunk;
      if (!job.url || !job.userCode) {
        const found = findCodexDeviceAuth(job.output);
        job.url ??= found.url;
        job.userCode ??= found.userCode;
        if (job.url && job.userCode) {
          job.adapter.ctx.onWaiting({ authCode: 'none', method: job.method, url: job.vm?.page?.url ?? job.url, userCode: job.userCode });
        }
      }
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.stdin?.on('error', () => {});
    proc.on('error', () => void this.finishLogin(job, null, '启动登录进程失败'));
    if (!job.vm) proc.on('close', (code) => void this.finishLogin(job, code, null));
  }

  private launchApiKey(job: LoginJob, proc: ChildProcess, apiKey: string): void {
    const onData = (d: Buffer | string) => {
      if (job.finishing) return;
      const chunk = d.toString('utf8');
      if (job.output.length < OUTPUT_MAX) job.output += chunk;
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.stdin?.on('error', () => {});
    proc.on('error', () => void this.finishLogin(job, null, '启动登录进程失败'));
    if (!job.vm) proc.on('close', (code) => void this.finishLogin(job, code, null));
    // API Key 只走 stdin，不进命令行、不进日志
    try {
      proc.stdin?.write(apiKey + '\n');
      proc.stdin?.end();
    } catch { /* 由 close / error 处理 */ }
  }

  private launchChatGpt(job: LoginJob, proc: ChildProcess): void {
    const conn = new JsonRpcConnection({
      write: (line) => {
        try {
          return proc.stdin?.write(line) !== undefined;
        } catch {
          return false;
        }
      },
      timeoutMs: CHATGPT_RPC_TIMEOUT_MS,
      onNotification: (method, params) => {
        if (method !== 'account/login/completed') return;
        const p = (params && typeof params === 'object' ? params : {}) as { loginId?: unknown; success?: unknown; error?: unknown };
        if (job.rpcLoginId && typeof p.loginId === 'string' && p.loginId && p.loginId !== job.rpcLoginId) return;
        if (p.success === true) {
          this.terminateJobProc(job);
          void this.finishLogin(job, 0, null);
        } else {
          const rawErr = typeof p.error === 'string' ? p.error : '';
          this.terminateJobProc(job);
          void this.finishLogin(job, null, describePort1455Error(rawErr) ?? 'ChatGPT 登录失败');
        }
      },
    });
    job.conn = conn;

    proc.stdout?.on('data', (d: Buffer | string) => conn.feed(d));
    proc.stdout?.on('end', () => conn.end());
    proc.stderr?.on('data', (d: Buffer | string) => {
      const s = d.toString('utf8');
      conn.feedStderr(s);
      if (job.output.length < OUTPUT_MAX) job.output += s;
    });
    proc.stdin?.on('error', () => {});
    proc.on('error', () => {
      conn.failAll(new Error('启动登录进程失败'));
      void this.finishLogin(job, null, '启动登录进程失败');
    });
    proc.on('close', (code) => {
      conn.failAll(new Error(`登录进程退出（${code}）`));
      if (!job.vm && !job.finishing) {
        const portErr = describePort1455Error(job.output + '\n' + conn.stderrTail);
        void this.finishLogin(job, code, portErr);
      }
    });

    // 异步握手并发起 account/login/start { type: 'chatgpt' }
    void (async () => {
      try {
        await conn.request('initialize', { clientInfo: CLIENT_INFO, capabilities: { experimentalApi: false, requestAttestation: false } });
        conn.notify('initialized');
        if (job.finishing || job.abortReason || this.disposed) return;
        const res = (await conn.request('account/login/start', { type: 'chatgpt' })) as { loginId?: unknown; authUrl?: unknown } | null;
        if (job.finishing || job.abortReason || this.disposed) return;
        const authUrl = typeof res?.authUrl === 'string' ? res.authUrl.trim() : '';
        const rpcId = typeof res?.loginId === 'string' ? res.loginId : null;
        if (!authUrl) throw new Error('Codex 未返回登录链接');
        job.rpcLoginId = rpcId;
        job.url = authUrl;
        job.adapter.ctx.onWaiting({ authCode: 'none', method: job.method, url: authUrl });
      } catch (e) {
        if (job.finishing || job.abortReason || this.disposed) return;
        const msg = e instanceof Error ? e.message : String(e);
        this.terminateJobProc(job);
        void this.finishLogin(job, null, describePort1455Error(msg) ?? '发起 ChatGPT 登录失败');
      }
    })();
  }

  private terminateJobProc(job: LoginJob): void {
    if (job.vm) {
      job.vm.abort.abort();
      const proc = job.vm.process;
      job.vm.process = undefined;
      void proc?.stop().catch(() => {});
      return;
    }
    const proc = job.proc;
    if (!proc || job.ended || proc.exitCode !== null || proc.signalCode !== null) return;
    try {
      proc.stdin?.end();
    } catch { /* ignore */ }
    if (!job.cancelTimer) {
      job.cancelTimer = setTimeout(() => {
        job.cancelTimer = null;
        killProc(proc);
      }, CANCEL_KILL_GRACE_MS);
      job.cancelTimer.unref?.();
    }
  }

  private cancelJob(job: LoginJob): void {
    if (this.login !== job || job.abortReason) return;
    job.abortReason = '已取消';
    if (job.method === 'chatgpt' && job.conn && job.rpcLoginId) {
      void job.conn.request('account/login/cancel', { loginId: job.rpcLoginId }, { timeoutMs: 2000 }).catch(() => {});
    }
    this.terminateJobProc(job);
    void this.finishLogin(job, null, '已取消');
  }

  private async finishLogin(job: LoginJob, code: number | null, error: string | null): Promise<void> {
    // 换入期间只记录中断原因，原任务完成提交或回滚前不能放行下一次登录。
    if (job.finishing) {
      if (error !== null) job.abortReason ??= error;
      return;
    }
    job.finishing = true;
    if (job.vm && !job.ended) {
      this.terminateJobProc(job);
      await job.closed;
    }
    if (job.cancelTimer && (job.proc?.exitCode !== null || job.proc?.signalCode !== null)) {
      clearTimeout(job.cancelTimer);
      job.cancelTimer = null;
    }

    const cleanupTemp = () => {
      if (job.vm) return; // 虚拟机暂存目录由门面统一清理
      const p = job.proc;
      if (p && p.exitCode === null && p.signalCode === null) {
        p.once('close', () => {
          if (job.cancelTimer) {
            clearTimeout(job.cancelTimer);
            job.cancelTimer = null;
          }
          void discardStagingDir({ dir: job.loginDir, root: this.accountsRootFn(), family: 'codex', db: () => this.deps.store.accountDb });
        });
      } else {
        void discardStagingDir({ dir: job.loginDir, root: this.accountsRootFn(), family: 'codex', db: () => this.deps.store.accountDb });
      }
    };

    let released = false;
    const fail = (msg: string) => {
      job.abortReason ??= msg;
      if (job.ended && this.login === job) this.login = null;
      job.use?.release();
      if (job.target) cleanupTemp();
      job.adapter.reject(new Error(msg));
      if (!job.ended && job.proc) this.terminateJobProc(job);
    };

    const failure = job.abortReason ?? error;
    if (failure !== null) return fail(failure);
    if (code !== 0) {
      if (job.method === 'deviceAuth') {
        const devErr = describeDeviceAuthError(job.output);
        if (devErr) return fail(devErr);
      }
      if (job.method === 'chatgpt') {
        const portErr = describePort1455Error(job.output);
        if (portErr) return fail(portErr);
      }
      return fail('登录进程异常退出');
    }
    if (this.disposed) return fail('服务已关闭');

    if (!hasCodexAuthFile(job.loginDir)) {
      return fail('登录没有完成（未生成凭据文件）');
    }

    const meta = readAuthJsonMeta(job.loginDir);
    if (!meta?.authMode || (job.method === 'apiKey' ? !job.apiKeyHash || meta.apiKeyHash !== job.apiKeyHash : meta.authMode !== 'chatgpt')) {
      return fail('登录没有完成（凭据无效）');
    }
    const hash = computeCodexIdentityHash(meta);

    if (!hash) return fail('登录没有完成（无法确认账号身份）');
    const ctx = job.adapter.ctx;
    const id = ctx.accountId;
    const dir = job.original?.dir ?? job.loginDir;
    const key = { family: 'codex', id } as const;
    const loginSample = (at: number): ObservationSample => ({
      at, login: { status: 'loggedIn', lastLoginAt: at }, email: meta.email,
      authMode: meta.authMode ?? undefined, plan: meta.planType, planType: meta.planType,
    });
    let swapping = false;
    const release = () => {
      if (released || swapping) return;
      released = true;
      if (job.ended && this.login === job) this.login = null;
      else if (!job.ended) void job.closed.then(() => { if (this.login === job) this.login = null; });
      ctx.signal.removeEventListener('abort', release);
      job.use?.release();
      if (job.target) cleanupTemp();
    };
    const previous = job.target ? readAuthJsonMeta(dir) : null;
    const outcome: AdapterLoginOutcome = {
      previousIdentityHash: previous ? computeCodexIdentityHash(previous) : null,
      canCompareIdentity: meta.authMode !== 'apiKey' && (!job.target || (previous?.authMode
        ?? this.deps.store.accountDb.get({ family: 'codex', id: job.target })?.observation?.authMode) !== 'apiKey'),
      dir, identityHash: hash, emailHint: meta.email, label: job.label,
      sameIdentity: id => {
        if (meta.authMode === 'apiKey' || !hash || (id === DEFAULT_ID && !this.isDefaultVisible())) return false;
        const row = this.deps.store.accountDb.get({ family: 'codex', id });
        if (row?.identityHash) return row.identityHash === hash;
        if (id === DEFAULT_ID) return this.identityHashOf(id) === hash;
        // 非默认账号按单行目录读，避免 identityHashOf 缺省查找枚举账号列表。
        const local = row?.dir && readAuthJsonMeta(row.dir);
        return !!local && computeCodexIdentityHash(local) === hash;
      },
      swapCredentials: job.target ? async commit => {
        swapping = true;
        try {
          this.reloginTarget(id, job);
          this.deps.resetAccount?.(id);
          this.reloginTarget(id, job);
          await replaceAuthFiles(job.loginDir, dir, [CODEX_AUTH_FILE], CODEX_AUTH_FILE, commit);
        } catch (e) {
          if (e instanceof AuthFileRollbackError || e instanceof EngineFault) throw e;
          throw new HttpError(500, job.abortReason ?? '更新登录凭据失败');
        } finally {
          swapping = false;
          release();
        }
      } : undefined,
      commitAccount: opts => {
        if (this.disposed || ctx.signal.aborted || job.abortReason) throw new Error('登录已失效');
        if (job.target) {
          this.reloginTarget(id, job);
          ensureCodexHome(dir);
          this.deps.resetAccount?.(id);
          const sample = loginSample(this.now());
          const db = this.deps.store.accountDb;
          const revision = db.revision;
          const row = this.reloginTarget(id, job);
          const identityHash = hash && /^[0-9a-f]{64}$/.test(hash) ? hash : undefined;
          let change: AccountChange;
          if (id === DEFAULT_ID && row.hiddenIdentity) {
            change = { op: 'hideLocal', family: 'codex', identity: null, identityHash };
          } else if (identityHash && row.identityHash !== identityHash) {
            change = { op: 'patch', key, patch: { identityHash } };
          } else {
            change = { op: 'invalidate', key };
          }
          db.write([
            change,
            { op: 'observe', key, generation: row.generation + 1, value: sample },
          ], revision);
        } else {
          const db = this.deps.store.accountDb;
          if (db.hasReservedId(key) || db.hasReservedDir(dir)) throw new HttpError(409, '账号目录冲突，请重试');
          const label = job.label || (meta.email ? '' : this.defaultAccountLabel());
          const at = this.now();
          try {
            commitStagedAccount(db, {
              op: 'add', family: 'codex', account: { id, label, dir, createdAt: at, identityHash: hash },
            }, [{ op: 'observe', key, generation: 1, value: loginSample(at) }], opts);
          } catch (e) {
            if (e instanceof HttpError || e instanceof EngineFault) throw e;
            throw new HttpError(500, '保存登录状态失败');
          }
        }
        return id;
      },
      afterCommit: () => {
        if (job.target) {
          this.cache.delete(id);
          this.lastTests.delete(id);
        }
        this.notify();
      },
    };
    // 进程结束后门面还可能拒绝身份或撤销绑定，未进入换入步骤也要释放重登目录。
    if (job.target) {
      if (ctx.signal.aborted) release();
      else ctx.signal.addEventListener('abort', release, { once: true });
    }
    job.adapter.resolve(outcome);
  }

  // ───────────── 连通性测试与重置探测 ─────────────

  private async refreshQuotaNow(id: string, manual = false, caller?: AbortSignal, alive?: () => boolean): Promise<CodexQuota | null> {
    const target = this.snapshotTarget(id);
    if (!target || !this.deps.readRateLimits || this.vmStopped(id)) return null;
    const current = this.captureAccount(id);
    if (!current()) return null;
    const { generation } = target;
    const before = this.available(id, generation)?.observation?.quota.fullAt ?? -1;
    const runner = this.quotaRunner;
    if (!runner) return null;
    const valid = () => !caller?.aborted && (!alive || alive()) && current() && !this.vmStopped(id);
    const request = (started?: () => void) => runner(id, generation, manual, async signal => {
      started?.();
      return valid() && this.refreshSnapshot(id, generation, signal);
    }, caller);
    const sample = () => {
      const saved = this.available(id, generation)?.observation?.quota;
      if ((saved?.fullAt ?? -1) <= before) return undefined;
      return saved?.status === 'ok' ? this.observedQuota(id) : null;
    };
    if (alive) return readResetSample(request, valid, sample);
    return await request() && valid() ? sample() ?? null : null;
  }

  /** 一次性连通性测试（支持订阅与 API Key，disabled 允许，同账号并发去重） */
  testAccount(id: string, signal?: AbortSignal): Promise<AccountTestResult> {
    return this.runTestAccount(id, true, signal).then(({ quota: _q, ...res }) => res);
  }

  private runTestAccount(id: string, manual: boolean, caller?: AbortSignal, startVm = manual): Promise<AccountTestResult & { quota?: CodexQuota | null }> {
    if (this.isLoggingIn(id)) return Promise.reject(new HttpError(409, '该账号正在登录'));
    const key = { family: 'codex', id } as const;
    const db = this.deps.store.accountDb;
    const row = this.available(id, undefined, manual);
    const legacy = !row && ACCOUNT_ID_RE.test(id) ? db.get(key) : undefined;
    if (legacy?.place === 'vm' && !legacy.guest) return Promise.reject(new HttpError(409, '请重新登录虚拟机账号'));
    if (!row) return Promise.reject(new HttpError(404, '账号不存在'));
    const vm = this.isVmAccount(id);
    const blocked = vm ? undefined : this.deps.hostBlocked?.(id);
    if (blocked) return Promise.reject(new HttpError(409, blocked));
    const acc = id === DEFAULT_ID ? this.defaultRef() : { id, dir: row.dir, label: row.label };
    if (row.guest) {
      if (this.vmStopped(id)) return Promise.reject(new HttpError(409, '虚拟机未运行'));
      startVm = false;
    } else if (!acc.dir) return Promise.reject(new HttpError(404, '账号不存在'));
    const info = vm ? null : this.resolveFn();
    if (!info && !vm) return Promise.reject(new HttpError(503, '没有安装 Codex CLI'));
    if (!row.guest && !hasCodexAuthFile(acc.dir!)) return Promise.reject(new HttpError(400, '该账号还没有登录'));

    if (caller?.aborted) return Promise.reject(caller.reason);
    const existing = this.testing.get(id);
    if (existing) return existing.join(caller, () => this.runTestAccount(id, manual, caller, startVm));
    const controller = caller && new AbortController();
    const signal = controller?.signal;

    const valid = this.captureTask(id, manual);
    const current = () => !signal?.aborted && valid();
    if (!current()) return Promise.reject(new HttpError(409, '该账号暂不可用'));
    const isSub = row.guest ? !row.api : this.taskAuth(acc.dir!)?.authMode === 'chatgpt';
    const generation = row.generation;
    const diagnostic = manual && row.disabled;
    const use = diagnostic ? acquireAccountDiagnosticUse(db, key) : acquireAccountUse(db, key);
    if (!use) return Promise.reject(new HttpError(409, '该账号暂不可用'));
    const p = this.execTestAccount(info?.execPath ?? '', acc, isSub, generation, current, manual, startVm, signal)
      .then((res) => {
        if (!current()) return { ok: false, model: '', ms: res.ms, error: '测试已失效' };
        if (!startVm && this.vmStopped(id)) return res;
        if (db.get(key)?.generation === generation) {
          const lastTest = toLastTest(res, this.now());
          this.lastTests.set(id, { generation, value: lastTest });
          if (manual && isSub) this.resetProbe.noteManualTest(id, res);
          this.deps.store.accountDb.write([{
            op: 'observe', key, generation,
            value: { at: lastTest.at, lastTest },
          }]);
          if (!manual || !isSub) this.notify();
        }
        return res;
      })
      .finally(() => {
        use.release();
        if (this.testing.get(id)?.work === p) this.testing.delete(id);
      });
    return SharedProbe.start(this.testing, id, p, controller, caller);
  }

  private async execTestAccount(
    execPath: string,
    acc: CodexAccountRef,
    isSub: boolean,
    generation: number,
    current: () => boolean,
    manual: boolean,
    startVm: boolean,
    signal?: AbortSignal,
  ): Promise<AccountTestResult & { quota?: CodexQuota | null }> {
    const startMs = this.now();
    const binding = quotaBinding(this.guestRow(acc.id) ?? { family: 'codex', id: acc.id, dir: acc.dir });
    if (!current()) throw new HttpError(409, '测试已失效');
    if (!this.deps.runTest) {
      return {
        ok: false,
        model: '',
        ms: Math.max(0, this.now() - startMs),
        error: 'Codex 连通性测试不可用',
      };
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.testTimeoutMs);
    timer.unref?.();
    try {
      const res = await this.deps.runTest({ execPath, account: acc, isSubscription: isSub, ...(this.guestRow(acc.id) ? { startVm: false } : startVm && this.isVmAccount(acc.id) && { startVm: true }), signal: signal ? AbortSignal.any([signal, ac.signal]) : ac.signal });
      if (!current() || ac.signal.aborted) throw new HttpError(409, '测试已失效');
      let freshQuota: CodexQuota | null = res.quota ?? null;
      if (res.quota) {
        const row = isSub && this.available(acc.id, generation);
        if (row && binding === quotaBinding({ ...row, dir: acc.dir }) && (row.observation?.quota.checkedAt ?? -1) < startMs) {
          this.deps.store.accountDb.write([{
            op: 'observe', key: { family: 'codex', id: acc.id }, generation,
            value: { at: this.now(), quota: res.quota, quotaBinding: binding },
          }]);
        }
      } else if (manual && res.ok && isSub && this.deps.readRateLimits && current()) {
        try {
          const sampled = await this.refreshQuotaNow(acc.id, true, signal ? AbortSignal.any([signal, ac.signal]) : ac.signal);
          if (current() && !ac.signal.aborted) freshQuota = sampled;
        } catch { /* ignore */ }
      }
      return { ...res, ...(freshQuota !== null ? { quota: freshQuota } : {}) };
    } catch {
      return {
        ok: false,
        model: '',
        ms: Math.max(0, this.now() - startMs),
        error: ac.signal.aborted
          ? `测试超时（${Math.round(this.testTimeoutMs / 1000)}s）`
          : 'Codex 连通性测试失败',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private probeGeneration(id: string): number | undefined {
    try {
      const row = this.available(id);
      if (!row || row.hiddenIdentity) return;
      assertAccountAvailable(this.deps.store.accountDb, { family: 'codex', id });
      const owner = this.probeOwners.get(id);
      if (owner?.generation === row.generation && !owner.current()) return;
      return row.generation;
    } catch { return; } // 关库后的定时器不能再发起任务。
  }

  /** 重置状态独立计时，只比较实际可入库的白名单字段。 */
  private probeChange(id: string, generation: number, old: AccountObservation | undefined,
    status: ResetProbeStatus, now: number): AccountChange | undefined {
    const at = Math.max(now, (old?.resetProbeAt ?? -1) + 1);
    const resetProbe = mergeObservation('codex', undefined, { at, resetProbe: status }).resetProbe;
    if (!resetProbe || isDeepStrictEqual(old?.resetProbe, resetProbe)) return;
    return { op: 'observe', key: { family: 'codex', id }, generation, value: { at, resetProbe } };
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
    this.notify();
  }

  private probeTarget(id: string, start: boolean): { dir: string; generation: number } {
    const row = this.available(id);
    if (!row || row.hiddenIdentity) {
      if (!this.disposed && !this.deps.store.accountDb.get({ family: 'codex', id })) throw new HttpError(404, '账号不存在');
      throw new HttpError(409, '该账号暂不可用');
    }
    const dir = row.guest ? guestSessionRoot(row.guest) : id === DEFAULT_ID ? this.defaultHomeFn() : row.dir;
    assertAccountAvailable(this.deps.store.accountDb, { family: 'codex', id });
    if (!dir || !lstat(dir)?.isDirectory()) throw new HttpError(404, '账号不存在');
    if (row.guest ? row.api : this.taskAuth(dir)?.authMode === 'apiKey') throw new HttpError(400, '只有 Codex 订阅账号支持重置探测');
    const blocked = start && !this.isVmAccount(id) ? this.deps.hostBlocked?.(id) : undefined;
    if (blocked) throw new HttpError(409, blocked);
    if (start && !row.guest && !hasCodexAuthFile(dir)) throw new HttpError(400, '该账号还没有登录');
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
  private listReceipt(): CodexAccountList {
    let value: CodexAccountList | undefined;
    const read = () => value ??= this.list({ probe: false });
    return {
      get installed() { return read().installed; },
      get list() { return read().list; },
      get duplicates() { return read().duplicates; },
    };
  }

  setResetProbe(id: string, enabled: boolean): CodexAccountList {
    const { dir, generation } = this.probeTarget(id, enabled);
    const status = this.resetProbe.statusOf(id);
    try {
      if (readResetProbeEnabled(dir) !== enabled) writeResetProbeEnabled(dir, enabled);
    } catch { throw new HttpError(500, '无法保存重置探测开关'); }
    if (this.probeGeneration(id) !== generation) throw new HttpError(409, '该账号暂不可用');
    if (enabled && !this.quotaRunner) {
      this.pendingProbes.set(id, generation);
      return this.listReceipt();
    }
    this.pendingProbes.delete(id);
    if (status.enabled !== enabled || (enabled && status.state === 'idle')) {
      this.resetProbe.setEnabled(id, enabled);
    } else {
      this.observeResetProbe(id, generation);
    }
    return this.listReceipt();
  }

  runResetProbe(id: string): ResetProbeStatus {
    this.probeTarget(id, true);
    if (!this.isVmAccount(id) && !this.resolveFn()) throw new HttpError(503, '没有安装 Codex CLI');
    return this.resetProbe.runNow(id);
  }

  dispose(): void {
    this.disposed = true;
    this.pendingProbes.clear();
    this.rollback.clear();
    this.resetProbe.dispose();
    this.probeOwners.clear();
    if (this.login) {
      const job = this.login;
      job.abortReason = '服务已关闭';
      if (job.cancelTimer) {
        clearTimeout(job.cancelTimer);
        job.cancelTimer = null;
      }
      if (job.vm) this.terminateJobProc(job);
      if (job.proc) void this.finishLogin(job, null, '服务已关闭');
      if (!job.vm && job.proc) killProc(job.proc);
    }
  }
}

export { N as CODEX_RPC_NOTIFICATIONS };
