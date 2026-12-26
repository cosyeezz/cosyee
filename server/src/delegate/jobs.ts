// 委派任务（delegate 系列工具）的状态机：每个 Claude 会话一个 DelegateJobs，由 Manager 持有，
// 比 runner / CLI 进程活得久（CLI 重启后后台任务照常运行，结束时仍能通知）。
// 任务按自有 conversationId（dlg_...，兼容旧会话 id）计；toolUseId 是界面上对应的那次 delegate 调用，所有进度事件都挂在它下面。
import path from 'node:path';
import {
  type DelegateAccountGroup,
  type DelegateJobInfo,
  type DelegateNotification,
  type DelegateSendMode,
  type OrphanProcess,
} from '@cosyee/shared';
import { collectDescendants, listProcesses, type ProcessInfo } from '../cli/process.js';
import type { Monitor } from '../evolve/monitor.js';
import { RunUpdates } from './updates.js';
import { runTurns } from './turn.js';
import type { Json } from '../transcript.js';
import { allowedInPlanMode } from './agents.js';
import type { GitRunner } from './context.js';
import {
  RATE_LIMIT_MAX_WAIT_MS,
  TRANSIENT_RETRY_DELAYS_MS,
} from './failure.js';
import type { RunFn } from './mcp.js';
import { AcpProgress } from './progress.js';
import { type DelegateIdRecord, type DelegateIndexEntry, extractTranscriptSummary, type PersistedJob, type PersistedJobs } from './record.js';
import type { DelegateCommit } from './store.js';
import { evolveConfig } from './texts.js';
import {
  FG_RESTART_PAUSE_TEXT,
  formatHandback,
  formatProgressText,
  handbackFooter,
  RESTART_ERROR,
  RESTART_RESUME_PROMPT,
  RESTART_SKILL_ERROR,
  staleBody,
  toolError,
  toolText,
  TRUNCATED,
} from './format.js';
import { DelegateNotifications } from './notifications.js';
import { DelegatePersistence, toPersistedJob } from './persistence.js';
import { resolveRecordedAgent, resolveSkills, type SkillOptions } from './agentResolution.js';
import {
  type DelegateCtx, type DelegateLongRunInfo, type DelegateRouteChoice, type DelegateWarnKind,
  type Gen, isActiveState, type Job, type Outcome, type StopBy, type WaitResult,
} from './jobTypes.js';
import { DelegateRouting, type RoutingOptions } from './routing.js';
import { JobTable, clearRun, collectPartialOutput, fullPartial, statsOf } from './job.js';
import { DelegateExecution } from './execute.js';
import { DelegateTools } from './tools.js';

export interface DelegateJobsOptions extends SkillOptions, RoutingOptions {
  /** 测试用：覆盖 backend.run */
  run?: RunFn;
  /** 测试用：覆盖 taskContext 的 git 调用 */
  git?: GitRunner;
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
  /** 查询父会话标题（跨机协同委派给远端机器时填入 origin.title） */
  titleOf?: (sessionId: string) => string;
  /** Kiro 账号完成一轮委派后触发余额节流查询（账本用） */
  onKiroTurnEnd?: (accountId: string) => void;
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

export class DelegateJobs {
  private readonly tools: DelegateTools;
  private readonly table = new JobTable(job => this.persistence.upsertEvictedIndex(job));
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
  private readonly execution: DelegateExecution;
  private readonly warnTokens: number;
  private readonly warnAfterMs: number;
  private readonly longContextTokens: number;
  private readonly longJobMs: number;
  private readonly silentJobMs: number;
  private readonly tailThrottleMs: number;
  private readonly updates: RunUpdates;
  private readonly prevRunWaitMs: number;
  private readonly orphanCheckDelayMs: number;
  private readonly routing: DelegateRouting;
  /** 等待二次快照的孤儿检测定时器（abortAll / forget 时清理） */
  private readonly orphanTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(private readonly o: DelegateJobsOptions = {}) {
    this.now = o.now ?? Date.now;
    const cfg = evolveConfig();
    const limits = cfg.delegate;
    this.warnTokens = o.warnTokens ?? limits.warnTokens;
    this.warnAfterMs = o.warnAfterMs ?? limits.warnAfterMs;
    this.longContextTokens = o.longContextTokens ?? cfg.monitor.longContextTokens;
    this.longJobMs = o.longJobMs ?? cfg.monitor.longJobMs;
    this.silentJobMs = o.silentJobMs ?? cfg.monitor.silentJobMs;
    this.tailThrottleMs = o.tailThrottleMs ?? 1000;
    this.prevRunWaitMs = o.prevRunWaitMs ?? 30_000;
    this.orphanCheckDelayMs = o.orphanCheckDelayMs ?? 10_000;
    const retryDelaysMs = o.retryDelaysMs ?? TRANSIENT_RETRY_DELAYS_MS;
    const rateLimitMaxWaitMs = o.rateLimitMaxWaitMs ?? RATE_LIMIT_MAX_WAIT_MS;
    this.persistence = new DelegatePersistence({
      storage: { results: o.results, ids: o.ids, persist: o.persist },
      persistDebounceMs: o.persistDebounceMs ?? 200,
      getJobs: () => this.table.all,
      getPending: () => this.notifications.pendingView(),
      getUnread: () => this.notifications.unreadView(),
      getProtectedConvIds: () =>
        new Set(this.table.all.filter((j) => isActiveState(j.state) || j.state === 'paused').map((j) => j.conversationId)),
    });
    this.notifications = new DelegateNotifications(this.persistence, {
      sessionId: o.sessionId,
      onFinish: o.onFinish,
      isClosed: () => this.disposed || this.closing,
      isActiveState,
    });
    this.routing = new DelegateRouting(o, {
      persistence: this.persistence,
      live: (job, gen) => this.live(job, gen),
      disposed: () => this.disposed,
      buildMigrationFallbackPrompt: (...args) => this.buildMigrationFallbackPrompt(...args),
    });
    this.execution = new DelegateExecution(this.persistence, this.routing, {
      now: this.now,
      disposed: () => this.disposed,
      onEvents: o.onEvents,
      prevRunWaitMs: this.prevRunWaitMs,
      maxJobMs: o.maxJobMs ?? limits.maxJobMs,
      warnAfterMs: this.warnAfterMs,
      longJobMs: this.longJobMs,
      silentJobMs: this.silentJobMs,
    }, {
      live: (job, gen) => this.live(job, gen),
      closing: () => this.closing,
      draining: () => this.draining,
      waitDrainRelease: (job, gen) => this.waitDrainRelease(job, gen),
      loop: (job, gen) => runTurns({
        options: o, persistence: this.persistence, routing: this.routing, updates: this.updates,
        now: this.now, retryDelaysMs, rateLimitMaxWaitMs,
        disposed: () => this.disposed, closing: () => this.closing, draining: () => this.draining,
        live: (j, g) => this.live(j, g), changed: () => this.changed(),
        markRunning: (j, g) => this.markRunning(j, g), pause: (j, g) => this.pauseJob(j, g, 'paused'),
        stopSilently: j => this.stopJob(j, 'abort', true), endGen: (j, g, result) => this.endGen(j, g, result),
        recordBackendSession: (...args) => this.recordBackendSession(...args),
        sleepAbortable: (j, g, ms) => this.sleepAbortable(j, g, ms),
      }, job, gen),
      stopJob: (job, by, silent) => this.stopJob(job, by, silent),
      endGen: (job, gen, result) => this.endGen(job, gen, result),
      changed: () => this.changed(),
      warn: (job, kind) => this.warn(job, kind),
      reportLongRun: (job, gen, kind) => this.reportLongRun(job, gen, kind),
    });
    this.updates = new RunUpdates({
      persistence: this.persistence, monitor: o.monitor, steerWaitMs: o.steerWaitMs ?? 30_000,
      longContextTokens: this.longContextTokens, warnTokens: this.warnTokens, normFilePath,
      draining: () => this.draining,
      changed: () => this.changed(),
      tailChanged: job => this.tailChanged(job),
      scheduleDrainCancel: (job, gen, ctl) => this.scheduleDrainCancel(job, gen, ctl),
      reportLongContext: (job, gen, tokens) => this.reportLongRun(job, gen, 'long_context', tokens),
      warnTokensExceeded: job => this.warn(job, 'tokens'),
    });
    this.tools = new DelegateTools({
      draining: () => this.draining,
      wrapping: () => this.wrapping,
      closing: () => this.closing,
      now: this.now,
      skills: o,
      persistence: this.persistence,
      notifications: this.notifications,
      routing: this.routing,
      find: id => this.table.find(id),
      someJob: test => this.table.all.some(test),
      create: (...args) => this.table.create(...args, this.now, (id, model) => this.mkProgress(id, model)),
      mkProgress: (id, model) => this.mkProgress(id, model),
      addAlias: (job, id) => this.table.addAlias(job, id),
      start: (...args) => this.execution.start(...args),
      noteStart: (job, gen, prompt) => this.o.monitor?.noteDelegateStart(this.o.sessionId ?? '', gen.jobId, prompt, job.agent.name, job.conversationId),
      changed: () => this.changed(),
      stopJob: (job, by) => this.stopJob(job, by),
      waitGen: (gen, signal) => this.waitGen(gen, signal),
      format: result => this.format(result),
      append: (job, text, mode) => this.updates.append(job, text, mode),
      fullPartial,
      statsOf,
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
    const job = this.table.runningByToolUse(toolUseId);
    return job ? this.stopJob(job, 'user') : false;
  }

  /** 界面上用户追加消息（默认 steer）；只对运行中的任务有效 */
  sendByToolUse(toolUseId: string, text: string, mode: DelegateSendMode = 'steer'): boolean {
    if (this.wrapping || !toolUseId || !text.trim()) return false;
    const job = this.table.runningByToolUse(toolUseId);
    if (!job) return false;
    this.updates.append(job, text, mode);
    return true;
  }

  list(): DelegateJobInfo[] {
    return this.table.list();
  }

  /** 当前内存中委派任务的索引视图（用于会话活动汇总叠加实时状态） */
  indexSnapshot(): DelegateIndexEntry[] {
    return this.persistence.indexSnapshot();
  }

  hasBackground(): boolean {
    return this.table.all.some((j) => isActiveState(j.state) && j.background);
  }

  get wrapping(): boolean {
    return this.notifications.wrapping;
  }

  /** 交接只冻结新增、续跑和追加。保留已有任务及队列，等它们自然结束。 */
  beginWrapUp(): void {
    this.notifications.beginWrapUp(this.table.all);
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
    return this.notifications.compactNote(this.table.all);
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
    for (const job of this.table.all) {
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
    const hasPaused = this.table.all.some((j) => j.state === 'paused');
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
    for (const job of this.table.all) {
      job.drainPendingCancel = false;
      job.drainCancelScheduled = false;
    }
    const waiters = [...this.drainHoldWaiters];
    this.drainHoldWaiters.clear();
    for (const wake of waiters) wake();

    const toResume: Array<{ job: Job; pj: PersistedJob }> = [];
    for (const job of this.table.all) {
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
    if (this.drainState?.watched.has(job)) {
      this.drainState.watched.delete(job);
      this.checkDrainDone();
    }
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
    clearRun(job);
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
    if (forced) this.routing.releaseAfterGrace(job, this.prevRunWaitMs);
    const conv = job.conversationId || null;
    const stats = statsOf(job, this.now());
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
    for (const j of this.table.all) this.stopJob(j, 'abort', true);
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
      this.execution.start(job, pj.prompt ?? '', ctx, {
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
    this.execution.start(job, promptToSend, ctx, {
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
      const job = this.table.restore(pj, wasActive, canTryResume, endedAt);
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

  // ───────────── id 映射 ─────────────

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
    const effGroup = group ?? cur.group ?? this.routing.inferGroup(nextBackend ?? cur.backend, nextAcc ?? cur.accountId);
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

  private mkProgress(toolUseId: string, model: string): AcpProgress | null {
    return toolUseId && this.o.onEvents ? new AcpProgress(toolUseId, model) : null;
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
      extraText: fullPartial(job),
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
    const response = raw.state === 'error' ? collectPartialOutput(job, raw.response) : raw.response;
    const o: Outcome = { ...raw, response, stats: statsOf(job, endedAt), files };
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
    clearRun(job);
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
    const stats = statsOf(job, endedAt);
    const full = collectPartialOutput(job);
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
    clearRun(job);
    job.cur?.abort();
    job.slotAbort?.abort();
    job.slotAbort = null;
    job.retryAbort?.abort();
    job.retryAbort = null;
    this.routing.releaseAfterGrace(job, this.prevRunWaitMs);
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
}
