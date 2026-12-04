// 多账号：默认账号 = 基础配置目录（CLAUDE_CONFIG_DIR 或 ~/.claude）；添加的账号各有一个配置目录（~/.claude-accounts/<id>），
// 共享项链接到基础目录（links.ts），MCP 配置三方同步（mcp-sync.ts），私有的只有登录凭据与账号状态。
// 两种模式：
//   切换模式（默认）：同一时间只有一个账号生效。切换 = 停掉所有 claude 进程 → 改当前账号 → 之后启动的进程都用它的配置目录。
//   并行模式：每个会话绑定一个账号（发送时用的账号），进程按会话的账号启动，多个账号同时运行；
//            「当前账号」只决定新会话用哪个账号，切换它不停任何进程。
// 列表只下发显示名 / 套餐 / 是否已登录，绝不下发邮箱、uuid、令牌。
// 账号有两种来源：claude.ai 登录（claude auth login），或 API 账号（API Key + 可选的自定义 Base URL，见 api-config.ts）。
import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AccountDedupeResult, AccountEntry, AccountKiroInfo, AccountList, AccountLogin, AccountMode, AccountModelMapInfo, ApiAuthType, ApiModelListing, ApiModelMap, ModelMapOptions } from '@cosyee/shared';
import { nameFromOauth, planLabel, readClaudeJson, readClaudeJsonAsync } from '../account.js';
import { claudeEnv, resolveClaude, spawnSpec } from '../claude/bin.js';
import { accountsRoot, baseClaudeHome, claudeJsonPath, pathKey, setActiveConfigDir } from '../paths.js';
import type { InflightPhase } from '../state.js';
import { ACCOUNT_ID_RE, HttpError, effectiveDefaultAccount, type StateStore, type StoredAccount } from '../workspaces.js';
import { type ApiConfig, type ApiGroupMaps, apiHost, apiInfo, effectiveApiTag, isLegacyKiro, normalizeApiKey, effectiveModels, normalizeApiTag, normalizeBaseUrl, normalizeModelMap, readApiConfig, readApiConfigAsync, readApiGroups, followsGroupModels, withEffectiveModels, writeApiConfig, writeApiGroups } from './api-config.js';
import { type AutoSwitchAccountInfo, autoSwitchGroupMembers } from './autoSwitch.js';
import { ensureLinks, removeLink, unlinkShared } from './links.js';
import { fetchModelList } from './model-list.js';
import type { ModelMapSource } from './model-map-source.js';
import { SNAPSHOT_FILE, syncMcp } from './mcp-sync.js';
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
const GLOBAL_RESUME_STAGGER_MS = 1_000;

export type GlobalSwitchDrainOutcome = 'idle' | 'waiting-user' | 'tool-boundary' | 'text-done' | 'forced';
export type GlobalSwitchResumePhase = InflightPhase | 'deliver-only';

export interface GlobalSwitchSession {
  id: string;
  accountId: string | null;
  running: boolean;
  cwd?: string;
}

export interface GlobalSwitchEvent {
  sessionId: string;
  state: 'waiting' | 'done' | 'failed' | 'cancelled';
  from?: string | null;
  to?: string;
  mode?: 'once' | 'pin';
  phase?: string;
  error?: string;
  forced?: boolean;
  waiting?: number;
}

function mapResumePhase(outcome: GlobalSwitchDrainOutcome, runnerPhase?: InflightPhase | null): GlobalSwitchResumePhase {
  switch (outcome) {
    case 'idle':
    case 'text-done':
      return 'deliver-only';
    case 'waiting-user':
      return 'waiting-user';
    case 'tool-boundary':
      return 'tool-boundary';
    case 'forced':
      return runnerPhase === 'tool-running' ? 'tool-running' : 'generating';
  }
}

export interface AccountsDeps {
  store: StateStore;
  /** 正在执行的会话数；传 account 时只数该账号的 */
  running(account?: string): number;
  /** 该账号的 claude 进程数（含空闲的） */
  processes?(account: string): number;
  /** 停止 claude 进程（不传 match = 全部，并清空与账号相关的缓存） */
  stop(match?: (accountId: string | null) => boolean): Promise<void>;
  /** 列出当前有存活进程的 Claude 主会话（供全局切换/切模式筛选受影响会话） */
  listSessions?: () => GlobalSwitchSession[];
  /** 排空单个主会话（安全点停下或 force 强停） */
  drainSession?: (id: string, opts?: { timeoutMs?: number; force?: boolean; reason?: 'account' | 'restart' }) => Promise<GlobalSwitchDrainOutcome>;
  /** 查询单个主会话当前阶段（用于 forced 排空映射续接阶段） */
  sessionPhase?: (id: string) => InflightPhase | null;
  /** 检查会话是否有待回应的 prompt（有则跳过续接） */
  hasPendingPrompt?: (id: string) => boolean;
  /** 等待旧 Runner 进程退出并清理会话级账号缓存 */
  awaitRunnerExit?: (id: string, timeoutMs?: number) => Promise<void>;
  /** 取消单会话排空标记 */
  cancelSessionDrain?: (id: string, opts?: { release?: boolean }) => void;
  /** 续接单个主会话 */
  resumeSession?: (id: string, phase: GlobalSwitchResumePhase, reason: 'account', opts?: { cwd?: string }) => Promise<void>;
  /** 账号切换状态通知（全局等待时发 { sessionId: '*', state: 'waiting', waiting: N }） */
  onAccountSwitch?: (ev: GlobalSwitchEvent) => void;
  /** 全局切换错峰续接间隔（毫秒，默认 1000） */
  resumeStaggerMs?: number;
  /**
   * 账号有变化。reset：该账号的身份变了（重新登录 / 移除），重置它的账号信息与额度缓存；
   * notify：通知前端，reload = 整页刷新（切换模式下换了账号），refresh = 重新拉取账号与会话列表。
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

  constructor(private readonly deps: AccountsDeps) {}

  private get s() {
    return this.deps.store.state.accounts;
  }

  private find(id: string): StoredAccount | undefined {
    return this.s.list.find((a) => a.id === id);
  }

  /** 账号 id → 配置目录（默认账号为 null）；不存在抛 404 */
  private dirOf(id: string): string | null {
    if (id === DEFAULT_ID) return null;
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    return a.dir;
  }

  /** 当前账号的配置目录（默认账号为 null） */
  activeDir(): string | null {
    const id = this.s.active;
    return id ? (this.find(id)?.dir ?? null) : null;
  }

  activeId(): string {
    return this.s.active ?? DEFAULT_ID;
  }

  mode(): AccountMode {
    return this.s.mode;
  }

  /** Claude 委派子代理当前选用的默认账号 id（账号不在时退回 'default'） */
  subagentClaudeId(): string {
    const id = this.deps.store.state.delegateDefaultAccounts.claude;
    return id && this.has(id) ? id : DEFAULT_ID;
  }

  private loginCache = new Map<string, { loggedIn: boolean; at: number }>();

  /** 标记登录状态缓存过期（保留上次值作为瞬时读取失败时的防抖兜底） */
  invalidateLoginCache(id?: string): void {
    if (id !== undefined) {
      const c = this.loginCache.get(id);
      if (c) c.at = 0;
    } else {
      for (const c of this.loginCache.values()) c.at = 0;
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

  /** 账号是否存在（默认账号或列表里的） */
  has(id: string): boolean {
    return id === DEFAULT_ID || !!this.find(id);
  }

  /** 账号的配置目录（默认账号为 null）；不存在返回 undefined */
  dirFor(id: string): string | null | undefined {
    if (id === DEFAULT_ID) return null;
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
   * 设置会话级账号覆盖：pin = 固定（不随全局切换），once = 单次（下次全局切换时清除）。
   * 并行模式下 kind 一律归一为 'pin'。
   */
  setPin(sessionId: string, account: string, kind: 'pin' | 'once'): void {
    if (!this.has(account)) return;
    const effectiveKind: 'pin' | 'once' = this.s.mode === 'parallel' ? 'pin' : kind;
    if (!this.s.pins) this.s.pins = {};
    const cur = this.s.pins[sessionId];
    if (cur && cur.account === account && cur.kind === effectiveKind) return;
    this.s.pins[sessionId] = { account, kind: effectiveKind };
    this.deps.store.save();
  }

  /** 清除单个会话的账号覆盖（改回跟随全局/默认逻辑） */
  clearPin(sessionId: string): void {
    if (!this.s.pins?.[sessionId]) return;
    delete this.s.pins[sessionId];
    this.deps.store.save();
  }

  /** 清除所有 kind === 'once' 的会话覆盖，返回被清掉的 sessionId 列表 */
  clearOncePins(): string[] {
    if (!this.s.pins) return [];
    const cleared: string[] = [];
    for (const [sid, pin] of Object.entries(this.s.pins)) {
      if (pin.kind === 'once') {
        delete this.s.pins[sid];
        cleared.push(sid);
      }
    }
    if (cleared.length > 0) this.deps.store.save();
    return cleared;
  }

  /** 查询单个会话的账号覆盖（无则返回 null） */
  pinOf(sessionId: string): { account: string; kind: 'pin' | 'once' } | null {
    const p = this.s.pins?.[sessionId];
    return p ? { account: p.account, kind: p.kind } : null;
  }

  /**
   * 会话该用哪个账号：先查 pin（账号存在且可用则用之，不可用则忽略回落）；
   * 否则并行模式下是会话绑定的账号（账号被移除了就用当前账号），切换模式下是当前账号。
   */
  resolve(sessionId: string): { id: string; dir: string | null } {
    const pin = this.s.pins?.[sessionId];
    if (pin) {
      const check = this.validateTarget(pin.account);
      if (check.ok) return { id: pin.account, dir: check.dir };
    }
    if (this.s.mode === 'parallel') {
      const bound = this.s.sessions[sessionId];
      if (bound) {
        const dir = this.dirFor(bound);
        if (dir !== undefined && !this.deps.store.isAccountDisabled('claude', bound)) return { id: bound, dir };
      }
    }
    return { id: this.activeId(), dir: this.activeDir() };
  }

  /** 会话绑定的账号（不存在了返回 null） */
  boundAccount(sessionId: string): string | null {
    const id = this.s.sessions[sessionId];
    return id && this.has(id) ? id : null;
  }

  /** 记下会话最近一次用的账号（两种模式都记，换到并行模式后老会话沿用） */
  bind(sessionId: string, accountId: string): void {
    if (this.s.sessions[sessionId] === accountId || !this.has(accountId)) return;
    this.s.sessions[sessionId] = accountId;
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

  /** 服务启动时调用：恢复上次的当前账号（目录没了就回到默认账号），补链接并同步 MCP */
  init(): void {
    let dirty = false;
    let dir = this.activeDir();
    if (dir && !fs.existsSync(dir)) {
      this.s.active = null;
      dirty = true;
      dir = null;
    }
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
    this.prepare(this.activeId());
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
    const mainDir = this.dirFor(accountId);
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

  /** 同步会写主文件：默认账号有进程在跑时（并行模式）跳过，避免与它的 CLI 写入冲突，下次再同步 */
  private sync(dir: string): void {
    if ((this.deps.processes?.(DEFAULT_ID) ?? 0) > 0) return;
    try {
      syncMcp(claudeJsonPath(null), claudeJsonPath(dir), path.join(dir, SNAPSHOT_FILE));
    } catch { /* 下次再同步 */ }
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
    const rows: Row[] = [
      {
        idx: 0,
        createdAt: -1,
        entry: { id: DEFAULT_ID, label: '', name: def.name, plan: def.plan, loggedIn: def.loggedIn, active: active === DEFAULT_ID, isDefault: true, ...timeFields(def) },
        info: def,
        kind: 'claude',
        key: null,
      },
    ];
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
      }
    }
    return {
      mode: this.s.mode,
      list: kept,
      login: this.login ? { ...this.login.state } : null,
      ...(hiddenIds.length > 0 ? { duplicates: hiddenIds.length, duplicateKinds: byKind } : {}),
      ...(Object.keys(groups).length ? { apiGroups: groups } : {}),
      autoSwitch: this.autoSwitchEnabled(),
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

  private globalSwitchWaiting = new Set<string>();
  private globalResumeTimers = new Set<NodeJS.Timeout>();

  /** 强制停止全局切换中剩余仍在等待安全点的会话；返回被强制的会话数 */
  forceGlobalSwitch(): number {
    if (this.globalSwitchWaiting.size === 0 || !this.deps.drainSession) return 0;
    const ids = [...this.globalSwitchWaiting];
    for (const sid of ids) {
      void this.deps.drainSession(sid, { force: true, reason: 'account' });
    }
    return ids.length;
  }

  /** 当前全局切换正在等待安全点的会话数 */
  globalSwitchPending(): number {
    return this.globalSwitchWaiting.size;
  }

  private async drainForGlobalSwitch(
    filter: (s: GlobalSwitchSession) => boolean,
    from: string | null,
    to: string,
    force: boolean,
  ): Promise<Array<{ id: string; outcome: GlobalSwitchDrainOutcome; prevPhase: InflightPhase | null; hasPrompt: boolean; cwd?: string }>> {
    if (!this.deps.listSessions || !this.deps.drainSession || !this.deps.awaitRunnerExit) return [];
    const affected = this.deps.listSessions().filter((s) => this.s.pins?.[s.id]?.kind !== 'pin' && filter(s));
    const runningSessions = affected.filter((s) => s.running);
    const idleSessions = affected.filter((s) => !s.running);
    const drained: Array<{ id: string; outcome: GlobalSwitchDrainOutcome; prevPhase: InflightPhase | null; hasPrompt: boolean; cwd?: string }> = [];

    if (runningSessions.length > 0) {
      for (const s of runningSessions) this.globalSwitchWaiting.add(s.id);
      this.deps.onAccountSwitch?.({ sessionId: '*', state: 'waiting', from, to, waiting: this.globalSwitchWaiting.size });
      try {
        const results = await Promise.all(
          runningSessions.map(async (s) => {
            const outcome = await this.deps.drainSession!(s.id, { reason: 'account', force });
            this.globalSwitchWaiting.delete(s.id);
            const prevPhase = this.deps.sessionPhase?.(s.id) ?? null;
            const hasPrompt = this.deps.hasPendingPrompt?.(s.id) ?? false;
            return { id: s.id, outcome, prevPhase, hasPrompt, cwd: s.cwd };
          }),
        );
        drained.push(...results);
      } catch (e) {
        for (const s of runningSessions) {
          this.globalSwitchWaiting.delete(s.id);
          this.deps.cancelSessionDrain?.(s.id, { release: true });
        }
        this.deps.onAccountSwitch?.({
          sessionId: '*',
          state: 'failed',
          from,
          to,
          error: e instanceof Error ? e.message : String(e),
        });
        throw e;
      }
      await Promise.all(drained.map((d) => this.deps.awaitRunnerExit!(d.id, 5000)));
    }
    if (idleSessions.length > 0) {
      await Promise.all(idleSessions.map((s) => this.deps.awaitRunnerExit!(s.id, 5000)));
    }
    return drained;
  }

  private scheduleGlobalResumes(
    drained: Array<{ id: string; outcome: GlobalSwitchDrainOutcome; prevPhase: InflightPhase | null; hasPrompt: boolean; cwd?: string }>,
  ): void {
    if (drained.length === 0) return;
    const staggerMs = this.deps.resumeStaggerMs ?? GLOBAL_RESUME_STAGGER_MS;
    for (let i = 0; i < drained.length; i++) {
      const d = drained[i]!;
      const run = () => {
        this.deps.cancelSessionDrain?.(d.id, { release: false });
        const phase: GlobalSwitchResumePhase = d.hasPrompt ? 'waiting-user' : mapResumePhase(d.outcome, d.prevPhase);
        void this.deps.resumeSession?.(d.id, phase, 'account', d.cwd ? { cwd: d.cwd } : undefined);
      };
      const delay = i * staggerMs;
      if (delay <= 0) {
        run();
      } else {
        const timer = setTimeout(() => {
          this.globalResumeTimers.delete(timer);
          run();
        }, delay);
        timer.unref?.();
        this.globalResumeTimers.add(timer);
      }
    }
  }

  /**
   * 切换当前账号。切换模式下对未固定（非 pin）的执行中主会话走安全点排空（force=true 立即强停），
   * 完成后切换当前账号、清除 once 覆盖并错峰续接；并行模式下只改新会话用的账号，不停任何进程。
   */
  switchTo(id: string, force: boolean): Promise<void> {
    return this.serial(() => this.doSwitch(id, force));
  }

  private async doSwitch(id: string, force: boolean): Promise<void> {
    const dir = this.dirOf(id);
    if (id === this.activeId()) return;
    if (this.deps.store.isAccountDisabled('claude', id)) throw new HttpError(400, '该账号已停用，先启用再切换');
    if (dir && !fs.existsSync(dir)) throw new HttpError(410, '账号的配置目录不存在了，请移除后重新添加');
    if (!localInfo(dir).loggedIn) throw new HttpError(400, '该账号还没有登录');
    const parallel = this.s.mode === 'parallel';
    const oldActive = this.activeId();
    if (!parallel) {
      const drained = await this.drainForGlobalSwitch(() => true, oldActive, id, force);
      // 旧账号期间改过的 MCP 配置写回主文件，再切到新账号并拉取
      const old = this.activeDir();
      if (old) this.sync(old);
      this.s.active = id === DEFAULT_ID ? null : id;
      this.clearOncePins();
      this.deps.store.save();
      setActiveConfigDir(dir);
      this.prepare(id);
      this.deps.onChanged({ notify: 'reload' });
      this.scheduleGlobalResumes(drained);
      if (drained.length > 0) {
        this.deps.onAccountSwitch?.({ sessionId: '*', state: 'done', from: oldActive, to: id });
      }
      return;
    }
    this.s.active = id === DEFAULT_ID ? null : id;
    this.deps.store.save();
    setActiveConfigDir(dir);
    this.deps.onChanged({ notify: 'refresh' });
  }

  /** 切换模式。并行 → 切换：其它账号未固定（非 pin）的执行中会话走安全点排空后切回当前账号并续接。 */
  setMode(mode: unknown, force: boolean): Promise<void> {
    if (mode !== 'switch' && mode !== 'parallel') return Promise.reject(new HttpError(400, 'mode 不合法'));
    return this.serial(async () => {
      if (mode === this.s.mode) return;
      if (mode === 'parallel') {
        this.s.mode = 'parallel';
        this.deps.store.save();
        this.deps.onChanged({ notify: 'refresh' });
        return;
      }
      const active = this.activeId();
      const drained = await this.drainForGlobalSwitch((s) => s.accountId !== active, null, active, force);
      this.s.mode = 'switch';
      this.clearOncePins();
      this.deps.store.save();
      // 其它账号这段时间改过的 MCP 配置写回主文件
      for (const a of this.s.list) if (a.id !== active) this.sync(a.dir);
      // 当前账号不变，轻量刷新即可，不整页刷新
      this.deps.onChanged({ notify: 'refresh' });
      this.scheduleGlobalResumes(drained);
      if (drained.length > 0) {
        this.deps.onAccountSwitch?.({ sessionId: '*', state: 'done', from: null, to: active });
      }
    });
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

  /** 主会话额度用尽时是否自动换同类型账号（默认开） */
  autoSwitchEnabled(): boolean {
    return this.deps.store.state.autoSwitchAccount !== false;
  }

  setAutoSwitch(enabled: unknown): void {
    if (typeof enabled !== 'boolean') throw new HttpError(400, 'enabled 必须是布尔值');
    if (this.deps.store.state.autoSwitchAccount === enabled) return;
    this.deps.store.state.autoSwitchAccount = enabled;
    this.deps.store.save();
    this.deps.onChanged({ notify: 'refresh' });
  }

  /** 与 failedId 同类型分组（API 按类型标签，订阅账号同组；无类型的 API 账号不参与）且可用（已登录、未停用）的账号 id，不含自身 */
  autoSwitchMembers(failedId: string): string[] {
    const ids = [DEFAULT_ID, ...this.s.list.map((a) => a.id)];
    const infos: AutoSwitchAccountInfo[] = ids.map((id) => ({
      id,
      api: this.isApi(id),
      tag: this.apiTagOf(id),
      usable: this.validateTarget(id).ok,
    }));
    return autoSwitchGroupMembers(failedId, infos);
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
  private async removeOne(id: string): Promise<void> {
    if (id === DEFAULT_ID) throw new HttpError(400, '默认账号不能移除');
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    if (id === this.activeId()) throw new HttpError(409, '不能移除当前账号，请先切换到其它账号');
    if (this.login && this.login.target === id && this.busy()) throw new HttpError(409, '该账号正在登录');
    const running = this.deps.running(id);
    if (running > 0) throw new HttpError(409, `该账号有 ${running} 个会话正在执行，请等它们结束后再移除`);
    if ((this.deps.processes?.(id) ?? 0) > 0) await this.deps.stop((x) => x === id);
    if (readApiConfig(a.dir)?.kiro) await this.deps.removeKiroAccount?.(id, a.dir);
    removeSubagentSpace(id, this.deps.subagentSpace);
    this.removeDir(a.dir);
    this.s.list = this.s.list.filter((x) => x.id !== id);
    for (const [sid, acc] of Object.entries(this.s.sessions)) if (acc === id) delete this.s.sessions[sid];
    if (this.s.pins) {
      for (const [sid, pin] of Object.entries(this.s.pins)) if (pin.account === id) delete this.s.pins[sid];
    }
    this.deps.store.clearAccountDisabled('claude', id);
    for (const g of ['claude', 'api', 'kiro', 'kirocli'] as const) {
      if (this.deps.store.clearDelegateDefaultAccount(g, id) && g === 'claude') {
        this.subagentClaudeError = null;
      }
    }
  }

  /**
   * 移除添加的账号：先解除共享链接，再删配置目录（只删 accountsRoot 下的目录）。
   * 并行模式下该账号有执行中的会话时不能移除，空闲的进程先停掉；绑定它的会话之后改用当前账号。
   */
  remove(id: string): Promise<void> {
    return this.serial(async () => {
      await this.removeOne(id);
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
      if (!isDefault) others.push(null);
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

  /** 服务关闭时：结束进行中的登录并清理全局切换续接定时器 */
  dispose(): void {
    for (const t of this.globalResumeTimers) clearTimeout(t);
    this.globalResumeTimers.clear();
    this.globalSwitchWaiting.clear();
    if (this.login && this.busy()) {
      if (this.login.proc) killTree(this.login.proc);
      this.finishLogin(this.login, null, '服务已关闭');
    }
  }
}

/** 有执行中的会话、需要确认才能切换 */
export class RunningError extends HttpError {
  constructor(public running: number, message?: string) {
    super(409, message ?? `有 ${running} 个会话正在执行，切换账号会停止它们`);
  }
}
