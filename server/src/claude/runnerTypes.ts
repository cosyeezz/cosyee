// 主会话与引擎之间共用的类型和少量纯函数。
import type { SetupIssue } from '@cosyee/shared';
import {
  type AccountFamily,
  type AppliedSettings,
  type Decision,
  type DelegateAccountGroup,
  type DelegateBackendId,
  type PendingPrompt,
  type PermissionMode,
  type PromptCountdownSettings,
  type QueueItem,
  type RunStatus,
  type SessionConfig,
  type StopKind,
  type SubagentAccountOption,
  type SubagentConfig,
  type WaitingDetail,
} from '@cosyee/shared';
import type { InflightPhase } from '../state.js';
import { vaultTools } from '../vault/mcp.js';
import { type SessionSendResult } from '../collab/sessionMsg.js';
import type { EvolveService } from '../evolve/service.js';
import { currentEvolveWrapper } from '../evolve/skill.js';
import { DelegateJobs } from '../delegate/jobs.js';
import { execIssueText } from '../delegate/texts.js';
import type { CavemanLevel } from '../toolkit/caveman.js';
import type { DelegateBackend } from '../delegate/backend.js';
import type { CompactAdvisor } from './compactAdvisor.js';
import { type Announced } from './notices.js';
import { type DecisionStore } from './decisionStore.js';
import { type PromptStore } from './promptStore.js';
import type { QueueStore } from './queueStore.js';

 // eslint-disable-line @typescript-eslint/no-explicit-any

export interface RunnerStopInfo {
  kind: StopKind;
  reason: string;
  /** 额度重置时间（epoch 秒，来自本轮 rate_limit_event，仅 rate_limit 且存在时有） */
  resetsAt?: number;
  /** 账号还缺的配置 */
  setup?: SetupIssue;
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
// 第三方兼容服务的模型名可能带 / : @ +（provider/model、model:tag），一并放过；仍然排除空白与引号
const MODEL_RE = /^[A-Za-z0-9._:/@+[\]-]{1,120}$/;

export function validateConfig(c: SessionConfig): void {
  if (!c || typeof c.model !== 'string' || !MODEL_RE.test(c.model)) throw new Error('model 不合法');
  if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(c.effort)) throw new Error('effort 不合法');
  if (c.permissionMode !== undefined && c.permissionMode !== 'auto' && c.permissionMode !== 'plan') throw new Error('permissionMode 不合法');
}

/** 在工具边界停止当前轮的原因。 */
export type DrainReason = 'account' | 'restart' | 'handoff';

/** 主会话提示词尾部的「问题上报」段：开启自我优化且上报脚本已生成时才有，否则空串 */
export function reportPrompt(enabled: boolean): string {
  const cli = enabled ? currentEvolveWrapper() : null;
  return cli ? execIssueText('main', cli) : '';
}
