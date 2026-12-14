// 多账号：默认账号 = 基础配置目录（CLAUDE_CONFIG_DIR 或 ~/.claude）；添加的账号各有一个配置目录（~/.claude-accounts/<id>），
// 共享项链接到基础目录（links.ts），MCP 配置三方同步（mcp-sync.ts），私有的只有登录凭据与账号状态。
// 每个会话绑定一个账号（sessions[sid]，发送 / 换号时写入），进程按会话绑定的账号启动，多个账号同时运行；
// 「当前账号」（active）只决定新会话（含绑定失效的会话）用哪个账号，设置它不停任何进程、不打断任何会话。
// 列表只下发显示名 / 套餐 / 是否已登录，绝不下发邮箱、uuid、令牌。
// 账号有两种来源：claude.ai 登录（claude auth login），或 API 账号（API Key + 可选的自定义 Base URL，见 api-config.ts）。
import { proxyPending, waitProxyReady, assertProxyReady } from '../proxy/runtime.js';
import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AccountDedupeResult, AccountEntry, AccountKiroInfo, AccountLastTest, AccountList, AccountLogin, AccountModelMapInfo, AccountTestResult, ApiAuthType, ApiModelListing, ApiModelMap, ModelMapOptions, ResetProbeStatus, UsageInfo } from '@cosyee/shared';
import { nameFromOauth, planLabel, readClaudeJson, readClaudeJsonAsync } from '../account.js';
import { apiFlagEnv, claudeEnv, findClaude, removePrivateSettings, resolveClaude, spawnSpec, writePrivateSettings, watchProxyChild } from '../claude/bin.js';
import { fetchCliModels, type FetchedModels } from '../cliModels.js';
import { accountsRoot, baseClaudeHome, claudeJsonPath, pathKey, setActiveConfigDir } from '../paths.js';
import { LineSplitter, parseLine } from '../transcript.js';
import { fetchUsage } from '../usage.js';
import { ACCOUNT_ID_RE, HttpError, effectiveDefaultAccount, type StateStore, type StoredAccount } from '../workspaces.js';
import { type ApiConfig, type ApiGroupMaps, apiHost, apiInfo, effectiveApiTag, isLegacyKiro, normalizeApiKey, effectiveModels, normalizeApiTag, normalizeBaseUrl, normalizeModelMap, readApiConfig, readApiConfigAsync, readApiGroups, followsGroupModels, withEffectiveModels, writeApiConfig, writeApiGroups } from './api-config.js';
import { ensureLinks, removeLink, unlinkShared } from './links.js';
import { fetchModelList } from './model-list.js';
import type { ModelMapSource } from './model-map-source.js';
import { SNAPSHOT_FILE, syncMcp } from './mcp-sync.js';
import {
  ResetProbeScheduler,
  TEST_PROMPT,
  TEST_REPLY_MAX,
  TEST_TIMEOUT_MS,
  claudeUsageToSnapshot,
  pickClaudeTestModel,
  readResetProbeEnabled,
  toLastTest,
  writeResetProbeEnabled,
} from './reset-probe.js';
import {
  prepareSubagentSpace,
  removeSubagentSpace,
  syncSubagentToMain,
  writeFileAtomic,
  type SubagentSpaceOptions,
} from './subagent-space.js';

export const DEFAULT_ID = 'default';
const LABEL_MAX = 40;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_MAX = 16 * 1024;
/** 会话绑定账号的「文件层可用性」（目录在 + 已登录）缓存时长：会话列表每行都要解析一次账号，不能每次读凭据文件 */
const USABLE_TTL_MS = 2_000;

export interface AccountsDeps {
  store: StateStore;
  /** 正在执行的会话数；传 account 时只数该账号的 */
  running(account?: string): number;
  /** 该账号的 claude 进程数（含空闲的） */
  processes?(account: string): number;
  /** 停止 claude 进程（不传 match = 全部，并清空与账号相关的缓存） */
  stop(match?: (accountId: string | null) => boolean): Promise<void>;
  /** 强制中断指定账号正在执行的 Claude 委派任务（移除账号 force 时用） */
  stopDelegate?: (accountId: string) => void;
  /**
   * 账号有变化。reset：该账号的身份变了（重新登录 / 移除），重置它的账号信息与额度缓存；
   * notify：通知前端，reload = 整页刷新，refresh = 重新拉取账号与会话列表。
   */
  onChanged(e: { reset?: string; notify?: 'reload' | 'refresh' }): void;
  /** 测试替换：启动登录进程 */
  spawnLogin?: (env: NodeJS.ProcessEnv) => ChildProcess;
  /** Kiro 账号的服务与凭据状态（供 list() 下发 AccountKiroInfo） */
  kiroState?: (id: string, dir: string) => Pick<AccountKiroInfo, 'proxy' | 'error' | 'credential' | 'credentialReason' | 'kirocli' | 'kirocliReason'>;
  /** 移除 Kiro 账号前，把它在内置 kiro.rs 服务里的凭据 / Key / 分组一并删掉（失败只记日志，不阻止移除） */
  removeKiroAccount?: (id: string, dir: string) => Promise<void>;
  /** CodeBuddy 主代理账号绑定的 CodeBuddy 账号：显示名与是否已登录；账号不存在返回 null */
  codebuddyInfo?: (accountId: string) => { name: string; loggedIn: boolean } | null;
  /** CodeBuddy 主代理账号的 Base URL（http://127.0.0.1:<端口>/codebuddy） */
  codebuddyBaseUrl?: () => string;
  /** 测试替换：子代理配置空间的平台与钥匙串适配器 */
  subagentSpace?: SubagentSpaceOptions;
  /** 测试替换：解析 claude 可执行文件路径（未安装返回 null） */
  resolveClaude?: () => string | null;
  /** 测试替换：启动连通性测试进程 */
  spawnTest?: (command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string) => ChildProcess;
  /** 测试替换：读取订阅额度 */
  fetchUsage?: (dir?: string | null) => Promise<UsageInfo | null>;
  /** 测试替换：读取 CLI 模型列表 */
  fetchCliModels?: (dir?: string | null) => Promise<FetchedModels | null>;
  /** 测试替换：时间源 */
  now?: () => number;
  /** 测试替换：连通性测试超时 */
  testTimeoutMs?: number;
  /** 测试替换：重置探测调度定时器 */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface LocalInfo {
  name: string | null;
  plan: string | null;
  loggedIn: boolean;
  /** 订阅开始时间（毫秒）；读不到 / 非法值 / API 或未登录为 null */
  subscribedAt: number | null;
  /** 登录凭据失效时间（毫秒）；读不到 / 非法值 / API 或未登录为 null */
  loginExpiresAt: number | null;
  /** 只在服务端用于判重，绝不下发 */
  uuid: string | null;
  /** 邮箱 sha256 哈希，只在服务端用于 uuid 缺失时的兜底判重，绝不下发 */
  emailHash: string | null;
}

/** 重新登录前备份的原凭据，撞车时用于无损恢复 */
interface LoginBackup {
  credsPath: string;
  credsRaw: Buffer | null;
  claudeJsonPath: string;
  claudeJsonExisted: boolean;
  hadOauthAccount: boolean;
  prevOauthAccount: unknown;
}

interface LoginJob {
  state: AccountLogin;
  proc: ChildProcess | null;
  dir: string;
  /** 给已有账号重新登录时是它的 id；添加新账号时为 null */
  target: string | null;
  label: string;
  output: string;
  timer: NodeJS.Timeout | null;
  backup: LoginBackup | null;
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 邮箱转小写后做 sha256 哈希，仅在内存用于判重，不暴露原文 */
function hashEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase();
  if (!norm) return null;
  return crypto.createHash('sha256').update(norm).digest('hex');
}

/** 判断两个 Claude 本地账号是否为同一个真实账号：优先比对 accountUuid，任一方缺 uuid 时用邮箱哈希兜底 */
function sameClaudeIdentity(a: Pick<LocalInfo, 'uuid' | 'emailHash'>, b: Pick<LocalInfo, 'uuid' | 'emailHash'>): boolean {
  if (a.uuid && b.uuid) return a.uuid === b.uuid;
  if (a.emailHash && b.emailHash) return a.emailHash === b.emailHash;
  return false;
}

type DupKind = 'claude' | 'api' | 'kiro' | 'codebuddy';

/** Kiro 账号的身份：登录邮箱（小写）；旧格式或还没读到邮箱时为 null，不参与去重 */
function kiroIdentity(k: NonNullable<ApiConfig['kiro']>): string | null {
  const e = isLegacyKiro(k) ? null : k.email?.trim().toLowerCase();
  return e || null;
}

/** 重新登录前备份原目录的登录凭据（.credentials.json 原文 + .claude.json 的 oauthAccount） */
function captureLoginBackup(dir: string | null): LoginBackup {
  const realDir = dir ?? baseClaudeHome();
  const credsPath = path.join(realDir, '.credentials.json');
  let credsRaw: Buffer | null = null;
  try {
    credsRaw = fs.readFileSync(credsPath);
  } catch { /* 原来没有凭据文件 */ }
  const cJsonPath = claudeJsonPath(dir);
  const claudeJsonExisted = fs.existsSync(cJsonPath);
  const j = readClaudeJson(dir);
  const hadOauthAccount = !!(j && Object.prototype.hasOwnProperty.call(j, 'oauthAccount'));
  const prevOauthAccount = hadOauthAccount ? structuredClone(j!.oauthAccount) : undefined;
  return { credsPath, credsRaw, claudeJsonPath: cJsonPath, claudeJsonExisted, hadOauthAccount, prevOauthAccount };
}

/** 重新登录撞车后恢复原凭据：只还原 .credentials.json 与 .claude.json 的 oauthAccount，不破坏其它配置 */
function restoreLoginBackup(backup: LoginBackup): void {
  if (backup.credsRaw !== null) {
    writeFileAtomic(backup.credsPath, backup.credsRaw, 0o600);
  } else {
    try {
      fs.rmSync(backup.credsPath, { force: true });
    } catch { /* 忽略 */ }
  }
  const cur = readJson(backup.claudeJsonPath);
  if (backup.hadOauthAccount) {
    const next: Record<string, unknown> = cur ? { ...cur } : {};
    next.oauthAccount = backup.prevOauthAccount;
    writeFileAtomic(backup.claudeJsonPath, JSON.stringify(next, null, 2) + '\n');
  } else if (cur) {
    const next: Record<string, unknown> = { ...cur };
    delete next.oauthAccount;
    if (!backup.claudeJsonExisted && Object.keys(next).length === 0) {
      try {
        fs.rmSync(backup.claudeJsonPath, { force: true });
      } catch { /* 忽略 */ }
    } else {
      writeFileAtomic(backup.claudeJsonPath, JSON.stringify(next, null, 2) + '\n');
    }
  }
}

function parseIsoMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) && t > 0 ? t : null;
}

function parseEpochMs(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : null;
}

/** 读取 JSON 文件并区分「文件明确不存在」与「存在但读取/解析失败（瞬时改写/占用）」 */
function readJsonSafe(file: string): { kind: 'ok'; data: Record<string, unknown> } | { kind: 'missing' } | { kind: 'transient' } {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'transient' };
  }
  try {
    const j = JSON.parse(raw);
    if (j && typeof j === 'object' && !Array.isArray(j)) return { kind: 'ok', data: j as Record<string, unknown> };
    return { kind: 'transient' };
  } catch {
    return { kind: 'transient' };
  }
}

/**
 * 检查某个 Claude 账号目录（null = 默认账号）当前是否已登录（只读文件，不起进程不联网）：
 * - API / Kiro 账号：有有效 cosyee-api.json 即已登录；
 * - 订阅账号：.credentials.json 里有非空 claudeAiOauth.refreshToken 或 accessToken；macOS 凭据在钥匙串里，文件不存在时看 .claude.json 的 oauthAccount。
 * - 防抖动：凭据刷新瞬间文件可能被短暂截断或占用，读/解析失败时若有 prev 则沿用上次结果，不误判为未登录。
 */
export function checkClaudeLoggedIn(dir: string | null, prev?: boolean, platform: NodeJS.Platform = process.platform): boolean {
  const realDir = dir ?? baseClaudeHome();
  const apiFile = path.join(realDir, 'cosyee-api.json');
  const apiRead = readJsonSafe(apiFile);
  if (apiRead.kind === 'ok') {
    if (readApiConfig(dir)) return true;
  } else if (apiRead.kind === 'transient' && prev !== undefined) {
    return prev;
  }

  const credsFile = path.join(realDir, '.credentials.json');
  const credsRead = readJsonSafe(credsFile);
  if (credsRead.kind === 'ok') {
    const ai = credsRead.data.claudeAiOauth as Record<string, unknown> | undefined;
    const hasRefresh = typeof ai?.refreshToken === 'string' && ai.refreshToken.trim().length > 0;
    const hasAccess = typeof ai?.accessToken === 'string' && ai.accessToken.trim().length > 0;
    if (hasRefresh || hasAccess) return true;
  } else if (credsRead.kind === 'transient') {
    // 拿不准（凭据正被改写）时宁可当已登录：误判未登录会把子代理无故退回原生，真没登录派任务时自然会报错
    return prev ?? true;
  } else if (platform === 'darwin') {
    // .credentials.json 明确不存在：macOS 凭据在钥匙串，改看 .claude.json 的 oauthAccount
    const cjRead = readJsonSafe(claudeJsonPath(dir));
    if (cjRead.kind === 'transient') return prev ?? true;
    if (cjRead.kind === 'ok' && cjRead.data.oauthAccount && typeof cjRead.data.oauthAccount === 'object') return true;
  }
  return hasEnvAuth(realDir);
}

/** 不走凭据文件的登录方式：环境变量里的 API key / OAuth token / 第三方云，或共享 settings.json 的 env / apiKeyHelper */
const AUTH_ENV_KEYS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
];
function hasEnvAuth(realDir: string): boolean {
  const set = (env: Record<string, unknown> | undefined) => AUTH_ENV_KEYS.some((k) => {
    const v = env?.[k];
    return typeof v === 'string' && v.trim() !== '' && v.trim() !== '0';
  });
  if (set(process.env)) return true;
  for (const dir of new Set([realDir, baseClaudeHome()])) {
    const r = readJsonSafe(path.join(dir, 'settings.json'));
    if (r.kind !== 'ok') continue;
    if (typeof r.data.apiKeyHelper === 'string' && r.data.apiKeyHelper.trim()) return true;
    const env = r.data.env;
    if (env && typeof env === 'object' && !Array.isArray(env) && set(env as Record<string, unknown>)) return true;
  }
  return false;
}

async function readJsonAsync(file: string): Promise<Record<string, unknown> | null> {
  try {
    const j = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function buildLocalInfo(api: ApiConfig | null, j: Record<string, unknown> | null, creds: Record<string, unknown> | null): LocalInfo {
  if (api?.kiro) return { name: 'Kiro', plan: 'Kiro', loggedIn: true, subscribedAt: null, loginExpiresAt: null, uuid: null, emailHash: null };
  if (api?.codebuddy) return { name: 'CodeBuddy', plan: 'CodeBuddy', loggedIn: true, subscribedAt: null, loginExpiresAt: null, uuid: null, emailHash: null };
  if (api) return { name: apiHost(api.baseUrl), plan: 'API', loggedIn: true, subscribedAt: null, loginExpiresAt: null, uuid: null, emailHash: null };
  const oauth = j?.oauthAccount as Record<string, unknown> | undefined;
  const ai = creds?.claudeAiOauth as Record<string, unknown> | undefined;
  let loggedIn: boolean;
  if (creds) loggedIn = !!(ai && (typeof ai.refreshToken === 'string' || typeof ai.accessToken === 'string'));
  // macOS 的凭据在钥匙串里，读不到文件时以账号状态里有没有 oauthAccount 为准
  else loggedIn = process.platform === 'darwin' && !!oauth;
  const rawUuid = typeof oauth?.accountUuid === 'string' ? oauth.accountUuid.trim().toLowerCase() : '';
  const uuid = rawUuid || null;
  const emailHash = hashEmail(oauth?.emailAddress ?? oauth?.email);
  return {
    name: loggedIn || oauth ? nameFromOauth(oauth) : null,
    plan: loggedIn ? (planLabel(ai?.subscriptionType) ?? planLabel(oauth?.organizationType)) : null,
    loggedIn,
    subscribedAt: loggedIn ? parseIsoMs(oauth?.subscriptionCreatedAt) : null,
    loginExpiresAt: loggedIn ? parseEpochMs(ai?.refreshTokenExpiresAt) : null,
    uuid,
    emailHash,
  };
}

/** 本机默认账号的稳定身份标识（用于记录用户移除后的隐藏状态；token 刷新不会变） */
function claudeLocalIdentity(info: LocalInfo): string {
  if (info.uuid) return `uuid:${info.uuid}`;
  if (info.emailHash) return `email:${info.emailHash}`;
  if (info.name) return `name:${info.name}`;
  return 'local';
}

/** 某个配置目录（null = 默认账号）的本地登录信息：只读文件，不起进程。API / Kiro 账号有配置就算已登录 */
export function localInfo(dir: string | null): LocalInfo {
  const api = readApiConfig(dir);
  if (api) return buildLocalInfo(api, null, null);
  const j = readClaudeJson(dir);
  const credsFile = path.join(dir ?? baseClaudeHome(), '.credentials.json');
  const creds = readJson(credsFile);
  return buildLocalInfo(null, j, creds);
}

/** 异步读本地登录信息（不阻塞事件循环）；已读出 api 时可传入避免重复读文件 */
export async function localInfoAsync(dir: string | null, preloadedApi?: ApiConfig | null): Promise<LocalInfo> {
  const api = preloadedApi !== undefined ? preloadedApi : await readApiConfigAsync(dir);
  if (api) return buildLocalInfo(api, null, null);
  const credsFile = path.join(dir ?? baseClaudeHome(), '.credentials.json');
  const [j, creds] = await Promise.all([readClaudeJsonAsync(dir), readJsonAsync(credsFile)]);
  return buildLocalInfo(null, j, creds);
}

/** 去掉 ANSI / OSC 转义序列（CLI 的链接用 OSC 8 包着） */
export function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '');
}

/** 从登录命令的输出里找登录页地址 */
export function findLoginUrl(raw: string): string | null {
  const m = /https:\/\/[^\s"'<>\x07\x1b]+\/oauth\/authorize\?[^\s"'<>\x07\x1b]+/.exec(raw);
  if (!m) return null;
  try {
    const u = new URL(m[0]);
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function newId(): string {
  return crypto.randomBytes(5).toString('hex');
}

function cleanLabel(v: unknown): string {
  return typeof v === 'string' ? v.replace(/[\r\n\t]+/g, ' ').trim().slice(0, LABEL_MAX) : '';
}

function killTree(proc: ChildProcess): void {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  if (process.platform === 'win32' && proc.pid) {
    try {
      spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
      return;
    } catch { /* 退回 kill */ }
  }
  try {
    proc.kill();
  } catch { /* 已退出 */ }
}

function defaultSpawnLogin(env: NodeJS.ProcessEnv): ChildProcess {
  const spec = spawnSpec(resolveClaude(), ['auth', 'login', '--claudeai']);
  assertProxyReady();
  return spawn(spec.command, spec.args, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: spec.verbatim,
  });
}

export class Accounts {
  private login: LoginJob | null = null;
  /** 切换串行化 */
  private switching: Promise<void> = Promise.resolve();
  /** 最近一次子代理（claude）复制 / 同步登录态失败的原因；正常时为 null */
  private subagentClaudeError: string | null = null;
  private disposed = false;
  private readonly testing = new Map<string, Promise<AccountTestResult & { usage?: UsageInfo | null }>>();
  private readonly lastTests = new Map<string, AccountLastTest>();
  private readonly usageCache = new Map<string, UsageInfo>();
  private readonly activeTests = new Set<ChildProcess>();
  private readonly now: () => number;
  private readonly resolveClaudeFn: () => string | null;
  private readonly fetchUsageFn: (dir?: string | null) => Promise<UsageInfo | null>;
  private readonly fetchCliModelsFn: (dir?: string | null) => Promise<FetchedModels | null>;
  private readonly testTimeoutMs: number;
  private readonly resetProbe: ResetProbeScheduler<AccountTestResult & { usage?: UsageInfo | null }>;

  constructor(private readonly deps: AccountsDeps) {
    this.now = deps.now ?? Date.now;
    this.resolveClaudeFn = deps.resolveClaude ?? (() => findClaude());
    this.fetchUsageFn = deps.fetchUsage ?? fetchUsage;
    this.fetchCliModelsFn = deps.fetchCliModels ?? fetchCliModels;
    this.testTimeoutMs = deps.testTimeoutMs ?? TEST_TIMEOUT_MS;
    this.resetProbe = new ResetProbeScheduler<AccountTestResult & { usage?: UsageInfo | null }>({
      testAccount: (id) => this.runTestAccount(id, false),
      readWindow: async (id) => {
        const dir = this.dirFor(id);
        if (dir === undefined || readApiConfig(dir)) return null;
        const u = await this.fetchUsageFn(dir);
        if (u) this.usageCache.set(id, u);
        return claudeUsageToSnapshot(u, this.now());
      },
      getCachedWindow: (id) => claudeUsageToSnapshot(this.usageCache.get(id), this.now()),
      extractWindow: (res, at) => claudeUsageToSnapshot(res.usage, at),
      backend: 'claude',
      defaultWindow: '5h',
      onChanged: () => {
        if (!this.disposed) this.deps.onChanged({ notify: 'refresh' });
      },
      now: this.now,
      setTimer: deps.setTimer,
      clearTimer: deps.clearTimer,
    });
  }

  private get s() {
    return this.deps.store.state.accounts;
  }

  private find(id: string): StoredAccount | undefined {
    return this.s.list.find((a) => a.id === id);
  }

  /** 本机默认账号是否被用户显式隐藏（当前本机身份与 hiddenLocalAccounts 一致） */
  private isDefaultHidden(info: LocalInfo = localInfo(null)): boolean {
    const hidden = this.deps.store.getHiddenLocalAccount('claude');
    if (!hidden) return false;
    return claudeLocalIdentity(info) === hidden;
  }

  /** 本机默认账号是否应在列表与解析中可见：必须本机已登录且未被用户移除（换了另一个本机登录身份时自动失效） */
  isDefaultVisible(info: LocalInfo = localInfo(null)): boolean {
    if (!info.loggedIn) return false;
    return !this.isDefaultHidden(info);
  }

  private isStoredLoggedIn(a: StoredAccount): boolean {
    const api = readApiConfig(a.dir);
    if (api?.codebuddy) return this.deps.codebuddyInfo?.(api.codebuddy.accountId)?.loggedIn === true;
    return localInfo(a.dir).loggedIn;
  }

  /** 第一个已登录且未停用的可用账号（用于 default 不可见或移除当前账号时的回落） */
  private firstUsableAccount(
    excludeId?: string,
    opts?: { subscriptionOnly?: boolean },
  ): { id: string; dir: string | null } | null {
    if (excludeId !== DEFAULT_ID && this.isDefaultVisible() && !this.deps.store.isAccountDisabled('claude', DEFAULT_ID)) {
      return { id: DEFAULT_ID, dir: null };
    }
    for (const a of this.s.list) {
      if (a.id === excludeId) continue;
      if (this.deps.store.isAccountDisabled('claude', a.id)) continue;
      if (!fs.existsSync(a.dir)) continue;
      if (opts?.subscriptionOnly && readApiConfig(a.dir)) continue;
      if (!this.isStoredLoggedIn(a)) continue;
      return { id: a.id, dir: a.dir };
    }
    return null;
  }

  /** 指定账号正在执行的会话 + 委派任务数 */
  runningCount(id: string): number {
    return this.deps.running(id);
  }

  /** 移除指定账号后，若它是新会话默认账号，将会回落到的下一个可用账号 id（没有为 null） */
  nextDefaultAfterRemoving(id: string): string | null {
    return this.firstUsableAccount(id)?.id ?? null;
  }

  /** 账号 id → 配置目录（默认账号为 null）；不存在抛 404 */
  private dirOf(id: string): string | null {
    if (id === DEFAULT_ID) {
      if (!this.isDefaultVisible()) throw new HttpError(404, '账号不存在');
      return null;
    }
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    return a.dir;
  }

  /** 当前账号的配置目录（默认账号为 null）；default 不可见时回落到第一个可用账号，都没有时仍回 null */
  activeDir(): string | null {
    const id = this.s.active;
    if (id) {
      const a = this.find(id);
      if (a) return a.dir;
    }
    if (this.isDefaultVisible()) return null;
    return this.firstUsableAccount()?.dir ?? null;
  }

  activeId(): string {
    const id = this.s.active;
    if (id && this.find(id)) return id;
    if (this.isDefaultVisible()) return DEFAULT_ID;
    return this.firstUsableAccount()?.id ?? DEFAULT_ID;
  }

  /** Claude 委派子代理当前选用的默认账号 id（账号不在时回落到第一个可用账号，都没有时退回 'default'） */
  subagentClaudeId(): string {
    const id = this.deps.store.state.delegateDefaultAccounts.claude;
    if (id && this.has(id)) return id;
    if (this.isDefaultVisible()) return DEFAULT_ID;
    return this.firstUsableAccount(undefined, { subscriptionOnly: true })?.id ?? this.firstUsableAccount()?.id ?? DEFAULT_ID;
  }

  private loginCache = new Map<string, { loggedIn: boolean; at: number }>();

  /** 标记登录状态缓存过期（保留上次值作为瞬时读取失败时的防抖兜底） */
  invalidateLoginCache(id?: string): void {
    if (id !== undefined) {
      const c = this.loginCache.get(id);
      if (c) c.at = 0;
      this.usableCache.delete(id);
    } else {
      for (const c of this.loginCache.values()) c.at = 0;
      this.usableCache.clear();
    }
  }

  /** 当前选中的 Claude 子代理账号是否已登录（带 2s 内存缓存与防抖动） */
  subagentClaudeLoggedIn(ttlMs = 2000): boolean {
    return this.claudeLoggedIn(this.subagentClaudeId(), ttlMs) === true;
  }

  /** 指定账号是否已登录（带 2s 内存缓存与防抖动）；账号不存在返回 null。委派路线按账号检查用 */
  claudeLoggedIn(id: string, ttlMs = 2000): boolean | null {
    if (!this.has(id)) return null;
    const dir = this.dirFor(id);
    if (dir === undefined) return null;
    const now = Date.now();
    const cached = this.loginCache.get(id);
    if (cached && now - cached.at < ttlMs) return cached.loggedIn;
    const loggedIn = checkClaudeLoggedIn(dir, cached?.loggedIn);
    this.loginCache.set(id, { loggedIn, at: now });
    return loggedIn;
  }

  /** 指定账号的主代理空间是否正在进行重新登录（登录期间不得往主空间回写凭据） */
  isLoggingIn(accountId: string): boolean {
    return !!(this.login && this.busy() && this.login.target === accountId);
  }

  /** 账号是否存在（可见的默认账号或列表里的） */
  has(id: string): boolean {
    if (id === DEFAULT_ID) return this.isDefaultVisible();
    return !!this.find(id);
  }

  /** 账号的配置目录（默认账号为 null）；不存在返回 undefined */
  dirFor(id: string): string | null | undefined {
    if (id === DEFAULT_ID) return this.isDefaultVisible() ? null : undefined;
    return this.find(id)?.dir;
  }

  /** 校验目标账号是否存在、目录在、已登录（供单会话切换与 pin 解析共用） */
  validateTarget(id: string): { ok: true; dir: string | null } | { ok: false; code: 400 | 404 | 410; error: string } {
    const dir = this.dirFor(id);
    if (dir === undefined) return { ok: false, code: 404, error: '账号不存在' };
    if (dir && !fs.existsSync(dir)) return { ok: false, code: 410, error: '账号的配置目录不存在了，请移除后重新添加' };
    if (this.deps.store.isAccountDisabled('claude', id)) return { ok: false, code: 400, error: '该账号已停用' };
    if (!localInfo(dir).loggedIn) return { ok: false, code: 400, error: '该账号还没有登录' };
    return { ok: true, dir };
  }

  /**
   * 会话该用哪个账号：会话绑定的账号（存在、目录在、未停用、已登录则用之）；否则回落到全局默认账号 active（新会话默认账号）。
   * 停用每次实时查；目录 / 登录态要读文件，短时缓存（会话列表每行都会来解析一次）。
   */
  resolve(sessionId: string): { id: string; dir: string | null } {
    const bound = this.s.sessions[sessionId];
    if (bound && !this.deps.store.isAccountDisabled('claude', bound)) {
      const dir = this.dirFor(bound);
      if (dir !== undefined && this.fileUsable(bound, dir)) return { id: bound, dir };
    }
    return { id: this.activeId(), dir: this.activeDir() };
  }

  private usableCache = new Map<string, { ok: boolean; at: number }>();

  /** 目录在 + 已登录（短时缓存） */
  private fileUsable(id: string, dir: string | null): boolean {
    const now = Date.now();
    const c = this.usableCache.get(id);
    if (c && now - c.at < USABLE_TTL_MS) return c.ok;
    const ok = !(dir && !fs.existsSync(dir)) && localInfo(dir).loggedIn;
    this.usableCache.set(id, { ok, at: now });
    return ok;
  }

  /** 会话绑定的账号（不存在了返回 null） */
  boundAccount(sessionId: string): string | null {
    const id = this.s.sessions[sessionId];
    return id && this.has(id) ? id : null;
  }

  /** 会话摘要展示用：会话有绑定且绑定的账号已不存在（含被隐藏的 default）时 missing=true 且保留原绑定 id */
  sessionAccountState(sessionId: string): { id: string; missing: boolean } {
    const bound = this.s.sessions[sessionId];
    if (bound && !this.has(bound)) return { id: bound, missing: true };
    return { id: this.resolve(sessionId).id, missing: false };
  }

  /** 把会话绑定到账号：发送时记下实际用的账号，草稿选号 / 换号 / 计划交接也用它（账号不存在忽略） */
  bind(sessionId: string, accountId: string): void {
    if (this.s.sessions[sessionId] === accountId || !this.has(accountId)) return;
    this.s.sessions[sessionId] = accountId;
    this.deps.store.save();
  }

  /** 去掉会话绑定（草稿清掉账号选择时用）：之后会话跟随新会话默认账号 */
  unbind(sessionId: string): void {
    if (!(sessionId in this.s.sessions)) return;
    delete this.s.sessions[sessionId];
    this.deps.store.save();
  }

  private names: { at: number; map: Map<string, string> } | null = null;
  private readonly modelMapSources: ModelMapSource[] = [];

  /** 会话列表里显示的账号名：备注名优先（同一个人的几个账号显示名往往一样），其次显示名；缓存几秒 */
  displayName(id: string): string | null {
    if (!this.names || Date.now() - this.names.at > 5000) {
      const map = new Map<string, string>();
      map.set(DEFAULT_ID, localInfo(null).name ?? 'Claude 账号');
      for (const a of this.s.list) map.set(a.id, a.label || localInfo(a.dir).name || '未登录账号');
      this.names = { at: Date.now(), map };
    }
    return this.names.map.get(id) ?? null;
  }

  /** 服务启动时调用：恢复上次的当前账号（目录没了或 default 不可见时回落可用账号），补链接并同步 MCP */
  init(): void {
    let dirty = false;
    if (this.s.active) {
      const a = this.find(this.s.active);
      if (!a || !fs.existsSync(a.dir)) {
        this.s.active = null;
        dirty = true;
      }
    }
    if (!this.s.active && !this.isDefaultVisible()) {
      const fb = this.firstUsableAccount();
      if (fb && fb.id !== DEFAULT_ID) {
        this.s.active = fb.id;
        dirty = true;
      }
    }
    const dir = this.activeDir();
    for (const g of ['claude', 'api', 'kiro', 'kirocli'] as const) {
      const subId = this.deps.store.state.delegateDefaultAccounts[g];
      if (!subId || subId === DEFAULT_ID) continue;
      const subMainDir = this.dirFor(subId);
      if (!subMainDir || !fs.existsSync(subMainDir)) {
        delete this.deps.store.state.delegateDefaultAccounts[g];
        dirty = true;
      }
    }
    if (dirty) this.deps.store.save();
    setActiveConfigDir(dir);
    // 启动时所有账号都还没有进程：逐个补链接并同步 MCP（不只当前账号，并行运行的账号早就可能与主文件漂移）
    const initIds = [...(this.isDefaultVisible() ? [DEFAULT_ID] : []), ...this.s.list.map((a) => a.id)];
    for (const id of initIds) {
      const d = this.dirFor(id);
      if (d === undefined) continue;
      if (d && !fs.existsSync(d)) continue; // 目录没了的账号别在 prepare 里把它重建出来
      if ((this.deps.processes?.(id) ?? 0) === 0) this.prepare(id);
      // 恢复 Claude 订阅账号的重置探测开关
      if (!readApiConfig(d)) {
        const probeDir = d ?? baseClaudeHome();
        if (readResetProbeEnabled(probeDir) && localInfo(d).loggedIn) {
          this.resetProbe.setEnabled(id, true);
        }
      }
    }
  }

  /**
   * 账号没有 claude 进程时调用（启动它的第一个会话进程前）：先尝试把子代理空间刷新后的凭据回写到主空间，
   * 再补链接（有的程序会把链接换成真实文件）并同步 MCP 配置。任何错误都吞掉，不影响启动会话。
   */
  prepare(accountId: string): void {
    this.syncSubagentBack(accountId, { silent: true });
    const dir = this.dirFor(accountId);
    if (!dir) return;
    try {
      ensureLinks(baseClaudeHome(), dir);
    } catch { /* 下次再补 */ }
    this.sync(dir);
  }

  /**
   * 启动 Claude 委派子代理进程前准备其独立配置空间：建共享链接、同步 .claude.json 必要字段与主→子凭据。
   * 账号不存在返回 null；同步失败时记录 claudeError 并抛错。
   */
  prepareSubagent(accountId: string): { id: string; dir: string; mainDir: string | null } | null {
    const mainDir = accountId === DEFAULT_ID
      ? (this.isDefaultHidden() ? undefined : null)
      : this.dirFor(accountId);
    if (mainDir === undefined) return null;
    try {
      if (mainDir !== null && !fs.existsSync(mainDir)) {
        throw new Error('账号的配置目录不存在了，请移除后重新添加');
      }
      // 主空间凭据可能刚被 CLI 刷新失败清空，而有效令牌在子空间：先回写恢复，再主→子同步
      this.syncSubagentBack(accountId, { silent: true });
      const dir = prepareSubagentSpace(accountId, mainDir, this.deps.subagentSpace);
      if (accountId === this.subagentClaudeId() && this.subagentClaudeError !== null) {
        this.subagentClaudeError = null;
        this.deps.onChanged({ notify: 'refresh' });
      }
      return { id: accountId, dir, mainDir };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (accountId === this.subagentClaudeId() && this.subagentClaudeError !== msg) {
        this.subagentClaudeError = msg;
        this.deps.onChanged({ notify: 'refresh' });
      }
      throw e;
    }
  }

  /**
   * 子代理空间 → 主代理空间回写凭据（较新者胜）。
   * 主代理空间正在登录时跳过；silent=true（主代理启动前）失败静默不阻断，silent=false（子代理退出后）记录 claudeError。
   */
  syncSubagentBack(accountId: string, opts?: { silent?: boolean }): boolean {
    const mainDir = this.dirFor(accountId);
    if (mainDir === undefined) return false;
    if (this.isLoggingIn(accountId)) return false;
    try {
      const wrote = syncSubagentToMain(accountId, mainDir, this.deps.subagentSpace);
      if (!opts?.silent && accountId === this.subagentClaudeId() && this.subagentClaudeError !== null) {
        this.subagentClaudeError = null;
        this.deps.onChanged({ notify: 'refresh' });
      }
      return wrote;
    } catch (e) {
      if (!opts?.silent) {
        const msg = e instanceof Error ? e.message : String(e);
        if (accountId === this.subagentClaudeId() && this.subagentClaudeError !== msg) {
          this.subagentClaudeError = msg;
          this.deps.onChanged({ notify: 'refresh' });
        }
      }
      return false;
    }
  }

  /** 设置 Claude 委派子代理使用的默认账号（旧接口兼容；只影响新的委派，与主代理模式和当前账号无关） */
  setSubagentClaude(id: string): AccountList {
    const dir = this.dirOf(id);
    if (this.deps.store.isAccountDisabled('claude', id)) throw new HttpError(400, '账号已停用');
    if (dir && !fs.existsSync(dir)) throw new HttpError(410, '账号的配置目录不存在了，请移除后重新添加');
    if (!localInfo(dir).loggedIn) throw new HttpError(400, '该账号还没有登录');
    this.deps.store.state.delegateDefaultAccounts.claude = id;
    this.subagentClaudeError = null;
    this.deps.store.save();
    this.deps.onChanged({ notify: 'refresh' });
    return this.list();
  }

  /**
   * 同步会写主文件：默认账号有进程在跑时跳过（避免与它的 CLI 写入冲突），记入 pendingSync，
   * 等默认账号进程数归零时由 onProcessesIdle 补做。
   */
  private sync(dir: string): void {
    if ((this.deps.processes?.(DEFAULT_ID) ?? 0) > 0) {
      this.pendingSync.add(dir);
      return;
    }
    this.pendingSync.delete(dir);
    try {
      syncMcp(claudeJsonPath(null), claudeJsonPath(dir), path.join(dir, SNAPSHOT_FILE));
    } catch { /* 下次再同步 */ }
  }

  /** 因默认账号有进程而推迟的 MCP 同步（配置目录） */
  private readonly pendingSync = new Set<string>();

  /**
   * 某个账号的 claude 进程数归零（runner 退出 / 空闲回收）时调用：
   * 默认账号归零 → 补做被推迟的同步；其它账号归零 → 把它运行期间改过的 MCP 配置同步回主文件。
   * 任何错误都吞掉。
   */
  onProcessesIdle(accountId: string): void {
    if ((this.deps.processes?.(accountId) ?? 0) > 0) return;
    if (accountId === DEFAULT_ID) {
      for (const dir of [...this.pendingSync]) this.sync(dir);
      return;
    }
    const a = this.find(accountId);
    if (a && fs.existsSync(a.dir)) this.sync(a.dir);
  }

  /** 把所有账号按真实身份分为「列表保留项」与「去重隐藏项」；优先级 当前账号 > 默认账号 > 最早添加 */
  private partition(): { kept: AccountEntry[]; hiddenIds: string[]; byKind: Partial<Record<DupKind, number>> } {
    const def = localInfo(null);
    const groups = readApiGroups();
    const items = this.s.list.map((a) => {
      const api = withEffectiveModels(readApiConfig(a.dir), groups);
      const info = api ? buildLocalInfo(api, null, null) : localInfo(a.dir);
      return { a, info, api };
    });
    return this.partitionRows(def, items);
  }

  private async partitionAsync(): Promise<{ kept: AccountEntry[]; hiddenIds: string[]; byKind: Partial<Record<DupKind, number>> }> {
    const groups = readApiGroups();
    const [def, items] = await Promise.all([
      localInfoAsync(null),
      Promise.all(
        this.s.list.map(async (a) => {
          const api = withEffectiveModels(await readApiConfigAsync(a.dir), groups);
          const info = await localInfoAsync(a.dir, api);
          return { a, info, api };
        }),
      ),
    ]);
    return this.partitionRows(def, items);
  }

  private partitionRows(
    def: LocalInfo,
    items: Array<{ a: StoredAccount; info: LocalInfo; api: ApiConfig | null }>,
  ): { kept: AccountEntry[]; hiddenIds: string[]; byKind: Partial<Record<DupKind, number>> } {
    const active = this.activeId();
    const groups = readApiGroups();
    type Row = {
      idx: number;
      createdAt: number;
      entry: AccountEntry;
      info: LocalInfo;
      kind: DupKind;
      /** API 账号：baseUrl + Key；Kiro 账号：登录邮箱（小写）；订阅账号为 null，用 info 比对 */
      key: string | null;
    };
    const timeFields = (info: LocalInfo): Pick<AccountEntry, 'subscribedAt' | 'loginExpiresAt'> => ({
      ...(info.subscribedAt !== null ? { subscribedAt: info.subscribedAt } : {}),
      ...(info.loginExpiresAt !== null ? { loginExpiresAt: info.loginExpiresAt } : {}),
    });
    const rows: Row[] = [];
    if (this.isDefaultVisible(def)) {
      rows.push({
        idx: 0,
        createdAt: -1,
        entry: { id: DEFAULT_ID, label: '', name: def.name, plan: def.plan, loggedIn: def.loggedIn, active: active === DEFAULT_ID, isDefault: true, ...timeFields(def) },
        info: def,
        kind: 'claude',
        key: null,
      });
    }
    for (let k = 0; k < items.length; k++) {
      const { a, info: i, api } = items[k]!;
      const e: AccountEntry = {
        id: a.id,
        label: a.label,
        name: i.name,
        plan: i.plan,
        loggedIn: i.loggedIn,
        active: active === a.id,
        isDefault: false,
        ...(api ? {} : timeFields(i)),
      };
      if (api) {
        const tag = effectiveApiTag(api);
        if (tag) e.apiTag = tag;
      }
      // Kiro 账号不下发 api，改下发 kiro；普通 API 账号标题用备注名或主机名
      if (api?.kiro) {
        const ps = this.deps.kiroState?.(a.id, a.dir) ?? { proxy: 'stopped' as const, error: null, credential: 'unknown' as const };
        const email = isLegacyKiro(api.kiro) ? null : api.kiro.email ?? null;
        Object.assign(e, {
          name: a.label || email || 'Kiro',
          plan: 'Kiro',
          kiro: {
            method: api.kiro.method,
            proxy: ps.proxy,
            error: ps.error,
            credential: ps.credential,
            ...(ps.credentialReason ? { credentialReason: ps.credentialReason } : {}),
            ...(ps.kirocli !== undefined ? { kirocli: ps.kirocli, kirocliReason: ps.kirocliReason ?? null } : {}),
            email,
            ...(api.models ? { models: api.models } : {}),
            ...(api.modelsCustom ? { modelsCustom: true } : {}),
          },
          ...this.modelMapInfo(api, groups),
        });
      } else if (api?.codebuddy) {
        // 带上 api（不含密钥），让委派分组、计费等按 API 账号处理；codebuddy 字段供界面区分、禁止编辑
        const cb = this.deps.codebuddyInfo?.(api.codebuddy.accountId) ?? null;
        Object.assign(e, {
          name: a.label || `CodeBuddy · ${cb?.name ?? api.codebuddy.accountId}`,
          plan: 'CodeBuddy',
          loggedIn: cb?.loggedIn ?? false,
          api: { ...apiInfo(api), keyHint: '' },
          codebuddy: { accountId: api.codebuddy.accountId, loggedIn: cb?.loggedIn ?? false },
          ...this.modelMapInfo(api, groups),
        });
      } else if (api) {
        Object.assign(e, { name: a.label || i.name, api: { ...apiInfo(api), ...(followsGroupModels(api, groups) ? { followsGroup: true } : {}) } });
      }
      rows.push({
        idx: k + 1,
        createdAt: a.createdAt,
        entry: e,
        info: i,
        kind: api?.kiro ? 'kiro' : api?.codebuddy ? 'codebuddy' : api ? 'api' : 'claude',
        key: api?.kiro ? kiroIdentity(api.kiro) : api?.codebuddy ? api.codebuddy.accountId : api ? `${api.baseUrl}\0${api.apiKey}` : null,
      });
    }

    // 历史重复条目去重显示（不静默删目录）：优先级 当前账号 > 默认账号 > 最早添加
    const rank = (r: Row): number => (r.entry.active ? 0 : r.entry.isDefault ? 1 : 2);
    const ordered = [...rows].sort((a, b) => rank(a) - rank(b) || a.createdAt - b.createdAt || a.idx - b.idx);
    const kept: Row[] = [];
    const hiddenIds: string[] = [];
    const byKind: Partial<Record<DupKind, number>> = {};
    for (const r of ordered) {
      const dup = kept.some((k) => {
        if (r.kind !== k.kind) return false;
        if (r.kind === 'claude') return sameClaudeIdentity(r.info, k.info);
        return r.key !== null && r.key === k.key;
      });
      if (dup) {
        hiddenIds.push(r.entry.id);
        byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
      } else kept.push(r);
    }
    kept.sort((a, b) => a.idx - b.idx);
    return { kept: kept.map((r) => r.entry), hiddenIds, byKind };
  }

  /** 已有的 Kiro 账号里有没有这个登录邮箱（except 是自己，重新登录时排除） */
  kiroEmailTaken(email: string, except?: string): boolean {
    const want = email.trim().toLowerCase();
    if (!want) return false;
    return this.s.list.some((a) => {
      if (a.id === except) return false;
      const k = readApiConfig(a.dir)?.kiro;
      return !!k && kiroIdentity(k) === want;
    });
  }

  private formatList({ kept, hiddenIds, byKind }: { kept: AccountEntry[]; hiddenIds: string[]; byKind: Partial<Record<DupKind, number>> }): AccountList {
    for (const e of kept) if (this.deps.store.isAccountDisabled('claude', e.id)) e.disabled = true;
    for (const e of kept) e.showInQuota = this.deps.store.isShownInQuota('claude', e.id);
    for (const e of kept) {
      const mr = this.deps.store.getAccountMaxRunsOverride('claude', e.id);
      if (mr !== undefined) e.maxRuns = mr;
    }
    const defs = this.deps.store.state.delegateDefaultAccounts;
    const claudeDef = effectiveDefaultAccount(
      defs.claude,
      kept.filter((e) => !e.api && !e.kiro),
    );
    const apiDef = effectiveDefaultAccount(
      defs.api,
      kept.filter((e) => !!e.api),
    );
    const kiroItems = kept.filter((e) => !!e.kiro);
    const kiroDef = effectiveDefaultAccount(defs.kiro, kiroItems);
    const groups = readApiGroups();
    const kirocliDef = effectiveDefaultAccount(
      defs.kirocli,
      kiroItems.map((e) => ({ id: e.id, loggedIn: e.kiro?.kirocli !== false && e.loggedIn, disabled: e.disabled })),
    );
    for (const e of kept) {
      if (e.kiro) {
        if (e.id === kiroDef) e.delegateDefault = true;
        if (e.id === kirocliDef) e.kiro.kirocliDelegateDefault = true;
      } else if (e.api) {
        if (e.id === apiDef) e.delegateDefault = true;
      } else {
        if (e.id === claudeDef) e.delegateDefault = true;
        if (e.loggedIn) e.resetProbe = this.resetProbe.statusOf(e.id);
      }
      const lt = this.lastTests.get(e.id);
      if (lt) e.lastTest = { ...lt };
    }
    return {
      list: kept,
      login: this.login ? { ...this.login.state } : null,
      ...(hiddenIds.length > 0 ? { duplicates: hiddenIds.length, duplicateKinds: byKind } : {}),
      ...(Object.keys(groups).length ? { apiGroups: groups } : {}),
      subagent: {
        claude: this.subagentClaudeId(),
        ...(this.subagentClaudeError ? { claudeError: this.subagentClaudeError } : {}),
      },
    };
  }

  list(): AccountList {
    return this.formatList(this.partition());
  }

  /** 异步版 list（GET /api/accounts 使用，避免同步逐账号读文件阻塞事件循环） */
  async listAsync(): Promise<AccountList> {
    return this.formatList(await this.partitionAsync());
  }

  /** 串行执行切换类操作 */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.switching.then(fn);
    this.switching = run.then(() => {}, () => {});
    return run;
  }

  /**
   * 设置新会话默认账号（active）：新会话与绑定失效的会话用它。不停任何进程、不打断任何会话、不整页刷新，
   * 只写 active、更新当前配置目录并通知前端重新拉取账号列表。已经是默认账号时什么都不做。
   */
  setDefaultAccount(id: string): void {
    const dir = this.dirOf(id);
    if (id === this.activeId()) return;
    if (this.deps.store.isAccountDisabled('claude', id)) throw new HttpError(400, '该账号已停用，先启用再使用');
    if (dir && !fs.existsSync(dir)) throw new HttpError(410, '账号的配置目录不存在了，请移除后重新添加');
    if (!localInfo(dir).loggedIn) throw new HttpError(400, '该账号还没有登录');
    this.s.active = id === DEFAULT_ID ? null : id;
    this.deps.store.save();
    setActiveConfigDir(dir);
    this.deps.onChanged({ notify: 'refresh' });
  }

  setLabel(id: string, label: unknown): void {
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    a.label = cleanLabel(label);
    this.deps.store.save();
    this.names = null;
  }

  /** 是否 API 账号（含 Kiro 账号：没有 Claude 订阅额度，也不需要 claude.ai 登录） */
  isApi(id: string): boolean {
    return !!readApiConfig(this.dirFor(id));
  }

  /** 是否 Kiro 账号 */
  isKiro(id: string): boolean {
    return !!readApiConfig(this.dirFor(id))?.kiro;
  }

  /** API 接入账号（普通 API / Kiro / CodeBuddy 主账号）的生效类型标签；不是 API 账号或无类型返回 null */
  apiTagOf(id: string): string | null {
    const cfg = readApiConfig(this.dirFor(id));
    return cfg ? effectiveApiTag(cfg) : null;
  }

  /**
   * 只改类型标签（Kiro / CodeBuddy 主账号的 baseUrl 与 Key 由 Cosyee 托管，不能走 saveApi）。
   * 不动凭据，所以不要求账号空闲、也不停进程。tag 空 = 清空类型（不再按来源推断）。
   */
  setApiTag(id: string, tag: unknown): void {
    if (id === DEFAULT_ID) throw new HttpError(400, '默认账号不是 API 账号');
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    const t = normalizeApiTag(tag);
    if (t === null) throw new HttpError(400, '类型不合法：只能用小写字母、数字、- 和 _，最多 16 个字符');
    const cfg = readApiConfig(a.dir);
    if (!cfg) throw new HttpError(400, '该账号不是 API 账号');
    // 类型变了会换掉生效的组映射：该账号有执行中的会话就拒绝，空闲的进程停掉让新映射生效
    const next: ApiConfig = { ...cfg, tag: t };
    const changed = JSON.stringify(effectiveModels(cfg) ?? null) !== JSON.stringify(effectiveModels(next) ?? null);
    if (changed) {
      const running = this.deps.running(id);
      if (running > 0) throw new HttpError(409, `该账号有 ${running} 个会话正在执行，请等它们结束后再修改类型`);
    }
    writeApiConfig(a.dir, next);
    this.deps.store.save();
    if (changed && (this.deps.processes?.(id) ?? 0) > 0) void this.deps.stop((x) => x === id);
    this.deps.onChanged({ reset: id, notify: 'refresh' });
  }

  /** 某个类型下的 API 接入账号（含停用的）：id、目录与配置 */
  private apiGroupMembers(tag: string): Array<{ id: string; dir: string; cfg: ApiConfig }> {
    const out: Array<{ id: string; dir: string; cfg: ApiConfig }> = [];
    for (const a of this.s.list) {
      const cfg = readApiConfig(a.dir);
      if (cfg && effectiveApiTag(cfg) === tag) out.push({ id: a.id, dir: a.dir, cfg });
    }
    return out;
  }

  /** 组映射编辑用：当前组映射、成员数、可选模型（成员各自来源 / 服务商的模型列表合并，拉不到的忽略） */
  async apiGroupModelMap(tagRaw: unknown): Promise<{ tag: string; models: ApiModelMap | null; members: number; options: string[] }> {
    const tag = normalizeApiTag(tagRaw);
    if (!tag) throw new HttpError(400, '类型不合法');
    const members = this.apiGroupMembers(tag);
    const options = new Set<string>();
    await Promise.all(members.map(async (m) => {
      try {
        const src = this.modelMapSourceOf(m.cfg);
        const list = src ? await src.list(m.id) : (await this.modelList({ id: m.id, baseUrl: m.cfg.baseUrl })).models;
        for (const x of list) options.add(x);
      } catch { /* 拉不到就少一些候选 */ }
    }));
    return { tag, models: readApiGroups()[tag]?.models ?? null, members: members.length, options: [...options] };
  }

  /**
   * 设置 / 清除类型组的共享模型映射（models = null 清除）。写在账号根目录下的组映射文件，不改任何账号的配置文件。
   * 受影响的账号 = 组内没有单独配置映射的账号；它们有执行中的会话就拒绝，空闲的进程停掉让新映射生效。
   */
  saveApiGroupModelMap(tagRaw: unknown, models: unknown): Promise<void> {
    return this.serial(async () => {
      const tag = normalizeApiTag(tagRaw);
      if (!tag) throw new HttpError(400, '类型不合法');
      const map = models === null ? null : normalizeModelMap(models);
      if (models !== null && !map) throw new HttpError(400, '模型映射是空的；要清除组映射请用「清除分组映射」');
      const affected = this.apiGroupMembers(tag).filter((m) => !(m.cfg.modelsCustom && m.cfg.models));
      for (const m of affected) {
        const running = this.deps.running(m.id);
        if (running > 0) throw new HttpError(409, `组内有账号正在执行会话（${running} 个），请等它们结束后再修改分组映射`);
      }
      const groups = readApiGroups();
      if (map) groups[tag] = { models: map };
      else delete groups[tag];
      writeApiGroups(groups);
      for (const m of affected) {
        await this.stopAccountProcesses(m.id);
        this.deps.onChanged({ reset: m.id });
      }
      this.deps.onChanged({ notify: 'refresh' });
    });
  }

  /** 全部 Kiro 账号列表（供 KiroService 管理代理和总状态） */
  listKiroAccounts(): Array<{ id: string; dir: string; label: string }> {
    const out: Array<{ id: string; dir: string; label: string }> = [];
    for (const a of this.s.list) {
      if (readApiConfig(a.dir)?.kiro) out.push({ id: a.id, dir: a.dir, label: a.label || 'Kiro' });
    }
    return out;
  }

  /** 为新 Kiro 账号分配并准备目录（建共享链接与 MCP 同步） */
  allocateKiroDir(): { id: string; dir: string } {
    let id = newId();
    while (this.find(id) || fs.existsSync(path.join(accountsRoot(), id))) id = newId();
    const dir = path.join(accountsRoot(), id);
    if (ensureLinks(baseClaudeHome(), dir).includes('projects')) {
      this.discardDir(dir);
      throw new HttpError(500, '无法在账号目录里创建共享链接');
    }
    this.sync(dir);
    return { id, dir };
  }

  /** CodeBuddy 主代理账号（网关按内部 key 找绑定的 CodeBuddy 账号用） */
  codebuddyMainAccounts(): Array<{ id: string; dir: string }> {
    const out: Array<{ id: string; dir: string }> = [];
    for (const a of this.s.list) if (readApiConfig(a.dir)?.codebuddy) out.push({ id: a.id, dir: a.dir });
    return out;
  }

  /**
   * 用一个已登录的 CodeBuddy 账号生成主代理账号（不需要登录）：准备目录、写 cosyee-api.json、登记。
   * 同一个 CodeBuddy 账号已经生成过就直接返回原来的 id。
   */
  addCodeBuddyMain(codebuddyAccountId: string, label: string, apiKey: string, models: ApiModelMap): Promise<string> {
    return this.serial(async () => {
      const base = this.deps.codebuddyBaseUrl?.();
      if (!base) throw new HttpError(500, 'CodeBuddy 网关没有启用');
      const existing = this.s.list.find((a) => readApiConfig(a.dir)?.codebuddy?.accountId === codebuddyAccountId);
      if (existing) return existing.id;
      const { id, dir } = this.allocateKiroDir();
      try {
        writeApiConfig(dir, { baseUrl: base, apiKey, authType: 'apiKey', models, codebuddy: { accountId: codebuddyAccountId }, tag: 'wb' });
      } catch (e) {
        this.discardDir(dir);
        throw e;
      }
      // 备注沿用 CodeBuddy 账号的备注 / 昵称（调用方没给时）
      this.commitNewKiro(id, dir, label || this.deps.codebuddyInfo?.(codebuddyAccountId)?.name || '');
      return id;
    });
  }

  /** 启动 claude 前：CodeBuddy 主代理账号的 Base URL 端口跟着 Cosyee 当前端口走 */
  syncCodeBuddyBaseUrl(dir: string): void {
    const cfg = readApiConfig(dir);
    const base = this.deps.codebuddyBaseUrl?.();
    if (!cfg?.codebuddy || !base || cfg.baseUrl === base) return;
    writeApiConfig(dir, { ...cfg, baseUrl: base });
  }

  /** 校验并返回已有 Kiro 账号的目录 */
  existingKiroDir(id: string): string {
    if (id === DEFAULT_ID) throw new HttpError(400, '默认账号不是 Kiro 账号');
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    if (!readApiConfig(a.dir)?.kiro) throw new HttpError(400, '该账号不是 Kiro 账号');
    return a.dir;
  }

  /** 停止单个账号的空闲 claude 进程（供 Kiro 重新登录前调用） */
  async stopAccountProcesses(id: string): Promise<void> {
    if ((this.deps.processes?.(id) ?? 0) > 0) await this.deps.stop((x) => x === id);
  }

  /** Kiro 新账号登录成功后登记 */
  commitNewKiro(id: string, dir: string, label: string): void {
    this.s.list.push({ id, label: cleanLabel(label), dir, createdAt: Date.now() });
    this.deps.store.save();
    this.names = null;
    this.deps.onChanged({ notify: 'refresh' });
  }

  /** Kiro 重新登录成功后更新备注并重置缓存 */
  commitReloginKiro(id: string, label?: string): void {
    const a = this.find(id);
    if (a && label !== undefined) {
      a.label = cleanLabel(label);
      this.deps.store.save();
    }
    this.names = null;
    this.deps.onChanged({ reset: id, notify: 'refresh' });
  }

  /** Kiro 模型映射重新拉取后变了：作废该账号的模型缓存并通知前端刷新 */
  kiroModelsChanged(id: string): void {
    this.deps.onChanged({ reset: id, notify: 'refresh' });
  }

  /** 下发给前端的 modelMap 字段：有匹配来源的账号才带 */
  private modelMapInfo(cfg: ApiConfig, groups?: ApiGroupMaps): { modelMap?: AccountModelMapInfo } {
    const src = this.modelMapSourceOf(cfg);
    if (!src) return {};
    const followsGroup = followsGroupModels(cfg, groups);
    return { modelMap: { custom: cfg.modelsCustom === true, autoUpdates: src.autoUpdates, source: src.id, ...(followsGroup ? { followsGroup: true } : {}) } };
  }

  /** 注册模型映射来源（server.ts 启动时按接入方注册） */
  registerModelMapSource(src: ModelMapSource): void {
    this.modelMapSources.push(src);
  }

  /** 账号匹配的模型映射来源；没有返回 null */
  modelMapSourceOf(cfg: ApiConfig | null): ModelMapSource | null {
    return cfg ? this.modelMapSources.find((s) => s.match(cfg)) ?? null : null;
  }

  /** 校验账号存在且有模型来源，返回目录与来源 */
  private modelMapTarget(id: string): { dir: string; source: ModelMapSource } {
    if (id === DEFAULT_ID) throw new HttpError(400, '默认账号没有可编辑的模型映射');
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    const source = this.modelMapSourceOf(readApiConfig(a.dir));
    if (!source) throw new HttpError(400, '该账号没有可编辑的模型映射');
    return { dir: a.dir, source };
  }

  /** 映射表下拉用：来源信息 + 可选模型 id */
  async modelMapOptions(id: string): Promise<ModelMapOptions> {
    const { source } = this.modelMapTarget(id);
    return { source: { label: source.label, autoUpdates: source.autoUpdates }, models: await source.list(id) };
  }

  /**
   * 手动设置账号的模型映射（写 modelsCustom 标记，之后来源的自动更新不再覆盖）；
   * models = null 表示恢复自动 / 默认：先清掉自定义标记，再让来源恢复。
   * 有执行中的会话就拒绝；空闲的进程先停掉（环境变量还是旧映射）。
   */
  async saveModelMap(id: string, models: unknown): Promise<void> {
    const source = await this.serial(async () => {
      const { dir, source } = this.modelMapTarget(id);
      const map = models === null ? null : normalizeModelMap(models);
      if (models !== null && !map) throw new HttpError(400, '模型映射是空的；要回到自动或默认映射请用「恢复自动」「恢复默认」按钮');
      const running = this.deps.running(id);
      if (running > 0) throw new HttpError(409, `该账号有 ${running} 个会话正在执行，请等它们结束后再修改`);
      await this.stopAccountProcesses(id);
      const cur = readApiConfig(dir);
      if (!cur || !source.match(cur)) throw new HttpError(400, '该账号没有可编辑的模型映射');
      const { modelsCustom: _drop, ...rest } = cur;
      writeApiConfig(dir, map ? { ...rest, models: map, modelsCustom: true } : rest);
      this.deps.onChanged({ reset: id, notify: 'refresh' });
      return source;
    });
    if (models === null) await source.restore(id);
  }

  /** 把账号的模型映射换成 map（不设自定义标记）：来源「恢复默认」时用 */
  replaceModelMap(id: string, map: ApiModelMap): Promise<void> {
    return this.serial(async () => {
      const { dir } = this.modelMapTarget(id);
      const cur = readApiConfig(dir)!;
      const { modelsCustom: _drop, ...rest } = cur;
      writeApiConfig(dir, { ...rest, models: map });
      this.deps.onChanged({ reset: id, notify: 'refresh' });
    });
  }

  /** Kiro 账号的邮箱等显示信息变了：只刷新列表 */
  kiroInfoChanged(): void {
    this.deps.onChanged({ notify: 'refresh' });
  }

  /** Kiro 登录失败时清理未登记的新目录 */
  discardKiroDir(dir: string): void {
    this.discardDir(dir);
  }

  /**
   * 拉取服务商的模型列表（映射表的下拉用）。密钥由服务端带上：
   * 传了 apiKey 就用它（添加账号时还没存盘），否则用该账号已存的密钥。
   */
  async modelList(opts: { id?: unknown; baseUrl?: unknown; apiKey?: unknown; authType?: unknown }): Promise<ApiModelListing> {
    const baseUrl = normalizeBaseUrl(opts.baseUrl);
    if (baseUrl === null) throw new HttpError(400, 'Base URL 不合法：需要以 http:// 或 https:// 开头，不能带查询参数');
    const given = typeof opts.apiKey === 'string' && opts.apiKey.trim() !== '' ? normalizeApiKey(opts.apiKey) : null;
    let apiKey = given;
    let authType: ApiAuthType = opts.authType === 'authToken' ? 'authToken' : 'apiKey';
    if (!apiKey) {
      if (typeof opts.id !== 'string') throw new HttpError(400, '请填写 API Key');
      const cfg = readApiConfig(this.dirFor(opts.id));
      if (!cfg) throw new HttpError(400, '该账号不是 API 账号');
      apiKey = cfg.apiKey;
      if (opts.authType === undefined) authType = cfg.authType;
    }
    try {
      return await fetchModelList({ baseUrl, apiKey, authType });
    } catch (e) {
      throw new HttpError(502, `拉取模型列表失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * 添加（不传 id）或修改 API 账号。baseUrl 空 = 官方地址；修改时 apiKey 留空 = 沿用原来的。
   * 修改时该账号有执行中的会话就拒绝；空闲的进程先停掉（它们的环境变量还是旧配置），下次启动用新配置。
   */
  saveApi(opts: { id?: unknown; label?: unknown; baseUrl?: unknown; apiKey?: unknown; authType?: unknown; models?: unknown; tag?: unknown }): Promise<string> {
    return this.serial(async () => {
      const baseUrl = normalizeBaseUrl(opts.baseUrl);
      if (baseUrl === null) throw new HttpError(400, 'Base URL 不合法：需要以 http:// 或 https:// 开头，不能带查询参数');
      const authType = opts.authType === 'authToken' ? 'authToken' : 'apiKey';
      const keyGiven = typeof opts.apiKey === 'string' && opts.apiKey.trim() !== '';
      const apiKey = keyGiven ? normalizeApiKey(opts.apiKey) : null;
      if (keyGiven && !apiKey) throw new HttpError(400, 'API Key 不合法（不能含空格或非 ASCII 字符）');
      // 没传 models = 沿用原来的（改 Key 时前端可以不带映射）；传了就整体替换
      const models = opts.models === undefined ? undefined : normalizeModelMap(opts.models);
      // 没传 tag = 沿用；传了（含空 = 清空）就按传的
      const tagGiven = opts.tag !== undefined && opts.tag !== null;
      const tag = tagGiven ? normalizeApiTag(opts.tag) : null;
      if (tagGiven && tag === null) throw new HttpError(400, '类型不合法：只能用小写字母、数字、- 和 _，最多 16 个字符');

      if (opts.id !== undefined && opts.id !== null) {
        if (typeof opts.id !== 'string') throw new HttpError(400, 'id 不合法');
        if (opts.id === DEFAULT_ID) throw new HttpError(400, '默认账号不能改成 API 账号');
        const a = this.find(opts.id);
        if (!a) throw new HttpError(404, '账号不存在');
        const old = readApiConfig(a.dir);
        if (!old) throw new HttpError(400, '该账号不是 API 账号');
        if (old.kiro) throw new HttpError(400, 'Kiro 账号不能通过 API 账号接口修改');
        if (old.codebuddy) throw new HttpError(400, 'CodeBuddy 主代理账号不能通过 API 账号接口修改');
        const running = this.deps.running(a.id);
        if (running > 0) throw new HttpError(409, `该账号有 ${running} 个会话正在执行，请等它们结束后再修改`);
        const nextKey = apiKey ?? old.apiKey;
        const dupOther = this.s.list.some((x) => {
          if (x.id === a.id) return false;
          const c = readApiConfig(x.dir);
          return !!c && c.apiKey === nextKey && c.baseUrl === baseUrl;
        });
        if (dupOther) throw new HttpError(409, '这个 Base URL 和 API Key 已经添加过了');
        if ((this.deps.processes?.(a.id) ?? 0) > 0) await this.deps.stop((x) => x === a.id);
        const keep = opts.models === undefined ? old.models : models;
        const keepTag = tagGiven ? tag : old.tag;
        writeApiConfig(a.dir, { baseUrl, authType, apiKey: nextKey, ...(keep ? { models: keep } : {}), ...(keepTag !== undefined && keepTag !== null ? { tag: keepTag } : {}) });
        if (opts.label !== undefined) a.label = cleanLabel(opts.label);
        this.deps.store.save();
        this.names = null;
        this.deps.onChanged({ reset: a.id, notify: 'refresh' });
        return a.id;
      }

      if (!apiKey) throw new HttpError(400, '请填写 API Key');
      const dup = this.s.list.some((a) => {
        const c = readApiConfig(a.dir);
        return !!c && c.apiKey === apiKey && c.baseUrl === baseUrl;
      });
      if (dup) throw new HttpError(409, '这个 Base URL 和 API Key 已经添加过了');
      let id = newId();
      while (this.find(id) || fs.existsSync(path.join(accountsRoot(), id))) id = newId();
      const dir = path.join(accountsRoot(), id);
      const cfg: ApiConfig = { baseUrl, apiKey, authType, ...(models ? { models } : {}), ...(tag ? { tag } : {}) };
      try {
        if (ensureLinks(baseClaudeHome(), dir).includes('projects')) throw new Error('无法在账号目录里创建共享链接');
        writeApiConfig(dir, cfg);
      } catch (e) {
        this.discardDir(dir);
        throw new HttpError(500, e instanceof Error ? e.message : String(e));
      }
      this.sync(dir);
      this.s.list.push({ id, label: cleanLabel(opts.label), dir, createdAt: Date.now() });
      this.deps.store.save();
      this.names = null;
      return id;
    });
  }

  /** 实际移除单个账号（需在 serial 内调用；不落盘、不发通知） */
  private async removeOne(id: string, force = false): Promise<void> {
    if (id === DEFAULT_ID) {
      const def = localInfo(null);
      if (!this.isDefaultVisible(def)) throw new HttpError(404, '账号不存在');
      if (this.login && this.login.target === DEFAULT_ID && this.busy()) throw new HttpError(409, '该账号正在登录');
      const running = this.deps.running(DEFAULT_ID);
      if (running > 0 && !force) throw new HttpError(409, `该账号有 ${running} 个会话正在执行，请等它们结束后再移除`);
      const wasActive = this.activeId() === DEFAULT_ID;
      if (running > 0) {
        this.deps.stopDelegate?.(DEFAULT_ID);
        await this.deps.stop((x) => (x ?? DEFAULT_ID) === DEFAULT_ID);
      } else if ((this.deps.processes?.(DEFAULT_ID) ?? 0) > 0) {
        await this.deps.stop((x) => (x ?? DEFAULT_ID) === DEFAULT_ID);
      }
      // 本机默认账号只从 Cosyee 隐藏，绝不删除或修改 ~/.claude
      this.deps.store.setHiddenLocalAccount('claude', claudeLocalIdentity(def));
      this.usableCache.delete(DEFAULT_ID);
      this.resetProbe.remove(DEFAULT_ID);
      this.lastTests.delete(DEFAULT_ID);
      this.usageCache.delete(DEFAULT_ID);
      this.deps.store.clearAccountDisabled('claude', DEFAULT_ID);
      this.deps.store.clearAccountMaxRuns('claude', DEFAULT_ID);
      for (const g of ['claude', 'api', 'kiro', 'kirocli'] as const) {
        if (this.deps.store.clearDelegateDefaultAccount(g, DEFAULT_ID) && g === 'claude') {
          this.subagentClaudeError = null;
        }
      }
      if (wasActive || this.s.active === null) {
        const next = this.firstUsableAccount(DEFAULT_ID);
        this.s.active = next ? (next.id === DEFAULT_ID ? null : next.id) : null;
        setActiveConfigDir(this.activeDir());
      }
      return;
    }
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    if (this.login && this.login.target === id && this.busy()) throw new HttpError(409, '该账号正在登录');
    const running = this.deps.running(id);
    if (running > 0 && !force) throw new HttpError(409, `该账号有 ${running} 个会话正在执行，请等它们结束后再移除`);
    const wasActive = this.s.active === id || this.activeId() === id;
    if (running > 0) {
      this.deps.stopDelegate?.(id);
      await this.deps.stop((x) => x === id);
    } else if ((this.deps.processes?.(id) ?? 0) > 0) {
      await this.deps.stop((x) => x === id);
    }
    if (readApiConfig(a.dir)?.kiro) await this.deps.removeKiroAccount?.(id, a.dir);
    removeSubagentSpace(id, this.deps.subagentSpace);
    this.removeDir(a.dir);
    this.s.list = this.s.list.filter((x) => x.id !== id);
    this.usableCache.delete(id);
    this.pendingSync.delete(a.dir);
    this.resetProbe.remove(id);
    this.lastTests.delete(id);
    this.usageCache.delete(id);
    this.deps.store.clearAccountDisabled('claude', id);
    this.deps.store.clearAccountMaxRuns('claude', id);
    for (const g of ['claude', 'api', 'kiro', 'kirocli'] as const) {
      if (this.deps.store.clearDelegateDefaultAccount(g, id) && g === 'claude') {
        this.subagentClaudeError = null;
      }
    }
    if (wasActive) {
      const next = this.firstUsableAccount(id);
      this.s.active = next ? (next.id === DEFAULT_ID ? null : next.id) : null;
      setActiveConfigDir(this.activeDir());
    }
  }

  /**
   * 移除账号：本机默认账号只隐藏不删本机凭据；添加的账号先解除共享链接再删配置目录。
   * 有执行中会话时默认 409，传 force:true 则先中断再移除；移除当前账号自动回落下一个可用账号；保留会话绑定供打开时提示重选。
   */
  remove(id: string, opts?: { force?: boolean }): Promise<void> {
    return this.serial(async () => {
      await this.removeOne(id, opts?.force === true);
      this.deps.store.save();
      this.names = null;
      this.deps.onChanged({ reset: id, notify: 'refresh' });
    });
  }

  /**
   * 清理 list() 去重时隐藏的重复账号条目：按与 remove() 相同的规则逐条移除，
   * 默认账号 / 当前账号 / 正在登录 / 有执行中会话等不可删的跳过并计入 skipped，不抛错。
   */
  dedupe(): Promise<AccountDedupeResult> {
    return this.serial(async () => {
      const { hiddenIds } = this.partition();
      const removedIds: string[] = [];
      let skipped = 0;
      for (const id of hiddenIds) {
        if (id === DEFAULT_ID) {
          skipped++;
          continue;
        }
        try {
          await this.removeOne(id);
          removedIds.push(id);
        } catch {
          skipped++;
        }
      }
      if (removedIds.length > 0) {
        this.deps.store.save();
        this.names = null;
        for (let i = 0; i < removedIds.length; i++) {
          this.deps.onChanged({ reset: removedIds[i]!, ...(i === removedIds.length - 1 ? { notify: 'refresh' } : {}) });
        }
      }
      return { removed: removedIds.length, skipped };
    });
  }

  private removeDir(dir: string): void {
    const root = path.resolve(accountsRoot());
    const abs = path.resolve(dir);
    const rel = path.relative(root, abs);
    // 不在 accountsRoot 下的目录（不是 Cosyee 建的）只从列表移除，不删文件
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep) || rel.includes('/')) return;
    if (pathKey(abs) === pathKey(baseClaudeHome())) return;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(abs);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) {
      removeLink(abs);
      return;
    }
    const left = unlinkShared(abs);
    if (left.length) throw new HttpError(500, `解除共享链接失败：${left.join(', ')}`);
    fs.rmSync(abs, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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

  /** 添加账号（target 不传）或给已有账号重新登录：后台跑 claude auth login，CLI 会自己打开浏览器 */
  startLogin(opts: { label?: unknown; accountId?: unknown }): AccountLogin {
    if (this.busy()) throw new HttpError(409, '已有一个登录正在进行');
    let target: string | null = null;
    let dir: string;
    if (opts.accountId !== undefined && opts.accountId !== null) {
      if (typeof opts.accountId !== 'string') throw new HttpError(400, 'accountId 不合法');
      target = opts.accountId;
      const d = this.dirOf(target);
      const existingApi = readApiConfig(d);
      if (existingApi?.kiro) throw new HttpError(400, 'Kiro 账号请通过 Kiro 登录');
      if (existingApi?.codebuddy) throw new HttpError(400, 'CodeBuddy 主代理账号不需要登录，它用的是已登录的 CodeBuddy 账号');
      if (existingApi) throw new HttpError(400, 'API 账号不需要登录，请直接修改它的 API Key');
      dir = d ?? baseClaudeHome();
    } else {
      let id = newId();
      while (this.find(id) || fs.existsSync(path.join(accountsRoot(), id))) id = newId();
      dir = path.join(accountsRoot(), id);
    }
    if (target !== DEFAULT_ID) {
      const failed = ensureLinks(baseClaudeHome(), dir);
      if (failed.includes('projects')) throw new HttpError(500, '无法在账号目录里创建共享链接');
      // 新目录先拉一份 MCP 配置（不影响登录）
      this.sync(dir);
    }

    const backup = target ? captureLoginBackup(target === DEFAULT_ID ? null : dir) : null;
    const state: AccountLogin = { loginId: newId(), status: 'starting', url: null, accountId: target, error: null };
    const job: LoginJob = { state, proc: null, dir, target, label: cleanLabel(opts.label), output: '', timer: null, backup };
    const env = claudeEnv(target === DEFAULT_ID ? null : dir);
    let proc: ChildProcess;
    try {
      proc = (this.deps.spawnLogin ?? defaultSpawnLogin)(env);
    } catch (e) {
      if (!target) this.discardDir(dir);
      throw new HttpError(500, `无法启动 claude：${e instanceof Error ? e.message : String(e)}`);
    }
    watchProxyChild(proc);
    job.proc = proc;
    this.login = job;
    const onData = (d: Buffer) => {
      if (job.output.length < OUTPUT_MAX) job.output += d.toString('utf8');
      if (!state.url) {
        const url = findLoginUrl(stripAnsi(job.output)) ?? findLoginUrl(job.output);
        if (url) {
          state.url = url;
          state.status = 'waiting';
        }
      }
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.stdin?.on('error', () => {});
    proc.on('error', (e) => this.finishLogin(job, null, e.message));
    proc.on('close', (code) => this.finishLogin(job, code, null));
    job.timer = setTimeout(() => {
      if (job.proc) killTree(job.proc);
      this.finishLogin(job, null, '登录超时');
    }, LOGIN_TIMEOUT_MS);
    job.timer.unref?.();
    return { ...state };
  }

  /** 把浏览器页面上显示的授权码交给 CLI */
  submitCode(loginId: string, code: unknown): void {
    const job = this.login;
    if (!job || job.state.loginId !== loginId || !this.busy()) throw new HttpError(404, '登录已结束或不存在');
    const c = typeof code === 'string' ? code.trim() : '';
    if (!c || c.length > 2000 || /[\r\n\x00-\x1f]/.test(c)) throw new HttpError(400, '授权码不合法');
    const stdin = job.proc?.stdin;
    if (!stdin || stdin.destroyed) throw new HttpError(409, '登录进程已退出');
    stdin.write(c + '\n');
  }

  cancelLogin(loginId: string): void {
    const job = this.login;
    if (!job || job.state.loginId !== loginId) return;
    if (this.busy()) {
      if (job.proc) killTree(job.proc);
      this.finishLogin(job, null, '已取消');
    }
  }

  private finishLogin(job: LoginJob, code: number | null, error: string | null): void {
    const st = job.state;
    if (st.status === 'done' || st.status === 'failed') return;
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
    const fail = (msg: string) => {
      st.status = 'failed';
      st.error = msg;
      if (job.target) return;
      // 进程还没退出（取消 / 超时）时等它退出再删，Windows 上文件可能还被占用
      const p = job.proc;
      if (p && p.exitCode === null && p.signalCode === null) p.once('close', () => this.discardDir(job.dir));
      else this.discardDir(job.dir);
    };
    if (error !== null || code !== 0) {
      const tail = stripAnsi(job.output).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
      return fail(error ?? (tail ? `登录失败：${tail.slice(0, 200)}` : '登录失败'));
    }
    const isDefault = job.target === DEFAULT_ID;
    const info = localInfo(isDefault ? null : job.dir);
    if (!info.loggedIn) return fail('登录没有完成');
    // 同一个账号不重复添加（优先 accountUuid，缺失时用邮箱哈希兜底）
    if (info.uuid || info.emailHash) {
      const others: (string | null)[] = [];
      if (!isDefault && this.isDefaultVisible()) others.push(null);
      for (const a of this.s.list) if (a.id !== job.target) others.push(a.dir);
      if (others.some((d) => sameClaudeIdentity(localInfo(d), info))) {
        if (!job.target) return fail('该账号已经添加过了');
        // 重新登录成了另一个已存在的账号：拒绝并回滚恢复原凭据，不产生重复条目也不丢原账号
        if (job.backup) {
          try {
            restoreLoginBackup(job.backup);
          } catch {
            return fail('该账号已经添加过了，恢复原登录状态失败');
          }
        }
        return fail('该账号已经添加过了，已恢复原登录状态');
      }
    }
    if (!job.target) {
      const id = path.basename(job.dir);
      this.s.list.push({ id, label: job.label, dir: job.dir, createdAt: Date.now() });
      this.deps.store.save();
      st.accountId = id;
    }
    st.status = 'done';
    this.names = null;
    // 账号目录此时可能有进程在跑（并行模式下重新登录），只在没有进程时同步
    if (!isDefault && !(job.target && (this.deps.processes?.(job.target) ?? 0) > 0)) this.sync(job.dir);
    // 重新登录：凭据变了，该账号的信息与额度要重取；下次启动子代理时会同步新凭据
    if (job.target) {
      if (job.target === this.subagentClaudeId()) this.subagentClaudeError = null;
      this.deps.onChanged({ reset: job.target });
    }
  }

  /** 丢弃没登录成功的新账号目录（只删 accountsRoot 下、未登记的目录） */
  private discardDir(dir: string): void {
    if (this.s.list.some((a) => pathKey(a.dir) === pathKey(dir))) return;
    try {
      this.removeDir(dir);
    } catch { /* 留着也无害 */ }
  }

  /** 服务关闭时：结束进行中的登录与测试进程，停止重置探测调度 */
  dispose(): void {
    this.disposed = true;
    this.resetProbe.dispose();
    for (const p of [...this.activeTests]) {
      killTree(p);
    }
    this.activeTests.clear();
    if (this.login && this.busy()) {
      if (this.login.proc) killTree(this.login.proc);
      this.finishLogin(this.login, null, '服务已关闭');
    }
  }

  // ───────────── 连通性测试与重置探测 ─────────────

  private isSubscriptionAccount(id: string): boolean {
    const dir = this.dirFor(id);
    if (dir === undefined) return false;
    return !readApiConfig(dir);
  }

  private probeDirFor(id: string): string {
    const dir = this.dirFor(id);
    if (dir === undefined) throw new HttpError(404, '账号不存在');
    return dir ?? baseClaudeHome();
  }

  /** 一次性连通性测试（支持订阅 / API Key / Kiro / CodeBuddy 主代理，disabled 允许，同账号并发去重） */
  testAccount(id: string): Promise<AccountTestResult> {
    return this.runTestAccount(id, true).then(({ usage: _u, ...res }) => res);
  }

  private runTestAccount(id: string, manual: boolean): Promise<AccountTestResult & { usage?: UsageInfo | null }> {
    const dir = this.dirFor(id);
    if (dir === undefined) return Promise.reject(new HttpError(404, '账号不存在'));
    const claudePath = this.resolveClaudeFn();
    if (!claudePath) return Promise.reject(new HttpError(503, '没有安装 Claude CLI'));
    const apiCfg = readApiConfig(dir);
    if (apiCfg?.codebuddy) {
      const cb = this.deps.codebuddyInfo?.(apiCfg.codebuddy.accountId);
      if (cb && !cb.loggedIn) return Promise.reject(new HttpError(400, '绑定的 CodeBuddy 账号还没有登录'));
    } else if (!localInfo(dir).loggedIn) {
      return Promise.reject(new HttpError(400, '该账号还没有登录'));
    }

    const existing = this.testing.get(id);
    if (existing) return existing;

    const p = this.execTestAccount(claudePath, id, dir, apiCfg)
      .then((res) => {
        if (!this.disposed) {
          this.lastTests.set(id, toLastTest(res, this.now()));
          if (manual && !apiCfg) {
            this.resetProbe.noteManualTest(id, res);
          } else {
            this.deps.onChanged({ notify: 'refresh' });
          }
        }
        return res;
      })
      .finally(() => {
        if (this.testing.get(id) === p) this.testing.delete(id);
      });
    this.testing.set(id, p);
    return p;
  }

  private async execTestAccount(
    claudePath: string,
    id: string,
    dir: string | null,
    apiCfg: ApiConfig | null,
  ): Promise<AccountTestResult & { usage?: UsageInfo | null }> {
    const startMs = this.now();
    const isSub = !apiCfg;
    const groups = apiCfg ? readApiGroups() : {};
    const apiMap = apiCfg ? effectiveModels(apiCfg, groups) : null;
    let cliModels = null;
    if (!apiMap) {
      try {
        cliModels = (await this.fetchCliModelsFn(dir))?.models ?? null;
      } catch {
        cliModels = null;
      }
    }
    const chosenModel = pickClaudeTestModel({ cliModels, apiMap, isSubscription: isSub });

    if (proxyPending()) await waitProxyReady();
    const env = claudeEnv(dir);
    const apiEnv = apiFlagEnv(dir);
    let settingsFile: string | null = null;
    try {
      settingsFile = writePrivateSettings(`acct-test-${crypto.randomUUID()}`, {
        env: {
          MAX_THINKING_TOKENS: '0',
          CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
          ...apiEnv,
        },
        alwaysThinkingEnabled: false,
      });
    } catch (e) {
      removePrivateSettings(settingsFile);
      return {
        ok: false,
        model: chosenModel ?? '',
        ms: Math.max(0, this.now() - startMs),
        error: `无法写入测试配置：${e instanceof Error ? e.message : String(e)}`,
      };
    }

    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--no-session-persistence',
      '--tools', '',
      '--disable-slash-commands',
      '--strict-mcp-config',
      '--setting-sources', 'local',
    ];
    if (chosenModel) args.push('--model', chosenModel);
    if (settingsFile) args.push('--settings', settingsFile);
    const spec = spawnSpec(claudePath, args);
    const cwd = os.tmpdir();

    let proc: ChildProcess;
    try {
      assertProxyReady();
      proc = this.deps.spawnTest
        ? this.deps.spawnTest(spec.command, spec.args, env, cwd)
        : spawn(spec.command, spec.args, {
            cwd,
            env,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            windowsVerbatimArguments: spec.verbatim,
          });
    } catch (e) {
      removePrivateSettings(settingsFile);
      return {
        ok: false,
        model: chosenModel ?? '',
        ms: Math.max(0, this.now() - startMs),
        error: `无法启动 Claude：${e instanceof Error ? e.message : String(e)}`,
      };
    }
    watchProxyChild(proc);
    this.activeTests.add(proc);

    const res = await new Promise<AccountTestResult>((resolve) => {
      let settled = false;
      let actualModel = '';
      let lastRetry = '';
      let stderrTail = '';
      const splitter = new LineSplitter();

      const finish = (r: AccountTestResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeTests.delete(proc);
        removePrivateSettings(settingsFile);
        settingsFile = null;
        try { proc.stdin?.destroy(); } catch { /* ignore */ }
        killTree(proc);
        resolve(r);
      };

      const timer = setTimeout(
        () => finish({
          ok: false,
          model: actualModel || chosenModel || '',
          ms: Math.max(0, this.now() - startMs),
          error: `测试超时（${Math.round(this.testTimeoutMs / 1000)}s）${lastRetry ? `，上游一直报错重试：${lastRetry}` : ''}`,
        }),
        this.testTimeoutMs,
      );
      timer.unref?.();

      const handleMsg = (msg: Record<string, any>) => {
        if (settled) return;
        // CLI 自己合成的提示（额度用尽等）model 是 '<synthetic>'，不当作实际模型
        const realModel = (m: unknown) => typeof m === 'string' && m && !m.startsWith('<') ? m : '';
        if (msg.type === 'system' && realModel(msg.model)) actualModel = msg.model;
        if (msg.type === 'assistant' && realModel(msg.message?.model)) actualModel = msg.message.model;
        // 上游报错时 CLI 会静默重试直到超时：4xx（限流 429 除外）立即判失败，其余记下原因供超时提示
        if (msg.type === 'system' && msg.subtype === 'api_retry') {
          const status = Number(msg.error_status);
          lastRetry = `HTTP ${Number.isFinite(status) ? status : '?'}${typeof msg.error === 'string' && msg.error ? ` ${msg.error}` : ''}`;
          if (status >= 400 && status < 500 && status !== 429) {
            finish({
              ok: false,
              model: actualModel || chosenModel || '',
              ms: Math.max(0, this.now() - startMs),
              error: `上游拒绝请求（${lastRetry}）`,
            });
          }
          return;
        }
        if (msg.type === 'result') {
          const isError = msg.is_error === true || (typeof msg.subtype === 'string' && msg.subtype.startsWith('error'));
          const final = typeof msg.result === 'string' ? msg.result.trim() : '';
          const ms = Math.max(0, this.now() - startMs);
          if (isError) {
            finish({
              ok: false,
              model: actualModel || chosenModel || '',
              ms,
              error: final || `Claude 测试失败（${String(msg.subtype ?? 'error')}）`,
            });
          } else {
            const reply = final ? final.slice(0, TEST_REPLY_MAX) : undefined;
            finish({
              ok: true,
              model: actualModel || chosenModel || '',
              ms,
              ...(reply ? { reply } : {}),
            });
          }
        }
      };

      proc.stdout?.on('data', (d: Buffer | string) => {
        for (const line of splitter.push(d)) {
          const msg = parseLine(line);
          if (msg) handleMsg(msg as Record<string, any>);
        }
      });
      proc.stderr?.on('data', (d: Buffer | string) => {
        stderrTail = (stderrTail + d.toString()).slice(-2000);
      });
      proc.stdin?.on('error', () => {});
      proc.on('error', (e) => finish({
        ok: false,
        model: actualModel || chosenModel || '',
        ms: Math.max(0, this.now() - startMs),
        error: `无法启动 Claude：${e.message}`,
      }));
      proc.on('close', (code, sig) => {
        for (const line of splitter.flush()) {
          const msg = parseLine(line);
          if (msg) handleMsg(msg as Record<string, any>);
        }
        if (!settled) {
          const tail = stderrTail.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ').slice(0, 300);
          finish({
            ok: false,
            model: actualModel || chosenModel || '',
            ms: Math.max(0, this.now() - startMs),
            error: `测试进程异常退出（${code ?? sig ?? '?'}）${tail ? `：${tail}` : ''}`,
          });
        }
      });

      const payload = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: TEST_PROMPT }] } };
      try {
        proc.stdin?.write(`${JSON.stringify(payload)}\n`);
      } catch (e) {
        finish({
          ok: false,
          model: chosenModel ?? '',
          ms: Math.max(0, this.now() - startMs),
          error: `写入 Claude 失败：${e instanceof Error ? e.message : String(e)}`,
        });
      }
    });

    if (res.ok && isSub && !this.disposed) {
      let usage: UsageInfo | null = null;
      try {
        usage = await this.fetchUsageFn(dir);
        if (usage) this.usageCache.set(id, usage);
      } catch {
        usage = null;
      }
      return { ...res, usage };
    }
    return res;
  }

  /** 开关 Claude 订阅账号的 5h 重置探测 */
  setResetProbe(id: string, enabled: boolean): AccountList {
    if (!this.has(id)) throw new HttpError(404, '账号不存在');
    if (!this.isSubscriptionAccount(id)) throw new HttpError(400, '只有 Claude 订阅账号支持重置探测');
    const dir = this.dirFor(id) ?? null;
    if (enabled && !localInfo(dir).loggedIn) throw new HttpError(400, '该账号还没有登录');
    writeResetProbeEnabled(this.probeDirFor(id), enabled);
    this.resetProbe.setEnabled(id, enabled);
    return this.list();
  }

  /** 手动立即执行一轮 Claude 订阅账号的重置探测 */
  runResetProbe(id: string): ResetProbeStatus {
    if (!this.has(id)) throw new HttpError(404, '账号不存在');
    if (!this.resolveClaudeFn()) throw new HttpError(503, '没有安装 Claude CLI');
    if (!this.isSubscriptionAccount(id)) throw new HttpError(400, '只有 Claude 订阅账号支持重置探测');
    const dir = this.dirFor(id) ?? null;
    if (!localInfo(dir).loggedIn) throw new HttpError(400, '该账号还没有登录');
    return this.resetProbe.runNow(id);
  }
}

/** 有执行中的会话、需要确认才能操作（Kiro / 其它后端的账号接口仍在用） */
export class RunningError extends HttpError {
  constructor(public running: number, message?: string) {
    super(409, message ?? `有 ${running} 个会话正在执行，切换账号会停止它们`);
  }
}
