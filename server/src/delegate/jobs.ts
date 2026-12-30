// 委派任务（delegate 系列工具）的状态机：每个 Claude 会话一个 DelegateJobs，由 Manager 持有，
// 比 runner / CLI 进程活得久（CLI 重启后后台任务照常运行，结束时仍能通知）。
// 任务按自有 conversationId（dlg_...，兼容旧会话 id）计；toolUseId 是界面上对应的那次 delegate 调用，所有进度事件都挂在它下面。
import path from 'node:path';
import {
  isUnfinishedDelegate,
  type DelegateJobInfo,
  type DelegateNotification,
  type DelegateSendMode,
  type OrphanProcess,
} from '@cosyee/shared';
import { DelegateDrain } from './drain.js';
import { OrphanChecks } from './orphans.js';
import type { ProcessInfo } from '../cli/process.js';
import type { Monitor } from '../evolve/monitor.js';
import { RunNotices, RunUpdates } from './updates.js';
import { runTurns } from './turn.js';
import type { Json } from '../engine/shared/jsonLines.js';
import type { GitRunner } from './context.js';
import {
  RATE_LIMIT_MAX_WAIT_MS,
  TRANSIENT_RETRY_DELAYS_MS,
} from './failure.js';
import type { RunFn } from './mcp.js';
import { AcpProgress } from './progress.js';
import { type DelegateIdRecord, type DelegateIndexEntry, type PersistedJob, type PersistedJobs } from './record.js';
import type { ArchiveProof, DelegateCommit } from './store.js';
import { evolveConfig } from './texts.js';
import { formatOutcome } from './format.js';
import { DelegateFinish } from './finish.js';
import { DelegateResume } from './resume.js';
import { DelegateNotifications, type NoticeRef, resolveNotices } from './notifications.js';
import { DelegatePersistence } from './persistence.js';
import type { SkillOptions } from './agentResolution.js';
import {
  type DelegateCtx, type DelegateLongRunInfo, type DelegateWarnKind,
  isActiveState, type Job,
} from './jobTypes.js';
import { DelegateRouting, type RoutingOptions } from './routing.js';
import { JobTable, fullPartial, statsOf } from './job.js';
import { DelegateExecution } from './execute.js';
import { DelegateTools } from './tools.js';

export interface DelegateJobsOptions extends SkillOptions, RoutingOptions {
  /** 管家任务表在恢复前即锁定；租约未签发时禁止按普通会话执行。 */
  controlled?: boolean;
  authority?(): import('../hub/assignmentRuntime.js').JobAuthority | undefined;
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
    transferScope?: object;
    transfer?(target: string, data: PersistedJobs): boolean;
    receivedFrom?(source: string): boolean;
    checkArchives?(refs: readonly NoticeRef[]): Promise<ArchiveProof> | undefined;
    hasResult?(id: string, conversation: string, proof?: ArchiveProof): boolean;
    transferred?(target: string, notices: readonly NoticeRef[], proof?: ArchiveProof): boolean;
    upsertIndex?(entries: DelegateIndexEntry[]): Promise<void>;
  };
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
  /** 不改代码的内置子代理（只读类型与 verify）：不应改文件 */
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

interface PendingNotification {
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

// 后端运行、排队和重试回调捕获的是运行体，不是会话入口。交接移动整个运行体，不重启执行循环。
class DelegateRuntime {
  private boundAssignment?: import('../hub/assignmentRuntime.js').JobAuthority;
  get assignment() { return this.boundAssignment; }
  private persistedOwner = false;
  get controlled() { return this.persistedOwner || !!this.o.controlled || !!this.assignment; }
  resumeAssignments(authority: import('../hub/assignmentRuntime.js').JobAuthority) {
    if (this.assignment === authority) this.resume.resumeAssignments();
  }
  bindAssignment(authority: import('../hub/assignmentRuntime.js').JobAuthority) {
    this.boundAssignment = authority;
    return (notice: DelegateNotification) => {
      if (this.assignment === authority) this.notifications.ackNotification(notice);
    };
  }
  readonly tools: DelegateTools;
  readonly table = new JobTable(job => this.persistence.upsertEvictedIndex(job));
  readonly notifications: DelegateNotifications;
  readonly persistence: DelegatePersistence;
  /** forget() 之后：晚到的后端回调不再发事件 / 写磁盘（免得把删掉的会话目录又建出来） */
  disposed = false;
  readonly finish: DelegateFinish;
  private readonly resume: DelegateResume;
  readonly drainControl: DelegateDrain;
  readonly orphans: OrphanChecks;
  private readonly now: () => number;
  private readonly execution: DelegateExecution;
  private readonly warnTokens: number;
  private readonly warnAfterMs: number;
  private readonly longContextTokens: number;
  private readonly longJobMs: number;
  private readonly silentJobMs: number;
  private readonly tailThrottleMs: number;
  readonly updates: RunUpdates;
  private readonly prevRunWaitMs: number;
  readonly routing: DelegateRouting;

  constructor(readonly o: DelegateJobsOptions) {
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
    const closed = () => this.disposed || this.finish.isClosing;
    this.orphans = new OrphanChecks(o, {
      now: this.now, disposed: () => this.disposed, closing: () => this.finish.isClosing,
    });
    this.drainControl = new DelegateDrain({
      jobs: () => this.table.all, closed,
      live: (job, gen) => this.finish.live(job, gen),
      pause: (job, _gen, bucket) => this.finish.pauseCurrent(job, bucket),
      resumePaused: () => this.resume.resumePaused(), flushPersist: () => this.persistence.flushPersist(false),
    });
    const retryDelaysMs = o.retryDelaysMs ?? TRANSIENT_RETRY_DELAYS_MS;
    const rateLimitMaxWaitMs = o.rateLimitMaxWaitMs ?? RATE_LIMIT_MAX_WAIT_MS;
    this.persistence = new DelegatePersistence({
      controlled: () => this.controlled,
      authority: () => this.assignment,
      storage: o,
      persistDebounceMs: o.persistDebounceMs ?? 200,
      getJobs: () => this.table.all,
      getPending: () => this.notifications.pendingView(),
      getUnread: () => this.notifications.unreadView(),
      getProtectedConvIds: () =>
        new Set(this.table.all.filter((j) => isActiveState(j.state) || j.state === 'paused').map((j) => j.conversationId)),
    });
    this.notifications = new DelegateNotifications(this.persistence, {
      get sessionId() { return o.sessionId; },
      get onFinish() { return o.onFinish; },
      isClosed: closed,
    });
    this.routing = new DelegateRouting(o, {
      persistence: this.persistence,
      live: (job, gen) => this.finish.live(job, gen),
      disposed: () => this.disposed,
    });
    const mkProgress = (id: string, model: string) => id && o.onEvents ? new AcpProgress(id, model) : null;
    const notices = new RunNotices(o, {
      now: this.now, closed, warnTokens: this.warnTokens, warnAfterMs: this.warnAfterMs,
      longContextTokens: this.longContextTokens, longJobMs: this.longJobMs, silentJobMs: this.silentJobMs,
    });
    this.finish = new DelegateFinish(o, {
      now: this.now, disposed: () => this.disposed, changed: () => this.changed(), prevRunWaitMs: this.prevRunWaitMs,
      persistence: this.persistence, notifications: this.notifications, routing: this.routing,
      drainControl: this.drainControl, orphans: this.orphans,
    });
    this.execution = new DelegateExecution(this.persistence, this.routing, {
      now: this.now,
      disposed: () => this.disposed,
      get onEvents() { return o.onEvents; },
      prevRunWaitMs: this.prevRunWaitMs,
      maxJobMs: o.maxJobMs ?? limits.maxJobMs,
      warnAfterMs: this.warnAfterMs,
      longJobMs: this.longJobMs,
      silentJobMs: this.silentJobMs,
    }, {
      live: (job, gen) => this.finish.live(job, gen),
      closing: () => this.finish.isClosing,
      draining: () => this.drainControl.active,
      waitDrainRelease: (job, gen) => this.drainControl.waitRelease(job, gen),
      loop: (job, gen) => runTurns({
        options: o, persistence: this.persistence, routing: this.routing, updates: this.updates,
        now: this.now, retryDelaysMs, rateLimitMaxWaitMs,
        disposed: () => this.disposed, closing: () => this.finish.isClosing, draining: () => this.drainControl.active,
        live: (j, g) => this.finish.live(j, g), changed: () => this.changed(),
        markRunning: (j, g) => this.resume.markRunning(j, g), pause: (j, g) => this.finish.pauseJob(j, g, 'paused'),
        stopSilently: j => this.finish.stopJob(j, 'abort', true), endGen: (j, g, result) => this.finish.endGen(j, g, result),
        recordBackendSession: (...args) => this.routing.recordBackendSession(...args),
        sleepAbortable: (j, g, ms) => this.execution.sleepAbortable(j, g, ms),
      }, job, gen),
      stopJob: (job, by, silent) => this.finish.stopJob(job, by, silent),
      endGen: (job, gen, result) => this.finish.endGen(job, gen, result),
      changed: () => this.changed(),
      warn: (job, kind) => notices.warn(job, kind),
      reportLongRun: (job, gen, kind) => notices.reportLongRun(job, gen, kind),
    });
    this.updates = new RunUpdates({
      persistence: this.persistence, monitor: o.monitor, steerWaitMs: o.steerWaitMs ?? 30_000,
      longContextTokens: this.longContextTokens, warnTokens: this.warnTokens, normFilePath,
      draining: () => this.drainControl.active,
      changed: () => this.changed(),
      tailChanged: job => this.tailChanged(job),
      scheduleDrainCancel: (job, gen, ctl) => this.drainControl.scheduleCancel(job, gen, ctl),
      reportLongContext: (job, gen, tokens) => notices.reportLongRun(job, gen, 'long_context', tokens),
      warnTokensExceeded: job => notices.warn(job, 'tokens'),
    });
    this.tools = new DelegateTools({
      draining: () => this.drainControl.active,
      wrapping: () => this.notifications.wrapping,
      owner: () => o.sessionId,
      closing: () => this.finish.isClosing,
      now: this.now,
      skills: o,
      persistence: this.persistence,
      notifications: this.notifications,
      routing: this.routing,
      find: id => this.table.find(id),
      someJob: test => this.table.all.some(test),
      create: (...args) => this.table.create(...args, this.now, mkProgress),
      mkProgress,
      addAlias: (job, id) => this.table.addAlias(job, id),
      start: (...args) => this.execution.start(...args),
      noteStart: (job, gen, prompt) => this.o.monitor?.noteDelegateStart(this.o.sessionId ?? '', gen.jobId, prompt, job.agent.name, job.conversationId),
      changed: () => this.changed(),
      stopJob: (job, by) => this.finish.stopJob(job, by),
      format: result => formatOutcome(result, helloMismatchNote),
      append: (job, text, mode) => this.updates.append(job, text, mode),
      fullPartial,
      statsOf,
      helloMismatchNote,
    });
    this.resume = new DelegateResume({ ...o, get resolveResumeCtx() { return o.resolveResumeCtx; },
      get authorizeSkill() { return o.authorizeSkill; }, markControlled: () => { this.persistedOwner = true; },
      authority: () => this.assignment }, {
      now: this.now, closed, live: (job, gen) => this.finish.live(job, gen), changed: () => this.changed(), mkProgress,
      table: this.table, persistence: this.persistence, notifications: this.notifications,
      execution: this.execution, drainControl: this.drainControl,
    });
    this.resume.restore();
  }

  changed(): void {
    if (this.disposed || this.finish.isClosing) return;
    this.o.onChange?.(this.table.list());
  }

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

export class DelegateJobs {
  private runtime: DelegateRuntime;
  private receivedFrom?: string;
  constructor(private readonly o: DelegateJobsOptions = {}) {
    this.runtime = new DelegateRuntime({ ...o });
  }
  private get table() { return this.runtime.table; }
  private get routing() { return this.runtime.routing; }
  private get persistence() { return this.runtime.persistence; }
  private get notifications() { return this.runtime.notifications; }
  private get finish() { return this.runtime.finish; }
  get assignment() { return this.runtime.assignment; }
  get controlled() { return this.runtime.controlled; }
  resumeAssignments(authority: import('../hub/assignmentRuntime.js').JobAuthority) { this.runtime.resumeAssignments(authority); }
  bindAssignment(authority: import('../hub/assignmentRuntime.js').JobAuthority) { return this.runtime.bindAssignment(authority); }

  /** 仅由协调器在同任务目标受理、首次唤醒前调用。重放不能带走来源后来新开的任务。 */
  transferDelegates(target: DelegateJobs): void {
    const from = this.o.sessionId, to = target.o.sessionId;
    if (!from || !to || from === to || this.controlled || target.controlled || this.runtime.disposed || target.runtime.disposed ||
        this.finish.isClosing || target.finish.isClosing) throw new Error('委派交接归属无效');
    if (target.receivedFrom === from || target.o.persist?.receivedFrom?.(from)) return;
    if (target.receivedFrom || target.table.all.length || target.notifications.pendingView().length ||
        target.unreadResultIds(to).length || target.wrapping || this.handoffPending() || target.handoffPending()) {
      throw new Error('委派交接目标已占用');
    }
    const data = this.persistence.snapshotPersisted();
    for (const job of data.jobs) if (isUnfinishedDelegate(job.state)) job.background = true;
    if (this.o.persist || target.o.persist) {
      if (!this.o.persist?.transfer || !target.o.persist?.receivedFrom ||
          this.o.persist.transferScope !== target.o.persist.transferScope) throw new Error('委派归属存储不可用');
      if (!this.o.persist.transfer(to, data)) return;
    }
    this.persistence.retainTransferred(data);
    const wrapping = this.wrapping;
    this.endWrapUp();
    for (const job of this.table.all) if (isUnfinishedDelegate(job.state)) job.background = true;
    target.forget();
    target.runtime = this.runtime;
    target.receivedFrom = from;
    // 保留后端、限流器和当前代次；后续事件、读写与恢复一律使用接收方端口。
    Object.assign(target.runtime.o, {
      sessionId: to, persist: target.o.persist, ids: target.o.ids, results: target.o.results,
      onChange: target.o.onChange, onFinish: target.o.onFinish, onEvents: target.o.onEvents,
      onProgress: target.o.onProgress, resolveResumeCtx: target.o.resolveResumeCtx,
      onJobResult: target.o.onJobResult, onLongRun: target.o.onLongRun, onOrphans: target.o.onOrphans,
      authorizeSkill: target.o.authorizeSkill, readRecord: target.o.readRecord,
    });
    this.runtime = new DelegateRuntime({ ...this.o });
    if (wrapping) this.beginWrapUp();
    this.runtime.changed();
    target.runtime.changed();
  }

  delegateStatus(): string {
    return this.controlled ? '' : this.notifications.delegateStatus(this.table.all);
  }

  /** MCP tools/call：name 不带前缀；返回 MCP 工具结果 */
  async callTool(name: string, args: Json, ctx: DelegateCtx, toolUseId: string, signal: AbortSignal): Promise<Json> {
    if ((this.controlled || ctx.assignment) && (!this.assignment
      || ctx.assignment?.authority !== this.assignment || !ctx.assignment.valid())) {
      return { isError: true, content: [{ type: 'text', text: '委派未获授权' }] };
    }
    return this.runtime.tools.callTool(name, args, ctx, toolUseId, signal);
  }

  /** 界面上用户点停止 */
  stopByToolUse(toolUseId: string): boolean {
    if (!toolUseId) return false;
    const job = this.table.runningByToolUse(toolUseId);
    if (this.controlled) return false;
    return job ? this.finish.stopJob(job, 'user') : false;
  }

  /** 界面上用户追加消息（默认 steer）；只对运行中的任务有效 */
  sendByToolUse(toolUseId: string, text: string, mode: DelegateSendMode = 'steer'): boolean {
    if (this.wrapping || !toolUseId || !text.trim()) return false;
    const job = this.table.runningByToolUse(toolUseId);
    if (!job) return false;
    if (this.controlled) return false;
    this.runtime.updates.append(job, text, mode);
    return true;
  }

  hasConversation(id: string) { return !!this.table.find(id); }

  list(): DelegateJobInfo[] {
    return this.table.list();
  }

  /** 当前内存中委派任务的索引视图（用于会话活动汇总叠加实时状态） */
  indexSnapshot(): DelegateIndexEntry[] {
    return this.persistence.indexSnapshot();
  }

  get wrapping(): boolean {
    return this.notifications.wrapping;
  }

  /** 交接只冻结新增、续跑和追加，保留已有任务及队列。 */
  beginWrapUp(): void {
    this.notifications.beginWrapUp(this.table.all);
  }

  endWrapUp(): void {
    this.notifications.endWrapUp();
  }

  /** 汇总待投通知与本次等待的前台委派结果，全文仍由 delegate_result 读取。 */
  handoffDigest(): { text: string; notifications: DelegateNotification[] } | null {
    return this.controlled ? null : this.notifications.handoffDigest();
  }

  /** 尚未成功送达主会话的通知列表快照 */
  pendingNotifications(): PendingNotification[] {
    return this.notifications.pendingNotifications();
  }

  hasPendingNotification(n: DelegateNotification): boolean {
    return this.notifications.hasPendingNotification(n);
  }

  /** 通知成功 r.inject() 后调用：移出待送达队列并立即落盘。交接时带上目标会话，让它也能读这些结果 */
  ackNotification(notification: DelegateNotification | readonly DelegateNotification[], target?: string, proof?: ArchiveProof): void {
    if (!this.controlled) this.notifications.ackNotification(notification, target, proof);
  }

  /** 仅供所属主会话压缩后恢复取结果入口，不重发通知、不改变已读状态。 */
  unreadResultIds(sessionId: string): string[] {
    return this.notifications.unreadResultIds(sessionId);
  }

  checkHandoffArchives(refs: readonly NoticeRef[]) {
    return this.o.persist?.checkArchives?.(refs);
  }

  /** 仅用于 delivered → done。纯内存宿主只签收原编号仍在队列的通知；缺席不证明已授权。 */
  deliveredNotices(target: string, refs: readonly NoticeRef[], proof?: ArchiveProof): DelegateNotification[] | null {
    if (this.o.persist) return this.handoffRemaining(target, refs, proof);
    const live = resolveNotices(refs, this.pendingNotifications().map(p => p.n));
    if (!live || refs.some((ref, i) => !ref.resultId && !live[i])) return null;
    return live.filter((n): n is DelegateNotification => !!n);
  }

  /** 两份队列按原引用逐项对应。已出队项须有精确授权；仍在队列的项即使已有授权也要签收。 */
  handoffRemaining(target: string, refs: readonly NoticeRef[], proof?: ArchiveProof): DelegateNotification[] | null {
    if (!refs.length) return [];
    if (proof && (this.runtime.disposed || this.finish.isClosing || !proof.valid())) return null;
    const persist = this.o.persist;
    const live = resolveNotices(refs, this.pendingNotifications().map(p => p.n));
    if (!live) return null;
    const pending = persist?.load()?.pendingNotifications;
    const saved = !persist ? live : pending && resolveNotices(refs, pending);
    if (!saved) return null;
    const remaining: DelegateNotification[] = [], completed: NoticeRef[] = [];
    for (const [i, ref] of refs.entries()) {
      const notice = live[i];
      if (!!notice !== !!saved[i]) return null;
      if (!notice) completed.push(ref);
      else {
        if (ref.resultId && persist?.hasResult?.(ref.resultId, ref.conversationId, proof) === false) return null;
        remaining.push(notice);
      }
    }
    if (completed.length && !persist?.transferred?.(target, completed, proof)) return null;
    return remaining;
  }

  handoffSaved(target: string, notices: readonly NoticeRef[], proof?: ArchiveProof): boolean {
    return notices.length > 0 && this.handoffRemaining(target, notices, proof)?.length === 0;
  }

  handoffPending(): boolean { return this.persistence.hasPendingHandoff(); }

  flushPersist(strict = false): Promise<void> {
    return this.persistence.flushPersist(strict);
  }

  /** 标记服务正在关闭：先刷掉待防抖的落盘，再停止后续落盘，且任何 gen 收尾都按 silent abort 处理，保持 running 状态 */
  beginClosing(): void {
    this.finish.beginClosing();
  }

  drain(opts: { timeoutMs: number }): Promise<DrainDelegatesReport> {
    return this.runtime.drainControl.begin(opts);
  }

  cancelDrain(): void {
    this.runtime.drainControl.cancel();
  }

  /** 全部停掉，不发通知，也不覆写内存与磁盘上的 running 状态（服务端关闭：下次启动据此续跑或报告中断） */
  abortAll(): void {
    this.beginClosing();
    this.runtime.drainControl.cancel('closing');
    this.runtime.orphans.cancelAll();
    for (const j of this.table.all) this.finish.stopJob(j, 'abort', true);
  }

  /** 会话永久删除：静默停掉任务、清空待送达通知并取消落盘定时器 */
  forget(): void {
    this.notifications.clear();
    this.abortAll();
    this.runtime.disposed = true;
    this.persistence.dispose();
  }
}
