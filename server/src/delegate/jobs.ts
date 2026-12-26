// 委派任务（delegate 系列工具）的状态机：每个 Claude 会话一个 DelegateJobs，由 Manager 持有，
// 比 runner / CLI 进程活得久（CLI 重启后后台任务照常运行，结束时仍能通知）。
// 任务按自有 conversationId（dlg_...，兼容旧会话 id）计；toolUseId 是界面上对应的那次 delegate 调用，所有进度事件都挂在它下面。
import { beginSpan } from '../observability/host.js';
import path from 'node:path';
import {
  type CachePoint,
  cosyeeUsageEvent,
  type AccountFamily,
  type DelegateAccountGroup,
  type DelegateBackendId,
  delegateCompactEvent,
  type DelegateCompactPhase,
  type DelegateJobInfo,
  type DelegateNotification,
  type DelegateSendMode,
  delegateRouteOf,
  EFFORTS,
  familyForBackend,
  familyForGroup,
  isDelegateAccountGroup,
  isDelegateBackendId,
  isDelegateEffort,
  type LedgerAccountKind,
  type LedgerBackend,
  type OrphanProcess,
  type SubagentRoute,
} from '@cosyee/shared';
import { collectDescendants, listProcesses, type ProcessInfo } from '../cli/process.js';
import type { Monitor } from '../evolve/monitor.js';
import { currentEvolveWrapper } from '../evolve/skill.js';
import { isLedgerBackend, recordDelegateUsage } from '../ledger/collect/delegate.js';
import type { Json } from '../transcript.js';
import {
  agentSystemPrompt,
  allowedInPlanMode,
  type DelegateAgent,
  isReadOnlyAgent,
} from './agents.js';
import { type BackendCompactResult, type BackendDefaults, BackendError, type BackendResult, type BackendRunOptions, type DelegateBackend } from './backend.js';
import { COMPACT_HANDOFF_PROMPT, compactResumePrompt, delegateCompactTokens } from '../engine/shared/compact.js';
import { type GitRunner, taskContext } from './context.js';
import {
  classifyFailure,
  MAX_SAME_ACCOUNT_RETRIES,
  RATE_LIMIT_MAX_WAIT_MS,
  TRANSIENT_RETRY_DELAYS_MS,
} from './failure.js';
import { agentParamsEvent, delegateRouteEvent, delegateWarnEvent, type RunFn } from './mcp.js';
import { type MigrateOptions, type MigrateResult, migrateSession } from './migrate/index.js';
import { AcpProgress, delegateToolId } from './progress.js';
import { accountLimiterKey, delegateLimiter, remoteLimiterKey, type AcquiredSlot, type ReleaseSlot, type WorkspaceLimiter } from './limiter.js';
import { delegateQuota, type QuotaMemory, routePool } from './quota.js';
import { type DelegateIdRecord, type DelegateIndexEntry, extractTranscriptSummary, type PersistedJob, type PersistedJobs } from './record.js';
import type { DelegateCommit } from './store.js';
import { isErrorReply } from './replyCheck.js';
import { accountCandidates, groupLabel, modelForAccount, type RouteDeps } from './routes.js';
import { scheduler } from '../scheduler/index.js';
import { mcpServersFor, readMainMcpServers, type SyncedMcp } from './mcpSync.js';
import { injectSkills } from './skillInject.js';
import {
  browserCallerOf,
  registerBrowserCaller,
  isBrowserCallerRegistration,
  releaseBrowserCaller,
  releaseBrowserCallerId,
  sessionCallerOf,
  unregisterBrowserCaller,
} from '../browser/caller.js';
import { readGlobalInjection } from '../hello/global.js';
import { delegatePromptEvent } from '../systemPrompt/delegate.js';
import { evolveConfig, execIssueText, systemNotesText } from './texts.js';
import {
  COMPACT_INSTRUCTIONS,
  contextTokensOf,
  continuationPrompt,
  DLG_RE,
  errMsg,
  extractTotalTokens,
  FG_RESTART_PAUSE_TEXT,
  FILE_CHANGE_KINDS,
  formatHandback,
  formatProgressText,
  handbackFooter,
  MAX_JOBS,
  QUEUED_NOTE_ACCOUNT,
  QUEUED_NOTE_REMOTE,
  RESTART_ERROR,
  RESTART_RESUME_PROMPT,
  RESTART_SKILL_ERROR,
  routeText,
  type RunStats,
  splitSum,
  staleBody,
  type StaleInfo,
  staleSummary,
  STEER_PREFIX,
  TAIL_MAX,
  toolError,
  toolText,
  TRUNCATED,
  TURN_TEXT_MAX,
  type UsagePoint,
} from './format.js';
import { isRunInBackgroundInput, toolErrorFromUpdate, toolNameFromUpdate, toolSummaryFromUpdate } from './toolSummary.js';
import { DelegateNotifications } from './notifications.js';
import { DelegatePersistence, toPersistedJob } from './persistence.js';
import { placeholderAgent, resolveRecordedAgent, resolveSkills, type SkillOptions } from './agentResolution.js';
import {
  type DelegateCtx, type DelegateLongRunInfo, type DelegateRouteChoice, type DelegateWarnKind,
  type Gen, isActiveState, type Job, type Outcome, type QItem, type StopBy, type WaitResult,
} from './jobTypes.js';
import { DelegateTools } from './tools.js';

export type { DelegateChainInfo, DelegateCtx, DelegateLongRunInfo, DelegateRouteChoice, DelegateWarnKind } from './jobTypes.js';

type AccountKey = import('../accounts/database.js').AccountKey;
type AccountUseLease = import('../accounts/account-purge.js').AccountUseLease;
interface HeldSlot extends AcquiredSlot {
  account?: AccountKey;
  use?: AccountUseLease;
  target?: { account: AccountKey; use: AccountUseLease };
  activate?: () => void;
}

export interface DelegateJobsOptions extends SkillOptions {
  useAccount?: (key: AccountKey) => AccountUseLease | null;
  /** 测试用：覆盖 backend.run */
  run?: RunFn;
  /** 测试用：覆盖 taskContext 的 git 调用 */
  git?: GitRunner;
  /** 后端进度翻译成的子代理事件，交给 runner 推给前端 */
  onEvents?: (evs: Json[]) => void;
  /** 任务列表变化（状态 / 排队数立即发，尾部输出按 tailThrottleMs 节流），给完整快照 */
  onChange?: (jobs: DelegateJobInfo[]) => void;
  /** 后台任务结束（done/error），或被用户停止时调用；模型主动停止、abortAll、前台任务不调用 */
  onFinish?: (n: DelegateNotification, opts?: { fromRestart?: boolean }) => void;
  /** 后台任务超过 token / 时间阈值时的进度提醒（每次运行每档一次，不打断任务）；text 直接注入主会话 */
  onProgress?: (n: DelegateProgressNotice) => void;
  /** 单次运行累计 token（输入 + 缓存读写 + 输出）超过它时提醒，默认 500_000 */
  warnTokens?: number;
  /** 单次运行时长（不含排队等名额）超过它时提醒，默认 10 分钟 */
  warnAfterMs?: number;
  /** 内存里没有的结果从这里读（只读得到本会话和分支来源的）；结果由 persist.save 写入 */
  results?: { readResult(id: string): Promise<string | null> };
  /** conversation_id -> 后端会话映射的落盘（服务重启后仍能续聊）；不传只存内存 */
  ids?: { saveId(id: string, rec: DelegateIdRecord): Promise<void>; readId(id: string): Promise<DelegateIdRecord | null> };
  /** 会话任务表与未送达通知的落盘（服务重启恢复），commit 与快照同一事务；upsertIndex 写不淘汰的会话级索引 */
  persist?: {
    save(data: PersistedJobs, commit: DelegateCommit): Promise<void>;
    load(): PersistedJobs | null;
    upsertIndex?(entries: DelegateIndexEntry[]): Promise<void>;
  };
  /** 读某委派的过程记录（jsonl），迁移失败兜底时提取已完成工作摘要 */
  readRecord?: (toolUseId: string) => Promise<Json[] | null>;
  /** 服务重启恢复 running 任务时，按持久化信息构造执行上下文；返回 null 则退回标 error */
  resolveResumeCtx?: (job: PersistedJob) => Promise<DelegateCtx | null> | DelegateCtx | null;
  /** 查询跨机信箱里是否有未出结果的发起方任务（有则重启后以 attach 模式恢复为运行中） */
  getPendingRemoteTask?: (conversationId: string) => { peer: string; sessionId: string | null } | null;
  /** 路线依赖（账号列表、默认账号等）；优先级低于 ctx.routeDeps，高于进程默认 */
  routeDeps?: RouteDeps;
  /** 跨账号会话迁移实现（默认 migrateSession，测试可注入） */
  migrate?: (backend: DelegateBackendId, opts: MigrateOptions) => Promise<MigrateResult>;
  /** 停用保留登录态，不能从候选列表或登录检查反推。 */
  isAccountDisabled?: (family: AccountFamily, id: string) => boolean;
  /** transient / rate_limit 同账号重试退避序列（默认 [5000, 20000, 60000]，测试可注入缩短） */
  retryDelaysMs?: readonly number[];
  /** rate_limit 带 resetsAt 时最多原地等待多久（默认 2 分钟，超过按 quota 换账号） */
  rateLimitMaxWaitMs?: number;
  now?: () => number;
  /** 单次运行的最长时间，默认 2 小时，超过按 error '超时' 终止 */
  maxJobMs?: number;
  tailThrottleMs?: number;
  /** steer 遇到进行中工具调用时的最长等待时间，默认 30s */
  steerWaitMs?: number;
  /** 非状态变更的落盘防抖间隔，默认 200ms */
  persistDebounceMs?: number;
  /** 父会话 id（供账本记录委派归属会话；跨机协同用于填 origin.sessionId） */
  sessionId?: string;
  /** 查询父会话标题（跨机协同委派给远端机器时填入 origin.title） */
  titleOf?: (sessionId: string) => string;
  /** 查询指定后端账号的计费类型（账本用；不传默认 'subscription'） */
  accountKind?: (backend: LedgerBackend, accountId: string) => LedgerAccountKind;
  /** Kiro 账号完成一轮委派后触发余额节流查询（账本用） */
  onKiroTurnEnd?: (accountId: string) => void;
  /** 额度用完的记忆（失败时记、跑完时清；默认进程内共用的 delegateQuota，测试可注入） */
  quota?: QuotaMemory;
  /** 工作区并发上限（默认进程内共用的 delegateLimiter：所有会话合计，同一工作区最多同时 12 个） */
  limiter?: WorkspaceLimiter;
  /** 续跑时最多等上一次运行收尾多久（后端不理会取消、一直不返回时不能把续跑也卡住），默认 30s */
  prevRunWaitMs?: number;
  /** 运行监控：记录每次子代理工具调用与委派任务结束 */
  monitor?: Monitor;
  /** 自我优化是否开启（每次启动子代理时读取）：开启且包装脚本已生成时，子代理系统提示末尾追加「问题上报」段 */
  evolveEnabled?: () => boolean;
  /** 当前上下文占用超阈值（long_context）或单次运行过久（long_job）时的上报回调（每代每类一次） */
  onLongRun?: (info: DelegateLongRunInfo, agent: string) => void;
  /** 每代运行结束（自然结束、出错，或被模型 / 超时 / 调用取消停止）后回调一次，供自我优化检查交付质量；用户停止与服务端关闭不回调 */
  onJobResult?: (info: DelegateJobResultInfo, agent: string) => void;
  /** 单次请求上下文占用超过它时上报 long_context，默认取 config.json monitor.longContextTokens */
  longContextTokens?: number;
  /** 单次运行时长（不含排队）超过它时上报 long_job，默认取 config.json monitor.longJobMs */
  longJobMs?: number;
  /** 运行这么久仍没有工具调用和任何输出时上报 silent，默认取 config.json monitor.silentJobMs */
  silentJobMs?: number;
  /** 任务结束 10 秒后仍存活的孤儿进程上报回调（不自动杀进程） */
  onOrphans?: (o: OrphanProcess, agent: string) => void;
  /** 孤儿进程二次快照延迟（毫秒），默认 10s（测试可注入缩短） */
  orphanCheckDelayMs?: number;
  /** 测试用：替换系统进程快照查询 */
  listProcesses?: () => Promise<ProcessInfo[]>;
  /** 测试用：替换按 pid 查子孙进程 */
  listDescendants?: (pid: number) => Promise<ProcessInfo[]>;
}

/** 委派任务一代运行结束时的结果（onJobResult 用） */
export interface DelegateJobResultInfo {
  sessionId: string;
  jobId: string;
  /** 任务自有 id（定位点用） */
  conversationId?: string;
  backend: string;
  state: 'done' | 'error' | 'stopped';
  stopBy?: string;
  error?: string;
  /** 本次运行改动的文件 */
  files: string[];
  /** 子代理的回答（出错时为已有的部分输出） */
  response: string;
  cwd: string;
  /** 计划模式下也允许运行的内置子代理（只读类型与 verify）：不应改文件 */
  readOnly: boolean;
  /** 本任务累计工具调用次数（sys.empty_job 用） */
  toolCalls: number;
  at: number;
}

/** 运行中委派的进度提醒。不落盘、不需要 ack：送不到就丢弃（任务结束时另有完成通知） */
export interface DelegateProgressNotice {
  conversationId: string;
  toolUseId: string;
  description: string;
  kind: DelegateWarnKind;
  /** 最近一次请求的上下文占用；后端不报 token 时缺省 */
  contextTokens?: number;
  elapsedMs: number;
  /** 给主代理看的完整文本 */
  text: string;
}

export interface PendingNotification {
  n: DelegateNotification;
  /** true = 从持久化快照恢复（含服务重启中断 / 续跑通知） */
  fromRestart: boolean;
}

export interface DrainDelegatesReport {
  paused: string[];
  finished: string[];
  forced: string[];
}

/** 后端上报的路径统一成一种写法再去重：去掉 file:// 与 Windows 盘符前多出的 "/"（/F:/x），相对路径按 cwd 解析，分隔符统一为 / */
export function normFilePath(raw: string, cwd: string): string {
  let p = raw.startsWith('file://') ? decodeURIComponent(raw.slice('file://'.length)) : raw;
  if (process.platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1);
  p = path.isAbsolute(p) ? path.normalize(p) : path.resolve(cwd, p);
  return p.replace(/\\/g, '/');
}

/** 子代理按 hello 写入规范在报告末尾写的固定标题（formatHandback 会把正文缩进两格） */
const HELLO_MISMATCH_RE = /^[ \t]*## 知识库不符/m;
export const HELLO_MISMATCH_NOTE = '[知识库不符] 子代理报告项目知识记录与代码不符：先读代码核实，再更新 docs/hello';

/** 结果里有「## 知识库不符」标题时返回给主会话的提醒，否则空串；只在返回时追加，存档原文不改 */
export function helloMismatchNote(text: string): string {
  return HELLO_MISMATCH_RE.test(text) ? `\n\n${HELLO_MISMATCH_NOTE}` : '';
}

/**
 * 新会话传给后端的模型 / 强度：Claude 后端依次看类型路线 > 智能体定义 > 默认路线 > 主会话；其它后端看类型路线 > 默认路线，
 * 智能体定义的强度另作兜底。accountDefault（回退到账号默认模型）时不传模型，强度照旧
 */
function runDefaults(
  agent: DelegateAgent,
  backendId: string,
  defaults: BackendDefaults | null | undefined,
  accountDefault: boolean,
): { resolvedDefaults: BackendDefaults | undefined; fallbackEffort: BackendRunOptions['effort'] } {
  const ov = defaults?.agents?.[agent.name];
  let model: string | null;
  let effort: BackendDefaults['effort'];
  let fallbackEffort: BackendRunOptions['effort'];
  if (backendId === 'claude') {
    const fmModel = agent.model === 'inherit' ? (defaults?.parentModel ?? null) : (agent.model ?? null);
    const agentEffort = isDelegateEffort(agent.effort) ? agent.effort : null;
    const parentRaw = defaults?.parentEffort;
    const parentEffort = isDelegateEffort(parentRaw) && EFFORTS.some((e) => e.id === parentRaw) ? parentRaw : null;
    model = ov?.model ?? fmModel ?? defaults?.model ?? defaults?.parentModel ?? null;
    effort = ov?.effort ?? agentEffort ?? defaults?.effort ?? parentEffort ?? null;
  } else {
    const agentEffort = isDelegateEffort(agent.effort) ? agent.effort : null;
    model = ov?.model ?? defaults?.model ?? null;
    effort = ov?.effort ?? defaults?.effort ?? null;
    if (agentEffort) fallbackEffort = agentEffort;
  }
  if (accountDefault) model = null;
  return { resolvedDefaults: model || effort ? { model, effort } : undefined, fallbackEffort };
}

/** 委派回退：配置的路线没能开始（失败原因、原来实际用的后端 / 账号 / 模型），换了默认重跑；chain = 换了路线链里的下一个账号类型 */
interface DelegateFallback {
  reason: string;
  from: { backend: string; accountId: string; model: string | null };
  /** default = 改走默认路线；accountDefault = 同账号改用账号默认模型 */
  to: 'default' | 'accountDefault' | 'chain';
  /** true = 原路线一开始就判为不可用、没去跑（未登录 / 额度用完等）；否则是跑了没能开始 */
  skipped?: boolean;
}

function newGen(jobId = '', backendId = '', prompt = ''): Gen {
  let resolve!: (o: Outcome) => void;
  const done = new Promise<Outcome>((r) => (resolve = r));
  return {
    done,
    resolve,
    jobId,
    jobRecorded: false,
    retries: 0,
    backendId,
    hadCancelledOrBackgrounded: false,
    activeRunner: null,
    activeBackendSessionId: '',
    activeAccountId: '',
    activePid: null,
    prompt,
    longRunReported: new Set(),
  };
}

/** 内置的只读智能体（Explore / Plan）；同名磁盘定义视为可写 */
const isReadOnly = isReadOnlyAgent;

export class DelegateJobs {
  private readonly tools: DelegateTools;
  private readonly jobs: Job[] = [];
  private readonly notifications: DelegateNotifications;
  private readonly persistence: DelegatePersistence;
  /** forget() 之后：晚到的后端回调不再发事件 / 写磁盘（免得把删掉的会话目录又建出来） */
  private disposed = false;
  /** 服务正在关闭：此后任何 gen 以错误 / 退出 / 取消收尾都按 silent abort 处理，保留内存与磁盘上的 running 状态 */
  private closing = false;
  /** 服务即将重启，正在排空委派任务 */
  private draining = false;
  /** 当前进行中的排空状态 */
  private drainState: {
    report: DrainDelegatesReport;
    watched: Set<Job>;
    promise: Promise<DrainDelegatesReport>;
    resolve: (r: DrainDelegatesReport) => void;
    timer: ReturnType<typeof setTimeout> | null;
    settled: boolean;
  } | null = null;
  /** 排空期间挂起等待工作区名额的唤醒回调 */
  private readonly drainHoldWaiters = new Set<() => void>();
  /** 已以 silent abort 方式收尾过的 gen，避免重复调用 stopJob */
  private readonly silentAborted = new WeakSet<Gen>();
  private readonly now: () => number;
  private readonly maxJobMs: number;
  private readonly warnTokens: number;
  private readonly warnAfterMs: number;
  private readonly longContextTokens: number;
  private readonly longJobMs: number;
  private readonly silentJobMs: number;
  private readonly tailThrottleMs: number;
  private readonly steerWaitMs: number;
  private readonly prevRunWaitMs: number;
  private readonly orphanCheckDelayMs: number;
  private readonly limiter: WorkspaceLimiter;
  private readonly retryDelaysMs: readonly number[];
  private readonly rateLimitMaxWaitMs: number;
  private readonly migrateFn: (backend: DelegateBackendId, opts: MigrateOptions) => Promise<MigrateResult>;
  /** 任务当前占着的并发名额（随运行中换号转移）：被停止后后端迟迟不返回时，过一会儿由 stopJob 代为归还 */
  private readonly heldSlots = new WeakMap<Job, HeldSlot>();
  /** 等待二次快照的孤儿检测定时器（abortAll / forget 时清理） */
  private readonly orphanTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(private readonly o: DelegateJobsOptions = {}) {
    this.now = o.now ?? Date.now;
    const cfg = evolveConfig();
    const limits = cfg.delegate;
    this.maxJobMs = o.maxJobMs ?? limits.maxJobMs;
    this.warnTokens = o.warnTokens ?? limits.warnTokens;
    this.warnAfterMs = o.warnAfterMs ?? limits.warnAfterMs;
    this.longContextTokens = o.longContextTokens ?? cfg.monitor.longContextTokens;
    this.longJobMs = o.longJobMs ?? cfg.monitor.longJobMs;
    this.silentJobMs = o.silentJobMs ?? cfg.monitor.silentJobMs;
    this.tailThrottleMs = o.tailThrottleMs ?? 1000;
    this.steerWaitMs = o.steerWaitMs ?? 30_000;
    this.prevRunWaitMs = o.prevRunWaitMs ?? 30_000;
    this.orphanCheckDelayMs = o.orphanCheckDelayMs ?? 10_000;
    this.limiter = o.limiter ?? delegateLimiter;
    this.retryDelaysMs = o.retryDelaysMs ?? TRANSIENT_RETRY_DELAYS_MS;
    this.rateLimitMaxWaitMs = o.rateLimitMaxWaitMs ?? RATE_LIMIT_MAX_WAIT_MS;
    this.migrateFn = o.migrate ?? migrateSession;
    this.persistence = new DelegatePersistence({
      storage: { results: o.results, ids: o.ids, persist: o.persist },
      persistDebounceMs: o.persistDebounceMs ?? 200,
      getJobs: () => this.jobs,
      getPending: () => this.notifications.pendingView(),
      getUnread: () => this.notifications.unreadView(),
      getProtectedConvIds: () =>
        new Set(this.jobs.filter((j) => isActiveState(j.state) || j.state === 'paused').map((j) => j.conversationId)),
    });
    this.notifications = new DelegateNotifications(this.persistence, {
      sessionId: o.sessionId,
      onFinish: o.onFinish,
      isClosed: () => this.disposed || this.closing,
      isActiveState,
    });
    this.tools = new DelegateTools({
      draining: () => this.draining,
      wrapping: () => this.wrapping,
      closing: () => this.closing,
      now: this.now,
      skills: o,
      persistence: this.persistence,
      notifications: this.notifications,
      routeAccountIds: (ctx, route) => this.routeAccountIds(ctx, route),
      selectAccount: (...args) => this.selectAccount(...args),
      activeCount: key => this.limiter.activeCount(key),
      slotLimitFor: (...args) => this.slotLimitFor(...args),
      inferGroup: (...args) => this.inferGroup(...args),
      find: id => this.find(id),
      someJob: test => this.jobs.some(test),
      create: (...args) => this.create(...args),
      mkProgress: (id, model) => this.mkProgress(id, model),
      addAlias: (job, id) => this.addAlias(job, id),
      start: (...args) => this.start(...args),
      noteStart: (job, gen, prompt) => this.o.monitor?.noteDelegateStart(this.o.sessionId ?? '', gen.jobId, prompt, job.agent.name, job.conversationId),
      changed: () => this.changed(),
      stopJob: (job, by) => this.stopJob(job, by),
      waitGen: (gen, signal) => this.waitGen(gen, signal),
      format: result => this.format(result),
      append: (job, text, mode) => this.append(job, text, mode),
      fullPartial: job => this.fullPartial(job),
      statsOf: (job, at) => this.statsOf(job, at),
      helloMismatchNote,
    });
    this.restore();
  }

  /** MCP tools/call：name 不带前缀；返回 MCP 工具结果 */
  async callTool(name: string, args: Json, ctx: DelegateCtx, toolUseId: string, signal: AbortSignal): Promise<Json> {
    return this.tools.callTool(name, args, ctx, toolUseId, signal);
  }

  /** 界面上用户点停止 */
  stopByToolUse(toolUseId: string): boolean {
    if (!toolUseId) return false;
    const job = this.runningByToolUse(toolUseId);
    return job ? this.stopJob(job, 'user') : false;
  }

  /** 界面上用户追加消息（默认 steer）；只对运行中的任务有效 */
  sendByToolUse(toolUseId: string, text: string, mode: DelegateSendMode = 'steer'): boolean {
    if (this.wrapping || !toolUseId || !text.trim()) return false;
    const job = this.runningByToolUse(toolUseId);
    if (!job) return false;
    this.append(job, text, mode);
    return true;
  }

  private runningByToolUse(toolUseId: string): Job | undefined {
    return (
      this.jobs.find((j) => isActiveState(j.state) && j.toolUseId === toolUseId) ??
      this.jobs.find((j) => isActiveState(j.state) && j.aliasToolUseIds.includes(toolUseId))
    );
  }

  private addAlias(job: Job, toolUseId: string): void {
    if (!toolUseId || toolUseId === job.toolUseId || job.aliasToolUseIds.includes(toolUseId)) return;
    job.aliasToolUseIds.push(toolUseId);
    if (job.aliasToolUseIds.length > 20) job.aliasToolUseIds.shift();
  }

  list(): DelegateJobInfo[] {
    return this.jobs.map((j) => ({
      ...(j.state === 'stopped' && j.gen.stopEvidence && { stopEvidence: j.gen.stopEvidence }),
      toolUseId: j.toolUseId,
      conversationId: j.conversationId,
      description: j.description,
      background: j.background,
      state: j.state,
      startedAt: j.startedAt,
      ...(j.endedAt !== undefined ? { endedAt: j.endedAt } : {}),
      pending: j.queue.length,
      tail: j.tail,
      ...(j.error ? { error: j.error } : {}),
    }));
  }

  /** 当前内存中委派任务的索引视图（用于会话活动汇总叠加实时状态） */
  indexSnapshot(): DelegateIndexEntry[] {
    return this.persistence.indexSnapshot();
  }

  hasBackground(): boolean {
    return this.jobs.some((j) => isActiveState(j.state) && j.background);
  }

  get wrapping(): boolean {
    return this.notifications.wrapping;
  }

  /** 交接只冻结新增、续跑和追加。保留已有任务及队列，等它们自然结束。 */
  beginWrapUp(): void {
    this.notifications.beginWrapUp(this.jobs);
  }

  endWrapUp(): void {
    this.notifications.endWrapUp();
  }

  /** 汇总待投通知与本次等待的前台委派结果，全文仍由 delegate_result 读取。 */
  handoffDigest(): { text: string; notifications: DelegateNotification[] } | null {
    return this.notifications.handoffDigest();
  }

  /** 尚未成功送达主会话的通知列表快照 */
  pendingNotifications(): PendingNotification[] {
    return this.notifications.pendingNotifications();
  }

  hasPendingNotification(n: DelegateNotification): boolean {
    return this.notifications.hasPendingNotification(n);
  }

  /** 通知成功 r.inject() 后调用：移出待送达队列并立即落盘。交接时带上目标会话，让它也能读这些结果 */
  ackNotification(notification: DelegateNotification | readonly DelegateNotification[], target?: string): void {
    this.notifications.ackNotification(notification, target);
  }

  /**
   * 上下文压缩后补给模型的委派状态：在跑的任务、已通知但还没用 delegate_result 读过的结果。
   * 压缩摘要可能丢掉这些 id，没有它们模型就没法续接或取结果。都没有时返回 null
   */
  compactNote(): string | null {
    return this.notifications.compactNote(this.jobs);
  }

  /** 仅供所属主会话压缩后恢复取结果入口，不重发通知、不改变已读状态。 */
  unreadResultIds(sessionId: string): string[] {
    return this.notifications.unreadResultIds(sessionId);
  }

  /** 等待所有已调度的持久化落盘完成（测试用） */
  flushPersist(): Promise<void> {
    return this.persistence.flushPersist();
  }

  /** 标记服务正在关闭：先刷掉待防抖的落盘，再停止后续落盘，且任何 gen 收尾都按 silent abort 处理，保持 running 状态 */
  beginClosing(): void {
    if (this.closing) return;
    this.persistence.beginClosing();
    this.closing = true;
  }

  /**
   * 计划重启前的排空：
   * - 立即进入 draining，新委派一律不启动；已排队未开始的任务保持排队并落盘；
   * - 纯文本回复中的任务等本轮自然返回（自然完成归 finished）；
   * - 工具进行中的任务等所有进行中工具终态到达后随即协议级取消并置 paused（归 paused）；
   * - 超过 timeoutMs 仍未停下的直接走 abort 强制停并置 paused（归 forced）；
   * - 全部任务处于 paused / 终态 / 排队后 resolve。
   */
  drain(opts: { timeoutMs: number }): Promise<DrainDelegatesReport> {
    if (this.drainState) return this.drainState.promise;
    if (this.disposed || this.closing) {
      return Promise.resolve({ paused: [], finished: [], forced: [] });
    }
    this.draining = true;
    const report: DrainDelegatesReport = { paused: [], finished: [], forced: [] };
    const watched = new Set<Job>();
    let resolve!: (r: DrainDelegatesReport) => void;
    const promise = new Promise<DrainDelegatesReport>((r) => {
      resolve = r;
    });
    const state = {
      report,
      watched,
      promise,
      resolve,
      timer: null as ReturnType<typeof setTimeout> | null,
      settled: false,
    };
    this.drainState = state;

    const toPauseImmediately: Job[] = [];
    for (const job of this.jobs) {
      if (!isActiveState(job.state)) continue;
      if (job.queuedForSlot) continue;
      watched.add(job);
      if (job.compactTimer) {
        clearTimeout(job.compactTimer);
        job.compactTimer = null;
      }
      job.pendingCompact = false;
      if (job.retryAbort) {
        toPauseImmediately.push(job);
      } else if (job.compactRunning && job.cur && !job.cur.signal.aborted) {
        job.drainAborted.add(job.cur);
        job.cur.abort('drain');
      } else if (job.inProgressTools.size > 0) {
        job.drainPendingCancel = true;
      }
    }

    for (const job of toPauseImmediately) {
      this.pauseJob(job, job.gen, 'paused');
    }

    if (watched.size === 0) {
      this.finishDrain(state);
    } else if (!state.settled) {
      state.timer = setTimeout(() => this.forceDrainRemaining(), Math.max(0, opts.timeoutMs));
      state.timer.unref?.();
    }

    return promise;
  }

  /** 排空被放弃时恢复正常：新委派放行，排队任务继续获取名额，paused 任务立即续跑 */
  cancelDrain(): void {
    const hasPaused = this.jobs.some((j) => j.state === 'paused');
    if (!this.draining && !this.drainState && !hasPaused) return;
    this.draining = false;
    const st = this.drainState;
    this.drainState = null;
    if (st) {
      if (st.timer) {
        clearTimeout(st.timer);
        st.timer = null;
      }
      st.watched.clear();
      if (!st.settled) {
        st.settled = true;
        st.resolve(st.report);
      }
    }
    for (const job of this.jobs) {
      job.drainPendingCancel = false;
      job.drainCancelScheduled = false;
    }
    const waiters = [...this.drainHoldWaiters];
    this.drainHoldWaiters.clear();
    for (const wake of waiters) wake();

    const toResume: Array<{ job: Job; pj: PersistedJob }> = [];
    for (const job of this.jobs) {
      if (job.state !== 'paused') continue;
      const pj = toPersistedJob(job);
      job.state = 'resuming';
      toResume.push({ job, pj });
    }
    if (toResume.length > 0) {
      this.persistence.schedulePersist(true);
      this.changed();
      for (const item of toResume) {
        void this.resumeInterruptedJob(item.job, item.pj);
      }
    }
  }

  private finishDrain(state: NonNullable<DelegateJobs['drainState']>): void {
    if (state.settled) return;
    state.settled = true;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    // 确保 paused / 排队状态已落盘完成后再 resolve
    void this.flushPersist().finally(() => {
      state.resolve(state.report);
    });
  }

  private checkDrainDone(): void {
    const st = this.drainState;
    if (!st || st.settled) return;
    if (st.watched.size === 0) this.finishDrain(st);
  }

  private onDrainJobSettled(job: Job, bucket: 'paused' | 'finished' | 'forced'): void {
    const st = this.drainState;
    if (!st || !st.watched.has(job)) return;
    st.watched.delete(job);
    st.report[bucket].push(job.conversationId);
    this.checkDrainDone();
  }

  private forceDrainRemaining(): void {
    const st = this.drainState;
    if (!st || st.settled) return;
    st.timer = null;
    for (const job of [...st.watched]) {
      if (isActiveState(job.state)) {
        this.pauseJob(job, job.gen, 'forced');
      } else {
        st.watched.delete(job);
      }
    }
    this.checkDrainDone();
  }

  private scheduleDrainCancel(job: Job, gen: Gen, ctl: AbortController): void {
    if (job.drainCancelScheduled) return;
    job.drainCancelScheduled = true;
    queueMicrotask(() => {
      job.drainCancelScheduled = false;
      if (!this.draining || !this.live(job, gen) || !job.drainPendingCancel) return;
      if (job.inProgressTools.size > 0) return;
      if (job.cur !== ctl || ctl.signal.aborted) return;
      job.drainPendingCancel = false;
      job.drainAborted.add(ctl);
      ctl.abort('drain');
    });
  }

  private waitDrainRelease(job: Job, gen: Gen): Promise<boolean> {
    if (!this.draining) return Promise.resolve(this.live(job, gen));
    if (!this.live(job, gen)) return Promise.resolve(false);
    const ac = new AbortController();
    job.slotAbort = ac;
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        this.drainHoldWaiters.delete(onWake);
        ac.signal.removeEventListener('abort', onAbort);
        if (job.slotAbort === ac) job.slotAbort = null;
        resolve(ok && this.live(job, gen));
      };
      const onWake = () => finish(true);
      const onAbort = () => finish(false);
      this.drainHoldWaiters.add(onWake);
      ac.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** 将排空停下的任务置为 paused：立即落盘，不发错误/完成通知，不进失败分类与换号逻辑 */
  private pauseJob(job: Job, gen: Gen, bucket: 'paused' | 'forced'): void {
    if (job.gen !== gen || !isActiveState(job.state)) return;
    const forced = bucket === 'forced';
    job.state = 'paused';
    if (!job.background) job.wasForeground = true;
    job.queue = [];
    job.inProgressTools.clear();
    job.pendingSteer = false;
    job.pendingCompact = false;
    job.compacting = false;
    job.compactRunning = false;
    job.drainPendingCancel = false;
    job.drainCancelScheduled = false;
    this.clearTimers(job);
    if (forced) {
      if (job.cur && !job.cur.signal.aborted) {
        job.drainAborted.add(job.cur);
        job.cur.abort('drain-force');
      }
      job.slotAbort?.abort();
      job.slotAbort = null;
    }
    job.retryAbort?.abort();
    job.retryAbort = null;
    if (forced) {
      const held = this.heldSlots.get(job);
      if (held) {
        this.heldSlots.delete(job);
        const t = setTimeout(() => held.release(), this.prevRunWaitMs);
        t.unref?.();
      }
    }
    const conv = job.conversationId || null;
    const stats = this.statsOf(job, this.now());
    const files = [...job.filesChanged];
    gen.resolve({ state: 'paused', response: '', conv, stats, files });
    this.persistence.schedulePersist(true);
    this.changed();
    this.onDrainJobSettled(job, bucket);
  }

  /** 全部停掉，不发通知，也不覆写内存与磁盘上的 running 状态（服务端关闭：下次启动据此续跑或报告中断） */
  abortAll(): void {
    this.beginClosing();
    if (this.drainState) {
      const st = this.drainState;
      this.drainState = null;
      if (st.timer) {
        clearTimeout(st.timer);
        st.timer = null;
      }
      if (!st.settled) {
        st.settled = true;
        st.resolve(st.report);
      }
    }
    const waiters = [...this.drainHoldWaiters];
    this.drainHoldWaiters.clear();
    for (const wake of waiters) wake();
    for (const t of this.orphanTimers) clearTimeout(t);
    this.orphanTimers.clear();
    for (const j of this.jobs) this.stopJob(j, 'abort', true);
  }

  /** 会话永久删除：静默停掉任务、清空待送达通知并取消落盘定时器 */
  forget(): void {
    this.notifications.clear();
    this.abortAll();
    this.disposed = true;
    this.persistence.dispose();
  }

  // ───────────── 持久化与重启恢复 ─────────────

  private markRestartInterrupted(job: Job, pj: PersistedJob, reason?: string): void {
    job.state = 'error';
    job.endedAt = this.now();
    job.error = reason ?? RESTART_ERROR;
    this.notifications.restartInterrupted(pj, job.wasForeground, reason);
  }

  private async resumeInterruptedJob(job: Job, pj: PersistedJob): Promise<void> {
    if (this.disposed || this.closing || job.state !== 'resuming') return;
    const rec = await this.persistence.resolveIdRecord(pj.conversationId);
    if (this.disposed || this.closing || job.state !== 'resuming') return;
    if (this.draining) {
      job.state = 'paused';
      this.persistence.schedulePersist(true);
      this.changed();
      this.onDrainJobSettled(job, 'paused');
      return;
    }
    const pendingRemote = this.o.getPendingRemoteTask?.(pj.conversationId) ?? null;
    if (rec?.backend === 'remote' && !pendingRemote) {
      this.markRestartInterrupted(job, pj);
      this.persistence.schedulePersist(true);
      this.changed();
      return;
    }
    const needsSkills = !pendingRemote && !rec?.sessionId && !!pj.skills?.length;
    const fallbackCtx = needsSkills && this.o.authorizeSkill ? null : job.ctx;
    let ctx: DelegateCtx | null = null;
    try {
      ctx = (await this.o.resolveResumeCtx?.(pj)) ?? fallbackCtx;
    } catch {
      ctx = fallbackCtx;
    }
    if (this.disposed || this.closing || job.state !== 'resuming') return;
    if (this.draining) {
      job.state = 'paused';
      this.persistence.schedulePersist(true);
      this.changed();
      this.onDrainJobSettled(job, 'paused');
      return;
    }
    if (pendingRemote) {
      if (!ctx) {
        this.markRestartInterrupted(job, pj);
        this.persistence.schedulePersist(true);
        this.changed();
        return;
      }
      const baseAgent = resolveRecordedAgent(ctx, pj.agent);
      job.agent = baseAgent.remote ? baseAgent : { ...baseAgent, remote: { machine: pendingRemote.peer } };
      job.restored = false;
      job.cwd = pj.cwd || ctx.cwd;
      job.cwdExplicit = pj.cwdExplicit === true;
      job.originalPrompt = pj.prompt ?? '';
      job.persistedRoute = pj.route ?? null;
      job.skillNames = pj.skills ?? [];
      job.progress = this.mkProgress(job.toolUseId, '');
      const wasForeground = !pj.background || pj.wasForeground === true;
      this.start(job, pj.prompt ?? '', ctx, {
        background: true,
        fromRestart: true,
        wasForeground,
        originalPrompt: pj.prompt ?? '',
        initialState: 'running',
        attach: true,
      });
      return;
    }
    const hasSession = !!rec?.sessionId;
    const origPrompt = pj.prompt?.trim() ?? '';
    if (!ctx || (!hasSession && !origPrompt)) {
      this.markRestartInterrupted(job, pj, !ctx && needsSkills ? RESTART_SKILL_ERROR : undefined);
      this.persistence.schedulePersist(true);
      this.changed();
      return;
    }
    job.agent = resolveRecordedAgent(ctx, pj.agent);
    if (job.agent.remote) {
      this.markRestartInterrupted(job, pj);
      this.persistence.schedulePersist(true);
      this.changed();
      return;
    }
    job.restored = false;
    job.cwd = pj.cwd || ctx.cwd;
    job.cwdExplicit = pj.cwdExplicit === true;
    job.originalPrompt = pj.prompt ?? '';
    job.persistedRoute = pj.route ?? null;
    job.skillNames = pj.skills ?? [];
    job.skills = [];
    if (!hasSession && job.skillNames.length) {
      // 排空后也可能复用同一 Job；只用本次重读并授权的正文。
      try {
        const sk = resolveSkills(this.o, { ...ctx, cwd: job.cwd }, job.agent, job.skillNames, true);
        if (!('error' in sk)) job.skills = sk;
      } catch { /* 不将权限、路径或依赖详情写入通知 */ }
      if (!job.skills.length) {
        this.markRestartInterrupted(job, pj, RESTART_SKILL_ERROR);
        this.persistence.schedulePersist(true);
        this.changed();
        return;
      }
    }
    job.progress = this.mkProgress(job.toolUseId, '');
    const promptToSend = hasSession ? RESTART_RESUME_PROMPT : pj.prompt!;
    const wasForeground = !pj.background || pj.wasForeground === true;
    let routed: DelegateRouteChoice | undefined;
    if (pj.requestedAccountId) {
      const choice = ctx.route?.(job.agent.name) ?? null;
      if (!choice?.route || choice.route.group !== pj.route?.group ||
          (hasSession && (rec?.accountId !== pj.requestedAccountId || rec.backend !== choice.backend.id))) {
        this.markRestartInterrupted(job, pj);
        this.persistence.schedulePersist(true);
        this.changed();
        return;
      }
      routed = { ...choice, accountId: pj.requestedAccountId };
    }
    this.start(job, promptToSend, ctx, {
      background: true,
      requestedAccountId: pj.requestedAccountId,
      routed,
      fromRestart: true,
      wasForeground,
      originalPrompt: pj.prompt ?? '',
      initialState: 'resuming',
    });
  }

  private restore(): void {
    const saved = this.persistence.load();
    if (!saved) return;
    this.notifications.restore(saved);
    let dirty = false;
    const toResume: Array<{ job: Job; pj: PersistedJob }> = [];
    for (const pj of saved.jobs) {
      const wasActive = pj.state === 'running' || pj.state === 'resuming' || pj.state === 'paused';
      const canTryResume = wasActive && !!this.o.resolveResumeCtx;
      const endedAt = wasActive && !canTryResume ? this.now() : pj.endedAt;
      const wasForeground = (wasActive && !pj.background) || pj.wasForeground === true;
      const job: Job = {
        toolUseId: pj.toolUseId,
        conversationId: pj.conversationId,
        description: pj.description,
        agent: placeholderAgent(pj.agent),
        skills: [],
        restored: true,
        background: pj.background,
        state: canTryResume ? 'resuming' : wasActive ? 'error' : pj.state,
        startedAt: pj.startedAt,
        ...(endedAt !== undefined ? { endedAt } : {}),
        ...(wasActive && !canTryResume ? { error: RESTART_ERROR } : pj.error ? { error: pj.error } : {}),
        tail: '',
        responses: [],
        lastResponse: '',
        lastStop: '',
        toolCalls: pj.toolCalls ?? 0,
        totalTokens: undefined,
        usagePoints: new Map(),
        usageSum: null,
        lastContextTokens: undefined,
        warned: new Set(),
        runningSince: pj.startedAt,
        warnTimer: null,
        longJobTimer: null,
        silentTimer: null,
        filesChanged: new Set(),
        inProgressTools: new Set(),
        toolKinds: new Map(),
        pendingSteer: false,
        steerTimer: null,
        queue: [],
        progress: null,
        ctx: null,
        turnText: '',
        cur: null,
        steered: new WeakSet(),
        gen: { ...newGen(), requestedAccountId: pj.requestedAccountId },
        loopP: Promise.resolve(),
        maxTimer: null,
        tailTimer: null,
        lastTailEmit: 0,
        slotAbort: null,
        retryAbort: null,
        aliasToolUseIds: [],
        originalPrompt: pj.prompt ?? '',
        cwd: pj.cwd ?? '',
        cwdExplicit: pj.cwdExplicit === true,
        persistedRoute: pj.route ?? null,
        skillNames: pj.skills ?? [],
        fromRestart: canTryResume,
        wasForeground,
        queuedForSlot: false,
        queuedNote: null,
        drainPendingCancel: false,
        drainCancelScheduled: false,
        drainAborted: new WeakSet(),
        compactDisabled: false,
        compactAwaitDrop: false,
        pendingCompact: false,
        compactTimer: null,
        compactAborted: new WeakSet(),
        compacting: false,
        compactRunning: false,
        ...(pj.compactNote ? { compactNote: pj.compactNote } : {}),
      };
      this.jobs.push(job);
      if (canTryResume) {
        toResume.push({ job, pj });
        dirty = true;
      } else if (wasActive) {
        dirty = true;
        this.markRestartInterrupted(job, pj);
      }
    }
    if (dirty) this.persistence.schedulePersist(true);
    if (toResume.length > 0) this.changed();
    for (const item of toResume) {
      void this.resumeInterruptedJob(item.job, item.pj);
    }
  }

  private routeAccountIds(ctx: DelegateCtx, route: SubagentRoute): Set<string> {
    const deps = ctx.routeDeps ?? this.o.routeDeps;
    const ids = deps?.accountsForGroup?.(route.group) ?? ['default'];
    return new Set(ids.filter(id => id && (!route.pinAccount || id === route.pinAccount)));
  }

  /** 列表和执行共用校验。只读取本地登录状态、模型缓存和额度记忆。 */
  private selectAccount(
    ctx: DelegateCtx, agent: DelegateAgent, choice: DelegateRouteChoice | null, id: string, ids?: Set<string>,
  ): DelegateRouteChoice | { error: string; quota?: boolean } {
    if (agent.remote || choice?.backend.id === 'remote') return { error: '远端委派不支持 account_id' };
    if (!choice?.route) return { error: '当前没有可用的本地委派路线' };
    const { route, backend } = choice;
    if (!(ids ?? this.routeAccountIds(ctx, route)).has(id)) {
      return { error: `该账号不在当前 ${groupLabel(route.group)} 路线内，请用 delegate_agents 查看可选账号` };
    }
    const availability = backend.accountAvailability?.(id) ?? backend.availability?.() ?? { ok: backend.available() };
    if (!availability.ok) return { error: availability.reason || '账号未登录或不可用' };
    const deps = this.effectiveRouteDeps(ctx, this.o.quota ?? delegateQuota);
    const selected = this.updateRoutedAccount(choice, agent.name, id, route, deps)!;
    const accountDefaults = selected.defaults.agents?.[agent.name] ?? selected.defaults;
    if (route.model && !accountDefaults.model) return { error: `账号不支持模型 ${route.model}` };
    const model = runDefaults(agent, backend.id, selected.defaults, false).resolvedDefaults?.model ?? null;
    const ref = { backend: backend.id, accountId: id, model };
    const blocked = deps?.quota ? deps.quota(ref) : (this.o.quota ?? delegateQuota).check(ref);
    if (blocked) return { error: blocked.reason, quota: true };
    return selected;
  }

  // ───────────── id 映射 ─────────────

  /** 回退重跑前：丢掉失败那次的后端会话，之后续接用回退后的会话 */
  private resetBackendSession(
    job: Job,
    backendId: string,
    group?: DelegateAccountGroup,
    accountId?: string,
  ): DelegateIdRecord {
    const cur = this.persistence.getId(job.conversationId);
    const nextGroup = group ?? this.inferGroup(backendId, accountId);
    const next: DelegateIdRecord = {
      backend: backendId,
      ...(nextGroup ? { group: nextGroup } : {}),
      ...(accountId ? { accountId } : {}),
      agent: cur?.agent ?? job.agent.name,
      cwd: cur?.cwd ?? job.ctx?.cwd ?? '',
      createdAt: cur?.createdAt ?? job.startedAt,
      ...((cur?.toolUseId ?? job.toolUseId) ? { toolUseId: cur?.toolUseId ?? job.toolUseId } : {}),
    };
    this.persistence.saveIdRecord(job.conversationId, next);
    return next;
  }

  private recordBackendSession(
    job: Job,
    backendSessionId: string,
    accountId?: string,
    backendId?: string,
    group?: DelegateAccountGroup,
  ): void {
    if (!backendSessionId) return;
    const effBackend = backendId ?? job.ctx?.backend.id ?? 'agy';
    const cur: DelegateIdRecord = this.persistence.getId(job.conversationId) ?? {
      backend: effBackend,
      agent: job.agent.name,
      cwd: job.ctx?.cwd ?? '',
      createdAt: job.startedAt,
      ...(job.toolUseId ? { toolUseId: job.toolUseId } : {}),
    };
    const nextAcc = accountId && cur.accountId !== accountId ? accountId : undefined;
    const nextBackend = !cur.sessionId && backendId && cur.backend !== backendId ? backendId : undefined;
    const effGroup = group ?? cur.group ?? this.inferGroup(nextBackend ?? cur.backend, nextAcc ?? cur.accountId);
    const nextGroup = cur.group !== effGroup ? effGroup : undefined;
    if (cur.sessionId !== backendSessionId || nextAcc || nextBackend || nextGroup) {
      cur.sessionId = backendSessionId;
      if (nextAcc) cur.accountId = nextAcc;
      if (nextBackend) cur.backend = nextBackend;
      if (nextGroup) cur.group = nextGroup;
      this.persistence.saveIdRecord(job.conversationId, cur);
    }
  }

  // ───────────── 任务生命周期 ─────────────

  private find(conversationId: string): Job | undefined {
    return this.jobs.find((j) => j.conversationId === conversationId);
  }

  private mkProgress(toolUseId: string, model: string): AcpProgress | null {
    return toolUseId && this.o.onEvents ? new AcpProgress(toolUseId, model) : null;
  }

  private create(ctx: DelegateCtx, toolUseId: string, description: string, conversationId: string, agent: DelegateAgent): Job {
    const gen = newGen();
    const job: Job = {
      toolUseId,
      conversationId,
      description,
      agent,
      skills: [],
      restored: false,
      background: false,
      state: 'done',
      startedAt: this.now(),
      tail: '',
      responses: [],
      lastResponse: '',
      lastStop: '',
      toolCalls: 0,
      totalTokens: undefined,
      usagePoints: new Map(),
      usageSum: null,
      lastContextTokens: undefined,
      warned: new Set(),
      runningSince: this.now(),
      warnTimer: null,
      longJobTimer: null,
      silentTimer: null,
      filesChanged: new Set(),
      inProgressTools: new Set(),
      toolKinds: new Map(),
      pendingSteer: false,
      steerTimer: null,
      queue: [],
      progress: this.mkProgress(toolUseId, ''),
      ctx,
      turnText: '',
      cur: null,
      steered: new WeakSet(),
      gen,
      loopP: Promise.resolve(),
      maxTimer: null,
      tailTimer: null,
      lastTailEmit: 0,
      slotAbort: null,
      retryAbort: null,
      aliasToolUseIds: [],
      originalPrompt: '',
      cwd: ctx.cwd,
      cwdExplicit: false,
      persistedRoute: null,
      skillNames: [],
      fromRestart: false,
      wasForeground: false,
      queuedForSlot: false,
      queuedNote: null,
      drainPendingCancel: false,
      drainCancelScheduled: false,
      drainAborted: new WeakSet(),
      compactDisabled: false,
      compactAwaitDrop: false,
      pendingCompact: false,
      compactTimer: null,
      compactAborted: new WeakSet(),
      compacting: false,
      compactRunning: false,
    };
    this.jobs.push(job);
    // 超过上限就淘汰最早结束的
    while (this.jobs.length > MAX_JOBS) {
      let idx = -1;
      for (let i = 0; i < this.jobs.length; i++) {
        const j = this.jobs[i]!;
        if (j !== job && !isActiveState(j.state) && j.state !== 'paused' && (idx < 0 || (j.endedAt ?? 0) < (this.jobs[idx]!.endedAt ?? 0))) idx = i;
      }
      if (idx < 0) break;
      const [evicted] = this.jobs.splice(idx, 1);
      if (evicted) this.persistence.upsertEvictedIndex(evicted);
    }
    return job;
  }

  /** 开始新的一次运行（新建 / 续跑）；返回这一代 */
  private start(
    job: Job,
    prompt: string,
    ctx: DelegateCtx,
    o: {
      background: boolean;
      fromRestart?: boolean;
      wasForeground?: boolean;
      originalPrompt?: string;
      initialState?: 'running' | 'resuming';
      attach?: boolean;
      routed?: DelegateRouteChoice | null;
      requestedAccountId?: string;
      /** 续接消息（delegate_send）：首条也作为用户消息显示 */
      userVisible?: boolean;
    },
  ): Gen {
    const jobId = job.toolUseId || job.conversationId;
    const rec = this.persistence.getId(job.conversationId);
    const isNewSession = !o.attach && !rec?.sessionId;
    const initialRouted: DelegateRouteChoice | null = isNewSession
      ? (o.routed !== undefined ? o.routed : (ctx.route?.(job.agent.name) ?? null))
      : null;
    const initialBackend = o.attach
      ? 'remote'
      : isNewSession
        ? (initialRouted?.backend.id ?? ctx.backend.id)
        : (rec?.backend ?? ctx.backend.id);
    const gen = newGen(jobId, initialBackend, prompt);
    gen.requestedAccountId = o.requestedAccountId;
    if (o.attach) gen.attach = true;
    if (isNewSession) {
      gen.initialRouted = initialRouted;
      gen.hasInitialRouted = true;
      if (initialRouted?.route) job.persistedRoute = initialRouted.route;
    }
    job.gen = gen;
    job.state = o.initialState ?? 'running';
    job.background = o.background;
    job.fromRestart = o.fromRestart === true;
    job.wasForeground = o.fromRestart === true ? o.wasForeground === true : false;
    job.ctx = ctx;
    // 新任务显式指定的目录已写进 job.cwd；没指定（或还没设）才用主会话目录
    if (!job.cwd || !job.cwdExplicit) job.cwd = ctx.cwd;
    if (o.originalPrompt !== undefined) {
      if (o.originalPrompt) job.originalPrompt = o.originalPrompt;
    } else if (!job.originalPrompt) {
      job.originalPrompt = prompt;
    }
    job.startedAt = this.now();
    delete job.endedAt;
    delete job.error;
    job.tail = '';
    job.turnText = '';
    job.responses = [];
    job.lastResponse = '';
    job.lastStop = '';
    job.totalTokens = undefined;
    job.usagePoints = new Map();
    job.usageSum = null;
    job.lastContextTokens = undefined;
    job.warned = new Set();
    job.runningSince = job.startedAt;
    delete job.fallbackNote;
    job.filesChanged.clear();
    job.inProgressTools.clear();
    job.toolKinds.clear();
    job.pendingSteer = false;
    job.pendingCompact = false;
    job.compacting = false;
    job.compactRunning = false;
    job.queuedForSlot = false;
    job.drainPendingCancel = false;
    job.drainCancelScheduled = false;
    job.queue = [{ text: prompt, steer: false, initial: true, ...(o.userVisible ? { visible: true } : {}) }];
    this.clearTimers(job);
    // 新会话在接到委派时即固定路线并立即上报（排队等名额前），之后设置改动不影响已派出的委派
    if (isNewSession && job.toolUseId && !this.disposed) {
      const baseBackend = initialRouted?.backend ?? ctx.backend;
      const defaults = initialRouted ? initialRouted.defaults : ctx.defaults;
      const ctxAccount = baseBackend.id === 'claude' ? ctx.account?.id : undefined;
      const accountId = rec?.accountId ?? initialRouted?.accountId ?? ctxAccount ?? 'default';
      const { resolvedDefaults, fallbackEffort } = runDefaults(job.agent, baseBackend.id, defaults, initialRouted?.accountDefault === true);
      const skipped: DelegateFallback | null = initialRouted?.skipped
        ? { reason: initialRouted.skipped.reason, from: initialRouted.skipped.from, to: 'default', skipped: true }
        : null;
      const ev = delegateRouteEvent(job.toolUseId, {
        backend: baseBackend.id,
        accountId,
        model: resolvedDefaults?.model ?? null,
        effort: resolvedDefaults?.effort ?? fallbackEffort ?? null,
        ...(skipped ? { fallback: skipped } : {}),
      });
      gen.lastRouteKey = JSON.stringify(ev);
      const rr = delegateRouteOf(ev);
      if (rr) job.runRoute = rr;
      this.o.onEvents?.([ev]);
    }
    job.loopP = this.runGen(job, gen, job.loopP).catch(() => {});
    this.persistence.schedulePersist(true);
    this.changed();
    return gen;
  }

  /**
   * 一次运行的外壳：等上一代收尾（有上限）→ 等工作区名额 → 计时 → 跑 loop；loop 意外抛错时按出错结束，名额总会归还
   */
  private async runGen(job: Job, gen: Gen, prev: Promise<void>): Promise<void> {
    const queued = beginSpan('delegate.queue', DLG_RE.test(job.conversationId) ? { operationId: job.conversationId } : undefined);
    // 上一代的 prompt 可能还在收尾（被停止后等后端返回）：等它退出再发新 prompt，免得会话还在忙；
    // 后端一直不理会取消时不能把续跑也卡死
    let waitTimer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      prev,
      new Promise<void>((r) => {
        waitTimer = setTimeout(r, this.prevRunWaitMs);
        waitTimer.unref?.();
      }),
    ]);
    if (waitTimer) clearTimeout(waitTimer);
    // 后端退场可以超时跳过，已开始的浏览器清理须先结束。
    await job.browserRelease;
    if (!this.live(job, gen)) {
      if (this.closing) this.stopJob(job, 'abort', true);
      return;
    }
    const rec0 = this.persistence.getId(job.conversationId) ?? (await this.persistence.resolveIdRecord(job.conversationId));
    if (!this.live(job, gen)) {
      if (this.closing) this.stopJob(job, 'abort', true);
      return;
    }
    const remoteMachine =
      job.agent.remote?.machine ??
      (rec0?.backend === 'remote' && rec0.accountId ? rec0.accountId : undefined);
    let acquired: AcquiredSlot | null = null;
    for (;;) {
      if (this.draining) {
        job.queuedForSlot = true;
        if (this.drainState?.watched.has(job)) {
          this.drainState.watched.delete(job);
          this.checkDrainDone();
        }
        const ok = await this.waitDrainRelease(job, gen);
        if (!ok) {
          if (this.closing) this.stopJob(job, 'abort', true);
          return;
        }
        continue;
      }
      if (remoteMachine) {
        const key = remoteLimiterKey(remoteMachine);
        const slotLimit = this.limiter.limit;
        const rel = this.limiter.tryAcquire(key, slotLimit);
        if (rel) {
          acquired = { key, release: rel };
        } else {
          job.queuedForSlot = true;
          const ac = new AbortController();
          job.slotAbort = ac;
          const note = QUEUED_NOTE_REMOTE(remoteMachine, this.limiter.activeCount(key) || slotLimit);
          job.queuedNote = note;
          job.tail = note;
          this.changed();
          const queueTimer = setTimeout(() => {
            if (this.live(job, gen)) this.stopJob(job, 'timeout');
          }, this.maxJobMs);
          queueTimer.unref?.();
          let waited: ReleaseSlot | null = null;
          try {
            waited = await this.limiter.acquire(key, ac.signal, slotLimit);
          } finally {
            clearTimeout(queueTimer);
          }
          if (job.slotAbort === ac) job.slotAbort = null;
          if (!waited) {
            if (this.closing) this.stopJob(job, 'abort', true);
            return;
          }
          if (!this.live(job, gen)) {
            waited();
            if (this.closing) this.stopJob(job, 'abort', true);
            return;
          }
          if (this.draining) {
            waited();
            continue;
          }
          acquired = { key, release: waited };
        }
      } else {
        const ctx = job.ctx;
        const isResume = !gen.attach && !!rec0?.sessionId;
        const routed0 = !isResume && gen.hasInitialRouted ? (gen.initialRouted ?? null) : null;
        const backendId = isResume
          ? (rec0.backend ?? ctx?.backend.id ?? 'claude')
          : (routed0?.backend.id ?? ctx?.backend.id ?? 'claude');
        const ctxAccount = backendId === 'claude' ? ctx?.account?.id : undefined;
        const initialAccountId = isResume
          ? (rec0.accountId ?? 'default')
          : (rec0?.accountId ?? routed0?.accountId ?? ctxAccount ?? 'default');
        const group = this.inferGroup(backendId, initialAccountId, isResume ? rec0.group : (routed0?.group ?? rec0?.group));
        const family = this.slotFamily(backendId, group);
        const currentRoute = routed0?.route ?? job.persistedRoute;
        const deps = ctx ? this.effectiveRouteDeps(ctx, this.o.quota ?? delegateQuota) : undefined;
        // 续接只等原账号；新会话且无 pinAccount 时按同账号类型（group）候选顺序寻找空位，满额自动换号
        let candidates: string[] = [];
        if (gen.requestedAccountId) {
          candidates = [gen.requestedAccountId];
        } else if (isResume) {
          candidates = [initialAccountId];
        } else if (routed0?.route?.pinAccount) {
          candidates = [routed0.route.pinAccount];
        } else if (group && deps) {
          const routeModel = currentRoute?.model ?? null;
          const pool = routePool(backendId, routeModel);
          candidates = accountCandidates(group, { pool, model: routeModel, deps }).filter((id) => {
            if (currentRoute?.model && modelForAccount(currentRoute, id, deps) === null) return false;
            return true;
          });
        }
        if (!candidates.length) candidates = [initialAccountId];
        const keys: string[] = [];
        const accountByKey = new Map<string, string>();
        for (const id of candidates) {
          const k = accountLimiterKey(family, id);
          if (accountByKey.has(k)) continue;
          accountByKey.set(k, id);
          keys.push(k);
        }
        const limitOf = (k: string) => this.slotLimitFor(ctx, family, accountByKey.get(k) ?? initialAccountId);
        let got = this.limiter.tryAcquireAny(keys, limitOf);
        if (!got) {
          job.queuedForSlot = true;
          const ac = new AbortController();
          job.slotAbort = ac;
          const running = keys.reduce((sum, k) => sum + this.limiter.activeCount(k), 0);
          const label = group ? groupLabel(group) : backendId;
          const note = gen.requestedAccountId
            ? `排队中：指定账号 ${gen.requestedAccountId} 已达同时运行上限（${running} 个在运行）`
            : QUEUED_NOTE_ACCOUNT(label, running);
          job.queuedNote = note;
          job.tail = note;
          this.changed();
          // 排队也有上限：名额一直被占着时按超时结束，不无限等
          const queueTimer = setTimeout(() => {
            if (this.live(job, gen)) this.stopJob(job, 'timeout');
          }, this.maxJobMs);
          queueTimer.unref?.();
          try {
            got = await this.limiter.acquireAny(keys, ac.signal, limitOf);
          } finally {
            clearTimeout(queueTimer);
          }
          if (job.slotAbort === ac) job.slotAbort = null;
          if (!got) {
            if (this.closing) this.stopJob(job, 'abort', true);
            return;
          }
          if (!this.live(job, gen)) {
            got.release();
            if (this.closing) this.stopJob(job, 'abort', true);
            return;
          }
          if (this.draining) {
            got.release();
            continue;
          }
        }
        const acquiredAccountId = accountByKey.get(got.key) ?? initialAccountId;
        const slot: HeldSlot = got;
        slot.activate = () => {
          if (this.o.useAccount && backendId !== 'remote') {
            const actual = familyForBackend(backendId);
            if (!actual || actual !== family) throw new Error('委派账号类型不匹配');
            slot.account = { family: actual, id: acquiredAccountId };
            slot.use = this.acquireUse(slot.account);
          }
          if (isResume || acquiredAccountId === initialAccountId) return;
          gen.slotAccountId = acquiredAccountId;
          if (gen.hasInitialRouted && gen.initialRouted) {
            gen.initialRouted = this.updateRoutedAccount(gen.initialRouted, job.agent.name, acquiredAccountId, currentRoute, deps);
          }
          if (job.toolUseId && !this.disposed && ctx) {
            const nextRouted = gen.hasInitialRouted ? (gen.initialRouted ?? null) : null;
            const baseBackend = nextRouted?.backend ?? ctx.backend;
            const defaults = nextRouted ? nextRouted.defaults : ctx.defaults;
            const { resolvedDefaults, fallbackEffort } = runDefaults(job.agent, baseBackend.id, defaults, nextRouted?.accountDefault === true);
            const skipped: DelegateFallback | null = nextRouted?.skipped
              ? { reason: nextRouted.skipped.reason, from: nextRouted.skipped.from, to: 'default', skipped: true }
              : null;
            const ev = delegateRouteEvent(job.toolUseId, {
              backend: baseBackend.id,
              accountId: acquiredAccountId,
              model: resolvedDefaults?.model ?? null,
              effort: resolvedDefaults?.effort ?? fallbackEffort ?? null,
              ...(skipped ? { fallback: skipped } : {}),
            });
            const rk = JSON.stringify(ev);
            if (rk !== gen.lastRouteKey) {
              gen.lastRouteKey = rk;
              const rr = delegateRouteOf(ev);
              if (rr) job.runRoute = rr;
              this.o.onEvents?.([ev]);
            }
          }
        };
        acquired = slot;
      }
      break;
    }
    job.queuedForSlot = false;
    queued?.();
    const held: HeldSlot = acquired;
    this.heldSlots.set(job, held);
    let executed: ReturnType<typeof beginSpan>;
    try {
      held.activate?.();
      delete held.activate;
      if (job.queuedNote && job.tail === job.queuedNote) {
        job.tail = '';
        this.changed();
      }
      job.queuedNote = null;
      // 排队或自动恢复期间账号可能被移除、登出或耗尽额度。仍按派发时的路线检查。
      if (gen.requestedAccountId && job.ctx) {
        const choice = gen.initialRouted ?? job.ctx.route?.(job.agent.name) ?? null;
        const checked = this.selectAccount(job.ctx, job.agent, choice, gen.requestedAccountId);
        if ('error' in checked) throw new Error(`account_id=${gen.requestedAccountId}：${checked.error}`);
        if (gen.hasInitialRouted) gen.initialRouted = checked;
      }
      if (!remoteMachine) {
        job.maxTimer = setTimeout(() => this.stopJob(job, 'timeout'), this.maxJobMs);
        job.maxTimer.unref?.();
      }
      job.watchdogObservation = `delegate.job.watchdog:${job.toolUseId}`;
      scheduler.observe({
        id: job.watchdogObservation,
        owner: `delegate:${job.conversationId || job.toolUseId}`,
        title: '委派任务运行与收尾看门狗',
        group: 'delegate',
        note: '运行时限、无输出告警和收尾倒计时在停服排空期间继续生效',
      });
      job.runningSince = this.now();
      job.warnTimer = setTimeout(() => {
        job.warnTimer = null;
        if (this.live(job, gen)) this.warn(job, 'time');
      }, this.warnAfterMs);
      job.warnTimer.unref?.();
      job.longJobTimer = setTimeout(() => {
        job.longJobTimer = null;
        if (this.live(job, gen)) this.reportLongRun(job, gen, 'long_job');
      }, this.longJobMs);
      job.longJobTimer.unref?.();
      job.silentTimer = setTimeout(() => {
        job.silentTimer = null;
        // 一直没有工具调用、没有输出 token、也没有文字：多半卡在后端或启动阶段
        const silent = job.toolCalls === 0 && !(job.usageSum?.output ?? 0) && !job.turnText.trim() && !job.responses.some((r) => r.trim());
        if (silent && this.live(job, gen)) this.reportLongRun(job, gen, 'silent');
      }, this.silentJobMs);
      job.silentTimer.unref?.();
      executed = beginSpan('delegate.execute', DLG_RE.test(job.conversationId) ? { operationId: job.conversationId } : undefined);
      await this.loop(job, gen);
    } catch (e) {
      if (this.closing) {
        this.stopJob(job, 'abort', true);
      } else {
        this.endGen(job, gen, { state: 'error', response: '', error: errMsg(e), conv: job.conversationId || null });
      }
    } finally {
      executed?.(job.state === 'error' ? 'error' : job.state === 'stopped' ? 'cancelled' : 'ok');
      // stopJob 可以提前归还并发名额，目录占用只能在这一代后端实际退场后归还。
      held.target?.use.release();
      held.use?.release();
      held.release();
      if (this.heldSlots.get(job) === held) this.heldSlots.delete(job);
    }
  }

  private live(job: Job, gen: Gen): boolean {
    return !this.closing && job.gen === gen && isActiveState(job.state);
  }

  /** resuming 任务真正拉起后端进程（拿到 pid / 会话 / 首个事件）后转为 running，立即落盘并推送 */
  private markRunning(job: Job, gen: Gen): void {
    if (job.state !== 'resuming' || !this.live(job, gen)) return;
    job.state = 'running';
    this.persistence.schedulePersist(true);
    this.changed();
  }

  private statsOf(job: Job, endedAt: number): RunStats {
    let outputPending = false;
    if (job.usageSum && job.usageSum.output === 0) {
      for (const p of job.usagePoints.values()) {
        if (p.estimated) {
          outputPending = true;
          break;
        }
      }
    }
    return {
      toolUses: job.toolCalls,
      durationMs: Math.max(0, endedAt - job.startedAt),
      ...(job.usageSum
        ? { ...job.usageSum, totalTokens: splitSum(job.usageSum), ...(outputPending ? { outputPending: true } : {}) }
        : job.totalTokens !== undefined
          ? { totalTokens: job.totalTokens }
          : {}),
      ...(job.fallbackNote ? { fallback: job.fallbackNote } : {}),
      ...(job.queue.some((q) => !q.initial) ? { dropped: job.queue.filter((q) => !q.initial).map((q) => q.text) } : {}),
    };
  }

  /** 累计一个用量点：同 id 以后到的为准（输出只增不减，同 pushCachePoint）；全 0 的新点（如只报 credits 的后端）不算有数据 */
  private addUsage(job: Job, p: CachePoint): void {
    const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
    const old = job.usagePoints.get(p.id);
    const next: UsagePoint = {
      input: n(p.input),
      cacheRead: n(p.read),
      cacheWrite: n(p.create),
      output: Math.max(old?.output ?? 0, n(p.output)),
      estimated: p.estimated === true,
    };
    if (!old && splitSum(next) === 0) return;
    job.usagePoints.set(p.id, next);
    const sum = (job.usageSum ??= { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
    for (const k of ['input', 'cacheRead', 'cacheWrite', 'output'] as const) sum[k] += next[k] - (old?.[k] ?? 0);
  }

  /** 超过阈值：后台任务给主代理推一次进度提醒。前台调用期间主代理在等工具结果，提醒送到了也没法处理，不发 */
  private warn(job: Job, kind: DelegateWarnKind): void {
    if (!this.o.onProgress || this.disposed || this.closing || !job.background || job.warned.has(kind)) return;
    job.warned.add(kind);
    const now = this.now();
    const contextTokens = job.lastContextTokens;
    const n: Omit<DelegateProgressNotice, 'text'> = {
      conversationId: job.conversationId,
      toolUseId: job.toolUseId,
      description: job.description,
      kind,
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      elapsedMs: Math.max(0, now - job.runningSince),
    };
    const running = this.o.monitor?.runningFor(job.gen.jobId);
    const current = running
      ? { summary: running.summary || running.tool, runningMs: Math.max(0, now - running.startedAt) }
      : undefined;
    try {
      this.o.onProgress({ ...n, text: formatProgressText(n, kind === 'tokens' ? this.warnTokens : this.warnAfterMs, current) });
    } catch { /* 提醒失败不影响委派 */ }
  }

  /** 当前上下文占用超长或单次运行过久：每代每类最多上报一次，供自我优化分析 */
  private reportLongRun(job: Job, gen: Gen, kind: DelegateLongRunInfo['kind'], contextTokens?: number): void {
    if (!this.o.onLongRun || this.disposed || this.closing || gen.longRunReported.has(kind)) return;
    gen.longRunReported.add(kind);
    const now = this.now();
    try {
      this.o.onLongRun(
        {
          kind,
          sessionId: this.o.sessionId ?? '',
          jobId: gen.jobId,
          ...(job.conversationId ? { conversationId: job.conversationId } : {}),
          backend: gen.backendId || job.ctx?.backend.id || 'unknown',
          ...(contextTokens !== undefined ? { contextTokens } : {}),
          elapsedMs: Math.max(0, now - job.runningSince),
          threshold: kind === 'long_context' ? this.longContextTokens : kind === 'silent' ? this.silentJobMs : this.longJobMs,
          description: job.description,
          prompt: gen.prompt || job.originalPrompt,
          at: now,
        },
        job.agent.name,
      );
    } catch { /* 上报失败不影响委派 */ }
  }

  private fullPartial(job: Job): string {
    const parts = [...job.responses];
    if (job.turnText) parts.push(job.turnText);
    return parts.join('\n\n---\n\n');
  }

  /** 出错 / 中断收尾时收集已有输出（已完成回答摘要 + 最近 tail），避免结果正文为空 */
  private collectPartialOutput(job: Job, extraResponse = ''): string {
    const full = this.fullPartial(job).trim();
    const tail = job.tail && job.tail !== job.queuedNote ? job.tail.trim() : '';
    const lastResp = job.lastResponse.trim();
    const extra = extraResponse.trim();
    const sections: string[] = [];
    if (full) {
      sections.push(full);
    } else {
      if (lastResp) sections.push(lastResp);
      if (extra && !sections.some((s) => s.includes(extra))) sections.push(extra);
    }
    if (tail && !sections.some((s) => s.includes(tail))) {
      sections.push(tail);
    }
    return sections.join('\n\n');
  }

  /** 取下一条要发的 prompt：相邻的 steer 追加合并成一条并加前缀 */
  private nextItem(job: Job): { text: string; compact?: 'handoff' | 'resume'; parts: QItem[] } | null {
    const first = job.queue.shift();
    if (!first) return null;
    if (!first.steer) return { text: first.text, parts: [first], ...(first.compact ? { compact: first.compact } : {}) };
    const items = [first];
    while (job.queue[0]?.steer) items.push(job.queue.shift()!);
    return { text: STEER_PREFIX + items.map((i) => i.text).join('\n\n'), parts: items };
  }

  private fireSteer(job: Job): void {
    if (job.steerTimer) {
      clearTimeout(job.steerTimer);
      job.steerTimer = null;
    }
    job.pendingSteer = false;
    // 用户 steer 与宿主压缩同时待发时，先走压缩流程（用户消息保留在队列里，排在续接项之后）
    if (job.pendingCompact) {
      this.fireCompactInterrupt(job);
      return;
    }
    if (isActiveState(job.state) && job.cur && !job.cur.signal.aborted) {
      job.steered.add(job.cur);
      job.cur.abort();
    }
  }

  private scheduleCompactInterrupt(job: Job): void {
    if (job.inProgressTools.size === 0) {
      this.fireCompactInterrupt(job);
    } else if (!job.pendingCompact) {
      job.pendingCompact = true;
      job.compactTimer = setTimeout(() => this.fireCompactInterrupt(job), this.steerWaitMs);
      job.compactTimer.unref?.();
    }
  }

  private fireCompactInterrupt(job: Job): void {
    if (job.compactTimer) {
      clearTimeout(job.compactTimer);
      job.compactTimer = null;
    }
    job.pendingCompact = false;
    if (this.draining) return;
    if (isActiveState(job.state) && job.cur && !job.cur.signal.aborted) {
      if (job.steerTimer) {
        clearTimeout(job.steerTimer);
        job.steerTimer = null;
      }
      job.pendingSteer = false;
      job.compactAborted.add(job.cur);
      job.cur.abort();
    }
  }

  private effectiveRouteDeps(ctx: DelegateCtx, quota: QuotaMemory): RouteDeps | undefined {
    const base = ctx.routeDeps ?? this.o.routeDeps;
    if (!base) return undefined;
    if (base.quota) return base;
    return { ...base, quota: (ref) => quota.check(ref) };
  }

  private inferGroup(backendId: string, accountId?: string, explicit?: DelegateAccountGroup): DelegateAccountGroup | undefined {
    if (explicit) return explicit;
    if (backendId === 'remote') return undefined;
    if (backendId !== 'claude' && isDelegateAccountGroup(backendId)) return backendId;
    if (backendId === 'claude') {
      try {
        const kind = this.o.accountKind?.('claude', accountId ?? 'default');
        if (kind === 'api') return 'api';
        if (kind === 'kiro') return 'kiro';
      } catch { /* ignore */ }
      return 'claude';
    }
    return 'claude';
  }

  private appendFallbackNote(job: Job, note: string): void {
    job.fallbackNote = job.fallbackNote ? `${job.fallbackNote}；${note}` : note;
  }

  private async sleepAbortable(job: Job, gen: Gen, ms: number): Promise<boolean> {
    if (ms <= 0) return this.live(job, gen);
    if (!this.live(job, gen)) return false;
    const ac = new AbortController();
    job.retryAbort = ac;
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        ac.signal.removeEventListener('abort', onAbort);
        if (job.retryAbort === ac) job.retryAbort = null;
        resolve(ok && this.live(job, gen));
      };
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(true), ms);
      timer.unref?.();
      ac.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async buildMigrationFallbackPrompt(job: Job, originalPrompt: string, currentPrompt: string): Promise<string> {
    let entries: Json[] | null = null;
    try {
      entries = (await this.o.readRecord?.(job.toolUseId)) ?? null;
    } catch {
      entries = null;
    }
    const summary = extractTranscriptSummary(entries, {
      extraFiles: [...job.filesChanged],
      extraText: this.fullPartial(job),
    });
    const baseTask = originalPrompt.trim() || currentPrompt.trim();
    const extraFollowUp =
      currentPrompt.trim() && currentPrompt.trim() !== baseTask && currentPrompt.trim() !== RESTART_RESUME_PROMPT
        ? `\n\n当前指令：\n${currentPrompt.trim()}`
        : '';
    if (!summary) {
      return `${baseTask}${extraFollowUp}\n\n（注：原账号会话迁移失败，已在新账号兜底新开会话；请先检查当前工作区进度再继续完成原任务。）`;
    }
    return (
      `${baseTask}${extraFollowUp}\n\n` +
      `[前一会话已完成工作的摘要（会话迁移失败兜底，已在新账号新开会话）]\n${summary}\n\n` +
      `请先检查当前工作区进度，避免重复已完成步骤，从中断处继续完成上述任务。`
    );
  }

  private slotFamily(backendId: string, group?: DelegateAccountGroup): string {
    if (group) return familyForGroup(group);
    return familyForBackend(backendId) ?? backendId;
  }

  private slotLimitFor(ctx: DelegateCtx | null | undefined, family: string, accountId: string): number {
    return ctx?.maxRuns?.(family, accountId) ?? this.limiter.limit;
  }

  /**
   * 运行中换号（失败换号 / 续接预检换号 / 跨类型回退）时，把持有的名额从旧账号转移到新账号。
   * 策略：立即释放旧账号名额，并用 forceAcquire 对新账号做允许临时超额的计数占用。
   * 理由：已在执行中的任务若阻塞等待新账号空位，在两账号互换或新账号满载时会死锁或长时间卡死；
   * forceAcquire 既能及时归还旧账号名额，又如实累加新账号的 active 计数，使后续新委派看到满额并避开。
   */
  private transferSlot(
    job: Job,
    backendId: string,
    accountId: string,
    group: DelegateAccountGroup | undefined,
    ctx: DelegateCtx | null | undefined,
  ): void {
    if (backendId === 'remote') return;
    const held = this.heldSlots.get(job);
    if (!held) return;
    const family = this.slotFamily(backendId, group);
    const nextKey = accountLimiterKey(family, accountId);
    if (held.key === nextKey) return;
    const target = held.target;
    if (this.o.useAccount && (target?.account.family !== family || target.account.id !== accountId)) {
      throw new Error('目标委派账号不可用');
    }
    const release = this.limiter.forceAcquire(nextKey, this.slotLimitFor(ctx, family, accountId));
    held.release();
    held.use?.release();
    held.key = nextKey;
    held.release = release;
    held.account = target?.account;
    held.use = target?.use;
    delete held.target;
  }

  private acquireUse(key: AccountKey): AccountUseLease {
    try {
      const lease = this.o.useAccount?.(key);
      if (lease) return lease;
    } catch { /* 账号库的内部错误不进入任务记录 */ }
    throw new Error('委派账号不可用，请重新选择账号');
  }

  private checkUse(job: Job, backendId: string, id: string, target = false): AccountUseLease | undefined {
    if (!this.o.useAccount || backendId === 'remote') return;
    const held = this.heldSlots.get(job);
    const slot = target ? held?.target : held;
    const key = slot?.account;
    if (!slot?.use || !key || key.family !== familyForBackend(backendId) || key.id !== id) throw new Error('委派账号绑定已变化');
    // 停用后重新启用仍是同一 id。复核只比较代次，不能让旧任务取得新代次。
    const probe = this.acquireUse(key);
    try {
      if (probe.generation !== slot.use.generation) throw new Error('委派账号已变化，请重新续接');
      return slot.use;
    } finally {
      probe.release();
    }
  }

  private holdTarget(job: Job, backendId: string, id: string, group?: DelegateAccountGroup): void {
    if (!this.o.useAccount || backendId === 'remote') return;
    const held = this.heldSlots.get(job);
    const family = familyForBackend(backendId);
    if (!held || !family || family !== this.slotFamily(backendId, group) || held.target) {
      throw new Error('目标委派账号不可用');
    }
    const account = { family, id };
    const use = this.acquireUse(account);
    if (held.key === accountLimiterKey(family, id)) use.release();
    else held.target = { account, use };
  }

  // 候选列表还会过滤未登录等暂时不可用的账号，只有明确移除或停用才禁止原会话续接和迁移。
  private checkResumeAccount(runner: DelegateBackend, id: string, role: '原' | '目标' = '原') {
    const family = familyForBackend(runner.id);
    let disabled, status;
    try {
      disabled = family && this.o.isAccountDisabled?.(family, id);
      if (!disabled) status = runner.accountAvailability?.(id);
    } catch {
      throw new Error(`${role}委派账号状态不可用，请重新选择账号`);
    }
    if (disabled) throw new Error(`${role}委派账号已停用，请重新选择账号`);
    if (status && !status.ok && /账号(?:已移除|不存在|已停用|已禁用|正在清理|清理中)/.test(status.reason ?? '')) {
      throw new Error(`${role}委派账号已移除、停用或清理中，请重新选择账号`);
    }
    return status;
  }

  private async switchAccount(params: {
    job: Job;
    gen: Gen;
    ctx: DelegateCtx;
    runner: DelegateBackend;
    backendId: string;
    group: DelegateAccountGroup;
    fromAccountId: string;
    toAccountId: string;
    rec: DelegateIdRecord | null;
    reasonLabel: string;
    originalPrompt: string;
    currentPrompt: string;
    preservePrompt: boolean;
  }): Promise<{
    rec: DelegateIdRecord;
    prompt: string;
    isNewSession: boolean;
    note: string;
  }> {
    const { job, ctx, runner, backendId, group, fromAccountId, toAccountId, rec, reasonLabel, originalPrompt, currentPrompt, preservePrompt } = params;
    this.checkUse(job, backendId, fromAccountId);
    this.holdTarget(job, backendId, toAccountId, group);
    if (rec?.sessionId && isDelegateBackendId(backendId)) {
      const sessionId = rec.sessionId;
      const checkBinding = () => {
        if (!this.live(job, params.gen)) throw new Error('已取消');
        const bound = this.persistence.getId(job.conversationId);
        if (bound?.sessionId !== sessionId || bound.backend !== backendId || (bound.accountId ?? 'default') !== fromAccountId) {
          throw new Error('委派会话绑定已变化，请重新续接');
        }
        this.checkResumeAccount(runner, fromAccountId);
        this.checkResumeAccount(runner, toAccountId, '目标');
        this.checkUse(job, backendId, fromAccountId);
        this.checkUse(job, backendId, toAccountId, true);
      };
      checkBinding();
      let mig: MigrateResult;
      try {
        const move = { sessionId, cwd: rec.cwd || ctx.cwd, fromAccountId, toAccountId };
        mig = runner.migrate ? await runner.migrate({ ...move, taskId: job.conversationId, parentSessionId: this.o.sessionId })
          : await this.migrateFn(backendId, move);
      } catch {
        throw new Error('委派会话迁移失败，请重新续接');
      }
      checkBinding();
      if (mig.ok) {
        try {
          runner.forgetSession?.(toAccountId, mig.sessionId);
        } catch { /* 缓存清理失败不影响续接 */ }
        checkBinding();
        const updated: DelegateIdRecord = {
          ...rec,
          backend: backendId,
          group,
          accountId: toAccountId,
          sessionId: mig.sessionId,
        };
        this.persistence.saveIdRecord(job.conversationId, updated);
        this.transferSlot(job, backendId, toAccountId, group, ctx);
        return {
          rec: updated,
          prompt: preservePrompt ? currentPrompt : continuationPrompt(reasonLabel),
          isNewSession: false,
          note: `账号 ${fromAccountId} ${reasonLabel}，已切换到账号 ${toAccountId} 续接`,
        };
      }
      // 迁移失败兜底：在新账号新开会话，附前一会话已完成工作摘要
      const fallbackPrompt = await this.buildMigrationFallbackPrompt(job, originalPrompt, currentPrompt);
      checkBinding();
      const resetRec = this.resetBackendSession(job, backendId, group, toAccountId);
      this.transferSlot(job, backendId, toAccountId, group, ctx);
      return {
        rec: resetRec,
        prompt: fallbackPrompt,
        isNewSession: true,
        note: `账号 ${fromAccountId} ${reasonLabel}，会话迁移失败${mig.reason === '源文件不存在' ? '（源文件不存在）' : ''}，已兜底在账号 ${toAccountId} 新开会话继续`,
      };
    }
    const updated: DelegateIdRecord = {
      backend: backendId,
      group,
      accountId: toAccountId,
      agent: rec?.agent ?? job.agent.name,
      cwd: rec?.cwd ?? ctx.cwd,
      createdAt: rec?.createdAt ?? job.startedAt,
      ...((rec?.toolUseId ?? job.toolUseId) ? { toolUseId: rec?.toolUseId ?? job.toolUseId } : {}),
    };
    this.persistence.saveIdRecord(job.conversationId, updated);
    this.transferSlot(job, backendId, toAccountId, group, ctx);
    return {
      rec: updated,
      prompt: currentPrompt,
      isNewSession: true,
      note: `账号 ${fromAccountId} ${reasonLabel}，已切换到账号 ${toAccountId} 重试`,
    };
  }

  private updateRoutedAccount(
    routed: DelegateRouteChoice | null,
    agentName: string,
    nextAcc: string,
    route: SubagentRoute | null,
    deps: RouteDeps | undefined,
  ): DelegateRouteChoice | null {
    if (!routed) return null;
    const effectiveRoute = routed.route ?? route;
    if (!effectiveRoute) return { ...routed, accountId: nextAcc };
    const nextModel = modelForAccount(effectiveRoute, nextAcc, deps);
    const nextDefaults: BackendDefaults = routed.defaults.agents?.[agentName]
      ? {
          ...routed.defaults,
          agents: {
            ...routed.defaults.agents,
            [agentName]: { ...routed.defaults.agents[agentName]!, model: nextModel },
          },
        }
      : { ...routed.defaults, model: nextModel };
    return { ...routed, accountId: nextAcc, defaults: nextDefaults };
  }

  private async loop(job: Job, gen: Gen): Promise<void> {
    let firstInRun = true;
    turn: while (this.live(job, gen)) {
      if (!firstInRun && this.draining && job.queue.length > 0) {
        this.pauseJob(job, gen, 'paused');
        return;
      }
      const item = this.nextItem(job);
      if (!item) break;
      const prompt = item.text;
      const compactPhase = item.compact;
      /** 本条已因宿主压缩触发过：本轮被中断后后端回放的分步用量不再复位 / 重复触发 */
      let compactFiredThisItem = false;
      const ctx = job.ctx!;
      // 新任务指定了目录：任务目录就是它（主会话的 ctx 只作默认）
      const jobCwd = job.cwd || ctx.cwd;
      let rec = await this.persistence.resolveIdRecord(job.conversationId);
      if (!this.live(job, gen)) return;
      const isAttach = firstInRun && gen.attach === true;
      const initialIsNewSession = !rec?.sessionId;
      let isNewSession = initialIsNewSession;
      let backendPrompt = prompt;
      /** 首轮的环境上下文前缀，随系统提示存档 */
      let recordedCtx = '';
      if (!isAttach && isNewSession && firstInRun) {
        const ctxPrefix = await taskContext({
          agent: job.agent,
          cwd: jobCwd,
          configDir: ctx.agents.configDir,
          now: new Date(this.now()),
          ...(this.o.git ? { git: this.o.git } : {}),
        });
        if (!this.live(job, gen)) return;
        recordedCtx = ctxPrefix || '';
        if (ctxPrefix) backendPrompt = `${ctxPrefix}\n\n${prompt}`;
        backendPrompt = injectSkills(backendPrompt, job.skills);
      }
      firstInRun = false;
      // 追加消息真正下发时才发用户事件（原文，不带前缀/上下文）；steer 合并的每条各发一个
      if (job.toolUseId && !this.disposed) {
        const userEvs = item.parts
          .filter((p) => p.visible)
          .map((p) => ({
            type: 'user',
            parent_tool_use_id: job.toolUseId,
            steer: p.steer,
            message: { role: 'user', content: [{ type: 'text', text: p.text }] },
          }));
        if (userEvs.length) this.o.onEvents?.(userEvs);
      }

      job.turnText = '';
      job.tail = '';
      job.inProgressTools.clear();
      job.toolKinds.clear();
      job.pendingSteer = false;
      job.pendingCompact = false;
      job.compacting = compactPhase === 'handoff';
      if (job.steerTimer) {
        clearTimeout(job.steerTimer);
        job.steerTimer = null;
      }
      if (job.compactTimer) {
        clearTimeout(job.compactTimer);
        job.compactTimer = null;
      }
      this.changed();
      const progress = job.progress;
      const toolUseId = job.toolUseId;
      const emit = (evs: Json[]) => {
        if (evs.length && !this.disposed) this.o.onEvents?.(evs);
      };
      const emitCompact = (info: { phase: DelegateCompactPhase; tokens?: number; before?: number; after?: number; detail?: string; note?: string }) => {
        if (!toolUseId || !this.live(job, gen)) return;
        emit([delegateCompactEvent(toolUseId, { ...info, at: this.now() })]);
      };
      // 只读智能体不禁用任何工具（只读只靠提示词）；只传智能体 frontmatter 自己写的 disallowedTools
      const agentDisallowed: string[] = [];
      if (job.agent.disallowedTools?.length) {
        for (const t of job.agent.disallowedTools) {
          if (!agentDisallowed.includes(t)) agentDisallowed.push(t);
        }
      }
      // 新会话优先用 start() 接到时固定的委派路线，不再重读配置；续接沿用记录里的后端与账号（若不可用或额度用完则按规则换账号迁移）。
      let routed: DelegateRouteChoice | null = isNewSession
        ? (gen.hasInitialRouted ? (gen.initialRouted ?? null) : (ctx.route?.(job.agent.name) ?? null))
        : null;
      if (routed?.route) job.persistedRoute = routed.route;
      let fellBack: DelegateFallback | null = null;
      /** 已经走到「改走默认路线」或「同账号默认模型」：之后只剩默认路线链里的下一个类型 */
      let usedDefaultFallback = false;
      /** 同账号默认模型回退只做一次 */
      let usedAccountDefault = false;
      /** 没能开始的账号类型（own = 在类型自己的路线里），换链里下一个类型时避开 */
      const chainFailed: { group: DelegateAccountGroup; own: boolean }[] = [];
      // 类型自己的路线一开始就不可用、直接走了默认：记进路线事件与回退说明（不占「没能开始换默认重跑一次」的机会）
      const skipped: DelegateFallback | null = routed?.skipped
        ? { reason: routed.skipped.reason, from: routed.skipped.from, to: 'default', skipped: true }
        : null;
      const quota = this.o.quota ?? delegateQuota;

      // 已有绑定失效时保留原记录。临时不可用、额度不足仍走原换号规则。
      if (!isNewSession && rec?.sessionId) {
        const origRunner =
          rec.backend === (routed?.backend ?? ctx.backend).id
            ? (routed?.backend ?? ctx.backend)
            : (ctx.backendFor?.(rec.backend) ?? null);
        if (origRunner && origRunner.id !== 'remote') {
          const curAcc = rec.accountId ?? 'default';
          const status = this.checkResumeAccount(origRunner, curAcc);
          const group = this.inferGroup(origRunner.id, curAcc, rec.group);
          if (group && !gen.requestedAccountId && !this.o.run) {
            const deps = this.effectiveRouteDeps(ctx, quota);
            const routeModel = job.persistedRoute?.model ?? null;
            const availOk = status?.ok ?? origRunner.availability?.().ok ?? origRunner.available();
            const listed = deps?.accountsForGroup ? deps.accountsForGroup(group) : null;
            const unlisted = listed !== null && !listed.includes(curAcc);
            const quotaBlock = quota.check({ backend: origRunner.id, accountId: curAcc, model: routeModel });
            if (!availOk || unlisted || quotaBlock) {
              const reasonLabel = unlisted || !availOk ? '未登录或不可用' : '额度已用完';
              const pool = routePool(origRunner.id, routeModel);
              const candidates = accountCandidates(group, { pool, model: routeModel, deps });
              const nextAcc = candidates.find((id) => {
                if (id === curAcc) return false;
                if (job.persistedRoute?.model && modelForAccount(job.persistedRoute, id, deps) === null) return false;
                if (!unlisted && availOk && quotaBlock) {
                  const m = job.persistedRoute ? modelForAccount(job.persistedRoute, id, deps) : routeModel;
                  if (quota.check({ backend: origRunner.id, accountId: id, model: m })) return false;
                }
                return true;
              });
              if (nextAcc) {
                const sw = await this.switchAccount({
                  job,
                  gen,
                  ctx,
                  runner: origRunner,
                  backendId: origRunner.id,
                  group,
                  fromAccountId: curAcc,
                  toAccountId: nextAcc,
                  rec,
                  reasonLabel,
                  originalPrompt: job.originalPrompt || prompt,
                  currentPrompt: backendPrompt,
                  preservePrompt: true,
                });
                if (!this.live(job, gen)) return;
                rec = sw.rec;
                backendPrompt = sw.prompt;
                isNewSession = sw.isNewSession;
                this.appendFallbackNote(job, sw.note);
                job.tail = sw.note;
                this.changed();
              } else {
                // 同类型全部不可用：路线链配了备选时不跨类型迁移，按「账号中途失效」结束
                const info = ctx.chainInfo?.(job.agent.name, group) ?? null;
                if (info?.hasChain) {
                  const st: StaleInfo = { label: groupLabel(group), accounts: [[curAcc, reasonLabel]], next: info.next?.label ?? null };
                  const hasSess = !!this.persistence.getId(job.conversationId)?.sessionId;
                  this.endGen(job, gen, {
                    state: 'error',
                    response: '',
                    error: staleSummary(st, reasonLabel),
                    conv: hasSess ? job.conversationId : null,
                    stale: st,
                  });
                  return;
                }
              }
            }
          }
        }
      }

      const failedAccounts = new Map<string, string>();
      let sameAccountRetries = 0;
      let attemptPrompt = backendPrompt;
      let handoffDone: {
        runner: DelegateBackend;
        backendId: string;
        accountId: string;
        sessionId: string;
        effort: string | null;
      } | null = null;
      attempt: for (;;) {
        const ctl = new AbortController();
        job.cur = ctl;
        const baseBackend = routed?.backend ?? ctx.backend;
        const defaults = routed ? routed.defaults : ctx.defaults;
        let activeBackendId = baseBackend.id;
        /** 这次尝试实际用的账号 / 配置的模型，以及有没有真正开始（catch 里判断能否回退） */
        // 主会话的账号只对 Claude 后端有意义；其它后端没路线账号时就是它的默认账号
        const ctxAccount = baseBackend.id === 'claude' ? ctx.account?.id : undefined;
        const tried = {
          accountId: rec?.sessionId
            ? rec.accountId ?? 'default'
            : rec?.accountId ?? routed?.accountId ?? gen.slotAccountId ?? ctxAccount ?? 'default',
          model: null as string | null,
          /** 后端报上来的实际模型（没配模型时额度记忆按它记） */
          actualModel: null as string | null,
          started: false,
          sawText: false,
        };
        const quotaModel = () => tried.model ?? tried.actualModel;
        // 每次重试或换号都捕获当次的原始租约。迟到结果只跳过额度记忆。
        let attemptUse: AccountUseLease | undefined;
        const quotaCurrent = (accountId: string) => {
          if (!this.o.useAccount) return true;
          if (attemptUse?.generation === undefined) return false;
          try {
            return this.checkUse(job, activeBackendId, accountId) === attemptUse;
          } catch {
            return false;
          }
        };
        let runner = baseBackend;
        let activeGroup = this.inferGroup(activeBackendId, tried.accountId, routed?.group ?? rec?.group);
        let registeredTaskCaller: string | null = null;
        let taskCallerToken: symbol | undefined;
        let registeredProcCaller: string | null = null;
        let procCallerToken: symbol | undefined;
        const parentBrowserCaller = this.o.sessionId ? sessionCallerOf(this.o.sessionId) : undefined;
        const callerLabel = (job.description || job.agent.name || '').trim() || '委派';
        try {
          if (job.conversationId) {
            registeredTaskCaller = browserCallerOf(job.conversationId);
            taskCallerToken = registerBrowserCaller({
              caller: registeredTaskCaller,
              kind: 'delegate',
              conversationId: job.conversationId,
              ...(parentBrowserCaller ? { parentCaller: parentBrowserCaller } : {}),
              label: callerLabel,
            });
          }
          if (!this.o.run && isAttach) {
            const remoteRunner = ctx.backendFor?.('remote');
            if (remoteRunner?.available()) {
              runner = remoteRunner;
            }
          } else if (!this.o.run && rec?.sessionId && rec.backend && rec.backend !== baseBackend.id) {
            const orig = ctx.backendFor?.(rec.backend);
            if (!orig?.available()) {
              throw new BackendError(`创建该委派会话的后端（${rec.backend}）当前不可用，请新建委派`, rec.sessionId, rec.accountId);
            }
            runner = orig;
          }
          activeBackendId = runner.id;
          activeGroup = this.inferGroup(activeBackendId, tried.accountId, routed?.group ?? rec?.group);
          gen.backendId = activeBackendId;
          gen.activeRunner = runner;
          gen.activeAccountId = tried.accountId;
          gen.activeBackendSessionId = rec?.sessionId ?? '';
          gen.activePid = null;
          const monStartedTools = new Set<string>();
          const monBgTools = new Set<string>();
          const turnSeenTools = new Set<string>();
          let turnUsagePoints = 0;
          const emitWarn = (message: string) => {
            if (!toolUseId || !this.live(job, gen)) return;
            emit([delegateWarnEvent(toolUseId, message, this.now())]);
          };
          const { resolvedDefaults, fallbackEffort } = isNewSession
            ? runDefaults(job.agent, activeBackendId, defaults, routed?.accountDefault === true)
            : { resolvedDefaults: undefined, fallbackEffort: undefined };
          const resume: BackendRunOptions['resume'] =
            !isNewSession && job.persistedRoute && job.persistedRoute.backend === activeBackendId
              ? {
                  model: modelForAccount(job.persistedRoute, tried.accountId, this.effectiveRouteDeps(ctx, quota)),
                  effort: job.persistedRoute.effort,
                }
              : undefined;
          tried.model = resolvedDefaults?.model ?? resume?.model ?? null;
          if (routed?.chainSkipped?.length && !fellBack && !job.fallbackNote) {
            const skippedText = routed.chainSkipped.map((c) => `${groupLabel(c.group)}（${c.reason}）`).join('、');
            job.fallbackNote = `${skippedText} 暂不可用，已改用备选账号类型 ${groupLabel(activeGroup ?? routed.group ?? 'claude')}`;
          } else if (skipped && !fellBack && !job.fallbackNote) {
            const target = routeText({ backend: runner.id, accountId: tried.accountId, model: tried.model });
            job.fallbackNote = `${routeText(skipped.from)} 暂不可用（${skipped.reason}），已改用默认路线 ${target}`;
          }
          let currentAccountId = tried.accountId;
          let currentBackendSessionId = rec?.sessionId ?? '';
          let currentEffort: string | null = resolvedDefaults?.effort ?? fallbackEffort ?? resume?.effort ?? null;
          // 告诉前端（并写进过程记录）这次委派实际用的后端 / 账号 / 模型：设置以后再改，已派出的委派仍按这里显示
          let routeModel: string | null = resolvedDefaults?.model ?? resume?.model ?? null;
          const emitRoute = () => {
            if (!toolUseId || !this.live(job, gen)) return;
            const ev = delegateRouteEvent(toolUseId, {
              backend: activeBackendId,
              accountId: currentAccountId,
              model: routeModel,
              effort: currentEffort,
              ...(fellBack || skipped ? { fallback: (fellBack ?? skipped)! } : {}),
            });
            const key = JSON.stringify(ev);
            if (key === gen.lastRouteKey) return;
            gen.lastRouteKey = key;
            const rr = delegateRouteOf(ev);
            if (rr) {
              job.runRoute = rr;
              this.persistence.schedulePersist(false);
            }
            emit([ev]);
          };
          emitRoute();
          const evolveCli = this.o.evolveEnabled?.() ? currentEvolveWrapper() : null;
          // 新会话首轮：把系统提示各段存进过程记录（续接轮不再写；回退重试同一轮只写一次）
          if (isNewSession && !isAttach && toolUseId && !job.promptRecorded && this.live(job, gen)) {
            job.promptRecorded = true;
            try {
              emit([
                delegatePromptEvent(toolUseId, {
                  backend: activeBackendId,
                  agentName: job.agent.name,
                  agentPrompt: job.agent.prompt,
                  notes: systemNotesText(),
                  global: readGlobalInjection('sub').trim(),
                  ...(evolveCli ? { report: execIssueText('sub', evolveCli) } : {}),
                  context: recordedCtx,
                  skills: job.skills.map((sk) => ({ name: sk.name, body: this.o.authorizeSkill ? '' : sk.body })),
                }),
              ]);
            } catch { /* 存档失败不影响委派 */ }
          }
          const resolveAccountKind = (backend: LedgerBackend, accId: string): LedgerAccountKind => {
            try {
              return this.o.accountKind?.(backend, accId) ?? 'subscription';
            } catch {
              return 'subscription';
            }
          };
          // 主代理配置的 MCP 按后端能接收的类型带上（Claude 走配置空间同步，这里为空）；读失败不影响委派
          let syncedMcp: SyncedMcp[] = [];
          try {
            syncedMcp = mcpServersFor(activeBackendId, readMainMcpServers({ cwd: jobCwd, accountDir: ctx.account?.dir ?? null }));
          } catch { /* ignore */ }
          const opts: BackendRunOptions = {
            cwd: jobCwd,
            ...(job.cwdExplicit ? { cwdExplicit: true } : {}),
            prompt: attemptPrompt,
            ...(rec?.sessionId
              ? { sessionId: rec.sessionId, accountId: rec.accountId ?? tried.accountId }
              : routed
                ? { routeAccountId: routed.accountId }
                : rec?.accountId
                  ? { routeAccountId: rec.accountId }
                  : {}),
            ...(ctx.account ? { account: ctx.account } : {}),
            ...(this.o.sessionId ? { parentSessionId: this.o.sessionId } : {}),
            ...(ctx.readOnly ? { readOnly: true } : {}),
            ...(isReadOnly(job.agent) ? { agentReadOnly: true } : {}),
            ...(job.agent.tools !== undefined ? { tools: job.agent.tools } : {}),
            ...(agentDisallowed.length ? { disallowedTools: agentDisallowed } : {}),
            systemPrompt: agentSystemPrompt(job.restored ? resolveRecordedAgent(ctx, rec?.agent) : job.agent, evolveCli),
            ...(resolvedDefaults ? { defaults: resolvedDefaults } : {}),
            ...(fallbackEffort ? { effort: fallbackEffort } : {}),
            ...(resume ? { resume } : {}),
            ...(syncedMcp.length ? { mcpServers: syncedMcp } : {}),
            ...(activeBackendId === 'remote'
              ? {
                  origin: {
                    sessionId: this.o.sessionId ?? '',
                    title: this.o.sessionId ? (this.o.titleOf?.(this.o.sessionId) ?? '') : '',
                  },
                }
              : {}),
            ...(job.conversationId ? { taskId: job.conversationId } : {}),
            ...(isAttach ? { attach: true } : {}),
            signal: ctl.signal,
            onStopEvidence: value => {
              // 取消后这一轮会先返回（cur 已清空），引擎的停止确认随后才到
              if (job.gen !== gen || (job.cur && job.cur !== ctl) || !ctl.signal.aborted || job.state !== 'stopped') return;
              if (gen.stopEvidence && gen.stopEvidence !== 'pending') return;
              gen.stopEvidence = value;
              this.changed();
            },
            onPid: (pid) => {
              if (job.gen === gen && Number.isInteger(pid) && pid > 0) {
                gen.activePid = pid;
                this.markRunning(job, gen);
              }
            },
            onSession: (backendSessionId, accountId) => {
              currentBackendSessionId = backendSessionId;
              if (accountId) currentAccountId = tried.accountId = accountId;
              if (job.gen !== gen) return;
              gen.activeBackendSessionId = backendSessionId;
              if (accountId) gen.activeAccountId = accountId;
              // 池化后端（ACP / Codex）拿到进程后，把进程级 caller 登记到本任务；Codex 有 taskId 时线程级已覆盖，不抢占主反查
              try {
                const pInfo = runner.processFor?.(backendSessionId, accountId || tried.accountId || undefined);
                if (pInfo?.browserCaller && pInfo.browserCaller !== registeredTaskCaller) {
                  if (registeredProcCaller && registeredProcCaller !== pInfo.browserCaller) {
                    unregisterBrowserCaller(registeredProcCaller, procCallerToken);
                  }
                  registeredProcCaller = pInfo.browserCaller;
                  const procEntry = {
                    caller: registeredProcCaller,
                    kind: 'delegate' as const,
                    ...(job.conversationId ? { conversationId: job.conversationId } : {}),
                    ...(parentBrowserCaller ? { parentCaller: parentBrowserCaller } : {}),
                    label: callerLabel,
                  };
                  procCallerToken = registerBrowserCaller(procEntry);
                  if (activeBackendId === 'codex' && registeredTaskCaller && job.conversationId) {
                    // Codex 有 taskId 时实际生效的是任务级 caller，重新置顶保证按 conversationId 反查返回任务级 caller
                    taskCallerToken = registerBrowserCaller({
                      caller: registeredTaskCaller,
                      kind: 'delegate',
                      conversationId: job.conversationId,
                      ...(parentBrowserCaller ? { parentCaller: parentBrowserCaller } : {}),
                      label: callerLabel,
                    });
                  }
                }
              } catch { /* ignore */ }
              this.markRunning(job, gen);
              emitRoute();
              this.recordBackendSession(job, backendSessionId, accountId ?? gen.requestedAccountId, activeBackendId, activeGroup);
            },
            onUpdate: (u: Json) => {
              if (!this.live(job, gen)) return;
              this.markRunning(job, gen);
              if (progress) emit(progress.push(u));
              const su = u?.sessionUpdate;
              // 有思考 / 工具调用 / 回答文字就算已经开始（只有用量事件不算）；回答文字是不是其实就是报错，出错时再看 replyIsError
              if (su === 'tool_call' || su === 'tool_call_update' || su === 'agent_thought_chunk') tried.started = true;
              else if (su === 'agent_message_chunk' && typeof u?.content?.text === 'string' && u.content.text.trim()) tried.sawText = true;
              if (su === 'tool_call' || su === 'tool_call_update') {
                const callId = u.toolCallId != null ? String(u.toolCallId) : '';
                if (callId && typeof u.kind === 'string') job.toolKinds.set(callId, u.kind);
                const kind = typeof u.kind === 'string' ? u.kind : (callId ? job.toolKinds.get(callId) : undefined);
                // 仅收集工具结构化上报的文件变更（kind 为 edit/delete/move 的 locations[].path）；shell 命令改的文件无法覆盖
                if (kind && FILE_CHANGE_KINDS.has(kind) && Array.isArray(u.locations)) {
                  for (const loc of u.locations) {
                    const rawPath = typeof loc?.path === 'string' ? loc.path.trim() : '';
                    if (!rawPath) continue;
                    job.filesChanged.add(normFilePath(rawPath, ctx.cwd));
                  }
                }
                if (callId) {
                  if (isRunInBackgroundInput(u)) monBgTools.add(callId);
                  const isTerminal =
                    u.status === 'completed' ||
                    u.status === 'failed' ||
                    u.status === 'backgrounded' ||
                    u.status === 'cancelled' ||
                    u.status === 'canceled';
                  if (isTerminal) {
                    job.inProgressTools.delete(callId);
                    if (this.draining && job.drainPendingCancel && job.inProgressTools.size === 0) {
                      this.scheduleDrainCancel(job, gen, ctl);
                    } else if (job.pendingCompact && job.inProgressTools.size === 0) {
                      this.fireCompactInterrupt(job);
                    } else if (job.pendingSteer && job.inProgressTools.size === 0) {
                      this.fireSteer(job);
                    }
                  } else {
                    job.inProgressTools.add(callId);
                    if (this.draining) job.drainPendingCancel = true;
                  }
                  if (su === 'tool_call') {
                    if (gen.firstToolAt === undefined) gen.firstToolAt = Date.now();
                    if (!turnSeenTools.has(callId)) {
                      turnSeenTools.add(callId);
                      job.toolCalls += 1;
                      this.persistence.schedulePersist(false);
                    }
                  }
                  const isBgEnd = u.status === 'backgrounded' || (u.status === 'completed' && monBgTools.has(callId));
                  const isCancelledEnd = u.status === 'cancelled' || u.status === 'canceled';
                  if (isBgEnd || isCancelledEnd) gen.hadCancelledOrBackgrounded = true;
                  const mon = this.o.monitor;
                  if (mon) {
                    const monId = `${gen.jobId}:${callId}`;
                    const summary = toolSummaryFromUpdate(u);
                    if (su === 'tool_call') {
                      if (!monStartedTools.has(callId)) {
                        monStartedTools.add(callId);
                        mon.start({
                          id: monId,
                          sessionId: this.o.sessionId ?? '',
                          scope: 'delegate',
                          jobId: gen.jobId,
                          conversationId: job.conversationId,
                          backend: activeBackendId,
                          agent: job.agent.name,
                          tool: toolNameFromUpdate(u),
                          summary,
                        });
                      } else if (summary) {
                        mon.update(monId, { summary });
                      }
                    } else if (summary) {
                      mon.update(monId, { summary });
                    }
                    if (isBgEnd) mon.end(monId, 'backgrounded');
                    else if (isCancelledEnd) mon.end(monId, 'cancelled');
                    else if (u.status === 'completed') mon.end(monId, 'ok');
                    else if (u.status === 'failed') mon.end(monId, 'error', toolErrorFromUpdate(u));
                  }
                }
              }
              const t = u?.content?.type === 'text' && typeof u.content.text === 'string' ? u.content.text : '';
              if (su === 'agent_message_chunk' && t) {
                job.turnText += t;
                if (job.turnText.length > TURN_TEXT_MAX) job.turnText = job.turnText.slice(-TURN_TEXT_MAX);
                job.tail = job.turnText.slice(-TAIL_MAX);
                this.tailChanged(job);
              }
            },
            onModel: (m: { model: string; effort?: string | null }) => {
              if (m.effort !== undefined) currentEffort = m.effort ?? null;
              if (m.model) routeModel = tried.actualModel = m.model;
              this.markRunning(job, gen);
              emitRoute();
              if (!progress || !this.live(job, gen)) return;
              progress.model = m.model;
              emit([agentParamsEvent(toolUseId, m.model, m.effort)]);
            },
            onUsage: (point: CachePoint, win: number | null, extra?: { reasoning?: number }) => {
              turnUsagePoints++;
              const at = point.at ?? this.now();
              // 账本采集始终生效（即使无 progress / onEvents）；异常绝不外传
              if (isLedgerBackend(activeBackendId)) {
                recordDelegateUsage(point, {
                  backend: activeBackendId,
                  account: currentAccountId,
                  accountKind: resolveAccountKind(activeBackendId, currentAccountId),
                  session: this.o.sessionId ?? null,
                  agent: job.agent.name,
                  toolUseId: toolUseId || null,
                  backendSessionId: currentBackendSessionId || null,
                  effort: currentEffort,
                  reasoning: extra?.reasoning,
                  at,
                });
              }
              if (job.gen === gen) {
                this.markRunning(job, gen);
                this.addUsage(job, point);
                const ctxTokens = contextTokensOf(point);
                if (ctxTokens !== undefined) {
                  job.lastContextTokens = ctxTokens;
                  if (gen.peakContextTokens === undefined || ctxTokens > gen.peakContextTokens) {
                    gen.peakContextTokens = ctxTokens;
                  }
                  if (this.live(job, gen) && ctxTokens > this.longContextTokens) {
                    this.reportLongRun(job, gen, 'long_context', ctxTokens);
                  }
                  const compactThreshold = delegateCompactTokens();
                  if (ctxTokens < compactThreshold) {
                    if (compactPhase !== 'handoff' && !compactFiredThisItem && job.compactAwaitDrop) job.compactAwaitDrop = false;
                  } else if (
                    this.live(job, gen) &&
                    !this.draining &&
                    compactPhase !== 'handoff' &&
                    typeof runner.compact === 'function' &&
                    !job.compactDisabled &&
                    !job.compactAwaitDrop &&
                    !job.pendingCompact &&
                    !compactFiredThisItem
                  ) {
                    compactFiredThisItem = true;
                    job.compactAwaitDrop = true;
                    emitCompact({ phase: 'triggered', tokens: ctxTokens });
                    this.scheduleCompactInterrupt(job);
                  }
                }
                if (this.live(job, gen) && job.lastContextTokens !== undefined && job.lastContextTokens > this.warnTokens) this.warn(job, 'tokens');
              }
              // 前端事件逻辑严格保持原有条件（有 progress 且当前代存活）
              if (!progress || !this.live(job, gen)) return;
              const mapped: CachePoint = {
                ...point,
                ...(point.tools?.length ? { tools: point.tools.map((id) => delegateToolId(toolUseId, id)) } : {}),
                at,
              };
              emit([cosyeeUsageEvent(toolUseId, mapped, win ?? undefined)]);
            },
            onWarn: (message: string) => {
              emitWarn(message);
            },
          };
          if (!this.live(job, gen)) return;
          if (this.o.useAccount && runner.id !== 'remote') {
            try {
              attemptUse = this.checkUse(job, runner.id, tried.accountId);
              if (!opts.sessionId) opts.routeAccountId = tried.accountId;
            } catch {
              this.endGen(job, gen, { state: 'error', response: '', error: '委派账号不可用，请重新选择账号', conv: job.conversationId });
              return;
            }
          }
          const captured = compactPhase === 'handoff' && opts.sessionId
            ? { accountId: tried.accountId, sessionId: opts.sessionId, backend: runner.id }
            : null;
          let changed = false;
          if (captured) {
            const onSession = opts.onSession;
            opts.onSession = (sid, account) => {
              if (sid !== captured.sessionId || (account && account !== captured.accountId)) {
                changed = true;
                return;
              }
              onSession?.(sid, account);
            };
          }
          const authorize = this.o.authorizeSkill;
          if (authorize && isNewSession && !isAttach && job.skills.length) {
            let valid = false;
            try {
              valid = runner.id !== 'remote' && job.skills.every(sk =>
                !!sk.capabilityVersion && authorize(sk.name, jobCwd) === sk.capabilityVersion);
            } catch { /* 复核异常同样终止，不进入后端重试或回退 */ }
            if (!valid) {
              this.endGen(job, gen, { state: 'error', response: '', error: '委派技能权限或内容已变化，没有发送', conv: job.conversationId });
              return;
            }
          }
          const r: BackendResult = await (this.o.run ? this.o.run(opts) : runner.run(opts));
          if (captured && this.live(job, gen) && (changed || runner.id !== captured.backend ||
              (r.accountId ?? currentAccountId) !== captured.accountId ||
              (r.sessionId || currentBackendSessionId) !== captured.sessionId)) {
            this.endGen(job, gen, { state: 'error', response: '', error: '委派交接会话已变化', conv: job.conversationId });
            return;
          }
          if (r.accountId) currentAccountId = tried.accountId = r.accountId;
          if (job.gen === gen) {
            if (r.sessionId) gen.activeBackendSessionId = r.sessionId;
            if (r.accountId) gen.activeAccountId = r.accountId;
          }
          emitRoute();
          if (activeBackendId === 'kirocli' || (activeBackendId === 'claude' && resolveAccountKind('claude', currentAccountId) === 'kiro')) {
            try {
              this.o.onKiroTurnEnd?.(currentAccountId);
            } catch { /* ignore */ }
          }
          if (!this.live(job, gen)) {
            if (this.closing) this.stopJob(job, 'abort', true);
            return;
          }
          this.recordBackendSession(job, r.sessionId, r.accountId ?? currentAccountId, activeBackendId, activeGroup);
          // 排空协议级取消后后端正常返回（如 stopReason='cancelled'）：置 paused 并立即落盘，不走错误/完成通知与失败分类
          if (job.drainAborted.has(ctl) && r.stopReason !== 'end_turn') {
            this.pauseJob(job, gen, 'paused');
            return;
          }
          const extraTools = Math.max(0, r.toolCalls - turnSeenTools.size);
          if (extraTools > 0) job.toolCalls += extraTools;
          const tok = extractTotalTokens(r.usage);
          if (tok !== undefined) job.totalTokens = (job.totalTokens ?? 0) + tok;
          // 排队的追加会接着跑新的 prompt：前面的回答也要留在最终结果里
          const reply = r.response || job.turnText;
          const normalEnd = r.stopReason === 'end_turn' || TRUNCATED.has(r.stopReason);
          const warnIfZeroUsage = () => {
            if (turnUsagePoints > 0) return;
            if (!tried.started && !tried.sawText && r.toolCalls === 0 && !reply.trim()) return;
            emitWarn(
              `本轮有模型输出或工具调用但零用量点（backend=${activeBackendId}, account=${currentAccountId}, model=${routeModel ?? 'unknown'}, session=${r.sessionId || currentBackendSessionId || 'unknown'}）`,
            );
          };
          // 宿主压缩打断后后端按取消 / 其它原因收尾（没抛错）：保留已产出文字，插交接轮到队首
          if (job.compactAborted.has(ctl) && r.stopReason !== 'end_turn') {
            warnIfZeroUsage();
            if (reply.trim()) {
              job.responses.push(`${reply}\n\n(interrupted for context compaction)`);
              job.lastResponse = job.responses.join('\n\n---\n\n');
            }
            if (this.draining) {
              this.pauseJob(job, gen, 'paused');
              return;
            }
            job.queue.unshift({ text: COMPACT_HANDOFF_PROMPT, steer: false, compact: 'handoff' });
            this.persistence.schedulePersist(false);
            continue turn;
          }
          // steer 打断后后端按取消 / 其它原因收尾（没抛错）：同样当作被打断，接着发新消息
          if (job.steered.has(ctl) && r.stopReason !== 'end_turn') {
            warnIfZeroUsage();
            if (reply.trim()) {
              job.responses.push(`${reply}\n\n(interrupted by a new message)`);
              job.lastResponse = job.responses.join('\n\n---\n\n');
            }
            continue turn;
          }
          // 不是我们取消的「cancelled」（CLI 自己的取消竞态 / Codex interrupted）：什么都没做就按没能开始处理，可以重试或回退
          if (r.stopReason === 'cancelled' && !ctl.signal.aborted && r.toolCalls === 0 && !tried.started && job.responses.length === 0) {
            throw new BackendError(
              reply.trim() ? `后端中途取消了这一轮：${reply.trim().slice(0, 500)}` : '后端中途取消了这一轮，没有返回内容',
              r.sessionId || undefined,
              r.accountId,
              { replyIsError: true },
            );
          }
          if (normalEnd && r.toolCalls === 0 && !tried.started) {
            // 一上来就结束、什么也没给：当作没能开始（可以重试或回退）
            if (!reply.trim() && initialIsNewSession && job.responses.length === 0) {
              throw new BackendError('后端没有返回任何内容就结束了', r.sessionId || undefined, r.accountId, { replyIsError: true });
            }
            // 回答其实就是后端的报错（额度用完 / 未登录 / 限流等）：按出错处理
            if (reply.trim() && isErrorReply(activeBackendId, reply, quotaModel(), this.now())) {
              throw new BackendError(reply.trim(), r.sessionId || undefined, r.accountId, { replyIsError: true });
            }
          }
          warnIfZeroUsage();
          if (!normalEnd) {
            throw new BackendError(
              `委派任务异常结束（${r.stopReason}）${r.response ? `：${r.response}` : ''}`,
              r.sessionId || undefined,
              r.accountId ?? currentAccountId,
            );
          }
          if (compactPhase === 'handoff') {
            // 交接轮回答不并入 job.responses（不进最终结果），保存为 job.compactNote 随任务持久化
            job.compactNote = reply.trim();
            this.persistence.schedulePersist(true);
            emitCompact({ phase: 'handoff', note: job.compactNote });
            handoffDone = {
              runner,
              backendId: activeBackendId,
              accountId: captured?.accountId ?? r.accountId ?? currentAccountId,
              sessionId: captured?.sessionId ?? (r.sessionId || currentBackendSessionId || ''),
              effort: currentEffort,
            };
          } else {
            if (reply) job.responses.push(reply);
            job.lastResponse = job.responses.join('\n\n---\n\n');
            job.lastStop = r.stopReason;
            job.tail = reply.slice(-TAIL_MAX);
          }
          // 正常跑完：这个账号（这个模型所在的额度池）之前记下的「额度用完」作废
          if (activeBackendId !== 'remote' && r.stopReason !== 'refusal' && quotaCurrent(currentAccountId)) {
            quota.noteSuccess(activeBackendId, currentAccountId, quotaModel());
          }
        } catch (e) {
          if (!this.live(job, gen)) {
            if (this.closing) this.stopJob(job, 'abort', true);
            return;
          }
          // 排空协议级取消（工具终态后触发）：保留后端会话 id，置 paused 并立即落盘，不进失败分类/换号/通知
          if (job.drainAborted.has(ctl)) {
            const failedAccId = (e instanceof BackendError && e.accountId) || tried.accountId;
            if (e instanceof BackendError && e.sessionId) {
              if (job.gen === gen) gen.activeBackendSessionId = e.sessionId;
              this.recordBackendSession(job, e.sessionId, failedAccId, activeBackendId, activeGroup);
            }
            this.pauseJob(job, gen, 'paused');
            return;
          }
          const msg = errMsg(e);
          // 宿主压缩打断（不管后端报的是「已取消」还是别的）：保留打断前已产出的文字，插交接轮到队首
          if (job.compactAborted.has(ctl)) {
            const abortedAccId = (e instanceof BackendError && e.accountId) || tried.accountId;
            if (e instanceof BackendError && e.sessionId) {
              if (job.gen === gen) gen.activeBackendSessionId = e.sessionId;
              this.recordBackendSession(job, e.sessionId, abortedAccId, activeBackendId, activeGroup);
            }
            if (job.turnText.trim()) {
              job.responses.push(`${job.turnText}\n\n(interrupted for context compaction)`);
              job.lastResponse = job.responses.join('\n\n---\n\n');
            }
            if (this.draining) {
              this.pauseJob(job, gen, 'paused');
              return;
            }
            job.queue.unshift({ text: COMPACT_HANDOFF_PROMPT, steer: false, compact: 'handoff' });
            this.persistence.schedulePersist(false);
            continue turn;
          }
          // steer 打断（不管后端报的是「已取消」还是别的）：保留打断前已产出的文字，再进入下一轮
          if (job.steered.has(ctl)) {
            if (job.turnText.trim()) {
              job.responses.push(`${job.turnText}\n\n(interrupted by a new message)`);
              job.lastResponse = job.responses.join('\n\n---\n\n');
            }
            continue turn;
          }
          const failedAccId = (e instanceof BackendError && e.accountId) || tried.accountId;
          if (e instanceof BackendError && e.sessionId) {
            if (job.gen === gen) gen.activeBackendSessionId = e.sessionId;
            this.recordBackendSession(job, e.sessionId, failedAccId, activeBackendId, activeGroup);
          }
          rec = this.persistence.getId(job.conversationId) ?? rec;

          const now = this.now();
          const cls = classifyFailure({
            backend: activeBackendId,
            message: msg,
            model: quotaModel(),
            now,
            aborted: ctl.signal.aborted,
            ...(e instanceof BackendError && e.setup && { setup: e.setup }),
          });

          // rate_limit 若 resetsAt 超过 2 分钟，按 quota 处理
          const rateLimitTooLong =
            cls.kind === 'rate_limit' && cls.resetsAt !== null && cls.resetsAt - now > this.rateLimitMaxWaitMs;
          const effectiveKind = rateLimitTooLong ? 'quota' : cls.kind;
          const reasonLabel = rateLimitTooLong ? '限流等待过长' : cls.label;

          // 记额度（quota / auth 沿用 quota.noteFailure；rate_limit 超 2 分钟直接记 quota）
          if (activeBackendId !== 'remote' && effectiveKind !== 'cancelled' && quotaCurrent(failedAccId)) {
            try {
              const noted = quota.noteFailure(activeBackendId, failedAccId, quotaModel(), msg);
              if (rateLimitTooLong && !noted && quotaCurrent(failedAccId)) {
                quota.record({
                  backend: activeBackendId,
                  accountId: failedAccId,
                  pool: routePool(activeBackendId, quotaModel()),
                  resetsAt: cls.resetsAt,
                  source: 'error',
                });
              }
            } catch { /* 记忆出错不影响委派 */ }
          }

          // 1) transient / rate_limit（resetsAt 在 2 分钟内或未知）：同账号同会话退避重试最多 3 次（remote 自带 WS 重连，不走账号重试）
          if (activeBackendId !== 'remote' && (effectiveKind === 'transient' || effectiveKind === 'rate_limit') && sameAccountRetries < MAX_SAME_ACCOUNT_RETRIES) {
            const waitMs =
              effectiveKind === 'rate_limit' && cls.resetsAt !== null && cls.resetsAt > now
                ? Math.min(this.rateLimitMaxWaitMs, cls.resetsAt - now)
                : (this.retryDelaysMs[Math.min(sameAccountRetries, this.retryDelaysMs.length - 1)] ?? 60_000);
            sameAccountRetries++;
            gen.retries++;
            const waitSec = Math.max(1, Math.ceil(waitMs / 1000));
            const retryNote = `账号 ${failedAccId} ${reasonLabel}，${waitSec}s 后第 ${sameAccountRetries} 次重试`;
            this.appendFallbackNote(job, retryNote);
            job.tail = retryNote;
            this.changed();
            const okToContinue = await this.sleepAbortable(job, gen, waitMs);
            if (!okToContinue) return;
            if (rec?.sessionId) {
              this.checkResumeAccount(runner, rec.accountId ?? 'default');
              isNewSession = false;
              attemptPrompt = continuationPrompt(reasonLabel);
            }
            job.turnText = '';
            continue attempt;
          }

          // 2) quota / auth / transient 重试 3 次仍失败 → 同类型换账号（remote 无账号体系，跳过）
          if (
            !gen.requestedAccountId &&
            activeBackendId !== 'remote' &&
            activeGroup &&
            (effectiveKind === 'quota' || effectiveKind === 'auth' || effectiveKind === 'transient' || effectiveKind === 'rate_limit')
          ) {
            failedAccounts.set(failedAccId, msg);
            const deps = this.effectiveRouteDeps(ctx, quota);
            const currentRoute = routed?.route ?? job.persistedRoute;
            const pool = routePool(activeBackendId, quotaModel());
            const candidates = accountCandidates(activeGroup, { pool, model: currentRoute?.model ?? quotaModel(), deps });
            const nextAcc = candidates.find((id) => {
              if (failedAccounts.has(id)) return false;
              if (currentRoute?.model && modelForAccount(currentRoute, id, deps) === null) return false;
              return true;
            });
            if (nextAcc) {
              sameAccountRetries = 0;
              gen.retries++;
              const sw = await this.switchAccount({
                job,
                gen,
                ctx,
                runner,
                backendId: activeBackendId,
                group: activeGroup,
                fromAccountId: failedAccId,
                toAccountId: nextAcc,
                rec,
                reasonLabel,
                originalPrompt: job.originalPrompt || prompt,
                currentPrompt: backendPrompt,
                preservePrompt: false,
              });
              if (!this.live(job, gen)) return;
              rec = sw.rec;
              attemptPrompt = sw.prompt;
              isNewSession = sw.isNewSession;
              routed = this.updateRoutedAccount(routed, job.agent.name, nextAcc, currentRoute, deps);
              this.appendFallbackNote(job, sw.note);
              job.tail = sw.note;
              this.changed();
              job.turnText = '';
              continue attempt;
            }
          }

          // 3) 同类型全部账号失败（或 fatal 且未开始）：保留现有「类型自己的路线 → 默认路线 / 账号默认模型」回退，仅在还没产出时做
          const replyIsError = e instanceof BackendError && e.replyIsError;
          const notStarted = !tried.started && (!tried.sawText || replyIsError);
          const startFailed =
            activeBackendId !== 'remote' &&
            initialIsNewSession &&
            job.responses.length === 0 &&
            notStarted &&
            effectiveKind !== 'cancelled' &&
            !ctl.signal.aborted &&
            msg !== '已取消';
          if (!gen.requestedAccountId && startFailed && !usedAccountDefault) {
            const failed = { backend: activeBackendId, accountId: failedAccId, model: tried.model };
            const ranOwn = routed?.own ?? !skipped;
            if (activeGroup) chainFailed.push({ group: activeGroup, own: ranOwn });
            const fbOpts = {
              ...(skipped || routed?.own === false ? { onDefault: true } : {}),
              ...(ctx.chainInfo && chainFailed.length ? { failed: [...chainFailed] } : {}),
              ...(usedDefaultFallback ? { afterDefault: true } : {}),
            };
            const fb = ctx.fallbackRoute?.(job.agent.name, Object.keys(fbOpts).length ? fbOpts : undefined) ?? null;
            const fbModel = fb ? (runDefaults(job.agent, fb.backend.id, fb.defaults, fb.accountDefault === true).resolvedDefaults?.model ?? null) : null;
            const fbKind = fb ? (fb.fallbackKind ?? (fb.accountDefault ? 'accountDefault' : 'default')) : null;
            // 兼容没带 fallbackKind 的旧回调：它们只有「默认路线 / 账号默认」一次机会
            const legacyUsed = fb && !fb.fallbackKind && usedDefaultFallback;
            if (fb && !legacyUsed && !(fb.backend.id === failed.backend && fb.accountId === failed.accountId && fbModel === failed.model)) {
              fellBack = { reason: msg, from: failed, to: fbKind === 'accountDefault' ? 'accountDefault' : fbKind === 'chain' ? 'chain' : 'default' };
              const target = routeText({ backend: fb.backend.id, accountId: fb.accountId, model: fbModel });
              const what = fbKind === 'accountDefault' ? '同账号的默认模型' : fbKind === 'chain' ? `备选账号类型 ${groupLabel(fb.group ?? activeGroup ?? 'claude')}` : '默认路线';
              job.fallbackNote = `${routeText(failed)} 没能开始（${msg}），已改用${what} ${target} 重新运行`;
              if (fbKind === 'accountDefault') usedAccountDefault = true;
              if (fbKind === 'default' || fbKind === 'accountDefault') usedDefaultFallback = true;
              this.holdTarget(job, fb.backend.id, fb.accountId, fb.group);
              rec = this.resetBackendSession(job, fb.backend.id, fb.group, fb.accountId);
              this.transferSlot(job, fb.backend.id, fb.accountId, fb.group, ctx);
              routed = fb.own === undefined ? { ...fb, own: false } : fb;
              if (fb.route) job.persistedRoute = fb.route;
              isNewSession = true;
              attemptPrompt = backendPrompt;
              failedAccounts.clear();
              sameAccountRetries = 0;
              gen.retries++;
              job.turnText = '';
              job.tail = '';
              continue attempt;
            }
          }

          // 任务中途失败（已有输出 / 工具调用后断掉）且同类型账号都失效：路线链配了备选时不跨类型，按「账号中途失效」结束
          let stale: StaleInfo | undefined;
          const accountClass = effectiveKind === 'quota' || effectiveKind === 'auth' || effectiveKind === 'transient' || effectiveKind === 'rate_limit';
          if (!gen.requestedAccountId && !startFailed && activeBackendId !== 'remote' && activeGroup && accountClass) {
            const info = ctx.chainInfo?.(job.agent.name, activeGroup) ?? null;
            if (info?.hasChain) {
              const accounts = [...failedAccounts.entries()];
              if (!accounts.length) accounts.push([failedAccId, msg]);
              stale = { label: groupLabel(activeGroup), accounts, next: info.next?.label ?? null };
            }
          }

          const hasSession = !!this.persistence.getId(job.conversationId)?.sessionId;
          const conv = e instanceof BackendError ? (e.sessionId ? job.conversationId : null) : hasSession ? job.conversationId : null;
          let error = msg;
          if (failedAccounts.size > 1) {
            const details = [...failedAccounts.entries()].map(([acc, r]) => `${acc}（${r}）`).join('；');
            error = `所有候选账号均失败：${details}`;
          }
          if (fellBack) {
            error = `${error}（这是回退后的重跑；原来的 ${routeText(fellBack.from)} 也没能开始：${fellBack.reason}）`;
          }
          if (compactPhase === 'handoff') {
            job.compactDisabled = true;
            job.turnText = '';
            emitCompact({ phase: 'failed', detail: `交接轮失败：${error}` });
          }
          if (stale) error = staleSummary(stale, reasonLabel);
          this.endGen(job, gen, { state: 'error', response: '', error, conv, ...(stale ? { stale } : {}) });
          return;
        } finally {
          const unregisterCallers = (): void => {
            if (registeredProcCaller) unregisterBrowserCaller(registeredProcCaller, procCallerToken);
            if (registeredTaskCaller) unregisterBrowserCaller(registeredTaskCaller, taskCallerToken);
          };
          const pendingReleases: Promise<void>[] = [];
          // 新一代已在运行时，旧一代不释放任务级 caller，避免把新一代正在用的页签关掉
          if (job.gen === gen) {
            if (registeredTaskCaller && isBrowserCallerRegistration(registeredTaskCaller, taskCallerToken)) {
              const r1 = releaseBrowserCaller(job.conversationId);
              if (r1) pendingReleases.push(r1);
            }
            const r2 = this.releaseProcessBrowserCaller(gen, procCallerToken);
            if (r2) pendingReleases.push(r2);
          }
          // 异步释放完成再注销，确保释放期间归还页签仍能查到调用方（origin / parentCaller）信息
          if (pendingReleases.length > 0) {
            const cleanup = Promise.all(pendingReleases).then(unregisterCallers);
            job.browserRelease = cleanup;
            await cleanup;
            if (job.browserRelease === cleanup) delete job.browserRelease;
          } else {
            unregisterCallers();
          }
          // 只收拾自己这次的：被停止后迟迟才返回的旧一代不能清掉新一代正在用的控制器 / 工具记录
          if (job.cur === ctl) {
            job.cur = null;
            job.inProgressTools.clear();
            job.toolKinds.clear();
            job.pendingSteer = false;
            job.pendingCompact = false;
            job.drainPendingCancel = false;
            job.drainCancelScheduled = false;
            if (job.steerTimer) {
              clearTimeout(job.steerTimer);
              job.steerTimer = null;
            }
            if (job.compactTimer) {
              clearTimeout(job.compactTimer);
              job.compactTimer = null;
            }
          }
          // 旧一代的进度块由还活着的那一代收尾：这里关掉会把新一代正在跑的工具标成中断
          if (this.live(job, gen)) {
            if (this.o.monitor?.runningFor(gen.jobId)) {
              gen.hadCancelledOrBackgrounded = true;
              this.o.monitor.cancelOpen({ jobId: gen.jobId });
            }
            if (progress) emit(progress.finish());
          }
        }
        break;
      }

      // 交接轮正常结束 → 调后端按需压缩 → 插续接轮到队首
      if (handoffDone) {
        if (!this.live(job, gen)) {
          if (this.closing) this.stopJob(job, 'abort', true);
          return;
        }
        if (this.draining) {
          this.pauseJob(job, gen, 'paused');
          return;
        }
        const compactCtl = new AbortController();
        job.cur = compactCtl;
        job.compacting = true;
        job.compactRunning = true;
        job.tail = '正在压缩上下文…';
        this.changed();
        emitCompact({ phase: 'compacting' });
        const resolveAccountKind = (backend: LedgerBackend, accId: string): LedgerAccountKind => {
          try {
            return this.o.accountKind?.(backend, accId) ?? 'subscription';
          } catch {
            return 'subscription';
          }
        };
        let compactResult: BackendCompactResult;
        try {
          if (!handoffDone.runner.compact || !handoffDone.sessionId) {
            compactResult = {
              ok: false,
              detail: !handoffDone.sessionId ? 'missing sessionId' : 'backend does not support compact',
            };
          } else {
            const { runner, backendId, accountId, sessionId } = handoffDone;
            const bound = this.persistence.getId(job.conversationId);
            try {
              if (!this.live(job, gen)) return;
              const current = ctx.backendFor ? ctx.backendFor(backendId)
                : ctx.backend.id === backendId ? ctx.backend : ctx.routeDeps?.backendFor(backendId);
              if (gen.activeRunner !== runner || runner.id !== backendId ||
                  bound?.backend !== backendId || (bound.accountId ?? 'default') !== accountId || bound.sessionId !== sessionId ||
                  current !== runner) {
                throw new Error('委派交接会话已变化');
              }
              this.checkUse(job, backendId, accountId);
              const status = this.checkResumeAccount(runner, accountId) ?? runner.availability?.();
              if (!(status?.ok ?? runner.available())) throw new Error('委派账号不可用');
            } catch {
              this.endGen(job, gen, { state: 'error', response: '', error: '委派交接会话或账号不可用', conv: job.conversationId });
              return;
            }
            compactResult = await handoffDone.runner.compact({
              taskId: job.conversationId, parentSessionId: this.o.sessionId,
              cwd: jobCwd,
              sessionId: handoffDone.sessionId,
              accountId: handoffDone.accountId,
              instructions: COMPACT_INSTRUCTIONS,
              signal: compactCtl.signal,
              onUpdate: (u: Json) => {
                if (!this.live(job, gen)) return;
                this.markRunning(job, gen);
                if (progress) emit(progress.push(u));
              },
              onUsage: (point: CachePoint, win: number | null) => {
                const at = point.at ?? this.now();
                if (isLedgerBackend(handoffDone!.backendId)) {
                  recordDelegateUsage(point, {
                    backend: handoffDone!.backendId,
                    account: handoffDone!.accountId,
                    accountKind: resolveAccountKind(handoffDone!.backendId, handoffDone!.accountId),
                    session: this.o.sessionId ?? null,
                    agent: job.agent.name,
                    toolUseId: toolUseId || null,
                    backendSessionId: handoffDone!.sessionId || null,
                    effort: handoffDone!.effort,
                    at,
                  });
                }
                if (job.gen === gen) {
                  this.markRunning(job, gen);
                  this.addUsage(job, point);
                  const ctxTokens = contextTokensOf(point);
                  if (ctxTokens !== undefined) job.lastContextTokens = ctxTokens;
                }
                if (!progress || !this.live(job, gen)) return;
                const mapped: CachePoint = {
                  ...point,
                  ...(point.tools?.length ? { tools: point.tools.map((id) => delegateToolId(toolUseId, id)) } : {}),
                  at,
                };
                emit([cosyeeUsageEvent(toolUseId, mapped, win ?? undefined)]);
              },
              onWarn: (message: string) => {
                if (!toolUseId || !this.live(job, gen)) return;
                emit([delegateWarnEvent(toolUseId, message, this.now())]);
              },
            });
          }
        } catch (e) {
          if (!this.live(job, gen)) {
            if (this.closing) this.stopJob(job, 'abort', true);
            return;
          }
          if (job.drainAborted.has(compactCtl) || this.draining) {
            this.pauseJob(job, gen, 'paused');
            return;
          }
          if (compactCtl.signal.aborted) {
            return;
          }
          compactResult = { ok: false, detail: errMsg(e) };
        } finally {
          job.compactRunning = false;
          job.compacting = false;
          if (job.cur === compactCtl) job.cur = null;
          if (this.live(job, gen) && progress) emit(progress.finish());
        }
        if (!this.live(job, gen)) {
          if (this.closing) this.stopJob(job, 'abort', true);
          return;
        }
        if (job.drainAborted.has(compactCtl) || this.draining) {
          this.pauseJob(job, gen, 'paused');
          return;
        }
        const note = job.compactNote ?? '';
        if (compactResult.ok) {
          emitCompact({
            phase: 'compacted',
            ...(compactResult.before !== undefined ? { before: compactResult.before } : {}),
            ...(compactResult.after !== undefined ? { after: compactResult.after } : {}),
            ...(compactResult.detail ? { detail: compactResult.detail } : {}),
          });
        } else {
          job.compactDisabled = true;
          emitCompact({
            phase: 'failed',
            ...(compactResult.before !== undefined ? { before: compactResult.before } : {}),
            ...(compactResult.after !== undefined ? { after: compactResult.after } : {}),
            ...(compactResult.detail ? { detail: compactResult.detail } : {}),
          });
        }
        job.queue.unshift({ text: compactResumePrompt(note, compactResult.ok), steer: false, compact: 'resume' });
        emitCompact({
          phase: 'resumed',
          detail: compactResult.ok ? '已压缩并续接' : '压缩未完成，带交接笔记续接',
        });
        this.persistence.schedulePersist(false);
        continue turn;
      } else {
        job.compacting = false;
      }
    }
    if (this.closing) {
      this.stopJob(job, 'abort', true);
      return;
    }
    this.endGen(job, gen, { state: 'done', response: job.lastResponse, stopReason: job.lastStop, conv: job.conversationId || null });
  }

  /** 结束监控：先把运行中的调用标为 cancelled，再写且仅写一次 JobRecord；返回是否还有未结束的调用 */
  private finishMonitor(
    job: Job,
    gen: Gen,
    info: { state: 'done' | 'error' | 'stopped'; stopBy?: StopBy; endedAt: number; error?: string },
  ): boolean {
    if (gen.jobRecorded) return false;
    gen.jobRecorded = true;
    const mon = this.o.monitor;
    const hadOpen = !!mon?.runningFor(gen.jobId) || job.inProgressTools.size > 0;
    if (mon) {
      mon.cancelOpen({ jobId: gen.jobId });
      mon.jobEnd({
        kind: 'job',
        jobId: gen.jobId,
        sessionId: this.o.sessionId ?? '',
        agent: job.agent.name,
        backend: gen.backendId || job.ctx?.backend.id || 'unknown',
        state: info.state,
        ...(info.stopBy ? { stopBy: info.stopBy } : {}),
        startedAt: job.startedAt,
        durationMs: Math.max(0, info.endedAt - job.startedAt),
        retries: gen.retries,
        ...(gen.peakContextTokens !== undefined ? { peakContextTokens: gen.peakContextTokens } : {}),
        ...(info.error ? { error: info.error } : {}),
      });
    }
    return hadOpen;
  }

  /** 交付质量检查回调：回调异常不影响主流程 */
  private emitJobResult(
    job: Job,
    gen: Gen,
    r: Pick<DelegateJobResultInfo, 'state' | 'stopBy' | 'error' | 'files' | 'response' | 'at'>,
  ): void {
    if (!this.o.onJobResult || this.disposed) return;
    try {
      this.o.onJobResult(
        {
          ...r,
          sessionId: this.o.sessionId ?? '',
          jobId: gen.jobId,
          ...(job.conversationId ? { conversationId: job.conversationId } : {}),
          backend: gen.backendId || job.ctx?.backend.id || 'unknown',
          cwd: job.cwd || job.ctx?.cwd || '',
          readOnly: allowedInPlanMode(job.agent),
          toolCalls: job.toolCalls,
        },
        job.agent.name,
      );
    } catch { /* 上报异常不影响委派 */ }
  }

  /** 池化后端（ACP / Codex）的进程级浏览器 caller：仅当本任务独占该进程（没有其他活跃会话）才释放，别关掉同进程别的任务在用的标签页 */
  private releaseProcessBrowserCaller(gen: Gen, registration?: symbol): Promise<void> | void {
    try {
      const runner = gen.activeRunner;
      if (!runner?.processFor || !gen.activeBackendSessionId) return;
      const info = runner.processFor(gen.activeBackendSessionId, gen.activeAccountId || undefined);
      if (!info?.browserCaller || !isBrowserCallerRegistration(info.browserCaller, registration)) return;
      const isExclusive = info.exclusive !== undefined ? info.exclusive : info.activeSessions <= 1;
      if (isExclusive) return releaseBrowserCallerId(info.browserCaller);
    } catch { /* 清理尽力而为 */ }
  }

  /** 取本任务独占的后端进程；池化后端有其他活跃会话或拿不到 pid 时返回 null */
  private exclusiveProcessOf(gen: Gen): { pid: number; sole?(): boolean } | null {
    const runner = gen.activeRunner;
    if (runner?.processFor) {
      if (!gen.activeBackendSessionId) return null;
      const info = runner.processFor(gen.activeBackendSessionId, gen.activeAccountId || undefined);
      if (!info) return null;
      const isExclusive = info.exclusive !== undefined ? info.exclusive : info.activeSessions <= 1;
      return isExclusive && info.pid > 0 ? { pid: info.pid, sole: info.sole } : null;
    }
    return gen.activePid && gen.activePid > 0 ? { pid: gen.activePid } : null;
  }

  /**
   * 孤儿进程检测：结束时先对独占进程取一次子孙快照，10 秒后再取快照；
   * 第一次工具调用之后才启动、pid 与 cmd 均相同且仍存活的（排除后端进程本身）上报给 onOrphans，不自动杀进程。
   * 后端进程仍存活时，还挂在它进程树下的不报（池化 CLI 的常驻子进程，回收时随进程树一起杀）。
   * 共享进程给过其他任务时分不清子进程是谁的，两次快照后各核对一次，不再独有就放弃，宁漏勿误。
   */
  private scheduleOrphanCheck(job: Job, gen: Gen, { pid, sole }: { pid: number; sole?(): boolean }): void {
    if (!this.o.onOrphans || this.disposed || this.closing) return;
    const sessionId = this.o.sessionId ?? '';
    const jobId = gen.jobId;
    const conversationId = job.conversationId;
    const agent = job.agent.name;
    const listProcs = this.o.listProcesses ?? listProcesses;
    const listDesc = this.o.listDescendants;
    const delayMs = this.orphanCheckDelayMs;
    void (async () => {
      let before: ProcessInfo[];
      let rootCmd: string | undefined;
      try {
        if (listDesc) before = await listDesc(pid);
        else {
          const all = await listProcs();
          rootCmd = all.find((p) => p.pid === pid)?.cmd;
          before = collectDescendants(pid, all);
        }
      } catch {
        return;
      }
      if (sole?.() === false) return;
      // 只看第一次工具调用之后启动的进程（留 2 秒误差）；取不到启动时间的不报，宁漏勿误
      const since = gen.firstToolAt;
      if (since === undefined) return;
      before = before.filter((p) => p.pid !== pid && p.startedAt !== undefined && p.startedAt >= since - 2000);
      if (!before.length || this.disposed) return;
      const timer = setTimeout(() => {
        this.orphanTimers.delete(timer);
        if (this.disposed) return;
        void (async () => {
          let after: ProcessInfo[];
          try {
            after = listDesc ? await listDesc(pid) : await listProcs();
          } catch {
            return;
          }
          if (this.disposed || sole?.() === false) return;
          const afterByPid = new Map(after.map((p) => [p.pid, p]));
          // 后端进程还活着（池化复用的 CLI）时，仍挂在它进程树下的是它自己的常驻辅助进程或在跑的工具
          // （如 CodeBuddy 的 sandbox-center.exe、工具 bash），随 CLI 回收一起杀，不算孤儿；只报已脱离进程树的
          const rootNow = rootCmd === undefined ? undefined : afterByPid.get(pid);
          const attached =
            !listDesc && rootNow !== undefined && rootNow.cmd === rootCmd
              ? new Set(collectDescendants(pid, after).map((p) => p.pid))
              : null;
          const survived = before.filter((b) => {
            const cur = afterByPid.get(b.pid);
            return cur !== undefined && cur.cmd === b.cmd && !attached?.has(b.pid);
          });
          if (!survived.length) return;
          try {
            this.o.onOrphans?.({ jobId, ...(conversationId ? { conversationId } : {}), sessionId, at: this.now(), procs: survived.map(({ pid, ppid, cmd }) => ({ pid, ppid, cmd })) }, agent);
          } catch { /* 孤儿上报异常不影响主流程 */ }
        })();
      }, delayMs);
      timer.unref?.();
      this.orphanTimers.add(timer);
    })();
  }

  /** 循环自然结束（队列清空 / 出错）：落定状态，后台任务发完成通知 */
  private endGen(job: Job, gen: Gen, raw: Omit<Outcome, 'stats' | 'files' | 'state'> & { state: 'done' | 'error' | 'stopped' }): void {
    if (!this.live(job, gen)) return;
    const endedAt = this.now();
    const files = [...job.filesChanged];
    const response = raw.state === 'error' ? this.collectPartialOutput(job, raw.response) : raw.response;
    const o: Outcome = { ...raw, response, stats: this.statsOf(job, endedAt), files };
    // 账号中途失效：结果正文写全（失效类型、各账号报错、部分输出、已改文件、下一个可用类型、指引）；error 字段只放摘要
    const staleText = o.stale && o.error ? staleBody(o.stale, o.error.replace(/。详情见 result_id$/, ''), response, files) : null;
    const proc = this.exclusiveProcessOf(gen);
    const hadOpen = this.finishMonitor(job, gen, {
      state: raw.state,
      endedAt,
      ...(raw.state === 'error' && o.error ? { error: o.error } : {}),
    });
    job.state = o.state;
    job.endedAt = endedAt;
    if (o.state === 'error') job.error = o.error;
    job.queue = [];
    job.inProgressTools.clear();
    job.pendingSteer = false;
    job.pendingCompact = false;
    job.compacting = false;
    job.compactRunning = false;
    job.drainPendingCancel = false;
    job.drainCancelScheduled = false;
    this.clearTimers(job);
    gen.resolve(o);
    if (proc && (o.state === 'error' || hadOpen || gen.hadCancelledOrBackgrounded)) {
      this.scheduleOrphanCheck(job, gen, proc);
    }
    this.persistence.schedulePersist(true);
    this.changed();
    this.onDrainJobSettled(job, 'finished');
    this.emitJobResult(job, gen, { state: raw.state, ...(raw.state === 'error' && o.error ? { error: o.error } : {}), files, response, at: endedAt });
    if (job.background) {
      if (o.state === 'done') {
        const body =
          o.stopReason && TRUNCATED.has(o.stopReason)
            ? `${o.response}\n\n（委派任务提前结束：${o.stopReason}）`
            : o.response;
        this.notifications.notify(job, 'done', formatHandback(body, o.conv, o.stats, o.files));
      } else {
        const errText = o.error ?? '未知错误';
        const body = staleText ?? (o.response ? `${errText}\n\n已有输出：\n${o.response}` : errText);
        const foot = handbackFooter(o.conv, o.stats, o.files);
        this.notifications.notify(job, 'error', `${body}${foot ? `\n${foot}` : ''}`, errText);
      }
    }
  }

  /** 强制停止（用户 / 模型 / 调用被取消 / 超时 / 服务端关闭）。silent：不发 onChange / onFinish、不改内存与磁盘的 running/resuming 状态 */
  private stopJob(job: Job, by: StopBy, silent = false): boolean {
    if (!isActiveState(job.state)) return false;
    const gen = job.gen;
    const isSilent = silent || this.closing;
    if (isSilent && this.silentAborted.has(gen)) return false;
    if (isSilent) this.silentAborted.add(gen);
    const timeout = by === 'timeout';
    const endedAt = this.now();
    const stats = this.statsOf(job, endedAt);
    const full = this.collectPartialOutput(job);
    const files = [...job.filesChanged];
    const nextState: 'error' | 'stopped' = timeout ? 'error' : 'stopped';
    const proc = !isSilent && by !== 'abort' ? this.exclusiveProcessOf(gen) : null;
    this.finishMonitor(job, gen, {
      state: nextState,
      stopBy: by,
      endedAt,
      ...(timeout ? { error: '超时' } : {}),
    });
    if (proc) this.scheduleOrphanCheck(job, gen, proc);
    if (!isSilent) {
      job.state = nextState;
      if (timeout) job.error = '超时';
      job.endedAt = endedAt;
    }
    job.queue = [];
    job.inProgressTools.clear();
    job.pendingSteer = false;
    job.pendingCompact = false;
    job.compacting = false;
    job.compactRunning = false;
    job.drainPendingCancel = false;
    job.drainCancelScheduled = false;
    this.clearTimers(job);
    job.cur?.abort();
    job.slotAbort?.abort();
    job.slotAbort = null;
    job.retryAbort?.abort();
    job.retryAbort = null;
    // 后端不理会取消、一直不返回时名额也不能永远占着：宽限一段时间后代为归还（归还是幂等的）
    const held = this.heldSlots.get(job);
    if (held) {
      this.heldSlots.delete(job);
      const t = setTimeout(() => held.release(), this.prevRunWaitMs);
      t.unref?.();
    }
    if (job.queuedNote && job.tail === job.queuedNote) job.tail = '';
    job.queuedNote = null;
    const conv = job.conversationId || null;
    gen.resolve({ state: nextState, by, response: full, ...(timeout ? { error: '超时' } : {}), conv, stats, files });
    if (isSilent) return true;
    this.persistence.schedulePersist(true);
    this.changed();
    this.onDrainJobSettled(job, 'finished');
    if (by !== 'user') {
      this.emitJobResult(job, gen, { state: nextState, stopBy: by, ...(timeout ? { error: '超时' } : {}), files, response: full, at: endedAt });
    }
    if (job.background && (by === 'user' || timeout)) {
      const foot = handbackFooter(conv, stats, files);
      const base = timeout ? (full ? `超时\n\n已有输出：\n${full}` : '超时') : full || '(no output)';
      this.notifications.notify(job, by === 'user' ? 'stopped' : 'error', `${base}${foot ? `\n${foot}` : ''}`, timeout ? '超时' : undefined);
    }
    return true;
  }

  /** 追加消息：steer 打断当前 prompt（若有进行中工具则等它结束或超时）并改发这条，queue 排在后面。返回实际生效的方式 */
  private append(job: Job, text: string, mode: DelegateSendMode): DelegateSendMode {
    // 后端会话还没建立 / 当前没有在飞的 prompt 时没法打断，退化成排队
    // 控制器已被停止（旧一代还没退出、新一代还没开始）：没有能打断的一轮，只能排队
    const canSteer = mode === 'steer' && !job.compacting && !!job.cur && !job.cur.signal.aborted && !!this.persistence.getId(job.conversationId)?.sessionId;
    if (!canSteer) {
      job.queue.push({ text, steer: false, visible: true });
      this.persistence.schedulePersist(false);
      this.changed();
      return 'queue';
    }
    // 还没发出去的首条 prompt 始终排第一
    let i = job.queue[0]?.initial ? 1 : 0;
    while (job.queue[i]?.steer) i++;
    job.queue.splice(i, 0, { text, steer: true, visible: true });
    if (job.inProgressTools.size === 0) {
      this.fireSteer(job);
    } else if (!job.pendingSteer) {
      job.pendingSteer = true;
      job.steerTimer = setTimeout(() => this.fireSteer(job), this.steerWaitMs);
      job.steerTimer.unref?.();
    }
    this.persistence.schedulePersist(false);
    this.changed();
    return 'steer';
  }

  // ───────────── 等待 / 通知辅助 ─────────────

  private async waitGen(gen: Gen, signal: AbortSignal): Promise<WaitResult> {
    let off = () => {};
    const ab = new Promise<'abort'>((r) => {
      if (signal.aborted) return r('abort');
      const f = () => r('abort');
      signal.addEventListener('abort', f, { once: true });
      off = () => signal.removeEventListener('abort', f);
    });
    try {
      return await Promise.race([gen.done, ab]);
    } finally {
      off();
    }
  }

  /** 前台调用的最终工具结果 */
  private format(o: Outcome): Json {
    const foot = handbackFooter(o.conv, o.stats, o.files);
    const withFoot = (s: string) => (foot ? `${s}\n${foot}` : s);
    switch (o.state) {
      case 'done': {
        const body =
          o.stopReason && TRUNCATED.has(o.stopReason)
            ? `${o.response}\n\n（委派任务提前结束：${o.stopReason}）`
            : o.response;
        return toolText(formatHandback(body, o.conv, o.stats, o.files) + helloMismatchNote(body));
      }
      case 'paused':
        return toolText(FG_RESTART_PAUSE_TEXT);
      case 'stopped':
        if (o.by === 'user') return toolError(withFoot(o.response ? `用户已停止\n\n已有输出：\n${o.response}` : '用户已停止'));
        if (o.by === 'model') return toolError(withFoot(`已被 delegate_stop 停止${o.response ? `\n部分输出：\n${o.response}` : ''}`));
        return toolError('已取消');
      default: {
        const errText = o.error ?? '未知错误';
        if (o.stale) return toolError(withFoot(staleBody(o.stale, errText.replace(/。详情见 result_id$/, ''), o.response, o.files)));
        return toolError(withFoot(o.response ? `${errText}\n\n已有输出：\n${o.response}` : errText));
      }
    }
  }

  private changed(): void {
    if (this.disposed || this.closing) return;
    this.o.onChange?.(this.list());
  }

  /** 尾部输出变化：节流（前沿 + 末尾补发） */
  private tailChanged(job: Job): void {
    if (!this.o.onChange) return;
    const t = this.now();
    const wait = job.lastTailEmit + this.tailThrottleMs - t;
    if (wait <= 0) {
      job.lastTailEmit = t;
      this.changed();
    } else if (!job.tailTimer) {
      job.tailTimer = setTimeout(() => {
        job.tailTimer = null;
        job.lastTailEmit = this.now();
        this.changed();
      }, wait);
      job.tailTimer.unref?.();
    }
  }

  private clearTimers(job: Job): void {
    if (job.watchdogObservation) {
      scheduler.unobserve(job.watchdogObservation);
      job.watchdogObservation = undefined;
    }
    if (job.maxTimer) clearTimeout(job.maxTimer);
    if (job.tailTimer) clearTimeout(job.tailTimer);
    if (job.steerTimer) clearTimeout(job.steerTimer);
    if (job.compactTimer) clearTimeout(job.compactTimer);
    if (job.warnTimer) clearTimeout(job.warnTimer);
    if (job.longJobTimer) clearTimeout(job.longJobTimer);
    if (job.silentTimer) clearTimeout(job.silentTimer);
    job.warnTimer = null;
    job.longJobTimer = null;
    job.silentTimer = null;
    job.maxTimer = null;
    job.tailTimer = null;
    job.steerTimer = null;
    job.compactTimer = null;
  }
}
