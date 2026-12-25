// 一个会话一个 claude 进程（stream-json 双向）。负责：启动 / 读写 / 回合状态机 / control_request /
// 中断 / 空闲回收。不关心 WebSocket 订阅者，通过 RunnerHooks 把结果交给 manager。
import type { SetupIssue } from '@cosyee/shared';
import { assertProxyReady } from '../proxy/runtime.js';
import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  classifyBackgroundTask,
  DEFAULT_DELEGATE_MAX_RUNS,
  DEFAULT_PROMPT_COUNTDOWN,
  DEFAULT_SUBAGENTS,
  DELEGATE_BACKEND_IDS,
  isAccountFamily,
  type AccountFamily,
  type AppliedSettings,
  type BackgroundTaskKind,
  type CosyeeUserEvent,
  type Decision,
  type DelegateAccountGroup,
  type DelegateBackendId,
  type PendingPrompt,
  type PermissionMode,
  type PromptCountdownSettings,
  type PromptReply,
  type QueueItem,
  type QueueMode,
  type RunStatus,
  type SessionConfig,
  type StopKind,
  type SubagentAccountOption,
  type SubagentConfig,
  type WaitingDetail,
  appendHandoff,
  HANDOFF_BLOCK,
} from '@cosyee/shared';
import { DEFAULT_ID } from '../accounts/index.js';
import { claudeCaps, type MainEngine } from '../engine/types.js';
import { LineSplitter, parseLine } from '../transcript.js';
import type { InflightPhase } from '../state.js';
import { classifyStop, type RateLimitHint } from '../stops.js';
import {
  CONFIRM_INTENT_TOOL,
  CosyeeMcp,
  DELEGATE_TOOL_NAME,
  DELEGATE_TOOL_NAMES,
  MCP_SERVER,
  NATIVE_SUBAGENT_TOOLS,
  RECORD_DECISION_TOOL,
  REQUEST_COMPACTION_TOOL,
  REQUEST_COMPACTION_TOOL_NAME,
} from '../delegate/mcp.js';
import { vaultTools } from '../vault/mcp.js';
import { SESSION_SEND_TOOL, type SessionSendResult, sessionSendOkText } from '../collab/sessionMsg.js';
import type { EvolveService } from '../evolve/service.js';
import { currentEvolveWrapper } from '../evolve/skill.js';
import { DelegateJobs } from '../delegate/jobs.js';
import { sharedAgyBackend } from '../delegate/acp.js';
import { listAgents, resolveAgent } from '../delegate/agents.js';
import { execIssueText, guidanceTemplate, renderGuidance, searchStreakReminder } from '../delegate/texts.js';
import { SearchStreak } from './searchStreak.js';
import { assembleMainPrompt, enabledDelegateCoreAgents, joinPromptSegments, REPLY_PROMPT, WORK_PROMPT } from '../systemPrompt/assemble.js';
import type { CavemanLevel } from '../toolkit/caveman.js';
import type { DelegateBackend } from '../delegate/backend.js';
import { accountCandidates, delegateAvailability, fallbackRoute, nextChainGroup, ownRouteAvailability, resolveRoute, routeAvailability, routeBackendIds, routeDefaults, type RouteDeps } from '../delegate/routes.js';
import { baseClaudeHome } from '../paths.js';
import { scheduler } from '../scheduler/index.js';
import { formatSpawnCmd, recordChild } from '../childRegistry.js';
import { apiFlagEnv, claudeEnv, killTree, killTreeSync, removePrivateSettings, resolveClaude, spawnSpec, writePrivateSettings, watchProxyChild } from './bin.js';
import type { CompactAdvisor } from './compactAdvisor.js';
import { cleanCompactFocus, compactDelegates, precompactChecklist } from './compactChecklist.js';
import { ControlTracker } from './control.js';
import { type Announced, changeNotice, gateReason, PLAN_APPROVED_NOTE, stateNote } from './notices.js';
import { type DecisionStore, renderDecisions } from './decisionStore.js';
import { type PromptStore, sanitizeQuestions } from './promptStore.js';
import type { QueueStore } from './queueStore.js';
import { captureInputs, changedInputs, type StartInputSource } from './startInputs.js';
import { readGlobalInjection } from '../hello/global.js';
import { rtkRewrite } from '../toolkit/rtk.js';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface RunnerStopInfo {
  kind: StopKind;
  reason: string;
  /** 额度重置时间（epoch 秒，来自本轮 rate_limit_event，仅 rate_limit 且存在时有） */
  resetsAt?: number;
  /** 账号还缺的配置 */
  setup?: SetupIssue;
}

interface CompactTask {
  type: string;
  description?: string;
  started: number;
  toolId?: string;
  output?: string;
  status?: string;
}

export interface TurnEndInfo {
  /** 引擎明确报告的本轮失败原因；正常结束但未交接时不填。 */
  failureReason?: string;
  /** 收尾时保留本轮事件引用，回调触发时 runner 已换用空缓冲区。 */
  turnEvents?: readonly unknown[];
  /** 本轮是否以成功 result 正常收尾（非错误、非中断、非进程异常退出） */
  ok: boolean;
  /** 本轮是否被用户中断或回退 */
  interrupted: boolean;
  /** 本轮主线程是否收到 compact_boundary；若有请求，只算最后一次请求之后的边界 */
  compactedInTurn: boolean;
  /** 本轮最后一次压缩边界后主线程是否调用过工具（不含记录纪要和请求压缩） */
  resumedAfterCompact?: boolean;
  /** 本轮内主线程是否调用过 request_compaction（即使随后被同轮自动压缩消化） */
  compactRequestedInTurn: boolean;
  /** 本轮是否因排空钩子（PreToolUse / PostToolUse）在工具边界被拦停 */
  drainStopped?: boolean;
}

export interface RunnerHooks {
  /** CLI 的一个事件（或合成的 cosyee_user），应广播给订阅者 */
  onEvent(e: unknown): void;
  onStatus(status: RunStatus, error?: string): void;
  /** 本轮执行阶段变化（generating / tool-running / tool-boundary / waiting-user） */
  onPhase?(phase: InflightPhase, toolUseId?: string): void;
  onSettings(applied: AppliedSettings): void;
  /** 一轮结束（回到 idle，或进程在回合中意外退出）；进程可能仍在，也可能已不在 */
  onTurnEnd(info?: TurnEndInfo): void;
  onCompactSettled?(): void;
  /** 本轮因错误停止（错误 result 收尾，或进程非主动异常退出） */
  onStopped?(info: RunnerStopInfo): void;
  /** 本轮以成功 result 正常收尾（用于清除之前的错误停止记录） */
  onTurnOk?(): void;
  /** 排队消息列表变了（完整快照）：新排入、开始执行、被撤回、进程退出 */
  onQueue?(items: QueueItem[]): void;
  /** 待用户回应的请求（AskUserQuestion / ExitPlanMode / EnterPlanMode / confirm_intent）变了（完整快照） */
  onPrompts?(items: PendingPrompt[]): void;
  /** 会话纪要列表变了（完整快照） */
  onDecisions?(items: Decision[]): void;
  /** 计划卡倒计时到点自动批准前触发（供 manager 提前记计划结局为 approved，避免 emitPrompts diff 误判 dropped） */
  onPlanAutoApproved?(promptId: string, toolUseId?: string): void;
  /** 会话权限模式由进程内触发变化（如 EnterPlanMode 经用户确认进入 plan） */
  onMode?(permissionMode: PermissionMode): void;
  /** 新引擎无人值守回合的临时权限模式，只同步界面，不写会话配置 */
  onTemporaryMode?(permissionMode: PermissionMode): void;
  /** Claude 后台任务（子代理 / 后台命令）数量变化 */
  onBackgroundTasks?(count: number): void;
  /** 常驻后台任务（dev server / watch 等，不卡住一轮）数量变化 */
  onPersistentTasks?(count: number): void;
  /** 本轮已收到 result 但仍在等后台（委派 / 子代理 / 排队）时的明细；离开 limbo 时为 null */
  onWaiting?(detail: WaitingDetail | null): void;
  /** 全部后台任务（含常驻任务如 dev server / Monitor）清零时触发（供 manager 重新检查能否重建进程） */
  onTasksEmpty?(): void;
  /** 进程已退出，runner 可丢弃 */
  onExit(): void;
}

export interface RunnerTimings {
  idleMs: number;
  probeIdleMs: number;
  interruptKillMs: number;
  modelRetryMs?: readonly number[];
  /** result 之后没有后台任务、也没等到续轮时，多久判定本轮真的结束 */
  limboQuietMs: number;
  /** result 之后仍有后台任务时，多久没有任何输出就放弃等待 */
  limboBusyMs: number;
  /** limbo 中等待的后台任务清零后，再宽限多久仍无续轮则收尾本轮 */
  limboGraceMs: number;
  requestTimeoutMs: number;
}

export const DEFAULT_TIMINGS: RunnerTimings = {
  idleMs: 30 * 60_000,
  probeIdleMs: 60_000,
  interruptKillMs: 5_000,
  limboQuietMs: 20_000,
  limboBusyMs: 15 * 60_000,
  limboGraceMs: 500,
  requestTimeoutMs: 30_000,
};

export interface RunnerInit {
  /** 仅宿主持有。不能从会话记录、远端或 CLI 参数恢复策略对象。 */
  capabilities?: import('../capabilities/session.js').CapabilitySession;
  sessionId: string;
  cwd: string;
  /** true：--session-id（新会话）；false：--resume */
  isNew: boolean;
  /** 每次 spawn 时同步检查会话记录文件是否已存在；返回 false 时改用 --session-id 按新会话启动 */
  sessionExists?: () => boolean;
  config: SessionConfig;
  hooks: RunnerHooks;
  compactWaiting?(): boolean;
  /** 仅为读取上下文 / 设置而启动（不发消息），空闲回收更快 */
  probe?: boolean;
  timings?: Partial<RunnerTimings>;
  /** 测试用：覆盖 claude 路径 */
  claudePath?: string;
  /** 每次启动时读取，合并进 --settings（如 skillOverrides） */
  flagSettings?: () => Record<string, unknown>;
  /** Cosyee 生成的插件目录（--plugin-dir），每次启动时读取；null 不带 */
  pluginDir?: () => string | null;
  /** 每次启动 claude 进程时额外注入的环境变量（如 COSYEE_API_URL / COSYEE_AGENT_TOKEN） */
  extraEnv?: () => Record<string, string>;
  /** 工具包 RTK：已安装且开启时返回 rtk 可执行文件路径，否则 null；启动时决定是否注册 Bash 回调，回调时再查一次 */
  rtkBin?: () => string | null;
  /** 工具包「回复精简」档位（开启时返回 lite / full，关闭时返回 null）；启动时读取一次 */
  cavemanLevel?: () => CavemanLevel | null;
  /** 跨机协同会话的系统提示词（非跨机会话返回空串）；启动时读取一次 */
  peerPrompt?: () => string;
  /** session_send 工具回调：fromSessionId 是本会话；成功返回消息 id，校验失败返回错误文本 */
  vaultDeps?: Omit<Parameters<typeof vaultTools>[0], 'sessionId' | 'immediate'>;
  sessionSend?: (fromSessionId: string, args: Record<string, unknown>) => Promise<SessionSendResult>;
  /** 用户消息写给 CLI 前的改写（附上句中引用的 skill 正文）；界面与排队列表仍用原文 */
  expandText?: (text: string) => string;
  /** 用哪个账号启动（多账号）：dir 为 null = 默认账号；不传 = 当前账号 */
  account?: { id: string; dir: string | null };
  /** 委派后端集合（按类型动态选用）；不传则只挂默认 agy 单例 */
  delegateBackends?: Partial<Record<DelegateBackendId | 'remote', DelegateBackend | null>>;
  /** 委派路线的候选账号 */
  delegateAccounts?: () => SubagentAccountOption[];
  /** 各账号类型的默认委派账号 id */
  delegateDefaultAccounts?: () => Partial<Record<DelegateAccountGroup, string>>;
  /** 查询单个账号的委派同时运行上限 */
  accountMaxRuns?: (family: AccountFamily, id: string) => number;
  /** 已关闭的委派角色名，每次调用时读取 */
  disabledAgents?: () => readonly string[];
  /** 子代理配置，每次调用时读取（改设置立即生效）；不传 = 默认 */
  subagents?: () => SubagentConfig;
  /** 委派任务的后台任务表：由 manager 按会话持有，进程回收 / 重启后任务继续跑。不传 = runner 自建一个（测试） */
  delegateJobs?: DelegateJobs;
  /** 本会话当前解析到的工具 / 子代理快照 id，每次启动时读取 */
  profileId?: () => string;
  /** 主会话动态压缩顾问（由 manager 按会话持有） */
  compression?: import('./compressionHost.js').CompressionPort;
  advisor?: CompactAdvisor;
  /** 本会话上次已向模型通告的工具/子代理状态（由 manager 按会话持有，跨进程重建保留） */
  announced?: { get(): Announced | null; set(next: Announced): void };
  /** 当前时间函数（测试可注入），默认 Date.now */
  now?: () => number;
  /** 运行监控与问题清单服务（由 manager 持有） */
  evolve?: EvolveService;
  /** 消息队列持久化存储（可选；不传则仅内存队列） */
  queueStore?: QueueStore;
  /** 待回应请求与待送达提示持久化存储（可选；不传则仅内存） */
  promptStore?: PromptStore;
  /** 纪要持久化存储（可选） */
  decisionStore?: DecisionStore;
  decisions?: import('../engine/host/decisions.js').DecisionHost;
  /** 意图确认卡与计划卡的倒计时设置（每次创建确认卡时读取） */
  promptCountdown?: () => PromptCountdownSettings;
}

export interface RunnerStartSnapshot {
  profileId: string;
  inputs: Record<string, string>;
}

/** PreToolUse 拦截门：在 permissions.deny 之前返回清晰英文理由 */
const GATE_HOOK_ID = 'tool-gate';
/** UserPromptSubmit hook：附加工具变更通知、压缩提醒、计划批准提示 */
const PROMPT_HOOK_ID = 'prompt-notice';
/** PostToolUse hook：仅主线程，附加待送达的通知与压缩提醒 */
const POST_TOOL_HOOK_ID = 'post-tool-notice';
/** PostToolBatch hook：主线程连续查找未派子代理时注入提醒 */
const POST_BATCH_HOOK_ID = 'search-streak';
/** SessionStart(compact) hook 的回调 id：压缩后补回委派状态、当前工具限制、计划模式交接要求 */
const COMPACT_HOOK_ID = 'delegate-compact';
/** PreCompact(auto) hook 的回调 id：拦住 CLI 自动压缩，先让模型执行压缩前清单 */
const PRECOMPACT_HOOK_ID = 'pre-compact';
/** PreCompact 放行余量：已超过 autoAt + 18k 时不再拦截，避免逼近窗口硬上限 */
const PRECOMPACT_OVERFLOW_MARGIN = 18_000;
/** PreToolUse(Bash) hook：工具包 RTK 改写命令以压缩输出 */
const RTK_HOOK_ID = 'rtk-rewrite';

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const x of sa) if (!sb.has(x)) return false;
  return true;
}

const AGENT_RULE_RE = /^Agent\((.+)\)$/;

function splitBaseDeny(baseDeny: readonly string[]): { tools: string[]; agents: string[] } {
  const tools: string[] = [];
  const agents: string[] = [];
  for (const item of baseDeny) {
    const m = AGENT_RULE_RE.exec(item);
    if (m) {
      if (!agents.includes(m[1]!)) agents.push(m[1]!);
    } else if (item !== REQUEST_COMPACTION_TOOL_NAME && !tools.includes(item)) {
      tools.push(item);
    }
  }
  return { tools, agents };
}

const EVENT_BUFFER_MAX = 100_000;
const STDERR_TAIL_BYTES = 8 * 1024;
const MONITOR_SUMMARY_MAX = 300;
const MONITOR_ERROR_MAX = 500;
const BG_SUFFIX = ' run_in_background';

function clipWithSuffix(base: string, suffix: string, max = MONITOR_SUMMARY_MAX): string {
  if (!suffix) return base.length > max ? base.slice(0, max) : base;
  if (!base) return suffix.trim().slice(0, max);
  const maxBase = Math.max(0, max - suffix.length);
  const clipped = base.length > maxBase ? base.slice(0, maxBase) : base;
  return `${clipped}${suffix}`;
}

function readRangeSuffix(obj: Json): string {
  const num = (k: string): number | undefined => {
    const v = obj[k];
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  };
  const offset = num('offset');
  const limit = num('limit');
  if (offset !== undefined || limit !== undefined) {
    const part =
      offset !== undefined && limit !== undefined
        ? `${offset}+${limit}`
        : offset !== undefined
          ? `${offset}+`
          : `+${limit}`;
    return ` [${part}]`;
  }
  const pages = typeof obj.pages === 'string' ? obj.pages.replace(/[\r\n\t]+/g, ' ').trim() : '';
  if (pages) return ` [p${pages}]`;
  return '';
}

/** 从主会话 tool_use.input 提取监控摘要（≤300 字符）；Read 附读取范围，Bash 带 run_in_background 时末尾附标记供 isWaitTool 排除 */
export function toolCallSummary(tool: string, input: unknown): string {
  const clean = (v: unknown): string => (typeof v === 'string' ? v.replace(/[\r\n\t]+/g, ' ').trim() : '');
  const obj = input && typeof input === 'object' && !Array.isArray(input) ? (input as Json) : null;
  let base = '';
  let suffix = '';
  if (obj) {
    if (tool === 'Bash') base = clean(obj.command);
    else if (tool === 'Read') {
      base = clean(obj.file_path);
      if (base) suffix = readRangeSuffix(obj);
    } else if (tool === 'Edit' || tool === 'Write') base = clean(obj.file_path);
    else if (tool === 'Grep') base = clean(obj.pattern);
    if (!base) base = clean(obj.description) || clean(obj.title);
    if (!base) {
      for (const v of Object.values(obj)) {
        const s = clean(v);
        if (s) {
          base = s;
          break;
        }
      }
    }
  } else if (typeof input === 'string') {
    base = clean(input);
  }
  if (tool === 'Bash' && !!obj?.run_in_background) {
    return clipWithSuffix(base, BG_SUFFIX);
  }
  return clipWithSuffix(base, suffix);
}

function toolResultErrorSummary(b: Json): string | undefined {
  let raw = '';
  if (typeof b.content === 'string') {
    raw = b.content;
  } else if (Array.isArray(b.content)) {
    const parts: string[] = [];
    for (const part of b.content) {
      if (typeof part === 'string') parts.push(part);
      else if (part && typeof part === 'object' && typeof part.text === 'string') parts.push(part.text);
    }
    raw = parts.join('\n');
  }
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > MONITOR_ERROR_MAX ? text.slice(0, MONITOR_ERROR_MAX) : text;
}
// 第三方兼容服务的模型名可能带 / : @ +（provider/model、model:tag），一并放过；仍然排除空白与引号
const MODEL_RE = /^[A-Za-z0-9._:/@+[\]-]{1,120}$/;
/** 思考显示模式：CLI 可选 summarized / omitted / highlights（highlights 仅 Anthropic 托管会话可用） */
export const THINKING_DISPLAY = 'summarized';

export function validateConfig(c: SessionConfig): void {
  if (!c || typeof c.model !== 'string' || !MODEL_RE.test(c.model)) throw new Error('model 不合法');
  if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(c.effort)) throw new Error('effort 不合法');
  if (c.permissionMode !== undefined && c.permissionMode !== 'auto' && c.permissionMode !== 'plan') throw new Error('permissionMode 不合法');
}

/** 会话权限模式 -> CLI 的 --permission-mode / set_permission_mode 值 */
export function cliPermissionMode(m?: PermissionMode): 'plan' | 'bypassPermissions' {
  return m === 'plan' ? 'plan' : 'bypassPermissions';
}

/** 服务优雅关闭时给挂起的待回应请求写回的 deny 文案（不含产品品牌名） */
export const SHUTDOWN_PROMPT_DENY_MESSAGE = '服务重启，请求已暂停，等待用户在重启后确认。';

/** 在工具边界停止当前轮的原因。 */
export type DrainReason = 'account' | 'restart' | 'handoff';

/** 服务排空时给模型看的停止/拒绝理由（不含产品品牌名） */
export const DRAIN_STOP_REASON = '服务即将重启，本轮在此暂停，重启后会自动续接。';

/** 按排空原因映射给模型看的停止/拒绝理由（均不含产品品牌名） */
export const DRAIN_STOP_REASONS: Record<DrainReason, string> = {
  restart: DRAIN_STOP_REASON,
  account: '执行账号即将切换，请在此处停下，切换完成后会自动继续。',
  handoff: '用户已发起交接，当前工作到此暂停，接下来整理交接说明。',
};

export { REPLY_PROMPT, WORK_PROMPT };

/** flag settings 的 permissions.deny 里是否整条停用了某个工具（不含 Agent(x) 这类带参数的规则） */
export function isDenied(settings: Record<string, unknown>, tool: string): boolean {
  const deny = (settings.permissions as { deny?: unknown } | undefined)?.deny;
  return Array.isArray(deny) && deny.includes(tool);
}

/**
 * 有委派时追加：按已启用的核心类型（research / verify / implement）拼出分工句；全部关闭时只保留通用部分。
 * 没有可用委派时不追加任何分工提示。模型 / 强度由配置决定，这里不提。
 * 文字在委派资源的 prompts/guidance.md。
 * template：进程内冻结的那份（CosyeeMcp.guidance）；不传则读当前内容。
 */
export function delegatePrompt(
  enabled: ReadonlySet<string>,
  template: string = guidanceTemplate(),
): string {
  return renderGuidance(template, enabled);
}

/** 主会话提示词尾部的「问题上报」段：开启自我优化且上报脚本已生成时才有，否则空串 */
export function reportPrompt(enabled: boolean): string {
  const cli = enabled ? currentEvolveWrapper() : null;
  return cli ? execIssueText('main', cli) : '';
}

/** 构造 claude 命令行参数（不含可执行文件）。 */
export function buildArgs(
  sessionId: string,
  isNew: boolean,
  config: SessionConfig,
  extraSettings: Record<string, unknown> = {},
  /**
   * delegate：是否注册 cosyee MCP；
   * delegatePrompt：委派指引输入（传对象用指定集合与模板；传 null 明确不追加；缺省时若 delegate 为 true 则用全部核心类型与当前模板）；
   * intentTools：是否启用意图确认 / 留档工具（当前默认 false）；
   * globalPrompt：追加到系统提示词的用户偏好片段（空串或未传 = 不追加）；
   * caveman：回复精简档位（lite / full，未传或 null = 不追加）；
   * peerPrompt：追加到系统提示词的跨机委派角色说明片段（空串或未传 = 不追加）；
   * reportPrompt：追加到系统提示词末尾的「问题上报」段（开启自我优化时，空串或未传 = 不追加）；
   * flattenSystemPrompt：Windows .cmd/.bat 经 cmd.exe 转发时把 --append-system-prompt 里的换行压成空格；
   * settingsFile：settings 含密钥时把它写进私有文件，返回路径代替命令行里的 JSON；
   * pluginDir：Cosyee 生成的 Claude 插件目录（内置浏览器的 skill）
   */
  opts: {
    delegate?: boolean;
    delegatePrompt?: { enabled: ReadonlySet<string>; template?: string } | null;
    intentTools?: boolean;
    globalPrompt?: string;
    caveman?: CavemanLevel | null;
    peerPrompt?: string;
    reportPrompt?: string;
    flattenSystemPrompt?: boolean;
    settingsFile?: (settings: Record<string, unknown>) => string;
    pluginDir?: string | null;
  } = {},
): string[] {
  const planMode = !isDenied(extraSettings, 'EnterPlanMode');
  const intentTools = opts.intentTools ?? Boolean(opts.delegate);
  const delegateInput =
    opts.delegatePrompt !== undefined
      ? opts.delegatePrompt
        ? { enabled: opts.delegatePrompt.enabled, template: opts.delegatePrompt.template ?? guidanceTemplate() }
        : null
      : opts.delegate
        ? { enabled: enabledDelegateCoreAgents(), template: guidanceTemplate() }
        : null;
  const rawAppend = joinPromptSegments(
    assembleMainPrompt({
      planMode,
      intentTools,
      delegate: delegateInput,
      global: opts.globalPrompt ?? '',
      caveman: opts.caveman ?? null,
      peer: opts.peerPrompt ?? '',
      report: opts.reportPrompt ?? '',
    }),
  );
  const appendSystemPrompt = opts.flattenSystemPrompt ? rawAppend.replace(/[\r\n]+/g, ' ') : rawAppend;
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--forward-subagent-text',
    // 让 CLI 在“用户消息真正进入对话”的时刻回显它（isReplay）。运行中写入的消息会先被 CLI 排队，
    // 等当前这批工具跑完才插入；回显就是插入点，runner 据此精确知道“写了几条还没进对话”。
    '--replay-user-messages',
    // 权限：auto = bypassPermissions（等同 --dangerously-skip-permissions），plan = 计划模式。
    // --permission-prompt-tool stdio 必须带：否则 -p 下根本没有 AskUserQuestion / ExitPlanMode 这两个工具；
    // 带了之后它们（以及 plan 模式下的写文件等）以 control_request can_use_tool 交给我们，由 runner 放行或转给前端。
    '--allow-dangerously-skip-permissions',
    '--permission-mode', cliPermissionMode(config.permissionMode),
    '--permission-prompt-tool', 'stdio',
    '--model', config.model,
    '--effort', config.effort,
    // 每次启动都要带：--resume 不会沿用上次进程的追加提示词
    '--append-system-prompt', appendSystemPrompt,
  ];
  if (opts.pluginDir) args.push('--plugin-dir', opts.pluginDir);
  if (opts.delegate) args.push('--mcp-config', JSON.stringify({ mcpServers: { [MCP_SERVER]: { type: 'sdk', name: MCP_SERVER } } }));
  const settings: Record<string, unknown> = { ...extraSettings };
  if (config.ultracode) settings.ultracode = true;
  if (Object.keys(settings).length) args.push('--settings', opts.settingsFile ? opts.settingsFile(settings) : JSON.stringify(settings));
  args.push(isNew ? '--session-id' : '--resume', sessionId);
  return args;
}

export class Runner implements MainEngine {
  readonly engine = 'claude' as const;
  readonly caps = claudeCaps;
  readonly sessionId: string;
  readonly cwd: string;
  /** 进程所属账号 id；没指定（旧调用方式）为 null */
  readonly accountId: string | null;
  private readonly accountDir: string | null | undefined;
  private readonly hooks: RunnerHooks;
  private readonly timings: RunnerTimings;
  private readonly claudePath: string;

  private proc: ChildProcess | null = null;
  private control: ControlTracker;
  /** initialize 的响应（commands / agents 带描述原文）；进程启动时发出，拿不到为 null */
  private initResp: Promise<Json | null> = Promise.resolve(null);
  private splitter = new LineSplitter();
  private stderrTail = '';

  private _status: RunStatus = 'idle';
  private buffer: unknown[] = [];
  /** 当前（或最近一次启动时）已生效的配置，用于判断要不要发 set_model / apply_flag_settings */
  private applied: SessionConfig;
  private chain: Promise<void> = Promise.resolve();
  /** 等用户回应的 can_use_tool 请求（AskUserQuestion / ExitPlanMode），及各自的原始工具输入（构造 updatedInput 用） */
  private prompts: PendingPrompt[] = [];
  private promptInputs = new Map<string, Json>();
  /** 本次进入计划模式后是否已经在用户消息末尾附过交接要求（离开计划模式时清掉，下次进入再附） */
  private handoffNoted = false;

  // 回合状态
  private turnSeq = 0;
  /**
   * 运行中发给 CLI、还没开始执行的消息（lifecycle 仍处于 queued），按写入顺序。
   * 由 command_lifecycle 驱动：started / completed / cancelled / discarded / refused 都会移出。
   * 空闲时发的开轮消息不在内（cosyee_user 在 send 时就发了）。
   */
  private queue: Array<QueueItem & { source?: CosyeeUserEvent['source'] }> = [];
  private interrupting = false;
  /** rewind_conversation 在途：它带来的中断 result 当作本轮结束（不等排队消息续轮） */
  private rewinding = false;
  /** result 已到但本轮还没真正结束（等待续轮 / 后台任务 / 未开始的排队消息） */
  private limbo = false;
  /** result 之后是否还在等排队消息续轮 */
  private expectNext = false;
  /** 后台任务 task_id → 分类（awaited=等结果，persistent=常驻如 dev server） */
  private tasks = new Map<string, BackgroundTaskKind>();
  private taskDetails = new Map<string, CompactTask>();
  /** 从请求到 SessionStart(compact)，包含请求轮与压缩轮之间的间隙。 */
  private finishedDuringCompact?: Map<string, CompactTask>;
  /** 最近见过的 tool_use id → { name, input, mainThread }，供 task_started 分类后台任务与 hook 区分主线程用 */
  private toolUses = new Map<string, { name: string; input: unknown; mainThread: boolean; output?: string }>();
  /** 主线程连续只读查找计数（固定委派下满额提醒改派子代理） */
  private searchStreak = new SearchStreak();
  /** 本轮主线程尚未收到 tool_result 的 tool_use id（按发出顺序） */
  private activeToolUses = new Set<string>();
  /** 当前上报的执行阶段（空闲时为 null） */
  private _phase: InflightPhase | null = null;
  private _phaseToolUseId: string | undefined = undefined;
  /** 已向 monitor.start 上报过的 tool_use id（去重，避免 replay / 重复帧二次 start） */
  private monitoredToolUses = new Set<string>();
  private lastTaskCount = 0;
  private lastPersistentCount = 0;
  private lastAllTaskCount = 0;
  private lastWaitingJson = 'null';
  /** 本轮最近一次 rate_limit_event（新一轮清空） */
  private lastRateLimit: RateLimitHint | null = null;
  /** 错误 result 暂存：进入 limbo 等后台任务时先不发 onStopped，等真正 finishTurn 且未被成功 result 覆盖时再发 */
  private pendingStop: RunnerStopInfo | null = null;
  /** 成功 result 暂存：finishTurn 时无 pendingStop 则触发 onTurnOk */
  private pendingTurnOk = false;
  /** 本轮内主线程是否收到了 compact_boundary */
  private turnCompacted = false;
  private resumedAfterCompact = false;
  private readonly compactWaiting?: RunnerInit['compactWaiting'];

  compactSettled(): void { this.turnCompactPipeline = false; }
  /** 本轮内主线程是否调用过 request_compaction */
  private turnCompactRequested = false;
  /** 本轮是 /compact 命令轮，压缩完即收尾，不等后台委派，等待交给续接轮 */
  private turnCompactPipeline = false;
  /** 本轮是否被用户中断或回退 */
  private turnInterrupted = false;
  /** 本压缩周期（上次 compact_boundary 之后）是否已下发过压缩前清单 */
  private checklistIssued = false;
  /** 本压缩周期 PreCompact(auto) 是否已拦截过（清单只随首次拦截下发） */
  private preCompactBlocked = false;
  /** PreCompact 拦截时写入的待送达清单 note（compact_boundary 时若未消费则移除） */
  private preCompactNote: string | null = null;
  /** 最近一次 PreCompact 拦截时的用量，用于识别 CLI 重试但上下文没有前进。 */
  private preCompactBlockUsed = 0;
  /** 最近一次 compact_boundary 之后是否已收到过主线程 assistant 响应（判断重建时是否需补发压缩带回内容） */
  private _postCompactAssistant = false;

  private idleJob: string | null = null;
  private readonly idleJobKey = randomUUID();
  private get limboObservationId(): string { return `session.claude.limbo:${this.idleJobKey}`; }
  private limboTimer: NodeJS.Timeout | null = null;
  private limboGraceTimer: NodeJS.Timeout | null = null;
  private killTimer: NodeJS.Timeout | null = null;

  /** 我们主动结束进程（空闲回收、中断后杀、关闭）：退出时不算异常 */
  private intentional = false;
  private closed = false;
  private probeMode: boolean;

  constructor(init: RunnerInit) {
    this.sessionId = init.sessionId;
    this.cwd = init.cwd;
    this.accountId = init.account?.id ?? null;
    this.accountDir = init.account ? init.account.dir : undefined;
    this.hooks = init.hooks;
    this.applied = { ...init.config };
    this.probeMode = !!init.probe;
    this.timings = { ...DEFAULT_TIMINGS, ...init.timings };
    this.claudePath = init.claudePath ?? resolveClaude();
    this.backends = init.delegateBackends ?? { agy: sharedAgyBackend() };
    this.delegateAccounts = init.delegateAccounts;
    this.delegateDefaultAccounts = init.delegateDefaultAccounts;
    this.accountMaxRuns = init.accountMaxRuns;
    this.disabledAgents = init.disabledAgents;
    this.subagents = init.subagents;
    this.control = new ControlTracker((o) => this.writeLine(o), `cosyee-${this.sessionId.slice(0, 8)}`, this.timings.requestTimeoutMs);
    this.initArgs = { isNew: init.isNew, flagSettings: init.flagSettings, pluginDir: init.pluginDir };
    this.extraEnv = init.extraEnv;
    this.rtkBin = init.rtkBin;
    this.cavemanLevel = init.cavemanLevel;
    this.peerPrompt = init.peerPrompt;
    this.vaultDeps = init.vaultDeps;
    this.sessionSend = init.sessionSend;
    this.expandText = init.expandText;
    this.delegateJobs = init.delegateJobs;
    this.getProfileId = init.profileId;
    this.compression = init.compression;
    this.compactWaiting = init.compactWaiting;
    this.advisor = init.advisor;
    this.announcedStore = init.announced;
    this.now = init.now ?? Date.now;
    this.evolve = init.evolve;
    this.evolveEnabled = init.evolve ? init.evolve.enabled : true;
    this.queueStore = init.queueStore;
    this.promptStore = init.promptStore;
    this.decisionStore = init.decisionStore;
    this.promptCountdown = init.promptCountdown;
    this.sessionExists = init.sessionExists;
    if (this.promptStore) {
      this.pendingNotes = [...this.promptStore.read(this.sessionId).notes];
    }
  }

  private readonly getProfileId?: () => string;
  private readonly compression?: RunnerInit['compression'];
  private readonly advisor?: CompactAdvisor;
  private readonly announcedStore?: { get(): Announced | null; set(next: Announced): void };
  private readonly now: () => number;
  private readonly evolve?: EvolveService;
  private readonly queueStore?: QueueStore;
  private readonly promptStore?: PromptStore;
  private readonly decisionStore?: DecisionStore;
  private readonly promptCountdown?: () => PromptCountdownSettings;
  /** 进行中的 set_permission_mode 请求数；>0 时忽略 CLI 回显的 system/status.permissionMode */
  private modeRequests = 0;
  /** 等待用户确认/纠正/超时/中断的 confirm_intent 调用 */
  private intentWaiters = new Map<
    string,
    (outcome: { outcome: 'confirmed' | 'timeout' | 'cancelled' } | { outcome: 'corrected'; text: string }) => void
  >();
  /** 进行中的确认卡倒计时（intent / plan 共用）；cardHeld（卡内选账号）与 paused（手动暂停）独立存储，任一为真即停表 */
  private promptCountdowns = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout> | null;
      remainingMs: number;
      deadline: number | null;
      cardHeld: boolean;
      paused: boolean;
      onExpire: () => void;
    }
  >();
  /** 排空重启开关：打开后新收到的用户消息存为 held(restart) 落盘，不写 CLI stdin */
  private _holdForRestart = false;
  /** 排空模式：打开后 PreToolUse 拒绝并停止、PostToolUse 返回停止、onResult 不进入 limbo 续轮 */
  private _draining = false;
  /** 当前排空原因（决定 PreToolUse / PostToolUse 返回给模型的停止文案） */
  private _drainReason: DrainReason = 'restart';
  /** 本轮是否已通过排空钩子（PreToolUse / PostToolUse）返回 continue: false */
  private _drainStoppedInTurn = false;
  /** 执行中通过 send() 进入排队发送路径、尚未收到 started/回显/取消的排队消息 id */
  private stdinQueued = new Set<string>();
  /** 仍在 this.chain 中等待写入 stdin 的用户消息取消令牌（按 uuid） */
  private pendingWrites = new Map<string, { cancelled: boolean }>();
  /** 已实际写入 CLI stdin、尚未开始/取消的排队消息 id */
  private stdinWritten = new Set<string>();
  /** 会话级排空后已从 stdin 撤回并暂存为 held(restart) 的消息 id（防止迟到的 cancelled 帧误删 queueStore） */
  private reclaimedFromStdin = new Set<string>();
  /** 本进程启动时冻结的自我优化开关（已运行会话不受切换影响，新会话生效） */
  private evolveEnabled = true;
  private localAnnounced: Announced | null = null;
  private _profileId: string | null = null;
  private _startProfileId: string | null = null;
  private _startSnapshot: RunnerStartSnapshot | null = null;
  /** 本进程启动时的基线 deny 与委派提示（供 liveDisabled / E6 / 变更通知使用） */
  private startBaseDeny: string[] = [];
  private _wireTools: Set<string> | null = null;
  /** 本进程当前实际生效的基线 deny 与禁用委派角色 */
  private liveBaseDeny: string[] = [];
  private liveDisabledAgents: string[] = [];
  /** 最近一次期望的快照目标（用于与 startSnapshot 比较决定 resetPending） */
  private desiredBaseDeny: string[] = [];
  private desiredDelegatePrompt = '';
  private _liveChangedAt = 0;
  private _compactedAt = 0;
  /** 一次性待附送的系统说明（如批准计划后的 PLAN_APPROVED_NOTE） */
  private pendingNotes: string[] = [];

  /** manager 传入的会话级后台任务表；没传时 start() 才懒建 localJobs */
  private readonly delegateJobs?: DelegateJobs;
  private localJobs: DelegateJobs | null = null;
  /**
   * inject 写给 CLI、还没进入对话的通知消息 uuid（运行中注入的）。不在 queue 里（前端看不到），
   * 但 onResult 要把它当作“还有待执行的消息”，免得 result 后状态闪成 idle。
   */
  private injected = new Set<string>();
  /** 空闲注入后到 CLI 真正开轮之间仍显示 idle，交接和进程重建必须避开这段时间。 */
  private idleInjected = new Set<string>();

  /** delegate 的进程内 MCP 服务（只要有任意可用委派后端且 delegate 未被停用就在启动时注册，以便运行中切换立即生效） */
  private mcp: CosyeeMcp | null = null;
  /** 当前被 hold 住热进程的委派后端 id（逗号连接；目前仅 agy 实现 hold）与对应的释放函数 */
  private delegateHoldKey = '';
  private releaseDelegateHolds: (() => void)[] = [];
  private readonly backends: Partial<Record<DelegateBackendId | 'remote', DelegateBackend | null>>;
  private readonly disabledAgents?: () => readonly string[];
  private readonly subagents?: () => SubagentConfig;
  private readonly expandText?: (text: string) => string;
  private readonly extraEnv?: () => Record<string, string>;
  private readonly rtkBin?: () => string | null;
  private readonly cavemanLevel?: () => CavemanLevel | null;
  private readonly peerPrompt?: () => string;
  private readonly vaultDeps?: RunnerInit['vaultDeps'];
  private readonly sessionSend?: RunnerInit['sessionSend'];
  private readonly sessionExists?: () => boolean;
  private _startPeerPrompt: string | null = null;
  private initArgs: { isNew: boolean; flagSettings?: () => Record<string, unknown>; pluginDir?: () => string | null };
  /** API / Kiro 账号这次启动用的私有 settings 文件（含密钥），进程退出后删掉 */
  private settingsFile: string | null = null;

  get status(): RunStatus {
    return this._status;
  }

  /** 当前执行阶段（仅回合进行中有值） */
  get phase(): InflightPhase | null {
    return this._phase;
  }

  /** 当前正在执行的工具调用 id（仅 phase === 'tool-running' 时有值） */
  get phaseToolUseId(): string | undefined {
    return this._phaseToolUseId;
  }

  /** 进程是否在（可以收发 control_request） */
  /** 当前已生效的会话配置（拷贝） */
  get config(): SessionConfig {
    return { ...this.applied };
  }

  get alive(): boolean {
    return this.proc !== null && !this.closed && !this.intentional;
  }

  /** 进程是否已退出或尚未启动 */
  get exited(): boolean {
    return !this.proc || this.closed;
  }

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  /** 是否已开启排空重启开关（打开后新用户消息只落盘为 held/restart，不写 stdin） */
  get holdingForRestart(): boolean {
    return this._holdForRestart;
  }

  /** 开关排空重启模式（供服务排空阶段调用） */
  setHoldForRestart(enabled: boolean): void {
    this._holdForRestart = enabled;
  }

  /** 本轮已答完、正在等后台任务结果（limbo 且有等结果类任务） */
  get awaitingBackground(): boolean {
    return this.limbo && this.awaitedTaskCount() > 0;
  }

  /** 是否处于排空模式 */
  get draining(): boolean {
    return this._draining;
  }

  /** 开关排空模式（供服务排空或单会话切换账号排空调用）：若已处于 limbo 等续轮，立即结束本轮不再续轮 */
  setDraining(enabled: boolean, reason: DrainReason = 'restart'): void {
    this._draining = enabled;
    if (!enabled) {
      this._drainStoppedInTurn = false;
      this._drainReason = 'restart';
    } else {
      this._drainReason = reason;
      // 切换账号且还在等后台任务结果：继续等任务跑完，不提前收尾
      if (this.limbo && !(reason === 'account' && this.awaitedTaskCount() > 0)) {
        this.finishTurn();
      } else if (reason === 'handoff') this.stopAtHandoffBoundary();
    }
  }

  /** 同一批消息里可能紧接着启动另一个工具。复核所有并行调用，未完成时只撤销待回应的卡片。 */
  private stopAtHandoffBoundary(): void {
    if (this._drainReason !== 'handoff' || this._status !== 'running') return;
    queueMicrotask(() => {
      if (this._drainReason !== 'handoff' || this._status !== 'running' || this.interrupting) return;
      if (this.prompts.length) {
        this.cancelOpenPrompts();
        this.syncPhase();
      }
      if (!this.activeToolUses.size) this.interrupt();
    });
  }

  /** 清除内存队列中因排空暂存的 held(restart) 条目（排空取消、准备放行投递前调用） */
  clearHeldForRestart(): void {
    this.reclaimedFromStdin.clear();
    if (!this.queue.some((q) => q.held === 'restart')) return;
    this.setQueue(this.queue.filter((q) => q.held !== 'restart'));
  }

  /**
   * 会话级排空开始时调用：把执行中已写入（或正排队写入）stdin 但尚未被 CLI 开始执行的排队消息（next / later）
   * 立即撤回到 queueStore（held/restart）并对已写入 stdin 的消息发 cancel_async_message，
   * 避免钩子停下后 CLI 立刻把它们当成新一轮执行，也避免切进程后丢失或重放。
   */
  reclaimStdinQueued(): QueueItem[] {
    if (this.stdinQueued.size === 0) return [];
    const reclaimed: QueueItem[] = [];
    const nextQueue: QueueItem[] = [];
    for (const item of this.queue) {
      if (!item.held && this.stdinQueued.has(item.id)) {
        this.stdinQueued.delete(item.id);
        this.reclaimedFromStdin.add(item.id);
        this.queueStore?.upsert(this.sessionId, {
          id: item.id,
          text: item.text,
          mode: item.mode,
          createdAt: item.at,
          state: 'held',
          heldReason: 'restart',
          ...(item.source ? { source: item.source } : {}),
        });
        const heldItem: QueueItem & { source?: CosyeeUserEvent['source'] } = { ...item, held: 'restart' };
        const { source: _source, ...publicHeldItem } = heldItem;
        reclaimed.push(publicHeldItem);
        nextQueue.push(heldItem);
        const pending = this.pendingWrites.get(item.id);
        if (pending) {
          // 尚未真正写到 stdin：直接取消待写任务，不再发给 CLI
          pending.cancelled = true;
          this.pendingWrites.delete(item.id);
        } else if (this.stdinWritten.delete(item.id) && this.alive) {
          // 已写入 stdin：立即发 cancel_async_message 阻止 CLI 在钩子停下后继续执行
          this.control.request('cancel_async_message', { message_uuid: item.id }).catch(() => {});
        }
      } else {
        nextQueue.push(item);
      }
    }
    this.stdinQueued.clear();
    if (reclaimed.length > 0) {
      this.setQueue(nextQueue);
    }
    return reclaimed;
  }

  /** 本进程当前已生效的工具 / 子代理快照 id（启动时读取，实时生效推送后由 manager 更新） */
  get profileId(): string | null {
    return this._profileId;
  }

  set profileId(id: string | null) {
    this._profileId = id;
  }

  /** 本进程最近一次启动时使用的工具 / 子代理快照 id */
  get startProfileId(): string | null {
    return this._startProfileId;
  }

  /** 本进程最近一次启动时注入的跨机系统提示（未启动为 null，非跨机会话为空串） */
  get startPeerPrompt(): string | null {
    return this._startPeerPrompt;
  }

  /** 本进程启动时的工具 / 子代理与全局注入快照（未启动为 null） */
  get startSnapshot(): RunnerStartSnapshot | null {
    return this._startSnapshot ? { ...this._startSnapshot, inputs: { ...this._startSnapshot.inputs } } : null;
  }

  /** 本进程最近一次 system/init.tools 报告的工具集合（收到 init 前为 null） */
  get wireTools(): Set<string> | null {
    return this._wireTools;
  }

  /** 本进程最近一次主线程压缩的时间戳（ms，未发生过为 0） */
  get compactedAt(): number {
    return this._compactedAt;
  }

  get hasPostCompactAssistant(): boolean {
    return this._postCompactAssistant;
  }

  /** 本进程最近一次运行中变更（liveApply / 外部启动输入变更）的时间戳（ms，未发生过为 0） */
  get liveChangedAt(): number {
    return this._liveChangedAt;
  }

  /** 本进程运行中被停用、但定义仍在 wire 上占上下文的工具名（实时生效后、重建进程前） */
  get liveDisabled(): string[] {
    if (!this._startSnapshot) return [];
    const startToolDeny = new Set(splitBaseDeny(this.startBaseDeny).tools);
    const liveTools = splitBaseDeny(this.liveBaseDeny).tools;
    return liveTools.filter(
      (t) =>
        !startToolDeny.has(t) &&
        (this._wireTools === null || this._wireTools.has(t)),
    );
  }

  private startInputSources(): StartInputSource[] {
    return [
      { key: 'delegatePrompt', read: () => this.desiredDelegatePrompt },
      { key: 'deny', read: () => JSON.stringify([...new Set(this.desiredBaseDeny)].sort()) },
      { key: 'globalMain', read: () => readGlobalInjection('main') },
      { key: 'caveman', read: () => this.cavemanLevel?.() ?? '' },
      { key: 'peerPrompt', read: () => this.peerPrompt?.() ?? '' },
      { key: 'report', read: () => reportPrompt(this.evolve ? this.evolve.enabled : true) },
    ];
  }

  /** 当前目标配置或全局注入与启动快照不同，等下一次压缩完成且会话空闲时需重建进程 */
  get resetPending(): boolean {
    if (!this._startSnapshot) return false;
    return changedInputs(this.startInputSources(), this._startSnapshot.inputs).length > 0;
  }

  /** 外部启动输入（如全局注入文件）变更时调用：若与启动快照不同则刷新变更时间戳，等待下次压缩后重建进程 */
  markInputsChanged(): void {
    if (this.resetPending) this._liveChangedAt = this.now();
  }

  /** 是否满足重建进程的安全条件：进程存活、空闲、无排队/注入消息、无待回应请求、无任何后台任务（含常驻任务） */
  canReset(): boolean {
    return (
      this.alive &&
      this._status === 'idle' &&
      this.queue.length === 0 &&
      this.injected.size === 0 &&
      this.idleInjected.size === 0 &&
      this.prompts.length === 0 &&
      this.tasks.size === 0
    );
  }

  /** 本进程是否注册了 cosyee MCP（始终注册） */
  get hasMcp(): boolean {
    return this.mcp !== null;
  }

  /** 订阅时补发用：当前回合已缓冲的事件 */
  snapshot(): { status: RunStatus; events: unknown[] } {
    return { status: this._status, events: this.buffer.slice() };
  }

  private readonly delegateAccounts?: () => SubagentAccountOption[];
  private readonly delegateDefaultAccounts?: () => Partial<Record<DelegateAccountGroup, string>>;
  private readonly accountMaxRuns?: (family: AccountFamily, id: string) => number;

  private backendFor(kind: string): DelegateBackend | null {
    if (kind === 'remote') return this.backends.remote ?? null;
    if (!(DELEGATE_BACKEND_IDS as readonly string[]).includes(kind)) return null;
    return this.backends[kind as DelegateBackendId] ?? null;
  }

  private readonly routeDeps: RouteDeps = {
    backendFor: (id: string) => this.backendFor(id),
    accountsForGroup: (group: DelegateAccountGroup) =>
      this.delegateAccounts ? this.delegateAccounts().filter((a) => a.group === group).map((a) => a.id) : ['default'],
    defaultAccountForGroup: (group: DelegateAccountGroup) => this.delegateDefaultAccounts?.()[group] ?? null,
  };

  /** 注册 cosyee MCP 用的后端：默认路线可用时用它，否则任意一个可用的后端（ctx() 再按路线取） */
  private anyAvailableBackend(): DelegateBackend | null {
    const cfg = this.subagents?.() ?? DEFAULT_SUBAGENTS;
    const def = cfg.delegate.default;
    if (def && routeAvailability(def, this.routeDeps).ok) {
      const b = this.backendFor(def.backend);
      if (b) return b;
    }
    for (const id of DELEGATE_BACKEND_IDS) {
      const b = this.backends[id];
      if (b?.available()) return b;
    }
    return null;
  }

  /**
   * 固定委派规则补齐 permissions.deny（永不禁用 request_compaction）：
   * - 原生子代理相关工具（NATIVE_SUBAGENT_TOOLS）永远加进 deny；
   * - 用户自己停用的项保留；若旧快照显式停用了 delegate，则委派系列工具全部保持停用（不重新放行）；
   * - 未停用 delegate 时，辅助工具跟随 delegate 一起启用（清掉历史残留的 aux 停用项）。
   */
  withSubagentDeny(base: readonly string[]): string[] {
    const clean = base.filter((n) => n !== REQUEST_COMPACTION_TOOL_NAME);
    const delegateDisabled = clean.includes(DELEGATE_TOOL_NAME);
    const out = delegateDisabled
      ? [...clean]
      : clean.filter((name) => !DELEGATE_TOOL_NAMES.includes(name));
    if (delegateDisabled) {
      for (const name of DELEGATE_TOOL_NAMES) {
        if (!out.includes(name)) out.push(name);
      }
    }
    for (const name of NATIVE_SUBAGENT_TOOLS) {
      if (!out.includes(name)) out.push(name);
    }
    return out;
  }

  private enabledDelegateCoreAgents(): Set<string> {
    return enabledDelegateCoreAgents(this.disabledAgents?.());
  }

  private currentDelegatePrompt(): string {
    return delegatePrompt(this.enabledDelegateCoreAgents(), this.mcp?.guidance);
  }

  /** 本进程当前向模型生效的状态（供 gate / changeNotice / stateNote 使用） */
  private currentAnnounced(): Announced {
    const { tools } = splitBaseDeny(this.liveBaseDeny);
    return {
      deny: tools,
      disabledAgents: [...this.liveDisabledAgents],
    };
  }

  private getAnnounced(): Announced | null {
    return this.announcedStore ? this.announcedStore.get() : this.localAnnounced;
  }

  private setAnnounced(next: Announced): void {
    if (this.announcedStore) this.announcedStore.set(next);
    else this.localAnnounced = next;
  }

  /**
   * 运行中实时生效（受 E6 约束）：
   * - 新停用的工具与智能体立即生效（下发 permissions.deny + PreToolUse gate + 下一轮通知）；
   * - 放开启动时就在 wire 上的工具立即生效；
   * - 需要启动时未上 wire 的工具（放开启动时被停用的工具）无法在运行中恢复，记为 resetPending，
   *   等下一次压缩后重建进程生效。
   */
  async liveApply(baseDeny: string[], profileId: string): Promise<void> {
    const cleanBase = baseDeny.filter((n) => n !== REQUEST_COMPACTION_TOOL_NAME);
    this.desiredBaseDeny = [...cleanBase];
    this.desiredDelegatePrompt = cleanBase.includes(DELEGATE_TOOL_NAME) ? '' : this.currentDelegatePrompt();

    const nextDisabledAgents = this.disabledAgents ? [...this.disabledAgents()] : [];
    const nextLiveBase = [...cleanBase];
    const changed =
      !sameStringSet(nextLiveBase, this.liveBaseDeny) ||
      !sameStringSet(nextDisabledAgents, this.liveDisabledAgents) ||
      this.resetPending;

    this.liveBaseDeny = nextLiveBase;
    this.liveDisabledAgents = nextDisabledAgents;
    if (changed) this._liveChangedAt = this.now();

    const deny = this.withSubagentDeny(nextLiveBase);
    this.syncDelegateHold(nextLiveBase);
    try {
      await this.request('apply_flag_settings', { settings: { permissions: { deny } } });
      this._profileId = profileId;
    } catch { /* 进程忙 / 已退出：下次启动时经 --settings 生效 */ }
  }

  /** 委派路线用到的后端（去重） */
  private routeBackends(): DelegateBackend[] {
    const cfg = this.subagents?.() ?? DEFAULT_SUBAGENTS;
    return routeBackendIds(cfg)
      .map((id) => this.backendFor(id))
      .filter((b): b is DelegateBackend => !!b);
  }

  /** 按当前生效的委派路线同步热进程保活（路线用到 agy 时 hold，切走时释放） */
  syncDelegateHold(baseDeny?: readonly string[]): void {
    const deny = baseDeny ?? this.liveBaseDeny;
    const want = deny.includes(DELEGATE_TOOL_NAME) ? [] : this.routeBackends().filter((b) => b.hold);
    const key = want.map((b) => b.id).join(',');
    if (key === this.delegateHoldKey) return;
    for (const release of this.releaseDelegateHolds) release();
    this.releaseDelegateHolds = want.map((b) => b.hold!(this.cwd));
    this.delegateHoldKey = key;
  }

  /** 后台预热委派路线用到的后端与首选账号（不阻塞；已热则无操作） */
  private prewarmRoutes(): void {
    const cfg = this.subagents?.() ?? DEFAULT_SUBAGENTS;
    const seen = new Set<string>();
    for (const r of [cfg.delegate.default, ...Object.values(cfg.delegate.agents ?? {})]) {
      if (!r) continue;
      const accountId = accountCandidates(r.group, { model: r.model, deps: this.routeDeps })[0];
      if (!accountId) continue;
      const k = `${r.backend}\0${accountId}`;
      if (seen.has(k)) continue;
      seen.add(k);
      this.backendFor(r.backend)?.prewarm?.(this.cwd, accountId);
    }
  }

  // ───────────── 启动 ─────────────

  /** 启动进程。cwd 不存在 / 启动失败会抛错。 */
  start(): void {
    if (this.proc) return;
    let st: fs.Stats | null = null;
    try {
      st = fs.statSync(this.cwd);
    } catch { /* 下面报错 */ }
    if (!st?.isDirectory()) throw new Error(`工作目录不存在: ${this.cwd}`);

    // 先构造环境变量（Kiro 账号会在这里检查总开关并确保代理启动），若抛错避免泄漏 mcp / delegate hold
    const env = claudeEnv(this.accountDir);
    if (this.extraEnv) Object.assign(env, this.extraEnv());
    // RTK 改写出的 `rtk …` 命令要在 Bash 里找得到托管的 rtk：把它所在目录放到 PATH 最前
    try {
      const rtk = this.rtkBin?.();
      if (rtk) {
        const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
        env[key] = [path.dirname(rtk), env[key]].filter(Boolean).join(path.delimiter);
        // hook 由我们通过 SDK 注册，rtk 查不到全局 hook 会在输出里提示 `rtk init -g`，关掉以免模型照做
        env.RTK_SUPPRESS_HOOK_WARNING = '1';
      }
    } catch { /* 查不到就不加 */ }
    const startProfileId = this.getProfileId?.() ?? null;
    const flags = this.initArgs.flagSettings?.() ?? {};
    const configDir = this.accountDir ?? baseClaudeHome();
    const scope = () => ({ configDir, cwd: this.cwd, disabled: this.disabledAgents?.() ?? [] });
    // 没有外部传入的任务表（测试）时自建一个，事件走本 runner
    const jobs = this.delegateJobs ?? (this.localJobs ??= new DelegateJobs({ onEvents: (evs) => evs.forEach((e) => this.pushExternal(e)) }));
    // 始终注册 cosyee MCP（提供常驻的 request_compaction 与 delegate 工具）；
    // 无可用委派路线时 ctx() 抛错并说明原因，让委派工具返回明确错误，不回退原生子代理。
    // 自我优化开关在进程启动时冻结：关闭时委派指引不提问题上报，已运行会话不受后续切换影响。
    const evolveEnabled = this.evolve ? this.evolve.enabled : true;
    this.evolveEnabled = evolveEnabled;
    const mcp = new CosyeeMcp({
      jobs,
      agents: () => listAgents(scope()),
      ctx: () => {
        const cfg = this.subagents?.() ?? DEFAULT_SUBAGENTS;
        const parent = { model: this.applied.model, effort: this.applied.effort };
        const def = resolveRoute(cfg, '', this.routeDeps);
        const backend = def?.backend ?? this.anyAvailableBackend();
        if (!backend) {
          const reason = delegateAvailability(cfg, this.routeDeps).reason;
          throw new Error(`No delegate backend is available${reason ? `: ${reason}` : ''}.`);
        }
        return {
          cwd: this.cwd,
          backend,
          backendFor: (id) => this.backendFor(id),
          defaults: def ? routeDefaults(def, '', parent, this.routeDeps) : null,
          routeDeps: this.routeDeps,
          route: (agentName) => {
            const ag = resolveAgent(scope(), agentName);
            if (!('error' in ag) && ag.remote?.machine) {
              const rb = this.backendFor('remote');
              if (!rb) return null;
              return {
                backend: rb,
                accountId: ag.remote.machine,
                defaults: { model: null, effort: null },
              };
            }
            const r = resolveRoute(cfg, agentName, this.routeDeps);
            if (!r) return null;
            return {
              backend: r.backend,
              accountId: r.accountId,
              group: r.route.group,
              route: r.route,
              defaults: routeDefaults(r, agentName, parent, this.routeDeps),
              own: r.own,
              ...(r.chainSkipped ? { chainSkipped: r.chainSkipped } : {}),
              // 类型自己的路线不可用（未登录 / 额度用完等）、一开始就走了默认：原因与原路线给过程记录与回退说明
              ...(r.fallbackReason && r.fallbackFrom
                ? { skipped: { reason: r.fallbackReason, from: { backend: r.fallbackFrom.backend, accountId: r.fallbackFrom.group, model: r.fallbackFrom.model ?? null } } }
                : {}),
            };
          },
          routeUnavailableReason: (agentName) => {
            const own = cfg.delegate.agents?.[agentName];
            const def = cfg.delegate.default;
            const defReason = def
              ? routeAvailability(def, this.routeDeps).reason ?? '默认路线不可用'
              : '还没有选择默认委派账号';
            if (!own) return `未配置该角色的单独路线，默认路线不可用：${defReason}`;
            const ownReason = ownRouteAvailability(own, this.routeDeps).reason ?? '路线不可用';
            return `该角色的单独路线不可用：${ownReason}${def ? `；默认路线也不可用：${defReason}` : `；且${defReason}`}`;
          },
          fallbackRoute: (agentName, opts) => {
            const r = fallbackRoute(cfg, agentName, this.routeDeps, opts);
            return r
              ? {
                  backend: r.backend,
                  accountId: r.accountId,
                  group: r.route.group,
                  route: r.route,
                  defaults: routeDefaults(r, agentName, parent, this.routeDeps),
                  accountDefault: r.accountDefault,
                  fallbackKind: r.kind,
                  own: r.own,
                }
              : null;
          },
          chainInfo: (agentName, group) => nextChainGroup(cfg, agentName, group, this.routeDeps),
          ...(this.accountMaxRuns
            ? {
                maxRuns: (family: string, accountId: string) =>
                  isAccountFamily(family) ? this.accountMaxRuns!(family, accountId) : DEFAULT_DELEGATE_MAX_RUNS,
              }
            : {}),
          account: { id: this.accountId ?? DEFAULT_ID, dir: this.accountDir ?? null },
          agents: scope(),
          readOnly: (this.applied.permissionMode ?? 'auto') === 'plan',
        };
      },
      extra: [
        ...(this.vaultDeps ? vaultTools({ ...this.vaultDeps, sessionId: this.sessionId, immediate: false }) : []),
        {
          def: REQUEST_COMPACTION_TOOL,
          call: async (args, meta) => this.handleRequestCompaction(args ?? {}, meta),
        },
        {
          def: SESSION_SEND_TOOL,
          call: async (args) => {
            if (!this.sessionSend) return { content: [{ type: 'text', text: '会话间消息暂不可用' }], isError: true };
            const res = await this.sessionSend(this.sessionId, args ?? {});
            return res.ok
              ? { content: [{ type: 'text', text: sessionSendOkText(res) }] }
              : { content: [{ type: 'text', text: res.error }], isError: true };
          },
        },
        {
          def: CONFIRM_INTENT_TOOL,
          call: (args, meta) => this.handleConfirmIntent(args ?? {}, meta),
        },
        {
          def: RECORD_DECISION_TOOL,
          call: async (args, meta) => this.handleRecordDecision(args ?? {}, meta),
        },
      ],
    });
    this.mcp = mcp;
    const perms = (flags.permissions ?? {}) as { deny?: string[] };
    const baseDeny = (perms.deny ?? []).filter((n) => n !== REQUEST_COMPACTION_TOOL_NAME);
    const delegateDisabled = baseDeny.includes(DELEGATE_TOOL_NAME);
    const startDelegateInput = delegateDisabled
      ? null
      : { enabled: this.enabledDelegateCoreAgents(), template: this.mcp?.guidance ?? guidanceTemplate() };
    const startDelegatePrompt = startDelegateInput ? renderGuidance(startDelegateInput.template, startDelegateInput.enabled) : '';
    const startGlobalPrompt = readGlobalInjection('main');
    const startCaveman = this.cavemanLevel?.() ?? null;
    const startPeerPrompt = this.peerPrompt?.() ?? '';
    const startReportPrompt = reportPrompt(this.evolveEnabled);
    this.startBaseDeny = [...baseDeny];
    this.desiredBaseDeny = [...baseDeny];
    this.desiredDelegatePrompt = startDelegatePrompt;
    this._startSnapshot = {
      profileId: startProfileId ?? '',
      inputs: captureInputs(this.startInputSources()),
    };
    this._wireTools = null;
    this.liveBaseDeny = [...baseDeny];
    this.liveDisabledAgents = this.disabledAgents ? [...this.disabledAgents()] : [];
    this._liveChangedAt = 0;
    this._compactedAt = 0;
    if (!this.getAnnounced()) this.setAnnounced(this.currentAnnounced());

    this.syncDelegateHold(baseDeny);
    const deny = this.withSubagentDeny(baseDeny);
    const withDeny = deny.length ? { ...flags, permissions: { ...perms, deny } } : flags;
    // API 凭证和当前网关通过私有 --settings 覆盖共享 settings.json 里的同名变量。
    const apiEnv = apiFlagEnv(this.accountDir);
    const settings = apiEnv ? { ...withDeny, env: { ...((withDeny.env as Record<string, unknown> | undefined) ?? {}), ...apiEnv } } : withDeny;
    removePrivateSettings(this.settingsFile);
    this.settingsFile = null;
    const settingsFile = apiEnv
      ? (s: Record<string, unknown>) => (this.settingsFile = writePrivateSettings(`session-${this.sessionId}`, s))
      : undefined;
    let pluginDir: string | null = null;
    try {
      pluginDir = this.initArgs.pluginDir?.() ?? null;
    } catch { /* 插件生成失败：不带，不影响启动 */ }
    // Windows 下 .cmd/.bat 经 cmd.exe 转发，换行会截断命令行（同 claudeBackend.ts）
    const flattenSystemPrompt = process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.claudePath);
    // 会话记录文件尚未写出时一律用 --session-id 按新会话启动，避免首启早退后重发 --resume 报 No conversation found
    const useNew = this.initArgs.isNew || (this.sessionExists ? !this.sessionExists() : false);
    const args = buildArgs(this.sessionId, useNew, this.applied, settings, {
      delegate: true,
      delegatePrompt: startDelegateInput,
      intentTools: true,
      globalPrompt: startGlobalPrompt,
      caveman: startCaveman,
      peerPrompt: startPeerPrompt,
      reportPrompt: startReportPrompt,
      flattenSystemPrompt,
      settingsFile,
      pluginDir,
    });
    // delegate 要跑很久：没有显式设置时把 MCP 工具超时放宽到 1 小时
    if (!Object.keys(env).some((k) => k.toUpperCase() === 'MCP_TOOL_TIMEOUT')) env.MCP_TOOL_TIMEOUT = '3600000';
    const spec = spawnSpec(this.claudePath, args);
    assertProxyReady();
    const proc = spawn(spec.command, spec.args, {
      cwd: this.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: spec.verbatim,
    });
    this.proc = proc;
    this.closed = false;
    // 先接管退出，再做其余登记。已启动的进程也可能因 kill 失败触发 error。
    let spawned = proc.pid !== undefined;
    if (!spawned) proc.once('spawn', () => { spawned = true; });
    proc.on('error', () => {
      if (this.proc === proc && !spawned && proc.pid === undefined) this.onClose(null, '无法启动 claude');
    });
    proc.once('close', (code, signal) => {
      if (this.proc === proc) this.onClose(code, signal ? `被信号 ${signal} 终止` : undefined);
    });
    watchProxyChild(proc, () => this.killSync());
    if (proc.pid) recordChild(proc.pid, 'claude-main', formatSpawnCmd(spec.command, spec.args));
    this._startProfileId = startProfileId;
    this._profileId = startProfileId;
    this._startPeerPrompt = startPeerPrompt;
    this.intentional = false;
    // 之后重启一律用 --resume
    this.initArgs.isNew = false;

    proc.stdout!.on('data', (d: Buffer) => {
      for (const line of this.splitter.push(d)) this.onLine(line);
    });
    proc.stderr!.on('data', (d: Buffer) => {
      this.stderrTail = (this.stderrTail + d.toString('utf8')).slice(-STDERR_TAIL_BYTES);
    });
    proc.stdin!.on('error', () => { /* 进程已退出的 EPIPE，由 close 处理 */ });

    if (this.probeMode) {
      this._status = 'idle';
      this.armIdle(this.timings.probeIdleMs);
    } else {
      this.setStatus('starting');
    }
    // 注册 SDK 型 MCP 服务器与 hooks（同步写入，排在任何用户消息之前）
    const init: Json = { sdkMcpServers: [MCP_SERVER] };
    const preHooks: Json[] = [
      { hookCallbackIds: [GATE_HOOK_ID] },
    ];
    let rtkOn = false;
    try { rtkOn = !!this.rtkBin?.(); } catch { /* 查不到就不注册 */ }
    if (rtkOn) preHooks.push({ matcher: 'Bash', hookCallbackIds: [RTK_HOOK_ID] });
    const hooks: Json = {
      PreToolUse: preHooks,
      UserPromptSubmit: [{ hookCallbackIds: [PROMPT_HOOK_ID] }],
      PostToolUse: [{ hookCallbackIds: [POST_TOOL_HOOK_ID] }],
      PostToolBatch: [{ hookCallbackIds: [POST_BATCH_HOOK_ID] }],
      SessionStart: [{ matcher: 'compact', hookCallbackIds: [COMPACT_HOOK_ID] }],
      PreCompact: [{ matcher: 'auto', hookCallbackIds: [PRECOMPACT_HOOK_ID] }],
    };
    init.hooks = hooks;
    // 没有要注册的也发一次：响应里的 commands / agents 带描述原文（上下文面板展开显示系统提示词里的那段）
    this.initResp = this.control.request('initialize', init).catch((e) => {
      if (Object.keys(init).length) {
        console.warn(`[runner ${this.sessionId.slice(0, 8)}] 注册 cosyee MCP / hook 失败:`, e instanceof Error ? e.message : e);
      }
      return null;
    });
    // 先开思考摘要（必须在第一条用户消息之前写入 stdin），再查一次 settings
    // （CLI 在收到第一条消息前就能响应 control_request）
    this.enableThinkingSummaries();
    void this.refreshSettings();
  }

  /**
   * 让模型返回思考摘要文本。CLI 默认 thinking_display 为 "updates"，思考文本恒为空串；
   * 设为 "summarized" 后 thinking_delta / assistant 的 thinking 块带摘要文本（transcript 也会保存）。
   * 只改显示模式，不带 max_thinking_tokens（预算保持不变）。
   * 同步写入 stdin，保证排在随后的用户消息之前；旧版 CLI 不支持时回错误，忽略即可。
   */
  private enableThinkingSummaries(): void {
    this.control.request('set_max_thinking_tokens', { thinking_display: THINKING_DISPLAY }).catch((e) => {
      console.warn(`[runner ${this.sessionId.slice(0, 8)}] 开启思考摘要失败:`, e instanceof Error ? e.message : e);
    });
  }

  // ───────────── 发送 ─────────────

  /**
   * 发一条用户消息。同步完成 spawn 与状态切换；config 的下发与写入在内部串行进行。
   * 空闲时开新一轮（立即发 cosyee_user，mode:'start'）；运行中则排队：立刻写给 CLI（CLI 自己排队），
   * 记入排队列表并通知（hooks.onQueue），不发 cosyee_user；等 CLI 真正开始执行它（lifecycle started / 回显）时再发。
   * id：消息 uuid（写进 stdin 的 uuid，lifecycle / 回显 / transcript 的关联键），没传则生成一个。
   * mode：运行中的排队方式，next=steering（并入当前轮），later=follow-up（本轮结束后另开一轮），缺省 next；空闲时忽略。
   */
  send(
    text: string,
    config: SessionConfig,
    id?: string,
    mode?: QueueMode,
    origin?: CosyeeUserEvent['origin'],
    source?: CosyeeUserEvent['source'],
  ): void {
    validateConfig(config);
    if (this._holdForRestart && !origin) {
      const uuid = id || randomUUID();
      const m: QueueMode = mode === 'later' ? 'later' : 'next';
      const at = this.now();
      this.queueStore?.upsert(this.sessionId, {
        id: uuid,
        text,
        mode: m,
        createdAt: at,
        state: 'held',
        heldReason: 'restart',
        ...(source ? { source } : {}),
      });
      this.upsertQueueItem({ id: uuid, text, mode: m, at, held: 'restart', ...(source ? { source } : {}) });
      return;
    }
    this.clearIdle();
    if (this.proc && !this.alive) throw new Error('claude 进程正在关闭，请稍后重试');
    const fresh = !this.proc;
    this.probeMode = false; // 在 start 之前清：发消息启动的进程按正常回合走（starting），开轮事件才会进缓冲
    if (fresh) {
      this.applied = { ...config };
      this.start();
    }
    // 用户发消息时后台预热当前生效的委派后端（不阻塞；已热则无操作），模型派任务时不用等冷启动
    if (!this.liveBaseDeny.includes(DELEGATE_TOOL_NAME)) this.prewarmRoutes();
    const uuid = id || randomUUID();
    // /compact 命令与压缩前清单不经 skill 展开或计划交接拼接
    const isCompactCmd = origin === 'compact-request' || origin === 'compact-presend';
    const isCompactCheck = origin === 'compact-check';
    if (isCompactCheck) this.checklistIssued = true;
    const isCompactTurn = isCompactCmd || isCompactCheck || /^\/compact(?:\s|$)/i.test(text.trim());
    const wire = isCompactCmd || isCompactCheck ? text : this.wireText(text, config);
    if (isCompactTurn && !isCompactCheck) this.finishedDuringCompact ??= new Map();

    if (this._status === 'idle' && !fresh) {
      // 新一轮
      this.beginTurn();
      if (isCompactTurn) this.turnCompactPipeline = true;
      this.setStatus('running');
    } else if (fresh) {
      this.beginTurn();
      if (isCompactTurn) this.turnCompactPipeline = true;
    } else {
      // 运行中：先同步落盘为 pending，再更新内存队列并立即写 CLI stdin
      const m: QueueMode = mode === 'later' ? 'later' : 'next';
      const at = this.now();
      if (!origin) {
        this.queueStore?.upsert(this.sessionId, {
          id: uuid,
          text,
          mode: m,
          createdAt: at,
          state: 'pending',
          ...(source ? { source } : {}),
        });
        this.stdinQueued.add(uuid);
      }
      this.upsertQueueItem({ id: uuid, text, mode: m, at, ...(source ? { source } : {}) });
      this.queueWrite(wire, config, uuid, m);
      return;
    }

    const ev: CosyeeUserEvent = {
      type: 'cosyee_user',
      text,
      at: Date.now(),
      id: uuid,
      mode: 'start',
      ...(origin ? { origin } : {}),
      ...(source ? { source } : {}),
    };
    this.pushEvent(ev);
    this.queueWrite(wire, config, uuid);
  }

  /** 用户消息真正写给 CLI 的文字：skill 展开，计划模式下（每次进入后的第一条）再附交接要求 */
  private wireText(text: string, config: SessionConfig): string {
    const out = this.outgoing(text);
    if ((config.permissionMode ?? 'auto') !== 'plan') {
      this.handoffNoted = false;
      return out;
    }
    if (this.handoffNoted) return out;
    this.handoffNoted = true;
    return appendHandoff(out);
  }

  /** 真正写给 CLI 的文字；改写失败就发原文 */
  private outgoing(text: string): string {
    try {
      return this.expandText?.(text) ?? text;
    } catch {
      return text;
    }
  }

  /** priority 缺省表示开轮消息（CLI 视同 next）；排队的消息显式带上 */
  private queueWrite(text: string, config: SessionConfig, uuid: string, priority?: QueueMode): void {
    const token = { cancelled: false };
    this.pendingWrites.set(uuid, token);
    this.chain = this.chain
      .then(async () => {
        if (token.cancelled || !this.alive) return;
        await this.applyConfig(config);
        if (token.cancelled || !this.alive) return;
        const frame: Json = { type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text }] } };
        if (priority) frame.priority = priority;
        this.writeLine(frame);
        if (this.pendingWrites.get(uuid) === token) this.pendingWrites.delete(uuid);
        if (priority) this.stdinWritten.add(uuid);
      })
      .catch((e) => {
        this.idleInjected.delete(uuid);
        console.warn(`[runner ${this.sessionId.slice(0, 8)}] 发送失败:`, e instanceof Error ? e.message : e);
      })
      .finally(() => {
        if (this.pendingWrites.get(uuid) === token) this.pendingWrites.delete(uuid);
      });
  }

  /**
   * 注入一条系统通知（委派任务完成等）：写给 CLI，但不是用户消息——不进排队列表、不发 cosyee_user。
   * 空闲且进程在：只写入，CLI 随后开轮时由「idle 收到轮内容」那条路径开轮；运行中：priority next 并入当前轮，
   * 记入 injected（result 到时算“还有待执行的消息”）；没有进程：像 send 一样拉起进程开轮。
   */
  inject(text: string, config: SessionConfig, _messageId?: string): void {
    validateConfig(config);
    if (this.proc && !this.alive) throw new Error('claude 进程正在关闭，请稍后重试');
    this.clearIdle();
    const fresh = !this.proc;
    this.probeMode = false;
    const uuid = randomUUID();
    if (fresh) {
      this.applied = { ...config };
      this.start();
      this.beginTurn();
      this.queueWrite(text, config, uuid);
    } else if (this._status === 'idle') {
      this.idleInjected.add(uuid);
      this.queueWrite(text, config, uuid);
      // CLI 若没有因此开轮，进程不能永远悬着：补一个空闲回收（开轮时会 clearIdle）
      this.armIdle(this.timings.idleMs);
    } else {
      this.injected.add(uuid);
      this.queueWrite(text, config, uuid, 'next');
      // result 后正在等（例如等后台委派的完成通知）：按「有待执行的消息」重新计时，别让短轮询在 CLI 开轮前收尾
      if (this.limbo) {
        this.armLimbo();
        this.emitWaiting();
      }
    }
  }

  /** 把外部来源的事件（委派任务的进度等）当作 CLI 事件推给前端：同样进回合缓冲，订阅时可补发 */
  pushExternal(e: Json): void {
    this.pushEvent(e);
  }

  /** inject 的消息离开“待执行”状态（已开始 / 已进入对话 / 被取消）；返回是否确有其事 */
  private takeInjected(id: string): boolean {
    return this.injected.delete(id);
  }

  /** 注入的消息开始被 CLI 执行：与 startQueued 同理开新一轮，但不发 cosyee_user */
  private startInjected(id: string): void {
    if (!this.takeInjected(id)) return;
    if (this._status === 'idle' || this.limbo) {
      this.beginTurn();
      this.clearIdle();
      this.setStatus('running');
    }
  }

  private dropInjected(id: string): void {
    this.idleInjected.delete(id);
    if (!this.takeInjected(id)) return;
    if (this.limbo && this.canFinishLimbo()) this.finishTurn();
    else if (this.limbo) this.emitWaiting();
  }

  private beginTurn(): void {
    this.resumedAfterCompact = false;
    this.idleInjected.clear();
    this.turnSeq++;
    this.buffer = [];
    this.interrupting = false;
    this.limbo = false;
    this.lastRateLimit = null;
    this.pendingStop = null;
    this.pendingTurnOk = false;
    this.turnCompacted = false;
    this.turnCompactRequested = false;
    this.turnCompactPipeline = false;
    if (this.turnInterrupted) {
      this.checklistIssued = false;
      this.preCompactBlocked = false;
      this.preCompactBlockUsed = 0;
    }
    this.turnInterrupted = false;
    this._drainStoppedInTurn = false;
    this.activeToolUses.clear();
    // 不清空 this.tasks：上一轮启动的后台子代理在新一轮开始时可能仍在运行
    this.clearLimbo();
    this.emitWaiting();
    this.setPhase('generating');
  }

  // ───────────── 排队消息（由 command_lifecycle 驱动） ─────────────

  /** 排队列表（拷贝）：订阅时补发快照用 */
  queueItems(): QueueItem[] {
    return this.queue.map(({ source: _source, ...q }) => q);
  }

  private setQueue(items: Array<QueueItem & { source?: CosyeeUserEvent['source'] }>): void {
    if (items.length === 0 && this.queue.length === 0) return;
    this.queue = items;
    this.hooks.onQueue?.(this.queueItems());
    if (this.limbo) this.emitWaiting();
  }

  /** 按 id 去重插入或更新一条内存队列项 */
  private upsertQueueItem(item: QueueItem & { source?: CosyeeUserEvent['source'] }): void {
    const idx = this.queue.findIndex((q) => q.id === item.id);
    if (idx >= 0) {
      const next = this.queue.slice();
      next[idx] = item;
      this.setQueue(next);
    } else {
      this.setQueue([...this.queue, item]);
    }
  }

  /** 把一条消息移出排队列表（已开始 / 已完成 / 被取消 / 被拒绝）；返回被移出的记录 */
  private takeQueued(id: string): (QueueItem & { source?: CosyeeUserEvent['source'] }) | undefined {
    const i = this.queue.findIndex((q) => q.id === id);
    if (i < 0) return undefined;
    const item = this.queue[i]!;
    this.setQueue(this.queue.filter((_, j) => j !== i));
    return item;
  }

  /**
   * 排队的消息开始被 CLI 执行：发 cosyee_user（前端据此开始 / 切换到这一条的显示）。
   * 若此刻 runner 已空闲（CLI 另开了一轮）或本轮 result 已到（limbo 等续轮），先开新一轮（清缓冲）；
   * 仍在同一轮里（steering 并入）则不动缓冲。lifecycle started 与回显谁先到谁触发，
   * 另一个到时记录已不在，直接忽略（steering 是回显先于 started，later / send_now 是 started 先于回显）。
   */
  private startQueued(id: string): void {
    this.stdinQueued.delete(id);
    this.stdinWritten.delete(id);
    this.reclaimedFromStdin.delete(id);
    // 先把持久化状态标为 started，再触发 takeQueued -> onQueue，保证前端快照立即移出
    this.queueStore?.updateState(this.sessionId, id, 'started');
    const item = this.takeQueued(id);
    if (!item) return;
    if (this._status === 'idle' || this.limbo) {
      this.beginTurn();
      this.clearIdle();
      this.setStatus('running');
    }
    const ev: CosyeeUserEvent = {
      type: 'cosyee_user',
      text: item.text,
      at: Date.now(),
      id: item.id,
      mode: item.mode,
      ...(item.source ? { source: item.source } : {}),
    };
    this.pushEvent(ev);
  }

  /** 排队的消息没有开始就结束了（撤回 / 作废 / 拒绝）。若正等它续轮、已无别的可等，收尾本轮 */
  private dropQueued(id: string): void {
    this.stdinQueued.delete(id);
    this.stdinWritten.delete(id);
    if (!this.takeQueued(id)) return;
    if (this.limbo && !this.queue.some((q) => !q.held) && this.injected.size === 0 && !this.awaitingTasks() && !this.awaitingDelegates()) this.finishTurn();
  }

  /** command_lifecycle 帧：按 command_uuid 维护排队列表。帧本身不转发给前端 */
  private onLifecycle(msg: Json): void {
    const id = msg.command_uuid;
    if (typeof id !== 'string') return;
    switch (msg.state) {
      case 'started':
        this.startQueued(id);
        this.startInjected(id);
        break;
      case 'completed':
        // 即使消息已因 started 移出内存队列，收到 completed 时也要从磁盘队列删除
        this.queueStore?.remove(this.sessionId, id);
        this.dropQueued(id);
        this.dropInjected(id);
        break;
      case 'cancelled':
      case 'discarded':
      case 'refused':
        // 会话级排空已撤回并转存为 held(restart) 的消息，忽略迟到的取消帧以免删掉 queueStore
        if (this.reclaimedFromStdin.delete(id)) {
          this.stdinQueued.delete(id);
          break;
        }
        // 即使消息已因 started 移出内存队列，收到 cancelled 时也要从磁盘队列删除
        this.queueStore?.remove(this.sessionId, id);
        this.dropQueued(id);
        this.dropInjected(id);
        break;
      // queued：send 时已记账
    }
  }

  /** --replay-user-messages 的回显：是排队消息的“开始”信号之一；开轮消息（不在列表里）的回显直接丢弃 */
  private onEcho(msg: Json): void {
    if (typeof msg.uuid !== 'string') return;
    this.startQueued(msg.uuid);
    this.startInjected(msg.uuid);
  }

  /** 修改配置：进程在则立即下发（下一轮生效），否则只记下，启动时用。 */
  setConfig(config: SessionConfig): void {
    validateConfig(config);
    if (!this.alive) {
      this.applied = { ...config };
      return;
    }
    this.chain = this.chain
      .then(() => (this.alive ? this.applyConfig(config) : undefined))
      .catch((e) => console.warn(`[runner ${this.sessionId.slice(0, 8)}] 设置失败:`, e instanceof Error ? e.message : e));
  }

  private async applyConfig(config: SessionConfig): Promise<void> {
    const cur = this.applied;
    let changed = false;
    if (config.model !== cur.model) {
      await this.control.request('set_model', { model: config.model });
      cur.model = config.model;
      changed = true;
    }
    if ((config.permissionMode ?? 'auto') !== (cur.permissionMode ?? 'auto')) {
      this.modeRequests++;
      try {
        await this.control.request('set_permission_mode', { mode: cliPermissionMode(config.permissionMode) });
        cur.permissionMode = config.permissionMode;
      } finally {
        this.modeRequests--;
      }
    }
    const flags: Json = {};
    if (config.effort !== cur.effort) flags.effortLevel = config.effort;
    if (config.ultracode !== undefined && !!config.ultracode !== !!cur.ultracode) flags.ultracode = !!config.ultracode;
    if (Object.keys(flags).length > 0) {
      await this.control.request('apply_flag_settings', { settings: flags });
      cur.effort = config.effort;
      if (config.ultracode !== undefined) cur.ultracode = !!config.ultracode;
      changed = true;
    }
    if (changed) await this.refreshSettings();
  }

  /** get_settings -> hooks.onSettings（只取四个字段）。失败静默。 */
  async refreshSettings(): Promise<void> {
    try {
      const r = await this.control.request('get_settings');
      const a = (r.applied ?? {}) as Json;
      const out: AppliedSettings = {};
      if (typeof a.model === 'string') out.model = a.model;
      if (typeof a.effort === 'string') out.effort = a.effort as AppliedSettings['effort'];
      if (typeof a.ultracode === 'boolean') out.ultracode = a.ultracode;
      if (typeof a.ultracodeAvailable === 'boolean') out.ultracodeAvailable = a.ultracodeAvailable;
      this.hooks.onSettings(out);
    } catch { /* 进程退出或超时：忽略 */ }
  }

  /** initialize 的响应；进程没起来或 CLI 不支持时为 null */
  initInfo(): Promise<Json | null> {
    return this.initResp;
  }

  /** 通用 control_request（context / rename 等由 manager 调用）。 */
  request(subtype: string, extra: Json = {}, timeoutMs?: number): Promise<Json> {
    if (!this.alive) return Promise.reject(new Error('进程不在运行'));
    return this.control.request(subtype, extra, timeoutMs);
  }

  // ───────────── 待回应的请求（AskUserQuestion / ExitPlanMode，经 can_use_tool） ─────────────

  /** 追加一条待送达的一次性系统提示（按内容去重，并同步落盘） */
  addPendingNote(note: string): void {
    if (!note) return;
    if (!this.pendingNotes.includes(note)) this.pendingNotes.push(note);
    this.promptStore?.addNote(this.sessionId, note);
  }

  /** 移除一条尚未送达的一次性系统提示（内存与磁盘同步移除） */
  private removePendingNote(note: string): void {
    if (!note) return;
    if (this.pendingNotes.includes(note)) {
      this.pendingNotes = this.pendingNotes.filter((n) => n !== note);
    }
    this.promptStore?.removeNote(this.sessionId, note);
  }

  /** 清理 PreCompact 拦截写入但尚未送达的清单提示 */
  private clearPreCompactNote(): void {
    if (!this.preCompactNote) return;
    const note = this.preCompactNote;
    this.preCompactNote = null;
    this.removePendingNote(note);
  }

  /** 待回应列表（拷贝）：订阅时补发快照用 */
  promptItems(): PendingPrompt[] {
    return this.prompts.map((p) => ({ ...p }));
  }

  private notifyPrompts(): void {
    this.hooks.onPrompts?.(this.promptItems());
  }

  private clearPrompts(opts: { persist?: boolean } = {}): void {
    this.clearAllPromptCountdowns();
    if (this.prompts.length === 0) return;
    const prev = this.prompts;
    this.prompts = [];
    this.promptInputs.clear();
    if (opts.persist !== false && this.promptStore) {
      for (const p of prev) {
        if (p.kind !== 'intent') this.promptStore.removePrompt(this.sessionId, p.id);
      }
    }
    this.notifyPrompts();
  }

  private dropPrompt(id: string, opts: { persist?: boolean } = {}): void {
    this.clearPromptCountdown(id);
    const i = this.prompts.findIndex((p) => p.id === id);
    if (opts.persist !== false) this.promptStore?.removePrompt(this.sessionId, id);
    if (i < 0) return;
    this.prompts = this.prompts.filter((_, j) => j !== i);
    this.promptInputs.delete(id);
    this.notifyPrompts();
    if (!this.closed && (this._status === 'running' || this._status === 'starting')) {
      this.syncPhase();
    }
  }

  private intentExpire(id: string): void {
    this.resolveIntent(id, { outcome: 'timeout' });
  }

  private planExpire(id: string): void {
    const cur = this.prompts.find(x => x.id === id);
    if (cur?.kind !== 'plan' || cur.stale) return;
    this.hooks.onPlanAutoApproved?.(id, cur.toolUseId);
    if (this.reply(id, { kind: 'approve' })) this.hooks.onMode?.('auto');
  }

  retimePrompt(id: string, seconds: number): boolean {
    if (!Number.isInteger(seconds) || (seconds !== 0 && (seconds < 10 || seconds > 1800))) return false;
    const idx = this.prompts.findIndex(p => p.id === id);
    const cur = this.prompts[idx];
    if (cur?.kind !== 'intent' && (cur?.kind !== 'plan' || cur.stale)) return false;

    const cardHeld = this.promptCountdowns.get(id)?.cardHeld ?? false;
    const onExpire = cur.kind === 'intent' ? () => this.intentExpire(id) : () => this.planExpire(id);
    const countdown = this.startPromptCountdown(id, seconds, onExpire, cardHeld);
    const { remainingMs: _drop, ...rest } = cur;
    const next = this.prompts.slice();
    next[idx] = { ...rest, ...countdown };
    this.prompts = next;
    this.notifyPrompts();
    return true;
  }

  private startPromptCountdown(
    id: string,
    seconds: number,
    onExpire: () => void,
    cardHeld = false,
  ): { remainingMs?: number; seconds: number; deadline: number | null; held: boolean; paused: boolean } {
    this.clearPromptCountdown(id);
    if (seconds <= 0) return { seconds: 0, deadline: null, held: false, paused: false };
    const ms = seconds * 1000;
    if (cardHeld) {
      this.promptCountdowns.set(id, { timer: null, remainingMs: ms, deadline: null, cardHeld, paused: false, onExpire });
      return { seconds, deadline: null, held: true, paused: false, remainingMs: ms };
    }
    const deadline = this.now() + ms;
    const timer = setTimeout(() => {
      const cur = this.promptCountdowns.get(id);
      if (!cur || cur.cardHeld || cur.paused) return;
      this.promptCountdowns.delete(id);
      onExpire();
    }, ms);
    this.promptCountdowns.set(id, { timer, remainingMs: ms, deadline, cardHeld: false, paused: false, onExpire });
    return { seconds, deadline, held: false, paused: false };
  }

  private clearPromptCountdown(id: string): void {
    const entry = this.promptCountdowns.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.promptCountdowns.delete(id);
  }

  private clearAllPromptCountdowns(): void {
    for (const entry of this.promptCountdowns.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.promptCountdowns.clear();
  }

  /** 暂停或恢复待处理确认卡（intent / plan）的倒计时；manual=true 改手动暂停，否则改卡内 hold；无倒计时或不存在返回 false */
  holdPrompt(id: string, hold: boolean, manual = false): boolean {
    const idx = this.prompts.findIndex((p) => p.id === id && (p.kind === 'intent' || p.kind === 'plan'));
    if (idx < 0) return false;
    const entry = this.promptCountdowns.get(id);
    if (!entry) return false;
    const prevHeld = entry.cardHeld || entry.paused;
    const prevPaused = entry.paused;
    const prevCardHeld = entry.cardHeld;
    if (manual) entry.paused = hold;
    else entry.cardHeld = hold;
    if (entry.paused === prevPaused && entry.cardHeld === prevCardHeld) return true;
    const nowHeld = entry.cardHeld || entry.paused;
    if (!prevHeld && nowHeld) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
      entry.remainingMs = Math.max(0, (entry.deadline ?? this.now()) - this.now());
      entry.deadline = null;
    } else if (prevHeld && !nowHeld) {
      const ms = Math.max(0, entry.remainingMs);
      const deadline = this.now() + ms;
      entry.deadline = deadline;
      entry.timer = setTimeout(() => {
        const cur = this.promptCountdowns.get(id);
        if (!cur || cur.cardHeld || cur.paused) return;
        this.promptCountdowns.delete(id);
        entry.onExpire();
      }, ms);
    }
    const cur = this.prompts[idx]!;
    const next = this.prompts.slice();
    if (nowHeld) {
      next[idx] = { ...cur, held: true, paused: entry.paused, deadline: null, remainingMs: entry.remainingMs } as PendingPrompt;
    } else {
      const { remainingMs: _drop, ...rest } = cur as PendingPrompt & { remainingMs?: number };
      next[idx] = { ...rest, held: false, paused: false, deadline: entry.deadline } as PendingPrompt;
    }
    this.prompts = next;
    this.notifyPrompts();
    return true;
  }

  private resolveIntent(
    id: string,
    outcome: { outcome: 'confirmed' | 'timeout' | 'cancelled' } | { outcome: 'corrected'; text: string },
  ): boolean {
    const waiter = this.intentWaiters.get(id);
    if (!waiter) return false;
    this.intentWaiters.delete(id);
    this.dropPrompt(id, { persist: false });
    waiter(outcome);
    return true;
  }

  private cancelAllIntents(): void {
    if (this.intentWaiters.size === 0) return;
    const entries = [...this.intentWaiters.entries()];
    this.intentWaiters.clear();
    for (const [id, waiter] of entries) {
      this.clearPromptCountdown(id);
      waiter({ outcome: 'cancelled' });
    }
  }

  /**
   * 以 CLI 主线程 system/status.permissionMode 为准兜底同步模式：覆盖钩子之外进入 / 退出 plan 的路径。
   * 自己发起的 set_permission_mode 进行中时不处理（那是回显，applied 由请求方负责更新）。
   */
  private syncCliMode(cliMode: unknown): void {
    if (typeof cliMode !== 'string' || this.modeRequests > 0) return;
    if (cliMode === 'plan') {
      this.enterPlanMode();
    } else if ((this.applied.permissionMode ?? 'auto') === 'plan') {
      this.applied.permissionMode = 'auto';
      this.handoffNoted = false;
      this.hooks.onMode?.('auto');
    }
  }

  private enterPlanMode(): void {
    if ((this.applied.permissionMode ?? 'auto') === 'plan') return;
    this.applied.permissionMode = 'plan';
    this.handoffNoted = true;
    this.addPendingNote(HANDOFF_BLOCK);
    this.hooks.onMode?.('plan');
  }

  private async handleConfirmIntent(args: Json, meta: { toolUseId: string | undefined }): Promise<Json> {
    const tu = meta.toolUseId ? this.toolUses.get(meta.toolUseId) : undefined;
    if (tu && !tu.mainThread) {
      return {
        content: [{ type: 'text', text: 'confirm_intent 只能在主会话调用，不能在子代理中调用。' }],
        isError: true,
      };
    }
    const understanding = typeof args?.understanding === 'string' ? args.understanding.trim() : '';
    if (!understanding) {
      return {
        content: [{ type: 'text', text: 'understanding 不能为空。' }],
        isError: true,
      };
    }
    if (this.closed || this.interrupting) {
      return { content: [{ type: 'text', text: 'cancelled：本轮已中断。' }] };
    }
    const id = randomUUID();
    const seconds = this.promptCountdown?.().intentSeconds ?? DEFAULT_PROMPT_COUNTDOWN.intentSeconds;
    const outcomePromise = new Promise<
      { outcome: 'confirmed' | 'timeout' | 'cancelled' } | { outcome: 'corrected'; text: string }
    >((resolve) => {
      this.intentWaiters.set(id, resolve);
    });
    const countdown = this.startPromptCountdown(id, seconds, () => this.intentExpire(id));
    const prompt: PendingPrompt = {
      kind: 'intent',
      id,
      ...(meta.toolUseId ? { toolUseId: meta.toolUseId } : {}),
      understanding,
      at: this.now(),
      seconds: countdown.seconds,
      deadline: countdown.deadline,
      held: countdown.held,
    };
    this.prompts = [...this.prompts, prompt];
    this.notifyPrompts();
    this.syncPhase();

    const result = await outcomePromise;
    if (result.outcome === 'cancelled') {
      return { content: [{ type: 'text', text: 'cancelled：本轮已中断。' }] };
    }
    if (result.outcome === 'confirmed') {
      return { content: [{ type: 'text', text: 'confirmed：用户确认，按以上理解执行。' }] };
    }
    if (result.outcome === 'timeout') {
      return { content: [{ type: 'text', text: 'timeout：倒计时结束用户未反馈，按以上理解执行。' }] };
    }
    if (result.outcome === 'corrected') {
      return {
        content: [{ type: 'text', text: `corrected：用户纠正如下，按纠正执行：\n${result.text}` }],
      };
    }
    return { content: [{ type: 'text', text: 'cancelled：本轮已中断。' }] };
  }

  private handleRecordDecision(args: Json, meta: { toolUseId: string | undefined }): Json {
    const tu = meta.toolUseId ? this.toolUses.get(meta.toolUseId) : undefined;
    if (tu && !tu.mainThread) {
      return {
        content: [{ type: 'text', text: 'record_decision 只能在主会话调用，不能在子代理中调用。' }],
        isError: true,
      };
    }
    if (!this.decisionStore) {
      return { content: [{ type: 'text', text: '纪要存储不可用' }], isError: true };
    }
    const hasText = args?.text !== undefined;
    const hasAll = args?.all !== undefined;
    if (hasText === hasAll) {
      return {
        content: [{ type: 'text', text: 'text 和 all 必须且只能传一个。' }],
        isError: true,
      };
    }
    if (hasText) {
      if (typeof args.text !== 'string') {
        return { content: [{ type: 'text', text: 'text 必须是字符串' }], isError: true };
      }
      const res = this.decisionStore.append(this.sessionId, args.text, this.now());
      if (!res.ok) {
        return { content: [{ type: 'text', text: res.error }], isError: true };
      }
      this.hooks.onDecisions?.(res.items);
      return { content: [{ type: 'text', text: `已记录 ${res.count} 条。接着写回复，不必提及记录。` }] };
    }
    if (typeof args.all !== 'string') {
      return { content: [{ type: 'text', text: 'all 必须是字符串' }], isError: true };
    }
    const res = this.decisionStore.replaceAll(this.sessionId, args.all, this.now());
    if (!res.ok) {
      return { content: [{ type: 'text', text: res.error }], isError: true };
    }
    this.hooks.onDecisions?.(res.items);
    return { content: [{ type: 'text', text: `已整理为 ${res.count} 条。` }] };
  }

  /** 写 can_use_tool 的 control_response（进程已不在则忽略） */
  private respondPrompt(id: string, response: Json): void {
    try {
      this.writeLine({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
    } catch { /* 进程已退出 */ }
  }

  /**
   * PreToolUse hook（Bash）：工具包 RTK 开着就让 rtk 改写命令（只取 updatedInput，不带权限决定）；
   * 中途被关掉、没装、出错都返回空响应不介入。
   */
  private async onRtkHook(requestId: string, input: Json): Promise<void> {
    let response: Json = {};
    try {
      const bin = this.rtkBin?.();
      if (bin) {
        const updated = await rtkRewrite(bin, input, { cwd: this.cwd });
        if (updated) response = { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: updated } };
      }
    } catch { /* 出错就不介入 */ }
    try {
      this.writeLine({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    } catch { /* 进程已退出 */ }
  }

  /** 汇总待附送给主线程的系统上下文：工具/子代理变更通知 + 压缩提醒 + 一次性提示（如计划批准） */
  private collectPendingContext(): string[] {
    const parts: string[] = [];
    if (this._startSnapshot) {
      const cur = this.currentAnnounced();
      const prev = this.getAnnounced();
      if (prev) {
        const notice = changeNotice(prev, cur, { wireTools: this._wireTools });
        if (notice) parts.push(notice);
        this.setAnnounced(cur);
      } else {
        this.setAnnounced(cur);
      }
    }
    const rem = this.advisor?.reminder();
    if (rem) parts.push(rem);
    const diskNotes = this.promptStore ? this.promptStore.takeNotes(this.sessionId) : [];
    if (this.pendingNotes.length > 0 || diskNotes.length > 0) {
      const merged: string[] = [];
      for (const n of [...this.pendingNotes, ...diskNotes]) {
        if (n && !merged.includes(n)) merged.push(n);
      }
      if (merged.length > 0) parts.push(...merged);
      this.pendingNotes = [];
    }
    return parts;
  }

  /** PreToolUse 拦截门：排空时拒绝新工具并立即停本轮；否则对主线程和原生子代理在 permissions.deny 前返回明确英文理由 */
  private onGateHook(requestId: string, input: Json): void {
    let response: Json = {};
    try {
      if (this._draining) {
        const stop = this._drainReason !== 'handoff' || ![...this.activeToolUses].some(id => id !== input.tool_use_id);
        if (stop) this._drainStoppedInTurn = true;
        const stopReason = DRAIN_STOP_REASONS[this._drainReason];
        response = {
          ...(stop ? { continue: false } : {}),
          stopReason,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: stopReason,
          },
        };
      } else {
        const tool = typeof input.tool_name === 'string' ? input.tool_name : '';
        const ti: Json = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
        if (tool && this._startSnapshot) {
          const reason = gateReason(tool, ti, this.currentAnnounced());
          if (reason) {
            response = {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: reason,
              },
            };
          }
        }
      }
    } catch { /* 出错就不介入 */ }
    try {
      this.writeLine({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    } catch { /* 进程已退出 */ }
  }

  /** UserPromptSubmit hook：仅主线程触发，附送待送达的变更通知、压缩提醒与一次性提示 */
  private onPromptHook(requestId: string): void {
    this.searchStreak.reset();
    let response: Json = {};
    try {
      const parts = this.collectPendingContext();
      if (parts.length > 0) {
        response = {
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit',
            additionalContext: parts.join('\n\n'),
          },
        };
      }
    } catch { /* 出错就不介入 */ }
    try {
      this.writeLine({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    } catch { /* 进程已退出 */ }
  }

  /** PostToolUse hook：仅主线程调用时附送通知与提醒，忽略原生子代理的工具调用；排空时加 continue: false 立即收尾本轮 */
  private onPostToolHook(requestId: string, input: Json): void {
    let response: Json = {};
    try {
      const toolUseId = typeof input.tool_use_id === 'string' ? input.tool_use_id : '';
      const tu = toolUseId ? this.toolUses.get(toolUseId) : undefined;
      const isSubagent = (typeof input.parent_tool_use_id === 'string' && input.parent_tool_use_id.length > 0) || (tu !== undefined && !tu.mainThread);
      if (!isSubagent) {
        const parts = this.collectPendingContext();
        if (parts.length > 0) {
          response = {
            hookSpecificOutput: {
              hookEventName: 'PostToolUse',
              additionalContext: parts.join('\n\n'),
            },
          };
        }
        if (this._draining && (this._drainReason !== 'handoff' ||
            ![...this.activeToolUses].some(id => id !== toolUseId))) {
          this._drainStoppedInTurn = true;
          response = {
            ...response,
            continue: false,
            stopReason: DRAIN_STOP_REASONS[this._drainReason],
          };
        }
      }
    } catch { /* 出错就不介入 */ }
    try {
      this.writeLine({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    } catch { /* 进程已退出 */ }
  }

  /** PostToolBatch hook：主线程连续查找未派子代理满额时注入提醒 */
  private onPostToolBatchHook(requestId: string, input: Json): void {
    let response: Json = {};
    try {
      const enabled =
        !!this.mcp &&
        !this.liveBaseDeny.includes(DELEGATE_TOOL_NAME) &&
        this.enabledDelegateCoreAgents().size > 0;
      const rawCalls = Array.isArray(input.tool_calls) ? input.tool_calls : [];
      const hasAgentId = typeof input.agent_id === 'string' && input.agent_id.length > 0;
      if (enabled && !hasAgentId && rawCalls.length > 0) {
        let isSubagent = false;
        const calls: Array<{ name: string; input: unknown }> = [];
        for (const item of rawCalls) {
          if (typeof item !== 'object' || item === null) continue;
          const rec = item as Json;
          const tuId = typeof rec.tool_use_id === 'string' ? rec.tool_use_id : '';
          const tu = tuId ? this.toolUses.get(tuId) : undefined;
          if (tu !== undefined && !tu.mainThread) {
            isSubagent = true;
            break;
          }
          const name = typeof rec.tool_name === 'string' ? rec.tool_name : '';
          if (name) calls.push({ name, input: rec.tool_input });
        }
        if (!isSubagent && calls.length > 0) {
          const hit = this.searchStreak.record(calls);
          if (hit) {
            response = {
              hookSpecificOutput: {
                hookEventName: 'PostToolBatch',
                additionalContext: searchStreakReminder(hit.rounds, hit.calls),
              },
            };
          }
        }
      }
    } catch { /* 出错就不介入 */ }
    try {
      this.writeLine({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    } catch { /* 进程已退出 */ }
  }

  private runningCommands(): string[] {
    return Array.from(this.taskDetails, ([id, t]) => {
      const time = new Date(t.started);
      const hhmm = `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
      return `task_id ${id}, "${t.description || t.type}", started ${hhmm}${t.output ? `, output ${t.output}` : ''}`;
    });
  }

  compactTasks(): string[] {
    return [...this.runningCommands(), ...compactDelegates(this.delegateJobs ?? this.localJobs)];
  }

  /** SessionStart(compact) 补回委派、后台命令、工具限制、计划交接要求与纪要。 */
  buildCompactNote(opts?: { includeState?: boolean }): string | null {
    const parts: string[] = [];
    const note = this.mcp ? (this.delegateJobs ?? this.localJobs)?.compactNote() : null;
    if (note) parts.push(note);
    const commands = this.runningCommands().map(line => `- running: ${line}`);
    for (const [id, t] of this.finishedDuringCompact ?? []) {
      commands.push(`- finished during compaction: task_id ${id}, status ${t.status}${t.output ? `, output ${t.output}` : ''}`);
    }
    if (commands.length) parts.push([
      'Background commands after context compaction (host state, not a user message):',
      ...commands,
      'Running commands notify you when they finish; do not poll or start them again.',
    ].join('\n'));
    if (opts?.includeState !== false && this._startSnapshot) {
      const stNote = stateNote(this.currentAnnounced(), this._wireTools);
      if (stNote) parts.push(stNote);
    }
    if ((this.applied.permissionMode ?? 'auto') === 'plan') parts.push(HANDOFF_BLOCK);
    if (this.decisionStore) {
      const decNote = renderDecisions(this.decisionStore.list(this.sessionId), this.decisionStore.archivePath(this.sessionId));
      if (decNote) parts.push(decNote);
    }
    return parts.length ? parts.join('\n\n') : null;
  }

  /**
   * 压缩后（SessionStart compact）：把在跑的委派与未读结果、当前工具/子代理限制、计划模式交接要求、纪要作为 additionalContext 补给模型。
   */
  private onCompactHook(requestId: string): void {
    let response: Json = {};
    try {
      const text = this.buildCompactNote();
      this.finishedDuringCompact = undefined;
      if (text) response = { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } };
    } catch { /* 出错就不介入 */ }
    try {
      this.writeLine({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    } catch { /* 进程已退出 */ }
  }

  /** request_compaction：记下 focus，轮末执行 /compact；每个压缩周期首次调用时返回压缩前清单 */
  private handleRequestCompaction(args: Record<string, unknown>, meta: { toolUseId?: string }) {
    const tu = meta.toolUseId ? this.toolUses.get(meta.toolUseId) : undefined;
    if (tu && !tu.mainThread) {
      return {
        content: [{ type: 'text', text: 'request_compaction can only be called from the main conversation, not from a subagent.' }],
        isError: true,
      };
    }
    const focus = typeof args?.focus === 'string' ? cleanCompactFocus(args.focus) : '';
    this.resumedAfterCompact = false;
    this.turnCompactRequested = true;
    this.turnCompacted = false;
    this.finishedDuringCompact ??= new Map();
    if (this.compression) {
      this.checklistIssued = true;
      return { content: [{ type: 'text', text: this.compression.request(focus) }] };
    }
    this.advisor?.request(focus);
    if (!this.checklistIssued) {
      this.checklistIssued = true;
      const items = this.decisionStore ? this.decisionStore.list(this.sessionId) : [];
      return {
        content: [{ type: 'text', text: `${precompactChecklist(items, this.compactTasks())}\n\n完成后以一行状态结束本轮。` }],
      };
    }
    return {
      content: [{ type: 'text', text: 'Compaction scheduled. End your turn now with a one-line status.' }],
    };
  }

  /**
   * PreCompact(auto) hook：CLI 每次请求模型前都会重新判断自动压缩，所以在 autoAt + 18k 之前一直拦，
   * 给模型留出执行清单的步数；清单每周期只经 pendingNote 下发一次。超过放行线，或连续拦截但用量没有前进时，就放行。
   */
  private onPreCompactHook(requestId: string): void {
    let response: Json = {};
    try {
      if (this.advisor) {
        const autoAt = this.advisor.currentLimits()?.autoAt;
        const used = this.advisor.used;
        let block = false;
        if (autoAt == null) {
          block = !this.preCompactBlocked;
        } else if (used < autoAt + PRECOMPACT_OVERFLOW_MARGIN) {
          if (!this.preCompactBlocked) {
            block = true;
          } else if (used > this.preCompactBlockUsed) {
            // 模型已经继续生成内容，给它一个新的清单执行机会。
            this.preCompactBlockUsed = used;
            block = true;
          }
        }
        if (block) {
          if (!this.preCompactBlocked) {
            this.preCompactBlocked = true;
            this.preCompactBlockUsed = used;
            this.checklistIssued = true;
            const items = this.decisionStore ? this.decisionStore.list(this.sessionId) : [];
            const note = `${this.compression?.checklist() ?? precompactChecklist(items, this.compactTasks())}

上下文已到压缩线，先执行清单，然后立刻调用 request_compaction 并结束本轮。`;
            this.preCompactNote = note;
            this.addPendingNote(note);
          }
          response = { decision: 'block', reason: 'host will compact after checklist' };
        }
      }
    } catch { /* 出错就放行 */ }
    try {
      this.writeLine({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
      if (response.decision !== 'block') this.compression?.nativeStart?.();
    } catch { /* 进程已退出 */ }
  }

  /** cosyee MCP 的 JSON-RPC 请求：交给 CosyeeMcp 处理，结果以 control_response 写回 */
  private onMcpMessage(id: string, message: Json): void {
    this.mcp!.handle(message).then(
      (mcp_response) => {
        try {
          this.writeLine({ type: 'control_response', response: { subtype: 'success', request_id: id, response: { mcp_response } } });
        } catch { /* 进程已退出 */ }
      },
      (e) => {
        try {
          this.writeLine({ type: 'control_response', response: { subtype: 'error', request_id: id, error: e instanceof Error ? e.message : String(e) } });
        } catch { /* 进程已退出 */ }
      },
    );
  }

  private onCanUseTool(id: string, req: Json): void {
    const input: Json = req.input && typeof req.input === 'object' ? req.input : {};
    const toolUseId = typeof req.tool_use_id === 'string' ? req.tool_use_id : undefined;
    let prompt: PendingPrompt | null = null;
    if (req.tool_name === 'AskUserQuestion' && Array.isArray(input.questions)) {
      const questions = sanitizeQuestions(input.questions);
      if (questions.length > 0) prompt = { kind: 'question', id, toolUseId, questions, at: this.now() };
    } else if (req.tool_name === 'ExitPlanMode') {
      const planSeconds = this.promptCountdown?.().planSeconds ?? DEFAULT_PROMPT_COUNTDOWN.planSeconds;
      const countdown =
        planSeconds > 0
          ? this.startPromptCountdown(id, planSeconds, () => this.planExpire(id))
          : null;
      prompt = {
        kind: 'plan',
        id,
        toolUseId,
        plan: typeof input.plan === 'string' ? input.plan : '',
        planFilePath: typeof input.planFilePath === 'string' ? input.planFilePath : undefined,
        at: this.now(),
        ...(countdown ? countdown : {}),
      };
    } else if (req.tool_name === 'EnterPlanMode' && (this.applied.permissionMode ?? 'auto') !== 'plan') {
      this.respondPrompt(id, { behavior: 'allow', updatedInput: input });
      this.enterPlanMode();
      return;
    }
    if (!prompt) {
      // 其余工具（含 plan 模式下写计划文件）自动放行
      this.respondPrompt(id, { behavior: 'allow', updatedInput: input });
      return;
    }
    this.promptInputs.set(id, input);
    this.prompts = [...this.prompts, prompt];
    this.promptStore?.upsertPrompt(this.sessionId, {
      id,
      kind: prompt.kind,
      ...(toolUseId ? { toolUseId } : {}),
      input: { ...input },
      createdAt: prompt.at,
    });
    this.notifyPrompts();
    this.syncPhase();
  }

  /**
   * 回应一个待处理的请求。没有这个 id 或回应类型与请求不符返回 false。
   * approve：放行 ExitPlanMode 并把会话切到 auto（bypassPermissions）。
   */
  reply(id: string, reply: PromptReply): boolean {
    const p = this.prompts.find((x) => x.id === id);
    if (!p || !reply || typeof reply !== 'object') return false;
    if (p.kind === 'intent') {
      if (reply.kind === 'intentConfirm') {
        return this.resolveIntent(id, { outcome: 'confirmed' });
      }
      if (reply.kind === 'intentCorrect' && typeof reply.text === 'string') {
        return this.resolveIntent(id, { outcome: 'corrected', text: reply.text });
      }
      return false;
    }
    const orig = this.promptInputs.get(id) ?? {};
    let response: Json;
    let switchToAuto = false;
    if (p.kind === 'question' && reply.kind === 'answer') {
      const a = reply.answers;
      if (!a || typeof a !== 'object' || Array.isArray(a) || !Object.values(a).every((v) => typeof v === 'string')) return false;
      response = { behavior: 'allow', updatedInput: { ...orig, answers: { ...a } } };
    } else if (p.kind === 'question' && reply.kind === 'skip') {
      response = { behavior: 'deny', message: 'The user chose not to answer these questions. Continue with your best judgment.' };
    } else if (p.kind === 'plan' && reply.kind === 'approve') {
      response = { behavior: 'allow', updatedInput: orig };
      switchToAuto = true;
    } else if (p.kind === 'plan' && reply.kind === 'revise') {
      const fb = typeof reply.feedback === 'string' ? reply.feedback.trim() : '';
      // 意见框和主输入框一样能带文件 / 图片（`@"路径"`），但拒绝消息里 CLI 不会展开它们：提示模型自己读
      const files = fb.includes('@"') ? '\n\nFiles referenced as @"path" (including pasted images) were attached by the user; read them with the Read tool.' : '';
      response = {
        behavior: 'deny',
        message: fb
          ? `The user did not approve the plan. Their feedback:\n${fb}${files}`
          : 'The user did not approve the plan. Revise the plan, or ask the user what to change.',
      };
    } else {
      return false;
    }
    this.dropPrompt(id);
    this.respondPrompt(id, response);
    if (switchToAuto) {
      // 批准后 CLI 自己落到 default 模式，再切到 bypassPermissions（= auto）
      this.applied.permissionMode = 'auto';
      this.handoffNoted = false;
      this.addPendingNote(PLAN_APPROVED_NOTE);
      this.chain = this.chain
        .then(async () => {
          if (!this.alive) return;
          this.modeRequests++;
          try {
            await this.control.request('set_permission_mode', { mode: 'bypassPermissions' });
          } finally {
            this.modeRequests--;
          }
        })
        .catch((e) => console.warn(`[runner ${this.sessionId.slice(0, 8)}] 切换权限模式失败:`, e instanceof Error ? e.message : e));
    }
    return true;
  }

  // ───────────── 中断 ─────────────

  private cancelOpenPrompts(): void {
    this.cancelAllIntents();
    for (const p of this.prompts) {
      if (p.kind !== 'intent') this.respondPrompt(p.id, { behavior: 'deny', message: 'The user interrupted.' });
    }
    this.clearPrompts();
  }

  interrupt(accepted?: (owner: object, turn: number) => void): void {
    if (!this.alive || (this._status !== 'running' && this._status !== 'starting')) return;
    this.interrupting = true;
    this.turnInterrupted = true;
    this.turnCompactRequested = false;
    this.turnCompactPipeline = false;
    this.checklistIssued = false;
    this.preCompactBlocked = false;
    this.preCompactBlockUsed = 0;
    if (this.compression) this.compression.cancel();
    else this.advisor?.cancelRequest();
    this.evolve?.monitor.cancelOpen({ sessionId: this.sessionId, scope: 'main' });
    // 卡在等用户回应的工具先拒掉，CLI 才能顺利走中断流程
    this.cancelOpenPrompts();
    const seq = this.turnSeq;
    this.control
      .request('interrupt')
      .then(() => {
        accepted?.(this, seq);
        // result 之后的等待期没有"本轮"可结束，直接收尾
        if (this.turnSeq === seq && this.limbo) this.finishTurn();
      })
      .catch(() => {});
    // 交接只请求停止生成，等真实的 result / 进程退出，不启用强杀计时器。
    if (this._drainReason === 'handoff') return;
    if (this.killTimer) clearTimeout(this.killTimer);
    this.killTimer = setTimeout(() => {
      this.killTimer = null;
      // 5 秒后本轮仍没结束：杀进程树。会话可用 --resume 继续
      if (this.turnSeq === seq && this.interrupting && this.proc) this.kill();
    }, this.timings.interruptKillMs);
  }

  /**
   * 撤回一条还没开始的排队消息（cancel_async_message）。ok = CLI 回 cancelled===true；
   * 此时 text 为我们记录的原文（前端填回输入框）。重复撤回 / 已开始执行 / 不存在都是 ok:false。
   */
  async cancelQueued(id: string): Promise<{ ok: boolean; text?: string }> {
    const item = this.queue.find((q) => q.id === id);
    if (item?.held) {
      this.queueStore?.remove(this.sessionId, id);
      this.dropQueued(id);
      return { ok: true, text: item.text };
    }
    await this.chain; // 保证消息已写进 stdin，撤回请求排在它后面
    const r = await this.request('cancel_async_message', { message_uuid: id });
    if (r.cancelled !== true) return { ok: false };
    this.queueStore?.remove(this.sessionId, id);
    // CLI 在 control_response 之前已发 cancelled 帧，通常这里已移出；没有 lifecycle 能力的旧 CLI 靠这一步
    this.dropQueued(id);
    return { ok: true, text: item?.text };
  }

  /**
   * 立即发送一条排队消息：中断当前这一轮并马上执行它（interrupt {send_now, message_uuid}）。
   * 被中断那一轮的 result 是 error_during_execution + terminal_reason aborted_tools，属用户主动行为，
   * 照常转发给前端（前端按 terminal_reason 显示“已中断”）。此时目标消息仍在排队列表里，
   * onResult 会据此保持 running（limbo），随后 lifecycle started → init → 回显，下一轮紧接着开始。
   * ok=false（state:'nothing_waiting'）表示它已经不在排队了（已开始或已被撤回）。
   */
  async sendNow(id: string): Promise<{ ok: boolean; state?: string }> {
    if (this.queue.find((q) => q.id === id)?.held) return { ok: false, state: 'held' };
    await this.chain;
    const r = await this.request('interrupt', { send_now: true, message_uuid: id });
    const state = typeof r.send_now === 'string' ? r.send_now : undefined;
    return { ok: state !== 'nothing_waiting', state };
  }

  /**
   * 回退到某条用户消息（rewind_conversation）：它及之后的对话被移出上下文。返回 CLI 的内层响应
   * （rewound / prefillText / error / reason）。执行中带 interrupt_if_running，CLI 先走一遍中断序列
   * （result aborted_tools 等，约比响应早 30ms），这一轮按正常结束处理，不等排队消息续轮。
   * 成功后清空排队列表（回退后排队的消息不再有意义）。
   */
  async rewind(targetId: string): Promise<Json> {
    await this.chain; // 保证此前发的消息已写进 stdin，回退请求排在它们后面
    const running = this._status === 'running' || this._status === 'starting';
    if (running) this.rewinding = true;
    try {
      const r = await this.request('rewind_conversation', {
        target_message_uuid: targetId,
        ...(running ? { interrupt_if_running: true } : {}),
      });
      if (r.rewound === true) {
        this.turnInterrupted = true;
        this.turnCompactRequested = false;
        this.turnCompactPipeline = false;
        if (this.compression) this.compression.cancel('回退');
        else this.advisor?.cancelRequest();
        this.queueStore?.removeWhere(this.sessionId, (m) => m.state !== 'held' || m.heldReason !== 'restart');
        this.stdinQueued.clear();
        this.stdinWritten.clear();
        for (const t of this.pendingWrites.values()) t.cancelled = true;
        this.pendingWrites.clear();
        this.setQueue(this.queue.filter((q) => q.held === 'restart'));
        this.injected.clear();
        // 中断的 result 已经到过、却因为还有排队消息 / 任务在等续轮：回退后不会有续轮了
        if (this.limbo) this.finishTurn();
      }
      return r;
    } finally {
      this.rewinding = false;
    }
  }

  /** 强制结束进程（意图性退出）。 */
  kill(): void {
    this.intentional = true;
    const pid = this.proc?.pid;
    if (pid) killTree(pid);
  }

  /** 同步杀（后端 exit 事件里用）。 */
  killSync(): void {
    this.intentional = true;
    const pid = this.proc?.pid;
    if (pid && !this.closed) killTreeSync(pid);
  }

  /** 优雅关闭：先对挂起的待回应请求写 deny 收尾（保留磁盘记录待重启恢复），再关 stdin，宽限期后强杀。 */
  shutdown(graceMs = 2000): void {
    this.intentional = true;
    this.cancelAllIntents();
    this.clearTimers();
    const proc = this.proc;
    if (!proc || this.closed) {
      this.clearPrompts({ persist: false });
      return;
    }
    if (this.prompts.length > 0) {
      for (const p of this.prompts) {
        if (p.kind !== 'intent') this.respondPrompt(p.id, { behavior: 'deny', message: SHUTDOWN_PROMPT_DENY_MESSAGE });
      }
      this.clearPrompts({ persist: false });
    }
    try {
      proc.stdin!.end();
    } catch { /* ignore */ }
    const pid = proc.pid;
    const t = setTimeout(() => {
      if (pid && !this.closed) killTree(pid);
    }, graceMs);
    t.unref();
  }

  // ───────────── 读取 ─────────────

  private writeLine(obj: Json): void {
    const stdin = this.proc?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) throw new Error('claude 进程的 stdin 已关闭');
    stdin.write(JSON.stringify(obj) + '\n');
  }

  private onLine(line: string): void {
    const msg = parseLine(line);
    if (!msg) return;
    this.handleMessage(msg);
  }

  /** 测试用入口：直接喂入一个已解析的 stdout 消息。 */
  handleMessage(msg: Json): void {
    switch (msg.type) {
      case 'control_response':
        this.control.handleResponse(msg);
        return;
      case 'control_cancel_request':
        // CLI 撤销了一个待回应的请求（如中断）：丢掉对应的 prompt
        if (typeof msg.request_id === 'string') this.dropPrompt(msg.request_id);
        return;
      case 'control_request': {
        // CLI 反向请求。can_use_tool：AskUserQuestion / ExitPlanMode 转成待回应 prompt 交给前端，
        // 其余工具（plan 模式下写计划文件等）一律放行；其它 subtype 回错误避免它一直等
        const id = msg.request_id;
        if (typeof id === 'string' && msg.request?.subtype === 'can_use_tool') {
          this.onCanUseTool(id, msg.request);
        } else if (typeof id === 'string' && msg.request?.subtype === 'mcp_message' && this.mcp && msg.request.server_name === MCP_SERVER) {
          this.onMcpMessage(id, msg.request.message ?? {});
        } else if (typeof id === 'string' && msg.request?.subtype === 'hook_callback' && msg.request.callback_id === GATE_HOOK_ID) {
          this.onGateHook(id, msg.request.input ?? {});
        } else if (typeof id === 'string' && msg.request?.subtype === 'hook_callback' && msg.request.callback_id === PROMPT_HOOK_ID) {
          this.onPromptHook(id);
        } else if (typeof id === 'string' && msg.request?.subtype === 'hook_callback' && msg.request.callback_id === POST_TOOL_HOOK_ID) {
          this.onPostToolHook(id, msg.request.input ?? {});
        } else if (typeof id === 'string' && msg.request?.subtype === 'hook_callback' && msg.request.callback_id === POST_BATCH_HOOK_ID) {
          this.onPostToolBatchHook(id, msg.request.input ?? {});
        } else if (typeof id === 'string' && msg.request?.subtype === 'hook_callback' && msg.request.callback_id === COMPACT_HOOK_ID) {
          this.onCompactHook(id);
        } else if (typeof id === 'string' && msg.request?.subtype === 'hook_callback' && msg.request.callback_id === PRECOMPACT_HOOK_ID) {
          this.onPreCompactHook(id);
        } else if (typeof id === 'string' && msg.request?.subtype === 'hook_callback' && msg.request.callback_id === RTK_HOOK_ID) {
          void this.onRtkHook(id, msg.request.input ?? {});
        } else if (typeof id === 'string') {
          try {
            this.writeLine({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'not supported by host' } });
          } catch { /* ignore */ }
        }
        return;
      }
    }

    // 消息生命周期（排队 / 开始 / 完成 / 取消）：只维护排队列表，不转发
    if (msg.type === 'command_lifecycle') {
      this.onLifecycle(msg);
      if (this.limbo) this.armLimbo();
      return;
    }

    if (this._status === 'starting') this.setStatus('running');

    // 用户消息回显（--replay-user-messages）：不转发；排队消息借此（或 lifecycle started）发 cosyee_user
    if (msg.type === 'user' && msg.isReplay === true) {
      this.onEcho(msg);
      if (this.limbo) this.armLimbo();
      return;
    }

    const isTurnStart =
      (msg.type === 'system' && msg.subtype === 'init') || msg.type === 'stream_event' || msg.type === 'assistant';

    // idle 时收到本轮内容：CLI 在后台子代理完成后自动续轮，视作新一轮（没有 cosyee_user）
    if (this._status === 'idle' && isTurnStart && this.alive) {
      this.beginTurn();
      this.clearIdle();
      this.setStatus('running');
    } else if (this.limbo && isTurnStart) {
      this.limbo = false;
      this.expectNext = false;
      this.lastRateLimit = null;
      this.clearLimbo();
      this.emitWaiting();
    }

    if (msg.type === 'stream_event' && !msg.parent_tool_use_id) {
      if (this._phase === 'tool-boundary' && this.prompts.length === 0 && this.activeToolUses.size === 0) {
        this.setPhase('generating');
      }
    }

    if (msg.type === 'assistant') {
      const addedTool = this.recordToolUses(msg);
      if (!addedTool && !msg.parent_tool_use_id && msg.isReplay !== true && this._phase === 'tool-boundary' && this.prompts.length === 0 && this.activeToolUses.size === 0) {
        this.setPhase('generating');
      }
      if (!msg.parent_tool_use_id && msg.isReplay !== true && this._compactedAt > 0) {
        this._postCompactAssistant = true;
      }
      if (!msg.parent_tool_use_id && msg.message?.usage && typeof msg.message.usage === 'object') {
        if (this.compression) this.compression.assistant(msg.message.usage as Json);
        else this.advisor?.observeAssistant(msg.message.usage as Json);
      }
    } else if (msg.type === 'user') {
      this.recordToolResults(msg);
    }
    if (msg.type === 'system') {
      if (msg.subtype === 'init' && Array.isArray(msg.tools)) {
        this._wireTools = new Set(msg.tools.filter((x): x is string => typeof x === 'string'));
      } else if (msg.subtype === 'compact_boundary' && !msg.parent_tool_use_id) {
        this._compactedAt = this.now();
        this._postCompactAssistant = false;
        this.turnCompacted = true;
        this.resumedAfterCompact = false;
        this.finishedDuringCompact = undefined;
        this.checklistIssued = false;
        this.preCompactBlocked = false;
        this.preCompactBlockUsed = 0;
        this.clearPreCompactNote();
        if (!this.compression) this.advisor?.observeCompact();
      } else if (msg.subtype === 'status' && !msg.parent_tool_use_id) {
        if (msg.status === 'compacting') this.finishedDuringCompact ??= new Map();
        else if (msg.status === null && !msg.compact_result && !this.turnCompactRequested && !this.turnCompactPipeline) {
          this.finishedDuringCompact = undefined;
        }
        this.syncCliMode(msg.permissionMode);
      }
      this.trackTasks(msg);
    }
    if (msg.type === 'rate_limit_event' && msg.rate_limit_info && typeof msg.rate_limit_info === 'object') {
      const info = msg.rate_limit_info as Json;
      this.lastRateLimit = {
        status: typeof info.status === 'string' ? info.status : undefined,
        resetsAt: typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt) ? info.resetsAt : undefined,
      };
    }

    this.pushEvent(msg);

    if (msg.type === 'result') this.onResult(msg);
    else if (this.limbo) this.armLimbo();
  }

  private recordToolUses(msg: Json): boolean {
    const content = msg.message?.content;
    if (!Array.isArray(content)) return false;
    const mainThread = !msg.parent_tool_use_id;
    const monitor = msg.isReplay === true ? undefined : this.evolve?.monitor;
    const startedAt = monitor ? this.now() : 0;
    let addedMainTool = false;
    for (const b of content) {
      if (!b || typeof b !== 'object' || b.type !== 'tool_use' || typeof b.id !== 'string' || !b.id) continue;
      const name = typeof b.name === 'string' ? b.name : '';
      this.toolUses.set(b.id, { name, input: b.input, mainThread });
      if (this.toolUses.size > 500) {
        const first = this.toolUses.keys().next().value;
        if (first !== undefined) this.toolUses.delete(first);
      }
      if (mainThread && msg.isReplay !== true) {
        if (this.turnCompacted && name && !/^(?:mcp__cosyee__)?(?:record_decision|request_compaction)$/.test(name)) {
          this.resumedAfterCompact = true;
        }
        this.activeToolUses.add(b.id);
        addedMainTool = true;
      }
      if (monitor && name && !this.monitoredToolUses.has(b.id)) {
        this.monitoredToolUses.add(b.id);
        if (this.monitoredToolUses.size > 2000) {
          const first = this.monitoredToolUses.keys().next().value;
          if (first !== undefined) this.monitoredToolUses.delete(first);
        }
        monitor.start({
          id: b.id,
          sessionId: this.sessionId,
          scope: 'main',
          backend: 'claude',
          tool: name,
          summary: toolCallSummary(name, b.input),
          startedAt,
        });
      }
    }
    if (addedMainTool) this.syncPhase();
    return addedMainTool;
  }

  private recordToolResults(msg: Json): void {
    const content = msg.message?.content;
    if (!Array.isArray(content)) return;
    const monitor = this.evolve?.monitor;
    const at = monitor ? this.now() : 0;
    let resolvedMainTool = false;
    for (const b of content) {
      if (!b || typeof b !== 'object' || b.type !== 'tool_result' || typeof b.tool_use_id !== 'string' || !b.tool_use_id) continue;
      if (this.activeToolUses.delete(b.tool_use_id)) resolvedMainTool = true;
      const tool = this.toolUses.get(b.tool_use_id);
      if (tool?.name === 'Bash' && typeof b.content === 'string') {
        const output = /Output is being written to: *([^\r\n]{1,4096})(?:\r?\n|$)/.exec(b.content)?.[1]?.trim();
        if (output) {
          tool.output = output;
          for (const t of this.taskDetails.values()) if (t.toolId === b.tool_use_id) t.output = output;
        }
      }
      if (monitor) {
        const isError = b.is_error === true;
        monitor.end(b.tool_use_id, isError ? 'error' : 'ok', isError ? toolResultErrorSummary(b) : undefined, at);
      }
    }
    if (resolvedMainTool && !this.closed) {
      if (this.prompts.length > 0) this.setPhase('waiting-user');
      else if (this.activeToolUses.size > 0) this.syncPhase();
      else this.setPhase('tool-boundary');
    }
  }

  private awaitedTaskCount(): number {
    let n = 0;
    for (const kind of this.tasks.values()) if (kind === 'awaited') n++;
    return n;
  }

  private compactPending(): boolean {
    return (this.turnCompactRequested && !(this.turnCompacted && this.resumedAfterCompact)) ||
      this.turnCompactPipeline || !!this.compactWaiting?.();
  }

  private awaitingTasks(): boolean {
    // 换号排空仍需等到安全点，否则换进程会杀掉命令。
    return this.awaitedTaskCount() > 0 && ((this._draining && this._drainReason === 'account') ||
      !this.compactPending());
  }

  private persistentTaskCount(): number {
    let n = 0;
    for (const kind of this.tasks.values()) if (kind === 'persistent') n++;
    return n;
  }

  /** 默认只返回 limbo 明细；交接检查时额外读取执行中、空闲注入中的状态。 */
  waitingDetail(includeActive = false): WaitingDetail | null {
    if (!this.limbo && !includeActive) return null;
    const src = this.delegateJobs ?? this.localJobs;
    const delegates =
      typeof src?.list === 'function'
        ? src.list().filter((j) => (j.state === 'running' || j.state === 'resuming') && j.background).length
        : src?.hasBackground?.() ? 1 : 0;
    const awaited = this.awaitedTaskCount();
    const queued = this.queue.filter((q) => !q.held).length + this.injected.size + this.idleInjected.size;
    return { delegates, awaited, queued };
  }

  settleWaiting(): void {
    if (this.limbo && this.canFinishLimbo()) this.finishTurn();
  }

  private emitWaiting(): void {
    const w = this.waitingDetail();
    const json = JSON.stringify(w);
    if (json === this.lastWaitingJson) return;
    this.lastWaitingJson = json;
    this.hooks.onWaiting?.(w);
  }

  private canFinishLimbo(): boolean {
    return (
      !this.awaitingTasks() &&
      !this.queue.some((q) => !q.held) &&
      this.injected.size === 0 &&
      !this.awaitingDelegates()
    );
  }

  private maybeFinishLimbo(): void {
    if (!this.limbo || !this.canFinishLimbo()) {
      if (this.limboGraceTimer) {
        clearTimeout(this.limboGraceTimer);
        this.limboGraceTimer = null;
      }
      return;
    }
    if (this.limboGraceTimer) return;
    this.limboGraceTimer = setTimeout(() => {
      this.limboGraceTimer = null;
      if (this.limbo && this.canFinishLimbo()) this.finishTurn();
      // 切换账号排空中：后台任务刚结束，多给 CLI 一点时间续轮处理任务通知，避免切换时把通知丢掉
    }, this._draining && this._drainReason === 'account' ? Math.max(this.timings.limboGraceMs, 5_000) : this.timings.limboGraceMs);
    this.limboGraceTimer.unref();
  }

  private rememberTask(msg: Json): void {
    const id = msg.task_id as string;
    const prev = this.taskDetails.get(id);
    const toolId = typeof msg.tool_use_id === 'string' ? msg.tool_use_id : prev?.toolId;
    const tool = toolId ? this.toolUses.get(toolId) : undefined;
    const input = tool?.input as Json | undefined;
    const command = typeof input?.command === 'string' ? input.command.trim() : '';
    // 没有说明时只取程序名；CLI 自动生成的说明也可能直接采用命令首行。
    const firstLine = command.split(/[\r\n]/, 1)[0] ?? '';
    const description = [input?.description, msg.description, prev?.description]
      .find(s => typeof s === 'string' && s.trim() && (!firstLine || !s.includes(firstLine)));
    const type = typeof msg.task_type === 'string' ? msg.task_type : prev?.type ?? tool?.name ?? 'background task';
    const program = /^([\w.-]{1,120})\s/.exec(command)?.[1];
    this.taskDetails.set(id, {
      type, toolId, output: tool?.output ?? prev?.output,
      started: Number.isFinite(msg.start_time) ? msg.start_time : prev?.started ?? this.now(),
      description: description?.trim().slice(0, 120) || (program ? `${program} …` : undefined),
    });
  }

  private endTask(id: string, status?: unknown, output?: unknown): void {
    this.tasks.delete(id);
    const task = this.taskDetails.get(id) ?? this.finishedDuringCompact?.get(id);
    this.taskDetails.delete(id);
    if (!task || !this.finishedDuringCompact) return;
    // task_updated 通常先到，稍后的 notification 才有输出文件。
    task.status = typeof status === 'string' ? status : task.status ?? 'unknown';
    if (typeof output === 'string') task.output = output;
    this.finishedDuringCompact.set(id, task);
  }

  private trackTasks(msg: Json): void {
    switch (msg.subtype) {
      case 'background_tasks_changed': {
        const next = new Map<string, BackgroundTaskKind>();
        if (Array.isArray(msg.tasks)) {
          for (const t of msg.tasks) {
            if (!t || typeof t.task_id !== 'string') continue;
            // 保留此前通过 task_started + tool_use 判出的分类；没对上时按 task_type 兜底
            this.rememberTask(t);
            const prev = this.tasks.get(t.task_id);
            next.set(t.task_id, prev ?? classifyBackgroundTask({ taskType: typeof t.task_type === 'string' ? t.task_type : undefined }));
          }
        }
        for (const id of this.tasks.keys()) if (!next.has(id)) this.endTask(id);
        this.tasks = next;
        break;
      }
      case 'task_started':
        if (typeof msg.task_id === 'string') {
          const tool = typeof msg.tool_use_id === 'string' ? this.toolUses.get(msg.tool_use_id) : undefined;
          const kind = classifyBackgroundTask({
            taskType: typeof msg.task_type === 'string' ? msg.task_type : undefined,
            toolName: tool?.name,
            toolInput: tool?.input,
          });
          this.rememberTask(msg);
          this.tasks.set(msg.task_id, kind);
        }
        break;
      case 'task_notification':
        if (typeof msg.task_id === 'string') this.endTask(msg.task_id, msg.status, msg.output_file);
        break;
      case 'task_updated': {
        const st = msg.patch?.status;
        if (
          typeof msg.task_id === 'string' &&
          (st === 'completed' || st === 'failed' || st === 'killed' || st === 'cancelled' || st === 'stopped')
        ) {
          this.endTask(msg.task_id, st);
        }
        break;
      }
    }
    this.notifyTasks();
  }

  private notifyTasks(): void {
    const n = this.awaitedTaskCount();
    if (n !== this.lastTaskCount) {
      this.lastTaskCount = n;
      this.hooks.onBackgroundTasks?.(n);
    }
    const p = this.persistentTaskCount();
    if (p !== this.lastPersistentCount) {
      this.lastPersistentCount = p;
      this.hooks.onPersistentTasks?.(p);
    }
    const all = this.tasks.size;
    const droppedToZero = this.lastAllTaskCount > 0 && all === 0;
    this.lastAllTaskCount = all;
    if (droppedToZero) this.hooks.onTasksEmpty?.();
    if (this.limbo) {
      this.emitWaiting();
      this.maybeFinishLimbo();
    }
  }

  private pushEvent(e: unknown): void {
    // 只缓冲回合内的事件：空闲时的零散事件（切权限模式的 system/status、探针进程启动时的输出等）
    // 若进了缓冲，订阅时会被当成「当前回合」replay，前端据此丢掉历史最后一轮
    const inTurn = this._status === 'starting' || this._status === 'running';
    if (inTurn && this.buffer.length < EVENT_BUFFER_MAX) this.buffer.push(e);
    this.hooks.onEvent(e);
  }

  private onResult(msg: Json): void {
    if (this.interrupting || this.rewinding) {
      // 被用户中断 / 回退：用户已接手，按「本轮未出错」收尾（清掉自动重试轮残留的 retrying 记录）
      this.turnInterrupted = true;
      this.pendingStop = null;
      this.pendingTurnOk = true;
      this.finishTurn();
      return;
    }
    const terminal = typeof msg.terminal_reason === 'string' ? msg.terminal_reason : '';
    const aborted = /abort|interrupt/i.test(terminal);
    const subtype = typeof msg.subtype === 'string' ? msg.subtype : '';
    const failed = msg.is_error === true || (subtype !== '' && subtype !== 'success');
    if (aborted) {
      this.turnInterrupted = true;
      this.pendingStop = null;
      this.pendingTurnOk = true;
    } else {
      if (failed) {
        const err0 = Array.isArray(msg.errors) && typeof msg.errors[0] === 'string' ? msg.errors[0] : '';
        const reason = (typeof msg.result === 'string' && msg.result) || err0 || '出错了';
        const classified = classifyStop(reason, this.lastRateLimit);
        const resetsAt =
          classified.kind === 'rate_limit' &&
          typeof this.lastRateLimit?.resetsAt === 'number' &&
          Number.isFinite(this.lastRateLimit.resetsAt) &&
          this.lastRateLimit.resetsAt > 0
            ? this.lastRateLimit.resetsAt
            : undefined;
        this.pendingStop = { kind: classified.kind, reason, ...(resetsAt !== undefined ? { resetsAt } : {}) };
        this.pendingTurnOk = false;
      } else {
        // 成功的 result：丢弃此前 limbo 期间暂存的错误
        this.pendingStop = null;
        this.pendingTurnOk = true;
      }
    }
    // 排空期间不进入 limbo（不开续轮：排队消息、委派通知、后台任务留待重启后投递）
    // 例外：切换账号时还有等结果的后台任务（如后台命令）——照常进 limbo 等它跑完，安全点不能把它杀掉
    if (this._draining && !(this._drainReason === 'account' && this.awaitedTaskCount() > 0)) {
      this.finishTurn();
      return;
    }
    // 排队列表里还有已发给 CLI 但没开始的消息：CLI 会自动为它开下一轮（send_now 中断后、later 都是这样）。
    // held（未写给 CLI）与 steering 并入当前轮（已 started）的不计入。
    const more = this.queue.some((q) => !q.held) || this.injected.size > 0;
    this.expectNext = more;
    // 还有排队的消息 / 等结果类（awaited）后台任务 / 后台委派：保持 running，等 CLI 自动续轮（委派完成通知注入后续轮）；
    // 只剩常驻任务（如开发服务器）时直接收尾回到 idle
    if (more && this.turnCompactPipeline && this.turnCompacted) {
      this.compactSettled();
      this.hooks.onCompactSettled?.();
    }
    if (more && this.turnCompactRequested) {
      const queued = this.queue.filter(q => !q.held).length + this.injected.size;
      console.info(`[compact ${this.sessionId.slice(0, 8)}] 推迟：排队=${queued}`);
    }
    if (more || this.awaitingTasks() || this.awaitingDelegates()) {
      this.limbo = true;
      this.armLimbo();
      this.emitWaiting();
      return;
    }
    // 没有任何等结果类后台任务：CLI 不会再续轮，本轮结束
    this.finishTurn();
  }

  /**
   * 是否在等后台委派：有运行中的后台委派，结束时会注入完成通知让 CLI 续轮，本轮保持进行中、只交付一次。
   * 例外：本轮模型请求过压缩，或本轮是 /compact 命令轮——照常收尾让压缩流程走，压缩后的续接轮再接着等。
   */
  private awaitingDelegates(): boolean {
    if (this.compactPending()) return false;
    return (this.delegateJobs ?? this.localJobs)?.hasBackground() === true;
  }

  /**
   * limbo：result 已到，但还在等续轮。没有任务时短等，有等结果任务时长等，期间任何输出都会重新计时。
   * 只在等后台委派时按短间隔轮询：委派还在跑就继续等（委派自带超时），跑完后通知已注入（injected 非空）或确实没东西可等再收尾。
   */
  private armLimbo(): void {
    if (this.limboTimer) clearTimeout(this.limboTimer);
    this.limboTimer = null;
    const busy = this.awaitedTaskCount() > 0 || this.expectNext || this.injected.size > 0;
    const ms = busy ? this.timings.limboBusyMs : this.timings.limboQuietMs;
    scheduler.observe({
      id: this.limboObservationId,
      owner: `session:${this.sessionId}`,
      title: 'Claude 回合收尾等待',
      group: 'session',
      intervalMs: ms,
      note: '停服和切换账号排空期间仍需等待后台委派及续轮通知',
    });
    this.limboTimer = setTimeout(() => {
      this.limboTimer = null;
      scheduler.unobserve(this.limboObservationId);
      if (!this.limbo) return;
      if (this.awaitingDelegates()) {
        this.emitWaiting();
        this.armLimbo();
        return;
      }
      this.finishTurn();
    }, ms);
  }

  private clearLimbo(): void {
    if (this.limboTimer) {
      clearTimeout(this.limboTimer);
      scheduler.unobserve(this.limboObservationId);
    }
    this.limboTimer = null;
    if (this.limboGraceTimer) clearTimeout(this.limboGraceTimer);
    this.limboGraceTimer = null;
  }

  private finishTurn(): void {
    if (this._status === 'idle') return;
    const stopped = this.pendingStop;
    const turnOk = this.pendingTurnOk;
    const keepTasks = (this.turnCompactRequested || this.turnCompactPipeline || this.compactWaiting?.()) && !this.turnInterrupted;
    if (!keepTasks || this.turnCompacted || !turnOk) this.finishedDuringCompact = undefined;
    const info: TurnEndInfo = {
      ok: !stopped && !this.turnInterrupted && turnOk,
      resumedAfterCompact: this.resumedAfterCompact,
      interrupted: this.turnInterrupted,
      compactedInTurn: this.turnCompacted,
      compactRequestedInTurn: this.turnCompactRequested,
      turnEvents: this.buffer,
      drainStopped: this._drainStoppedInTurn,
    };
    this.resumedAfterCompact = false;
    this.pendingStop = null;
    this.pendingTurnOk = false;
    this.turnCompacted = false;
    this.turnCompactRequested = false;
    this.turnCompactPipeline = false;
    if (this.turnInterrupted) {
      this.checklistIssued = false;
      this.preCompactBlocked = false;
      this.preCompactBlockUsed = 0;
    }
    this.turnInterrupted = false;
    this._drainStoppedInTurn = false;
    this.lastRateLimit = null;
    this.limbo = false;
    this.expectNext = false;
    this.interrupting = false;
    this.injected.clear(); // 收尾后没来得及开始的注入消息，CLI 之后会按空闲开轮处理
    // 只清掉 awaited 任务（例如 limbo 超时 / 中断放弃等待）；常驻任务跨轮保留，仅由结束事件或快照移除
    if (!keepTasks) {
      for (const [id, kind] of this.tasks) if (kind === 'awaited') this.endTask(id);
    }
    this.notifyTasks();
    this.clearLimbo();
    this.emitWaiting();
    if (this.killTimer) clearTimeout(this.killTimer);
    this.killTimer = null;
    this.buffer = [];
    this.activeToolUses.clear();
    this._phase = null;
    this._phaseToolUseId = undefined;
    this.clearPrompts();
    // 本轮已收尾：清理磁盘上残留的 started 条目（兜底不发 completed 帧的旧 CLI）
    this.queueStore?.removeWhere(this.sessionId, (m) => m.state === 'started');
    this.evolve?.monitor.cancelOpen({ sessionId: this.sessionId, scope: 'main' });
    this.setStatus('idle');
    if (this.alive) this.armIdle(this.timings.idleMs);
    this.hooks.onTurnEnd(info);
    // 未接上压缩轮（如排空或发送失败）时，不把旧任务带进下一次压缩。
    if (!this.turnCompactPipeline) this.finishedDuringCompact = undefined;
    if (stopped && this.status === 'idle') this.hooks.onStopped?.(stopped);
    else if (turnOk) this.hooks.onTurnOk?.();
  }

  private setPhase(phase: InflightPhase, toolUseId?: string): void {
    const tid = phase === 'tool-running' && toolUseId ? toolUseId : undefined;
    if (this._phase === phase && this._phaseToolUseId === tid) return;
    this._phase = phase;
    this._phaseToolUseId = tid;
    this.hooks.onPhase?.(phase, tid);
    if (phase !== 'tool-running') this.stopAtHandoffBoundary();
  }

  private syncPhase(): void {
    if (this.closed) return;
    if (this.prompts.length > 0) {
      this.setPhase('waiting-user');
      return;
    }
    if (this.activeToolUses.size > 0) {
      let lastId: string | undefined;
      for (const id of this.activeToolUses) lastId = id;
      this.setPhase('tool-running', lastId);
      return;
    }
    if (this._phase !== 'tool-boundary') {
      this.setPhase('generating');
    }
  }

  private setStatus(s: RunStatus, error?: string): void {
    if (this._status === s && !error) return;
    this._status = s;
    this.hooks.onStatus(s, error);
    if (s === 'running') this.stopAtHandoffBoundary();
  }

  // ───────────── 空闲回收 ─────────────

  private armIdle(ms: number): void {
    this.clearIdle();
    this.idleJob = scheduler.upsertKeyed({
      id: 'session.claude.idle-reclaim',
      owner: `session:${this.sessionId}`,
      title: 'Claude 会话空闲回收',
      group: 'session',
      lane: 'memory',
      cost: 'low',
      schedule: { kind: 'delay', delayMs: Math.max(1, ms) },
      run: () => {
        this.clearIdle();
        if (this._status !== 'idle' || !this.proc) return;
        // 压缩后可能暂时空闲，仍要保留接收后台命令和委派通知的进程。
        if (this.awaitedTaskCount() > 0 || (this.delegateJobs ?? this.localJobs)?.hasBackground()) {
          this.armIdle(ms);
          return;
        }
        this.intentional = true;
        try {
          this.proc.stdin!.end();
        } catch { /* ignore */ }
        const pid = this.proc.pid;
        const t = setTimeout(() => {
          if (pid && !this.closed) killTree(pid);
        }, 5000);
        t.unref();
      },
    }, `${this.sessionId}:${this.idleJobKey}`);
  }

  private clearIdle(): void {
    if (this.idleJob) scheduler.unregister(this.idleJob);
    this.idleJob = null;
  }

  private clearTimers(): void {
    this.clearIdle();
    this.clearLimbo();
    this.clearAllPromptCountdowns();
    if (this.killTimer) clearTimeout(this.killTimer);
    this.killTimer = null;
  }

  // ───────────── 退出 ─────────────

  private onClose(code: number | null, why?: string): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.finishClose(code, why);
    } finally {
      this.hooks.onExit();
    }
  }

  private finishClose(code: number | null, why?: string): void {
    this.mcp?.abortAll();
    for (const release of this.releaseDelegateHolds) release();
    this.releaseDelegateHolds = [];
    this.delegateHoldKey = '';
    for (const line of this.splitter.flush()) this.onLine(line);
    this.evolve?.monitor.cancelOpen({ sessionId: this.sessionId, scope: 'main' });
    this.control.rejectAll('claude 进程已退出');
    this.setQueue([]); // 进程没了，排队的消息也没了
    this.injected.clear();
    this.idleInjected.clear();
    this.tasks.clear();
    this.taskDetails.clear();
    this.finishedDuringCompact = undefined;
    this.toolUses.clear();
    this.activeToolUses.clear();
    this._phase = null;
    this._phaseToolUseId = undefined;
    this.limbo = false;
    this.expectNext = false;
    this.notifyTasks();
    this.emitWaiting();
    this.cancelAllIntents();
    this.clearPrompts({ persist: false }); // 进程退出只清内存，保留磁盘记录供重启后恢复
    this.clearTimers();
    this.proc = null;
    removePrivateSettings(this.settingsFile);
    this.settingsFile = null;

    const wasTurn = this._status === 'running' || this._status === 'starting';
    const failed = !!why || (code !== null && code !== 0);
    // 错误 result 之后在 limbo 里等后台任务时进程没了：仍按那次错误登记（额度错误比退出原因更准确）
    const pendingStop = this.pendingStop;
    const resultOk = this.pendingTurnOk && !pendingStop;
    this.pendingStop = null;
    this.pendingTurnOk = false;
    this.lastRateLimit = null;

    const turnInfo: TurnEndInfo = {
      ok: resultOk,
      resumedAfterCompact: this.resumedAfterCompact,
      interrupted: this.turnInterrupted || this.intentional,
      compactedInTurn: this.turnCompacted,
      compactRequestedInTurn: this.turnCompactRequested,
      turnEvents: this.buffer,
      drainStopped: this._drainStoppedInTurn,
    };
    this.resumedAfterCompact = false;
    this.turnCompacted = false;
    this.turnCompactRequested = false;
    this.turnCompactPipeline = false;
    if (this.turnInterrupted) this.checklistIssued = false;
    this.turnInterrupted = false;
    this._drainStoppedInTurn = false;
    this.stdinQueued.clear();
    this.stdinWritten.clear();
    for (const t of this.pendingWrites.values()) t.cancelled = true;
    this.pendingWrites.clear();
    this.reclaimedFromStdin.clear();

    if (this.intentional) {
      // 空闲回收 / 中断超时被杀 / 关闭：对前端表现为"空闲、可用 --resume 续聊"，不报 exited
      this.buffer = [];
      if (wasTurn) {
        this.setStatus('idle');
        this.hooks.onTurnEnd(turnInfo);
      }
    } else {
      const tail = this.stderrTail.trim();
      const error = failed ? `${why ?? `claude 退出码 ${code}`}${tail ? `\n${tail}` : ''}` : undefined;
      this.buffer = [];
      this.setStatus('exited', error);
      if (wasTurn) this.hooks.onTurnEnd(turnInfo);
      // 只在一轮进行中退出时登记：空闲时退出不能往已正常结束的会话里发「继续」
      if (pendingStop) {
        this.hooks.onStopped?.(pendingStop);
      } else if (resultOk) {
        this.hooks.onTurnOk?.();
      } else if (error && wasTurn) {
        const classified = classifyStop(error, null, Date.now(), { processExit: true });
        this.hooks.onStopped?.({ kind: classified.kind, reason: error });
      }
    }
  }
}
