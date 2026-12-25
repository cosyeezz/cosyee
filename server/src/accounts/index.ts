// 多账号：默认账号 = 基础配置目录（CLAUDE_CONFIG_DIR 或 ~/.claude）；添加的账号各有一个配置目录（~/.claude-accounts/<id>），
// 共享项链接到基础目录（links.ts），MCP 配置三方同步（mcp-sync.ts），私有的只有登录凭据与账号状态。
// 每个会话绑定一个账号（sessions[sid]，发送 / 换号时写入），进程按会话绑定的账号启动，多个账号同时运行；
// active 只决定无绑定的新会话用哪个账号，已有绑定不可静默换号。
// 列表只下发显示名 / 套餐 / 是否已登录，绝不下发邮箱、uuid、令牌。
// 账号有两种来源：claude.ai 登录（claude auth login），或 API 账号（API Key + 可选的自定义 Base URL，见 api-config.ts）。
import { proxyPending, waitProxyReady, assertProxyReady } from '../proxy/runtime.js';
import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AccountDedupeResult, AccountEntry, AccountKiroInfo, AccountLastTest, AccountList, AccountLogin, AccountModelMapInfo, AccountTestResult, ApiModelListing, ApiModelMap, ModelMapOptions, ResetProbeStatus, UsageInfo } from '@cosyee/shared';
import { nameFromOauth, planLabel, readClaudeJson, readClaudeJsonAsync } from '../account.js';
import { apiFlagEnv, claudeEnv, findClaude, removePrivateSettings, resolveClaude, spawnSpec, writePrivateSettings, watchProxyChild } from '../claude/bin.js';
import { fetchCliModels, type FetchedModels } from '../cliModels.js';
import { accountsRoot, baseClaudeHome, claudeJsonPath, pathKey, setActiveConfigDir } from '../paths.js';
import { LineSplitter, parseLine } from '../transcript.js';
import { fetchUsage } from '../usage.js';
import { ACCOUNT_ID_RE, HttpError, effectiveDefaultAccount, type StateStore, type StoredAccount } from '../workspaces.js';
import { API_FILE, type ApiConfig, type ApiGroupMaps, apiHost, apiInfo, effectiveApiTag, isLegacyKiro, isVmKiro, joinApiConfig, kiroEmail, type KiroVmMeta, normalizeApiKey, normalizeApiTag, normalizeBaseUrl, normalizeModelMap, readApiConfig, readApiConfigAsync, followsGroupModels, vmKiroLoggedIn, withEffectiveModels, writeApiConfig } from './api-config.js';
import { apiProjection } from './account-migration.js';
import { mergeObservation, OBSERVATION_TTL_MS, type AccountObservation } from './account-observation.js';
import type { AccountApi, AccountChange, AccountRecord } from './database.js';
import { accountUseCount, acquireAccountDiagnosticUse, acquireAccountUse, assertAccountAvailable, type AccountUseLease } from './account-purge.js';
import { EngineFault, type DriverProcess } from '../engine/contract.js';
import { isIsolatedDir, isolatedAccountsRoot } from './isolated.js';
import { ensureLinks, removeLink, unlinkShared } from './links.js';
import { lstat } from './fs.js';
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
  createMacKeychainAdapter,
  keychainServiceFor,
  prepareSubagentSpace,
  syncSubagentToMain,
  writeFileAtomic,
  type SubagentSpaceOptions,
} from './subagent-space.js';

export const DEFAULT_ID = 'default';
const claudeKey = (id: string) => ({ family: 'claude' as const, id });

interface ApiTargetInput {
  baseUrl?: unknown;
  apiKey?: unknown;
  authType?: unknown;
}

/** 拉模型与保存共用。省略地址沿用原值，显式空串选择官方地址；密钥只在原目标复用。 */
function apiTarget(opts: ApiTargetInput, old?: ApiConfig): ApiConfig {
  const raw = opts.baseUrl === undefined ? old?.baseUrl : opts.baseUrl;
  if (typeof raw !== 'string') throw new HttpError(400, '请填写 Base URL，官方地址请传空字符串');
  const normalized = normalizeBaseUrl(raw);
  if (normalized === null) throw new HttpError(400, 'Base URL 不合法：需要以 http:// 或 https:// 开头，不能带查询参数');
  const reuse = opts.apiKey === undefined || opts.apiKey === null || (typeof opts.apiKey === 'string' && !opts.apiKey.trim());
  if (reuse && old && normalized !== normalizeBaseUrl(old.baseUrl)) {
    throw new HttpError(400, '修改 Base URL 时请重新填写 API Key');
  }
  const apiKey = reuse ? old?.apiKey : normalizeApiKey(opts.apiKey);
  if (!apiKey) throw new HttpError(400, reuse ? '请填写 API Key' : 'API Key 不合法（不能含空格或非 ASCII 字符）');
  return {
    baseUrl: opts.baseUrl === undefined ? raw : normalized,
    authType: opts.authType === undefined && old ? old.authType : opts.authType === 'authToken' ? 'authToken' : 'apiKey',
    apiKey,
  };
}

function projectApi(cfg: ApiConfig): AccountApi {
  try {
    return apiProjection({
      kind: cfg.kiro ? 'kiro' : cfg.codebuddy ? 'codebuddy' : 'api',
      authType: cfg.authType, origin: cfg.baseUrl, codebuddyAccountId: cfg.codebuddy?.accountId,
      kiroMethod: cfg.kiro?.method, kiroEmail: kiroEmail(cfg.kiro),
      models: cfg.models, modelsCustom: cfg.modelsCustom, tag: cfg.tag,
    });
  } catch {
    throw new HttpError(400, '账号配置不合法');
  }
}

const LABEL_MAX = 40;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
/** 虚拟机里首次登录可能要先装好 Claude */
const VM_START_TIMEOUT_MS = 15 * 60_000;
const OUTPUT_MAX = 16 * 1024;
/** 会话绑定账号的「文件层可用性」（目录在 + 已登录）缓存时长：会话列表每行都要解析一次账号，不能每次读凭据文件 */
const USABLE_TTL_MS = 2_000;

const VM_KIRO_ONLY = '这个账号只能用于 Kiro';

/** 在虚拟机里登录独立目录的账号，命令和登录页都走该账号的节点 */
export interface VmLogin {
  /** 账号是否已选节点 */
  ready(accountId: string): boolean;
  start(accountId: string, signal: AbortSignal): Promise<DriverProcess>;
  /** 登录后的账号展示信息（oauthAccount），取不到为 null */
  profile(accountId: string): Promise<Record<string, unknown> | null>;
  /** 登记登录页。真实地址只经 page 读取，返回给界面的是 url */
  page(login: { accountId: string; label: string; loginId: string; page(): string | null }): { url: string; end(): Promise<void> };
}

export interface AccountsDeps {
  store: StateStore;
  /** 不能从本机替这个账号联网的原因；没给就不限制 */
  hostBlocked?: (accountId: string) => string | undefined;
  /** 正在执行的会话数；传 account 时只数该账号的 */
  running(account?: string): number;
  /** 该账号的 claude 进程数（含空闲的） */
  processes?(account: string): number;
  /** 停止 claude 进程（不传 match = 全部，并清空与账号相关的缓存） */
  stop(match?: (accountId: string | null) => boolean): Promise<void>;
  /** 兼容旧调用方，移除账号不再强停委派。 */
  stopDelegate?: (accountId: string) => void;
  /**
   * 账号有变化。reset：该账号的身份变了（重新登录 / 移除），重置它的账号信息与额度缓存；
   * notify：通知前端，reload = 整页刷新，refresh = 重新拉取账号与会话列表。
   */
  onChanged(e: { reset?: string; notify?: 'reload' | 'refresh' }): void;
  /** 测试替换：启动登录进程 */
  spawnLogin?: (env: NodeJS.ProcessEnv) => ChildProcess;
  /** 虚拟机里登录的 Kiro 账号的连通性测试 */
  vmTestKiro?: (id: string, timeoutMs: number) => Promise<AccountTestResult>;
  /** Kiro 账号的服务与凭据状态（供 list() 下发 AccountKiroInfo） */
  kiroState?: (id: string, dir: string) => Pick<AccountKiroInfo, 'proxy' | 'error' | 'credential' | 'credentialReason' | 'kirocli' | 'kirocliReason'>;
  /** 单账号本地观测。已确认缺失或来源不匹配时传 undefined，临时读错不通知。 */
  noteKiroConfig?: (id: string, dir: string, generation: number, legacy: boolean | undefined) => void;
  kiroLoggingIn?: (id: string) => boolean;
  /** 兼容旧调用方，移除账号不再清理外部凭据。 */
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
  /** 虚拟机隔离模式：新建订阅/API 账号放到独立根，不建共享链接也不同步本机 MCP */
  isolated?: boolean;
  /** 隔离模式的登录入口。隔离模式从不在本机启动登录 */
  vmLogin?: VmLogin;
  /** 虚拟机独立账号的连通性测试入口（在虚拟机内执行一次最小对话，绝不回落本机） */
  vmTestAccount?: (opts: { id: string; model: string | null; prompt: string; timeoutMs: number }) => Promise<AccountTestResult>;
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

interface LoginField {
  field: 'claudeAiOauth' | 'oauthAccount';
  raw: Buffer | null;
  data: Record<string, unknown>;
  read(): Buffer | null;
  restore(value: Buffer | null): void;
}

type LoginBackup = [LoginField, LoginField, ...LoginField[]];

// 同库的经理共享正在写凭据的目录归属，直到实际 close 和失败恢复结束。
const loginOwners = new Map<string, LoginJob>();

interface LoginJob {
  state: AccountLogin;
  proc: ChildProcess | null;
  dir: string;
  /** 给已有账号重新登录时是它的 id；添加新账号时为 null */
  target: string | null;
  generation?: number;
  label: string;
  output: string;
  timer: NodeJS.Timeout | null;
  backup: LoginBackup | null;
  lease?: AccountUseLease;
  owner: string;
  previousLoginAt?: number | null;
  /** 虚拟机登录：停止命令，不能按本机进程号结束 */
  stop?(): void;
  endPage?(): Promise<void>;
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

/** Kiro 账号的身份：登录邮箱（小写）；旧格式或还没读到邮箱时为 null，不参与去重。虚拟机与本机的登录互不算重复 */
function kiroIdentity(k: NonNullable<ApiConfig['kiro']>): string | null {
  const e = kiroEmail(k)?.trim().toLowerCase();
  return e ? (isVmKiro(k) ? 'vm:' : '') + e : null;
}

function jsonObject(raw: Buffer | string): Record<string, unknown> {
  const value = JSON.parse(raw.toString());
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('账号文件格式错误');
  return value;
}

function loginFile(file: string): Buffer | null {
  try { return fs.readFileSync(file); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

function captureLoginBackup(dir: string | null, options?: SubagentSpaceOptions): LoginBackup {
  function capture(field: LoginField['field'], read: LoginField['read'], restore: LoginField['restore']): LoginField {
    const raw = read();
    return { field, raw, data: raw === null ? {} : jsonObject(raw), read, restore };
  }
  function fileField(file: string, field: LoginField['field']) {
    return capture(field, () => loginFile(file), value => {
      if (value === null) fs.rmSync(file);
      else writeFileAtomic(file, value, 0o600);
    });
  }
  try {
    const backup: LoginBackup = [
      fileField(path.join(dir ?? baseClaudeHome(), '.credentials.json'), 'claudeAiOauth'),
      fileField(claudeJsonPath(dir), 'oauthAccount'),
    ];
    // 只在显式重登前读取系统凭据。普通采集、列表和登记校验均不调用钥匙串。
    if (options && (options.platform ?? process.platform) === 'darwin') {
      const adapter = options.keychain ?? createMacKeychainAdapter();
      const service = keychainServiceFor(dir, options.envConfigDir ?? process.env.CLAUDE_CONFIG_DIR);
      const item = capture('claudeAiOauth', () => {
        const value = adapter.read(service);
        return value === null ? null : Buffer.from(value);
      }, value => {
        if (value === null) adapter.remove?.(service);
        else adapter.write(service, value.toString());
        if (adapter.read(service) !== (value?.toString() ?? null)) throw new Error('恢复失败');
      });
      if (item.raw === null && !adapter.remove) throw new Error('无法恢复');
      backup.push(item);
    }
    return backup;
  } catch {
    throw new HttpError(500, '无法备份原登录状态');
  }
}

/** 只合并 CLI 登录字段。原件缺失和字段缺失分别处理，每份备份独立尝试恢复。 */
function restoreLoginBackup(backup: LoginBackup): boolean {
  let restored = true;
  for (const { field, raw, data, read, restore } of backup) {
    try {
      const current = read();
      if (current === null || (raw !== null && current.equals(raw))) {
        if (current === null && raw !== null) restore(raw);
        continue;
      }
      let next: Record<string, unknown>;
      try { next = jsonObject(current); }
      catch {
        // 子进程中途退出可能只写了半个 JSON，此时只能恢复可解析的原件。
        restore(raw);
        continue;
      }
      if (JSON.stringify(next[field]) === JSON.stringify(data[field])) continue;
      if (Object.hasOwn(data, field)) next[field] = data[field];
      else delete next[field];
      if (raw === null && !Object.keys(next).length) restore(null);
      else if (raw && JSON.stringify(next) === JSON.stringify(data)) restore(raw);
      else restore(Buffer.from(JSON.stringify(next, null, 2) + '\n'));
    } catch { restored = false; }
  }
  return restored;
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
    // 拿不准（凭据正被改写）时宁可当已登录：误判未登录会让委派无故不可用，真没登录派任务时自然会报错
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

async function readJsonAsync(file: string, strict = false): Promise<Record<string, unknown> | null> {
  try {
    return jsonObject(await fs.promises.readFile(file, 'utf8'));
  } catch (e) {
    if (strict && (e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('无法读取登录状态');
    return null;
  }
}

async function observeClaudeFiles(dir: string | null): Promise<LocalInfo | null> {
  try {
    const [j, creds] = await Promise.allSettled([
      readJsonAsync(claudeJsonPath(dir), true),
      readJsonAsync(path.join(dir ?? baseClaudeHome(), '.credentials.json'), true),
    ]);
    if (j.status === 'rejected' || creds.status === 'rejected') return null;
    const info = buildLocalInfo(null, j.value, creds.value);
    // 刷新中的不完整凭据、残留的账号元数据都不能证明退出。
    if (!info.loggedIn && (creds.value?.claudeAiOauth != null
      || (j.value?.oauthAccount != null && (dir === null || !localHash(info))))) return null;
    return info;
  } catch { return null; }
}

type LocalIdentity = Pick<LocalInfo, 'uuid' | 'emailHash'>;

function oauthIdentity(oauth: unknown): LocalIdentity {
  if (!oauth || typeof oauth !== 'object' || Array.isArray(oauth)) return { uuid: null, emailHash: null };
  const uuid = 'accountUuid' in oauth && typeof oauth.accountUuid === 'string' ? oauth.accountUuid.trim().toLowerCase() : '';
  const email = ('emailAddress' in oauth ? oauth.emailAddress : null) ?? ('email' in oauth ? oauth.email : null);
  return { uuid: uuid || null, emailHash: hashEmail(email) };
}

function buildLocalInfo(api: ApiConfig | null, j: Record<string, unknown> | null, creds: Record<string, unknown> | null): LocalInfo {
  // 虚拟机里登录的账号要看目录里的登录库，由 Accounts.apiLocalInfo 判断
  if (api?.kiro) return { name: 'Kiro', plan: 'Kiro', loggedIn: !isVmKiro(api.kiro), subscribedAt: null, loginExpiresAt: null, uuid: null, emailHash: null };
  if (api?.codebuddy) return { name: 'CodeBuddy', plan: 'CodeBuddy', loggedIn: true, subscribedAt: null, loginExpiresAt: null, uuid: null, emailHash: null };
  if (api) return { name: apiHost(api.baseUrl), plan: 'API', loggedIn: true, subscribedAt: null, loginExpiresAt: null, uuid: null, emailHash: null };
  const oauth = j?.oauthAccount as Record<string, unknown> | undefined;
  const ai = creds?.claudeAiOauth as Record<string, unknown> | undefined;
  let loggedIn: boolean;
  if (creds) loggedIn = [ai?.refreshToken, ai?.accessToken].some(token => typeof token === 'string' && !!token.trim());
  // macOS 的凭据在钥匙串里，读不到文件时以账号状态里有没有 oauthAccount 为准
  else loggedIn = process.platform === 'darwin' && !!oauth;
  return {
    name: loggedIn || oauth ? nameFromOauth(oauth) : null,
    plan: loggedIn ? (planLabel(ai?.subscriptionType) ?? planLabel(oauth?.organizationType)) : null,
    loggedIn,
    subscribedAt: loggedIn ? parseIsoMs(oauth?.subscriptionCreatedAt) : null,
    loginExpiresAt: loggedIn ? parseEpochMs(ai?.refreshTokenExpiresAt) : null,
    ...oauthIdentity(oauth),
  };
}

/** 只在本地比较可信身份，显示名不能解除隐藏。 */
function localHash(info: LocalIdentity): string | null {
  return info.uuid ? crypto.createHash('sha256').update('uuid:' + info.uuid).digest('hex') : info.emailHash;
}

function claudeLocalIdentity(info: LocalInfo): string {
  if (info.uuid) return 'uuidHash:' + localHash(info);
  return info.emailHash ? 'email:' + info.emailHash : 'local';
}

function differentLocalIdentity(hidden: string, info: LocalInfo): boolean {
  if (!info.loggedIn) return false;
  if (/^uuidHash:[0-9a-f]{64}$/.test(hidden)) return !!info.uuid && claudeLocalIdentity(info) !== hidden;
  if (hidden.startsWith('uuid:') && hidden.length > 5) return !!info.uuid && 'uuid:' + info.uuid !== hidden;
  if (/^email:[0-9a-f]{64}$/.test(hidden)) return !!info.emailHash && 'email:' + info.emailHash !== hidden;
  return false;
}

interface LocalInfoCacheEntry {
  stamp: string;
  value: LocalInfo;
}
const localInfoCache = new Map<string, LocalInfoCacheEntry>();
const LOCAL_INFO_CACHE_MAX = 64;

function fileStatStamp(file: string): string {
  try {
    const st = fs.statSync(file, { bigint: true });
    return `${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.ino}`;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'ENOENT' : `ERR:${code ?? 'unknown'}`;
  }
}

/** 某个配置目录（null = 默认账号）的本地登录信息：只读文件，不起进程。API / Kiro 账号有配置就算已登录 */
export function localInfo(dir: string | null): LocalInfo {
  const api = readApiConfig(dir);
  return api ? buildLocalInfo(api, null, null) : subscriptionInfo(dir);
}

/** 按文件 stat（mtimeNs/ctimeNs/size/ino）复用的本地登录信息，供高频只读可见性检查使用；文件变化立即失效 */
function cachedLocalInfo(dir: string | null): LocalInfo {
  const baseDir = dir ?? baseClaudeHome();
  const apiFile = path.join(baseDir, API_FILE);
  const cjFile = claudeJsonPath(dir);
  const credsFile = path.join(baseDir, '.credentials.json');
  const key = `${baseDir}\0${cjFile}`;
  const stamp = `${fileStatStamp(apiFile)}|${fileStatStamp(cjFile)}|${fileStatStamp(credsFile)}`;
  const cached = localInfoCache.get(key);
  if (cached && cached.stamp === stamp) return { ...cached.value };
  const value = localInfo(dir);
  // 文件被短暂占用时读取会失败并得到“未登录”或缺身份的结果，文件却不会再变化，因此只缓存完整结果
  if (!stamp.includes('ERR:') && value.loggedIn && (value.uuid || value.emailHash)) {
    if (localInfoCache.size >= LOCAL_INFO_CACHE_MAX) localInfoCache.clear();
    localInfoCache.set(key, { stamp, value });
  }
  return { ...value };
}

function subscriptionInfo(dir: string | null): LocalInfo {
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

/** 限制一次列表刷新同时打开的文件或向服务商发出的请求，保留输入顺序。 */
async function mapLimited<T, R>(items: readonly T[], limit: number, read: (item: T) => Promise<R>): Promise<R[]> {
  const result: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(items.length, limit) }, async () => {
    while (next < items.length) {
      const i = next++;
      result[i] = await read(items[i]!);
    }
  }));
  return result;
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

const HOST_ACCOUNT_IN_VM = '本机账号不能在虚拟机模式下使用，请重新添加账号，在虚拟机里登录';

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
        const row = this.record(id);
        if (!row || row.disabled || row.api || this.noHost(row.dir) || this.isLoggingIn(id)
          || this.deps.hostBlocked?.(id)) return null;
        const lease = acquireAccountUse(this.db, claudeKey(id));
        if (!lease) return null;
        try {
          const u = await this.fetchUsageFn(row.id === DEFAULT_ID ? null : row.dir);
          if (!this.current(id, row.generation)) return null;
          if (u) this.usageCache.set(id, u);
          return claudeUsageToSnapshot(u, this.now());
        } finally { lease.release(); }
      },
      getCachedWindow: (id) => claudeUsageToSnapshot(this.usageCache.get(id), this.now()),
      extractWindow: (res, at) => claudeUsageToSnapshot(res.usage, at),
      backend: 'claude',
      defaultWindow: '5h',
      generationOf: id => this.probeAccount(id)?.generation,
      onChanged: (id, generation) => this.observeResetProbe(id, generation),
      now: this.now,
      setTimer: deps.setTimer,
      clearTimer: deps.clearTimer,
    });
  }

  /** 不允许由本机启动 Claude 或发请求：虚拟机模式下的所有账号，以及任何模式下的独立账号。 */
  private noHost(dir: string | null | undefined): boolean {
    return this.isolated || isIsolatedDir(dir, 'claude') || isIsolatedDir(dir, 'kirocli');
  }

  /** Kiro 账号在当前模式下是否已登录：本机与虚拟机的登录互不通用 */
  private kiroLoggedIn(dir: string | null | undefined, kiro: NonNullable<ApiConfig['kiro']>): boolean {
    if (!isVmKiro(kiro)) return !this.isolated;
    return this.isolated && !!dir && isIsolatedDir(dir, 'kirocli') && vmKiroLoggedIn(dir, kiro);
  }

  private apiLocalInfo(api: ApiConfig | null, dir: string | null): LocalInfo {
    const info = buildLocalInfo(api, null, null);
    return api?.kiro ? { ...info, loggedIn: this.kiroLoggedIn(dir, api.kiro) } : info;
  }

  private availableAccount(id: string): AccountRecord | undefined {
    try {
      if (this.disposed || this.isLoggingIn(id)) return;
      const row = this.record(id);
      if (!row || row.disabled || row.hiddenIdentity || (id !== DEFAULT_ID && !row.dir)
        || !Number.isSafeInteger(row.generation) || row.generation < 1) return;
      assertAccountAvailable(this.db, claudeKey(id));
      return row;
    } catch { return; } // 已关库或正在清理，所有旧任务均失效。
  }

  private probeAccount(id: string): AccountRecord | undefined {
    const row = this.availableAccount(id);
    return !row || row.api || this.noHost(row.dir) ? undefined : row;
  }

  private observeResetProbe(id: string, generation?: number): void {
    if (generation === undefined) return;
    const row = this.probeAccount(id);
    if (row?.generation !== generation) return;
    const change = this.probeChange(id, generation, row.observation, this.resetProbe.statusOf(id), this.now());
    if (change && this.db.write([change])) this.notifyChange({ notify: 'refresh' });
  }

  /** 用数据库白名单比较持久化内容。只有探测使用独立的单调时间，登录、额度与实测保留采样时刻。 */
  private probeChange(id: string, generation: number, previous: AccountObservation | undefined,
    status: ResetProbeStatus, now: number): AccountChange | undefined {
    const at = Math.max(now, (previous?.resetProbeAt ?? -1) + 1);
    const resetProbe = mergeObservation('claude', undefined, { at, resetProbe: status }).resetProbe;
    if (!resetProbe || isDeepStrictEqual(resetProbe, previous?.resetProbe)) return;
    return { op: 'observe', key: claudeKey(id), generation, value: { at, resetProbe } };
  }

  /** 通知是提交后的副作用。监听器异常不能被调用方当成登记失败而回滚私有文件。 */
  private notifyChange(event: Parameters<AccountsDeps['onChanged']>[0]): void {
    try {
      void Promise.resolve(this.deps.onChanged(event)).catch(() => {});
    } catch { /* 不传播或记录监听器的原始异常 */ }
  }

  private get s() {
    return this.deps.store.state.accounts;
  }

  private get db() {
    return this.deps.store.accountDb;
  }

  private record(id: string): AccountRecord | undefined {
    if (!ACCOUNT_ID_RE.test(id)) return;
    const row = this.db.get(claudeKey(id));
    return row?.removedAt === null ? row : undefined;
  }

  private loginKey(id: string): string {
    return this.db.migrationId + ':claude:' + id;
  }

  private current(id: string, generation: number): boolean {
    return !this.disposed && !this.isLoggingIn(id) && this.record(id)?.generation === generation;
  }

  private get isolated(): boolean {
    return this.deps.isolated === true;
  }

  private accountRoot(): string {
    return this.isolated ? isolatedAccountsRoot('claude') : accountsRoot();
  }

  private newAccountId(root: string = this.accountRoot()): string {
    const history = new Set(Object.values(this.s.sessions));
    for (let attempt = 0; attempt < 32; attempt++) {
      const id = newId();
      const dir = path.join(root, id);
      if (!this.db.hasReservedId(claudeKey(id)) && !history.has(id) && !this.db.hasReservedDir(dir)
        && !fs.lstatSync(dir, { throwIfNoEntry: false })) return id;
    }
    throw new HttpError(409, '无法分配新的账号标识');
  }

  /** 运行层传入主账号目录，不能用另一账号的凭据拼接映射。 */
  resolveApi(accountId: string, dir: string | null): ApiConfig | null {
    const row = this.record(accountId);
    if (!row?.api || !dir || !row.dir || pathKey(row.dir) !== pathKey(dir)) return null;
    try { assertAccountAvailable(this.db, claudeKey(accountId)); } catch { return null; }
    const cfg = joinApiConfig(readApiConfig(dir), row.api);
    if (!cfg || (cfg.codebuddy && !this.codeBuddySource(cfg.codebuddy.accountId))) return null;
    const tag = effectiveApiTag(cfg);
    const models = tag && !cfg.modelsCustom ? this.db.groupModels(tag) : undefined;
    return models ? { ...cfg, models } : cfg;
  }

  private find(id: string): StoredAccount | undefined {
    return this.s.list.find((a) => a.id === id);
  }

  /** 本机默认账号是否被用户显式隐藏（当前本机身份与 hiddenLocalAccounts 一致） */
  private isDefaultHidden(info: LocalInfo = cachedLocalInfo(null)): boolean {
    const hidden = this.record(DEFAULT_ID)?.hiddenIdentity;
    return !!hidden && !differentLocalIdentity(hidden, info);
  }

  /** 本机默认账号是否应在列表与解析中可见：必须本机已登录且未被用户移除（换了另一个本机登录身份时自动失效） */
  isDefaultVisible(info: LocalInfo = cachedLocalInfo(null)): boolean {
    if (!info.loggedIn) return false;
    return !this.isDefaultHidden(info);
  }

  private isStoredLoggedIn(a: Pick<StoredAccount, 'id' | 'dir'>): boolean {
    const meta = this.record(a.id)?.api;
    if (!meta) {
      if (readApiConfig(a.dir)) return false;
      return buildLocalInfo(null, readClaudeJson(a.dir), readJson(path.join(a.dir, '.credentials.json'))).loggedIn;
    }
    const api = joinApiConfig(readApiConfig(a.dir), meta);
    if (api?.codebuddy) return this.deps.codebuddyInfo?.(api.codebuddy.accountId)?.loggedIn === true;
    // 这里判断的是能不能用于 Claude 会话；虚拟机里登录的 Kiro 账号只能用于 Kiro
    if (api?.kiro) return !this.isolated && !isVmKiro(api.kiro);
    return !!api;
  }

  /** 第一个已登录且未停用的可用账号（用于 default 不可见或移除当前账号时的回落） */
  private firstUsableAccount(
    excludeId?: string,
    opts?: { subscriptionOnly?: boolean },
  ): { id: string; dir: string | null } | null {
    if (!this.isolated && excludeId !== DEFAULT_ID && this.isDefaultVisible() && !this.deps.store.isAccountDisabled('claude', DEFAULT_ID)) {
      return { id: DEFAULT_ID, dir: null };
    }
    for (const a of this.s.list) {
      if (a.id === excludeId) continue;
      if (this.isolated && !isIsolatedDir(a.dir, 'claude')) continue;
      if (this.deps.store.isAccountDisabled('claude', a.id)) continue;
      if (!fs.existsSync(a.dir)) continue;
      if (opts?.subscriptionOnly && this.isApi(a.id)) continue;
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
    const id = this.activeId();
    return !id || id === DEFAULT_ID ? null : this.find(id)?.dir ?? null;
  }

  activeId(): string {
    const id = this.s.active;
    if (this.isolated) {
      const found = id ? this.find(id) : undefined;
      if (found && isIsolatedDir(found.dir, 'claude') && !this.deps.store.isAccountDisabled('claude', found.id)) return found.id;
      // 虚拟机模式下没有独立账号时返回空串，绝不落回 default 或本机账号。
      return this.firstUsableAccount()?.id ?? '';
    }
    if (id && this.find(id) && !this.deps.store.isAccountDisabled('claude', id)) return id;
    return this.firstUsableAccount()?.id ?? DEFAULT_ID;
  }

  /** Claude 委派子代理当前选用的默认账号 id（账号不在时回落到第一个可用账号，都没有时退回 'default'） */
  subagentClaudeId(): string {
    const id = this.deps.store.state.delegateDefaultAccounts.claude;
    if (this.isolated) {
      const found = id ? this.find(id) : undefined;
      if (found && isIsolatedDir(found.dir, 'claude') && !this.deps.store.isAccountDisabled('claude', found.id)) return found.id;
      return this.firstUsableAccount(undefined, { subscriptionOnly: true })?.id ?? this.firstUsableAccount()?.id ?? '';
    }
    if (id && this.has(id) && !this.deps.store.isAccountDisabled('claude', id)) return id;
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
    const loggedIn = this.isApi(id) ? !!dir && this.isStoredLoggedIn({ id, dir })
      : checkClaudeLoggedIn(dir, cached?.loggedIn);
    this.loginCache.set(id, { loggedIn, at: now });
    return loggedIn;
  }

  /** 指定账号的主代理空间是否正在进行重新登录（登录期间不得往主空间回写凭据） */
  isLoggingIn(accountId: string): boolean {
    return loginOwners.has(this.loginKey(accountId))
      || !!this.deps.kiroLoggingIn?.(accountId);
  }

  /** 仅供运行和额度事件核对归属。外部切换可能早于观测换代，每次都复核订阅的公开身份。 */
  currentUsageGeneration(id: string): number | undefined {
    const row = this.availableAccount(id);
    if (!row) return;
    if (row.api) {
      // 代理账号只沿用自身的代次，目录里残留的订阅身份与它无关。
      if (id === DEFAULT_ID) return;
      switch (row.api.kind) {
        case 'api': case 'kiro': case 'codebuddy': return row.generation;
        default: return;
      }
    }
    if (!row.identityHash) return;
    const oauth = readClaudeJson(id === DEFAULT_ID ? null : row.dir)?.oauthAccount;
    const hash = localHash(oauthIdentity(oauth));
    return hash === row.identityHash ? row.generation : undefined;
  }

  /** 采集器只读目标账号的本地状态。额度由独立来源补充，列表读取不触发采集。 */
  async observeStatus(id: string, generation: number, signal: AbortSignal): Promise<boolean> {
    if (this.disposed || signal.aborted || this.isLoggingIn(id)) return false;
    const row = this.record(id);
    if (!row || row.disabled || row.generation !== generation) return false;
    const dir = id === DEFAULT_ID ? null : row.dir;
    if (id !== DEFAULT_ID && !dir) return false;
    const at = this.now();
    let cfg: ApiConfig | null = null;
    let apiConflict = false;
    if (row.api) {
      try { cfg = joinApiConfig(await readApiConfigAsync(dir, true), row.api); }
      catch { return false; }
    } else if (dir) {
      // 仅主动采集独立订阅目录时检查混入的 API 配置。只有明确缺失才继续读订阅凭据。
      let stat: fs.Stats | undefined;
      try { stat = await fs.promises.lstat(path.join(dir, API_FILE)); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return false; }
      if (signal.aborted || !this.current(id, generation)) return false;
      if (stat) {
        if (!stat.isFile() || stat.isSymbolicLink()) return false;
        // 文件在检查后消失、不可读或解析失败时保留旧观测，不能据此判定退出。
        try { if (!await readApiConfigAsync(dir, true)) return false; }
        catch { return false; }
        apiConflict = true;
      }
    }
    // SQL 已绑定 API 或确认目录冲突时，都不能从残留的订阅凭据推断登录。
    const info = row.api || apiConflict ? this.apiLocalInfo(cfg, dir) : await observeClaudeFiles(dir);
    if (!info || signal.aborted || !this.current(id, generation)) return false;
    const key = claudeKey(id);
    const revision = this.db.revision;
    const fresh = this.record(id);
    if (!fresh || fresh.generation !== generation || fresh.disabled) return false;
    if (row.api?.kind === 'kiro' && (fresh.api?.kind !== 'kiro' || fresh.dir !== dir || fresh.hiddenIdentity)) return false;
    const previous = fresh.observation;
    if ((previous?.login.checkedAt ?? -1) > at || (previous?.login.checkedAt === at
      && row.observation?.login.checkedAt !== at)) return false;
    const changes: AccountChange[] = [];
    const test = previous?.lastTest;
    const recentlyVerified = !apiConflict && test?.ok && at - test.at < OBSERVATION_TTL_MS;
    if (!fresh.api) {
      const hash = localHash(info);
      if (fresh.hiddenIdentity && !apiConflict) {
        if (!hash || !differentLocalIdentity(fresh.hiddenIdentity, info)) return false;
        changes.push({ op: 'hideLocal', family: 'claude', identity: null, identityHash: hash });
      } else if (info.loggedIn) {
        if (!hash) return false;
        if (hash !== fresh.identityHash) changes.push({ op: 'patch', key, patch: { identityHash: hash } });
      } else if (id !== DEFAULT_ID && hash) {
        // 只有残留资料、凭据暂缺时不拼接另一身份的观测。相同身份仍允许近期实测兜底。
        if (fresh.identityHash !== hash || !recentlyVerified) return false;
      } else if (fresh.identityHash) {
        changes.push({ op: 'patch', key, patch: { identityHash: null } });
      } else if (previous && previous.login.status !== 'loggedOut') {
        changes.push({ op: 'invalidate', key });
      }
    }
    const changedIdentity = changes.length > 0;
    if (changedIdentity) generation++;
    const verified = !row.api && !changedIdentity && recentlyVerified;
    const loggedIn = cfg?.codebuddy ? !!this.codeBuddySource(cfg.codebuddy.accountId)
      && !!this.deps.codebuddyInfo?.(cfg.codebuddy.accountId)?.loggedIn : info.loggedIn || verified;
    changes.push({ op: 'observe', key, generation, value: {
      at, name: info.name, plan: info.plan,
      login: { status: loggedIn ? 'loggedIn' : 'loggedOut',
        ...(info.loggedIn || !verified ? { expiresAt: info.loginExpiresAt } : {}) },
    } });
    if (!fresh.api && !this.noHost(dir) && (loggedIn || previous?.resetProbe)) {
      const enabled = readResetProbeEnabled(dir ?? baseClaudeHome());
      const status = changedIdentity
        ? { enabled, state: 'idle' as const, window: '5h' as const }
        : this.resetProbe.statusOf(id, enabled);
      const change = this.probeChange(id, generation, changedIdentity ? undefined : previous, status, at);
      if (change) changes.push(change);
    }
    if (signal.aborted || !this.current(id, row.generation)) return false;
    const written = !!this.db.write(changes, revision);
    // 提交监听器可能已经换代。SQL 无变化时也需用本次读取为当前服务播种。
    if (row.api?.kind === 'kiro' && dir && this.deps.noteKiroConfig && !(cfg?.kiro && isVmKiro(cfg.kiro)) && !signal.aborted && !this.disposed) {
      try {
        const latest = this.record(id);
        if (latest?.api?.kind === 'kiro' && latest.dir === dir && latest.generation === row.generation
          && !latest.disabled && !latest.hiddenIdentity && !this.isLoggingIn(id)
          && (latest.observation?.login.checkedAt ?? -1) <= at) {
          assertAccountAvailable(this.db, key);
          const legacy = cfg?.kiro ? isLegacyKiro(cfg.kiro) : undefined;
          void Promise.resolve(this.deps.noteKiroConfig(id, dir, row.generation, legacy)).catch(() => {});
        }
      } catch { /* 关库或通知失败不改变已提交的本地观测。 */ }
    }
    if (written && changedIdentity) {
      this.names = null;
      this.clearStatus(id);
      this.notifyChange({ reset: id });
    }
    return written;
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
    if (this.isLoggingIn(id)) return { ok: false, code: 400, error: '该账号正在登录' };
    if (this.isVmKiroAccount(id)) return { ok: false, code: 400, error: VM_KIRO_ONLY };
    if (dir && !this.isStoredLoggedIn({ id, dir })) return { ok: false, code: 400, error: '该账号还没有登录' };
    return { ok: true, dir };
  }

  /** 虚拟机里登录的 Kiro 账号，不能用于 Claude 会话 */
  isVmKiroAccount(id: string): boolean {
    const row = this.record(id);
    if (row?.api?.kind !== 'kiro') return false;
    const kiro = readApiConfig(row.dir)?.kiro;
    return !!kiro && isVmKiro(kiro);
  }

  private availableTarget(id: string): { id: string; dir: string | null } | null {
    const row = this.record(id);
    if (!row || row.disabled || row.hiddenIdentity || this.isLoggingIn(id)) return null;
    try { assertAccountAvailable(this.db, claudeKey(id)); } catch { return null; }
    if (id === DEFAULT_ID) return this.isDefaultVisible() ? { id, dir: null } : null;
    const dir = row.dir;
    if (!dir || !fs.existsSync(dir)) return null;
    if (row.api) {
      const cfg = this.resolveApi(id, dir);
      if (!cfg || (cfg.kiro && (this.isolated || isVmKiro(cfg.kiro)))
        || (cfg.codebuddy && !this.deps.codebuddyInfo?.(cfg.codebuddy.accountId)?.loggedIn)) return null;
    } else if (!this.isStoredLoggedIn({ id, dir })) return null;
    return { id, dir };
  }

  /** 仅未绑定的会话跟随 active；失效绑定必须由用户显式重选。 */
  resolve(sessionId: string): { id: string; dir: string | null } {
    const bound = this.s.sessions[sessionId];
    const id = bound || this.activeId();
    const target = this.availableTarget(id);
    if (!target) throw new HttpError(409, '会话账号不可用，请重新选择账号');
    return target;
  }

  /** 仅复制本地历史时允许未绑定且没有可用账号；已有绑定仍按运行路径严格校验。 */
  resolveForFork(sessionId: string): { id: string; dir: string | null } | null {
    if (this.boundAccount(sessionId) !== null) return this.resolve(sessionId);
    return this.availableTarget(this.activeId());
  }

  private usableCache = new Map<string, { ok: boolean; at: number }>();

  /** 目录在 + 已登录（短时缓存） */
  private fileUsable(id: string, dir: string | null): boolean {
    const now = Date.now();
    const c = this.usableCache.get(id);
    if (c && now - c.at < USABLE_TTL_MS) return c.ok;
    const ok = dir === null ? this.isDefaultVisible() : fs.existsSync(dir) && this.isStoredLoggedIn({ id, dir });
    this.usableCache.set(id, { ok, at: now });
    return ok;
  }

  /** 保留历史绑定，调用方可用 sessionAccountState 判断是否需要重选。 */
  boundAccount(sessionId: string): string | null {
    return this.s.sessions[sessionId] ?? null;
  }

  /** 会话摘要展示用：会话有绑定且绑定的账号已不存在（含被隐藏的 default）时 missing=true 且保留原绑定 id */
  sessionAccountState(sessionId: string): { id: string; missing: boolean } {
    const bound = this.s.sessions[sessionId];
    if (!bound) return { id: this.activeId(), missing: false };
    const row = this.record(bound);
    if (!row || row.hiddenIdentity || row.disabled || this.isLoggingIn(bound)) return { id: bound, missing: true };
    try { assertAccountAvailable(this.db, claudeKey(bound)); } catch { return { id: bound, missing: true }; }
    const dir = bound === DEFAULT_ID ? null : row.dir;
    return { id: bound, missing: (!dir && bound !== DEFAULT_ID) || !this.fileUsable(bound, dir)
      || (!!row.api?.codebuddyAccountId && !this.codeBuddySource(row.api.codebuddyAccountId)) };
  }

  /** 显式改绑先校验目标，包括重复选择原绑定的情况。 */
  bind(sessionId: string, accountId: string): void {
    if (!this.availableTarget(accountId)) throw new HttpError(409, '会话账号不可用，请重新选择账号');
    if (this.s.sessions[sessionId] === accountId) return;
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
    const changes: AccountChange[] = [];
    const active = this.s.active && this.find(this.s.active);
    if (!active || !fs.existsSync(active.dir) || this.deps.store.isAccountDisabled('claude', active.id)) {
      const next = this.firstUsableAccount()?.id ?? null;
      const id = next === DEFAULT_ID ? null : next;
      if (id !== this.s.active) changes.push({ op: 'active', family: 'claude', id });
    }
    for (const g of ['claude', 'api', 'kiro', 'kirocli'] as const) {
      const subId = this.deps.store.state.delegateDefaultAccounts[g];
      if (!subId || subId === DEFAULT_ID) continue;
      const subMainDir = this.dirFor(subId);
      if (!subMainDir || !fs.existsSync(subMainDir)) {
        changes.push({ op: 'delegate', group: g, id: null });
      }
    }
    if (changes.length) this.db.write(changes);
    setActiveConfigDir(this.activeDir());
    // 启动时所有账号都还没有进程：逐个补链接并同步 MCP（不只当前账号，并行运行的账号早就可能与主文件漂移）
    const initIds = [...(this.isDefaultVisible() ? [DEFAULT_ID] : []), ...this.s.list.map((a) => a.id)];
    for (const id of initIds) {
      const d = this.dirFor(id);
      if (d === undefined) continue;
      if (d && !fs.existsSync(d)) continue; // 目录没了的账号别在 prepare 里把它重建出来
      if ((this.deps.processes?.(id) ?? 0) === 0) this.prepare(id);
      // 恢复 Claude 订阅账号的重置探测开关
      const row = this.probeAccount(id);
      if (row) {
        const enabled = readResetProbeEnabled(d ?? baseClaudeHome());
        const info = enabled && !readApiConfig(d)
          ? buildLocalInfo(null, readClaudeJson(d), readJson(path.join(d ?? baseClaudeHome(), '.credentials.json'))) : null;
        const hash = info?.loggedIn ? localHash(info) : null;
        if (info?.loggedIn && (!row.identityHash || row.identityHash === hash)) {
          // 旧库首次确认身份会换代。在恢复已开启的计划前完成，避免随后的登录采集取消刚恢复的任务。
          if (hash && !row.identityHash) {
            const key = claudeKey(id);
            const revision = this.db.revision;
            if (this.probeAccount(id)?.generation !== row.generation) continue;
            this.db.write([
              { op: 'patch', key, patch: { identityHash: hash } },
              { op: 'observe', key, generation: row.generation + 1, value: {
                at: this.now(), name: info.name, plan: info.plan,
                login: { status: 'loggedIn', expiresAt: info.loginExpiresAt },
              } },
            ], revision);
          }
          if (this.probeAccount(id)?.generation === row.generation + (hash && !row.identityHash ? 1 : 0)) {
            this.resetProbe.setEnabled(id, true);
          }
        } else if (enabled || row.observation?.resetProbe) {
          const change = this.probeChange(id, row.generation, row.observation,
            { enabled, state: 'idle', window: '5h' }, this.now());
          if (change) this.db.write([change]);
        }
      }
    }
  }

  /**
   * 账号没有 claude 进程时调用（启动它的第一个会话进程前）：先尝试把子代理空间刷新后的凭据回写到主空间，
   * 再补链接（有的程序会把链接换成真实文件）并同步 MCP 配置。任何错误都吞掉，不影响启动会话。
   */
  prepare(accountId: string): void {
    const dir = this.dirFor(accountId);
    if (dir && this.noHost(dir)) return;
    this.syncSubagentBack(accountId, { silent: true });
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
    if (this.noHost(mainDir)) return null;
    const row = this.record(accountId);
    if (!row || row.disabled || row.hiddenIdentity || mainDir === undefined || this.isLoggingIn(accountId)
      || (row.api && !this.resolveApi(accountId, mainDir))) return null;
    assertAccountAvailable(this.db, claudeKey(accountId));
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
    if (mainDir === undefined || this.noHost(mainDir)) return false;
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

  /** 默认只选 Claude 订阅。旧 HTTP 入口兼容主族其他类型，但只能写入账号实际所属组。 */
  setSubagentClaude(id: string, source?: 'legacy-http'): AccountList {
    const row = this.record(id);
    if (!row || row.hiddenIdentity) throw new HttpError(404, '账号不存在');
    if (row.disabled) throw new HttpError(400, '账号已停用');
    if (!this.availableTarget(id)) {
      if (id === DEFAULT_ID) throw new HttpError(404, '账号不存在');
      if (!row.dir || !fs.existsSync(row.dir)) throw new HttpError(410, '账号的配置目录不存在了，请移除后重新添加');
      throw new HttpError(400, this.isVmKiroAccount(id) ? VM_KIRO_ONLY : '该账号还没有登录');
    }
    if (row.api && source !== 'legacy-http') throw new HttpError(400, '请选择 Claude 订阅账号');
    const group = row.api?.kind === 'kiro' ? 'kiro' : row.api ? 'api' : 'claude';
    this.db.write([{ op: 'delegate', group, id }]);
    if (group === 'claude') this.subagentClaudeError = null;
    this.notifyChange({ notify: 'refresh' });
    return this.listReceipt();
  }

  /**
   * 同步会写主文件：默认账号有进程在跑时跳过（避免与它的 CLI 写入冲突），记入 pendingSync，
   * 等默认账号进程数归零时由 onProcessesIdle 补做。
   */
  private sync(dir: string): void {
    if (this.noHost(dir)) return;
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

  private listMetadata() {
    const { groups, accounts } = this.db.snapshot();
    const metadata = new Map<string, AccountApi>();
    for (const row of accounts) if (row.family === 'claude' && row.api) metadata.set(row.id, row.api);
    return { groups, metadata };
  }

  /** 只有 SQL 和文件都没有 API 配置时才读订阅。单边存在或不匹配时按未登录展示。 */
  private listApiInfo(dir: string, meta: AccountApi | undefined, file: ApiConfig | null, groups?: ApiGroupMaps) {
    if (!meta && !file) return null;
    const own = joinApiConfig(file, meta);
    const api = groups ? withEffectiveModels(own, groups) : own;
    return { api, info: this.apiLocalInfo(api, dir) };
  }

  /** 把所有账号按真实身份分为「列表保留项」与「去重隐藏项」；优先级 当前账号 > 默认账号 > 最早添加 */
  private partition(dedupe = false) {
    const def = localInfo(null);
    // 去重只需要本族身份，不读取其它族或类型组，也不解析生效映射。
    const view = dedupe ? null : this.listMetadata();
    const groups = view?.groups ?? {};
    const items = this.s.list.map((a) => {
      const meta = view ? view.metadata.get(a.id) : this.record(a.id)?.api;
      const entry = this.listApiInfo(a.dir, meta, readApiConfig(a.dir), view?.groups);
      return entry ? { a, ...entry } : { a, api: null, info: subscriptionInfo(a.dir) };
    });
    return this.partitionRows(def, items, groups);
  }

  private async partitionAsync() {
    const { groups, metadata } = this.listMetadata();
    const [def, items] = await Promise.all([
      localInfoAsync(null),
      mapLimited([...this.s.list], 8, async (a) => {
        const entry = this.listApiInfo(a.dir, metadata.get(a.id), await readApiConfigAsync(a.dir), groups);
        return entry ? { a, ...entry } : { a, api: null, info: await localInfoAsync(a.dir, null) };
      }),
    ]);
    return this.partitionRows(def, items, groups);
  }

  private partitionRows(
    def: LocalInfo,
    items: Array<{ a: StoredAccount; info: LocalInfo; api: ApiConfig | null }>,
    groups: ApiGroupMaps,
  ) {
    const active = this.activeId();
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
        const email = kiroEmail(api.kiro) ?? null;
        Object.assign(e, {
          name: a.label || email || 'Kiro',
          plan: 'Kiro',
          kiro: {
            method: api.kiro.method,
            ...(isVmKiro(api.kiro) && { vm: true }),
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
    return { kept: kept.map((r) => r.entry), hiddenIds, byKind, groups };
  }

  /** 已有的 Kiro 账号里有没有这个登录邮箱（except 是自己，重新登录时排除） */
  kiroEmailTaken(email: string, except?: string): boolean {
    const want = email.trim().toLowerCase();
    if (!want) return false;
    return this.db.byClaudeKind('kiro').some(({ id }) => {
      if (id === except) return false;
      const k = readApiConfig(this.record(id)?.dir)?.kiro;
      return !!k && isVmKiro(k) === this.isolated && kiroEmail(k)?.trim().toLowerCase() === want;
    });
  }

  private formatList({ kept, hiddenIds, byKind, groups }: ReturnType<Accounts['partition']>): AccountList {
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
        if (e.loggedIn && !this.noHost(this.dirFor(e.id))) e.resetProbe = this.resetProbe.statusOf(e.id);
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

  /** 增量回执会直接丢弃旧列表。只有旧调用方读取或序列化回执时才生成一次。 */
  private listReceipt(): AccountList {
    let value: AccountList | undefined;
    const read = () => value ??= this.list();
    return {
      get list() { return read().list; },
      get login() { return read().login; },
      get duplicates() { return read().duplicates; },
      get duplicateKinds() { return read().duplicateKinds; },
      get apiGroups() { return read().apiGroups; },
      get subagent() { return read().subagent; },
    };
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
   * 设置新会话默认账号（active）。不停任何进程、不打断任何会话、不整页刷新，
   * 只写 active、更新当前配置目录并通知前端重新拉取账号列表。已经是默认账号时什么都不做。
   */
  setDefaultAccount(id: string): void {
    const dir = this.dirOf(id);
    if (this.deps.store.isAccountDisabled('claude', id)) throw new HttpError(400, '该账号已停用，先启用再使用');
    if (dir && !fs.existsSync(dir)) throw new HttpError(410, '账号的配置目录不存在了，请移除后重新添加');
    if (id === this.activeId() && (this.s.active || DEFAULT_ID) === id) return;
    if (!this.fileUsable(id, dir)) throw new HttpError(400, '该账号还没有登录');
    this.db.write([{ op: 'active', family: 'claude', id: id === DEFAULT_ID ? null : id }]);
    setActiveConfigDir(dir);
    this.notifyChange({ notify: 'refresh' });
  }

  setLabel(id: string, label: unknown): void {
    const a = this.find(id);
    if (!a) throw new HttpError(404, '账号不存在');
    this.db.write([{ op: 'patch', key: claudeKey(id), patch: { label: cleanLabel(label) } }]);
    this.names = null;
  }

  /** 是否 API 账号（含 Kiro 账号：没有 Claude 订阅额度，也不需要 claude.ai 登录） */
  isApi(id: string): boolean {
    return !!this.record(id)?.api;
  }

  /** 是否 Kiro 账号 */
  isKiro(id: string): boolean {
    return this.record(id)?.api?.kind === 'kiro';
  }

  /** API 接入账号（普通 API / Kiro / CodeBuddy 主账号）的生效类型标签；不是 API 账号或无类型返回 null */
  apiTagOf(id: string): string | null {
    const api = this.record(id)?.api;
    if (!api) return null;
    if (api.tag !== undefined) return api.tag || null;
    return api.kind === 'kiro' ? 'kiro' : api.kind === 'codebuddy' ? 'wb' : null;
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
    const api = this.record(id)?.api;
    if (!api) throw new HttpError(400, '该账号不是 API 账号');
    if (api.tag === t) return;
    const current = this.apiTagOf(id);
    const mapping = (tag: string | null) => (tag ? this.db.groupModels(tag) : undefined) ?? api.models;
    const changed = !(api.modelsCustom && api.models) && JSON.stringify(mapping(current)) !== JSON.stringify(mapping(t));
    if (changed) {
      const running = this.deps.running(id);
      if (running > 0) throw new HttpError(409, `该账号有 ${running} 个会话正在执行，请等它们结束后再修改类型`);
    }
    this.db.write([{ op: 'api', key: claudeKey(id), config: { ...api, tag: t } }]);
    if (changed && (this.deps.processes?.(id) ?? 0) > 0) void this.deps.stop((x) => x === id);
    this.notifyChange({ reset: id, notify: 'refresh' });
  }

  /** 某个类型下的 API 接入账号（含停用的）：id、目录与配置 */
  private apiGroupMembers(tag: string): Array<{ id: string; dir: string; cfg: ApiConfig }> {
    const out: Array<{ id: string; dir: string; cfg: ApiConfig }> = [];
    for (const key of this.db.byTag(tag)) {
      const a = this.db.get(key);
      if (!a?.dir) continue;
      const cfg = joinApiConfig(readApiConfig(a.dir), a.api);
      if (cfg) out.push({ id: a.id, dir: a.dir, cfg });
    }
    return out;
  }

  /** 组映射编辑用：当前组映射、成员数、可选模型（成员各自来源 / 服务商的模型列表合并，拉不到的忽略） */
  async apiGroupModelMap(tagRaw: unknown): Promise<{ tag: string; models: ApiModelMap | null; members: number; options: string[] }> {
    const tag = normalizeApiTag(tagRaw);
    if (!tag) throw new HttpError(400, '类型不合法');
    const members = this.apiGroupMembers(tag);
    const options = new Set<string>();
    await mapLimited(members, 4, async (m) => {
      if (this.noHost(m.dir)) return;
      try {
        const src = this.modelMapSourceOf(m.cfg);
        const list = src ? await src.list(m.id) : (await this.modelList({ id: m.id })).models;
        for (const x of list) options.add(x);
      } catch { /* 拉不到就少一些候选 */ }
    });
    return { tag, models: this.db.groupModels(tag) ?? null, members: members.length, options: [...options] };
  }

  /**
   * 设置 / 清除类型组的共享模型映射（models = null 清除），不改任何账号的配置文件。
   * 受影响的账号 = 组内没有单独配置映射的账号；它们有执行中的会话就拒绝，空闲的进程停掉让新映射生效。
   */
  saveApiGroupModelMap(tagRaw: unknown, models: unknown): Promise<void> {
    return this.serial(async () => {
      const tag = normalizeApiTag(tagRaw);
      if (!tag) throw new HttpError(400, '类型不合法');
      const map = models === null ? null : normalizeModelMap(models);
      if (models !== null && !map) throw new HttpError(400, '模型映射是空的；要清除组映射请用「清除分组映射」');
      const affected = this.db.byTag(tag, true);
      for (const m of affected) {
        const running = this.deps.running(m.id);
        if (running > 0) throw new HttpError(409, `组内有账号正在执行会话（${running} 个），请等它们结束后再修改分组映射`);
      }
      if (!this.db.write([{ op: 'groupModels', tag, models: map }])) return;
      for (const m of affected) {
        await this.stopAccountProcesses(m.id);
        this.notifyChange({ reset: m.id });
      }
      this.notifyChange({ notify: 'refresh' });
    });
  }

  /** 全部 Kiro 账号列表（供 KiroService 管理代理和总状态） */
  listKiroAccounts(): Array<{ id: string; dir: string; label: string }> {
    const out: Array<{ id: string; dir: string; label: string }> = [];
    for (const { id } of this.db.byClaudeKind('kiro')) {
      const a = this.record(id);
      if (a?.dir && readApiConfig(a.dir)?.kiro) out.push({ id, dir: a.dir, label: a.label || 'Kiro' });
    }
    return out;
  }

  /** 为新 Kiro 账号分配并准备目录（建共享链接与 MCP 同步） */
  allocateKiroDir(): { id: string; dir: string } {
    if (this.isolated) throw new HttpError(409, '桥接账号不能在虚拟机里使用');
    const id = this.newAccountId(accountsRoot());
    const dir = path.join(accountsRoot(), id);
    if (isIsolatedDir(dir, 'claude')) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      return { id, dir };
    }
    if (ensureLinks(baseClaudeHome(), dir).includes('projects')) {
      this.discardDir(dir);
      throw new HttpError(500, '无法在账号目录里创建共享链接');
    }
    this.sync(dir);
    return { id, dir };
  }

  /** 虚拟机模式：只登记独立目录，不启动进程、不发请求；选好网络后再登录 */
  createPendingKiro(method: KiroVmMeta['method'], label?: unknown): string {
    if (this.disposed) throw new HttpError(409, '服务已关闭');
    if (!this.isolated) throw new HttpError(400, '仅虚拟机模式支持创建待登录账号');
    const root = isolatedAccountsRoot('kirocli');
    const id = this.newAccountId(root);
    const dir = path.join(root, id);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeApiConfig(dir, { baseUrl: '', apiKey: '', authType: 'apiKey', kiro: { method, cli: true } });
      this.commitNewKiro(id, dir, typeof label === 'string' ? label : '');
    } catch (e) {
      this.discardDir(dir);
      if (e instanceof HttpError) throw e;
      throw new HttpError(500, '无法创建待登录账号');
    }
    return id;
  }

  /** CodeBuddy 主代理账号（网关按内部 key 找绑定的 CodeBuddy 账号用） */
  codebuddyMainAccounts(): Array<{ id: string; dir: string }> {
    const out: Array<{ id: string; dir: string; position: number }> = [];
    for (const source of this.deps.store.state.codebuddyAccounts.list) {
      for (const { id } of this.db.byCodeBuddyReference(source.id)) {
        const a = this.record(id);
        if (a?.dir && a.api?.codebuddyAccountId === source.id && joinApiConfig(readApiConfig(a.dir), a.api)) {
          out.push({ id, dir: a.dir, position: a.position });
        }
      }
    }
    return out.sort((a, b) => a.position - b.position).map(({ id, dir }) => ({ id, dir }));
  }

  /**
   * 用一个已登录的 CodeBuddy 账号生成主代理账号（不需要登录）：准备目录、写 cosyee-api.json、登记。
   * 同一个 CodeBuddy 账号已经生成过就直接返回原来的 id。
   */
  addCodeBuddyMain(codebuddyAccountId: string, label: string, apiKey: string, models: ApiModelMap): Promise<string> {
    return this.serial(async () => {
      if (this.isolated) throw new HttpError(409, '桥接账号不能在虚拟机里使用');
      const source = this.codeBuddySource(codebuddyAccountId);
      if (!source) throw new HttpError(409, 'CodeBuddy 来源账号不可用');
      const base = this.deps.codebuddyBaseUrl?.();
      if (!base) throw new HttpError(500, 'CodeBuddy 网关没有启用');
      const [existing] = this.db.byCodeBuddyReference(codebuddyAccountId);
      if (existing) return existing.id;
      const { id, dir } = this.allocateKiroDir();
      try {
        writeApiConfig(dir, { baseUrl: base, apiKey, authType: 'apiKey', codebuddy: { accountId: codebuddyAccountId } });
        this.commitNewKiro(id, dir, label || this.deps.codebuddyInfo?.(codebuddyAccountId)?.name || '', models, source);
      } catch {
        this.discardDir(dir);
        throw new HttpError(500, '无法登记 CodeBuddy 账号');
      }
      return id;
    });
  }

  private codeBuddySource(id: string) {
    if (!ACCOUNT_ID_RE.test(id)) return;
    const key = { family: 'codebuddy' as const, id };
    try { assertAccountAvailable(this.db, key); } catch { return; }
    const source = this.db.get(key);
    return source && source.removedAt === null && !source.disabled && !source.hiddenIdentity ? source : undefined;
  }

  /** 启动前只同步已登记的 CodeBuddy 主账号，来源失效时不写入。 */
  syncCodeBuddyBaseUrl(dir: string): void {
    const [key] = this.db.byDir(dir);
    if (key?.family !== 'claude') return;
    const row = this.record(key.id);
    if (!row?.dir || row.api?.kind !== 'codebuddy') return;
    const cfg = joinApiConfig(readApiConfig(row.dir), row.api);
    if (!cfg?.codebuddy || !this.codeBuddySource(cfg.codebuddy.accountId)) return;
    const base = this.deps.codebuddyBaseUrl?.();
    if (!base || cfg.baseUrl === base) return;
    writeApiConfig(row.dir, { ...cfg, baseUrl: base });
  }

  /** 校验并返回已有 Kiro 账号的目录 */
  existingKiroDir(id: string): string {
    if (id === DEFAULT_ID) throw new HttpError(400, '默认账号不是 Kiro 账号');
    const a = this.record(id);
    if (!a?.dir) throw new HttpError(404, '账号不存在');
    if (a.api?.kind !== 'kiro') throw new HttpError(400, '该账号不是 Kiro 账号');
    assertAccountAvailable(this.db, claudeKey(id));
    return a.dir;
  }

  /** 停止单个账号的空闲 claude 进程（供 Kiro 重新登录前调用） */
  async stopAccountProcesses(id: string): Promise<void> {
    if ((this.deps.processes?.(id) ?? 0) > 0) await this.deps.stop((x) => x === id);
  }

  /** Kiro 新账号登录成功后登记 */
  commitNewKiro(id: string, dir: string, label: string, models?: ApiModelMap, expectedSource?: Pick<AccountRecord, 'id' | 'generation'>): void {
    const cfg = readApiConfig(dir);
    if (!cfg?.kiro && !cfg?.codebuddy) throw new HttpError(400, '账号配置不完整');
    const revision = this.db.revision;
    if (cfg.codebuddy || expectedSource) {
      const source = cfg.codebuddy && this.codeBuddySource(cfg.codebuddy.accountId);
      if (!source || (expectedSource && (source.id !== expectedSource.id || source.generation !== expectedSource.generation))) {
        throw new HttpError(409, 'CodeBuddy 来源账号不可用');
      }
    }
    const inDefaultRoot = pathKey(dir) === pathKey(path.join(accountsRoot(), id));
    const inIsolatedRoot = isIsolatedDir(dir, cfg.kiro && isVmKiro(cfg.kiro) ? 'kirocli' : 'claude') && pathKey(path.basename(dir)) === pathKey(id);
    if (!ACCOUNT_ID_RE.test(id) || Object.values(this.s.sessions).includes(id)
      || (!inDefaultRoot && !inIsolatedRoot) || this.db.hasReservedDir(dir)
      || this.db.hasReservedId(claudeKey(id))) throw new HttpError(409, '账号目录或标识已占用');
    const api = projectApi({ ...cfg, models });
    const at = this.now();
    this.db.write([
      { op: 'add', family: 'claude', account: { id, label: cleanLabel(label), dir, createdAt: at }, api },
      ...(cfg.kiro && isVmKiro(cfg.kiro)
        ? [{ op: 'observe' as const, key: claudeKey(id), generation: 1, value: { at, login: { status: 'loggedOut' as const } } }] : []),
    ], revision);
    this.names = null;
    this.notifyChange({ notify: 'refresh' });
  }

  /** Kiro 重新登录成功后更新备注并重置缓存 */
  commitReloginKiro(id: string, label?: string, models?: ApiModelMap, generation?: number): void {
    const row = this.record(id);
    if (!row?.dir || row.api?.kind !== 'kiro') throw new HttpError(404, 'Kiro 账号不存在');
    if (generation !== undefined && row.generation !== generation) throw new HttpError(409, '账号状态已变化');
    const cfg = readApiConfig(row.dir);
    if (!cfg?.kiro) throw new HttpError(400, 'Kiro 账号配置不完整');
    const key = claudeKey(id);
    const api = projectApi({ ...cfg, tag: row.api.tag, modelsCustom: row.api.modelsCustom,
      models: row.api.modelsCustom ? row.api.models : models ?? row.api.models });
    const changes: AccountChange[] = [{ op: 'api', key, config: api }];
    if (api.kiroMethod === row.api.kiroMethod && api.kiroEmail === row.api.kiroEmail &&
      api.origin === row.api.origin && api.authType === row.api.authType) changes.push({ op: 'invalidate', key });
    if (label !== undefined) changes.push({ op: 'patch', key, patch: { label: cleanLabel(label) } });
    if (isVmKiro(cfg.kiro)) {
      const at = this.now();
      const loggedIn = this.kiroLoggedIn(row.dir, cfg.kiro);
      changes.push({ op: 'observe', key, generation: row.generation + 1, value: {
        at, name: 'Kiro', plan: 'Kiro', login: { status: loggedIn ? 'loggedIn' : 'loggedOut', ...(loggedIn && { lastLoginAt: at }) },
      } });
    }
    this.db.write(changes);
    this.clearStatus(id);
    this.names = null;
    this.notifyChange({ reset: id, notify: 'refresh' });
  }

  /** Kiro 模型映射重新拉取后变了：作废该账号的模型缓存并通知前端刷新 */
  kiroModelsChanged(id: string, models?: ApiModelMap, generation?: number): void {
    const row = this.record(id);
    if (row?.api?.kind !== 'kiro' || row.api.modelsCustom || row.disabled || this.isLoggingIn(id)
      || (generation !== undefined && row.generation !== generation)) return;
    if (models && !this.db.write([{ op: 'api', key: claudeKey(id), config: { ...row.api, models } }])) return;
    this.notifyChange({ reset: id, notify: 'refresh' });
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
    const source = this.modelMapSourceOf(this.resolveApi(id, a.dir));
    if (!source) throw new HttpError(400, '该账号没有可编辑的模型映射');
    return { dir: a.dir, source };
  }

  /** 映射表下拉用：来源信息 + 可选模型 id */
  async modelMapOptions(id: string): Promise<ModelMapOptions> {
    const { dir, source } = this.modelMapTarget(id);
    if (this.noHost(dir)) throw new HttpError(400, '虚拟机模式下请手动填写模型');
    return { source: { label: source.label, autoUpdates: source.autoUpdates }, models: await source.list(id) };
  }

  /**
   * 手动设置账号的模型映射（写 modelsCustom 标记，之后来源的自动更新不再覆盖）；
   * models = null 表示恢复自动 / 默认：先清掉自定义标记，再让来源恢复。
   * 有执行中的会话就拒绝；空闲的进程先停掉（环境变量还是旧映射）。
   */
  async saveModelMap(id: string, models: unknown): Promise<void> {
    const { dir, source } = await this.serial(async () => {
      const { dir, source } = this.modelMapTarget(id);
      const map = models === null ? null : normalizeModelMap(models);
      if (models !== null && !map) throw new HttpError(400, '模型映射是空的；要回到自动或默认映射请用「恢复自动」「恢复默认」按钮');
      const running = this.deps.running(id);
      if (running > 0) throw new HttpError(409, `该账号有 ${running} 个会话正在执行，请等它们结束后再修改`);
      const generation = this.record(id)?.generation;
      await this.stopAccountProcesses(id);
      const row = this.record(id);
      if (!row?.api || row.generation !== generation || this.deps.running(id)) throw new HttpError(409, '账号状态已变化');
      const cur = joinApiConfig(readApiConfig(dir), row.api);
      if (!cur || !source.match(cur)) throw new HttpError(400, '该账号没有可编辑的模型映射');
      const { modelsCustom: _drop, models: _old, ...rest } = row.api;
      this.db.write([{ op: 'api', key: claudeKey(id), config: map ? { ...rest, models: map, modelsCustom: true } : rest }]);
      this.notifyChange({ reset: id, notify: 'refresh' });
      return { dir, source };
    });
    if (models === null && !this.noHost(dir)) await source.restore(id);
  }

  /** 把账号的模型映射换成 map（不设自定义标记）：来源「恢复默认」时用 */
  replaceModelMap(id: string, map: ApiModelMap): Promise<void> {
    return this.serial(async () => {
      this.modelMapTarget(id);
      const cur = this.record(id)!.api!;
      if (cur.modelsCustom) return;
      this.db.write([{ op: 'api', key: claudeKey(id), config: { ...cur, models: map } }]);
      this.notifyChange({ reset: id, notify: 'refresh' });
    });
  }

  /** 只有余额同步在复核原代次、凭据归属和同一绑定后才传入 generation。 */
  kiroInfoChanged(id?: string, generation?: number): void {
    if (this.disposed || (!id && generation !== undefined)) return;
    if (id) {
      const row = this.availableAccount(id);
      if (id === DEFAULT_ID || row?.api?.kind !== 'kiro' || !row.dir
        || (generation !== undefined && row.generation !== generation)) return;
      const cfg = readApiConfig(row.dir);
      if (!cfg?.kiro || isLegacyKiro(cfg.kiro)) return;
      if (generation !== undefined && cfg.kiro.method !== row.api.kiroMethod) return;
      const { kiroEmail } = projectApi(cfg);
      if (!kiroEmail || kiroEmail === row.api.kiroEmail) return;
      const key = claudeKey(id);
      const change: AccountChange = generation === undefined
        ? { op: 'api', key, config: { ...row.api, kiroEmail } }
        : { op: 'kiroEmail', key, generation, email: kiroEmail };
      if (!this.db.write([change])) return;
    }
    this.notifyChange({ notify: 'refresh' });
  }

  /** Kiro 登录失败时清理未登记的新目录 */
  discardKiroDir(dir: string): void {
    this.discardDir(dir);
  }

  /** origin 仅限定候选。完整路径与凭据在原目录比较，空地址不等同于显式官方域名。 */
  private assertApiUnique(cfg: ApiConfig, api: AccountApi, except?: string): void {
    for (const { id } of this.db.byApiOrigin(api.origin ?? null)) {
      if (id === except) continue;
      const row = this.record(id);
      if (row?.api?.kind !== 'api' || row.api.origin !== api.origin) continue;
      const other = joinApiConfig(readApiConfig(row.dir), row.api);
      if (other && other.baseUrl === cfg.baseUrl && other.apiKey === cfg.apiKey) {
        throw new HttpError(409, '这个 Base URL 和 API Key 已经添加过了');
      }
    }
  }

  /** 只允许编辑仍在库中的普通 API 账号。托管网关的内部密钥不参与表单请求。 */
  private editableApi(id: unknown) {
    if (typeof id !== 'string') throw new HttpError(400, 'id 不合法');
    if (id === DEFAULT_ID) throw new HttpError(400, '默认账号不能改成 API 账号');
    const row = this.record(id);
    if (!row?.dir) throw new HttpError(404, '账号不存在');
    if (row.api?.kind === 'kiro') throw new HttpError(400, 'Kiro 账号不能通过 API 账号接口修改');
    if (row.api?.kind === 'codebuddy') throw new HttpError(400, 'CodeBuddy 主代理账号不能通过 API 账号接口修改');
    if (!row.api) throw new HttpError(400, '该账号不是 API 账号');
    assertAccountAvailable(this.db, claudeKey(id));
    const old = joinApiConfig(readApiConfig(row.dir), row.api);
    if (!old) throw new HttpError(400, '账号配置不可用');
    return { id, dir: row.dir, generation: row.generation, api: row.api, old };
  }

  /** 兼容端点的每次尝试都检查原代次，不允许携带认证头跟随重定向。 */
  async modelList(opts: ApiTargetInput & { id?: unknown }): Promise<ApiModelListing> {
    const account = opts.id == null ? undefined : this.editableApi(opts.id);
    if (this.noHost(account?.dir)) {
      throw new HttpError(400, '虚拟机模式下请手动填写模型');
    }
    const blocked = account && this.deps.hostBlocked?.(account.id);
    if (blocked) throw new HttpError(409, blocked);
    const cfg = apiTarget(opts, account?.old);
    const valid = () => !account || this.current(account.id, account.generation);
    try {
      const { url, models } = await fetchModelList(cfg, (input, init) => {
        if (!valid()) throw new HttpError(409, '账号状态已变化');
        return fetch(input, { ...init, redirect: 'error' });
      });
      if (valid()) {
        // 上游返回的模型 id 也可能回显请求地址或认证值。
        return { url: new URL(url).origin, models: models.filter(id => !id.includes('://') && !id.includes(cfg.apiKey)) };
      }
    } catch {
      if (valid()) throw new HttpError(502, '拉取模型列表失败');
    }
    throw new HttpError(409, '账号状态已变化');
  }

  /**
   * 添加（不传 id）或修改 API 账号。只在地址不变时允许留空密钥。
   * 修改时该账号有执行中的会话就拒绝；空闲的进程先停掉（它们的环境变量还是旧配置），下次启动用新配置。
   */
  saveApi(opts: ApiTargetInput & { id?: unknown; label?: unknown; models?: unknown; tag?: unknown }): Promise<string> {
    return this.serial(async () => {
      // 没传 models = 沿用原来的（改 Key 时前端可以不带映射）；传了就整体替换
      const models = opts.models === undefined ? undefined : normalizeModelMap(opts.models);
      // 没传 tag = 沿用；传了（含空 = 清空）就按传的
      const tagGiven = opts.tag !== undefined && opts.tag !== null;
      const tag = tagGiven ? normalizeApiTag(opts.tag) : null;
      if (tagGiven && tag === null) throw new HttpError(400, '类型不合法：只能用小写字母、数字、- 和 _，最多 16 个字符');

      if (opts.id !== undefined && opts.id !== null) {
        const a = this.editableApi(opts.id);
        const { old } = a;
        const running = this.deps.running(a.id);
        if (running > 0) throw new HttpError(409, `该账号有 ${running} 个会话正在执行，请等它们结束后再修改`);
        const next = apiTarget(opts, old);
        const addressChanged = old.apiKey !== next.apiKey || old.baseUrl !== next.baseUrl;
        const credentialsChanged = addressChanged || old.authType !== next.authType;
        const key = claudeKey(a.id);
        const api = projectApi({
          ...next, tag: tag ?? a.api.tag,
          models: opts.models === undefined ? a.api.models : models ?? undefined,
          modelsCustom: opts.models === undefined ? a.api.modelsCustom : models ? true : undefined,
        });
        const changes: AccountChange[] = [{ op: 'api', key, config: api }];
        if (credentialsChanged && api.origin === a.api.origin && api.authType === a.api.authType) {
          changes.push({ op: 'invalidate', key });
        }
        if (opts.label !== undefined) changes.push({ op: 'patch', key, patch: { label: cleanLabel(opts.label) } });
        const checkedRevision = addressChanged ? this.db.revision : undefined;
        if (addressChanged) this.assertApiUnique(next, api, a.id);
        try { await this.stopAccountProcesses(a.id); }
        catch { throw new HttpError(500, '无法停止账号进程'); }
        const revision = this.db.revision;
        const latest = this.record(a.id);
        const file = path.join(a.dir, API_FILE);
        const current = readApiConfig(a.dir);
        if (!latest || latest.generation !== a.generation || JSON.stringify(latest.api) !== JSON.stringify(a.api)
          || !current || current.apiKey !== old.apiKey || current.baseUrl !== old.baseUrl || current.kiro || current.codebuddy
          || this.deps.running(a.id) || this.testing.has(a.id) || accountUseCount(this.db, key, 'operation') > 0) {
          throw new HttpError(409, '账号状态已变化');
        }
        assertAccountAvailable(this.db, key);
        if (addressChanged && revision !== checkedRevision) this.assertApiUnique(next, api, a.id);
        let original: Buffer | undefined;
        if (credentialsChanged) {
          try {
            original = fs.readFileSync(file);
            writeApiConfig(a.dir, next);
          } catch { throw new HttpError(500, '无法保存账号配置'); }
        }
        try {
          this.db.write(changes, revision);
        } catch {
          if (original) {
            try { writeFileAtomic(file, original, 0o600); }
            catch { throw new HttpError(500, '账号保存失败，恢复原配置失败'); }
          }
          throw new HttpError(500, '账号保存失败');
        }
        if (credentialsChanged) this.clearStatus(a.id);
        this.names = null;
        this.notifyChange({ reset: a.id, notify: 'refresh' });
        return a.id;
      }

      const cfg = apiTarget(opts);
      const api = projectApi({ ...cfg, ...(models ? { models, modelsCustom: true } : {}), tag: tag ?? undefined });
      const revision = this.db.revision;
      this.assertApiUnique(cfg, api);
      const id = this.newAccountId();
      const dir = path.join(this.accountRoot(), id);
      const isolated = this.isolated || isIsolatedDir(dir, 'claude');
      try {
        if (isolated) {
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        } else if (ensureLinks(baseClaudeHome(), dir).includes('projects')) {
          throw new Error('无法在账号目录里创建共享链接');
        }
        writeApiConfig(dir, cfg);
        this.db.write([{ op: 'add', family: 'claude', api,
          account: { id, label: cleanLabel(opts.label), dir, createdAt: this.now() } }], revision);
      } catch {
        this.discardDir(dir);
        throw new HttpError(500, '无法添加 API 账号');
      }
      if (!isolated) this.sync(dir);
      this.names = null;
      return id;
    });
  }

  private clearStatus(id: string): void {
    this.usableCache.delete(id);
    this.loginCache.delete(id);
    this.resetProbe.remove(id);
    this.lastTests.delete(id);
    this.usageCache.delete(id);
  }

  private assertIdle(id: string): void {
    if (!this.record(id)) throw new HttpError(404, '账号不存在');
    assertAccountAvailable(this.db, claudeKey(id));
    if (this.isLoggingIn(id)) throw new HttpError(409, '该账号正在登录');
    if (this.deps.running(id) || this.deps.processes?.(id) || this.testing.has(id)
      || accountUseCount(this.db, claudeKey(id), 'operation') > 0) {
      throw new HttpError(409, '该账号有任务正在执行，请等它们结束后再移除');
    }
  }

  private afterRemoval(ids: string[]): void {
    this.names = null;
    for (const id of ids) this.clearStatus(id);
    if (this.pendingSync.size) {
      const live = new Set(this.s.list.map(a => a.dir));
      for (const dir of this.pendingSync) if (!live.has(dir)) this.pendingSync.delete(dir);
    }
    setActiveConfigDir(this.activeDir());
    ids.forEach((reset, i) => this.notifyChange({ reset, ...(i === ids.length - 1 ? { notify: 'refresh' } : {}) }));
  }

  /** 只隐藏本机身份或登记墓碑。旧 force 不允许绕过占用检查。 */
  remove(id: string, _opts?: { force?: boolean }): Promise<void> {
    return this.serial(async () => {
      const def = id === DEFAULT_ID ? localInfo(null) : null;
      if (def ? !this.isDefaultVisible(def) : !this.find(id)) throw new HttpError(404, '账号不存在');
      this.assertIdle(id);
      const changes: AccountChange[] = [def
        ? { op: 'hideLocal', family: 'claude', identity: claudeLocalIdentity(def) }
        : { op: 'remove', key: claudeKey(id), at: this.now() }];
      if (this.activeId() === id) {
        const next = this.nextDefaultAfterRemoving(id);
        if (next && next !== DEFAULT_ID) changes.push({ op: 'active', family: 'claude', id: next });
      }
      const delegate = this.deps.store.state.delegateDefaultAccounts.claude;
      this.db.write(changes);
      if (delegate === id) this.subagentClaudeError = null;
      this.afterRemoval([id]);
    });
  }

  /** 去重和单项移除共享占用检查，所有可移除项在同一事务登记墓碑。 */
  dedupe(): Promise<AccountDedupeResult> {
    return this.serial(async () => {
      const { hiddenIds } = this.partition(true);
      const ids = hiddenIds.filter(id => {
        if (id === DEFAULT_ID || id === this.s.active) return false;
        try { this.assertIdle(id); } catch (e) {
          if (e instanceof HttpError && e.status === 409) return false;
          throw e;
        }
        return true;
      });
      if (ids.length) {
        const delegate = this.deps.store.state.delegateDefaultAccounts.claude;
        const at = this.now();
        this.db.write(ids.map(id => ({ op: 'remove', key: claudeKey(id), at })));
        if (delegate && ids.includes(delegate)) this.subagentClaudeError = null;
        this.afterRemoval(ids);
      }
      return { removed: ids.length, skipped: hiddenIds.length - ids.length };
    });
  }

  private removeDir(dir: string): void {
    const abs = path.resolve(dir);
    if (pathKey(abs) === pathKey(baseClaudeHome())) return;
    const inIsolated = isIsolatedDir(abs, 'claude') || isIsolatedDir(abs, 'kirocli');
    if (this.isolated) {
      // 隔离模式下只允许删独立根内的目录，绝不动本机账号目录
      if (!inIsolated) return;
    } else if (!inIsolated) {
      const root = path.resolve(accountsRoot());
      const rel = path.relative(root, abs);
      // 不在 accountsRoot 下的目录（不是 Cosyee 建的）只从列表移除，不删文件
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep) || rel.includes('/')) return;
    }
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
    if (!inIsolated) {
      const left = unlinkShared(abs);
      if (left.length) throw new HttpError(500, `解除共享链接失败：${left.join(', ')}`);
    }
    fs.rmSync(abs, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  /** 虚拟机隔离模式：仅创建独立账号目录并登记为未登录，不启动进程、不发请求。 */
  createPending(opts: { label?: unknown } = {}): string {
    if (this.disposed) throw new HttpError(409, '服务已关闭');
    if (!this.isolated) throw new HttpError(400, '仅隔离模式支持创建待登录账号');
    const revision = this.db.revision;
    const root = isolatedAccountsRoot('claude');
    const id = this.newAccountId(root);
    const dir = path.join(root, id);
    const at = this.now();
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const committed = this.db.write([
        { op: 'add', family: 'claude', account: { id, label: cleanLabel(opts.label), dir, createdAt: at } },
        { op: 'observe', key: claudeKey(id), generation: 1, value: { at, login: { status: 'loggedOut' } } },
      ], revision);
      if (!committed) throw new Error('账号库版本已变化');
    } catch (e) {
      this.discardDir(dir);
      if (e instanceof HttpError) throw e;
      throw new HttpError(500, '无法创建待登录账号');
    }
    this.names = null;
    this.notifyChange({ notify: 'refresh' });
    return id;
  }

  // ───────────── 登录 ─────────────

  private busy(): boolean {
    // 已停止的任务对外立即结束，但 close 和恢复完成前仍独占目录。
    return !!this.login && loginOwners.get(this.login.owner) === this.login;
  }

  /** 用户主动续接本族登录时读取，完成或失败的任务仍可按 loginId 查询。 */
  currentLogin(): AccountLogin | null {
    const state = this.login?.state;
    return state && (state.status === 'starting' || state.status === 'waiting') ? { ...state } : null;
  }

  getLogin(loginId: string): AccountLogin {
    if (!this.login || this.login.state.loginId !== loginId) throw new HttpError(404, '登录已结束或不存在');
    return { ...this.login.state };
  }

  /** 添加账号（target 不传）或给已有账号重新登录：后台跑 claude auth login，CLI 会自己打开浏览器 */
  startLogin(opts: { label?: unknown; accountId?: unknown }): AccountLogin {
    if (this.disposed) throw new HttpError(409, '服务已关闭');
    if (this.busy()) throw new HttpError(409, '已有一个登录正在进行');
    let target: string | null = null;
    let dir: string;
    if (opts.accountId !== undefined && opts.accountId !== null) {
      if (typeof opts.accountId !== 'string') throw new HttpError(400, 'accountId 不合法');
      target = opts.accountId;
      const row = this.record(target);
      if (!row || row.hiddenIdentity) throw new HttpError(404, '账号不存在');
      const d = target === DEFAULT_ID ? null : row.dir;
      if (target === DEFAULT_ID ? !this.isDefaultVisible() : !d) throw new HttpError(404, '账号不存在');
      assertAccountAvailable(this.db, claudeKey(target));
      if (row.disabled || this.isLoggingIn(target) || this.testing.has(target) || this.deps.running(target)
        || this.deps.processes?.(target) || accountUseCount(this.db, claudeKey(target), 'operation') > 0) {
        throw new HttpError(409, '该账号正在使用或已停用');
      }
      if (d && !fs.existsSync(d)) throw new HttpError(410, '账号的配置目录不存在了，请移除后重新添加');
      const existingApi = row.api;
      if (existingApi?.kind === 'kiro') throw new HttpError(400, 'Kiro 账号请通过 Kiro 登录');
      if (existingApi?.kind === 'codebuddy') throw new HttpError(400, 'CodeBuddy 主代理账号不需要登录，它用的是已登录的 CodeBuddy 账号');
      if (existingApi || readApiConfig(d)) throw new HttpError(400, 'API 账号不需要登录，请直接修改它的 API Key');
      dir = d ?? baseClaudeHome();
      if (isIsolatedDir(d, 'claude') !== this.isolated) {
        throw new HttpError(400, this.isolated ? '本机登录的账号不能在虚拟机里使用，请重新添加账号' : '这个账号只能在虚拟机模式下登录');
      }
      const blocked = this.isolated ? undefined : this.deps.hostBlocked?.(target);
      if (blocked) throw new HttpError(409, blocked);
      if (this.isolated && !this.deps.vmLogin?.ready(target)) {
        throw new HttpError(409, '请先到「虚拟机与网络」给这个账号选择网络，再重新登录');
      }
    } else if (this.isolated) {
      // 登录必须走账号自己的节点，新账号还没有节点，所以先登记
      return { loginId: newId(), status: 'failed', url: null, accountId: this.createPending({ label: opts.label }),
        error: '账号已添加，还没有登录。请到「虚拟机与网络」给它选择网络，再点重新登录' };
    } else {
      const id = this.newAccountId();
      dir = path.join(this.accountRoot(), id);
    }
    const backup = target ? captureLoginBackup(target === DEFAULT_ID ? null : dir, this.deps.subagentSpace ?? {}) : null;
    if (target !== DEFAULT_ID) {
      if (!this.isolated) {
        const failed = ensureLinks(baseClaudeHome(), dir);
        if (failed.includes('projects')) throw new HttpError(500, '无法在账号目录里创建共享链接');
        // 新目录先拉一份 MCP 配置（不影响登录）
        this.sync(dir);
      }
    }

    const id = target ?? path.basename(dir);
    const row = target ? this.record(id) : undefined;
    const state: AccountLogin = { loginId: newId(), status: 'starting', url: null, accountId: target, error: null };
    const lease = target ? acquireAccountUse(this.db, claudeKey(id)) : null;
    if (target && (!lease || !row || this.isLoggingIn(id))) {
      lease?.release();
      throw new HttpError(409, '账号状态已变化');
    }
    const job: LoginJob = { state, proc: null, dir, target, label: cleanLabel(opts.label), output: '', timer: null, backup,
      owner: this.loginKey(id), generation: row?.generation, previousLoginAt: row?.observation?.login.lastLoginAt, lease: lease ?? undefined };
    this.login = job;
    loginOwners.set(job.owner, job);
    if (this.isolated) {
      void this.runVmLogin(job, id, this.deps.vmLogin!);
      return { ...state };
    }
    let proc: ChildProcess;
    try {
      const env = claudeEnv(target === DEFAULT_ID ? null : dir);
      proc = (this.deps.spawnLogin ?? defaultSpawnLogin)(env);
    } catch {
      this.finishLogin(job, null, '无法启动 Claude 登录');
      throw new HttpError(500, state.error ?? '无法启动 Claude 登录');
    }
    watchProxyChild(proc);
    this.watchLogin(job, proc, url => url);
    proc.on('error', () => this.stopLogin(job, '登录进程异常'));
    proc.once('close', (code) => this.finishLogin(job, code, state.error));
    job.timer = setTimeout(() => this.stopLogin(job, '登录超时'), LOGIN_TIMEOUT_MS);
    job.timer.unref?.();
    return { ...state };
  }

  /** 从登录命令的输出里等登录地址，expose 决定界面拿到什么地址 */
  private watchLogin(job: LoginJob, proc: ChildProcess, expose: (url: string) => string): void {
    const { state } = job;
    job.proc = proc;
    const onData = (d: Buffer) => {
      if (job !== this.login || !this.busy() || state.status === 'failed') return;
      if (job.output.length < OUTPUT_MAX) job.output += d.toString('utf8').slice(0, OUTPUT_MAX - job.output.length);
      if (!state.url) {
        const url = findLoginUrl(stripAnsi(job.output)) ?? findLoginUrl(job.output);
        if (url) {
          state.url = expose(url);
          state.status = 'waiting';
        }
      }
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.stdin?.on('error', () => {});
  }

  private async runVmLogin(job: LoginJob, id: string, vm: VmLogin): Promise<void> {
    const { state } = job;
    const abort = new AbortController();
    const { signal } = abort;
    job.stop = () => abort.abort();
    const limit = (ms: number) => {
      if (job.timer) clearTimeout(job.timer);
      job.timer = setTimeout(() => this.stopLogin(job, '登录超时'), ms);
      job.timer.unref?.();
    };
    limit(VM_START_TIMEOUT_MS);
    let code: number | null = null;
    let error: string | null = null;
    try {
      const proc = await vm.start(id, signal);
      const stop = () => { void proc.stop().catch(() => {}); };
      job.stop = () => { abort.abort(); stop(); };
      if (signal.aborted) stop();
      else {
        let page: string | null = null;
        const shown = vm.page({ accountId: id, label: this.displayName(id) ?? id, loginId: state.loginId, page: () => page });
        job.endPage = shown.end;
        this.watchLogin(job, proc.child, url => { page = url; return shown.url; });
        limit(LOGIN_TIMEOUT_MS);
      }
      ({ code } = await proc.exited);
      if (code === 0 && !signal.aborted) {
        // 账号资料写在沙箱私有目录里，只取展示信息；取不到也要清掉上一个账号的
        const profile = await vm.profile(id).catch(() => null);
        const file = claudeJsonPath(job.dir);
        if (profile) writeFileAtomic(file, JSON.stringify({ oauthAccount: profile }), 0o600);
        else fs.rmSync(file, { force: true });
      }
    } catch (e) {
      error = e instanceof EngineFault ? e.message : '无法在虚拟机里登录 Claude';
    }
    this.finishLogin(job, code, state.error ?? error);
  }

  /** 把浏览器页面上显示的授权码交给 CLI */
  submitCode(loginId: string, code: unknown): void {
    const job = this.login;
    if (!job || job.state.loginId !== loginId || !this.busy() || job.state.status === 'failed') throw new HttpError(404, '登录已结束或不存在');
    const c = typeof code === 'string' ? code.trim() : '';
    if (!c || c.length > 2000 || /[\r\n\x00-\x1f]/.test(c)) throw new HttpError(400, '授权码不合法');
    const stdin = job.proc?.stdin;
    if (!stdin || stdin.destroyed) throw new HttpError(409, '登录进程已退出');
    stdin.write(c + '\n');
  }

  cancelLogin(loginId: string): void {
    const job = this.login;
    if (!job || job.state.loginId !== loginId) return;
    this.stopLogin(job, '已取消');
  }

  private stopLogin(job: LoginJob, reason: string): void {
    if (this.login !== job || !this.busy() || job.state.status === 'failed') return;
    job.state.status = 'failed';
    job.state.url = null;
    job.state.error = reason;
    job.output = '';
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
    if (job.stop) job.stop();
    else if (job.proc) killTree(job.proc);
  }

  /** close 之前仍可能有末次文件写入，始终持有目录占用直到完成回滚或登记。 */
  private finishLogin(job: LoginJob, code: number | null, error: string | null): void {
    const st = job.state;
    if (loginOwners.get(job.owner) !== job) return;
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
    const id = job.target ?? path.basename(job.dir);
    const { owner } = job;
    const isDefault = job.target === DEFAULT_ID;
    const fail = (msg: string) => {
      st.status = 'failed';
      st.error = msg;
      if (!job.backup || this.login !== job || loginOwners.get(owner) !== job) return;
      // 停用/再启用保留登录观测。新一代已经登记成功时绝不能用旧备份覆盖。
      try {
        const latest = this.record(id);
        if (!latest) return;
        const login = latest.observation?.login;
        if (latest.generation !== job.generation && login?.status === 'loggedIn'
          && (!latest.disabled && latest.generation === job.generation! + 1 || login.lastLoginAt !== job.previousLoginAt)) return;
      } catch {
        // 关停时数据库可能已先关闭。仍持有独占登录归属的任务负责恢复。
        if (!this.disposed) {
          st.error = '登录失败，无法确认原登录状态';
          return;
        }
      }
      if (!restoreLoginBackup(job.backup)) st.error = '登录失败，恢复原登录状态失败';
      this.invalidateLoginCache(id);
    };
    try {
      if (error !== null) return fail(error);
      if (this.login !== job || this.disposed) return fail('登录已结束');
      if (code !== 0) return fail('登录失败');
      const revision = this.db.revision;
      const row = this.record(id);
      if (job.target) {
        if (!row || row.disabled || row.hiddenIdentity || row.generation !== job.generation
          || this.deps.running(id) || this.deps.processes?.(id)) return fail('账号状态已变化');
      } else if (this.db.hasReservedId(claudeKey(id)) || this.db.hasReservedDir(job.dir)
        || Object.values(this.s.sessions).includes(id) || this.deps.running(id) || this.deps.processes?.(id)
        || !fs.lstatSync(job.dir, { throwIfNoEntry: false })?.isDirectory()) {
        return fail('账号目录或标识已占用');
      }
      assertAccountAvailable(this.db, claudeKey(id));
      const dir = isDefault ? null : job.dir;
      const [creds, profile] = captureLoginBackup(dir);
      const info = buildLocalInfo(null, profile.data, creds.raw ? creds.data : null);
      if (!info.loggedIn || readApiConfig(dir)) return fail('登录没有完成');
      if (info.uuid || info.emailHash) {
        // 显式登录才复核同类目录。旧行可能无哈希，外部换号也会使旧值过时。
        const duplicate = this.db.byClaudeKind(null).some(candidate => {
          if (candidate.id === id) return false;
          // 虚拟机账号和本机账号各用各的登录，只跟同一种比
          const other = this.record(candidate.id);
          if (isIsolatedDir(other?.dir, 'claude') !== isIsolatedDir(dir, 'claude')) return false;
          if (candidate.id === DEFAULT_ID) {
            const local = localInfo(null);
            return this.isDefaultVisible(local) && sameClaudeIdentity(local, info);
          }
          return !!other?.dir && !other.api && sameClaudeIdentity(localInfo(other.dir), info);
        });
        if (duplicate) return fail('该账号已经添加过了');
      }
      const key = claudeKey(id);
      const at = this.now();
      const hash = localHash(info);
      const changes: AccountChange[] = [];
      if (!job.target) changes.push({ op: 'add', family: 'claude', account: {
        id, label: job.label, dir: job.dir, createdAt: at, ...(hash && { identityHash: hash }),
      } });
      else if (hash !== (row?.identityHash ?? null)) changes.push({ op: 'patch', key, patch: { identityHash: hash } });
      else changes.push({ op: 'invalidate', key });
      changes.push({ op: 'observe', key, generation: (job.generation ?? 0) + 1, value: {
        at, login: { status: 'loggedIn', lastLoginAt: at, expiresAt: info.loginExpiresAt }, name: info.name, plan: info.plan,
      } });
      this.db.write(changes, revision);
    } catch {
      return fail('账号登记失败');
    } finally {
      if (loginOwners.get(owner) === job) loginOwners.delete(owner);
      job.lease?.release();
      job.backup = null;
      job.output = '';
      job.proc = null;
      void job.endPage?.().catch(() => {});
      st.url = null;
      if (st.error && !job.target) this.discardDir(job.dir);
    }
    st.accountId = id;
    st.status = 'done';
    this.names = null;
    // 账号目录此时可能有进程在跑（并行模式下重新登录），只在没有进程时同步
    if (!isDefault && !this.isolated && !isIsolatedDir(job.dir, 'claude')
      && !(job.target && (this.deps.processes?.(job.target) ?? 0) > 0)) this.sync(job.dir);
    // 重新登录：凭据变了，该账号的信息与额度要重取；下次启动子代理时会同步新凭据
    if (job.target) {
      this.clearStatus(id);
      if (!isIsolatedDir(job.dir, 'claude') && !this.deps.store.isAccountDisabled('claude', id) && readResetProbeEnabled(job.dir)) this.resetProbe.setEnabled(id, true);
      if (this.subagentClaudeError && job.target === this.subagentClaudeId()) this.subagentClaudeError = null;
      this.notifyChange({ reset: job.target });
    }
  }

  /** 丢弃没登录成功的新账号目录（只删 accountsRoot 下、未登记的目录） */
  private discardDir(dir: string): void {
    this.pendingSync.delete(dir);
    try {
      const id = path.basename(dir);
      if (!ACCOUNT_ID_RE.test(id) || this.db.hasReservedId(claudeKey(id)) || this.db.hasReservedDir(dir)
        || Object.values(this.s.sessions).includes(id) || this.isLoggingIn(id) || this.deps.running(id)
        || this.deps.processes?.(id)) return;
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
    if (this.login) this.stopLogin(this.login, '服务已关闭');
  }

  // ───────────── 连通性测试与重置探测 ─────────────

  private probeTarget(id: string, requireLogin: boolean): { dir: string; generation: number } {
    if (this.disposed) throw new HttpError(409, '服务已关闭');
    const row = this.record(id);
    if (!row || row.hiddenIdentity) throw new HttpError(404, '账号不存在');
    if (isIsolatedDir(row.dir, 'claude')) throw new HttpError(400, '虚拟机里的账号暂不支持');
    if (this.isolated) throw new HttpError(400, HOST_ACCOUNT_IN_VM);
    if (row.api) throw new HttpError(400, '只有 Claude 订阅账号支持重置探测');
    if (this.probeAccount(id)?.generation !== row.generation) throw new HttpError(409, '账号当前不可用');
    const dir = id === DEFAULT_ID ? null : row.dir;
    if (id !== DEFAULT_ID && (!dir || !lstat(dir)?.isDirectory())) {
      throw new HttpError(410, '账号目录不可用');
    }
    if (id === DEFAULT_ID && !this.isDefaultVisible()) throw new HttpError(404, '账号不存在');
    const blocked = requireLogin ? this.deps.hostBlocked?.(id) : undefined;
    if (blocked) throw new HttpError(409, blocked);
    if (dir && requireLogin && (readApiConfig(dir) || !localInfo(dir).loggedIn)) throw new HttpError(400, '该账号还没有登录');
    return { dir: dir ?? baseClaudeHome(), generation: row.generation };
  }

  /** 一次性连通性测试（支持订阅 / API Key / Kiro / CodeBuddy 主代理，disabled 允许，同账号并发去重） */
  testAccount(id: string): Promise<AccountTestResult> {
    return this.runTestAccount(id, true).then(({ usage: _u, ...res }) => res);
  }

  private async runTestAccount(id: string, manual: boolean): Promise<AccountTestResult & { usage?: UsageInfo | null }> {
    const key = claudeKey(id);
    const row = this.record(id);
    if (!row || row.hiddenIdentity) throw new HttpError(404, '账号不存在');
    if (!this.current(id, row.generation) || (!manual && row.disabled)) throw new HttpError(409, '账号状态已变化');
    if (this.isolated && !isIsolatedDir(row.dir, 'claude') && !isIsolatedDir(row.dir, 'kirocli')) {
      throw new HttpError(409, HOST_ACCOUNT_IN_VM);
    }
    const blocked = isIsolatedDir(row.dir, 'claude') || isIsolatedDir(row.dir, 'kirocli') ? undefined : this.deps.hostBlocked?.(id);
    if (blocked) throw new HttpError(409, blocked);
    const existing = this.testing.get(id);
    if (existing) return existing;
    const lease = manual ? acquireAccountDiagnosticUse(this.db, key) : acquireAccountUse(this.db, key);
    if (!lease) throw new HttpError(409, '账号状态已变化');

    let closed: Promise<void> | undefined;
    const run = async () => {
      if (!this.current(id, row.generation)) throw new HttpError(409, '账号状态已变化');
      const dir = id === DEFAULT_ID ? null : row.dir;
      if (id !== DEFAULT_ID && !dir) throw new HttpError(404, '账号不存在');
      const apiCfg = this.resolveApi(id, dir);
      if (row.api && !apiCfg) throw new HttpError(400, '账号配置不可用');
      if (apiCfg?.codebuddy) {
        if (!this.deps.codebuddyInfo?.(apiCfg.codebuddy.accountId)?.loggedIn) {
          throw new HttpError(400, '绑定的 CodeBuddy 账号还没有登录');
        }
      } else if (apiCfg?.kiro && !this.kiroLoggedIn(dir, apiCfg.kiro)) {
        throw new HttpError(400, '该账号还没有登录');
      } else if (!apiCfg && (readApiConfig(dir) || !localInfo(dir).loggedIn)) {
        throw new HttpError(400, '该账号还没有登录');
      }
      let res: AccountTestResult & { usage?: UsageInfo | null };
      if (apiCfg?.kiro && isVmKiro(apiCfg.kiro)) {
        res = this.deps.vmTestKiro
          ? await this.deps.vmTestKiro(id, this.testTimeoutMs)
          : { ok: false, model: '', ms: 0, error: '虚拟机不可用，无法测试该账号' };
      } else if (isIsolatedDir(dir, 'claude')) {
        const chosenModel = pickClaudeTestModel({ cliModels: null, apiMap: apiCfg?.models ?? null, isSubscription: !apiCfg });
        res = this.deps.vmTestAccount
          ? await this.deps.vmTestAccount({ id, model: chosenModel, prompt: TEST_PROMPT, timeoutMs: this.testTimeoutMs })
          : { ok: false, model: chosenModel ?? '', ms: 0, error: '虚拟机不可用，无法测试该账号' };
      } else {
        const claudePath = this.resolveClaudeFn();
        if (!claudePath) throw new HttpError(503, '没有安装 Claude CLI');
        res = await this.execTestAccount(claudePath, id, dir, apiCfg, row.generation, proc => {
          closed = new Promise<void>(resolve => proc.once('close', () => resolve()));
        });
      }
      if (this.current(id, row.generation)) {
        const at = this.now();
        const lastTest = toLastTest(res, at);
        if (manual && !apiCfg && !row.disabled && !isIsolatedDir(dir, 'claude')) this.resetProbe.noteManualTest(id, res);
        else this.notifyChange({ notify: 'refresh' });
        if (this.current(id, row.generation)) {
          this.db.write([{ op: 'observe', key, generation: row.generation, value: {
            at, lastTest, ...(res.ok && { login: { status: 'loggedIn' as const } }),
          } }]);
          if (this.current(id, row.generation)) this.lastTests.set(id, lastTest);
        }
      }
      return res;
    };
    // CLI 提前返回结果或超时时，仍须等 close。run 还负责等待网络及临时设置清理。
    const p = run().catch(e => {
      if (e instanceof HttpError) throw e;
      throw new HttpError(500, 'Claude 连通性测试失败');
    }).finally(() => {
      const release = () => {
        if (this.testing.get(id) === p) this.testing.delete(id);
        lease.release();
      };
      if (closed) void closed.then(release);
      else release();
    });
    this.testing.set(id, p);
    return p;
  }

  private async execTestAccount(
    claudePath: string,
    id: string,
    dir: string | null,
    apiCfg: ApiConfig | null,
    generation: number,
    onSpawn: (proc: ChildProcess) => void,
  ): Promise<AccountTestResult & { usage?: UsageInfo | null }> {
    const startMs = this.now();
    const isSub = !apiCfg;
    const apiMap = apiCfg?.models ?? null;
    let cliModels = null;
    if (!apiMap) {
      try {
        cliModels = (await this.fetchCliModelsFn(dir))?.models ?? null;
      } catch {
        cliModels = null;
      }
    }
    const chosenModel = pickClaudeTestModel({ cliModels, apiMap, isSubscription: isSub });
    // 失败结果只使用本次选择的模型，不回显 CLI 帧中的模型、响应、stderr 或异常文本。
    const failure = (error = 'Claude 连通性测试失败'): AccountTestResult => ({
      ok: false, model: chosenModel ?? '', ms: Math.max(0, this.now() - startMs), error,
    });

    if (proxyPending()) await waitProxyReady();
    if (!this.current(id, generation)) throw new HttpError(409, '账号状态已变化');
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
    } catch {
      removePrivateSettings(settingsFile);
      return failure();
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
    } catch {
      removePrivateSettings(settingsFile);
      return failure();
    }
    onSpawn(proc);
    watchProxyChild(proc);
    this.activeTests.add(proc);

    const res = await new Promise<AccountTestResult>((resolve) => {
      let settled = false;
      let actualModel = '';
      let lastRetry: string | undefined;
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
        () => finish(failure(lastRetry && `上游重试超时（${lastRetry}）`)),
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
          const status = msg.error_status;
          if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 599) {
            lastRetry = undefined;
            return;
          }
          // 只从已知枚举生成常量。未知错误类型仍可显示合法 HTTP 状态。
          const code = msg.error === 'authentication_failed' ? ' authentication_failed' : '';
          lastRetry = `HTTP ${status}${code}`;
          if (status < 500 && status !== 429) finish(failure(`上游拒绝请求（${lastRetry}）`));
          return;
        }
        if (msg.type === 'result') {
          const isError = msg.is_error === true || (typeof msg.subtype === 'string' && msg.subtype.startsWith('error'));
          if (isError) {
            finish(failure());
          } else {
            const final = typeof msg.result === 'string' ? msg.result.trim() : '';
            const ms = Math.max(0, this.now() - startMs);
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
      proc.stderr?.resume();
      proc.stdin?.on('error', () => {});
      proc.on('error', () => finish(failure()));
      proc.on('close', () => {
        for (const line of splitter.flush()) {
          const msg = parseLine(line);
          if (msg) handleMsg(msg as Record<string, any>);
        }
        if (!settled) finish(failure());
      });

      const payload = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: TEST_PROMPT }] } };
      try {
        proc.stdin?.write(`${JSON.stringify(payload)}\n`);
      } catch {
        finish(failure());
      }
    });

    if (res.ok && isSub && this.current(id, generation)) {
      let usage: UsageInfo | null = null;
      try {
        usage = await this.fetchUsageFn(dir);
        if (usage && this.current(id, generation)) this.usageCache.set(id, usage);
      } catch {
        usage = null;
      }
      return { ...res, usage };
    }
    return res;
  }

  /** 开关 Claude 订阅账号的 5h 重置探测 */
  setResetProbe(id: string, enabled: boolean): AccountList {
    const { dir, generation } = this.probeTarget(id, enabled);
    const status = this.resetProbe.statusOf(id);
    try { writeResetProbeEnabled(dir, enabled); }
    catch { throw new HttpError(500, '无法保存重置探测开关'); }
    if (this.probeAccount(id)?.generation !== generation) throw new HttpError(409, '账号状态已变化');
    if (status.enabled !== enabled || (enabled && status.state === 'idle')) this.resetProbe.setEnabled(id, enabled);
    else this.observeResetProbe(id, generation);
    return this.listReceipt();
  }

  /** 手动立即执行一轮 Claude 订阅账号的重置探测 */
  runResetProbe(id: string): ResetProbeStatus {
    const { generation } = this.probeTarget(id, true);
    if (!this.resolveClaudeFn()) throw new HttpError(503, '没有安装 Claude CLI');
    if (this.probeAccount(id)?.generation !== generation) throw new HttpError(409, '账号状态已变化');
    return this.resetProbe.runNow(id);
  }
}

/** 有执行中的会话、需要确认才能操作（Kiro / 其它后端的账号接口仍在用） */
export class RunningError extends HttpError {
  constructor(public running: number, message?: string) {
    super(409, message ?? `有 ${running} 个会话正在执行，切换账号会停止它们`);
  }
}
