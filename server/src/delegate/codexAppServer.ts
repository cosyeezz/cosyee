// Codex CLI 的 app-server（codex app-server --listen stdio://）常驻进程池：结构与 acp.ts 的 AcpPool 对应——
// 按「可执行文件 + 账号 + 工作区」分桶，每进程多线程（thread）并发 + 弹性扩容，绝不跨账号或跨 cwd 复用；
// 用「首次输出看门狗 + 空闲看门狗 + 崩溃重试一次」兜底。线路层是 jsonRpc.ts，事件翻译是 codexEvents.ts。
import { proxyPending, waitProxyReady, assertProxyReady } from '../proxy/runtime.js';
import { type ChildProcess, spawn as nodeSpawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { scheduler } from '../scheduler/index.js';
import { DELEGATE_EFFORTS, EMPTY_DELEGATE_TUNING, contextWindowOf, isDelegateEffort, tunedDenyList, type DelegateModelList, type DelegateTuning, type SubagentAvailability } from '@cosyee/shared';
import { BROWSER_CALLER_ENV, browserCallerOf, newProcessCaller, releaseBrowserCallerId } from '../browser/caller.js';
import { codexAccountArgs, codexAccountEnv, ensureCodexHome } from '../accounts/codex-env.js';
import { DEFAULT_ID } from '../accounts/index.js';
import { killTree, killTreeSync, spawnSpec, watchProxyChild } from '../claude/bin.js';
import { delegateEnv, delegateMeta, isBackendDirect } from '../proxy/env.js';
import { formatSpawnCmd, recordChild } from '../childRegistry.js';
import { codexMcpConfig } from './mcpSync.js';
import { codexDefaultAccountHome } from '../paths.js';
import type { Json } from '../transcript.js';
import { CRASH_RETRY_PREFIX } from './acp.js';
import { BackendError, stripInheritedIdentity, taskIdentityEnv, type BackendCompactOptions, type BackendCompactResult, type BackendResult, type BackendRunOptions, type DelegateBackend } from './backend.js';
import { safePush } from './usage/index.js';
import { getDelegateTuning } from './tuning.js';
import { CODEX_NOT_LOGGED_IN, type CodexInfo, probeCodexVersion, resolveCodexInfo } from './codex.js';
import { nativeCompactTokens } from './compact.js';
import { CodexTurnTranslator, ZERO_USAGE, parseCodexModels } from './codexEvents.js';
import {
  type CodexAccountInfo,
  CODEX_VERSION_UNKNOWN,
  codexHandshakeVersion,
  codexVersionTooOldMessage,
  MIN_CODEX_VERSION,
  N,
  type ModelListPage,
  RpcError,
  SR,
  type RateLimitSnapshot,
  type SandboxMode,
  type SandboxPolicy,
  THREAD_COMPACT_START,
  type ThreadOpenResult,
  type TokenUsageBreakdown,
  isProtocolIncompatible,
  parseAccount,
  parseCodexVersion,
  parseModelPage,
  parseRateLimitsResponse,
  parseThreadOpen,
  parseTokenUsage,
  parseTurnStart,
  threadIdOf,
  turnIdOf,
  versionLess,
} from './codexProtocol.js';
import { JsonRpcConnection } from './jsonRpc.js';
import { CodexUsageAdapter } from './usage/codexUsage.js';

// 提示词挪到了 prompts.ts；这里保留再导出给还在从本文件 import 的调用方

// ───────────── 账号来源 ─────────────

export interface CodexAccountRef {
  id: string;
  generation?: number;
  /** CODEX_HOME 目录；null = 沿用宿主环境（委派账号都带独立目录，含默认账号） */
  dir: string | null;
  label?: string;
}

/** 组件 / 账号模块需要实现的最小接口 */
export interface CodexAccountSource {
  /** 当前活跃账号 */
  active(): CodexAccountRef;
  /** 按 id 取账号（续接会话 / 委派路线用）；账号已移除返回 null */
  accountFor(id: string): CodexAccountRef | null;
  /** 当前活跃账号是否已登录：false = 明确未登录；true = 已登录；'unknown' = 未知 / 探测中 */
  activeLoggedIn(): boolean | 'unknown';
  /** 指定账号是否已登录（不起进程不联网）；账号不存在返回 null */
  loggedIn?(id: string): boolean | 'unknown' | null;
}

/** 每次现算：账号根目录可被环境变量覆盖 */
const defaultAccount = (): CodexAccountRef => ({ id: DEFAULT_ID, dir: codexDefaultAccountHome() });

const DEFAULT_ACCOUNTS: CodexAccountSource = {
  active: () => defaultAccount(),
  accountFor: (id) => (id === DEFAULT_ID ? defaultAccount() : null),
  activeLoggedIn: () => 'unknown',
};

/** 账号未登录时的报错文案 */
export function codexNotLoggedInMessage(account: CodexAccountRef): string {
  if (account.id === DEFAULT_ID) return CODEX_NOT_LOGGED_IN;
  return `Codex 账号「${account.label || account.id}」未登录：请在设置里重新登录该账号`;
}

// ───────────── 常量 / 小工具 ─────────────

const isWin = process.platform === 'win32';
/** 算作「有进度」的 update 类型 */
const PROGRESS_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan']);
const CLIENT_INFO = { name: 'cosyee', title: 'Cosyee', version: '1' };
const USER_INPUT_PLACEHOLDER = '这是无人值守的委派任务，无法向用户提问。请按你认为最合理的默认方案继续，并在最终回答里说明所做的假设。';

export interface CodexRunOptions extends BackendRunOptions {
  execPath: string;
  /** 本次调用使用的 Codex 账号；不传 = 默认账号 */
  account?: CodexAccountRef;
  /** 直接作为新线程的 developerInstructions（不再套委派角色说明）；选中翻译用 */
  developerInstructions?: string;
  images?: { mimeType: string; data: string }[];
}

export interface CodexCompactOptions extends BackendCompactOptions {
  execPath: string;
  /** 本次调用使用的 Codex 账号；不传 = 默认账号 */
  account?: CodexAccountRef;
}

export interface CodexPoolOptions {
  captureAccount?(id: string): () => boolean;
  /** 当前可执行账号的代次。注入后读不到有效代次即拒绝。 */
  executionGeneration?(id: string): number | undefined;
  textOnly?: boolean;
  spawn?: typeof nodeSpawn;
  kill?: (pid: number) => void;
  now?: () => number;
  /** 版本探测（测试注入）；缺省按 execPath 缓存调用 `--version` */
  versionOf?: (execPath: string) => string | null;
  /** 当前活跃账号 id（hold 语义：切账号后只保活新账号的桶） */
  activeAccountId?: () => string;
  /** 需要保活的 codex 账号 id（委派路线里用到的）；传了就代替 activeAccountId 判断 hold */
  heldAccountIds?: () => readonly string[];
  /** 收到服务端推送 account/rateLimits/updated 时回调（更新账号额度缓存） */
  onRateLimits?: (accountId: string, raw: unknown) => void;
  sessionIdleMs?: number;
  processIdleMs?: number;
  extraProcessIdleMs?: number;
  sweepMs?: number;
  /** 第一条进度前最多等多久，默认 2 分钟（推理模型可能长时间不吐字，比 agy 放宽） */
  firstUpdateMs?: number;
  /** 运行中无工具调用时，多久无任何通知视为卡死，默认 10 分钟 */
  idleUpdateMs?: number;
  /** 有工具一直在进行中、又没有任何通知时，多久算卡死，默认 30 分钟 */
  toolIdleMs?: number;
  cancelGraceMs?: number;
  requestTimeoutMs?: number;
  /** thread/start、thread/resume 的超时（恢复很长的会话要回放），默认 requestTimeoutMs，再缺省 180s */
  sessionTimeoutMs?: number;
  /** 宿主按需压缩（thread/compact/start）等待完成的超时，默认 5 分钟 */
  compactTimeoutMs?: number;
  maxPromptsPerProc?: number;
  maxProcsPerCwd?: number;
  /** 进程环境基底（测试注入）；默认 process.env */
  baseEnv?: NodeJS.ProcessEnv;
}

export interface ThreadState {
  busy: boolean;
  lastUsed: number;
  model?: string;
  effort?: string;
  /** 本线程累计用量（含续接回放）；下一个 turn 的用量基线 */
  lastTotal: TokenUsageBreakdown | null;
  /** 最近一次单次请求的上下文 token（用于压缩前后的 before / after 统计） */
  lastContextTokens?: number;
  /** 正在执行的 turn 的通知接收器 */
  sink?: (method: string, params: unknown) => void;
}

interface Lease {
  proc: CodexProc;
  release: () => void;
}

interface Waiter {
  account: CodexAccountRef;
  sessionId?: string;
  signal: AbortSignal;
  resolve: (lease: Lease) => void;
  reject: (e: Error) => void;
  onAbort: () => void;
}

interface CwdPool {
  readonly accountId: string;
  readonly cwdKey: string;
  procs: CodexProc[];
  waiters: Waiter[];
  waitingForProxy?: boolean;
}

export interface Ctx {
  backend?: 'codex';
  onServerRequest?: (method: string, params: unknown) => unknown | Promise<unknown>;
  extraArgs?: string[];
  /** 探测到的 Codex 版本，决定原生子代理禁用参数；null/缺省表示未知，握手后再确认 */
  version?: string | null;
  skipDelegateArgs?: boolean;
  textOnly: boolean;
  spawn: typeof nodeSpawn;
  kill: (pid: number) => void;
  killSync: (pid: number) => void;
  now: () => number;
  requestTimeoutMs: number;
  baseEnv: NodeJS.ProcessEnv;
  onUnavailable?: () => void;
  onGone: (p: CodexProc) => void;
  onRateLimits?: (accountId: string, raw: unknown) => void;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const cancelled = () => new Error('已取消');

function delay(ms: number): { p: Promise<'timeout'>; cancel: () => void } {
  let t: ReturnType<typeof setTimeout> | undefined;
  const p = new Promise<'timeout'>((r) => {
    t = setTimeout(() => r('timeout'), ms);
  });
  return { p, cancel: () => t && clearTimeout(t) };
}

function abortPromise(signal: AbortSignal): { p: Promise<'abort'>; off: () => void } {
  let off = () => {};
  const p = new Promise<'abort'>((r) => {
    if (signal.aborted) return r('abort');
    const f = () => r('abort');
    signal.addEventListener('abort', f, { once: true });
    off = () => signal.removeEventListener('abort', f);
  });
  return { p, off };
}

/**
 * 每轮 turn/start 的沙箱：一律完全访问（对齐 Antigravity 的 --dangerously-skip-permissions 与原生子代理）。
 * 子代理不做工具权限拦截，只读（Explore / Plan、主会话计划模式）只靠提示词约束；委派是无人值守的，
 * approvalPolicy=never 下 workspace-write 写工作区外（npm 缓存、用户目录、上级 worktree）会直接失败。
 */
export const TURN_SANDBOX: SandboxPolicy = { type: 'dangerFullAccess' };

/**
 * thread/start、thread/resume 一律以只读打开，真正的权限由每轮 turn/start 的 sandboxPolicy 决定（每轮都传，覆盖线程设置）。
 * 打开时就给 danger-full-access 的话，Codex 会把 git 仓库目录当成「用户信任的项目」写进 CODEX_HOME/config.toml
 * （账号目录里的配置会被越写越长），每个委派目录都会留下一条。
 */
const OPEN_SANDBOX: SandboxMode = 'read-only';
const TEXT_ONLY_SANDBOX: SandboxPolicy = { type: 'readOnly', networkAccess: false };
const TEXT_ONLY_UNSUPPORTED = '当前 Codex 版本不支持安全的文本模式，请升级';
const TEXT_ONLY_CONFIG = {
  'features.shell_tool': false,
  'features.view_image': false,
  web_search: 'disabled',
  'features.apps': false,
  'features.plugins': false,
  'features.browser_use': false,
  'features.computer_use': false,
  'features.image_generation': false,
  'features.hooks': false,
  'features.multi_agent': false,
  'features.multi_agent_v2.disable_native_tools': true,
};

function textOnlyProtocolError(error: unknown): unknown {
  return isProtocolIncompatible(error) || (error instanceof RpcError && (error.code === -32600 || error.code === -32602))
    ? new Error(`${TEXT_ONLY_UNSUPPORTED}：${errMsg(error)}`, { cause: error })
    : error;
}

/** 同步的 MCP 作为线程级配置覆盖传入（每个线程各自起 MCP，不影响进程复用） */
function mcpConfigParam(o: { mcpServers?: CodexRunOptions['mcpServers'] }): { config?: Record<string, unknown> } {
  const config = codexMcpConfig(o.mcpServers);
  return config ? { config } : {};
}

/** 进程级默认调用方：写进 shell_environment_policy.set，线程没有单独指定时 codex 的 shell 命令用它 */
export function codexBrowserCallerArgs(caller: string): string[] {
  return ['-c', `shell_environment_policy.set.${BROWSER_CALLER_ENV}="${caller}"`];
}

/** 线程级调用方（每个委派任务一个）：优先于进程级值；实测 thread/start 与 thread/resume 的 config 都生效 */
export function browserCallerConfigParam(o: { taskId?: string }): { config?: Record<string, unknown> } {
  return o.taskId ? { config: { [`shell_environment_policy.set.${BROWSER_CALLER_ENV}`]: browserCallerOf(o.taskId) } } : {};
}

/** 线程级会话身份（COSYEE_SESSION_ID / COSYEE_TASK_ID）：写进该线程的 shell_environment_policy.set，不动进程级默认 */
export function identityConfigParam(o: { parentSessionId?: string; taskId?: string }): { config?: Record<string, unknown> } {
  const env = taskIdentityEnv(o);
  const config: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(env)) config[`shell_environment_policy.set.${k}`] = v;
  return Object.keys(config).length ? { config } : {};
}

/**
 * 线程级原生自动压缩兜底（宿主会在 19 万主动压缩，见 compact.ts；这里仅作宿主压缩失败时的兜底）：
 * 模型窗口已知时设 nativeCompactTokens(window)（约窗口 90%，不低于 19 万）；
 * 窗口未知时不设，让 Codex 沿用自带默认（约窗口 90%）。
 */
export function autoCompactConfigParam(model?: string): { config?: Record<string, unknown> } {
  const win = contextWindowOf(model);
  if (!win) return {};
  return {
    config: {
      model_auto_compact_token_limit: nativeCompactTokens(win),
      model_auto_compact_token_limit_scope: 'total',
    },
  };
}

/** 合并线程级 config：MCP、浏览器调用方、会话身份与原生压缩兜底各自一份 */
function threadConfigParam(
  o: { mcpServers?: CodexRunOptions['mcpServers']; taskId?: string; parentSessionId?: string },
  model?: string,
): { config?: Record<string, unknown> } {
  const config = {
    ...(mcpConfigParam(o).config ?? {}),
    ...(browserCallerConfigParam(o).config ?? {}),
    ...(identityConfigParam(o).config ?? {}),
    ...(autoCompactConfigParam(model).config ?? {}),
  };
  return Object.keys(config).length > 0 ? { config } : {};
}

// ───────────── 进程 ─────────────

/**
 * 委派进程关掉的 Codex 功能：
 * - computer_use：操作用户桌面；委派是免审批 + 完全访问，不能让它接管键鼠。
 * - 下级代理：委派本身就是子代理，再派下级的话工具步骤全在下级线程里，界面看不到、额度和时长也不可控。
 *   v1（features.multi_agent）关开关即可；v2 由模型目录的 multi_agent_version 强制开启，features.multi_agent_v2=false 关不掉，
 *   同时用 agents.enabled=false 关闭原生多代理工具、features.multi_agent_v2.disable_native_tools=true 隐藏 v2 工具，
 *   并把每个会话的线程上限压到 1（只剩根线程），spawn_agent 会直接返回 "agent thread limit reached"。
 *   0.179.0 离线 prompt-input 实测 v1/v2 模型均不再出现 spawn_agent 等原生工具；用户配置里 multi_agent_v2
 *   写成布尔或表都能被这条覆盖（离线假模型实测）。旧版必须按版本分层（见 codexNativeSubagentArgs）：
 *   0.144.x 把 agents.enabled=false 解析成角色表项（AgentRoleToml）导致启动失败，且无法隐藏原生子代理工具，
 *   因此最低支持版本提升到 0.145.0（创建会话前直接拒绝并提示升级）；0.145.0–0.162.x 支持 agents.enabled=false，
 *   但不支持 disable_native_tools；disable_native_tools 从 0.163.0 起支持（离线旧版实测 + 源码标签核对）。
 * - 其余是委派用不上、只会撑大首请求的内容：整块 skill 清单与自带 skill（委派只用主代理传入的），
 *   以及目标、休眠、插件、应用、工具推荐、生图、浏览器这些功能的工具。
 * - 向用户提问：request_user_input / request_user_input_async 由 tools.experimental_request_user_input.enabled（默认开）控制，
 *   与 features 无关，关掉后两者都不再注册；委派没人回答提问。send_message_to_user_async 由模型目录的
 *   experimental_supported_tools 强制加入，只能整体替换模型目录才能去掉，代价太大，保留。
 * 原生自动压缩只作兜底（宿主在 19 万主动压缩，见 compact.ts），不再在进程级写死 19 万：
 * 按线程模型窗口在 thread/start、thread/resume 的 config 里设 nativeCompactTokens(window)（约窗口 90%），
 * 窗口未知时不设（Codex 默认约 90% 窗口）。
 */
export const CODEX_DELEGATE_DISABLED_FEATURES = [
  'computer_use',
  'multi_agent',
  'goals',
  'sleep_tool',
  'plugins',
  'apps',
  'tool_suggest',
  'image_generation',
  'browser_use',
] as const;

export const CODEX_DISABLE_NATIVE_TOOLS_MIN = '0.163.0';

/**
 * 原生子代理禁用参数，按版本分层：
 * - 所有支持的版本（>= 0.145.0）：关闭 multi_agent_v2 特性 + 线程上限压到 1 + agents.enabled=false；
 * - >= 0.163.0：再加 features.multi_agent_v2.disable_native_tools=true（0.145.0–0.162.x 无此字段会报错）。
 * 版本未知时只传各版本共用的前三项，由 CodexProc 握手后按实际版本补齐；确认不了就拒绝，不放开原生子代理。
 */
export function codexNativeSubagentArgs(version?: string | null): string[] {
  const args = [
    '-c', 'features.multi_agent_v2=false',
    '-c', 'features.multi_agent_v2.max_concurrent_threads_per_session=1',
    '-c', 'agents.enabled=false',
  ];
  if (version && !versionLess(version, CODEX_DISABLE_NATIVE_TOOLS_MIN)) {
    args.push('-c', 'features.multi_agent_v2.disable_native_tools=true');
  }
  return args;
}

/** 功能开关名单 = 默认 ∪ 覆盖禁用的 − 覆盖放开的；线程上限、skill、提问工具这些固定参数不受覆盖影响 */
export function codexDelegateFeatureArgs(
  tuning: DelegateTuning = EMPTY_DELEGATE_TUNING,
): string[] {
  const args: string[] = [];
  for (const f of tunedDenyList(CODEX_DELEGATE_DISABLED_FEATURES, 'codex', tuning)) {
    if (/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/.test(f)) args.push('-c', `features.${f}=false`);
  }
  args.push(
    '-c',
    'skills.include_instructions=false',
    '-c',
    'skills.bundled.enabled=false',
    '-c',
    'tools.experimental_request_user_input.enabled=false',
  );
  return args;
}

/** 没有覆盖时的参数，不含按版本变化的原生子代理禁用项 */
export const DELEGATE_FEATURE_ARGS: readonly string[] = codexDelegateFeatureArgs();

/** 一个常驻 codex app-server 进程 + 它上面的 JSON-RPC 连接 */
export class CodexProc {
  readonly threads = new Map<string, ThreadState>();
  lastActivity: number;
  emptySince: number | null;
  slots = 0;
  /** 进程级浏览器调用方标识：codex 的 shell 只继承 shell_environment_policy，进程环境变量到不了，所以用 -c 传；进程退出时释放 */
  readonly browserCaller = newProcessCaller();
  initialized = false;
  ready!: Promise<void>;
  draining = false;
  dead = false;
  unexpectedExit = false;
  /** 进程不可用（退出 / 被关闭）时 resolve 为原因；不会 reject */
  readonly gone: Promise<Error>;
  private resolveGone!: (e: Error) => void;
  private goneErr: Error | null = null;
  /** 每轮各自登记、结束时注销：不在常驻的 gone 上一轮挂一个回调 */
  private readonly goneWaiters = new Set<(e: Error) => void>();
  private deathError: Error | null = null;
  private exited = false;
  private ended = false;
  private closed = false;
  private resolveClosed!: () => void;
  private readonly closedPromise = new Promise<void>(resolve => { this.resolveClosed = resolve; });
  private readonly closeWaiters = new Set<(e: Error) => void>();
  readonly notLoggedInMsg: string;
  private conn!: JsonRpcConnection;
  private proc!: ChildProcess;
  private restarting = false;

  constructor(
    readonly key: string,
    info: { execPath: string },
    cwd: string,
    readonly account: CodexAccountRef,
    readonly generation: number,
    private readonly ctx: Ctx,
    readonly accountCurrent: () => boolean = () => true,
  ) {
    this.notLoggedInMsg = codexNotLoggedInMessage(account);
    this.lastActivity = ctx.now();
    this.emptySince = this.lastActivity;
    this.gone = new Promise<Error>((r) => {
      this.resolveGone = r;
    });
    if (account.dir) {
      try {
        ensureCodexHome(account.dir);
      } catch { /* spawn 之后由 codex 自己报错 */ }
    }
    const featureArgs = ctx.skipDelegateArgs ? [] : ctx.textOnly
      ? [
          ...DELEGATE_FEATURE_ARGS,
          // 原生子代理禁用项统一加在末尾，这里跳过，避免同一个键传两次
          ...Object.entries(TEXT_ONLY_CONFIG).filter(([key]) => !key.startsWith('features.multi_agent_v2.'))
            .flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]),
          ...(isWin ? ['-c', 'windows.sandbox="unelevated"'] : []),
        ]
      : [...codexDelegateFeatureArgs(getDelegateTuning()), ...codexBrowserCallerArgs(this.browserCaller)];
    // 额外参数放在固定功能参数之前，确保原生子代理禁用等固定项不会被覆盖
    const base = [...codexAccountArgs(account.dir), ...(ctx.extraArgs ?? []), ...featureArgs];
    // 文本模式本来就要求 0.175.0 以上，直接用全量参数。
    let version = ctx.textOnly ? CODEX_DISABLE_NATIVE_TOOLS_MIN : ctx.version;
    let args = [...base, ...codexNativeSubagentArgs(version)];
    const reopen = async (next: string[]) => {
      await this.closeBootstrapProcess();
      if (proxyPending()) await waitProxyReady();
      if (this.dead) throw this.deathError;
      this.connect(info.execPath, cwd, next);
    };
    this.connect(info.execPath, cwd, args);
    this.ready = this.handshake()
      .catch((error) => {
        // 0.144.x 及更早不认识共用参数，会在握手前退出；原错误一并带上，不据此重试。
        if (!version && !ctx.textOnly && this.unexpectedExit) throw new Error(`${CODEX_VERSION_UNKNOWN}\n${errMsg(error)}`);
        throw error;
      })
      .then(async (actual) => {
        if (!ctx.textOnly) {
          const confirm = (v: string | null | undefined): string => {
            if (!v) throw new Error(CODEX_VERSION_UNKNOWN);
            if (versionLess(v, MIN_CODEX_VERSION)) throw new Error(codexVersionTooOldMessage(v));
            return v;
          };
          const fits = (v: string) => codexNativeSubagentArgs(v).length === codexNativeSubagentArgs(version).length;
          const first = confirm(actual ?? version);
          if (!fits(first)) {
            // 只在握手成功并确认了版本时重开一次；启动和握手报错都不重试。
            version = first;
            args = [...base, ...codexNativeSubagentArgs(version)];
            await reopen(args);
            if (!fits(confirm(await this.handshake() ?? version))) throw new Error(CODEX_VERSION_UNKNOWN);
          }
        }
        this.notify('initialized');
        if (ctx.textOnly) {
          const active = await this.enabledMcpServers(cwd);
          if (active.length) {
            // 覆盖表按字面量匹配服务名，包括名称中的点；空表无法清除继承的服务。
            const servers = active.map((name) => `${JSON.stringify(name)}={ enabled=false }`).join(', ');
            await reopen([...args, '-c', `mcp_servers={ ${servers} }`]);
            await this.handshake();
            this.notify('initialized');
            if ((await this.enabledMcpServers(cwd)).length) throw new Error('无法关闭 Codex 文本模式继承的 MCP 服务');
          }
        }
        this.initialized = true;
      })
      .catch((error) => {
        const e = ctx.textOnly ? textOnlyProtocolError(error) : error;
        this.shutdown(e instanceof Error ? e : new Error(String(e)));
        throw e;
      });
    this.ready.catch(() => {});
  }

  /** 返回握手里的实际版本；确认参数合适后再由调用方发 initialized */
  private async handshake(): Promise<string | null> {
    const response = await this.request<{ userAgent?: string }>('initialize', {
      clientInfo: CLIENT_INFO,
      capabilities: { experimentalApi: this.ctx.textOnly, requestAttestation: false },
    });
    const version = codexHandshakeVersion(response?.userAgent);
    if (this.ctx.textOnly) {
      // 老版本可能忽略未知字段，不能仅凭 thread/start 返回成功判断 environments 已生效。
      if (!version || versionLess(version, '0.175.0')) throw new Error(TEXT_ONLY_UNSUPPORTED);
    }
    return version;
  }

  async enabledMcpServers(cwd: string): Promise<string[]> {
    const { config } = await this.request<{ config?: { mcp_servers?: Record<string, { enabled?: boolean }> } }>('config/read', { cwd });
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('无法读取 Codex 文本模式的 MCP 配置');
    const servers = config.mcp_servers;
    if (servers === undefined) return [];
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('无法读取 Codex 文本模式的 MCP 配置');
    return Object.keys(servers).filter((name) => servers[name]?.enabled !== false);
  }

  private async closeBootstrapProcess(): Promise<void> {
    if (this.dead) throw this.deathError;
    this.restarting = true;
    const proc = this.proc;
    await new Promise<void>((resolve) => {
      proc.once('close', resolve);
      proc.stdin?.end();
      if (this.pid) this.ctx.kill(this.pid);
    });
    this.restarting = false;
  }

  private connect(execPath: string, cwd: string, args: string[]): void {
    if (!this.accountCurrent()) throw new Error('账号已失效');
    const { ctx, account } = this;
    const cliArgs = [...args, 'app-server', '--listen', 'stdio://'];
    const spec = ctx.skipDelegateArgs && /\.[cm]?js$/i.test(execPath)
      ? spawnSpec(process.execPath, [execPath, ...cliArgs]) : spawnSpec(execPath, cliArgs);
    try {
      const env = stripInheritedIdentity(codexAccountEnv(account.dir, ctx.baseEnv));
      assertProxyReady();
      this.proc = ctx.spawn(spec.command, spec.args, {
        cwd,
        env: ctx.backend ? delegateEnv(env, ctx.backend) : env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: spec.verbatim,
      });
    } catch (e) {
      throw new Error(`无法启动委派进程: ${errMsg(e)}`);
    }
    const proc = this.proc;
    this.exited = false;
    this.ended = false;
    if (proc.pid) recordChild(proc.pid, 'codex', formatSpawnCmd(spec.command, spec.args), ctx.backend && delegateMeta(ctx.backend));
    this.conn = new JsonRpcConnection({
      write: (line) => {
        this.lastActivity = ctx.now();
        try {
          return proc.stdin?.write(line) !== undefined;
        } catch {
          return false;
        }
      },
      timeoutMs: ctx.requestTimeoutMs,
      onNotification: (method, params) => this.onNotification(method, params),
      onServerRequest: (method, params) => this.onServerRequest(method, params),
    });
    if (!ctx.backend || !isBackendDirect(ctx.backend)) watchProxyChild(proc, () => this.shutdown(new Error('代理策略已变化，请重新发送'), { sync: true, unexpected: true }));
    proc.stdout?.on('data', (d: Buffer | string) => this.conn.feed(d));
    proc.stdout?.on('end', () => this.conn.end());
    proc.stderr?.on('data', (d: Buffer | string) => this.conn.feedStderr(d));
    proc.stdin?.on('error', () => { /* 进程已退出的 EPIPE，由 close 处理 */ });
    let spawned = proc.pid !== undefined;
    proc.once('spawn', () => { spawned = true; });
    // exit 后 PID 可复用，管道则可能尚未 close。
    proc.once('exit', () => { if (this.proc === proc) this.ended = true; });
    proc.on('error', () => {
      if (this.proc !== proc || this.exited) return;
      // 仅在从未启动且没有 PID 时无需等 close；已启动的进程仍持有目录。
      if (!spawned && proc.pid === undefined) this.exited = true;
      this.shutdown(new Error(this.exited ? '无法启动委派进程' : '委派进程异常'), { unexpected: true });
      this.finishClose();
    });
    proc.once('close', (code) => {
      if (this.proc !== proc) return;
      this.exited = true;
      const tail = this.conn.stderrTail;
      if (!this.restarting) this.shutdown(new Error(`委派进程退出（退出码 ${code}）${tail ? `\n${tail}` : ''}`), { unexpected: true });
      this.finishClose();
    });
  }

  /** 进程没了时回调一次（已经没了就立即回调）；返回注销函数 */
  onGone(cb: (e: Error) => void): () => void {
    if (this.closed) {
      cb(this.deathError!);
      return () => {};
    }
    this.closeWaiters.add(cb);
    return () => this.closeWaiters.delete(cb);
  }

  /** 请求失败立即通知，不能据此释放工作目录。 */
  onUnavailable(cb: (e: Error) => void): () => void {
    if (this.goneErr) {
      cb(this.goneErr);
      return () => {};
    }
    this.goneWaiters.add(cb);
    return () => this.goneWaiters.delete(cb);
  }

  /** shutdown 先注销请求，Windows 要等子进程真正关闭才会释放 cwd。 */
  whenClosed(): Promise<void> {
    return this.closedPromise;
  }

  private finishClose(): void {
    if (!this.dead || !this.exited || this.closed) return;
    this.closed = true;
    this.resolveClosed();
    this.ctx.onGone(this);
    for (const cb of this.closeWaiters) {
      try { cb(this.deathError!); } catch { /* 互不影响 */ }
    }
    this.closeWaiters.clear();
  }

  /** 失效进程不再接单。等选取结束后再关空闲进程，避免同步 close 重入排队。 */
  checkAccount(): boolean {
    if (this.accountCurrent()) return true;
    if (!this.dead && !this.draining) {
      this.draining = true;
      queueMicrotask(() => {
        if (!this.dead && !this.busy && this.slots === 0) this.shutdown(new Error('账号已失效'));
      });
    }
    return false;
  }

  get pid(): number | undefined {
    return this.ended || this.exited ? undefined : this.proc.pid;
  }

  get busy(): boolean {
    for (const s of this.threads.values()) if (s.busy) return true;
    return false;
  }

  setThread(id: string, s: ThreadState): void {
    this.threads.set(id, s);
    this.emptySince = null;
  }

  deleteThread(id: string): void {
    this.threads.delete(id);
    if (this.threads.size === 0) this.emptySince = this.ctx.now();
  }

  request<T = any>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (this.dead) return Promise.reject(this.deathError ?? new Error('委派进程已退出'));
    if (method !== 'turn/interrupt' && method !== 'thread/unsubscribe' && !this.checkAccount()) {
      return Promise.reject(new Error('账号已失效'));
    }
    return this.conn.request<T>(method, params, timeoutMs === undefined ? {} : { timeoutMs });
  }

  notify(method: string, params?: unknown): void {
    this.conn.notify(method, params);
  }

  private onNotification(method: string, params: unknown): void {
    if (method === N.rateLimitsUpdated) {
      try {
        if (!this.dead && this.checkAccount()) this.ctx.onRateLimits?.(this.account.id, params);
      } catch { /* 回调异常不影响进程 */ }
      return;
    }
    const tid = threadIdOf(params);
    if (!tid) {
      // 不带线程的 error（比如整个连接的鉴权失败）：每个在跑的线程都记下，失败时能给出原因
      if (method === N.error) for (const t of this.threads.values()) t.sink?.(method, params);
      return;
    }
    const t = this.threads.get(tid);
    if (!t) return;
    if (method === N.threadClosed) {
      // 线程在服务端已卸载：在跑的一轮由 sink 收尾；之后再用这个 id 要重新 thread/resume
      t.sink?.(method, params);
      this.deleteThread(tid);
      return;
    }
    if (method === N.threadTokenUsage) {
      const u = parseTokenUsage((params as Json)?.tokenUsage);
      if (u) {
        t.lastTotal = u.total;
        const ctx = u.last.inputTokens > 0 ? u.last.inputTokens : u.last.totalTokens;
        if (ctx > 0) t.lastContextTokens = ctx;
      }
    }
    t.sink?.(method, params);
  }

  /** 服务端发起的请求：无人值守，审批一律放行（子代理不做工具权限拦截）；提问不阻塞；其它方法不支持 */
  private onServerRequest(method: string, params: any): unknown {
    if (this.ctx.onServerRequest) {
      return Promise.resolve(this.ctx.onServerRequest(method, params))
        .then(result => result === undefined ? this.delegateRequest(method, params) : result);
    }
    return this.delegateRequest(method, params);
  }

  private delegateRequest(method: string, params: any): unknown {
    switch (method) {
      case SR.commandApproval:
      case SR.fileApproval:
        return { decision: this.ctx.textOnly ? 'decline' : 'accept' };
      case SR.legacyExecApproval:
      case SR.legacyPatchApproval:
        return { decision: this.ctx.textOnly ? 'denied' : 'approved' };
      case SR.permissionsApproval:
        return { permissions: this.ctx.textOnly ? {} : params?.permissions ?? {}, scope: 'turn' };
      case SR.userInput: {
        const answers: Record<string, { answers: string[] }> = {};
        for (const q of Array.isArray(params?.questions) ? params.questions : []) {
          if (!q || typeof q.id !== 'string') continue;
          const first = Array.isArray(q.options) && q.options.length ? q.options[0]?.label : null;
          answers[q.id] = { answers: [typeof first === 'string' && first ? first : USER_INPUT_PLACEHOLDER] };
        }
        return { answers };
      }
      case SR.elicitation:
        return { action: 'decline', content: null, _meta: null };
      case SR.dynamicTool:
        return { contentItems: [{ type: 'inputText', text: '客户端不支持该动态工具' }], success: false };
      case SR.authRefresh:
        // 委派用的是账号目录里的 auth.json，不托管外部令牌：明确告诉它刷新不了（让它按未登录报错）
        throw new RpcError('本应用不托管 ChatGPT 令牌，请重新登录这个 Codex 账号', -32601);
      case SR.attestation:
        throw new RpcError('不支持设备证明（attestation）', -32601);
      default:
        throw new RpcError(`Method not found: ${method}`, -32601);
    }
  }

  /** 立即让所有 pending 失败；等 close 后由 finishClose 通知池移除。 */
  shutdown(err: Error, opts: { sync?: boolean; unexpected?: boolean } = {}): void {
    if (this.dead) return;
    this.dead = true;
    this.unexpectedExit = !!opts.unexpected;
    this.deathError = err;
    this.ctx.onUnavailable?.();
    releaseBrowserCallerId(this.browserCaller);
    this.conn.failAll(err);
    this.goneErr = err;
    this.resolveGone(err);
    for (const w of [...this.goneWaiters]) {
      try {
        w(err);
      } catch { /* ignore */ }
    }
    this.goneWaiters.clear();
    this.finishClose();
    if (this.pid) {
      try {
        (opts.sync ? this.ctx.killSync : this.ctx.kill)(this.pid);
      } catch { /* ignore */ }
    }
  }
}

type WatchdogReason = 'first' | 'idle' | 'tool';

/** 线程开 / 恢复失败时认未登录：只认明确的字样（「author」之类不算） */
const CODEX_AUTH_RE =
  /\b(?:unauthori[sz]ed|401|not (?:logged|signed) in|(?:log|sign) ?in (?:required|again|expired)|please (?:log|sign) ?in|auth(?:entication)? (?:required|failed|expired|error)|token (?:expired|invalid|revoked)|refresh token)\b/i;

type TurnOutcome =
  | { kind: 'done'; result: Omit<BackendResult, 'sessionId'> }
  | { kind: 'stuck'; returned: boolean; reason: WatchdogReason; toolCalls: number }
  | { kind: 'crashed'; error: Error; toolCalls: number };

interface Choice {
  model?: string;
  effort?: string;
}

// ───────────── 池 ─────────────

let poolSequence = 0;

export class CodexPool {
  private readonly buckets = new Map<string, CwdPool>();
  private readonly cwdHolds = new Map<string, number>();
  private readonly poolSequence = ++poolSequence;
  private sweepJob: string | null = null;
  private readonly spawn: typeof nodeSpawn;
  private readonly kill: (pid: number) => void;
  private readonly now: () => number;
  private readonly versionOf: (execPath: string) => string | null;
  private readonly activeAccountId: () => string;
  private readonly heldAccountIds?: () => readonly string[];
  private readonly captureAccount?: CodexPoolOptions['captureAccount'];
  private readonly executionGeneration?: CodexPoolOptions['executionGeneration'];
  private readonly onRateLimits?: (accountId: string, raw: unknown) => void;
  private readonly sessionIdleMs: number;
  private readonly processIdleMs: number;
  private readonly extraProcessIdleMs: number;
  private readonly sweepMs: number;
  private readonly firstUpdateMs: number;
  private readonly idleUpdateMs: number;
  private readonly toolIdleMs: number;
  private readonly sessionTimeoutMs: number;
  private readonly compactTimeoutMs: number;
  private readonly cancelGraceMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxPromptsPerProc: number;
  private readonly maxProcsPerCwd: number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly textOnly: boolean;
  /** (execPath + accountId) → 模型列表缓存（账号级，与工作区无关） */
  private readonly modelCache = new Map<string, DelegateModelList>();
  private readonly modelCurrent = new Map<string, () => boolean>();
  /** (execPath + accountId) → 模型 id → 支持的强度（用于把不支持的强度落到默认） */
  private readonly effortCache = new Map<string, Map<string, { efforts: string[]; def: string | null }>>();
  /** 同一账号并发刷新模型表时的请求代次：旧请求不能覆盖新缓存 */
  private modelRequestSeq = 0;
  private readonly modelLatestRequest = new Map<string, number>();
  private generation = 0;
  private closing?: Promise<void>;
  /** 运行期发现协议不兼容（-32601 / 子命令不认识）时的原因；null = 正常 */
  private incompatible: string | null = null;

  constructor(opts: CodexPoolOptions = {}) {
    this.captureAccount = opts.captureAccount;
    this.executionGeneration = opts.executionGeneration;
    this.spawn = opts.spawn ?? nodeSpawn;
    this.kill = opts.kill ?? killTree;
    this.now = opts.now ?? Date.now;
    this.versionOf = opts.versionOf ?? cachedVersionForPath;
    this.activeAccountId = opts.activeAccountId ?? (() => DEFAULT_ID);
    this.heldAccountIds = opts.heldAccountIds;
    this.onRateLimits = opts.onRateLimits;
    this.sessionIdleMs = opts.sessionIdleMs ?? 5 * 60_000;
    this.processIdleMs = opts.processIdleMs ?? 10 * 60_000;
    this.extraProcessIdleMs = opts.extraProcessIdleMs ?? 2 * 60_000;
    this.sweepMs = opts.sweepMs ?? 60_000;
    this.firstUpdateMs = opts.firstUpdateMs ?? 120_000;
    this.idleUpdateMs = opts.idleUpdateMs ?? 600_000;
    this.toolIdleMs = opts.toolIdleMs ?? 30 * 60_000;
    this.sessionTimeoutMs = opts.sessionTimeoutMs ?? opts.requestTimeoutMs ?? 180_000;
    this.compactTimeoutMs = opts.compactTimeoutMs ?? 5 * 60_000;
    this.cancelGraceMs = opts.cancelGraceMs ?? 10_000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 60_000;
    // 同一账号同一工作区最多同时 12 个委派：4 线程 / 进程 × 3 进程
    this.maxPromptsPerProc = opts.maxPromptsPerProc ?? 4;
    this.maxProcsPerCwd = opts.maxProcsPerCwd ?? 3;
    this.baseEnv = opts.baseEnv ?? process.env;
    this.textOnly = opts.textOnly ?? false;
  }

  // ── 协议不兼容标记 ──

  /** 运行期发现的协议不兼容原因（供 availability 显示）；null = 没有 */
  protocolIncompatible(): string | null {
    return this.incompatible;
  }

  clearIncompatible(): void {
    this.incompatible = null;
  }

  /** 错误若属于协议不兼容就标记（返回是否标记了） */
  private noteError(e: unknown): boolean {
    if (!isProtocolIncompatible(e)) return false;
    this.incompatible = `Codex CLI 与委派所需的协议不兼容（${errMsg(e).split('\n')[0]!.slice(0, 120)}），请升级 Codex CLI`;
    return true;
  }

  // ── 分桶 / 租约 ──

  private cwdKeyOf(execPath: string, cwd: string): string {
    const abs = path.resolve(cwd);
    return execPath + '\0' + (isWin ? abs.toLowerCase() : abs);
  }

  private keyOf(execPath: string, cwd: string, accountId: string): string {
    const abs = path.resolve(cwd);
    return execPath + '\0' + accountId + '\0' + (isWin ? abs.toLowerCase() : abs);
  }

  private modelKeyOf(execPath: string, accountId: string): string {
    return execPath + '\0' + accountId;
  }

  private getBucket(key: string, accountId: string, cwdKey: string): CwdPool {
    if (this.closing) throw new Error('已关闭');
    let b = this.buckets.get(key);
    if (!b) {
      b = { accountId, cwdKey, procs: [], waiters: [] };
      this.buckets.set(key, b);
    }
    return b;
  }

  private maybeCleanBucket(key: string): void {
    const b = this.buckets.get(key);
    if (b && b.procs.length === 0 && b.waiters.length === 0) this.buckets.delete(key);
    let anyProcs = false;
    for (const bucket of this.buckets.values()) {
      if (bucket.procs.length > 0) {
        anyProcs = true;
        break;
      }
    }
    if (!anyProcs) this.stopTimer();
  }

  private matchesTarget(proc: CodexProc, account: CodexAccountRef): boolean {
    return !this.executionGeneration || (proc.account.id === account.id &&
      proc.account.generation === account.generation && proc.account.dir === account.dir);
  }

  /** 首次选择时复制目标，等待和重试只能复核，不能重新认领同名账号。 */
  private pinAccount(account: CodexAccountRef): CodexAccountRef {
    if (!this.executionGeneration) return account;
    let generation: number | undefined;
    try { generation = this.executionGeneration(account.id); } catch { throw new Error('账号已失效'); }
    if (!generation || !Number.isSafeInteger(generation) || generation < 1 ||
        (account.generation !== undefined && generation !== account.generation)) throw new Error('账号已失效');
    return { ...account, generation };
  }

  private capture(account: CodexAccountRef): () => boolean {
    const { id } = account;
    if (!this.captureAccount && !this.executionGeneration) return () => true;
    let check: (() => boolean) | undefined;
    try { check = this.captureAccount?.(id); } catch { throw new Error('账号已失效'); }
    // 一次失配即永久作废，避免旧进程或缓存随重新登录恢复有效。
    let valid = true;
    const current = () => {
      if (valid) {
        try {
          valid = (!this.executionGeneration || this.executionGeneration(id) === account.generation) &&
            (!this.captureAccount || check?.() === true);
        } catch { valid = false; }
      }
      return valid;
    };
    if (!current()) throw new Error('账号已失效');
    return current;
  }

  private spawnProc(key: string, bucket: CwdPool, execPath: string, cwd: string, account: CodexAccountRef): CodexProc {
    const version = this.versionOf(execPath);
    if (version && versionLess(version, MIN_CODEX_VERSION)) throw new Error(codexVersionTooOldMessage(version));
    let current: () => boolean;
    try { current = this.capture(account); }
    catch (e) { this.maybeCleanBucket(key); throw e; }
    const p = new CodexProc(key, { execPath }, cwd, account, this.generation, {
      backend: 'codex',
      spawn: this.spawn,
      kill: this.kill,
      killSync: this.kill === killTree ? killTreeSync : this.kill,
      now: this.now,
      version,
      requestTimeoutMs: this.requestTimeoutMs,
      baseEnv: this.baseEnv,
      textOnly: this.textOnly,
      onRateLimits: this.onRateLimits,
      onUnavailable: () => this.drainWaiters(key, execPath, cwd),
      onGone: (gone) => {
        const idx = bucket.procs.indexOf(gone);
        if (idx >= 0) bucket.procs.splice(idx, 1);
        this.maybeCleanBucket(key);
      },
    }, current);
    bucket.procs.push(p);
    this.startTimer();
    return p;
  }

  private makeLease(proc: CodexProc, key: string, execPath: string, cwd: string): Lease {
    let released = false;
    return {
      proc,
      release: () => {
        if (released) return;
        released = true;
        proc.slots = Math.max(0, proc.slots - 1);
        if ((proc.draining || proc.generation !== this.generation || !proc.checkAccount()) && proc.slots === 0 && !proc.dead) {
          proc.shutdown(new Error('委派进程排空完成，已终止'));
        } else {
          this.drainWaiters(key, execPath, cwd);
        }
      },
    };
  }

  private closeThreadQuietly(proc: CodexProc, threadId: string): void {
    proc.deleteThread(threadId);
    proc.request('thread/unsubscribe', { threadId }).catch(() => {});
  }

  /** 尝试同步占一个并发槽位；没有空位且已达进程上限返回 null */
  private tryAcquire(key: string, bucket: CwdPool, execPath: string, cwd: string, account: CodexAccountRef, sessionId?: string): Lease | null {
    this.pinAccount(account);
    for (const p of bucket.procs) {
      if (!p.dead && !p.draining && p.checkAccount() && !this.matchesTarget(p, account)) {
        throw new Error('账号已失效');
      }
    }
    const retired = (p: CodexProc) => p.draining || p.generation !== this.generation;
    let owner: CodexProc | undefined;
    if (sessionId) {
      owner = bucket.procs.find((p) => !p.dead && p.threads.has(sessionId));
      if (owner) {
        if (owner.threads.get(sessionId)!.busy) throw new BackendError('该 conversation_id 正在执行中', sessionId, account.id);
        if (!retired(owner) && owner.slots < this.maxPromptsPerProc) {
          owner.slots++;
          return this.makeLease(owner, key, execPath, cwd);
        }
        if (!owner.accountCurrent()) owner = undefined;
      }
    }

    let best: CodexProc | null = null;
    for (const p of bucket.procs) {
      if (p.dead || retired(p) || p.slots >= this.maxPromptsPerProc) continue;
      if (!best || p.slots < best.slots) best = p;
    }
    if (best) {
      if (owner && owner !== best && sessionId) this.closeThreadQuietly(owner, sessionId);
      best.slots++;
      return this.makeLease(best, key, execPath, cwd);
    }

    const activeProcs = bucket.procs.filter((p) => !p.dead && !retired(p)).length;
    if (activeProcs < this.maxProcsPerCwd) {
      const p = this.spawnProc(key, bucket, execPath, cwd, account);
      if (owner && sessionId) this.closeThreadQuietly(owner, sessionId);
      p.slots++;
      return this.makeLease(p, key, execPath, cwd);
    }
    return null;
  }

  private drainWaiters(key: string, execPath: string, cwd: string): void {
    const bucket = this.buckets.get(key);
    if (!bucket) return;
    if (bucket.waiters.length && proxyPending()) {
      if (bucket.waitingForProxy) return;
      bucket.waitingForProxy = true;
      void waitProxyReady().then(() => {
        bucket.waitingForProxy = false;
        if (this.buckets.get(key) === bucket) this.drainWaiters(key, execPath, cwd);
      }, error => {
        bucket.waitingForProxy = false;
        for (const w of bucket.waiters.splice(0)) {
          w.signal.removeEventListener('abort', w.onAbort);
          w.reject(error);
        }
        this.maybeCleanBucket(key);
      });
      return;
    }
    while (bucket.waiters.length > 0) {
      const w = bucket.waiters[0]!;
      if (w.signal.aborted) {
        bucket.waiters.shift();
        continue;
      }
      let lease: Lease | null;
      try {
        lease = this.tryAcquire(key, bucket, execPath, cwd, w.account, w.sessionId);
      } catch (e) {
        bucket.waiters.shift();
        w.signal.removeEventListener('abort', w.onAbort);
        w.reject(e instanceof Error ? e : new Error(String(e)));
        continue;
      }
      if (!lease) break;
      bucket.waiters.shift();
      w.signal.removeEventListener('abort', w.onAbort);
      w.resolve(lease);
    }
  }

  /** 占一个进程槽位（必要时扩容或 FIFO 排队），并等进程 initialize 完成 */
  private async acquireSlot(execPath: string, cwd: string, account: CodexAccountRef, signal: AbortSignal, sessionId?: string): Promise<Lease> {
    if (proxyPending()) await waitProxyReady({ signal });
    if (signal.aborted) throw cancelled();
    const key = this.keyOf(execPath, cwd, account.id);
    const bucket = this.getBucket(key, account.id, this.cwdKeyOf(execPath, cwd));
    let lease: Lease | null;
    try { lease = this.tryAcquire(key, bucket, execPath, cwd, account, sessionId); }
    catch (e) { this.maybeCleanBucket(key); throw e; }
    if (!lease) {
      lease = await new Promise<Lease>((resolve, reject) => {
        const waiter: Waiter = {
          account,
          sessionId,
          signal,
          resolve,
          reject,
          onAbort: () => {
            const idx = bucket.waiters.indexOf(waiter);
            if (idx >= 0) bucket.waiters.splice(idx, 1);
            this.maybeCleanBucket(key);
            reject(cancelled());
          },
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
        bucket.waiters.push(waiter);
      });
    }
    const ab = abortPromise(signal);
    try {
      const res = await Promise.race([lease.proc.ready.then(() => 'ready' as const), ab.p]);
      if (res === 'abort') {
        lease.release();
        throw cancelled();
      }
      if (!lease.proc.checkAccount()) throw new Error('账号已失效');
      return lease;
    } catch (e) {
      lease.release();
      throw e;
    } finally {
      ab.off();
    }
  }

  /** 仅用于 models() / readAccount() 等读取：取现有进程或起一个，不占 prompt 槽位 */
  private async getAnyProc(execPath: string, cwd: string, account: CodexAccountRef): Promise<CodexProc> {
    if (proxyPending()) {
      await waitProxyReady();
      this.pinAccount(account);
    }
    const key = this.keyOf(execPath, cwd, account.id);
    const bucket = this.getBucket(key, account.id, this.cwdKeyOf(execPath, cwd));
    let p = bucket.procs.find((x) => !x.dead && !x.draining && x.generation === this.generation && x.checkAccount());
    if (!p) p = this.spawnProc(key, bucket, execPath, cwd, account);
    try { await p.ready; }
    catch (e) {
      if (!p.checkAccount()) throw new Error('账号已失效');
      throw e;
    }
    if (p.dead || !p.checkAccount() || !this.matchesTarget(p, account)) throw new Error('账号已失效');
    return p;
  }

  /** 后台预热该工作区：还没有活进程就起一个并完成握手，失败静默 */
  prewarm(execPath: string, cwd: string, account: CodexAccountRef = defaultAccount()): void {
    try { account = this.pinAccount(account); } catch { return; }
    if (proxyPending()) {
      void waitProxyReady().then(() => this.prewarm(execPath, cwd, account)).catch(() => {});
      return;
    }
    const key = this.keyOf(execPath, cwd, account.id);
    const bucket = this.getBucket(key, account.id, this.cwdKeyOf(execPath, cwd));
    if (bucket.procs.some((p) => !p.dead && !p.draining && p.generation === this.generation && p.checkAccount())) return;
    try {
      const p = this.spawnProc(key, bucket, execPath, cwd, account);
      void p.ready.catch((e) => {
        if (p.accountCurrent()) this.noteError(e);
      });
    } catch { /* 静默 */ }
  }

  /** 持有期间不回收该工作区当前活跃账号的热进程；返回幂等释放函数 */
  hold(execPath: string, cwd: string): () => void {
    const cwdKey = this.cwdKeyOf(execPath, cwd);
    this.cwdHolds.set(cwdKey, (this.cwdHolds.get(cwdKey) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.cwdHolds.get(cwdKey) ?? 0) - 1;
      if (next <= 0) this.cwdHolds.delete(cwdKey);
      else this.cwdHolds.set(cwdKey, next);
    };
  }

  private startTimer(): void {
    if (this.sweepJob) return;
    const pool = `codex-${this.poolSequence}`;
    this.sweepJob = scheduler.upsertKeyed({
      id: 'delegate.codex.pool-sweep',
      owner: `pool:${pool}`,
      title: 'Codex 委派进程池回收',
      group: 'delegate',
      lane: 'memory',
      cost: 'low',
      schedule: { kind: 'interval', everyMs: this.sweepMs },
      run: () => this.sweep(),
    }, pool);
  }

  private stopTimer(): void {
    if (!this.sweepJob) return;
    scheduler.unregister(this.sweepJob);
    this.sweepJob = null;
  }

  // ── 模型 / 账号读取 ──

  private requireCurrent(proc: CodexProc): void {
    if ((this.captureAccount || this.executionGeneration) && (proc.dead || proc.draining || !proc.checkAccount())) throw new Error('账号已失效');
  }

  private async readCurrent(proc: CodexProc, method: string, params?: unknown): Promise<unknown> {
    this.requireCurrent(proc);
    try {
      return await proc.request(method, params);
    } catch (e) {
      // 旧进程的协议错误不得把整个池标为不兼容。
      if (!proc.checkAccount()) throw new Error('账号已失效');
      throw e;
    }
  }

  private cached(key: string): DelegateModelList | undefined {
    const list = this.modelCache.get(key);
    if (!list || this.modelCurrent.get(key)?.()) return list;
    // 列表与强度表属于同一身份；新代刷新可能正在进行，不能在这里清请求序号。
    this.modelCache.delete(key);
    this.effortCache.delete(key);
    this.modelCurrent.delete(key);
    return undefined;
  }

  /** 读进程内已缓存的模型列表（不起进程不联网） */
  cachedModels(execPath: string, accountId: string): DelegateModelList | null {
    return this.cached(this.modelKeyOf(execPath, accountId)) ?? null;
  }

  /** Codex 的可用模型（model/list 分页拉全）；没有缓存（或要求刷新）时在 cwd 的进程上读取 */
  async models(o: { execPath: string; cwd: string; refresh?: boolean; account?: CodexAccountRef }): Promise<DelegateModelList> {
    const account = this.pinAccount(o.account ?? defaultAccount());
    const mKey = this.modelKeyOf(o.execPath, account.id);
    const cached = this.cached(mKey);
    if (cached && !o.refresh) return cached;
    const seq = ++this.modelRequestSeq;
    this.modelLatestRequest.set(mKey, seq);
    try {
      const proc = await this.getAnyProc(o.execPath, o.cwd, account);
      const pages: ModelListPage[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 20; i++) {
        const res = await this.readCurrent(proc, 'model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) });
        this.requireCurrent(proc);
        const page = parseModelPage(res);
        pages.push(page);
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      const list = parseCodexModels(pages, this.now());
      if (!list.models.length) throw new Error('没有返回模型列表，请稍后重试');
      const eff = new Map<string, { efforts: string[]; def: string | null }>();
      for (const pg of pages) for (const m of pg.data) {
        if (m.hidden) continue;
        eff.set(m.model, {
          efforts: DELEGATE_EFFORTS.filter((e) => m.supportedReasoningEfforts.includes(e)),
          def: isDelegateEffort(m.defaultReasoningEffort) ? m.defaultReasoningEffort : null,
        });
      }
      this.requireCurrent(proc);
      if (this.modelLatestRequest.get(mKey) !== seq) {
        return this.cached(mKey) ?? list;
      }
      this.modelCache.set(mKey, list);
      this.effortCache.set(mKey, eff);
      this.modelCurrent.set(mKey, proc.accountCurrent);
      return list;
    } catch (e) {
      this.noteError(e);
      throw e;
    }
  }

  /** account/read：账号登录态（用于探测是否已登录） */
  async readAccount(o: { execPath: string; cwd: string; account?: CodexAccountRef; refreshToken?: boolean }): Promise<CodexAccountInfo> {
    try {
      const proc = await this.getAnyProc(o.execPath, o.cwd, this.pinAccount(o.account ?? defaultAccount()));
      const response = await this.readCurrent(proc, 'account/read', { refreshToken: o.refreshToken === true });
      this.requireCurrent(proc);
      return parseAccount(response);
    } catch (e) {
      this.noteError(e);
      throw e;
    }
  }

  /** account/rateLimits/read：原始响应（含 rateLimitsByLimitId 多组视图） */
  async readRateLimitsRaw(o: { execPath: string; cwd: string; account?: CodexAccountRef }): Promise<unknown> {
    try {
      const proc = await this.getAnyProc(o.execPath, o.cwd, this.pinAccount(o.account ?? defaultAccount()));
      const response = await this.readCurrent(proc, 'account/rateLimits/read');
      this.requireCurrent(proc);
      return response;
    } catch (e) {
      this.noteError(e);
      throw e;
    }
  }

  /** account/rateLimits/read：额度窗口（单桶视图） */
  async readRateLimits(o: { execPath: string; cwd: string; account?: CodexAccountRef }): Promise<RateLimitSnapshot | null> {
    return parseRateLimitsResponse(await this.readRateLimitsRaw(o));
  }

  /**
   * 按缓存里的强度表校正：不支持的强度落到该模型默认；未指定 / default 占位解析为模型默认真实值
   * （没有缓存时原样透传，default 占位一律不下发）。
   */
  private fixEffort(execPath: string, accountId: string, model: string | undefined, effort: string | undefined): string | undefined {
    const wantDefault = !effort || effort === 'default';
    if (!model) return wantDefault ? undefined : effort;
    const key = this.modelKeyOf(execPath, accountId);
    const m = this.cached(key) && this.effortCache.get(key)?.get(model);
    if (!m) return wantDefault ? undefined : effort;
    if (wantDefault) return m.def ?? undefined;
    if (m.efforts.length && !m.efforts.includes(effort)) return m.def ?? undefined;
    return effort;
  }

  // ── 运行 ──

  async run(o: CodexRunOptions): Promise<BackendResult> {
    if (o.signal.aborted) throw cancelled();
    if (this.textOnly && o.sessionId) throw new Error('Codex 文本模式不支持恢复会话');
    const account = this.pinAccount(o.account ?? defaultAccount());
    const authMsg = codexNotLoggedInMessage(account);
    let lease = await this.acquireSlot(o.execPath, o.cwd, account, o.signal, o.sessionId);
    const reportPid = (p: CodexProc) => {
      if (!p.pid) return;
      try {
        o.onPid?.(p.pid);
      } catch { /* 回调出错不影响执行 */ }
    };
    reportPid(lease.proc);
    let tid: string | undefined;
    let stuckCount = 0;
    let crashed = false;
    let totalToolCalls = 0;
    let promptText = o.prompt;
    const fresh = !o.sessionId;
    // 新会话才用默认模型 / 强度；之后（续接、崩溃重载）沿用本次确定的
    const choice: Choice = {};
    try {
      if (o.signal.aborted) throw cancelled();
      if (fresh) {
        const mKey = this.modelKeyOf(o.execPath, account.id);
        let list = this.cached(mKey);
        if (!list) {
          await this.models({ execPath: o.execPath, cwd: o.cwd, account }).catch(() => undefined);
          list = this.cached(mKey);
        }
        const requested = o.defaults?.model ?? undefined;
        if (requested) {
          // 若用户配置的模型不在该账号可用列表中，回退到账号默认模型（避免 model_not_found）
          if (list && list.models.length > 0 && !list.models.some((m) => m.value === requested)) {
            if (list.current?.model) choice.model = list.current.model;
            else choice.model = requested;
          } else {
            choice.model = requested;
          }
        } else if (list?.current?.model) {
          // 显式传入账号默认模型（model/list 的 isDefault），避免落到本机 ~/.codex/config.toml 中对当前账号不可用的默认模型
          choice.model = list.current.model;
        }
        const eff = o.defaults?.effort ?? o.effort ?? undefined;
        const fixed = this.fixEffort(o.execPath, account.id, choice.model ?? list?.current?.model, eff ?? undefined);
        if (fixed) choice.effort = fixed;
        else delete choice.effort;
      }
      // 查模型可能花了不少时间：开会话前再看一眼是否已停止，免得停了还在服务端建线程
      if (o.signal.aborted) throw cancelled();
      if (!lease.proc.checkAccount()) throw new Error('账号已失效');
      tid = await this.openThread(lease.proc, o, choice);
      if (!lease.proc.checkAccount()) throw new Error('账号已失效');
      try {
        o.onSession?.(tid, account.id);
      } catch { /* 回调出错不影响执行 */ }
      this.reportModel(lease.proc, tid, o, choice);
      for (;;) {
        if (o.signal.aborted) throw cancelled();
        const out = await this.turnOnce(lease.proc, tid, o, promptText, choice);
        if (out.kind === 'done') {
          lease.proc.lastActivity = this.now();
          return { ...out.result, toolCalls: totalToolCalls + out.result.toolCalls, sessionId: tid, accountId: account.id };
        }
        if (out.kind === 'crashed') {
          totalToolCalls += out.toolCalls;
          if (crashed) throw new BackendError(`委派进程意外退出: ${errMsg(out.error)}`, tid, account.id);
          crashed = true;
          lease.release();
          if (o.signal.aborted) throw cancelled();
          lease = await this.acquireSlot(o.execPath, o.cwd, account, o.signal, tid);
          reportPid(lease.proc);
          if (o.signal.aborted) throw cancelled();
          await this.resumeThread(lease.proc, tid, o, choice);
          promptText = CRASH_RETRY_PREFIX + o.prompt;
          continue;
        }
        // 卡死：已经 interrupt 过；没返回就将进程标为排空，不杀其它在跑的会话
        totalToolCalls += out.toolCalls;
        if (!out.returned) {
          lease.proc.draining = true;
          lease.proc.deleteThread(tid);
        }
        if (stuckCount >= 1) {
          const span = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟内` : `${Math.max(1, Math.round(ms / 1000))}s 内`);
          const desc =
            out.reason === 'first'
              ? `${Math.round(this.firstUpdateMs / 1000)}s 内`
              : out.reason === 'tool'
                ? `有工具调用一直没结束，${span(this.toolIdleMs)}`
                : span(this.idleUpdateMs);
          throw new BackendError(`委派任务无响应（${desc}没有任何输出），可以用 conversation_id 重试`, tid, account.id);
        }
        stuckCount++;
        if (!out.returned) {
          lease.release();
          lease = await this.acquireSlot(o.execPath, o.cwd, account, o.signal, tid);
          reportPid(lease.proc);
          if (o.signal.aborted) throw cancelled();
          await this.resumeThread(lease.proc, tid, o, choice);
        }
      }
    } catch (e) {
      if (!this.textOnly && lease.proc.accountCurrent()) this.noteError(e);
      if (e instanceof BackendError || (e instanceof Error && (e.message === '已取消' || e.message === authMsg))) throw e;
      if (!this.textOnly && this.incompatible && isProtocolIncompatible(e)) throw new Error(this.incompatible);
      if (tid) throw new BackendError(errMsg(e), tid, account.id);
      throw e instanceof Error ? e : new Error(String(e));
    } finally {
      if (tid) {
        const s = lease.proc.threads.get(tid);
        if (s) {
          s.busy = false;
          s.lastUsed = this.now();
          s.sink = undefined;
        }
      }
      lease.proc.lastActivity = this.now();
      lease.release();
    }
  }

  private reportModel(proc: CodexProc, tid: string, o: CodexRunOptions, choice: Choice): void {
    const t = proc.threads.get(tid);
    const model = t?.model ?? choice.model;
    if (!model) return;
    try {
      o.onModel?.({ model, effort: choice.effort ?? t?.effort ?? null });
    } catch { /* 展示出错不影响执行 */ }
  }

  /** 选定 / 创建线程，返回 threadId；返回时该线程已标记 busy */
  private async openThread(proc: CodexProc, o: CodexRunOptions, choice: Choice): Promise<string> {
    const id = o.sessionId;
    if (!id) return this.startThread(proc, o, choice);
    const s = proc.threads.get(id);
    if (s) {
      if (s.busy) throw new BackendError('该 conversation_id 正在执行中', id, proc.account.id);
      s.busy = true;
      return id;
    }
    await this.resumeThread(proc, id, o, choice);
    return id;
  }

  private async startThread(proc: CodexProc, o: CodexRunOptions, choice: Choice): Promise<string> {
    let res: ThreadOpenResult;
    try {
      if (this.textOnly && (await proc.enabledMcpServers(o.cwd)).length) {
        proc.draining = true;
        throw new Error('无法关闭 Codex 文本模式继承的 MCP 服务');
      }
      if (this.textOnly && o.signal.aborted) throw cancelled();
      res = parseThreadOpen(
        await proc.request('thread/start', {
          cwd: o.cwd,
          approvalPolicy: 'never',
          sandbox: OPEN_SANDBOX,
          ...(choice.model ? { model: choice.model } : {}),
          ...((o.developerInstructions ?? o.systemPrompt)
            ? { developerInstructions: o.developerInstructions ?? o.systemPrompt }
            : {}),
          ...(this.textOnly
            ? { ephemeral: true, environments: [], config: TEXT_ONLY_CONFIG }
            : threadConfigParam(o, choice.model)),
        }, this.sessionTimeoutMs),
      );
    } catch (e) {
      if (CODEX_AUTH_RE.test(errMsg(e))) throw new Error(proc.notLoggedInMsg);
      throw this.textOnly ? textOnlyProtocolError(e) : e;
    }
    proc.setThread(res.threadId, {
      busy: true,
      lastUsed: this.now(),
      lastTotal: { ...ZERO_USAGE },
      ...(res.model ? { model: res.model } : choice.model ? { model: choice.model } : {}),
      ...(res.effort ? { effort: res.effort } : {}),
    });
    return res.threadId;
  }

  private async resumeThread(
    proc: CodexProc,
    id: string,
    o: { cwd: string; mcpServers?: CodexRunOptions['mcpServers']; taskId?: string; parentSessionId?: string },
    choice: Choice,
  ): Promise<void> {
    if (this.textOnly) throw new Error('Codex 文本模式不支持恢复会话');
    const state: ThreadState = { busy: true, lastUsed: this.now(), lastTotal: null };
    // 先占位（busy），避免同 id 并发时重复 resume；resume 期间的回放通知（tokenUsage）也要能被接收
    proc.setThread(id, state);
    try {
      const res = parseThreadOpen(
        await proc.request(
          'thread/resume',
          {
            threadId: id,
            cwd: o.cwd,
            approvalPolicy: 'never',
            sandbox: OPEN_SANDBOX,
            ...(choice.model ? { model: choice.model } : {}),
            ...threadConfigParam(o, choice.model),
          },
          this.sessionTimeoutMs,
        ),
      );
      if (res.model) state.model = res.model;
      if (res.effort) state.effort = res.effort;
    } catch (e) {
      proc.deleteThread(id);
      const msg = errMsg(e);
      if (CODEX_AUTH_RE.test(msg)) throw new Error(proc.notLoggedInMsg);
      // 线程根本不存在时不附 id，免得上层拿它重试
      throw new BackendError(`无法恢复会话 ${id}: ${msg}`, /not found|no rollout|no such/i.test(msg) ? undefined : id, proc.account.id);
    }
  }

  /** 发一个 turn 并等结果；卡死时 interrupt 后报告是否返回 */
  private async turnOnce(proc: CodexProc, tid: string, o: CodexRunOptions, promptText: string, choice: Choice): Promise<TurnOutcome> {
    const state = proc.threads.get(tid);
    if (!state) throw new Error('会话已不在进程里');
    const tr = new CodexTurnTranslator({ threadId: tid, cwd: o.cwd, usageBaseline: state.lastTotal, notLoggedInMessage: proc.notLoggedInMsg });
    const usage = o.onUsage ? new CodexUsageAdapter({ threadId: tid, model: state.model ?? choice.model ?? null }) : null;
    const sandboxPolicy = this.textOnly ? TEXT_ONLY_SANDBOX : TURN_SANDBOX;

    let gotFirst = false;
    let wdTimer: ReturnType<typeof setTimeout> | undefined;
    const watchdogId = `delegate.codex.watchdog:${this.poolSequence}:${tid}`;
    let fireWd!: (reason: WatchdogReason) => void;
    const wdPromise = new Promise<{ t: 'stuck'; reason: WatchdogReason }>((r) => {
      fireWd = (reason) => r({ t: 'stuck', reason });
    });
    const clearWd = () => {
      if (wdTimer !== undefined) {
        clearTimeout(wdTimer);
        wdTimer = undefined;
        scheduler.unobserve(watchdogId);
      }
    };
    const armWd = (ms: number, reason: WatchdogReason) => {
      clearWd();
      scheduler.observe({
        id: watchdogId,
        owner: `session:${tid}`,
        title: 'Codex 委派运行看门狗',
        group: 'delegate',
        note: '首包、输出与工具停滞超时，停服排空时继续生效',
      });
      wdTimer = setTimeout(() => {
        wdTimer = undefined;
        scheduler.unobserve(watchdogId);
        fireWd(reason);
      }, ms);
    };
    armWd(this.firstUpdateMs, 'first');
    const ab = abortPromise(o.signal);

    let resolveFinished!: () => void;
    const finished = new Promise<void>((r) => {
      resolveFinished = r;
    });
    let resolveClosed!: (e: Error) => void;
    const closedP = new Promise<{ t: 'gone'; e: Error }>((r) => {
      resolveClosed = (e) => r({ t: 'gone', e });
    });
    state.sink = (method, params) => {
      if (method === N.threadClosed) {
        // 服务端把线程关了：这一轮不会再有 turn/completed，别干等看门狗
        clearWd();
        resolveClosed(new BackendError('Codex 关闭了这个会话，本轮没有完成', tid, proc.account.id));
        return;
      }
      const updates = tr.push(method, params);
      if (usage && tr.turnId) usage.setTurnId(tr.turnId);
      for (const u of updates) {
        if (!gotFirst && PROGRESS_UPDATES.has(u.sessionUpdate)) gotFirst = true;
        if (usage && u.sessionUpdate === 'tool_call') safePush(usage, u);
        try {
          o.onUpdate?.(u);
        } catch { /* 展示出错不影响执行 */ }
      }
      if (usage && method === N.threadTokenUsage) {
        for (const pt of safePush(usage, { method, params })) {
          try {
            o.onUsage?.(pt, usage.window(), { reasoning: usage.reasoningOf(pt.id) });
          } catch { /* 展示出错不影响执行 */ }
        }
      }
      if (tr.done) {
        clearWd();
        resolveFinished();
        return;
      }
      if (gotFirst) {
        // 有工具在跑（构建 / 测试可能很久）：放宽到 toolIdleMs，但不能无限等一个永远不结束的工具
        if (tr.activeTools.size > 0) armWd(Math.max(this.toolIdleMs, this.idleUpdateMs), 'tool');
        else armWd(this.idleUpdateMs, 'idle');
      }
    };

    const startP = proc
      .request('turn/start', {
        threadId: tid,
        input: [
          { type: 'text', text: promptText, text_elements: [] },
          ...(o.images ?? []).map(({ data, mimeType }) => ({ type: 'image', url: 'data:' + mimeType + ';base64,' + data })),
        ],
        cwd: o.cwd,
        approvalPolicy: 'never',
        sandboxPolicy,
        ...(this.textOnly ? { environments: [] } : {}),
        ...(choice.model ? { model: choice.model } : {}),
        ...(choice.effort && choice.effort !== 'default' ? { effort: choice.effort } : {}),
      })
      .then(
        (r) => {
          const id = parseTurnStart(r);
          if (id && !tr.turnId) tr.turnId = id;
          if (id && usage) usage.setTurnId(id);
          return { t: 'started' as const };
        },
        (e) => ({ t: 'err' as const, e: e as Error }),
      );
    // 只在 turn/start 出错时才 resolve
    const failP = startP.then((x) => (x.t === 'err' ? x : new Promise<never>(() => {})));
    const offGone = proc.onUnavailable((e) => resolveClosed(e));
    const goneP = closedP;
    const doneP = finished.then(() => ({ t: 'finished' as const }));

    const classify = (e: Error): TurnOutcome | null => {
      if (proc.unexpectedExit && !o.signal.aborted && e.message !== proc.notLoggedInMsg) return { kind: 'crashed', error: e, toolCalls: tr.toolCalls };
      return null;
    };

    try {
      const first = await Promise.race([doneP, failP, goneP, ab.p, wdPromise]);
      if (typeof first === 'object' && first.t !== 'stuck') {
        if (first.t === 'finished') return this.finish(tr, tid, proc.account.id, proc.notLoggedInMsg);
        const e = first.e;
        const c = classify(e);
        if (c) return c;
        throw this.textOnly ? textOnlyProtocolError(e) : e;
      }
      // 取消或卡死：先 interrupt，再等 turn 收尾
      const turnId = await this.interrupt(proc, tid, tr, startP);
      const grace = delay(this.cancelGraceMs);
      try {
        if (first === 'abort') {
          if (turnId !== null || tr.turnId) {
            const r = await Promise.race([doneP, grace.p]);
            if (r === 'timeout') {
              proc.draining = true;
              proc.deleteThread(tid);
            }
          } else {
            proc.draining = true;
            proc.deleteThread(tid);
          }
          throw cancelled();
        }
        const second = await Promise.race([doneP, grace.p, ab.p, goneP]);
        if (second === 'abort') {
          proc.draining = true;
          proc.deleteThread(tid);
          throw cancelled();
        }
        if (second === 'timeout') return { kind: 'stuck', returned: false, reason: first.reason, toolCalls: tr.toolCalls };
        if (second.t === 'gone') {
          const c = classify(second.e);
          if (c) return c;
          throw second.e;
        }
        // interrupt 发出去的同时本轮恰好正常完成：用这个结果，不再重发同一条 prompt
        if (tr.result().stopReason !== 'cancelled') return this.finish(tr, tid, proc.account.id, proc.notLoggedInMsg);
        return { kind: 'stuck', returned: true, reason: first.reason, toolCalls: tr.toolCalls };
      } finally {
        grace.cancel();
      }
    } finally {
      clearWd();
      ab.off();
      offGone();
      state.sink = undefined;
      if (tr.totalUsage) state.lastTotal = tr.totalUsage;
    }
  }

  /** 发 turn/interrupt；turn id 还没拿到时最多等一个宽限期 */
  private async interrupt(proc: CodexProc, tid: string, tr: CodexTurnTranslator, startP: Promise<unknown>): Promise<string | null> {
    if (!tr.turnId) {
      const g = delay(this.cancelGraceMs);
      try {
        await Promise.race([startP, g.p]);
      } finally {
        g.cancel();
      }
    }
    const turnId = tr.turnId;
    if (!turnId || proc.dead) return turnId;
    proc.request('turn/interrupt', { threadId: tid, turnId }, 5_000).catch(() => {});
    return turnId;
  }

  private finish(tr: CodexTurnTranslator, tid: string, accountId: string, notLoggedInMsg?: string): TurnOutcome {
    const r = tr.result();
    if (r.stopReason === 'error') {
      // 没跑工具、也没有正经回答（额度用完 / 未登录这类）：标成「回答就是报错」，上层可以换默认重跑
      const msg = r.error ?? 'Codex 执行失败';
      // 凭据失效：统一提示，不带会话 id（换账号登录后要新建委派）
      if (msg === notLoggedInMsg) throw new Error(msg);
      const seen = r.response.trim();
      throw new BackendError(msg, tid, accountId, { replyIsError: r.toolCalls === 0 && (!seen || seen === msg.trim()) });
    }
    return {
      kind: 'done',
      result: {
        stopReason: r.stopReason === 'cancelled' ? 'cancelled' : 'end_turn',
        response: r.response,
        toolCalls: r.toolCalls,
        ...(r.usage ? { usage: r.usage } : {}),
      },
    };
  }

  // ── 按需压缩 ──

  /**
   * 宿主按需压缩：在持有该线程的 app-server 进程上发 thread/compact/start，等该线程下一个 turn 完成。
   * 线程 busy 时不调用、直接返回 ok:false；超时 / 失败返回 ok:false；o.signal 取消时发 turn/interrupt 并抛已取消。
   */
  async compact(o: CodexCompactOptions): Promise<BackendCompactResult> {
    if (o.signal.aborted) throw cancelled();
    if (this.textOnly) return { ok: false, detail: 'Codex 文本模式不支持压缩会话' };
    let account: CodexAccountRef;
    try { account = this.pinAccount(o.account ?? defaultAccount()); }
    catch { return { ok: false, detail: '账号已失效' }; }
    const tid = o.sessionId;
    if (!tid) return { ok: false, detail: '缺少会话 id' };

    // 线程有进行中 turn 时直接返回 ok:false，不排队也不调用 thread/compact/start
    const key = this.keyOf(o.execPath, o.cwd, account.id);
    const existing = this.buckets.get(key)?.procs.find((p) => !p.dead && p.threads.has(tid));
    if (existing?.threads.get(tid)?.busy) {
      return { ok: false, detail: '会话正在执行中，无法压缩' };
    }

    let lease: Lease;
    try {
      lease = await this.acquireSlot(o.execPath, o.cwd, account, o.signal, tid);
    } catch (e) {
      if (o.signal.aborted || (e instanceof Error && e.message === '已取消')) throw cancelled();
      if (e instanceof BackendError && e.message.includes('正在执行中')) {
        return { ok: false, detail: '会话正在执行中，无法压缩' };
      }
      return { ok: false, detail: errMsg(e) };
    }

    let acquired = false;
    try {
      if (o.signal.aborted) throw cancelled();
      let state = lease.proc.threads.get(tid);
      if (state) {
        if (state.busy) return { ok: false, detail: '会话正在执行中，无法压缩' };
        state.busy = true;
        acquired = true;
      } else {
        try {
          await this.resumeThread(lease.proc, tid, { cwd: o.cwd }, {});
        } catch (e) {
          return { ok: false, detail: errMsg(e) };
        }
        state = lease.proc.threads.get(tid);
        if (!state) return { ok: false, detail: '会话恢复失败' };
        acquired = true;
      }
      if (o.signal.aborted) throw cancelled();
      if (!lease.proc.checkAccount()) return { ok: false, detail: '账号已失效' };
      return await this.compactOnce(lease.proc, tid, state, o);
    } finally {
      if (acquired) {
        const s = lease.proc.threads.get(tid);
        if (s) {
          s.busy = false;
          s.lastUsed = this.now();
          s.sink = undefined;
        }
      }
      lease.proc.lastActivity = this.now();
      lease.release();
    }
  }

  private async compactOnce(proc: CodexProc, tid: string, state: ThreadState, o: CodexCompactOptions): Promise<BackendCompactResult> {
    const before = state.lastContextTokens;
    let after: number | undefined;
    let compactionFailed = false;
    const tr = new CodexTurnTranslator({ threadId: tid, cwd: o.cwd, usageBaseline: state.lastTotal, notLoggedInMessage: proc.notLoggedInMsg });
    const usage = o.onUsage ? new CodexUsageAdapter({ threadId: tid, model: state.model ?? null }) : null;

    const timer = delay(this.compactTimeoutMs);
    const ab = abortPromise(o.signal);
    let resolveFinished!: () => void;
    const finished = new Promise<void>((r) => {
      resolveFinished = r;
    });
    let resolveClosed!: (e: Error) => void;
    const closedP = new Promise<{ t: 'gone'; e: Error }>((r) => {
      resolveClosed = (e) => r({ t: 'gone', e });
    });

    state.sink = (method, params) => {
      if (method === N.threadClosed) {
        resolveClosed(new Error('Codex 关闭了这个会话，压缩未完成'));
        return;
      }
      const turn = turnIdOf(params);
      if (turn && !tr.turnId) tr.turnId = turn;
      if (method === N.itemCompleted) {
        const item = (params as Json)?.item;
        if (item && typeof item === 'object' && item.type === 'contextCompaction') {
          const st = String(item.status ?? '');
          if (st === 'failed' || st === 'declined') compactionFailed = true;
        }
      }
      const updates = tr.push(method, params);
      if (usage && tr.turnId) usage.setTurnId(tr.turnId);
      for (const u of updates) {
        try {
          o.onUpdate?.(u);
        } catch { /* 展示出错不影响执行 */ }
      }
      if (method === N.threadTokenUsage) {
        const parsed = parseTokenUsage((params as Json)?.tokenUsage);
        if (parsed) {
          const ctx = parsed.last.inputTokens > 0 ? parsed.last.inputTokens : parsed.last.totalTokens;
          if (ctx > 0) after = ctx;
        }
        if (usage) {
          for (const pt of safePush(usage, { method, params })) {
            try {
              o.onUsage?.(pt, usage.window());
            } catch { /* 展示出错不影响执行 */ }
          }
        }
      }
      if (tr.done) resolveFinished();
    };

    const startP = proc
      .request(THREAD_COMPACT_START, { threadId: tid })
      .then(
        () => ({ t: 'started' as const }),
        (e) => ({ t: 'err' as const, e: e as Error }),
      );
    const failP = startP.then((x) => (x.t === 'err' ? x : new Promise<never>(() => {})));
    const offGone = proc.onUnavailable((e) => resolveClosed(e));
    const doneP = finished.then(() => ({ t: 'finished' as const }));

    const withCounts = (base: BackendCompactResult): BackendCompactResult => ({
      ...base,
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
    });

    try {
      const first = await Promise.race([doneP, failP, closedP, ab.p, timer.p]);
      if (first === 'abort') {
        await this.interruptCompact(proc, tid, tr, doneP);
        throw cancelled();
      }
      if (first === 'timeout') {
        await this.interruptCompact(proc, tid, tr, doneP);
        return withCounts({ ok: false, detail: '上下文压缩超时' });
      }
      if (first.t === 'err') return withCounts({ ok: false, detail: errMsg(first.e) });
      if (first.t === 'gone') return withCounts({ ok: false, detail: errMsg(first.e) });
      // turn/completed 兜底：无论服务端是否发了 contextCompaction 的 item/completed，以 turn/completed 的状态为准
      const r = tr.result();
      if (r.stopReason === 'end_turn' && !compactionFailed) return withCounts({ ok: true });
      const detail = r.stopReason === 'cancelled' ? '上下文压缩被中断' : r.error || '上下文压缩失败';
      return withCounts({ ok: false, detail });
    } finally {
      timer.cancel();
      ab.off();
      offGone();
      state.sink = undefined;
      if (tr.totalUsage) state.lastTotal = tr.totalUsage;
    }
  }

  private async interruptCompact(proc: CodexProc, tid: string, tr: CodexTurnTranslator, doneP: Promise<unknown>): Promise<void> {
    const turnId = tr.turnId;
    if (turnId && !proc.dead) {
      proc.request('turn/interrupt', { threadId: tid, turnId }, 5_000).catch(() => {});
      const grace = delay(this.cancelGraceMs);
      try {
        const r = await Promise.race([doneP, grace.p]);
        if (r === 'timeout') {
          proc.draining = true;
          proc.deleteThread(tid);
        }
      } finally {
        grace.cancel();
      }
    } else if (!proc.dead) {
      proc.draining = true;
      proc.deleteThread(tid);
    }
  }

  // ── 回收 / 维护 ──

  /** 立即执行一次回收 */
  sweep(): void {
    const now = this.now();
    const heldSet = this.heldAccountIds ? new Set(this.heldAccountIds()) : null;
    const activeId = this.activeAccountId();
    for (const [key, bucket] of [...this.buckets]) {
      const accountHeld = heldSet ? heldSet.has(bucket.accountId) : bucket.accountId === activeId;
      const held = accountHeld && (this.cwdHolds.get(bucket.cwdKey) ?? 0) > 0;
      const primary = bucket.procs.find((p) => !p.dead && !p.draining);
      for (const proc of [...bucket.procs]) {
        if (proc.dead) continue;
        if (proc.draining) {
          if (proc.slots === 0) proc.shutdown(new Error('委派进程排空完成，已终止'));
          continue;
        }
        if (!proc.initialized) continue;
        const idle = now - proc.lastActivity;
        for (const [id, s] of [...proc.threads]) {
          if (!s.busy && now - s.lastUsed > this.sessionIdleMs) this.closeThreadQuietly(proc, id);
        }
        if (held || proc.busy || proc.slots > 0) continue;
        if (proc === primary) {
          if (idle > this.processIdleMs) proc.shutdown(new Error('空闲回收'));
        } else if (proc.threads.size === 0 && proc.emptySince !== null && now - proc.emptySince > this.extraProcessIdleMs) {
          proc.shutdown(new Error('空闲回收'));
        }
      }
      this.maybeCleanBucket(key);
    }
  }

  private clearModelCache(accountId: string): void {
    const suffix = '\0' + accountId;
    for (const k of [...this.modelCache.keys()]) if (k.endsWith(suffix)) this.modelCache.delete(k);
    for (const k of [...this.effortCache.keys()]) if (k.endsWith(suffix)) this.effortCache.delete(k);
    for (const k of [...this.modelCurrent.keys()]) if (k.endsWith(suffix)) this.modelCurrent.delete(k);
    for (const k of [...this.modelLatestRequest.keys()]) if (k.endsWith(suffix)) this.modelLatestRequest.delete(k);
  }

  /** 正在执行的委派任务数（含排队中）；传 accountId 时只统计该账号 */
  runningCount(accountId?: string): number {
    let n = 0;
    for (const bucket of this.buckets.values()) {
      if (accountId !== undefined && bucket.accountId !== accountId) continue;
      n += bucket.waiters.length;
      for (const p of bucket.procs) if (!p.dead) n += p.slots;
    }
    return n;
  }

  /** CLI 更新后：递增代际、清空缓存、回收空闲进程，执行中进程标为排空 */
  retireAll(): void {
    this.generation++;
    this.modelCache.clear();
    this.effortCache.clear();
    this.modelCurrent.clear();
    this.modelLatestRequest.clear();
    const err = new Error('CLI 已更新，回收旧版委派进程');
    for (const bucket of [...this.buckets.values()]) {
      for (const p of [...bucket.procs]) {
        if (p.dead) continue;
        if (p.busy || p.slots > 0) p.draining = true;
        else p.shutdown(err);
      }
    }
  }

  /** 回收全部常驻进程；force=false 且仍有执行中任务时不动 */
  stopAll(force = false): { stopped: boolean; running: number } {
    const running = this.runningCount();
    if (!force && running > 0) return { stopped: false, running };
    this.generation++;
    this.modelCache.clear();
    this.effortCache.clear();
    this.modelCurrent.clear();
    this.modelLatestRequest.clear();
    const err = new Error(force ? '委派进程已强制重启' : '委派进程已重启');
    for (const [key, bucket] of [...this.buckets]) {
      for (const w of bucket.waiters.splice(0)) {
        w.signal.removeEventListener('abort', w.onAbort);
        w.reject(err);
      }
      for (const p of [...bucket.procs]) if (!p.dead) p.shutdown(err);
      this.maybeCleanBucket(key);
    }
    return { stopped: true, running };
  }

  /** 移除账号前结束该账号所有空闲进程；force=false 且仍有执行中任务时不动并返回 false；force=true 时强制中断 */
  stopAccount(accountId: string, force = false): boolean {
    const targets: CwdPool[] = [];
    for (const bucket of this.buckets.values()) {
      if (bucket.accountId !== accountId) continue;
      if (!force) {
        if (bucket.waiters.length > 0) return false;
        for (const p of bucket.procs) if (!p.dead && (p.busy || p.slots > 0)) return false;
      }
      targets.push(bucket);
    }
    const err = new Error('账号已移除');
    for (const bucket of targets) {
      if (force && bucket.waiters.length > 0) {
        const ws = bucket.waiters.splice(0);
        for (const w of ws) w.reject(err);
      }
      for (const p of [...bucket.procs]) if (!p.dead) p.shutdown(err);
    }
    this.clearModelCache(accountId);
    return true;
  }

  /** 重新登录后：丢弃该账号空闲进程、忙进程标记 draining、清空模型缓存 */
  resetAccount(accountId: string): void {
    this.clearModelCache(accountId);
    const err = new Error('账号已重新登录');
    for (const bucket of [...this.buckets.values()]) {
      if (bucket.accountId !== accountId) continue;
      for (const p of [...bucket.procs]) {
        if (p.dead) continue;
        if (p.busy || p.slots > 0) {
          // 迟到的重登通知不能排空已使用新身份的任务。
          if ((!this.captureAccount && !this.executionGeneration) || !p.accountCurrent()) p.draining = true;
        } else p.shutdown(err);
      }
    }
  }

  /** 会话迁移到目标账号后，让目标账号进程池里该线程的内存缓存失效，强制重新 thread/resume */
  forgetSession(accountId: string, sessionId: string): void {
    if (!sessionId) return;
    for (const bucket of this.buckets.values()) {
      if (bucket.accountId !== accountId) continue;
      for (const proc of bucket.procs) {
        if (proc.dead || !proc.threads.has(sessionId)) continue;
        if (!proc.threads.get(sessionId)!.busy) this.closeThreadQuietly(proc, sessionId);
      }
    }
  }

  /** 查询指定线程所在常驻进程的 PID、活跃会话数与是否独占该进程 */
  processFor(sessionId: string, accountId?: string): { pid: number; activeSessions: number; exclusive: boolean; browserCaller?: string } | null {
    if (!sessionId) return null;
    for (const bucket of this.buckets.values()) {
      if (accountId !== undefined && bucket.accountId !== accountId) continue;
      for (const proc of bucket.procs) {
        if (proc.dead || !proc.threads.has(sessionId)) continue;
        if (!proc.pid) return null;
        let totalBusy = 0;
        let otherBusy = 0;
        for (const [id, s] of proc.threads) {
          if (!s.busy) continue;
          totalBusy++;
          if (id !== sessionId) otherBusy++;
        }
        const thisBusy = proc.threads.get(sessionId)?.busy ? 1 : 0;
        const otherSlots = Math.max(0, proc.slots - thisBusy);
        return {
          pid: proc.pid,
          browserCaller: proc.browserCaller,
          activeSessions: Math.max(totalBusy, proc.slots),
          exclusive: otherBusy === 0 && otherSlots === 0,
        };
      }
    }
    return null;
  }

  /** 服务最终关闭时连同空闲的模型枚举进程一起等待。同步退出钩子仍用 dispose。 */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    const pending = [...this.buckets.values()].flatMap(b => b.procs.map(proc => proc.whenClosed()));
    this.closing = Promise.all(pending).then(() => {});
    this.dispose();
    return this.closing;
  }

  /** 杀掉所有进程、清定时器 */
  dispose(sync = false): void {
    this.stopTimer();
    const err = new Error('已关闭');
    for (const bucket of [...this.buckets.values()]) {
      for (const w of bucket.waiters.splice(0)) {
        w.signal.removeEventListener('abort', w.onAbort);
        w.reject(err);
      }
      for (const proc of [...bucket.procs]) proc.shutdown(err, { sync });
    }
    for (const key of this.buckets.keys()) this.maybeCleanBucket(key);
  }

  stats(accountId?: string): { processes: number; sessions: number; busy: number } {
    let processes = 0;
    let sessions = 0;
    let busy = 0;
    for (const bucket of this.buckets.values()) {
      if (accountId !== undefined && bucket.accountId !== accountId) continue;
      processes += bucket.procs.length;
      for (const p of bucket.procs) {
        sessions += p.threads.size;
        for (const s of p.threads.values()) if (s.busy) busy++;
      }
    }
    return { processes, sessions, busy };
  }
}

let shared: CodexPool | null = null;

/** 服务端共享的单例；首次创建时注册退出钩子 */
export function sharedCodexPool(): CodexPool {
  if (!shared) {
    const pool = new CodexPool({ versionOf: cachedVersionForPath });
    process.once('exit', () => pool.dispose(true));
    shared = pool;
  }
  return shared;
}

// ───────────── 后端 ─────────────

export interface CodexBackendOptions {
  pool?: CodexPool;
  /** 定位 codex；默认 resolveCodexInfo()。测试 / 装配时可注入 */
  resolve?: () => CodexInfo | null;
  /** 多账号来源；不传则始终使用默认账号 */
  accounts?: CodexAccountSource;
  /** 已安装 codex 的版本号（null = 未知，不据此拦截）；默认按 execPath + mtime 缓存的 `codex --version` */
  version?: () => string | null;
  /** 可用性可能变化（运行期发现协议不兼容等）时通知上层刷新界面 */
  onChanged?: () => void;
}

const versionCache = new Map<string, { version: string | null; at: number }>();

function probeCodexVersionPath(execPath: string): string | null {
  if (/\.[cm]?js$/i.test(execPath)) {
    try {
      const r = spawnSync(process.execPath, [execPath, '--version'], {
        env: process.env, encoding: 'utf8', timeout: 8000, windowsHide: true,
      });
      if (r.error || r.status !== 0) return null;
      return parseCodexVersion(String(r.stdout ?? ''));
    } catch {
      return null;
    }
  }
  return probeCodexVersion(execPath, codexAccountEnv(null));
}

/** 默认的版本探测：按 execPath 缓存（成功缓存到进程结束，失败 60 秒后重试） */
function cachedVersionForPath(execPath: string): string | null {
  const hit = versionCache.get(execPath);
  if (hit && (hit.version !== null || Date.now() - hit.at < 60_000)) return hit.version;
  if (proxyPending()) return hit?.version ?? null;
  const version = probeCodexVersionPath(execPath);
  versionCache.set(execPath, { version, at: Date.now() });
  return version;
}

function cachedVersion(info: CodexInfo): string | null {
  return cachedVersionForPath(info.execPath);
}

export class CodexBackend implements DelegateBackend {
  readonly id = 'codex';
  readonly label = 'Codex';
  private readonly pool: CodexPool;
  private readonly resolveFn: () => CodexInfo | null;
  private readonly accounts: CodexAccountSource;
  private readonly versionFn: (() => string | null) | undefined;
  private readonly onChanged: (() => void) | undefined;

  constructor(opts: CodexBackendOptions = {}) {
    this.pool = opts.pool ?? sharedCodexPool();
    this.resolveFn = opts.resolve ?? (() => resolveCodexInfo());
    this.accounts = opts.accounts ?? DEFAULT_ACCOUNTS;
    this.versionFn = opts.version;
    this.onChanged = opts.onChanged;
  }

  private info(): CodexInfo | null {
    return this.resolveFn();
  }

  private versionOf(info: CodexInfo): string | null {
    return this.versionFn ? this.versionFn() : cachedVersion(info);
  }

  private resolveAccount(accountId?: string): CodexAccountRef {
    if (accountId !== undefined) {
      const acc = this.accounts.accountFor(accountId);
      if (!acc || acc.id !== accountId) throw new Error('创建这个委派会话的账号已移除，请新建委派');
      return acc;
    }
    return this.accounts.active();
  }

  /** 新会话的账号：委派路线里选的（不存在报错）> 当前账号 */
  private routeAccount(routeAccountId?: string): CodexAccountRef {
    if (routeAccountId === undefined) return this.resolveAccount();
    const acc = this.accounts.accountFor(routeAccountId);
    if (!acc || acc.id !== routeAccountId) throw new Error('子代理账号不存在，请在子代理设置里重新选择');
    return acc;
  }

  /** 顺序：未安装 → 版本过低 → 运行期协议不兼容 → 账号明确未登录 */
  availability(): SubagentAvailability {
    const info = this.info();
    if (!info) return { ok: false, reason: '未安装 Codex CLI' };
    const v = this.versionOf(info);
    if (v && versionLess(v, MIN_CODEX_VERSION)) return { ok: false, reason: codexVersionTooOldMessage(v) };
    const inc = this.pool.protocolIncompatible();
    if (inc) return { ok: false, reason: inc };
    if (this.accounts.activeLoggedIn() === false) return { ok: false, reason: 'Codex 账号未登录' };
    return { ok: true };
  }

  accountAvailability(accountId: string): SubagentAvailability {
    const info = this.info();
    if (!info) return { ok: false, reason: '未安装 Codex CLI' };
    const v = this.versionOf(info);
    if (v && versionLess(v, MIN_CODEX_VERSION)) return { ok: false, reason: codexVersionTooOldMessage(v) };
    const inc = this.pool.protocolIncompatible();
    if (inc) return { ok: false, reason: inc };
    if (!this.accounts.accountFor(accountId)) return { ok: false, reason: 'Codex 账号已移除' };
    if (this.accounts.loggedIn?.(accountId) === false) return { ok: false, reason: 'Codex 账号未登录' };
    return { ok: true };
  }

  available(): boolean {
    return this.availability().ok;
  }

  /** 升级 Codex CLI 之后调用：清除「协议不兼容」标记与版本缓存，并回收旧进程 */
  clearIncompatible(): void {
    this.pool.clearIncompatible();
    versionCache.clear();
    this.onChanged?.();
  }

  async models(o: { cwd: string; refresh?: boolean; accountId?: string }): Promise<DelegateModelList> {
    const info = this.info();
    if (!info) throw new Error('没有安装 Codex CLI');
    const before = this.pool.protocolIncompatible();
    try {
      return await this.pool.models({ execPath: info.execPath, cwd: o.cwd, refresh: o.refresh, account: this.routeAccount(o.accountId) });
    } finally {
      if (this.pool.protocolIncompatible() !== before) this.onChanged?.();
    }
  }

  cachedModels(accountId?: string): DelegateModelList | null {
    const info = this.info();
    if (!info) return null;
    try {
      const account = this.routeAccount(accountId);
      return this.pool.cachedModels(info.execPath, account.id);
    } catch {
      return null;
    }
  }

  async run(o: BackendRunOptions & { accountGeneration?: number }): Promise<BackendResult> {
    const info = this.info();
    if (!info) throw new Error('没有安装 Codex CLI');
    const target = o.accountId !== undefined ? this.resolveAccount(o.accountId) : this.routeAccount(o.routeAccountId);
    if (o.accountGeneration !== undefined && target.generation !== undefined && target.generation !== o.accountGeneration) {
      throw new Error('账号已失效');
    }
    const account = o.accountGeneration === undefined ? target : { ...target, generation: o.accountGeneration };
    const before = this.pool.protocolIncompatible();
    try {
      return await this.pool.run({ ...o, execPath: info.execPath, account });
    } finally {
      if (this.pool.protocolIncompatible() !== before) this.onChanged?.();
    }
  }

  async compact(o: BackendCompactOptions): Promise<BackendCompactResult> {
    if (o.signal.aborted) throw cancelled();
    const info = this.info();
    if (!info) return { ok: false, detail: '没有安装 Codex CLI' };
    let account: CodexAccountRef;
    try {
      account = this.resolveAccount(o.accountId);
    } catch (e) {
      return { ok: false, detail: errMsg(e) };
    }
    const before = this.pool.protocolIncompatible();
    try {
      return await this.pool.compact({ ...o, execPath: info.execPath, account });
    } finally {
      if (this.pool.protocolIncompatible() !== before) this.onChanged?.();
    }
  }

  prewarm(cwd: string, accountId?: string, accountGeneration?: number): void {
    const info = this.info();
    if (!info) return;
    let account: CodexAccountRef;
    try {
      account = this.routeAccount(accountId);
    } catch {
      return;
    }
    if (accountGeneration !== undefined && account.generation !== undefined && account.generation !== accountGeneration) return;
    this.pool.prewarm(info.execPath, cwd, accountGeneration === undefined ? account : { ...account, generation: accountGeneration });
  }

  hold(cwd: string): () => void {
    const info = this.info();
    if (!info) return () => {};
    return this.pool.hold(info.execPath, cwd);
  }

  forgetSession(accountId: string, sessionId: string): void {
    this.pool.forgetSession(accountId, sessionId);
  }

  processFor(sessionId: string, accountId?: string): { pid: number; activeSessions: number; exclusive: boolean; browserCaller?: string } | null {
    return this.pool.processFor(sessionId, accountId);
  }
}

let sharedBackend: CodexBackend | null = null;

export function sharedCodexBackend(): CodexBackend {
  return (sharedBackend ??= new CodexBackend());
}

export { ZERO_USAGE };
