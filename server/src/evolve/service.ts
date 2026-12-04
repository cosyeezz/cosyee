// 运行监控、问题清单与优化执行服务的统一编排层。
// 职责：
// - 持有 Monitor（30s 慢调用扫描）与 IssueStore（去重、阈值推送、自动归档）
// - 注册委派覆盖文件校验失败的上报回调
// - 把 Monitor 的可靠信号（排除等待类工具）升级为内置对象的问题
// - 封装 apply / revert / list / merge / promote / killOrphans 供 HTTP 与后续埋点调用
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  Evidence,
  EvolveApplyInput,
  EvolveChange,
  EvolveIssue,
  EvolveListResult,
  EvolveMemoryView,
  EvolveMetrics,
  EvolveReportInput,
  EvolveTarget,
  EvolveTargetSummary,
  EvolveTriageInput,
  HelloEvent,
  HelloEventInput,
  OrphanProcess,
  ServerMsg,
  ToolCallRecord,
} from '@cosyee/shared';
import { killTree } from '../claude/bin.js';
import type { DelegateJobResultInfo, DelegateLongRunInfo } from '../delegate/jobs.js';
import { classifyFailure } from '../delegate/failure.js';
import { isErrorReply } from '../delegate/replyCheck.js';
import { evolveConfig, setOverrideIssueReporter } from '../delegate/texts.js';
import {
  applyChanges as doApplyChanges,
  listChanges as doListChanges,
  listForCli as doListForCli,
  mergeUpstream as doMergeUpstream,
  promote as doPromote,
  readFileInfo,
  recordRegression,
  recordReplay as doRecordReplay,
  revertChange as doRevertChange,
  updateChangeVerdicts,
} from './apply.js';
import { HELLO_EVENT_KEEP_DAYS, HelloEventStore } from './helloEvents.js';
import { IssueStore } from './issues.js';
import { helloWsKeyOf, parseFeedbackSection, parseHelloMismatchSection } from './jobFeedback.js';
import { scanMemoryInbox } from './memoryScan.js';
import { buildMemoryView } from './memoryView.js';
import { computeMetrics, staleLeafCount, type MetricsWorkspace } from './metrics.js';
import { Monitor, jobEndAt, type MonitorSignal } from './monitor.js';
import { listWorkspaces } from './roots.js';
import { isBuiltinTarget, targetFiles, targetLabel } from './targets.js';
import { pendingUpstream } from './userAssets.js';

export interface EvolveServiceOptions {
  dataHome: string;
  sourceMode: () => boolean;
  sourceRepo?: () => string | null;
  broadcast: (msg: ServerMsg) => void;
  now?: () => number;
  /** 初始开关状态（缺省为 true） */
  initialEnabled?: boolean;
  /** 开关切换后的回调（持久化、重渲染内置 skill 插件等） */
  onEnabledChange?: (enabled: boolean) => void;
  /** 会话的工作目录（指标页把会话归到工作区用）；缺省时只按 hello 事件归属会话 */
  findCwd?: (sessionId: string) => Promise<string | null>;
}

/** 天生需要长时间等待用户输入 / 后台任务 / 权限确认的工具 */
const WAIT_TOOLS: ReadonlySet<string> = new Set([
  'AskUserQuestion',
  'ExitPlanMode',
  'EnterPlanMode',
  'Monitor',
  'TaskStop',
  'TaskOutput',
  'Sleep',
  'Agent',
  'Task',
  'PermissionRequest',
  'RequestPermission',
]);

const PERMISSION_TOOL_RE = /permission|can_use_tool/i;
const PERMISSION_SUMMARY_RE = /\b(?:waiting[_ ]for[_ ]permission|permission_prompt|can_use_tool)\b|\[waiting_permission\]/i;
const BASH_TOOL_RE = /^(?:Bash|Shell|PowerShell|run_command|execute_command)$/i;
const RUN_IN_BG_RE = /\brun_in_background\b/i;

/**
 * 是否为本来就长时间等待的工具调用（慢调用 / 卡住检测应排除，后续埋点也会复用）。
 * 排除：主会话 mcp__cosyee__delegate*、AskUserQuestion、ExitPlanMode、等待权限确认、
 * Monitor/TaskStop 等等待类工具、带 run_in_background 的 Bash。
 */
export function isWaitTool(tool: string, summary = ''): boolean {
  if (!tool) return false;
  if (tool.startsWith('mcp__cosyee__delegate')) return true;
  if (WAIT_TOOLS.has(tool)) return true;
  if (PERMISSION_TOOL_RE.test(tool)) return true;
  if (summary && PERMISSION_SUMMARY_RE.test(summary)) return true;
  if (BASH_TOOL_RE.test(tool) && summary && RUN_IN_BG_RE.test(summary)) return true;
  return false;
}

const SKILL_DIR_RE = /claude-plugin[/\\]skills[/\\]([a-z0-9-]+)[/\\]/i;
const SKILL_BIN_RE = /claude-plugin[/\\]bin[/\\]cosyee-([a-z0-9-]+?)(?:\.mjs)?(?=$|[\s"'`;&|)])/i;
const SKILL_PACK_RE = /claude-plugin[/\\]packs[/\\]([a-z0-9-]+)[/\\]/i;

/** 从主会话工具调用摘要里归因内置 skill（仅认 claude-plugin 下的 skills / bin / packs 路径） */
export function skillTargetFromSummary(summary: string): EvolveTarget | null {
  if (!summary) return null;
  for (const re of [SKILL_DIR_RE, SKILL_BIN_RE, SKILL_PACK_RE]) {
    const m = re.exec(summary);
    if (!m) continue;
    const candidate = `skill:cosyee:${m[1]!.toLowerCase()}`;
    if (isBuiltinTarget(candidate)) return candidate;
  }
  return null;
}

const EMPTY_UPSTREAM = new Map<string, { base: string; next: string }>();
const MEMORY_SCAN_INTERVAL_MS = 60 * 60_000;
const METRICS_TTL_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

function pickCall(c: ToolCallRecord): Pick<ToolCallRecord, 'tool' | 'summary' | 'durationMs' | 'status'> {
  return {
    tool: c.tool,
    summary: c.summary,
    ...(c.durationMs !== undefined ? { durationMs: c.durationMs } : {}),
    status: c.status,
  };
}

function clipTitlePart(s: string, max = 80): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function formatDuration(ms: number): string {
  if (ms >= 60_000) return `${Math.round(ms / 60_000)}m`;
  return `${Math.round(ms / 1000)}s`;
}

function formatTokenThreshold(tokens: number): string {
  if (tokens >= 10_000) {
    const wan = tokens / 10_000;
    return `${Number.isInteger(wan) ? wan : Number(wan.toFixed(1))} 万`;
  }
  return String(tokens);
}

function formatDurationZh(ms: number): string {
  if (ms >= 60_000) {
    const min = ms / 60_000;
    return `${Number.isInteger(min) ? min : Number(min.toFixed(1))} 分钟`;
  }
  return `${Math.max(1, Math.round(ms / 1000))} 秒`;
}

function targetOfCall(call: ToolCallRecord): EvolveTarget | null {
  if (call.scope === 'delegate') {
    if (!call.agent) return null;
    const t = `agent:${call.agent}`;
    return isBuiltinTarget(t) ? t : null;
  }
  return skillTargetFromSummary(call.summary);
}

export class EvolveService {
  readonly monitor: Monitor;
  readonly issues: IssueStore;
  readonly changesDir: string;
  private readonly memoryStateFile: string;
  private readonly now: () => number;
  private memoryScanTimer: ReturnType<typeof setInterval> | null = null;
  private _enabled: boolean;
  private closed = false;
  readonly helloEvents: HelloEventStore;
  private metricsCache: { at: number; value: Promise<EvolveMetrics> } | null = null;
  /** cwd → wsKey（helloWsKeyOf 要跑 git，结果缓存） */
  private readonly wsKeyOfCwd = new Map<string, string | null>();

  constructor(private readonly opts: EvolveServiceOptions) {
    this.now = opts.now ?? Date.now;
    this._enabled = opts.initialEnabled ?? true;
    this.changesDir = path.join(opts.dataHome, 'evolve', 'changes');
    this.memoryStateFile = path.join(opts.dataHome, 'evolve', 'memory-state.json');
    this.helloEvents = new HelloEventStore(path.join(opts.dataHome, 'evolve'), this.now);
    this.pruneHelloEvents();

    this.issues = new IssueStore({
      file: path.join(opts.dataHome, 'evolve', 'issues.json'),
      config: () => evolveConfig().issues,
      now: this.now,
      isBuiltinTarget,
      targetLabel,
      sourceMode: opts.sourceMode,
      sourceRepo: opts.sourceRepo,
      enabled: () => this._enabled,
      targetInfo: (t) => this.buildTargetInfo(t),
      verifyCommit: (hash) => this.commitExists(hash),
      onRegression: (_issueId, changeId, at) => {
        if (changeId) recordRegression(this.changesDir, changeId, _issueId, at);
      },
      onSummary: (summary) => opts.broadcast({ t: 'evolve', summary }),
    });

    this.monitor = new Monitor({
      dir: path.join(opts.dataHome, 'monitor'),
      config: () => evolveConfig().monitor,
      now: this.now,
      enabled: () => this._enabled,
      onSignal: (s) => this.onSignal(s),
    });

    setOverrideIssueReporter((info) => {
      if (this.closed || !this._enabled || !isBuiltinTarget(info.target)) return;
      this.issues.report({
        target: info.target,
        kind: 'invalid_override',
        severe: true,
        title: info.title,
        source: 'validation',
        evidence: { at: this.now(), sessionId: '', note: info.note },
      });
    });

    if (this._enabled) {
      this.monitor.startTimer();
      this.startMemoryScan();
    }
  }

  /** 当前是否开启自我优化 */
  get enabled(): boolean {
    return this._enabled;
  }

  /** 切换全局开关：持久化并重渲染插件，广播最新 summary；关闭时停表并丢弃未结束的运行中追踪 */
  setEnabled(on: boolean): boolean {
    const next = Boolean(on);
    if (this._enabled === next) return this._enabled;
    this._enabled = next;
    if (!next) {
      this.monitor.stopTimer();
      this.monitor.discardOpen();
      this.stopMemoryScan();
    } else if (!this.closed) {
      this.monitor.startTimer();
      this.startMemoryScan();
    }
    this.opts.onEnabledChange?.(next);
    this.opts.broadcast({ t: 'evolve', summary: this.issues.summary() });
    return this._enabled;
  }

  /** 主动上报一条内置对象问题（/api/evolve/report，cosyee-evolve report 脚本用）；带 jobId 时把执行任务的子代理类型补进证据；关闭时直接不记录并返回 null */
  reportIssue(input: EvolveReportInput): EvolveIssue | null {
    if (!this._enabled) return null;
    const jobAgent = input.jobId ? this.monitor.agentOfJob(input.jobId, input.sessionId || undefined) : undefined;
    const note = [jobAgent ? `agent=${jobAgent}` : '', input.evidence_note ?? ''].filter(Boolean).join('；');
    const evidence: Evidence | undefined =
      note || input.sessionId || input.jobId
        ? {
            at: this.now(),
            sessionId: input.sessionId ?? '',
            ...(input.jobId ? { jobId: input.jobId } : {}),
            ...(note ? { note } : {}),
          }
        : undefined;
    return this.issues.report({
      target: input.target,
      kind: input.kind,
      title: input.title,
      ...(input.layer !== undefined ? { layer: input.layer } : {}),
      suggestion: input.suggestion,
      severe: input.severe,
      evidence,
      source: input.source ?? 'report',
    });
  }

  /** 记录委派结束后残留的孤儿进程，并在 agent 为内置类型时记一条严重问题；关闭时直接忽略 */
  reportOrphans(o: OrphanProcess, agent?: string): void {
    if (!this._enabled) return;
    this.monitor.noteOrphans(o);
    if (!o.procs.length || !agent) return;
    const target = `agent:${agent}`;
    if (!isBuiltinTarget(target)) return;
    const desc = o.procs.map((p) => `${p.pid}: ${p.cmd}`).join('; ');
    this.issues.report({
      target,
      kind: 'orphan',
      severe: true,
      title: '委派结束后残留孤儿进程',
      source: 'monitor',
      evidence: {
        at: o.at,
        sessionId: o.sessionId,
        jobId: o.jobId,
        note: desc.slice(0, 500),
      },
    });
  }

  /** 记录委派子代理上下文过长、单次任务运行过久或长时间无动作的问题；关闭或非内置代理时直接忽略 */
  reportLongRun(info: DelegateLongRunInfo, agent?: string): void {
    if (!this._enabled || !agent) return;
    const target = `agent:${agent}`;
    if (!isBuiltinTarget(target)) return;
    const title =
      info.kind === 'long_context'
        ? `上下文超过 ${formatTokenThreshold(info.threshold)} token`
        : info.kind === 'silent'
          ? '子代理长时间无动作'
          : `单次任务超过 ${formatDurationZh(info.threshold)}`;
    const metric =
      info.kind === 'long_context'
        ? `当前上下文 ${info.contextTokens ?? 0} token`
        : `已运行 ${formatDurationZh(info.elapsedMs)}`;
    const parts = [`backend=${info.backend}`, metric];
    const desc = info.description.replace(/\s+/g, ' ').trim();
    if (desc) parts.push(`描述: ${desc.slice(0, 100)}`);
    const prompt = info.prompt.replace(/\s+/g, ' ').trim();
    if (prompt) parts.push(`prompt: ${prompt.slice(0, 200)}`);
    const calls = this.monitor.recentCallsFor(info.jobId, 5, info.sessionId || undefined).map(pickCall);
    this.issues.report({
      target,
      kind: info.kind === 'silent' ? 'stuck' : info.kind,
      layer: 'text',
      severe: false,
      title,
      source: 'monitor',
      evidence: {
        at: info.at,
        sessionId: info.sessionId,
        jobId: info.jobId,
        ...(calls.length ? { calls } : {}),
        note: parts.join('；'),
      },
    });
  }

  /**
   * 委派任务一代运行结束后的交付质量检查（DelegateJobs.onJobResult）：
   * 只读子代理改了文件记 out_of_scope；非用户中止、非额度 / 鉴权 / 限流的出错记 job_error；
   * 报告里的「## 问题反馈」每行一条（对象省略归执行的子代理），「## 知识库不符」记到任务所在仓库的 hello 对象。
   */
  reportJobResult(info: DelegateJobResultInfo & { agent: string }): void {
    if (!this._enabled) return;
    const agentTarget = `agent:${info.agent}`;
    const builtinAgent = isBuiltinTarget(agentTarget);
    const evidence = (note: string): Evidence => ({ at: info.at, sessionId: info.sessionId, jobId: info.jobId, note: note.slice(0, 500) });
    if (builtinAgent && info.readOnly && info.files.length) {
      this.issues.report({
        target: agentTarget,
        kind: 'out_of_scope',
        severe: true,
        title: '只读子代理改了文件',
        source: 'job',
        evidence: evidence(`backend=${info.backend}；改动：${info.files.slice(0, 10).join(', ')}`),
      });
    }
    if (builtinAgent && info.state === 'error' && info.error && !this.isAccountError(info.backend, info.error)) {
      this.issues.report({
        target: agentTarget,
        kind: 'job_error',
        severe: false,
        title: `任务出错: ${clipTitlePart(info.error)}`,
        source: 'job',
        evidence: evidence(`backend=${info.backend}${info.stopBy ? `；stopBy=${info.stopBy}` : ''}；${info.error}`),
      });
    }
    const text = info.response || '';
    for (const item of parseFeedbackSection(text)) {
      const named = item.target?.trim();
      const target = named && isBuiltinTarget(named) ? named : agentTarget;
      if (!isBuiltinTarget(target)) continue;
      this.issues.report({
        target,
        kind: 'other',
        severe: false,
        title: clipTitlePart(item.title, 200),
        source: 'job',
        evidence: evidence(`由 ${info.agent} 子代理反馈${named && named !== target ? `（原对象 ${named}）` : ''}`),
      });
    }
    const mismatches = parseHelloMismatchSection(text);
    if (mismatches.length) {
      const wsKey = helloWsKeyOf(info.cwd);
      const target = wsKey ? `hello:${wsKey}` : '';
      if (target && isBuiltinTarget(target)) {
        for (const m of mismatches) {
          this.issues.report({
            target,
            kind: 'doc_mismatch',
            severe: false,
            title: `知识库与代码不符: ${clipTitlePart(m)}`,
            source: 'job',
            evidence: evidence(`由 ${info.agent} 子代理在 ${info.cwd} 发现`),
          });
        }
      }
    }
  }

  /** 额度 / 限流 / 鉴权类出错与取消：是账号或用户的事，不算子代理的问题 */
  private isAccountError(backend: string, error: string): boolean {
    if (isErrorReply(backend, error, null, this.now())) return true;
    const kind = classifyFailure({ backend, message: error, model: null, now: this.now(), aborted: false }).kind;
    return kind === 'quota' || kind === 'rate_limit' || kind === 'auth' || kind === 'cancelled';
  }

  listForCli(target?: string): EvolveListResult {
    return doListForCli(this.issues, target);
  }

  applyChanges(input: EvolveApplyInput): EvolveChange {
    return doApplyChanges(input, this.issues, { changesDir: this.changesDir, now: this.now });
  }

  revertChange(changeId: string): EvolveChange {
    return doRevertChange(changeId, this.issues, { changesDir: this.changesDir, now: this.now });
  }

  resolveWithCommit(ids: readonly string[], commit: string): EvolveIssue[] {
    return this.issues.resolveWithCommit(ids, commit);
  }

  triage(input: EvolveTriageInput): EvolveIssue[] {
    return this.issues.triage(input);
  }

  memoryView(): EvolveMemoryView {
    return buildMemoryView({
      workspaces: listWorkspaces,
      stateFile: this.memoryStateFile,
    });
  }

  /** 回放评测结论写进变更；ref 是变更 id 或 hello:<wsKey>（该知识库最近一次变更） */
  recordReplay(ref: string, replay: unknown): EvolveChange {
    return doRecordReplay(this.changesDir, ref, replay, this.now());
  }

  listChanges(): EvolveChange[] {
    return doListChanges(this.changesDir);
  }

  mergeUpstream(file: string, content: string): void {
    doMergeUpstream(file, content);
  }

  promote(file: string): void {
    doPromote(file);
  }

  /** 只允许杀 monitor.orphans() 里记录过的孤儿进程 PID，杀完从孤儿列表移除 */
  killOrphans(pids: readonly number[], killFn: (pid: number) => void = killTree): number[] {
    const allowed = new Set<number>();
    for (const o of this.monitor.orphans()) {
      for (const p of o.procs) allowed.add(p.pid);
    }
    const killed: number[] = [];
    const seen = new Set<number>();
    for (const pid of pids) {
      if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid) || !allowed.has(pid)) continue;
      seen.add(pid);
      killFn(pid);
      killed.push(pid);
    }
    if (killed.length) this.monitor.clearOrphan(killed);
    return killed;
  }

  close(): Promise<void> {
    this.closed = true;
    setOverrideIssueReporter(null);
    this.monitor.stopTimer();
    this.stopMemoryScan();
    return this.issues.flush();
  }

  private runMemoryScan(): void {
    if (this.closed || !this._enabled) return;
    scanMemoryInbox({
      workspaces: listWorkspaces,
      stateFile: this.memoryStateFile,
      now: this.now,
      report: (r) => {
        this.issues.report({ ...r, source: 'scan' });
      },
    });
    this.issues.archiveStale();
    this.pruneHelloEvents();
    try {
      updateChangeVerdicts(this.changesDir, this.issues, (t, from, to) => this.activity(t, from, to), this.now(), evolveConfig().issues.verifyDays);
    } catch (e) {
      console.warn('[evolve] 更新变更结论失败:', e instanceof Error ? e.message : e);
    }
  }

  /**
   * 对象在 [from, to) 内的活动量（变更效果结论的分母）：
   * agent:X = 该子代理的委派任务数；skill:Y = 主会话里归因到该 skill 的调用数；hello:ws = 该工作区的 hello 查询事件数；其它对象不计（null）
   */
  activity(target: EvolveTarget, from: number, to: number): number | null {
    if (target.startsWith('agent:')) {
      const agent = target.slice('agent:'.length);
      return this.monitor.jobsSince(from).filter((j) => j.agent === agent && jobEndAt(j) < to).length;
    }
    if (target.startsWith('skill:')) {
      return this.monitor
        .callsSince(from)
        .filter((c) => c.scope === 'main' && (c.endedAt ?? c.startedAt) < to && skillTargetFromSummary(c.summary) === target).length;
    }
    if (target.startsWith('hello:')) {
      const wsKey = target.slice('hello:'.length);
      return this.helloEvents.since(from).filter((e) => e.wsKey === wsKey && e.at < to).length;
    }
    return null;
  }

  private pruneHelloEvents(): void {
    try {
      this.helloEvents.prune(HELLO_EVENT_KEEP_DAYS);
    } catch (e) {
      console.warn('[evolve] 清理 hello 事件失败:', e instanceof Error ? e.message : e);
    }
  }

  /** 记一条 hello CLI 查询事件（自我优化关闭时也记，只是指标用） */
  recordHelloEvent(input: HelloEventInput): HelloEvent {
    return this.helloEvents.append(input);
  }

  /** 面板「指标」页数据；5 分钟内重复请求直接用缓存 */
  metrics(force = false): Promise<EvolveMetrics> {
    const now = this.now();
    if (!force && this.metricsCache && now - this.metricsCache.at < METRICS_TTL_MS) return this.metricsCache.value;
    const value = this.computeMetricsNow(now);
    this.metricsCache = { at: now, value };
    value.catch(() => {
      if (this.metricsCache?.value === value) this.metricsCache = null;
    });
    return value;
  }

  private wsKeyOf(cwd: string): string | null {
    if (!this.wsKeyOfCwd.has(cwd)) this.wsKeyOfCwd.set(cwd, helloWsKeyOf(cwd));
    return this.wsKeyOfCwd.get(cwd)!;
  }

  private async computeMetricsNow(now: number): Promise<EvolveMetrics> {
    const since = now - 30 * DAY_MS;
    const calls = this.monitor.callsSince(since);
    const jobs = this.monitor.jobsSince(since);
    const helloEvents = this.helloEvents.since(since);
    const issues = this.issues.list();

    const sessionWs = new Map<string, string | null>();
    const findCwd = this.opts.findCwd;
    if (findCwd) {
      const ids = [...new Set(calls.filter((c) => c.scope === 'main').map((c) => c.sessionId))];
      await Promise.all(
        ids.map(async (id) => {
          const cwd = await findCwd(id).catch(() => null);
          sessionWs.set(id, cwd ? this.wsKeyOf(cwd) : null);
        }),
      );
    }

    const workspaces: MetricsWorkspace[] = [];
    const seen = new Set<string>();
    for (const w of listWorkspaces()) {
      const wsKey = this.wsKeyOf(w.path);
      if (!wsKey || seen.has(wsKey)) continue;
      seen.add(wsKey);
      workspaces.push({ wsKey, name: w.name, root: w.path });
    }
    // 只给有 hello 事件的工作区算过期叶子（要跑 git log）
    const active = new Set(helloEvents.map((e) => e.wsKey));
    for (const w of workspaces) if (active.has(w.wsKey)) w.staleLeaves = staleLeafCount(w.root);

    return computeMetrics({
      now,
      calls,
      jobs,
      helloEvents,
      issues,
      workspaces,
      wsOfSession: findCwd ? (id) => sessionWs.get(id) ?? null : null,
    });
  }

  /** bug 模式的修复提交必须在源码仓库里存在；没有源码仓库（或不是 git 仓库）时不校验 */
  private commitExists(hash: string): boolean {
    const repo = this.opts.sourceRepo?.();
    if (!repo || !fs.existsSync(path.join(repo, '.git'))) return true;
    const git = (args: string[]): boolean => {
      try {
        execFileSync('git', args, { cwd: repo, stdio: 'ignore', windowsHide: true, timeout: 10_000 });
        return true;
      } catch {
        return false;
      }
    };
    // 不是可用的 git 仓库（如测试里的空 .git）时无从校验
    if (!git(['rev-parse', '--verify', '--quiet', 'HEAD'])) return true;
    return git(['cat-file', '-e', `${hash}^{commit}`]);
  }

  private startMemoryScan(): void {
    this.stopMemoryScan();
    this.runMemoryScan();
    this.memoryScanTimer = setInterval(() => this.runMemoryScan(), MEMORY_SCAN_INTERVAL_MS);
    this.memoryScanTimer.unref?.();
  }

  private stopMemoryScan(): void {
    if (this.memoryScanTimer) clearInterval(this.memoryScanTimer);
    this.memoryScanTimer = null;
  }

  private onSignal(s: MonitorSignal): void {
    if (!this._enabled) return;
    switch (s.type) {
      case 'slow':
      case 'stuck': {
        const call = s.call;
        if (isWaitTool(call.tool, call.summary)) return;
        const target = targetOfCall(call);
        if (!target) return;
        const severe = s.type === 'stuck';
        const elapsed = call.durationMs ?? Math.max(0, this.now() - call.startedAt);
        const detail = clipTitlePart(call.summary);
        const prefix = severe ? '调用卡住' : '慢调用';
        const title = detail ? `${prefix} (${call.tool}): ${detail}` : `${prefix}: ${call.tool}`;
        this.issues.report({
          target,
          kind: severe ? 'stuck' : 'slow_call',
          severe,
          title,
          source: 'monitor',
          evidence: {
            at: this.now(),
            sessionId: call.sessionId,
            ...(call.jobId ? { jobId: call.jobId } : {}),
            calls: [pickCall(call)],
            note: `已运行 ${formatDuration(elapsed)}`,
          },
        });
        return;
      }
      case 'timeout': {
        const call = s.call;
        if (isWaitTool(call.tool, call.summary)) return;
        const target = targetOfCall(call);
        if (!target) return;
        const detail = clipTitlePart(call.summary);
        this.issues.report({
          target,
          kind: 'timeout',
          severe: false,
          title: detail ? `调用超时 (${call.tool}): ${detail}` : `调用超时: ${call.tool}`,
          source: 'monitor',
          evidence: {
            at: this.now(),
            sessionId: call.sessionId,
            ...(call.jobId ? { jobId: call.jobId } : {}),
            calls: [pickCall(call)],
            ...(call.error ? { note: call.error } : {}),
          },
        });
        return;
      }
      case 'repeat_cmd': {
        const ref = s.calls[s.calls.length - 1];
        if (!ref || isWaitTool(ref.tool, ref.summary)) return;
        const target = targetOfCall(ref);
        if (!target) return;
        const detail = clipTitlePart(ref.summary);
        this.issues.report({
          target,
          kind: 'repeat_cmd',
          severe: false,
          source: 'monitor',
          title: detail ? `重复执行命令 (${ref.tool}): ${detail}` : `重复调用工具: ${ref.tool}`,
          evidence: {
            at: this.now(),
            sessionId: ref.sessionId,
            ...(ref.jobId ? { jobId: ref.jobId } : {}),
            calls: s.calls.map(pickCall),
            note: `相同命令连续或多次执行 ${s.calls.length} 次`,
          },
        });
        return;
      }
      case 'retry_loop': {
        const ref = s.calls[s.calls.length - 1];
        if (!ref || isWaitTool(ref.tool, ref.summary)) return;
        const target = targetOfCall(ref);
        if (!target) return;
        const errPart = clipTitlePart(ref.error ?? ref.summary);
        this.issues.report({
          target,
          kind: 'retry_loop',
          severe: s.calls.length >= 3,
          source: 'monitor',
          title: errPart ? `同类错误反复重试 (${ref.tool}): ${errPart}` : `反复失败重试: ${ref.tool}`,
          evidence: {
            at: this.now(),
            sessionId: ref.sessionId,
            ...(ref.jobId ? { jobId: ref.jobId } : {}),
            calls: s.calls.map(pickCall),
            ...(ref.error ? { note: ref.error } : {}),
          },
        });
        return;
      }
      case 'redelegated': {
        // 先前任务是内置子代理时归到它（多半是交付不合格才重派），否则归委派指引
        const agentTarget = s.prevAgent ? `agent:${s.prevAgent}` : '';
        this.issues.report({
          target: agentTarget && isBuiltinTarget(agentTarget) ? agentTarget : 'delegate:guidance',
          kind: 'redelegated',
          severe: false,
          title: '短时间内重复委派相似任务',
          source: 'monitor',
          evidence: {
            at: this.now(),
            sessionId: s.sessionId,
            jobId: s.jobId,
            note: `与先前任务 ${s.prevJobId} 高度相似`,
          },
        });
        return;
      }
    }
  }

  private buildTargetInfo(target: EvolveTarget): Partial<EvolveTargetSummary> {
    const files = targetFiles(target);
    const fileSet = new Set(files);
    const upstreamPending = pendingUpstream()
      .filter((u) => fileSet.has(u.file))
      .map((u) => u.file);

    let current = 0;
    let factory = 0;
    let limit = 0;
    let hasText = false;
    for (const file of files) {
      if (file.endsWith('.json')) continue;
      const info = readFileInfo(file, target, EMPTY_UPSTREAM);
      if (!info) continue;
      hasText = true;
      current += info.chars;
      factory += info.factoryChars;
      limit += info.charLimit;
    }

    return {
      ...(hasText ? { chars: { current, factory, limit } } : {}),
      ...(upstreamPending.length ? { upstreamPending } : {}),
    };
  }
}
