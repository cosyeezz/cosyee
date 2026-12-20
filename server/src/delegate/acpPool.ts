// 通用 ACP（Agent Client Protocol）常驻进程池与后端骨架：
// 按 可执行文件 + 账号 + cwd 分桶，每进程多并发 + 弹性扩容，绝不跨账号或跨 cwd 复用。
// 各 CLI 差异通过 AcpFlavor 注入（启动参数/env、session/new 附加参数、会话配置钩子、权限应答、模型解析、用量适配器、认证/重试判定等）。
import { proxyPending, waitProxyReady, assertProxyReady } from '../proxy/runtime.js';
import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process';
import path from 'node:path';
import { scheduler } from '../scheduler/index.js';
import { isDelegateBackendId, type CachePoint, type DelegateModelList, type SubagentAvailability } from '@cosyee/shared';
import { DEFAULT_ID } from '../accounts/index.js';
import { killTree, killTreeSync, spawnSpec, watchProxyChild } from '../claude/bin.js';
import { formatSpawnCmd, recordChild } from '../childRegistry.js';
import { type Json, LineSplitter } from '../transcript.js';
import { redactSecrets } from './jsonRpc.js';
import { delegateEnv, delegateMeta, withGatewayDomainEnv, withProxyChildEnv } from '../proxy/env.js';
import { BackendError, stripInheritedIdentity, type BackendCompactOptions, type BackendCompactResult, type BackendResult, type BackendRunOptions, type DelegateBackend } from './backend.js';
import { type UsageAdapter, safePush } from './usage/index.js';
import { acpMcpServers, type SyncedMcp } from './mcpSync.js';
import { BROWSER_CALLER_ENV, newProcessCaller, releaseBrowserCallerId } from '../browser/caller.js';

export interface AcpAccountRef {
  id: string;
  /** 创建进程时的账号代次，旧进程的事件不能归到重登后的账号。 */
  generation?: number;
  /** 账号数据目录；null 表示 CLI 自己的默认目录 */
  dir: string | null;
  label?: string;
}

export const DEFAULT_ACP_ACCOUNT: AcpAccountRef = { id: DEFAULT_ID, dir: null };

export interface AcpAccountSource {
  /** 当前账号；一个账号都没有返回 null */
  activeAccount(): AcpAccountRef | null;
  accountFor(id: string): AcpAccountRef | null;
  /** 当前账号是否已登录（false = 未登录；true = 已登录；null = 未知） */
  isLoggedIn?(): boolean | null;
  /** 指定账号是否已登录（同上）；不传 = 未知 */
  isAccountLoggedIn?(id: string): boolean | null;
}

/** 保留 JSON-RPC error 的 code 与 data，供认证错误等分类判定使用 */
export class AcpRpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'AcpRpcError';
  }
}

export interface AcpUsageAdapter extends UsageAdapter {
  /** 指定用量点对应的推理 token 数（已含在 output 中，账本展示用） */
  reasoningOf?(id: string): number;
  /** 除 usage_update / tool_call 外还想收到的 session/update 类型（如带 messageId 的 agent_message_chunk） */
  wants?(sessionUpdate: string): boolean;
  /**
   * prompt 正常返回后调用一次（无论 PromptResponse 带不带 usage），返回需要补发 / 覆盖的点。
   * 用于从 CLI 自己的会话日志读精确用量；出错或超时一律当空处理，不影响委派结果。
   */
  settle?(): Promise<CachePoint[]>;
}

export interface AcpParsedModels {
  /** 供界面展示的标准模型列表 */
  list: DelegateModelList;
  /** 本次会话当前的原始 modelId（供 session.model 使用） */
  currentModelId?: string;
  /** flavor 自定义的原始缓存数据（例如模型元数据 / effort 映射等） */
  raw?: unknown;
}

export interface AcpCachedModels {
  list: DelegateModelList;
  currentModelId: string | null;
  raw?: unknown;
  at: number;
}

export interface AcpSessionRpc {
  readonly sessionId: string;
  readonly account: AcpAccountRef;
  /** 当前会话记录的模型 id（来自 session/new / session/load 或上次更新），钩子可读写 */
  model: string | undefined;
  request(method: string, params: Json, timeoutMs?: number): Promise<Json>;
  notify(method: string, params: Json): void;
}

export interface AcpSessionParamsContext {
  cwd: string;
  account: AcpAccountRef;
  /** 仅新会话（且非 prewarm / models 临时会话）可能传入 */
  systemPrompt?: string;
  /** 仅实际 run 场景传入；prewarm / models 临时会话时为 undefined */
  runOptions?: AcpRunOptions;
}

export interface AcpLoadSessionParamsContext {
  sessionId: string;
  cwd: string;
  account: AcpAccountRef;
  runOptions?: AcpRunOptions;
}

export interface AcpConfigureSessionContext {
  session: AcpSessionRpc;
  runOptions: AcpRunOptions;
  /** 是否为新会话（!runOptions.sessionId） */
  isNewSession: boolean;
  /** 是否为本次 run 的首次配置（重试循环后续迭代为 false） */
  isFirstAttempt: boolean;
  forceModel?: boolean;
  /** 最近一次 session/new 或 session/load 的原始返回（若本次刚新建或刚加载） */
  sessionResponse?: Json;
  getCachedModels: () => AcpCachedModels | undefined;
  ensureModels: () => Promise<AcpCachedModels | undefined>;
}

export interface AcpFlavor {
  /** 稳定后端 id，存进配置与任务映射（如 'agy'、'codebuddy'） */
  readonly id: string;
  /** 界面显示名（如 'Antigravity'、'CodeBuddy'）；不给模型看 */
  readonly label: string;
  /** 默认可执行文件解析函数；不传则需通过 AcpBackendOptions.binPath / resolve 提供 */
  resolveBin?: () => string | null;
  /** 未安装 CLI 时 run / models 的报错文案 */
  cliMissingMessage?: string;
  /** 未安装 CLI 时 availability 的 reason */
  cliUnavailableReason?: string;
  /** 接了账号管理但一个账号都没有时的提示 */
  noAccountMessage?: string;
  /** availability / accountAvailability 的未登录 reason */
  notLoggedInReason?: string;
  /** accountAvailability 未接账号管理且非默认账号的 reason */
  accountNotFoundReason?: string;
  /** accountAvailability 账号已移除的 reason */
  accountRemovedReason?: string;
  /**
   * 进程变体：同账号同 cwd 下按变体再分桶（如只读 / 可写两种权限模式各起各的进程）。
   * 缺省 ''（不分桶）；models / prewarm 一律用 ''。
   */
  variantOf?(runOptions: AcpRunOptions): string;
  /** 按账号（和变体）构造传给可执行文件的启动参数 */
  spawnArgs(account: AcpAccountRef, variant?: string): string[];
  /** 按账号（和变体）构造子进程环境变量；缺省继承 process.env */
  spawnEnv?(account: AcpAccountRef, variant?: string): NodeJS.ProcessEnv;
  /** 公网域名统一交给本地网关分流，网关切换时回收旧进程。 */
  gatewayDomains?: boolean;
  /** 恢复已有会话的方法名；缺省 'session/load'（有的 CLI 只支持 'session/resume'） */
  loadSessionMethod?: string;
  /** 从 session/new、session/load 的返回里取交给 parseModels 的字段；缺省取 res.models */
  sessionModels?(res: Json): Json | undefined;
  /** 把可执行文件与参数转成实际 spawn 的命令（如 node 脚本要用 node 启动）；缺省 spawnSpec */
  spawnCommand?(binPath: string, args: string[]): { command: string; args: string[]; verbatim: boolean };
  /** initialize 请求参数；缺省用标准 ACP v1 客户端能力声明 */
  initializeParams?: () => Json;
  /** session/new 附加参数（合并到 { cwd, mcpServers: [] } 之上，如系统提示词注入、_meta） */
  newSessionParams?(ctx: AcpSessionParamsContext): Json | undefined;
  /** session/load 附加参数（合并到 { sessionId, cwd, mcpServers: [] } 之上） */
  loadSessionParams?(ctx: AcpLoadSessionParamsContext): Json | undefined;
  /** 会话建立后、发送 prompt 前的配置钩子（如设置模型、effort、权限模式 session/set_mode 等） */
  configureSession?(ctx: AcpConfigureSessionContext): Promise<void>;
  /** 可选：发送 session/prompt 前调整文本内容 */
  preparePromptText?(text: string, ctx: { runOptions: AcpRunOptions; isNewSession: boolean; isCrashRetry: boolean }): string;
  /** agent -> client 的 session/request_permission 应答策略；缺省自动放行 */
  handlePermissionRequest?(params: Json, ctx: { sessionId?: string; account: AcpAccountRef; variant: string }): Json | Promise<Json>;
  /**
   * 其它 agent -> client 请求（如 Kiro 的 _kiro/auth/getAccessToken 向客户端要令牌）：返回结果（可异步）即应答；
   * 返回 undefined = 不处理，回 -32601；抛错 / reject = 回 -32603
   */
  handleAgentRequest?(method: string, params: Json, ctx: { sessionId?: string; account: AcpAccountRef; variant: string }): Json | Promise<Json> | undefined;
  /**
   * 单个进程最多同时跑几个 prompt（不同会话）；缺省 DEFAULT_PROMPTS_PER_PROC。
   * CLI 不支持同进程多会话并发时设 1，靠多开进程并行（实测 CodeBuddy 2.187.0：第二个 prompt 立刻空返回 end_turn，
   * 第一个的 session/prompt 结果被吞、永不返回）。
   */
  maxPromptsPerProc?: number;
  /** 会话被 session/cancel 之后，下一次在同一会话上 prompt 前至少等多久（毫秒）。
   *  CodeBuddy 取消后立刻再发 prompt 会直接返回 cancelled，需要等它把上一轮收尾；缺省 0 */
  cancelSettleMs?: number;
  /** prompt 正常返回后是否需要 close + load 重试一次（例如 agy 冷启动 plan model not specified） */
  shouldReloadAndRetry?(result: Omit<BackendResult, 'sessionId'>, ctx: { totalToolCalls: number; reloaded: boolean }): boolean;
  /**
   * prompt 正常返回、但回答其实是 CLI 的报错文字（例如 agy 额度用完时以 end_turn 回一句「Individual quota reached」）：
   * 返回要报给用户的错误，委派按出错结束，不把这句话当成子代理的回答；缺省不检查
   */
  resultError?(result: Omit<BackendResult, 'sessionId'>, account: AcpAccountRef): string | null;
  /** stderr 内容是否表明认证失败；缺省匹配 /Authentication required/i */
  isAuthStderr?(stderrTail: string): boolean;
  /** JSON-RPC 错误或异常是否属于认证失败；缺省检查 data.category === 'auth' 及常见文案 */
  isAuthError?(err: unknown): boolean;
  /** 账号未登录时的报错文案 */
  notLoggedInMessage(account: AcpAccountRef): string;
  /** 解析 session/new 或 session/load 返回的 models 字段；返回 null 表示冷启动列表为空 */
  parseModels(models: Json | undefined, at: number): AcpParsedModels | null;
  /** 创建逐次请求用量适配器；不提供则不上报 onUsage */
  createUsageAdapter?(ctx: {
    sessionId: string;
    model: string | null;
    account: AcpAccountRef;
    cachedModels?: AcpCachedModels;
  }): AcpUsageAdapter;
  /** 会话迁移到目标账号后，清理 flavor 自己的内存缓存（如 compactStates / promptBySession） */
  onForgetSession?(accountId: string, sessionId: string): void;
  /**
   * 宿主按需压缩（会话空闲时调用）：由 AcpBackend.compact 在持有该会话的进程上调用，等识别到压缩完成再返回。
   * 未实现 = 该 ACP 后端不支持宿主压缩。
   */
  compactSession?(ctx: AcpCompactContext): Promise<BackendCompactResult>;
}

/** flavor.compactSession 的上下文：会话已在某个常驻进程上加载好且空闲 */
export interface AcpCompactContext {
  sessionId: string;
  account: AcpAccountRef;
  variant: string;
  cwd: string;
  instructions?: string;
  signal: AbortSignal;
  /** 向持有该会话的进程发 JSON-RPC 请求（session/prompt、_kiro/session/compact 等） */
  request(method: string, params: Json, opts?: { timeoutMs?: number }): Promise<Json>;
  /** 订阅该进程上本会话的 session/update（params.update 原样给出）；返回取消订阅函数 */
  onSessionUpdate(fn: (update: Json) => void): () => void;
  /** 本会话最近一次上报的上下文用量（usage_update.used 等，未知为 undefined） */
  lastContextTokens(): number | undefined;
  /**
   * 在持有进程上 await session/close 并从池缓存删除该会话（释放 CLI 的会话锁，供另起进程接管，如 dsh）。
   * 调用后 request / onSessionUpdate 不再可用；之后下一次 run 会重新 load 该会话。
   */
  closeSession(): Promise<void>;
  /** 按 flavor 的 spawnCommand / spawnEnv / spawnArgs 为该账号构造启动命令（另起临时进程用），extraArgs 追加在末尾 */
  spawnSpecFor(extraArgs?: string[]): { command: string; args: string[]; env: NodeJS.ProcessEnv; verbatim: boolean };
  onUpdate?: (update: Json) => void;
  onUsage?: (point: CachePoint, window: number | null) => void;
  onWarn?: (message: string) => void;
}

const isWin = process.platform === 'win32';
const STDERR_TAIL_BYTES = 4 * 1024;
/** 同一账号、同一工作区最多同时跑几个委派（超出的排队等空位） */
export const MAX_DELEGATES_PER_CWD = 12;
/** 支持同进程多会话并发的 CLI，单个进程默认同时跑几个 prompt */
export const DEFAULT_PROMPTS_PER_PROC = 4;
/** 算作「有进度」的 update 类型，其它（usage_update 等）不算 */
const PROGRESS_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan']);
/** 进程意外退出后自动重试一次时，加在原 prompt 前的提示 */
export const CRASH_RETRY_PREFIX =
  '(Your previous run of this task was interrupted because your process exited unexpectedly. Before continuing, check what has already been done, such as files changed and commands run, and do not repeat completed steps.)\n\n';
/** 因我们拒绝权限请求而被 CLI 中断的一轮，最多自动续跑几次 */
export const MAX_REJECTED_CONTINUES = 2;
/** 被拒工具调用在界面上显示的结果 */
export const REJECTED_TOOL_OUTPUT = '已拒绝：当前会话只读，不能执行这个工具';

/** 权限请求的应答是否为拒绝（选了 reject_* 选项，或 outcome=cancelled） */
export function isRejectedPermission(params: Json, result: Json): boolean {
  const o = result?.outcome;
  if (!o || typeof o !== 'object') return false;
  if (o.outcome === 'cancelled') return true;
  if (o.outcome !== 'selected') return false;
  const opts: Json[] = Array.isArray(params?.options) ? params.options : [];
  const kind = opts.find((x) => x?.optionId === o.optionId)?.kind;
  return typeof kind === 'string' && kind.startsWith('reject');
}

/** 被拒工具调用的简短描述，如 `Bash (git status)` */
export function describeRejectedTool(params: Json): string {
  const tc = params?.toolCall && typeof params.toolCall === 'object' ? params.toolCall : {};
  const metaName = tc._meta?.['codebuddy.ai/toolName'];
  const name =
    (typeof metaName === 'string' && metaName) ||
    (typeof tc.name === 'string' && tc.name) ||
    (typeof tc.title === 'string' && tc.title) ||
    (typeof tc.kind === 'string' && tc.kind) ||
    'a tool';
  const cmd = tc.rawInput?.command;
  return typeof cmd === 'string' && cmd ? `${name} (${cmd.length > 120 ? `${cmd.slice(0, 120)}…` : cmd})` : name;
}

/** 被拒权限中断一轮之后自动续发的 prompt */
export function rejectedContinuePrompt(rejected: readonly string[]): string {
  const list = [...new Set(rejected)].join(', ');
  return (
    `(Your previous turn was interrupted because the call to ${list} was rejected: this session is read-only. ` +
    'Do not use Bash, shell commands or any tool that changes files; use only read-only tools such as Read, Grep and Glob. ' +
    'Continue the original task from where you stopped and do not repeat steps that already completed.)'
  );
}

const REJECT_OPTION_RE = /reject|deny|cancel|disallow|^no\b/i;

/** 子代理不拦权限：选允许的选项（allow_once 优先）；没有标准 kind 时选第一个不像拒绝的，全是拒绝就不选 */
export function defaultPermissionResult(params: Json): Json {
  const opts: Json[] = Array.isArray(params?.options) ? params.options : [];
  const kindOf = (o: Json) => (typeof o?.kind === 'string' ? o.kind : '');
  const pick =
    opts.find((o) => kindOf(o) === 'allow_once') ??
    opts.find((o) => kindOf(o) === 'allow_always') ??
    opts.find((o) => kindOf(o).startsWith('allow')) ??
    opts.find((o) => !REJECT_OPTION_RE.test(kindOf(o)) && !REJECT_OPTION_RE.test(String(o?.optionId ?? '')) && !REJECT_OPTION_RE.test(String(o?.name ?? '')));
  const outcome = pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' };
  return { outcome };
}

export function defaultIsAuthStderr(stderrTail: string): boolean {
  return /Authentication required/i.test(stderrTail);
}

export function defaultIsAuthError(err: unknown): boolean {
  if (err instanceof AcpRpcError && err.data && typeof err.data === 'object') {
    const cat = (err.data as Json).category;
    if (typeof cat === 'string' && cat.toLowerCase() === 'auth') return true;
  }
  return DEFAULT_AUTH_RE.test(errMsg(err));
}

/** 只认明确的鉴权失败字样（「author」「OAuth 配置说明」「blog in」之类不算） */
const DEFAULT_AUTH_RE =
  /\b(?:unauthori[sz]ed|authentication (?:required|failed|error)|auth(?:orization)? (?:required|failed|error|expired)|not (?:logged|signed) in|(?:log|sign) ?in (?:required|again|expired|failed)|please (?:log|sign) ?in|re-?authenticate|credentials? (?:expired|invalid|missing))\b/i;

export interface AcpRunOptions extends BackendRunOptions {
  images?: { mimeType: string; data: string }[];
  /** 可执行文件路径（推荐） */
  binPath?: string;
  /** @deprecated 向后兼容旧字段，请使用 binPath */
  agyPath?: string;
  /** 本次调用使用的账号；不传 = 默认账号 */
  account?: AcpAccountRef;
}

export interface AcpCompactOptions extends BackendCompactOptions {
  /** 可执行文件路径 */
  binPath: string;
  /** 本次调用使用的账号；不传 = 默认账号 */
  account?: AcpAccountRef;
}

export interface AcpModelsOptions {
  /** 可执行文件路径（推荐） */
  binPath?: string;
  /** @deprecated 向后兼容旧字段，请使用 binPath */
  agyPath?: string;
  cwd: string;
  refresh?: boolean;
  account?: AcpAccountRef;
  /** 委派途中顺带查模型时传入：停止后不再继续开临时会话 / 等待重试 */
  signal?: AbortSignal;
}

export interface AcpPoolBaseOptions {
  captureAccount?(id: string): () => boolean;
  /** 当前可执行账号的代次。注入后读不到有效代次即拒绝。 */
  executionGeneration?(id: string): number | undefined;
  /** 启动进程时记录的账号代次，仅供内存模型投影比对。 */
  modelGeneration?(id: string): number | undefined;
  spawn?: typeof nodeSpawn;
  kill?: (pid: number) => void;
  now?: () => number;
  /** 当前活跃的账号 id（用于 hold 语义：切账号后只保活新账号的桶，旧账号的桶按空闲时间正常回收） */
  activeAccountId?: () => string;
  /** 需要保活的账号 id（委派路线里用到的）；传了就代替 activeAccountId 判断 hold */
  heldAccountIds?: () => readonly string[];
  sessionIdleMs?: number;
  processIdleMs?: number;
  extraProcessIdleMs?: number;
  sweepMs?: number;
  firstUpdateMs?: number;
  /**
   * 运行中没有工具在跑时，多久无任何 session update 视为卡死，默认 5 分钟。
   * 实测 agy：工具结果回来后模型流可能静默不再推进（它自己的流空闲重试要 10 分钟），
   * 第一次判卡会 cancel 并换进程 load 回原会话续接，第二次才按无响应报错换账号。
   */
  idleUpdateMs?: number;
  /**
   * 本轮拒绝过权限后，多久无任何 session update 视为卡死（不管有没有进行中的工具），默认 45s。
   * 实测 CodeBuddy 2.187.0：并行工具里一个被拒，它会中止整轮、跳过其余工具的审批，却吞掉 session/prompt 的结果永不返回，
   * 而且这个进程之后的 prompt 也不再执行。
   */
  rejectedIdleMs?: number;
  cancelGraceMs?: number;
  requestTimeoutMs?: number;
  /** initialize 的超时，默认 requestTimeoutMs，再缺省 120s */
  initTimeoutMs?: number;
  /** session/new、session/load 的超时，默认 requestTimeoutMs，再缺省 180s */
  sessionTimeoutMs?: number;
  /** 有工具一直在进行中、又没有任何 session update 时，多久算卡死，默认 30 分钟 */
  toolIdleMs?: number;
  /** 模型列表为空（冷启动竞态）时的重试间隔 */
  modelsRetryMs?: number;
  /** 单个进程最多同时跑几个 prompt；默认取 flavor.maxPromptsPerProc，再缺省 DEFAULT_PROMPTS_PER_PROC */
  maxPromptsPerProc?: number;
  /** 单个工作区（同账号）最多起几个进程；默认 MAX_DELEGATES_PER_CWD / 单进程并发数（向上取整） */
  maxProcsPerCwd?: number;
  /** 委派进程完成 initialize 就绪时回调 */
  onProcReady?: (accountId: string, pid: number) => void;
  /** 一轮委派执行结束时回调 */
  onRunFinished?: (accountId: string) => void;
}

export interface AcpPoolOptions extends AcpPoolBaseOptions {
  flavor: AcpFlavor;
}

interface Session {
  busy: boolean;
  lastUsed: number;
  model?: string;
  /** 最近一次上报的上下文 token 占用（usage_update.used 或 usageAdapter.contextTokens） */
  lastContextTokens?: number;
}

interface Pending {
  resolve: (v: Json) => void;
  reject: (e: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface Lease {
  proc: AcpProc;
  release: () => void;
}

interface Waiter {
  account: AcpAccountRef;
  sessionId?: string;
  signal: AbortSignal;
  resolve: (lease: Lease) => void;
  reject: (e: Error) => void;
  onAbort: () => void;
}

interface CwdPool {
  readonly accountId: string;
  readonly cwdKey: string;
  procs: AcpProc[];
  waiters: Waiter[];
  waitingForProxy?: boolean;
}

interface Ctx {
  flavor: AcpFlavor;
  spawn: typeof nodeSpawn;
  kill: (pid: number) => void;
  killSync: (pid: number) => void;
  now: () => number;
  requestTimeoutMs: number;
  /** initialize 的超时（冷启动可能很慢） */
  initTimeoutMs: number;
  onUnavailable: () => void;
  /** 真实关闭后移除，和并发名额分开。 */
  onGone: (p: AcpProc) => void;
  /** 进程 initialize 完成时回调 */
  onReady?: (p: AcpProc) => void;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const cancelled = () => new Error('已取消');

/** 可取消的延时：cancel 后 promise 永不 resolve */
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

function acpChildEnv(flavor: AcpFlavor, account: AcpAccountRef, variant: string): NodeJS.ProcessEnv {
  const env = stripInheritedIdentity(flavor.spawnEnv?.(account, variant) ?? process.env);
  const child = flavor.gatewayDomains ? withGatewayDomainEnv(env) : withProxyChildEnv(env);
  return isDelegateBackendId(flavor.id) ? delegateEnv(child, flavor.id) : child;
}

/** 一个常驻 ACP 进程 + 它上面的 JSON-RPC 连接 */
class AcpProc {
  supportsImages = false;
  readonly sessions = new Map<string, Session>();
  /** 正在 prompt 的会话 -> update 回调；没有监听者的 update（比如 load 回放）直接丢弃 */
  readonly listeners = new Map<string, (u: Json) => void>();
  /** 按会话订阅 session/update（如 compactSession），可与 listeners 并存 */
  readonly updateSubs = new Map<string, Set<(u: Json) => void>>();
  /** sessionId -> 本轮被我们拒绝的工具调用描述（promptOnce 开始时清空，结束时取走） */
  readonly rejections = new Map<string, string[]>();
  lastActivity: number;
  /** 没有打开会话的起始时间（用于额外进程的 2 分钟空闲回收） */
  emptySince: number | null;
  /** 已预留的并发槽位数（含正在等 initialize 的调用） */
  slots = 0;
  initialized = false;
  ready!: Promise<void>;
  draining = false;
  dead = false;
  unexpectedExit = false;
  private deathError: Error | null = null;
  /** initialize 声明的 MCP 传输能力（stdio 恒支持） */
  mcpCaps = { http: false, sse: false };
  /** 进程级浏览器调用方标识（注入进程环境 COSYEE_BROWSER_CALLER；进程退出时释放） */
  readonly browserCaller = newProcessCaller();
  private exited = false;
  private ended = false;
  private closed = false;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly splitter = new LineSplitter();
  readonly notLoggedInMsg: string;
  private stderrTail = '';
  private readonly proc: ChildProcess;

  constructor(
    readonly key: string,
    binPath: string,
    cwd: string,
    readonly account: AcpAccountRef,
    readonly generation: number,
    private readonly ctx: Ctx,
    readonly variant = '',
    readonly accountCurrent: () => boolean = () => true,
    readonly accountGeneration?: number,
  ) {
    const { flavor } = ctx;
    this.notLoggedInMsg = flavor.notLoggedInMessage(account);
    this.lastActivity = ctx.now();
    this.emptySince = this.lastActivity;
    const args = flavor.spawnArgs(account, variant);
    const spec = flavor.spawnCommand ? flavor.spawnCommand(binPath, args) : spawnSpec(binPath, args);
    try {
      assertProxyReady();
      this.proc = ctx.spawn(spec.command, spec.args, {
        cwd,
        env: { ...acpChildEnv(flavor, account, variant), [BROWSER_CALLER_ENV]: this.browserCaller },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: spec.verbatim,
      });
    } catch (e) {
      throw new Error(`无法启动委派进程: ${errMsg(e)}`);
    }
    const proc = this.proc;
    const meta = isDelegateBackendId(flavor.id) ? delegateMeta(flavor.id) : undefined;
    if (flavor.gatewayDomains && !meta?.direct) {
      watchProxyChild(proc, () => this.shutdown(new Error('代理策略已变化，请重新发送'), { sync: true, unexpected: true }));
    }
    if (proc.pid) recordChild(proc.pid, 'acp', formatSpawnCmd(spec.command, spec.args), meta);
    const isAuthStderr = flavor.isAuthStderr ?? defaultIsAuthStderr;
    proc.stdout?.on('data', (d: Buffer | string) => {
      for (const l of this.splitter.push(d)) this.onLine(l);
    });
    proc.stderr?.on('data', (d: Buffer | string) => {
      const chunk = d.toString();
      // 只看新来的内容（带一点上一段的结尾，接住被切开的字样）；之前已经看过的不会重复触发
      const prev = this.stderrTail.slice(-256);
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
      if (this.dead || !isAuthStderr(prev + chunk) || isAuthStderr(prev)) return;
      // 判定字样要足够具体（各 flavor 自己的 isAuthStderr）：命中就整个进程按未登录收掉，在跑的 prompt 立刻报未登录而不是等看门狗
      this.shutdown(new Error(this.notLoggedInMsg));
    });
    proc.stdin?.on('error', () => { /* 进程已退出的 EPIPE，由 close 处理 */ });
    let spawned = proc.pid !== undefined;
    proc.once('spawn', () => { spawned = true; });
    proc.once('exit', () => { this.ended = true; this.draining = true; });
    proc.on('error', (err: NodeJS.ErrnoException) => {
      if (this.closed) return;
      if (!spawned && proc.pid === undefined) this.exited = true;
      const missing = err.code === 'ENOENT' || err.message === 'ENOENT';
      const message = missing ? '无法启动委派进程: ENOENT' : this.exited ? '无法启动委派进程' : '委派进程异常';
      this.shutdown(new Error(message), { unexpected: true });
      this.finishClose();
    });
    proc.once('close', (code) => {
      if (this.closed) return;
      this.exited = true;
      for (const l of this.splitter.flush()) this.onLine(l);
      const tail = redactSecrets(this.stderrTail.trim());
      this.shutdown(new Error(`委派进程退出（退出码 ${code}）${tail ? `\n${tail}` : ''}`), { unexpected: true });
      this.finishClose();
    });
    const initParams = flavor.initializeParams?.() ?? {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'cosyee', version: '1' },
    };
    this.ready = this.request('initialize', initParams, ctx.initTimeoutMs).then(
      (res: Json) => {
        this.supportsImages = res?.agentCapabilities?.promptCapabilities?.image === true;
        const caps = res?.agentCapabilities?.mcpCapabilities;
        this.mcpCaps = { http: caps?.http === true, sse: caps?.sse === true };
        this.initialized = true;
        if (!this.dead) {
          try {
            this.ctx.onReady?.(this);
          } catch { /* 回调出错不影响进程就绪 */ }
        }
      },
      (e) => {
        this.shutdown(e instanceof Error ? e : new Error(String(e)));
        throw e;
      },
    );
    this.ready.catch(() => {});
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

  private finishClose(): void {
    if (!this.exited || this.closed) return;
    this.closed = true;
    this.ctx.onGone(this);
  }

  get busy(): boolean {
    for (const s of this.sessions.values()) if (s.busy) return true;
    return false;
  }

  setSession(id: string, s: Session): void {
    this.sessions.set(id, s);
    this.emptySince = null;
  }

  deleteSession(id: string): void {
    this.sessions.delete(id);
    if (this.sessions.size === 0) this.emptySince = this.ctx.now();
  }

  subscribeUpdate(sid: string, fn: (u: Json) => void): () => void {
    let set = this.updateSubs.get(sid);
    if (!set) {
      set = new Set();
      this.updateSubs.set(sid, set);
    }
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) this.updateSubs.delete(sid);
    };
  }

  /** 发请求；timeoutMs 缺省用全局，0 表示不设超时（prompt）；signal 中止时立即以「已取消」失败（不再等回复） */
  request(method: string, params: Json, timeoutMs = this.ctx.requestTimeoutMs, signal?: AbortSignal): Promise<Json> {
    if (this.dead) return Promise.reject(this.deathError ?? new Error('委派进程已退出'));
    if (signal?.aborted) return Promise.reject(cancelled());
    if (method !== 'session/close' && method !== 'session/cancel' && !this.checkAccount()) {
      return Promise.reject(new Error('账号已失效'));
    }
    const id = this.nextId++;
    return new Promise<Json>((resolve, reject) => {
      const onAbort = () => {
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        if (p.timer) clearTimeout(p.timer);
        reject(cancelled());
      };
      const off = () => signal?.removeEventListener('abort', onAbort);
      const entry: Pending = {
        resolve: (v) => {
          off();
          resolve(v);
        },
        reject: (e) => {
          off();
          reject(e);
        },
      };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          off();
          reject(new Error(`${method} 超时（${Math.round(timeoutMs / 1000)}s）`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: Json): void {
    this.write({ jsonrpc: '2.0', method, params });
  }

  private write(msg: Json): void {
    this.lastActivity = this.ctx.now();
    try {
      this.proc.stdin?.write(JSON.stringify(msg) + '\n');
    } catch { /* 由 close 处理 */ }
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
      if (hasId) this.onAgentRequest(m);
      else if (m.method === 'session/update') this.onUpdate(m.params);
      return;
    }
    if (!hasId) return;
    // 有的实现把数字 id 原样回成字符串
    const rid = typeof m.id === 'string' && /^\d+$/.test(m.id) ? Number(m.id) : m.id;
    const p = this.pending.get(rid);
    if (!p) return;
    this.pending.delete(rid);
    if (p.timer) clearTimeout(p.timer);
    if (m.error) {
      const e = m.error;
      if (typeof e === 'object' && e) {
        const msg = String(e.message ?? JSON.stringify(e));
        const code = typeof e.code === 'number' ? e.code : undefined;
        p.reject(new AcpRpcError(msg, code, e.data));
      } else {
        p.reject(new AcpRpcError(String(e)));
      }
    } else {
      p.resolve(m.result ?? {});
    }
  }

  private onUpdate(params: Json | undefined): void {
    const sid = params?.sessionId;
    const update = params?.update;
    if (typeof sid !== 'string' || !update || typeof update !== 'object') return;
    if (update.sessionUpdate === 'usage_update' && typeof update.used === 'number' && Number.isFinite(update.used) && update.used > 0) {
      const s = this.sessions.get(sid);
      if (s) s.lastContextTokens = update.used;
    }
    this.listeners.get(sid)?.(update);
    const subs = this.updateSubs.get(sid);
    if (subs) {
      for (const fn of [...subs]) {
        try {
          fn(update);
        } catch { /* 订阅方出错不影响进程 */ }
      }
    }
  }

  /** 记下被我们拒绝的工具调用，并给它补一个失败结果（有的 CLI 被拒后不再发这个工具的结束事件，界面会一直转圈） */
  private noteRejected(sid: string, params: Json): void {
    const list = this.rejections.get(sid);
    if (list) list.push(describeRejectedTool(params));
    else this.rejections.set(sid, [describeRejectedTool(params)]);
    const callId = params?.toolCall?.toolCallId;
    if (typeof callId !== 'string' || !callId) return;
    this.listeners.get(sid)?.({
      sessionUpdate: 'tool_call_update',
      toolCallId: callId,
      status: 'failed',
      rawOutput: REJECTED_TOOL_OUTPUT,
    });
  }

  /** agent -> client 的请求：权限走 flavor 策略（默认自动放行），其它方法交给 flavor.handleAgentRequest，没人处理回 -32601 */
  private onAgentRequest(m: Json): void {
    if (m.method !== 'session/request_permission') {
      this.onOtherAgentRequest(m);
      return;
    }
    const handler = this.ctx.flavor.handlePermissionRequest ?? defaultPermissionResult;
    const sessionId = typeof m.params?.sessionId === 'string' ? m.params.sessionId : undefined;
    const reply = (result: Json) => {
      if (!this.dead) this.write({ jsonrpc: '2.0', id: m.id, result });
      if (sessionId && isRejectedPermission(m.params ?? {}, result)) this.noteRejected(sessionId, m.params ?? {});
    };
    const fail = (e: unknown) => {
      if (!this.dead) this.write({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: errMsg(e) } });
    };
    try {
      const r = handler(m.params ?? {}, { sessionId, account: this.account, variant: this.variant });
      if (r && typeof (r as Promise<Json>).then === 'function') {
        (r as Promise<Json>).then(reply, fail);
      } else {
        reply(r as Json);
      }
    } catch (e) {
      fail(e);
    }
  }

  private onOtherAgentRequest(m: Json): void {
    const fail = (e: unknown) => {
      if (!this.dead) this.write({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: errMsg(e) } });
    };
    let r: Json | Promise<Json> | undefined;
    try {
      const sessionId = typeof m.params?.sessionId === 'string' ? m.params.sessionId : undefined;
      r = this.ctx.flavor.handleAgentRequest?.(String(m.method), m.params ?? {}, { sessionId, account: this.account, variant: this.variant });
    } catch (e) {
      fail(e);
      return;
    }
    if (r === undefined) {
      this.write({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
      return;
    }
    const reply = (result: Json) => {
      if (!this.dead) this.write({ jsonrpc: '2.0', id: m.id, result });
    };
    if (typeof (r as Promise<Json>).then === 'function') (r as Promise<Json>).then(reply, fail);
    else reply(r as Json);
  }

  /** 结束进程：所有 pending 以 err 失败，通知池移除 */
  shutdown(err: Error, opts: { sync?: boolean; unexpected?: boolean } = {}): void {
    if (this.dead) return;
    this.dead = true;
    this.unexpectedExit = !!opts.unexpected;
    this.deathError = err;
    this.ctx.onUnavailable();
    releaseBrowserCallerId(this.browserCaller); // 进程没了，它开的浏览器标签页和会话一并关掉
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    this.updateSubs.clear();
    if (this.pid) {
      try {
        (opts.sync ? this.ctx.killSync : this.ctx.kill)(this.pid);
      } catch { /* ignore */ }
    }
  }
}

type WatchdogReason = 'first' | 'idle' | 'rejected' | 'tool';

type PromptOutcome =
  | {
      kind: 'done';
      result: Omit<BackendResult, 'sessionId'>;
      /** 本轮被我们拒绝的工具调用 */
      rejected: string[];
      /** 最后一次工具调用之后模型还输出了回答文字（说明这一轮是答完才结束的） */
      finalText: boolean;
    }
  | { kind: 'stuck'; returned: boolean; reason: WatchdogReason; toolCalls: number; rejected: string[] }
  | { kind: 'crashed'; error: Error; toolCalls: number };

let poolSequence = 0;

export class AcpPool {
  readonly flavor: AcpFlavor;
  private readonly buckets = new Map<string, CwdPool>();
  /** 按 cwd（不含账号）统计的保活引用计数：切账号后新账号的桶也被保活，旧账号的桶按空闲时间正常回收 */
  private readonly cwdHolds = new Map<string, number>();
  private readonly poolSequence = ++poolSequence;
  private sweepJob: string | null = null;
  private readonly spawn: typeof nodeSpawn;
  private readonly kill: (pid: number) => void;
  private readonly now: () => number;
  private readonly activeAccountId: () => string;
  private readonly heldAccountIds?: () => readonly string[];
  private readonly sessionIdleMs: number;
  private readonly processIdleMs: number;
  private readonly extraProcessIdleMs: number;
  private readonly sweepMs: number;
  private readonly firstUpdateMs: number;
  private readonly idleUpdateMs: number;
  private readonly rejectedIdleMs: number;
  private readonly cancelGraceMs: number;
  private readonly requestTimeoutMs: number;
  private readonly initTimeoutMs: number;
  private readonly sessionTimeoutMs: number;
  private readonly toolIdleMs: number;
  private readonly modelsRetryMs: number;
  private readonly maxPromptsPerProc: number;
  private readonly maxProcsPerCwd: number;
  private readonly captureAccount?: AcpPoolOptions['captureAccount'];
  private readonly executionGeneration?: AcpPoolOptions['executionGeneration'];
  private readonly onProcReady?: (accountId: string, pid: number) => void;
  private readonly onRunFinished?: (accountId: string) => void;
  private readonly modelGeneration?: AcpPoolOptions['modelGeneration'];
  /** 账号 → binPath → 会话报告的模型。运行和展示使用同一份缓存。 */
  private readonly modelCache = new Map<string, Map<string, {
    current: () => boolean;
    accountGeneration: number | undefined;
    poolGeneration: number;
    models?: AcpCachedModels;
  }>>();
  /** sessionId -> 最近一次发 session/cancel 的时间，用于 flavor.cancelSettleMs */
  private readonly cancelledAt = new Map<string, number>();
  /** 进程代际：CLI 升级后递增，旧代进程不再复用并在当前任务结束后自动回收 */
  private generation = 0;
  private disposed = false;

  constructor(opts: AcpPoolOptions) {
    this.captureAccount = opts.captureAccount;
    this.executionGeneration = opts.executionGeneration;
    this.modelGeneration = opts.modelGeneration;
    this.flavor = opts.flavor;
    this.spawn = opts.spawn ?? nodeSpawn;
    this.kill = opts.kill ?? killTree;
    this.now = opts.now ?? Date.now;
    this.activeAccountId = opts.activeAccountId ?? (() => DEFAULT_ID);
    this.heldAccountIds = opts.heldAccountIds;
    this.sessionIdleMs = opts.sessionIdleMs ?? 5 * 60_000;
    this.processIdleMs = opts.processIdleMs ?? 10 * 60_000;
    this.extraProcessIdleMs = opts.extraProcessIdleMs ?? 2 * 60_000;
    this.sweepMs = opts.sweepMs ?? 60_000;
    this.firstUpdateMs = opts.firstUpdateMs ?? 90_000;
    this.idleUpdateMs = opts.idleUpdateMs ?? 300_000;
    this.rejectedIdleMs = opts.rejectedIdleMs ?? 45_000;
    this.cancelGraceMs = opts.cancelGraceMs ?? 10_000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 60_000;
    // 冷启动 / 恢复很长的会话比一般请求慢得多：没单独指定时放宽（显式给了 requestTimeoutMs 就沿用它）
    this.initTimeoutMs = opts.initTimeoutMs ?? opts.requestTimeoutMs ?? 120_000;
    this.sessionTimeoutMs = opts.sessionTimeoutMs ?? opts.requestTimeoutMs ?? 180_000;
    this.toolIdleMs = opts.toolIdleMs ?? 30 * 60_000;
    this.modelsRetryMs = opts.modelsRetryMs ?? 1_000;
    this.maxPromptsPerProc = Math.max(1, opts.maxPromptsPerProc ?? opts.flavor.maxPromptsPerProc ?? DEFAULT_PROMPTS_PER_PROC);
    this.maxProcsPerCwd = opts.maxProcsPerCwd ?? Math.ceil(MAX_DELEGATES_PER_CWD / this.maxPromptsPerProc);
    this.onProcReady = opts.onProcReady;
    this.onRunFinished = opts.onRunFinished;
  }

  private requireBinPath(o: { binPath?: string; agyPath?: string }): string {
    const p = o.binPath ?? o.agyPath;
    if (!p) throw new Error(this.flavor.cliMissingMessage ?? `没有安装 ${this.flavor.label} CLI`);
    return p;
  }

  private isAuthError(e: unknown): boolean {
    return (this.flavor.isAuthError ?? defaultIsAuthError)(e);
  }

  private cwdKeyOf(binPath: string, cwd: string): string {
    const abs = path.resolve(cwd);
    return binPath + '\0' + (isWin ? abs.toLowerCase() : abs);
  }

  private keyOf(binPath: string, cwd: string, accountId: string, variant = ''): string {
    const abs = path.resolve(cwd);
    return binPath + '\0' + accountId + '\0' + (variant ? variant + '\0' : '') + (isWin ? abs.toLowerCase() : abs);
  }

  private variantOf(o: AcpRunOptions): string {
    return this.flavor.variantOf?.(o) ?? '';
  }

  private modelsOf(res: Json | undefined): Json | undefined {
    if (!res) return undefined;
    return this.flavor.sessionModels ? this.flavor.sessionModels(res) : res.models;
  }

  private modelKeyOf(binPath: string, accountId: string) {
    return { binPath, accountId };
  }

  private getBucket(key: string, accountId: string, cwdKey: string): CwdPool {
    let b = this.buckets.get(key);
    if (!b) {
      b = { accountId, cwdKey, procs: [], waiters: [] };
      this.buckets.set(key, b);
    }
    return b;
  }

  private maybeCleanBucket(key: string): void {
    const b = this.buckets.get(key);
    if (b && b.procs.length === 0 && b.waiters.length === 0) {
      this.buckets.delete(key);
    }
    let anyProcs = false;
    for (const bucket of this.buckets.values()) {
      if (bucket.procs.length > 0) {
        anyProcs = true;
        break;
      }
    }
    if (!anyProcs) this.stopTimer();
  }

  private matchesTarget(proc: AcpProc, account: AcpAccountRef): boolean {
    return !this.executionGeneration || (proc.account.id === account.id &&
      proc.account.generation === account.generation && proc.account.dir === account.dir);
  }

  /** 首次选择时复制目标，等待和重试只能复核，不能重新认领同名账号。 */
  private pinAccount(account: AcpAccountRef): AcpAccountRef {
    if (!this.executionGeneration) return account;
    let generation: number | undefined;
    try { generation = this.executionGeneration(account.id); } catch { throw new Error('账号已失效'); }
    if (!generation || !Number.isSafeInteger(generation) || generation < 1 ||
        (account.generation !== undefined && generation !== account.generation)) throw new Error('账号已失效');
    return { ...account, generation };
  }

  private capture(account: AcpAccountRef, binPath: string): () => boolean {
    const { id } = account;
    if (!this.captureAccount && !this.executionGeneration) return () => true;
    let check: (() => boolean) | undefined;
    try { check = this.captureAccount?.(id); } catch { throw new Error('账号已失效'); }
    // 一次失配即永久作废，避免旧进程或缓存随重新登录恢复有效。
    let valid = true;
    const current = () => {
      if (this.disposed) return false;
      if (valid) {
        try {
          valid = (!this.executionGeneration || this.executionGeneration(id) === account.generation) &&
            (!this.captureAccount || check?.() === true);
        } catch { valid = false; }
        // 旧进程迟到的失效检查不能清掉同路径新进程的缓存。
        if (!valid && this.modelCache.get(id)?.get(binPath)?.current === current) {
          this.deleteCachedModels(id, binPath);
        }
      }
      return valid && !this.disposed;
    };
    if (!current()) throw new Error('账号已失效');
    return current;
  }

  private spawnProc(key: string, bucket: CwdPool, binPath: string, cwd: string, account: AcpAccountRef, variant = ''): AcpProc {
    let current: () => boolean;
    let accountGeneration: number | undefined;
    try {
      if (this.disposed) throw new Error('已关闭');
      current = this.capture(account, binPath);
      try { accountGeneration = this.modelGeneration?.(account.id); }
      catch { /* 代次未知，不能用于公开视图 */ }
      if (this.disposed) throw new Error('已关闭');
      if (this.modelGeneration && !current()) throw new Error('账号已失效');
    } catch (e) {
      this.maybeCleanBucket(key);
      throw e;
    }
    const p = new AcpProc(key, binPath, cwd, account, this.generation, {
      flavor: this.flavor,
      spawn: this.spawn,
      kill: this.kill,
      killSync: this.kill === killTree ? killTreeSync : this.kill,
      now: this.now,
      requestTimeoutMs: this.requestTimeoutMs,
      initTimeoutMs: this.initTimeoutMs,
      onUnavailable: () => this.drainWaiters(key, binPath, cwd, variant),
      onGone: (gone) => {
        const entry = this.modelCache.get(account.id)?.get(binPath);
        if (entry?.current === current && !entry.models) this.deleteCachedModels(account.id, binPath);
        const idx = bucket.procs.indexOf(gone);
        if (idx >= 0) bucket.procs.splice(idx, 1);
        this.maybeCleanBucket(key);
      },
      onReady: (readyProc) => {
        if (readyProc.pid && readyProc.checkAccount() && ((!this.captureAccount && !this.executionGeneration) || !readyProc.draining)) {
          this.onProcReady?.(account.id, readyProc.pid);
        }
      },
    }, variant, current, accountGeneration);
    bucket.procs.push(p);
    if (this.disposed) {
      // spawn 回调重入关停时，空桶可能已移除。仍须保留真实占用直到 close。
      this.buckets.set(key, bucket);
      const err = new Error('已关闭');
      p.shutdown(err);
      throw err;
    }
    // 第二条路径还在启动、尚未报告模型时，第一条路径也已不再唯一。
    if (this.modelGeneration) {
      const bins = this.modelBins(account.id);
      const prior = bins.get(binPath);
      if (!prior?.models || prior.accountGeneration !== accountGeneration) {
        bins.set(binPath, { current, accountGeneration, poolGeneration: p.generation });
      }
    }
    this.startTimer();
    return p;
  }

  private makeLease(proc: AcpProc, key: string, binPath: string, cwd: string): Lease {
    const variant = proc.variant;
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
          this.drainWaiters(key, binPath, cwd, variant);
        }
      },
    };
  }

  /** 尝试同步占一个并发槽位；没有空位且已达进程上限返回 null */
  private tryAcquire(key: string, bucket: CwdPool, binPath: string, cwd: string, account: AcpAccountRef, sessionId?: string, variant = ''): Lease | null {
    this.pinAccount(account);
    for (const p of bucket.procs) {
      if (!p.dead && !p.draining && p.checkAccount() && !this.matchesTarget(p, account)) {
        throw new Error('账号已失效');
      }
    }
    const retired = (p: AcpProc) => p.draining || p.generation !== this.generation;
    let owner: AcpProc | undefined;
    if (sessionId) {
      owner = bucket.procs.find((p) => !p.dead && p.sessions.has(sessionId));
      if (owner) {
        if (owner.sessions.get(sessionId)!.busy) {
          throw new BackendError('该 conversation_id 正在执行中', sessionId, account.id);
        }
        if (!retired(owner) && owner.slots < this.maxPromptsPerProc) {
          owner.slots++;
          return this.makeLease(owner, key, binPath, cwd);
        }
        if (!owner.accountCurrent()) owner = undefined;
      }
    }

    let best: AcpProc | null = null;
    for (const p of bucket.procs) {
      if (p.dead || retired(p) || p.slots >= this.maxPromptsPerProc) continue;
      if (!best || p.slots < best.slots) best = p;
    }
    if (best) {
      if (owner && owner !== best && sessionId) {
        owner.deleteSession(sessionId);
        owner.request('session/close', { sessionId }).catch(() => {});
      }
      best.slots++;
      return this.makeLease(best, key, binPath, cwd);
    }

    const activeProcs = bucket.procs.filter((p) => !p.dead && !retired(p)).length;
    if (activeProcs < this.maxProcsPerCwd) {
      const p = this.spawnProc(key, bucket, binPath, cwd, account, variant);
      if (owner && sessionId) {
        owner.deleteSession(sessionId);
        owner.request('session/close', { sessionId }).catch(() => {});
      }
      p.slots++;
      return this.makeLease(p, key, binPath, cwd);
    }

    return null;
  }

  private drainWaiters(key: string, binPath: string, cwd: string, variant = ''): void {
    const bucket = this.buckets.get(key);
    if (!bucket) return;
    if (bucket.waiters.length && proxyPending()) {
      if (bucket.waitingForProxy) return;
      bucket.waitingForProxy = true;
      void waitProxyReady().then(() => {
        bucket.waitingForProxy = false;
        if (this.buckets.get(key) === bucket) this.drainWaiters(key, binPath, cwd, variant);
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
        lease = this.tryAcquire(key, bucket, binPath, cwd, w.account, w.sessionId, variant);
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
  private async acquireSlot(binPath: string, cwd: string, account: AcpAccountRef, signal: AbortSignal, sessionId?: string, variant = ''): Promise<Lease> {
    if (proxyPending()) await waitProxyReady({ signal });
    if (signal.aborted) throw cancelled();
    const key = this.keyOf(binPath, cwd, account.id, variant);
    const bucket = this.getBucket(key, account.id, this.cwdKeyOf(binPath, cwd));
    let lease: Lease | null;
    try {
      lease = this.tryAcquire(key, bucket, binPath, cwd, account, sessionId, variant);
    } catch (e) {
      // 起进程失败等：别留下空桶
      this.maybeCleanBucket(key);
      throw e;
    }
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
      const res = await Promise.race([
        lease.proc.ready.then(() => 'ready' as const),
        ab.p,
      ]);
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

  /**
   * 仅用于 models() 读取：取一个空闲的现有进程或起一个，不占 prompt 槽位。
   * 单进程只跑一个 prompt 的后端（同进程并发会吞结果）不碰正在跑任务的进程
   */
  private async getAnyProc(binPath: string, cwd: string, account: AcpAccountRef): Promise<AcpProc> {
    if (proxyPending()) {
      await waitProxyReady();
      this.pinAccount(account);
    }
    const key = this.keyOf(binPath, cwd, account.id);
    const bucket = this.getBucket(key, account.id, this.cwdKeyOf(binPath, cwd));
    for (const proc of bucket.procs) if (!proc.dead && !proc.draining) proc.checkAccount();
    const usable = (x: AcpProc) => !x.dead && !x.draining && x.generation === this.generation;
    let p =
      bucket.procs.find((x) => usable(x) && x.slots === 0 && !x.busy) ??
      (this.maxPromptsPerProc > 1 ? bucket.procs.find((x) => usable(x) && x.slots < this.maxPromptsPerProc) : undefined);
    // 进程数已到上限：不再为查模型额外起进程，借一个现有的开临时会话（不发 prompt）
    if (!p && bucket.procs.filter((x) => !x.dead && !x.draining).length >= this.maxProcsPerCwd) p = bucket.procs.find(usable);
    if (!p) {
      try {
        p = this.spawnProc(key, bucket, binPath, cwd, account);
      } catch (e) {
        this.maybeCleanBucket(key);
        throw e;
      }
    }
    await p.ready;
    if (p.dead || !p.checkAccount() || !this.matchesTarget(p, account)) throw new Error('账号已失效');
    return p;
  }

  /** 后台预热该工作区：还没有活进程就起一个，建并关一个临时会话触发后端冷启动，失败静默 */
  prewarm(binPath: string, cwd: string, account: AcpAccountRef = DEFAULT_ACP_ACCOUNT): void {
    try { account = this.pinAccount(account); } catch { return; }
    if (proxyPending()) {
      void waitProxyReady().then(() => this.prewarm(binPath, cwd, account)).catch(() => {});
      return;
    }
    const key = this.keyOf(binPath, cwd, account.id);
    const bucket = this.getBucket(key, account.id, this.cwdKeyOf(binPath, cwd));
    if (bucket.procs.some((p) => !p.dead && !p.draining && p.generation === this.generation && p.checkAccount())) return;
    try {
      const p = this.spawnProc(key, bucket, binPath, cwd, account);
      void p.ready
        .then(async () => {
          if (p.dead || p.draining || !p.checkAccount()) return;
          const { sid } = await this.newSession(p, binPath, cwd);
          await p.request('session/close', { sessionId: sid });
        })
        .catch(() => {});
    } catch { /* 静默 */ }
  }

  /** 持有期间不回收该工作区当前活跃账号的热进程；返回幂等释放函数 */
  hold(binPath: string, cwd: string): () => void {
    const cwdKey = this.cwdKeyOf(binPath, cwd);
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
    const pool = `${this.flavor.id}-${this.poolSequence}`;
    this.sweepJob = scheduler.upsertKeyed({
      id: 'delegate.acp.pool-sweep',
      owner: `pool:${pool}`,
      title: `${this.flavor.label} 委派进程池回收`,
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

  private modelBins(accountId: string) {
    let bins = this.modelCache.get(accountId);
    if (!bins) this.modelCache.set(accountId, bins = new Map());
    return bins;
  }

  private deleteCachedModels(accountId: string, binPath: string): void {
    const bins = this.modelCache.get(accountId);
    if (bins?.delete(binPath) && !bins.size) this.modelCache.delete(accountId);
  }

  private cached({ accountId, binPath }: { accountId: string; binPath: string }): AcpCachedModels | undefined {
    const entry = this.modelCache.get(accountId)?.get(binPath);
    if (!entry?.models || entry.poolGeneration !== this.generation || !entry.current()) return undefined;
    return entry.models;
  }

  /** 页面不解析 CLI 路径、不调身份校验。调用方须传当前可用账号的代次。 */
  peekCachedModels(id: string, generation: number): DelegateModelList | null {
    if (!Number.isSafeInteger(generation) || generation < 1) return null;
    const bins = this.modelCache.get(id);
    if (bins?.size !== 1) return null;
    const entry = bins.values().next().value;
    if (entry?.accountGeneration !== generation || entry.poolGeneration !== this.generation) return null;
    return entry.models?.list ?? null;
  }

  /** 读进程内已缓存的模型列表（不起进程不联网） */
  cachedModels(binPath: string, accountId: string): DelegateModelList | null {
    return this.cached(this.modelKeyOf(binPath, accountId))?.list ?? null;
  }

  /** 主会话需要 flavor 解析后未分组的完整模型 id。 */
  cachedRawModels(binPath: string, accountId: string): unknown {
    return this.cached(this.modelKeyOf(binPath, accountId))?.raw;
  }

  /** 读取可用模型；没有缓存（或要求刷新）时在 cwd 的进程上开一个临时会话读取 */
  async models(o: AcpModelsOptions): Promise<DelegateModelList> {
    if (this.disposed) throw new Error('已关闭');
    const binPath = this.requireBinPath(o);
    const account = this.pinAccount(o.account ?? DEFAULT_ACP_ACCOUNT);
    const mKey = this.modelKeyOf(binPath, account.id);
    const before = this.cached(mKey);
    if (o.refresh || !before?.currentModelId) {
      for (let i = 0; i < 3; i++) {
        if (o.signal?.aborted) throw cancelled();
        const proc = await this.getAnyProc(binPath, o.cwd, account);
        if (o.signal?.aborted) throw cancelled();
        const { sid, res } = await this.newSession(proc, binPath, o.cwd, undefined, undefined, o.signal);
        proc.request('session/close', { sessionId: sid }).catch(() => {});
        if ((this.captureAccount || this.executionGeneration) && (proc.dead || proc.draining || !proc.checkAccount())) throw new Error('账号已失效');
        const parsed = this.flavor.parseModels(this.modelsOf(res), this.now());
        if (parsed && parsed.list.models.length > 0) break;
        if (o.signal?.aborted) throw cancelled();
        // 冷启动时模型配置可能还没拉到，等一下再要
        await delay(this.modelsRetryMs).p;
      }
    }
    const c = this.cached(mKey);
    if (!c) throw new Error('没有返回模型列表，请稍后重试');
    return c.list;
  }

  /** 记下会话报告的模型列表，返回该会话当前的模型。冷启动竞态时列表为空，不记；load 的当前模型是那个会话自己的，不算默认值 */
  private noteModels(binPath: string, proc: AcpProc, models: Json | undefined, isNew: boolean): string | undefined {
    const now = this.now();
    const parsed = this.flavor.parseModels(models, now);
    // 另一个工作区可能已为同路径登记了新账号代次，旧会话的响应不得覆盖它。
    const slot = this.modelCache.get(proc.account.id)?.get(binPath);
    if (parsed && parsed.list.models.length > 0 && proc.generation === this.generation &&
        !proc.dead && !proc.draining && proc.checkAccount() &&
        (!slot || slot.accountGeneration === proc.accountGeneration)) {
      const mKey = this.modelKeyOf(binPath, proc.account.id);
      const prev = this.cached(mKey);
      const current = isNew ? (parsed.list.current ?? null) : (prev?.list.current ?? null);
      const currentModelId = isNew ? (parsed.currentModelId ?? null) : (prev?.currentModelId ?? null);
      const list = { ...parsed.list, current, at: now };
      // 身份复核也可能触发退场，提交前再确认仍是同一池代次。
      if (!this.disposed && proc.generation === this.generation) {
        this.modelBins(mKey.accountId).set(binPath, {
          current: proc.accountCurrent, accountGeneration: proc.accountGeneration, poolGeneration: proc.generation,
          models: { list, currentModelId, raw: parsed.raw, at: now },
        });
      }
    }
    if (parsed?.currentModelId) return parsed.currentModelId;
    return typeof models?.currentModelId === 'string' && models.currentModelId ? models.currentModelId : undefined;
  }

  /** 发 prompt 前调用 flavor 会话配置钩子（模型 / 强度 / 权限模式等） */
  private async configureSession(
    proc: AcpProc,
    sid: string,
    o: AcpRunOptions,
    binPath: string,
    isFirstAttempt: boolean,
    forceModel: boolean,
    sessionResponse?: Json,
  ): Promise<void> {
    const sess = proc.sessions.get(sid);
    if (!sess) return;
    if (!this.flavor.configureSession) {
      if (sess.model) {
        try {
          o.onModel?.({ model: sess.model, effort: null });
        } catch { /* 展示出错不影响执行 */ }
      }
      return;
    }
    const mKey = this.modelKeyOf(binPath, proc.account.id);
    const sessionRpc: AcpSessionRpc = {
      sessionId: sid,
      account: proc.account,
      get model() {
        return sess.model;
      },
      set model(v: string | undefined) {
        sess.model = v;
      },
      request: (method, params, timeoutMs) => proc.request(method, params, timeoutMs),
      notify: (method, params) => proc.notify(method, params),
    };
    await this.flavor.configureSession({
      session: sessionRpc,
      runOptions: o,
      isNewSession: !o.sessionId,
      isFirstAttempt,
      forceModel,
      sessionResponse,
      getCachedModels: () => proc.checkAccount() ? this.cached(mKey) : undefined,
      ensureModels: async () => {
        if (!proc.checkAccount()) return undefined;
        if (!this.cached(mKey)) {
          await this.models({ binPath, cwd: o.cwd, account: proc.account, signal: o.signal }).catch(() => {});
        }
        return proc.checkAccount() ? this.cached(mKey) : undefined;
      },
    });
  }

  async run(o: AcpRunOptions): Promise<BackendResult> {
    if (o.signal.aborted) throw cancelled();
    const binPath = this.requireBinPath(o);
    const account = this.pinAccount(o.account ?? DEFAULT_ACP_ACCOUNT);
    const authMsg = this.flavor.notLoggedInMessage(account);
    const variant = this.variantOf(o);
    let lease = await this.acquireSlot(binPath, o.cwd, account, o.signal, o.sessionId, variant);
    const reportPid = (p: AcpProc) => {
      if (!p.pid) return;
      try {
        o.onPid?.(p.pid);
      } catch { /* 回调出错不影响执行 */ }
    };
    reportPid(lease.proc);
    let sid: string | undefined;
    let reloaded = false;
    let stuckCount = 0;
    let crashed = false;
    let totalToolCalls = 0;
    let rejectedContinues = 0;
    let hadRejection = false;
    let isFirstAttempt = true;
    let promptText = o.prompt;
    try {
      // 放在 try 里：钩子抛错也要归还槽位
      if (this.flavor.preparePromptText) {
        promptText = this.flavor.preparePromptText(o.prompt, { runOptions: o, isNewSession: !o.sessionId, isCrashRetry: false });
      }
      if (o.signal.aborted) throw cancelled();
      const opened = await this.openSession(lease.proc, binPath, o);
      sid = opened.sid;
      if (!lease.proc.checkAccount()) throw new Error('账号已失效');
      let lastSessionRes = opened.res;
      try {
        o.onSession?.(sid, account.id);
      } catch { /* 回调出错不影响执行 */ }
      for (;;) {
        if (o.signal.aborted) throw cancelled();
        await this.configureSession(lease.proc, sid, o, binPath, isFirstAttempt, reloaded, lastSessionRes);
        isFirstAttempt = false;
        if (o.signal.aborted) throw cancelled();
        await this.waitCancelSettle(this.cancelKey(account.id, sid), o.signal);
        const out = await this.promptOnce(lease.proc, sid, binPath, o, promptText);
        if (out.kind === 'done') {
          lease.proc.lastActivity = this.now();
          // 只读会话拒绝了某个工具（实测 CodeBuddy 2.187.0）：被拒的这一轮常常被中断、以 cancelled 结束，
          // 而且之后哪怕模型把话答完了，这一轮和续跑的一轮也照样报 cancelled。cancel 不是我们发的
          // （我们发的 cancel 走 abort / 看门狗，到不了这里），所以：
          // - 最后一次工具调用之后有回答文字：其实是答完了，按 end_turn 返回；
          // - 否则告诉模型哪里被拒、只能用只读工具，在同一会话上续跑。
          if (out.rejected.length > 0) hadRejection = true;
          if (out.result.stopReason === 'cancelled' && hadRejection) {
            if (out.finalText) {
              return { ...out.result, stopReason: 'end_turn', toolCalls: totalToolCalls + out.result.toolCalls, sessionId: sid, accountId: account.id };
            }
            if (out.rejected.length > 0 && rejectedContinues < MAX_REJECTED_CONTINUES) {
              rejectedContinues++;
              totalToolCalls += out.result.toolCalls;
              if (this.flavor.cancelSettleMs) this.cancelledAt.set(this.cancelKey(account.id, sid), this.now());
              promptText = rejectedContinuePrompt(out.rejected);
              continue;
            }
          }
          if (this.flavor.shouldReloadAndRetry?.(out.result, { totalToolCalls, reloaded })) {
            reloaded = true;
            await lease.proc.request('session/close', { sessionId: sid }).catch(() => {});
            lease.proc.deleteSession(sid);
            if (o.signal.aborted) throw cancelled();
            lastSessionRes = await this.loadSession(lease.proc, sid, binPath, { cwd: o.cwd, signal: o.signal, mcpServers: o.mcpServers, runOptions: o });
            continue;
          }
          const resultErr = this.flavor.resultError?.(out.result, account);
          if (resultErr) throw new BackendError(resultErr, sid, account.id, { replyIsError: true });
          return { ...out.result, toolCalls: totalToolCalls + out.result.toolCalls, sessionId: sid, accountId: account.id };
        }
        if (out.kind === 'crashed') {
          totalToolCalls += out.toolCalls;
          if (crashed) {
            throw new BackendError(`委派进程意外退出: ${errMsg(out.error)}`, sid, account.id);
          }
          crashed = true;
          lease.release();
          if (o.signal.aborted) throw cancelled();
          lease = await this.acquireSlot(binPath, o.cwd, account, o.signal, sid, variant);
          reportPid(lease.proc);
          if (o.signal.aborted) throw cancelled();
          lastSessionRes = await this.loadSession(lease.proc, sid, binPath, { cwd: o.cwd, signal: o.signal, mcpServers: o.mcpServers, runOptions: o });
          const crashBase = CRASH_RETRY_PREFIX + o.prompt;
          promptText = this.flavor.preparePromptText
            ? this.flavor.preparePromptText(crashBase, { runOptions: o, isNewSession: !o.sessionId, isCrashRetry: true })
            : crashBase;
          continue;
        }
        // 卡死：已经 cancel 过；没返回就将进程标为排空，不杀其它在跑的会话
        totalToolCalls += out.toolCalls;
        if (!out.returned) {
          lease.proc.draining = true;
          lease.proc.deleteSession(sid);
        }
        if (out.reason === 'rejected') {
          // 拒绝权限后 CLI 吞掉了本轮结果：这个进程之后的 prompt 也不会再执行（实测 CodeBuddy），
          // 换新进程 load 回原会话，告诉模型哪里被拒、只能用只读工具，接着做
          hadRejection = true;
          if (rejectedContinues >= MAX_REJECTED_CONTINUES) {
            throw new BackendError('委派任务在拒绝只读会话里的工具调用后无响应，可以用 conversation_id 重试', sid, account.id);
          }
          rejectedContinues++;
          promptText = rejectedContinuePrompt(out.rejected.length ? out.rejected : ['a tool']);
          if (!out.returned) {
            lease.release();
            lease = await this.acquireSlot(binPath, o.cwd, account, o.signal, sid, variant);
            reportPid(lease.proc);
            if (o.signal.aborted) throw cancelled();
            lastSessionRes = await this.loadSession(lease.proc, sid, binPath, { cwd: o.cwd, signal: o.signal, mcpServers: o.mcpServers, runOptions: o });
          }
          continue;
        }
        if (stuckCount >= 1) {
          const span = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟内` : `${Math.max(1, Math.round(ms / 1000))}s 内`);
          const desc =
            out.reason === 'first'
              ? `${Math.round(this.firstUpdateMs / 1000)}s 内`
              : out.reason === 'tool'
                ? `有工具调用一直没结束，${span(this.toolIdleMs)}`
                : span(this.idleUpdateMs);
          throw new BackendError(
            `委派任务无响应（${desc}没有任何输出），可以用 conversation_id 重试`,
            sid,
            account.id,
          );
        }
        stuckCount++;
        if (!out.returned) {
          // 换进程，load 回原会话再试
          lease.release();
          lease = await this.acquireSlot(binPath, o.cwd, account, o.signal, sid, variant);
          reportPid(lease.proc);
          if (o.signal.aborted) throw cancelled();
          lastSessionRes = await this.loadSession(lease.proc, sid, binPath, { cwd: o.cwd, signal: o.signal, mcpServers: o.mcpServers, runOptions: o });
        }
      }
    } catch (e) {
      if (e instanceof BackendError) throw e;
      if (e instanceof Error && e.message === '已取消') throw e;
      if ((e instanceof Error && e.message === authMsg) || this.isAuthError(e)) {
        // 登录失效是整个进程（账号）的事：这个进程不再接新任务，重新登录后起的新进程才用得上新凭据；
        // 带上会话 id，登录好以后还能接着这个会话
        lease.proc.draining = true;
        if (sid) throw new BackendError(authMsg, sid, account.id);
        throw new Error(authMsg);
      }
      if (sid) throw new BackendError(errMsg(e), sid, account.id);
      throw e instanceof Error ? e : new Error(String(e));
    } finally {
      if (sid) {
        const s = lease.proc.sessions.get(sid);
        if (s) {
          s.busy = false;
          s.lastUsed = this.now();
        }
      }
      lease.proc.lastActivity = this.now();
      lease.release();
      if (sid) {
        try {
          if ((!this.captureAccount && !this.executionGeneration) || (!lease.proc.draining && lease.proc.checkAccount())) this.onRunFinished?.(account.id);
        } catch { /* 回调出错不影响委派结果 */ }
      }
    }
  }

  /** 选定/创建会话，返回 sessionId 与原始响应；返回时该会话已标记 busy */
  private async openSession(proc: AcpProc, binPath: string, o: AcpRunOptions): Promise<{ sid: string; res?: Json }> {
    const id = o.sessionId;
    if (!id) {
      const { sid, res, model } = await this.newSession(proc, binPath, o.cwd, o.systemPrompt, o);
      proc.setSession(sid, { busy: true, lastUsed: this.now(), ...(model ? { model } : {}) });
      return { sid, res };
    }
    const s = proc.sessions.get(id);
    if (s) {
      if (s.busy) throw new BackendError('该 conversation_id 正在执行中', id, proc.account.id);
      s.busy = true;
      return { sid: id };
    }
    const res = await this.loadSession(proc, id, binPath, { cwd: o.cwd, signal: o.signal, mcpServers: o.mcpServers, runOptions: o });
    return { sid: id, res };
  }

  private async newSession(
    proc: AcpProc,
    binPath: string,
    cwd: string,
    systemPrompt?: string,
    runOptions?: AcpRunOptions,
    signal: AbortSignal | undefined = runOptions?.signal,
  ): Promise<{ sid: string; res: Json; model: string | undefined }> {
    let res: Json;
    try {
      const extra = this.flavor.newSessionParams?.({ cwd, account: proc.account, systemPrompt, runOptions });
      const params: Json = {
        cwd,
        mcpServers: acpMcpServers(runOptions?.mcpServers, proc.mcpCaps),
        ...(extra ?? {}),
      };
      res = await proc.request('session/new', params, this.sessionTimeoutMs, signal);
    } catch (e) {
      if (signal?.aborted) throw cancelled();
      if (this.isAuthError(e)) throw new Error(proc.notLoggedInMsg);
      throw e;
    }
    const sid = res.sessionId;
    if (typeof sid !== 'string' || !sid) throw new Error('session/new 没有返回 sessionId');
    return { sid, res, model: this.noteModels(binPath, proc, this.modelsOf(res), true) };
  }

  private async loadSession(
    proc: AcpProc,
    id: string,
    binPath: string,
    o: { cwd: string; signal: AbortSignal; mcpServers?: readonly SyncedMcp[]; runOptions?: AcpRunOptions },
  ): Promise<Json> {
    // 先占位（busy），避免同 id 并发时重复 load
    const sess: Session = { busy: true, lastUsed: this.now() };
    proc.setSession(id, sess);
    try {
      const extra = this.flavor.loadSessionParams?.({ sessionId: id, cwd: o.cwd, account: proc.account, runOptions: o.runOptions });
      const params: Json = {
        sessionId: id,
        cwd: o.cwd,
        mcpServers: acpMcpServers(o.mcpServers, proc.mcpCaps),
        ...(extra ?? {}),
      };
      const res = await proc.request(this.flavor.loadSessionMethod ?? 'session/load', params, this.sessionTimeoutMs, o.signal);
    const model = this.noteModels(binPath, proc, this.modelsOf(res), false);
      if (model) sess.model = model;
      return res;
    } catch (e) {
      proc.deleteSession(id);
      if (o.signal.aborted) throw cancelled();
      if (this.isAuthError(e)) throw new Error(proc.notLoggedInMsg);
      const msg = errMsg(e);
      // 会话根本不存在时不附 id，免得上层拿它重试
      throw new BackendError(`无法恢复会话 ${id}: ${msg}`, /not found/i.test(msg) ? undefined : id, proc.account.id);
    }
  }

  /** 发一次 prompt 并等结果；卡死时 cancel 后报告是否返回 */
  /** 同一会话刚被取消过时，等够 flavor.cancelSettleMs 再发下一次 prompt（可被 abort 打断） */
  private cancelKey(accountId: string, sid: string): string {
    return accountId + '\0' + sid;
  }

  private async waitCancelSettle(key: string, signal: AbortSignal): Promise<void> {
    const settle = this.flavor.cancelSettleMs ?? 0;
    const at = this.cancelledAt.get(key);
    if (!settle || at === undefined) return;
    this.cancelledAt.delete(key);
    const left = at + settle - this.now();
    if (left <= 0) return;
    const d = delay(left);
    const ab = abortPromise(signal);
    try {
      if ((await Promise.race([d.p, ab.p])) === 'abort') throw cancelled();
    } finally {
      d.cancel();
      ab.off();
    }
  }

  private async promptOnce(proc: AcpProc, sid: string, binPath: string, o: AcpRunOptions, promptText: string): Promise<PromptOutcome> {
    if (o.images?.length && !proc.supportsImages) throw new Error('该模型路线不支持图片');
    let allText = '';
    let afterToolText = '';
    const tools = new Set<string>();
    const activeTools = new Set<string>();
    const mKey = this.modelKeyOf(binPath, proc.account.id);
    const usageAdapter =
      o.onUsage && this.flavor.createUsageAdapter
        ? this.flavor.createUsageAdapter({
            sessionId: sid,
            model: proc.sessions.get(sid)?.model ?? null,
            account: proc.account,
            cachedModels: proc.checkAccount() ? this.cached(mKey) : undefined,
          })
        : null;
    let gotFirst = false;
    let wdTimer: ReturnType<typeof setTimeout> | undefined;
    const watchdogId = `delegate.acp.watchdog:${this.poolSequence}:${sid}`;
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
        owner: `session:${sid}`,
        title: `${this.flavor.label} 委派运行看门狗`,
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
    proc.rejections.delete(sid);
    const ab = abortPromise(o.signal);
    proc.listeners.set(sid, (u) => {
      const t = u.sessionUpdate;
      if (!gotFirst && PROGRESS_UPDATES.has(t)) gotFirst = true;
      if (t === 'tool_call' || t === 'tool_call_update') {
        afterToolText = '';
        if (u.toolCallId != null) {
          const tid = String(u.toolCallId);
          if (u.status === 'completed' || u.status === 'failed') {
            tools.add(tid);
            activeTools.delete(tid);
          } else {
            activeTools.add(tid);
          }
        }
      }
      if (gotFirst) {
        // 拒绝过权限后 CLI 可能既不结束其余工具也不返回本轮（见 rejectedIdleMs），不能因「有工具进行中」就不看
        if (proc.rejections.has(sid)) armWd(Math.min(this.rejectedIdleMs, this.idleUpdateMs), 'rejected');
        // 有工具在跑（构建 / 测试可能很久）：放宽到 toolIdleMs，但不能无限等一个永远不结束的工具
        else if (activeTools.size > 0) armWd(Math.max(this.toolIdleMs, this.idleUpdateMs), 'tool');
        else armWd(this.idleUpdateMs, 'idle');
      }
      if (t === 'agent_message_chunk' && u.content?.type === 'text' && typeof u.content.text === 'string') {
        allText += u.content.text;
        afterToolText += u.content.text;
      }
      try {
        o.onUpdate?.(u);
      } catch { /* 展示出错不影响执行 */ }
      if (usageAdapter && (t === 'usage_update' || t === 'tool_call' || usageAdapter.wants?.(t))) {
        for (const pt of safePush(usageAdapter, u)) {
          if (typeof pt.contextTokens === 'number' && Number.isFinite(pt.contextTokens) && pt.contextTokens > 0) {
            const s = proc.sessions.get(sid);
            if (s) s.lastContextTokens = pt.contextTokens;
          }
          try {
            const reasoning = usageAdapter.reasoningOf?.(pt.id);
            if (reasoning && reasoning > 0) o.onUsage?.(pt, usageAdapter.window(), { reasoning });
            else o.onUsage?.(pt, usageAdapter.window());
          } catch { /* 展示出错不影响执行 */ }
        }
      }
    });
    const done = proc
      .request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: promptText }, ...(o.images ?? []).map(image => ({ type: 'image', ...image }))] }, 0)
      .then((v) => ({ t: 'done' as const, v }), (e) => ({ t: 'err' as const, e: e as Error }));
    /** 本轮结束（正常 / 取消 / 卡死）时报最终用量（prompt_response 里的精确值 + 适配器自己的收尾），幂等防重 */
    let reportedFinal = false;
    const reportFinalUsage = async (usage: unknown): Promise<void> => {
      if (reportedFinal) return;
      reportedFinal = true;
      if (usageAdapter && usage && typeof usage === 'object') {
        for (const pt of safePush(usageAdapter, { type: 'prompt_response', usage })) {
          try {
            const extra = usageAdapter.reasoningOf ? { reasoning: usageAdapter.reasoningOf(pt.id) } : undefined;
            o.onUsage?.(pt, usageAdapter.window(), extra);
          } catch { /* 展示出错不影响执行 */ }
        }
      }
      if (usageAdapter?.settle) {
        let settled: CachePoint[] = [];
        try {
          settled = await usageAdapter.settle();
        } catch { /* 用量只为展示 / 记账 */ }
        for (const pt of settled) {
          try {
            const reasoning = usageAdapter.reasoningOf?.(pt.id);
            if (reasoning && reasoning > 0) o.onUsage?.(pt, usageAdapter.window(), { reasoning });
            else o.onUsage?.(pt, usageAdapter.window());
          } catch { /* 展示出错不影响执行 */ }
        }
      }
    };
    try {
      const first = await Promise.race([done, ab.p, wdPromise]);
      if (typeof first === 'object' && first.t !== 'stuck') {
        if (first.t === 'err') {
          if (this.isAuthError(first.e)) throw new Error(proc.notLoggedInMsg);
          if (proc.unexpectedExit && !o.signal.aborted && first.e.message !== proc.notLoggedInMsg) {
            return { kind: 'crashed', error: first.e, toolCalls: tools.size };
          }
          throw first.e;
        }
        const usage = first.v.usage;
        await reportFinalUsage(usage);
        return {
          kind: 'done',
          result: {
            stopReason: String(first.v.stopReason ?? 'end_turn'),
            response: afterToolText.trim() ? afterToolText : allText,
            toolCalls: tools.size,
            ...(usage && typeof usage === 'object' ? { usage } : {}),
          },
          rejected: proc.rejections.get(sid) ?? [],
          finalText: afterToolText.trim() !== '',
        };
      }
      // 取消或卡死：都先发 cancel，再等 prompt 返回
      proc.notify('session/cancel', { sessionId: sid });
      if (this.flavor.cancelSettleMs) {
        const t = this.now();
        for (const [k, v] of this.cancelledAt) if (t - v > this.flavor.cancelSettleMs) this.cancelledAt.delete(k);
        this.cancelledAt.set(this.cancelKey(proc.account.id, sid), t);
      }
      const rejected = [...(proc.rejections.get(sid) ?? [])];
      // 拒绝后卡住的那种，CLI 那边本轮早已结束，cancel 基本等不来结果，少等一会
      const grace = delay(first !== 'abort' && first.reason === 'rejected' ? Math.min(this.cancelGraceMs, 3_000) : this.cancelGraceMs);
      try {
        if (first === 'abort') {
          const r = await Promise.race([done, grace.p]);
          if (r === 'timeout') {
            proc.draining = true;
            proc.deleteSession(sid);
          }
          await reportFinalUsage(r !== 'timeout' && r.t === 'done' ? r.v.usage : undefined);
          throw cancelled();
        }
        const second = await Promise.race([done, grace.p, ab.p]);
        if (second === 'abort') {
          proc.draining = true;
          proc.deleteSession(sid);
          await reportFinalUsage(undefined);
          throw cancelled();
        }
        if (second === 'timeout') {
          await reportFinalUsage(undefined);
          return { kind: 'stuck', returned: false, reason: first.reason, toolCalls: tools.size, rejected };
        }
        if (second.t === 'err') {
          // 有的 CLI 对 cancel 直接回错误：同样要收尾用量
          await reportFinalUsage(undefined);
          if (this.isAuthError(second.e)) throw new Error(proc.notLoggedInMsg);
          if (proc.unexpectedExit && !o.signal.aborted && second.e.message !== proc.notLoggedInMsg) {
            return { kind: 'crashed', error: second.e, toolCalls: tools.size };
          }
          throw second.e;
        }
        if (first.reason === 'rejected') {
          // cancel 之后本轮返回了：当作被拒中断的一轮，交给 run() 的续跑逻辑
          await reportFinalUsage(second.v.usage);
          return {
            kind: 'done',
            result: {
              stopReason: 'cancelled',
              response: afterToolText.trim() ? afterToolText : allText,
              toolCalls: tools.size,
            },
            rejected,
            finalText: afterToolText.trim() !== '',
          };
        }
        // cancel 发出去的同时本轮恰好正常完成：用这个结果，不再重发同一条 prompt
        const sr = second.v.stopReason;
        if (typeof sr === 'string' && sr && sr !== 'cancelled') {
          const usage = second.v.usage;
          await reportFinalUsage(usage);
          return {
            kind: 'done',
            result: {
              stopReason: sr,
              response: afterToolText.trim() ? afterToolText : allText,
              toolCalls: tools.size,
              ...(usage && typeof usage === 'object' ? { usage } : {}),
            },
            rejected,
            finalText: afterToolText.trim() !== '',
          };
        }
        await reportFinalUsage(second.v.usage);
        return { kind: 'stuck', returned: true, reason: first.reason, toolCalls: tools.size, rejected };
      } finally {
        grace.cancel();
      }
    } finally {
      clearWd();
      ab.off();
      proc.listeners.delete(sid);
      proc.rejections.delete(sid);
    }
  }

  /** 立即执行一次回收 */
  sweep(): void {
    const now = this.now();
    const heldIds = this.heldAccountIds ? this.heldAccountIds() : [this.activeAccountId()];
    for (const [key, bucket] of [...this.buckets]) {
      const held = heldIds.includes(bucket.accountId) && (this.cwdHolds.get(bucket.cwdKey) ?? 0) > 0;
      const primary = bucket.procs.find((p) => !p.dead && !p.draining);
      for (const proc of [...bucket.procs]) {
        if (proc.dead) continue;
        if (proc.draining) {
          if (proc.slots === 0) proc.shutdown(new Error('委派进程排空完成，已终止'));
          continue;
        }
        if (!proc.initialized) continue;
        // 先取空闲时间：下面发 session/close 会刷新 lastActivity
        const idle = now - proc.lastActivity;
        for (const [id, s] of [...proc.sessions]) {
          if (!s.busy && now - s.lastUsed > this.sessionIdleMs) {
            proc.deleteSession(id);
            proc.request('session/close', { sessionId: id }).catch(() => {});
          }
        }
        if (held || proc.busy || proc.slots > 0) continue;
        if (proc === primary) {
          if (idle > this.processIdleMs) proc.shutdown(new Error('空闲回收'));
        } else if (proc.sessions.size === 0 && proc.emptySince !== null && now - proc.emptySince > this.extraProcessIdleMs) {
          proc.shutdown(new Error('空闲回收'));
        }
      }
      this.maybeCleanBucket(key);
    }
  }

  private clearModelCache(accountId: string): void {
    this.modelCache.delete(accountId);
  }

  /** 启动中及已请求停止、尚未 close 的子进程也占用账号目录。 */
  hasAccountProcess(accountId: string): boolean {
    for (const bucket of this.buckets.values()) {
      if (bucket.accountId === accountId && bucket.procs.length) return true;
    }
    return false;
  }

  /** 只用于刷新额度，不能据此判定账号目录空闲。 */
  refreshablePids(accountId: string): number[] {
    const pids: number[] = [];
    for (const bucket of this.buckets.values()) {
      if (bucket.accountId !== accountId) continue;
      for (const p of bucket.procs) {
        if (!p.dead && !p.draining && p.initialized && p.pid && p.checkAccount()) pids.push(p.pid);
      }
    }
    return pids;
  }

  /** 某账号当前存活且已完成初始化的常驻进程 pid 列表 */
  livePids(accountId: string): number[] {
    const pids: number[] = [];
    for (const bucket of this.buckets.values()) {
      if (bucket.accountId !== accountId) continue;
      for (const p of bucket.procs) {
        if (!p.dead && p.initialized && p.pid) pids.push(p.pid);
      }
    }
    return pids;
  }

  /** 查询指定会话所在常驻进程的 PID、活跃会话数与是否独占该进程（不含本会话外的其他活跃会话） */
  processFor(sessionId: string, accountId?: string): { pid: number; activeSessions: number; exclusive: boolean; browserCaller?: string } | null {
    if (!sessionId) return null;
    for (const bucket of this.buckets.values()) {
      if (accountId !== undefined && bucket.accountId !== accountId) continue;
      for (const proc of bucket.procs) {
        if (proc.dead || !proc.sessions.has(sessionId)) continue;
        if (!proc.pid) return null;
        let totalBusy = 0;
        let otherBusy = 0;
        for (const [id, s] of proc.sessions) {
          if (!s.busy) continue;
          totalBusy++;
          if (id !== sessionId) otherBusy++;
        }
        const thisBusy = proc.sessions.get(sessionId)?.busy ? 1 : 0;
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

  /** 正在执行的委派任务数（含排队中）；传 accountId 时只统计该账号，不传统计全部 */
  runningCount(accountId?: string): number {
    let n = 0;
    for (const bucket of this.buckets.values()) {
      if (accountId !== undefined && bucket.accountId !== accountId) continue;
      n += bucket.waiters.length;
      for (const p of bucket.procs) {
        if (!p.dead) n += p.slots;
      }
    }
    return n;
  }

  /** CLI 更新完成后：递增代际、清空模型缓存、立即回收空闲进程，执行中进程标为排空（不再复用，结束后自动退出） */
  retireAll(): void {
    if (this.disposed) return;
    this.generation++;
    this.modelCache.clear();
    const err = new Error('CLI 已更新，回收旧版委派进程');
    for (const bucket of [...this.buckets.values()]) {
      for (const p of [...bucket.procs]) {
        if (p.dead) continue;
        if (p.busy || p.slots > 0) p.draining = true;
        else p.shutdown(err);
      }
    }
  }

  /** 回收全部常驻进程；force=false 且仍有执行中任务时不动并返回 { stopped: false, running } */
  stopAll(force = false): { stopped: boolean; running: number } {
    const running = this.runningCount();
    if (!force && running > 0) return { stopped: false, running };
    this.generation++;
    this.modelCache.clear();
    const err = new Error(force ? '委派进程已强制重启' : '委派进程已重启');
    for (const [key, bucket] of [...this.buckets]) {
      for (const w of bucket.waiters.splice(0)) {
        w.signal.removeEventListener('abort', w.onAbort);
        w.reject(err);
      }
      for (const p of [...bucket.procs]) {
        if (!p.dead) p.shutdown(err);
      }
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
        for (const p of bucket.procs) {
          if (!p.dead && (p.busy || p.slots > 0)) return false;
        }
      }
      targets.push(bucket);
    }
    const err = new Error('账号已移除');
    for (const bucket of targets) {
      if (force && bucket.waiters.length > 0) {
        const ws = bucket.waiters.splice(0);
        for (const w of ws) w.reject(err);
      }
      for (const p of [...bucket.procs]) {
        if (!p.dead) p.shutdown(err);
      }
    }
    this.clearModelCache(accountId);
    return true;
  }

  /** 旧文本待命对象退场时，只让它原来的进程复核身份并排空。 */
  retireStaleGeneration(accountId: string, generation: number): void {
    for (const bucket of this.buckets.values()) {
      if (bucket.accountId !== accountId) continue;
      for (const p of bucket.procs) {
        if (!p.dead && p.account.generation === generation) p.checkAccount();
      }
    }
  }

  /** 重新登录后：丢弃该账号空闲进程、忙进程标记 draining、清空模型缓存 */
  resetAccount(accountId: string): void {
    if (this.disposed) return;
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

  /** 在持有进程上 await session/close，再从 proc.sessions 删除（供 compact 等需要释放会话锁的场景） */
  private async closeSessionOnProc(proc: AcpProc, sessionId: string, signal?: AbortSignal): Promise<void> {
    if (!proc.dead && proc.sessions.has(sessionId)) {
      try {
        await proc.request('session/close', { sessionId }, this.requestTimeoutMs, signal);
      } catch (e) {
        if (signal?.aborted) throw cancelled();
        // 即使 CLI 不支持或关闭报错，仍从缓存删除，避免残留脏会话
      } finally {
        proc.deleteSession(sessionId);
      }
    } else {
      proc.deleteSession(sessionId);
    }
  }

  /** 对空闲会话执行宿主按需压缩：找到或加载会话，标 busy 防止并发，调 flavor.compactSession，结束恢复空闲 */
  async compact(o: AcpCompactOptions): Promise<BackendCompactResult> {
    const compactSession = this.flavor.compactSession;
    if (!compactSession) return { ok: false, detail: `${this.flavor.label} 不支持宿主压缩` };
    if (o.signal.aborted) throw cancelled();
    let account: AcpAccountRef;
    try { account = this.pinAccount(o.account ?? DEFAULT_ACP_ACCOUNT); }
    catch { return { ok: false, detail: '账号已失效' }; }

    // 若会话已在某个存活进程里，沿用它的 variant；若正忙则直接拒绝
    let variant = '';
    for (const bucket of this.buckets.values()) {
      if (bucket.accountId !== account.id) continue;
      const owner = bucket.procs.find((p) => !p.dead && p.sessions.has(o.sessionId));
      if (owner) {
        if (owner.sessions.get(o.sessionId)!.busy) {
          return { ok: false, detail: '会话正在执行中' };
        }
        variant = owner.variant;
        break;
      }
    }

    let lease: Lease;
    try {
      lease = await this.acquireSlot(o.binPath, o.cwd, account, o.signal, o.sessionId, variant);
    } catch (e) {
      if (o.signal.aborted || (e instanceof Error && e.message === '已取消')) throw cancelled();
      return { ok: false, detail: errMsg(e) };
    }

    const proc = lease.proc;
    let markedBusy = false;
    const unsubs: Array<() => void> = [];
    const cleanupSubs = () => {
      for (const off of unsubs.splice(0)) off();
    };
    try {
      const existing = proc.sessions.get(o.sessionId);
      if (existing) {
        if (existing.busy) return { ok: false, detail: '会话正在执行中' };
        existing.busy = true;
        markedBusy = true;
      } else {
        try {
          await this.loadSession(proc, o.sessionId, o.binPath, { cwd: o.cwd, signal: o.signal });
        } catch (e) {
          if (o.signal.aborted || (e instanceof Error && e.message === '已取消')) throw cancelled();
          return { ok: false, detail: errMsg(e) };
        }
        markedBusy = true;
      }

      await this.waitCancelSettle(this.cancelKey(account.id, o.sessionId), o.signal);
      if (!proc.checkAccount()) return { ok: false, detail: '账号已失效' };

      let closed = false;
      let savedLastTokens = proc.sessions.get(o.sessionId)?.lastContextTokens;
      const ctx: AcpCompactContext = {
        sessionId: o.sessionId,
        account,
        variant: proc.variant,
        cwd: o.cwd,
        instructions: o.instructions,
        signal: o.signal,
        request: (method, params, opts) => {
          if (closed) return Promise.reject(new Error('会话已关闭'));
          return proc.request(method, params, opts?.timeoutMs, o.signal);
        },
        onSessionUpdate: (fn) => {
          if (closed) return () => {};
          const off = proc.subscribeUpdate(o.sessionId, fn);
          unsubs.push(off);
          return () => {
            off();
            const i = unsubs.indexOf(off);
            if (i >= 0) unsubs.splice(i, 1);
          };
        },
        lastContextTokens: () => {
          const cur = proc.sessions.get(o.sessionId)?.lastContextTokens;
          if (cur !== undefined) savedLastTokens = cur;
          return cur ?? savedLastTokens;
        },
        closeSession: async () => {
          if (closed) return;
          savedLastTokens = proc.sessions.get(o.sessionId)?.lastContextTokens ?? savedLastTokens;
          closed = true;
          cleanupSubs();
          await this.closeSessionOnProc(proc, o.sessionId, o.signal);
        },
        spawnSpecFor: (extraArgs) => {
          if (o.signal.aborted) throw cancelled();
          if (!proc.checkAccount()) throw new Error('账号已失效');
          const baseArgs = this.flavor.spawnArgs(account, proc.variant);
          const args = extraArgs?.length ? [...baseArgs, ...extraArgs] : baseArgs;
          const spec = this.flavor.spawnCommand ? this.flavor.spawnCommand(o.binPath, args) : spawnSpec(o.binPath, args);
          const env = acpChildEnv(this.flavor, account, proc.variant);
          return { command: spec.command, args: spec.args, env, verbatim: spec.verbatim };
        },
        onUpdate: o.onUpdate
          ? (u) => {
              try {
                o.onUpdate!(u);
              } catch { /* 展示出错不影响压缩 */ }
            }
          : undefined,
        onUsage: o.onUsage
          ? (pt, win) => {
              try {
                o.onUsage!(pt, win);
              } catch { /* 用量回调出错不影响压缩 */ }
            }
          : undefined,
        onWarn: o.onWarn
          ? (msg) => {
              try {
                o.onWarn!(msg);
              } catch { /* 告警出错不影响压缩 */ }
            }
          : undefined,
      };

      const ab = abortPromise(o.signal);
      try {
        const res = await Promise.race([
          compactSession(ctx).then((r) => ({ t: 'ok' as const, r })),
          ab.p,
        ]);
        if (res === 'abort') throw cancelled();
        return res.r;
      } catch (e) {
        if (o.signal.aborted || (e instanceof Error && e.message === '已取消')) throw cancelled();
        return { ok: false, detail: errMsg(e) };
      } finally {
        ab.off();
      }
    } finally {
      cleanupSubs();
      if (markedBusy) {
        const s = proc.sessions.get(o.sessionId);
        if (s) {
          s.busy = false;
          s.lastUsed = this.now();
        }
      }
      proc.lastActivity = this.now();
      lease.release();
    }
  }

  /** 会话迁移到目标账号后，让目标账号进程池里该会话的内存缓存失效，并通知 flavor 清理缓存 */
  forgetSession(accountId: string, sessionId: string): void {
    if (!sessionId) return;
    for (const bucket of this.buckets.values()) {
      if (bucket.accountId !== accountId) continue;
      for (const proc of bucket.procs) {
        if (proc.dead || !proc.sessions.has(sessionId)) continue;
        if (!proc.sessions.get(sessionId)!.busy) {
          proc.deleteSession(sessionId);
          proc.request('session/close', { sessionId }).catch(() => {});
        }
      }
    }
    this.flavor.onForgetSession?.(accountId, sessionId);
  }

  /** 杀掉所有进程、清定时器 */
  dispose(sync = false): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    this.modelCache.clear();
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

  stats(): { processes: number; sessions: number; busy: number } {
    let processes = 0;
    let sessions = 0;
    let busy = 0;
    for (const bucket of this.buckets.values()) {
      processes += bucket.procs.length;
      for (const p of bucket.procs) {
        sessions += p.sessions.size;
        for (const s of p.sessions.values()) if (s.busy) busy++;
      }
    }
    return { processes, sessions, busy };
  }
}

export interface AcpBackendOptions {
  flavor: AcpFlavor;
  pool: AcpPool;
  /** 测试用：固定可执行文件路径（null = 不可用）；不传则每次按需调用 resolve / flavor.resolveBin */
  binPath?: string | null;
  resolve?: () => string | null;
  /** 多账号来源；不传则始终使用默认账号 */
  accounts?: AcpAccountSource;
}

export class AcpBackend implements DelegateBackend {
  readonly id: string;
  readonly label: string;
  readonly compact?: (o: BackendCompactOptions) => Promise<BackendCompactResult>;
  protected readonly flavor: AcpFlavor;
  protected readonly pool: AcpPool;
  private readonly fixedPath: string | null | undefined;
  private readonly resolveFn: () => string | null;
  private readonly accounts?: AcpAccountSource;

  constructor(opts: AcpBackendOptions) {
    this.flavor = opts.flavor;
    this.id = opts.flavor.id;
    this.label = opts.flavor.label;
    this.pool = opts.pool;
    this.fixedPath = opts.binPath;
    this.resolveFn = opts.resolve ?? opts.flavor.resolveBin ?? (() => null);
    this.accounts = opts.accounts;
    if (opts.flavor.compactSession) {
      this.compact = (o) => this.compactImpl(o);
    }
  }

  private async compactImpl(o: BackendCompactOptions): Promise<BackendCompactResult> {
    const binPath = this.getPath();
    if (!binPath) return { ok: false, detail: this.cliMissingMessage() };
    let account: AcpAccountRef;
    try {
      account = this.resolveAccount(o.accountId);
    } catch (e) {
      return { ok: false, detail: errMsg(e) };
    }
    return this.pool.compact({ ...o, binPath, account });
  }

  protected getPath(): string | null {
    if (this.fixedPath !== undefined) return this.fixedPath;
    return this.resolveFn();
  }

  protected noAccountMessage(): string {
    return this.flavor.noAccountMessage ?? `没有 ${this.label} 账号：请在左下角账号菜单「管理账号」里登录`;
  }

  protected cliMissingMessage(): string {
    return this.flavor.cliMissingMessage ?? `没有安装 ${this.label} CLI`;
  }

  private resolveAccount(accountId?: string): AcpAccountRef {
    if (accountId !== undefined) {
      if (this.accounts) {
        const acc = this.accounts.accountFor(accountId);
        if (!acc || acc.id !== accountId) throw new Error('创建这个委派会话的账号已移除，请新建委派');
        return acc;
      }
      if (accountId === DEFAULT_ID) return DEFAULT_ACP_ACCOUNT;
      throw new Error('创建这个委派会话的账号已移除，请新建委派');
    }
    if (!this.accounts) return DEFAULT_ACP_ACCOUNT;
    const acc = this.accounts.activeAccount();
    if (!acc) throw new Error(this.noAccountMessage());
    return acc;
  }

  /** 新会话的账号：委派路线里选的（不存在报错）> 当前账号 */
  private routeAccount(routeAccountId?: string): AcpAccountRef {
    if (routeAccountId === undefined) return this.resolveAccount();
    if (!this.accounts) {
      if (routeAccountId === DEFAULT_ID) return DEFAULT_ACP_ACCOUNT;
      throw new Error('子代理账号不存在，请在子代理设置里重新选择');
    }
    const acc = this.accounts.accountFor(routeAccountId);
    if (!acc || acc.id !== routeAccountId) throw new Error('子代理账号不存在，请在子代理设置里重新选择');
    return acc;
  }

  availability(): SubagentAvailability {
    if (this.getPath() === null) {
      return { ok: false, reason: this.flavor.cliUnavailableReason ?? `未安装 ${this.label} CLI` };
    }
    if (this.accounts && !this.accounts.activeAccount()) {
      return { ok: false, reason: this.noAccountMessage() };
    }
    if (this.accounts?.isLoggedIn?.() === false) {
      return { ok: false, reason: this.flavor.notLoggedInReason ?? `${this.label} 账号未登录` };
    }
    return { ok: true };
  }

  accountAvailability(accountId: string): SubagentAvailability {
    if (this.getPath() === null) {
      return { ok: false, reason: this.flavor.cliUnavailableReason ?? `未安装 ${this.label} CLI` };
    }
    if (!this.accounts) {
      return accountId === DEFAULT_ID
        ? { ok: true }
        : { ok: false, reason: this.flavor.accountNotFoundReason ?? `${this.label} 账号不存在` };
    }
    if (!this.accounts.accountFor(accountId)) {
      return { ok: false, reason: this.flavor.accountRemovedReason ?? `${this.label} 账号已移除` };
    }
    if (this.accounts.isAccountLoggedIn?.(accountId) === false) {
      return { ok: false, reason: this.flavor.notLoggedInReason ?? `${this.label} 账号未登录` };
    }
    return { ok: true };
  }

  available(): boolean {
    return this.availability().ok;
  }

  async models(o: { cwd: string; refresh?: boolean; accountId?: string }): Promise<DelegateModelList> {
    const binPath = this.getPath();
    if (!binPath) throw new Error(this.cliMissingMessage());
    return this.pool.models({ binPath, cwd: o.cwd, refresh: o.refresh, account: this.routeAccount(o.accountId) });
  }

  cachedModels(accountId?: string): DelegateModelList | null {
    const binPath = this.getPath();
    if (!binPath) return null;
    try {
      const account = this.routeAccount(accountId);
      return this.pool.cachedModels(binPath, account.id);
    } catch {
      return null;
    }
  }

  async run(o: BackendRunOptions): Promise<BackendResult> {
    const binPath = this.getPath();
    if (!binPath) throw new Error(this.cliMissingMessage());
    const account = o.accountId !== undefined ? this.resolveAccount(o.accountId) : this.routeAccount(o.routeAccountId);
    return this.pool.run({ ...o, binPath, account });
  }

  prewarm(cwd: string, accountId?: string): void {
    const binPath = this.getPath();
    if (!binPath) return;
    let account: AcpAccountRef;
    try {
      account = this.routeAccount(accountId);
    } catch {
      return;
    }
    this.pool.prewarm(binPath, cwd, account);
  }

  hold(cwd: string): () => void {
    const binPath = this.getPath();
    if (!binPath) return () => {};
    return this.pool.hold(binPath, cwd);
  }

  forgetSession(accountId: string, sessionId: string): void {
    this.pool.forgetSession(accountId, sessionId);
  }

  processFor(sessionId: string, accountId?: string): { pid: number; activeSessions: number; exclusive: boolean; browserCaller?: string } | null {
    return this.pool.processFor(sessionId, accountId);
  }
}
