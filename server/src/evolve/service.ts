import { TriggerConflicts } from './triggerConflicts.js';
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
  EvolveGrowthOverview,
  EvolveIssue,
  EvolveListResult,
  EvolveMemoryView,
  EvolveMetrics,
  EvolveReportInput,
  EvolveSkillRow,
  IssueAnchor,
  EvolveTarget,
  EvolveTargetSummary,
  EvolveTriageInput,
  HelloEvent,
  HelloEventInput,
  OrphanProcess,
  ServerMsg,
  SkillStageKey,
  SkillTriggerEvalInput,
  SkillTriggerEvalResult,
  SkillUpstreamInfo,
  ToolCallRecord,
} from '@cosyee/shared';
import { killTree } from '../cli/process.js';
import { isInside } from '../files.js';
import type { DelegateJobResultInfo } from '../delegate/jobs.js';
import type { DelegateLongRunInfo } from '../delegate/jobTypes.js';
import { classifyFailure } from '../delegate/failure.js';
import { isErrorReply } from '../delegate/replyCheck.js';
import { evolveConfig, setOverrideIssueReporter } from '../delegate/texts.js';
import {
  applyChanges as doApplyChanges,
  listChanges as doListChanges,
  listForCli as doListForCli,
  mergeUpstream as doMergeUpstream,
  previewUpstreamMerge as doPreviewUpstreamMerge,
  type UpstreamMergeRequest,
  promote as doPromote,
  readFileInfo,
  recordRegression,
  skillFilesOf,
  skillStructureOf,
  recordReplay as doRecordReplay,
  revertChange as doRevertChange,
  updateChangeVerdicts,
} from './apply.js';
import { judgeCliEvent, type CliEventInput } from './cliEvents.js';
import { HELLO_EVENT_KEEP_DAYS, HelloEventStore } from './helloEvents.js';
import { IssueStore } from './issues.js';
import { anchorFromMonitorCall, resolveAnchor } from './anchor.js';
import { traceIssue, type IssueTrace } from './trace.js';
import { cosyeeHome } from '../paths.js';
import { scheduler } from '../scheduler/index.js';
import type { TabConflictInfo } from '../browser/manager.js';
import { helloWsKeyOf } from './helloWsKey.js';
import { decodeObjectDir, factoryGrowthDir, footerPoints, PointRegistry, readGrowthConfig, userGrowthDir, writeGrowthConfig } from './points.js';
import { GROWTH_FILES, knowledgeEntries, noteGroups, pointStats } from './growthOverview.js';
import { getSourceRepo, isSourceRepo } from '../skillAssets.js';
import { EVOLVE_SKILL_DIRS, evolveFooter, syncUserSkillBlocks } from './skill.js';
import { scanMemoryInbox } from './memoryScan.js';
import { buildMemoryView } from './memoryView.js';
import { computeMetrics, staleLeafCount, type MetricsWorkspace } from './metrics.js';
import { Monitor, jobEndAt, type MonitorSignal } from './monitor.js';
import { listWorkspaces } from './roots.js';
import { builtinTargets, evaluableExtraTargets, isBuiltinTarget, listUserSkills, targetFiles, targetLabel, userSkillDir, userSkillName } from './targets.js';
import { pendingUpstream } from './userAssets.js';
import { SkillOptStore } from './skillOpt.js';
import { skillDisplayName, collectSkillCatalog, type VisibleSkills, runTriggerEval, type OneShotModelFn } from './triggerEval.js';
import { SkillUpstreamManager, type UpstreamFetcher } from './upstream.js';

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
  /** 纳入名单或上报点声明变化后的回调（重渲染内置 skill 页脚、同步自装 skill 区块） */
  onGrowthChange?: () => void;
  /** 自装 skill 列表（测试注入；缺省读配置目录 skills/） */
  userSkills?: () => { name: string; dir: string }[];
  /** 会话的工作目录（指标页把会话归到工作区用）；缺省时只按 hello 事件归属会话 */
  findCwd?: (sessionId: string) => Promise<string | null>;
  /** 一次性模型调用器（POST /api/evolve/trigger-eval 使用，默认从 server.ts 注入） */
  visibleSkills?: () => Promise<VisibleSkills>;
  conflictScan?: OneShotModelFn;
  oneShot?: OneShotModelFn;
  /** 测试注入：上游 skill-creator 拉取器与禁网开关 */
  upstreamFetcher?: UpstreamFetcher;
  disableUpstreamNetwork?: boolean;
}

/** 天生需要长时间等待用户输入 / 后台任务 / 权限确认的工具 */
const WAIT_TOOLS: ReadonlySet<string> = new Set([
  'AskUserQuestion',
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
const BASH_TOOL_RE = /^(?:Bash|Shell|PowerShell|Cmd|run_command|execute_command)$/i;
const RUN_IN_BG_RE = /\brun_in_background\b/i;

/**
 * 是否为本来就长时间等待的工具调用（慢调用 / 卡住检测应排除，后续埋点也会复用）。
 * 排除：主会话代理工具（含旧委派记录）、AskUserQuestion、等待权限确认、
 * Monitor/TaskStop 等等待类工具、带 run_in_background 的 Bash。
 */
export function isWaitTool(tool: string, summary = ''): boolean {
  if (!tool) return false;
  if (/^(?:mcp__cosyee__)?Agent(?:Start|Append|Cancel|Result|List)$/.test(tool)) return true;
  if (WAIT_TOOLS.has(tool)) return true;
  if (PERMISSION_TOOL_RE.test(tool)) return true;
  if (summary && PERMISSION_SUMMARY_RE.test(summary)) return true;
  if (BASH_TOOL_RE.test(tool) && summary && RUN_IN_BG_RE.test(summary)) return true;
  return false;
}

const SKILL_DIR_RE = /(?:^|[/\\])(?:builtin|claude-plugin)[/\\]skills[/\\]([a-z0-9-]+)[/\\]/i;
const SKILL_BIN_RE = /(?:^|[/\\])(?:builtin|claude-plugin)[/\\]bin[/\\]cosyee-([a-z0-9-]+?)(?:\.mjs)?(?=$|[\s"'`;&|)])/i;
const SKILL_PACK_RE = /(?:^|[/\\])(?:builtin|claude-plugin)[/\\]packs[/\\]([a-z0-9-]+)[/\\]/i;

/** 从主会话工具调用摘要里归因内置 skill（兼容新旧内置资源根的 skills / bin / packs 路径） */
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
let nextServiceId = 0;

/** 委派类系统信号的定位点：父会话 + 任务自有 id（conversationId，与 COSYEE_TASK_ID 一致；取不到时不填 taskId；没有具体调用，toolUseId 缺省） */
function delegateAnchor(sessionId: string, conversationId?: string): IssueAnchor {
  return { ...(sessionId ? { sessionId } : {}), ...(conversationId ? { taskId: conversationId } : {}), source: 'delegate' };
}

function pickCall(c: ToolCallRecord): Pick<ToolCallRecord, 'tool' | 'summary' | 'durationMs' | 'status'> {
  return {
    tool: c.tool,
    summary: c.summary,
    ...(c.durationMs !== undefined ? { durationMs: c.durationMs } : {}),
    status: c.status,
  };
}

/** 上报点问题的标题：exec_issue 用现象；hello.miss 沿用旧 kb_miss 的格式；其余用去重字段值 */
function pointTitle(id: string, dedupe: string[], f: Record<string, string>): string {
  if (id === 'exec_issue') return f.what ?? '';
  if (id === 'hello.miss') return `知识库未命中：${(f.query ?? '').slice(0, 60)}`;
  return `${id}：${dedupe.map((n) => f[n] ?? '').join(' / ')}`;
}

/** 上报命令所在目录的工作区根目录（git toplevel，worktree 取 worktree 自己的根）；不是 git 仓库时用目录本身；目录不存在返回 null */
function workspaceRootOf(cwd: string): string | null {
  try {
    if (!fs.statSync(cwd).isDirectory()) return null;
  } catch {
    return null;
  }
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (top) return path.resolve(top);
  } catch {
    /* 不是 git 仓库 */
  }
  return path.resolve(cwd);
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
  private readonly schedulerKey = String(++nextServiceId);
  private readonly schedulerOwner = `evolve:${this.schedulerKey}`;
  private _enabled: boolean;
  private closed = false;
  readonly helloEvents: HelloEventStore;
  readonly upstream: SkillUpstreamManager;
  readonly skillOpt: SkillOptStore;
  private metricsCache: { at: number; value: Promise<EvolveMetrics> } | null = null;
  /** cwd → wsKey（helloWsKeyOf 要跑 git，结果缓存） */
  private readonly wsKeyOfCwd = new Map<string, string | null>();

  readonly triggerConflicts: TriggerConflicts;
  constructor(private readonly opts: EvolveServiceOptions) {
    const model = opts.oneShot ?? (async () => { throw new Error('未配置一次性模型'); });
    this.triggerConflicts = new TriggerConflicts(opts.dataHome,
      opts.visibleSkills ?? (async () => ({ source: 'default', catalog: collectSkillCatalog('', '') })),
      opts.conflictScan ?? model, model);
    this.now = opts.now ?? Date.now;
    this._enabled = opts.initialEnabled ?? true;
    this.changesDir = path.join(opts.dataHome, 'evolve', 'changes');
    this.memoryStateFile = path.join(opts.dataHome, 'evolve', 'memory-state.json');
    this.helloEvents = new HelloEventStore(path.join(opts.dataHome, 'evolve'), this.now);
    this.pruneHelloEvents();

    this.issues = new IssueStore({
      points: new PointRegistry({ factoryDir: factoryGrowthDir(), userDir: userGrowthDir(opts.dataHome) }),
      onHit: (h) =>
        this.helloEvents.appendHit({
          point: h.point,
          target: h.target,
          ...(h.anchor?.sessionId ? { sessionId: h.anchor.sessionId } : {}),
          ...(h.anchor?.taskId ? { taskId: h.anchor.taskId } : {}),
        }),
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

    this.upstream = new SkillUpstreamManager({
      dataHome: opts.dataHome,
      now: this.now,
      ...(opts.upstreamFetcher ? { fetcher: opts.upstreamFetcher } : {}),
      ...(opts.disableUpstreamNetwork !== undefined ? { disableNetwork: opts.disableUpstreamNetwork } : {}),
      onInvalid: ({ commit, reason }) => this.reportUpstreamInvalid(commit, reason),
    });

    this.skillOpt = new SkillOptStore({
      dataHome: opts.dataHome,
      changesDir: this.changesDir,
      issues: this.issues,
      now: this.now,
    });

    setOverrideIssueReporter((info) => {
      if (this.closed || !this._enabled || !isBuiltinTarget(info.target)) return;
      this.issues.report({
        target: info.target,
        point: 'sys.invalid_override',
        severe: true,
        title: info.title,
        source: 'validation',
        evidence: { at: this.now(), sessionId: '', note: info.note },
      });
    });

    if (this._enabled) {
      this.monitor.startTimer();
      this.startMaintenance();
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
      scheduler.disposeOwner(this.schedulerOwner);
    } else if (!this.closed) {
      this.monitor.startTimer();
      this.startMaintenance();
      this.startUpstreamCheck();
    }
    this.opts.onEnabledChange?.(next);
    this.opts.broadcast({ t: 'evolve', summary: this.issues.summary() });
    return this._enabled;
  }

  /** 按问题的定位点拉出原始记录前后片段（cosyee-evolve trace）；问题不存在返回 null */
  traceIssue(id: string): IssueTrace | null {
    const issue = this.issues.get(id);
    if (!issue) return null;
    return traceIssue(issue, {
      monitorDir: path.join(this.opts.dataHome, 'monitor'),
      delegatesDir: path.join(this.opts.dataHome, 'delegates'),
      traceDir: path.join(cosyeeHome(), 'trace'),
    });
  }

  /** 上报点注册表（声明 + 内置点） */
  get points(): PointRegistry {
    return this.issues.points;
  }

  /**
   * 按上报点声明记录一条问题（/api/evolve/report，cosyee-evolve report / cosyee-hello miss 用）：校验必填与校验器，sys.* 一律拒绝（抛错）；
   * 带 jobId 时把执行任务的子代理类型补进证据；关闭时校验通过后不记录并返回 null
   */
  reportIssue(input: EvolveReportInput): EvolveIssue | null {
    const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : undefined;
    const v = this.points.validate(input.point, input.fields, {
      targets: () => builtinTargets().map((t) => t.target),
      isTarget: isBuiltinTarget,
      workspaceRoot: cwd ? workspaceRootOf(cwd) : null,
    });
    if (!v.ok) throw new Error(v.error);
    if (!this._enabled) return null;
    const f = v.fields;
    const target = this.pointTarget(v.point.id, v.point.owner, f, cwd);
    const jobAgent = input.jobId ? this.monitor.agentOfJob(input.jobId, input.sessionId || undefined) : undefined;
    const body =
      v.point.id === 'exec_issue'
        ? (f.evidence ?? '')
        : v.point.fields.map((x) => `${x.name}: ${f[x.name] ?? '（无）'}`).join('\n');
    const note = [jobAgent ? `agent=${jobAgent}` : '', body].filter(Boolean).join('；');
    const evidence: Evidence = {
      at: this.now(),
      sessionId: input.sessionId ?? '',
      ...(input.jobId ? { jobId: input.jobId } : {}),
      ...(note ? { note } : {}),
    };
    const identity: IssueAnchor = { ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.taskId ? { taskId: input.taskId } : {}) };
    // 定位点：按会话 + 时间 + 命令原文匹配上报命令所在的工具调用；匹配不到就只留会话 / 任务 id（无定位点）
    const located = resolveAnchor(
      { point: v.point.id, fields: f, ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.taskId ? { taskId: input.taskId } : {}) },
      { running: () => this.monitor.running(), delegatesDir: path.join(this.opts.dataHome, 'delegates'), now: this.now, log: (m) => console.warn(`[evolve] ${m}`) },
    );
    const anchor: IssueAnchor | undefined = located ?? (Object.keys(identity).length ? identity : undefined);
    return this.issues.report({
      target,
      point: v.point.id,
      fields: f,
      title: pointTitle(v.point.id, v.point.dedupe, f),
      evidence,
      ...(anchor ? { anchor } : {}),
      source: input.source ?? 'report',
    });
  }

  /** 上报点的问题归到哪个对象：exec_issue 取 target 字段；hello 的点归到调用所在工作区的 hello:<wsKey>；其余归声明所在对象 */
  private pointTarget(id: string, owner: string | undefined, fields: Record<string, string>, cwd: string | undefined): string {
    if (id === 'exec_issue') return fields.target!;
    if (owner === 'skill:cosyee:hello') {
      const wsKey = cwd ? this.wsKeyOf(cwd) : null;
      if (!wsKey) throw new Error('无法确定工作区（缺少 cwd 或目录不存在）');
      return `hello:${wsKey}`;
    }
    if (!owner) throw new Error(`上报点 ${id} 没有归属对象`);
    return owner;
  }

  /** 上游 skill-creator 契约校验未通过：保留旧版，向「问题」页上报 sys.upstream_invalid */
  reportUpstreamInvalid(commit: string, reason: string): void {
    if (!this._enabled) return;
    const target = 'skill:cosyee:builtin-skill-creator';
    if (!isBuiltinTarget(target)) return;
    const short = commit.length > 7 ? commit.slice(0, 7) : commit;
    this.issues.report({
      target,
      point: 'sys.upstream_invalid',
      layer: 'code',
      severe: true,
      title: `上游 skill-creator 更新 ${short} 契约校验未通过`,
      source: 'scan',
      evidence: { at: this.now(), sessionId: '', note: `commit=${commit}；${reason}` },
    });
  }

  /** GET /api/evolve/upstream：返回当前状态，超过 24h 未检查时在后台触发检查（不阻塞返回） */
  upstreamInfo(): SkillUpstreamInfo {
    this.upstream.maybeCheckInBackground();
    return this.upstream.info();
  }

  /** POST /api/evolve/upstream/check：立即检查更新 */
  checkUpstream(): Promise<SkillUpstreamInfo> {
    return this.upstream.checkNow();
  }

  /** 自研触发评估（POST /api/evolve/trigger-eval） */
  async triggerEval(input: SkillTriggerEvalInput, signal?: AbortSignal): Promise<SkillTriggerEvalResult> {
    if (!this.opts.oneShot) {
      return Promise.reject(new Error('触发评估不可用：未配置一次性模型调用器'));
    }
    const visible = await this.opts.visibleSkills?.();
    return runTriggerEval(input, { oneShot: this.opts.oneShot, catalog: visible ? (target, description) => {
      const name = skillDisplayName(target);
      const candidate = { name, target, description };
      const catalog = visible.catalog.map(s => s.name === name || s.target === target ? candidate : s);
      if (!catalog.includes(candidate)) catalog.push(candidate);
      return catalog;
    } : undefined }, signal);
  }

  /** 阶段会话回到空闲时调用：若阶段仍为 run 且未写回结果，标记为 issue */
  onStageSessionIdle(sessionId: string): void {
    this.skillOpt.onSessionIdle(sessionId);
  }

  /** 阶段会话派生接续会话时，把阶段指针与活跃跟踪切到新会话 */
  onStageSessionContinued(
    fromId: string,
    toId: string,
    mark: { target: string; stage: SkillStageKey },
    cwd: string,
  ): boolean {
    return this.skillOpt.adoptContinuedSession(fromId, toId, mark, cwd);
  }

  /** hello CLI check 命令发现索引超字数：服务端内部记 sys.index_overflow（hello CLI 不能直接上报 sys.*） */
  reportIndexOverflow(wsKey: string, items: { rel: string; chars: number }[], limit: number, sessionId?: string): void {
    if (!this._enabled) return;
    const target = `hello:${wsKey}`;
    if (!isBuiltinTarget(target)) return;
    for (const it of items) {
      this.issues.report({
        target,
        point: 'sys.index_overflow',
        severe: true,
        title: `项目知识索引超字数：${it.rel}`,
        source: 'hello',
        ...(sessionId ? { anchor: { sessionId } } : {}),
        evidence: { at: this.now(), sessionId: sessionId ?? '', note: `docs/hello/${it.rel} 当前 ${it.chars} 字，超过上限 ${limit} 字` },
      });
    }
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
      point: 'sys.orphan',
      anchor: delegateAnchor(o.sessionId, o.conversationId),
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

  /** 浏览器主会话的活动页被子会话占用（BrowserSession.refreshChildren 已做边沿去重）：记到 browser skill；关闭时忽略 */
  reportTabConflict(info: TabConflictInfo): void {
    if (!this._enabled) return;
    const target = 'skill:cosyee:browser';
    if (!isBuiltinTarget(target)) return;
    const note = [
      info.caller ? `caller=${info.caller}` : '',
      `owner=${info.owner}`,
      `tab=${info.targetId}`,
      info.url ? `url=${info.url}` : '',
      info.title ? `title=${info.title}` : '',
    ]
      .filter(Boolean)
      .join('；');
    this.issues.report({
      target,
      point: 'sys.tab_conflict',
      severe: false,
      title: '浏览器标签页被别的会话占用',
      source: 'monitor',
      evidence: { at: info.at, sessionId: '', note: note.slice(0, 500) },
    });
  }

  /**
   * CLI 执行事件（toolkit / offices / video / browser）：服务端判定 429 / 403 / 风控 / 超时 / 慢 / 反复失败并记 sys.*，
   * anchor 用 {sessionId, taskId}，trace 据此拉出 CLI 执行日志。关闭时忽略；返回记下的上报点数
   */
  recordCliEvent(evt: CliEventInput): number {
    if (!this._enabled) return 0;
    const target = `skill:cosyee:${evt.skill}`;
    if (!isBuiltinTarget(target)) return 0;
    const anchor = evt.sessionId || evt.taskId ? { ...(evt.sessionId ? { sessionId: evt.sessionId } : {}), ...(evt.taskId ? { taskId: evt.taskId } : {}) } : undefined;
    let n = 0;
    for (const j of judgeCliEvent(evt)) {
      try {
        this.issues.report({
          target,
          point: j.point,
          severe: j.severe,
          title: j.title,
          source: 'monitor',
          ...(anchor ? { anchor } : {}),
          evidence: { at: evt.at, sessionId: evt.sessionId ?? '', note: j.note },
        });
        n++;
      } catch (e) {
        console.warn('[evolve] 记录 CLI 执行事件失败:', e instanceof Error ? e.message : e);
      }
    }
    return n;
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
      point: `sys.${info.kind === 'silent' ? 'stuck' : info.kind}`,
      layer: 'text',
      severe: false,
      anchor: delegateAnchor(info.sessionId, info.conversationId),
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
   * 只读子代理改了文件记 out_of_scope；正常结束但 0 次工具调用记 empty_job；非用户中止、非额度 / 鉴权 / 限流的出错记 job_error；
   */
  reportJobResult(info: DelegateJobResultInfo & { agent: string }): void {
    if (!this._enabled) return;
    const agentTarget = `agent:${info.agent}`;
    const builtinAgent = isBuiltinTarget(agentTarget);
    const evidence = (note: string): Evidence => ({ at: info.at, sessionId: info.sessionId, jobId: info.jobId, note: note.slice(0, 500) });
    // 只读子代理允许写临时目录与账号配置（跑测试需要），只有改到项目目录内的文件才算越界
    const scoped = info.cwd ? info.files.filter((f) => isInside(f, info.cwd)) : info.files;
    if (builtinAgent && info.readOnly && scoped.length) {
      this.issues.report({
        target: agentTarget,
        point: 'sys.out_of_scope',
        anchor: delegateAnchor(info.sessionId, info.conversationId),
        severe: true,
        title: '只读子代理改了文件',
        source: 'job',
        evidence: evidence(`backend=${info.backend}；改动：${scoped.slice(0, 10).join(', ')}`),
      });
    }
    if (builtinAgent && info.state === 'done' && info.toolCalls === 0) {
      this.issues.report({
        target: agentTarget,
        point: 'sys.empty_job',
        severe: false,
        title: '委派 0 次工具调用即结束',
        source: 'job',
        anchor: delegateAnchor(info.sessionId, info.conversationId),
        evidence: evidence(`backend=${info.backend}；子代理没有调用任何工具就结束`),
      });
    }
    if (builtinAgent && info.state === 'error' && info.error && !this.isAccountError(info.backend, info.error)) {
      this.issues.report({
        target: agentTarget,
        point: 'sys.job_error',
        anchor: delegateAnchor(info.sessionId, info.conversationId),
        severe: false,
        title: `任务出错: ${clipTitlePart(info.error)}`,
        source: 'job',
        evidence: evidence(`backend=${info.backend}${info.stopBy ? `；stopBy=${info.stopBy}` : ''}；${info.error}`),
      });
    }
  }

  /** 额度 / 限流 / 鉴权类出错与取消：是账号或用户的事，不算子代理的问题 */
  private isAccountError(backend: string, error: string): boolean {
    if (isErrorReply(backend, error, null, this.now())) return true;
    const kind = classifyFailure({ backend, message: error, model: null, now: this.now(), aborted: false }).kind;
    return kind === 'quota' || kind === 'rate_limit' || kind === 'auth' || kind === 'cancelled';
  }

  listForCli(target?: string, point?: string): EvolveListResult {
    return doListForCli(this.issues, target, point, { growthDir: path.join(path.dirname(this.changesDir), 'growth') });
  }

  applyChanges(input: EvolveApplyInput): EvolveChange {
    const change = doApplyChanges(input, this.issues, { changesDir: this.changesDir, now: this.now });
    // 写了 @growth 声明就重载上报点注册表，并按新声明重渲染页脚
    if (change.files.some((f) => f.file.startsWith('@growth/'))) {
      this.points.reload();
      this.opts.onGrowthChange?.();
    }
    return change;
  }

  revertChange(changeId: string): EvolveChange {
    const change = doRevertChange(changeId, this.issues, { changesDir: this.changesDir, now: this.now });
    if (change.files.some((f) => f.file.startsWith('@growth/'))) {
      this.points.reload();
      this.opts.onGrowthChange?.();
    }
    return change;
  }

  // ---- 纳入成长（页脚按上报点声明渲染） ----

  private get userGrowthDir(): string {
    return userGrowthDir(this.opts.dataHome);
  }

  /** 当前纳入成长的对象 id（用户层 growth/config.json 整体覆盖出厂名单） */
  growthIncluded(): string[] {
    return readGrowthConfig({ factoryDir: factoryGrowthDir(), userDir: this.userGrowthDir }).included;
  }

  /** 可纳入成长的对象：参与优化的内置 skill 与已装的自装 skill */
  isGrowthCandidate(target: string): boolean {
    if (target.startsWith('skill:') && EVOLVE_SKILL_DIRS[target.slice('skill:'.length)]) return true;
    const name = userSkillName(target);
    if (name === null) return false;
    return this.opts.userSkills ? this.opts.userSkills().some((s) => s.name === name) : userSkillDir(name) !== null;
  }

  /**
   * 设置某个 skill 是否纳入成长：写用户层名单（整体覆盖出厂名单），随后重渲染页脚并同步自装 skill 区块。
   * 纳入不可纳入的对象时抛错（已不存在的对象仍可移出名单）；返回新名单
   */
  setGrowthIncluded(target: string, included: boolean): string[] {
    const cur = this.growthIncluded();
    if (cur.includes(target) === included) return cur;
    if (included && !this.isGrowthCandidate(target)) throw new Error(`不能纳入成长的对象: ${target}`);
    const next = included ? [...cur, target] : cur.filter((t) => t !== target);
    writeGrowthConfig(this.userGrowthDir, next);
    // 名单变化可能伴随手工改过的 points.json，重载一次再重渲染
    this.points.reload();
    this.opts.onGrowthChange?.();
    return next;
  }

  /** 面板 Skill 页：内置 skill（含 evolve 自身）在前、自装在后，组内按名字排序；读不到文件时 structure 为 null */
  listSkillRows(): EvolveSkillRow[] {
    const included = new Set(this.growthIncluded());
    const open = new Map<string, number>();
    for (const i of this.issues.list()) {
      if (i.status === 'open' || i.status === 'verifying') open.set(i.target, (open.get(i.target) ?? 0) + 1);
    }
    const seen = new Set<string>();
    const rows: EvolveSkillRow[] = [];
    for (const t of [...builtinTargets(), ...evaluableExtraTargets()]) {
      const target = t.target;
      const user = userSkillName(target);
      if ((user === null && !target.startsWith('skill:cosyee:')) || seen.has(target)) continue;
      seen.add(target);
      let structure: EvolveSkillRow['structure'] = null;
      try {
        structure = skillStructureOf(target, skillFilesOf(target), this.userGrowthDir);
      } catch {
        /* 读不到就留 null */
      }
      const opt = this.skillOpt.summaryForRow(target);
      rows.push({
        target,
        name: user ?? target.slice('skill:cosyee:'.length),
        kind: user === null ? 'builtin' : 'user',
        included: included.has(target),
        candidate: this.isGrowthCandidate(target),
        structure,
        openIssues: open.get(target) ?? 0,
        tokens: opt.tokens,
        stages: opt.stages,
        stageAt: opt.stageAt,
        ...(opt.staleBy ? { staleBy: opt.staleBy } : {}),
        ...(opt.pattern ? { pattern: opt.pattern } : {}),
      });
    }
    return rows.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'builtin' ? -1 : 1));
  }

  /** 「自成长」页：已纳入对象的上报点 7/30 天统计、CLI 经验库汇总、growth 知识库文件清单 */
  growthOverview(): EvolveGrowthOverview {
    // 声明文件可能被手工改过（或应用前才写），读之前重载一次，保证页面与实际一致
    this.points.reload();
    const now = this.now();
    const home = cosyeeHome();
    const repo = this.opts.sourceRepo?.() ?? getSourceRepo();
    return {
      points: pointStats({
        included: this.growthIncluded(),
        decls: this.points.list(),
        issues: this.issues.list(),
        now,
        home,
        helloCounts: (since) => this.helloEvents.countsSince(since),
      }),
      notes: noteGroups(home, now),
      knowledge: knowledgeEntries(factoryGrowthDir(), this.userGrowthDir, decodeObjectDir),
      sourceMode: this.opts.sourceMode() && !!repo,
    };
  }

  /**
   * 仅源码模式：把用户层 growth/<对象目录>/<文件名> 写成出厂版本 server/src/evolve/growth/<对象目录>/<文件名>，
   * 随后与 apply 改 @growth 一样重载声明并重渲染页脚。file 形如 skill__cosyee__hello/points.json
   */
  promoteGrowth(file: string): void {
    const m = /^([^/\\]+)\/([^/\\]+)$/.exec(file);
    if (!m) throw new Error(`growth 文件必须是 <对象目录>/<文件名>: ${file}`);
    const [, dir, name] = m as unknown as [string, string, string];
    if (!GROWTH_FILES.includes(name)) throw new Error(`只能回写 ${GROWTH_FILES.join('、')}: ${name}`);
    if (dir === '.' || dir === '..' || decodeObjectDir(dir) === null) throw new Error(`不是对象目录: ${dir}`);
    const repo = this.opts.sourceRepo?.() ?? getSourceRepo();
    if (!this.opts.sourceMode() || !repo || !isSourceRepo(repo)) throw new Error('仅源码模式可回写出厂版本');
    const src = path.join(this.userGrowthDir, dir, name);
    let text: string;
    try {
      text = fs.readFileSync(src, 'utf8');
    } catch {
      throw new Error(`用户目录里没有这个文件: ${file}`);
    }
    const dest = path.join(repo, 'server', 'src', 'evolve', 'growth', dir, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (!fs.existsSync(dest) || fs.readFileSync(dest, 'utf8') !== text) fs.writeFileSync(dest, text, 'utf8');
    this.points.reload();
    this.opts.onGrowthChange?.();
  }

  /** 某 skill（对象 id，如 skill:cosyee:hello）的「上报」页脚；开关关闭、未纳入或没有可渲染的上报点时为 undefined */
  growthFooter(target: string): string | undefined {
    if (!this._enabled || !this.growthIncluded().includes(target)) return undefined;
    return evolveFooter(footerPoints(this.points.list(), target));
  }

  /** 把「上报」一节写进 / 移出自装 skill 原件末尾的标记区块（纳入状态、开关切换与服务启动时调用）；返回改写过的文件 */
  syncUserSkillBlocks(): string[] {
    const record = path.join(this.userGrowthDir, 'blocks.json');
    let owned: string[] = [];
    try {
      const d = JSON.parse(fs.readFileSync(record, 'utf8')) as { files?: unknown };
      if (Array.isArray(d.files)) owned = d.files.filter((f): f is string => typeof f === 'string');
    } catch {
      /* 没有记录：本数据目录还没写过区块 */
    }
    const skills = (this.opts.userSkills ?? listUserSkills)();
    const r = syncUserSkillBlocks(skills, (name) => this.growthFooter(`skill:user:${name}`), owned);
    if (JSON.stringify(r.owned) !== JSON.stringify([...owned].sort())) {
      fs.mkdirSync(this.userGrowthDir, { recursive: true });
      fs.writeFileSync(record, `${JSON.stringify({ files: r.owned }, null, 2)}\n`, 'utf8');
    }
    return r.changed;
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

  previewUpstreamMerge(file: string) {
    return doPreviewUpstreamMerge(file);
  }

  mergeUpstream(file: string, request: string | UpstreamMergeRequest): EvolveChange {
    return doMergeUpstream(file, request, { changesDir: this.changesDir, now: this.now });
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
    this.triggerConflicts.close();
    this.closed = true;
    setOverrideIssueReporter(null);
    this.monitor.stopTimer();
    scheduler.disposeOwner(this.schedulerOwner);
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

  /** 首次检查由服务端在代理启动后触发。 */
  startUpstreamCheck(): void {
    if (!this.closed && this._enabled) this.upstream.maybeCheckInBackground();
  }

  private startMaintenance(): void {
    this.runMemoryScan();
    scheduler.upsertKeyed({
      id: 'evolve.memory-scan',
      owner: this.schedulerOwner,
      title: '扫描记忆收件箱和优化记录',
      group: 'infra',
      lane: 'disk',
      cost: 'medium',
      schedule: { kind: 'interval', everyMs: MEMORY_SCAN_INTERVAL_MS },
      run: () => this.runMemoryScan(),
    }, this.schedulerKey);
    scheduler.upsertKeyed({
      id: 'evolve.upstream-check',
      owner: this.schedulerOwner,
      title: '检查官方技能上游更新',
      group: 'infra',
      lane: 'network',
      cost: 'low',
      enabled: () => !this.closed && this._enabled,
      schedule: { kind: 'interval', everyMs: DAY_MS },
      run: async () => { await this.upstream.checkNow().catch(() => {}); },
    }, this.schedulerKey);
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
          point: severe ? 'sys.stuck' : 'sys.slow_call',
          anchor: anchorFromMonitorCall(call),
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
          point: 'sys.timeout',
          anchor: anchorFromMonitorCall(call),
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
          point: 'sys.repeat_cmd',
          anchor: anchorFromMonitorCall(ref),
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
          point: 'sys.retry_loop',
          anchor: anchorFromMonitorCall(ref),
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
          point: 'sys.redelegated',
          anchor: delegateAnchor(s.sessionId, s.conversationId),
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
      const info = readFileInfo(file, target, EMPTY_UPSTREAM, { growthDir: this.userGrowthDir });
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
