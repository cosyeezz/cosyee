import { proxyPending, waitProxyReady } from '../proxy/runtime.js';
import { EngineFault } from '../engine/contract.js';
import type { MainBinding } from '../engine/host/localTypes.js';
import { decide } from '../session/coordinator/occupancy.js';
import { nextCompactWork, type CompactionRecord } from '../session/coordinator/compaction.js';
import { createEntries } from '../session/coordinator/entries.js';
import { createCoordinator } from '../session/coordinator/index.js';
import { ACCOUNT_UNAVAILABLE, SwitchAccount, type SwitchPorts, type AccountSwitchEvent, type SwitchAccountResult } from '../session/coordinator/switchAccount.js';
export type { AccountSwitchEvent, SwitchAccountResult } from '../session/coordinator/switchAccount.js';
import type { DualApplication } from '../engine/host/application.js';
import { buildDirectHandoff } from '../session/coordinator/directHandoff.js';
import type { V2MainEngine } from '../engine/host/mainEngine.js';
import { isDeepStrictEqual } from 'node:util';
import { ApplicationPriority } from '../engine/host/applicationPriority.js';
import { configuredSources, localHome } from '../capabilities/local.js';
import type { CapabilityService } from '../capabilities/service.js';
import {
  activeOverlapBases,
  BUILTIN_MANUAL_SKILLS,
  configuredSkillMode,
  isForcedOffSkill,
  isUnusableSkill,
  OFFICIAL_BROWSER_SKILL,
  resolveSkillMode,
  UNUSABLE_BUNDLED_SKILLS,
  UNUSABLE_CLOUD_SKILL_NAMES,
} from '../capabilities/skillMode.js';
import type { ConfigureResult, EngineSessionInfo, SharedSkillSelection, SkillPolicyView } from '@cosyee/shared';
import { Handoff, type ActiveHandoff, type HandoffOptions, type HandoffPorts } from '../session/coordinator/handoff.js';
import { isMainEngineId, isUnfinishedDelegate, setupIssueOf, type SetupIssue } from '@cosyee/shared';
import { readSkillEffectiveFiles } from '../evolve/skillOpt.js';
import { SKILL_DIR_BY_NAME, listUserSkills } from '../evolve/targets.js';
import { skillDescription as effectiveDescription } from '../evolve/structure.js';
import type { VisibleSkills } from '../evolve/triggerEval.js';
// 会话进程管理 + WebSocket 订阅分发。一个会话一个 Runner；订阅者按会话分组。
import { randomUUID } from 'node:crypto';
import { beginSpan, cancelRequest, turnObserver } from '../observability/host.js';
import fs from 'node:fs';
import path from 'node:path';
import { encodeCwdCandidates } from '../engine/shared/pathIds.js';
import type { ManagerGate } from '../hub/managerOwner.js';
import { createOwnerPort, type OwnerGrant } from '../hub/owner.js';
import type { TaskStore } from '../hub/contract.js';
import {
  DEFAULT_DELEGATE_MAX_RUNS,
  DELEGATE_ACCOUNT_GROUPS,
  DELEGATE_BACKEND_IDS,
  backendForGroup,
  isDelegateAccountGroup,
  isDelegateBackendId,
  familyForBackend,
  makeSubagentAccountPatch,
  isAccountFamily,
  MAIN_ENGINE_IDS,
  defaultMainEffort,
  hasAccountCatalog,
  isMainEffort,
  type AccountFamily,
  type DelegateAccountGroup,
  type DelegateBackendId,
  type DelegateModelList,
  type DelegateNotification,
  type SubagentAccountOption,
  type SubagentAccountView,
  type SubagentAgentPromptResponse,
  type SubagentConfig,
  type SubagentState,
  type ToolProfile,
  type ToolProfileApply,
  type ToolProfilePatch,
  clampEffort,
  effortsFor,
  isSafeEffortValue,
  BUILTIN_SKILLS,
  compareSkills,
  isCosyeeSkill,
  isLockedTool,
  isHostBlockedTool,
  canonicalCosyeeToolName,
  filterDisabledToolsForEngine,
} from '@cosyee/shared';
import { VaultCardStore } from '../vault/cards.js';
import { abortSessionSecretWaiters } from '../vault/mcp.js';
import type { VaultService } from '../vault/index.js';
import { BrowserCardStore } from '../browser/cards.js';
import { canonicalModel } from '@cosyee/shared';
import type { AppliedSettings, ClientMsg, Decision, DecisionArchiveVersion, HandoffChoice, HandoffPref, CliModel, ContextUsage, CosyeeUserEvent, DrainStateView, Effort, LedgerAccountKind, LedgerBackend, ModelEffortMeta, PeerOrigin, PendingPrompt, PromptCountdownSettings, PromptReply, QueueMode, ReplySource, ServerMsg, SessionConfig, SkillDetail, SkillMode, SkillSaveResult, StopInfo, VideoJobView, WaitingDetail } from '@cosyee/shared';
import { readApiConfig, type ApiConfig } from '../accounts/api-config.js';
import { DEFAULT_ID } from '../accounts/index.js';
import { AccountSwitchLog, type AccountSwitchLogEntry } from '../accounts/switchLog.js';
import { ClaudeSessionCollector } from '../ledger/collect/claudeSession.js';
import { captureClaudeGeneration } from '../ledger/collect/claudeSnapshots.js';
import { DESC_MAX, skillBase, toContextUsage } from '../context.js';
import type { EvolveService } from '../evolve/service.js';
import { TranscriptToolLoadCache } from '../toolLoad.js';
import { listAllAgents, listAllAgentsAsync, toSubagentTypeInfo } from '../delegate/agents.js';
import type { DelegateBackend } from '../delegate/backend.js';
import { DelegateJobs } from '../delegate/jobs.js';
import { TASK_RE } from '../delegate/format.js';
import type { DelegateCtx } from '../delegate/jobTypes.js';
import { DELEGATE_TOOL_NAMES } from '../delegate/mcp.js';
import { delegateQuota } from '../delegate/quota.js';
import { accountCandidates, fallbackRoute, groupLabel, nextChainGroup, resolveRoute, routeDefaults, routeFallbacks, routeStatus, type RouteDeps } from '../delegate/routes.js';
import type { DelegateIndexEntry, DelegateRecorder, PersistedJob } from '../delegate/record.js';
import { baseClaudeHome, builtinResourceRoot, claudeJsonPath, cosyeeHome, isExistingDir, normalizeDir, pathKey } from '../paths.js';
import { isSafeId, isSessionUuid, sessionEntry } from '../engine/shared/pathIds.js';
import { BROWSER_CALLER_ENV, registerBrowserCaller, releaseBrowserCallerId, sessionCallerOf, unregisterBrowserCaller } from '../browser/caller.js';
import type { SessionSendResult } from '../collab/sessionMsg.js';
import type { Pins } from '../pins.js';
import { sanitizeReplySources } from '../replies.js';
import type { Sessions } from '../session/index.js';
import { SessionChanges } from '../session/changes.js';
import { stopMessage } from '../engine/consumers/turn.js';
import type { IncomingMessage, TranscriptWrites } from '../session/types.js';
import { type DiskSkill, listDiskAgentDescriptions, listDiskSkills, readSkillContent, removeDiskSkill, skillDescription } from '../skillsDisk.js';
import { readSkillDetail as readSkillDetailFromDisk, saveSkillDetail, type ReadSkillDetailOptions } from '../skillDetail.js';
import { type MentionedSkill, appendSkills } from '../engine/shared/skillMention.js';
import { parsePackSkill, readPackSkill } from '../pack/subSkill.js';
import { EventNameIndex, stripAdded, stripEventImages } from '../engine/shared/history.js';
import type { DotState, InflightPhase } from '../state.js';
import { isCompactTarget, type StopStore } from '../stops.js';
import type { CompactTarget, QuotaCompactSnapshot, StopResetAction } from '@cosyee/shared';
import { ToolProfiles } from '../toolProfiles.js';
import { AGENT_NAME_RE, HttpError, type StateStore, TOOL_NAME_RE, parseSubagents } from '../workspaces.js';
import { type AlignAccount, alignSessionConfig, modelAvailable } from './accountAlign.js';
import { AutoTitle, titleSeedText, type AutoTitleDeps } from './autotitle.js';
import { CompressionHost } from './compressionHost.js';
import { CompactAdvisor, type CompactLimits } from './compactAdvisor.js';
import { DEFAULT_PROMPT_COUNTDOWN, IDLE_COMPACT_DEFAULT, sanitizeIdleCompact, type IdleCompactSettings } from '@cosyee/shared';
import { type Announced } from './notices.js';
import { sanitizeQuestions } from '../engine/shared/questionReply.js';
import { createDecisionHost, type DecisionHost } from '../engine/host/decisions.js';
import type { ToolResults } from '../toolResults/index.js';
import { renderNotes } from '../notes/index.js';
import { DecisionStore } from './decisionStore.js';
import { type PersistedPrompt, PromptStore, toPendingPrompt } from './promptStore.js';
import { TranslationStore } from '../translate/store.js';
import { buildToolCatalog, staticEngineTools, staticSessionTools } from '../engine/kit/catalog.js';
import { presentHostTools, presentSessionPolicy } from '../engine/tools/presentation.js';
import { PiModelManagementError } from '../accounts/pi-status.js';
import { effortAllowedForEngine, findEngineConfigModel, pickPiEffort, validateEngineConfig, type EngineConfigModel } from '../engine/validate.js';
import type { SessionEngineBinding, SessionStore } from '../session/store.js';
import { isAcpEngine, mainCaps, type AcpEngineId, type EngineCaps, type EngineModel, type EngineId } from '../engine/types.js';
import type { ForkIntent } from '../engine/runtime/operations.js';
import {
  type RunnerStopInfo,
  type RunnerTimings,
  type TurnEndInfo,
  type RunnerInit,
} from './runnerTypes.js';
import type { PromptSegment } from '@cosyee/shared';
import { composeMainPrompt } from '../systemPrompt/runtime.js';
import { eventText } from '../promptEngineering/catalog.js';
import { appDelegateContext } from '../engine/host/appToolsDelegate.js';
import type { CavemanLevel } from '../toolkit/caveman.js';

interface QuotaCompactRuntime {
  held?: StopInfo;
  snapshot: QuotaCompactSnapshot;
  restored?: boolean;
  cancelled?: string;
  failure?: string;
  settle?: (error?: string) => void;
}

type EngineModelInfo = Omit<EngineModel, 'defaultEffort'> & ModelEffortMeta;
type EngineListEntry = { id: string; name: string; caps: Omit<EngineCaps, 'models'>; models: EngineModelInfo[] };

function canonicalPiEffort(effort: string): string {
  return effort === 'off' ? 'none' : effort;
}

/** Pi 模型输出统一把 off 写成 none，保留声明顺序，不补假档位 */
function normalizePiModels(models: readonly EngineModelInfo[]): EngineModelInfo[] {
  return models.map((m) => {
    const out: EngineModelInfo = { ...m };
    if (Array.isArray(m.efforts)) {
      const seen = new Set<string>();
      const efforts: string[] = [];
      for (const raw of m.efforts) {
        const value = canonicalPiEffort(raw);
        if (seen.has(value)) continue;
        seen.add(value);
        efforts.push(value);
      }
      out.efforts = efforts;
    }
    if (typeof m.defaultEffort === 'string') out.defaultEffort = canonicalPiEffort(m.defaultEffort);
    if (Array.isArray(m.unsupportedEfforts)) {
      out.unsupportedEfforts = [...new Set(m.unsupportedEfforts.map(canonicalPiEffort))];
    }
    if (m.effortDescriptions) {
      const descriptions: Record<string, string> = {};
      for (const [key, value] of Object.entries(m.effortDescriptions)) descriptions[canonicalPiEffort(key)] = value;
      out.effortDescriptions = descriptions;
    }
    return out;
  });
}

/** 一个 WebSocket 连接的抽象，便于测试。 */
export interface Client {
  /** Set by the authenticated local WS upgrade only, never deserialized from a message. */
  trustedUserInput?: boolean;
  send(msg: ServerMsg): void;
  /** 可选：广播 / 多端推送时直接发已序列化好的 JSON 字符串，避免每个客户端重复 JSON.stringify */
  sendRaw?(raw: string): void;
  /** 可选：底层连接待发送字节数；超过阈值时丢弃消息并断开慢连接 */
  bufferedAmount?(): number;
  close?(code?: number, reason?: string): void;
}

const MAX_CLIENT_BUFFERED_BYTES = 16 * 1024 * 1024;

/** 事件里是否还有 tool_result 图片块（用于判断普通的非 MCP 裁剪与 forceAll 裁剪结果是否不同） */
function hasToolResultImages(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const ev = e as { type?: unknown; message?: { content?: unknown } };
  if (ev.type !== 'user' || !Array.isArray(ev.message?.content)) return false;
  for (const c of ev.message.content as unknown[]) {
    const b = c as { type?: unknown; content?: unknown } | null;
    if (!b || b.type !== 'tool_result' || !Array.isArray(b.content)) continue;
    for (const x of b.content as unknown[]) {
      const img = x as { type?: unknown; source?: unknown } | null;
      if (img?.type === 'image' && img.source) return true;
    }
  }
  return false;
}

type AccountKey = import('../accounts/database.js').AccountKey;
type AccountUseLease = import('../accounts/account-purge.js').AccountUseLease;
type ScheduledAccount = { accountId: string; bound: string | null; generation?: number };

export interface ManagerOptions {
  contextHandoff?: (id: string) => boolean;
  dual: DualApplication;
  capabilities?: CapabilityService;
  claudeGeneration?: (accountId: string) => number | undefined;
  useAccount?: (key: AccountKey) => AccountUseLease | null;
  browserCardDir?: string;
  dots: DotState;
  sessions: Sessions;
  transcriptWrites?: TranscriptWrites;
  /** 持久化状态存储（用于彻底清理会话记录与启动对账）；不传则只清理内存与各子存储（旧测试） */
  store?: StateStore;
  /** 置顶：会话开始 / 停止执行时自动置顶、顺延到期时间；不传则不做自动置顶（旧测试） */
  pins?: Pins;
  /** 会话因错误停止的记录与自动重试存储；不传则关闭该功能（旧测试） */
  stops?: StopStore;
  deferRecover?: boolean;
  /** 自动重试轮询间隔（毫秒），测试可设为 0 禁用。 */
  retryPollMs?: number;
  /** 当前时间函数（测试可注入），默认 Date.now */
  now?: () => number;
  timings?: Partial<RunnerTimings>;
  claudePath?: string;
  /** skill 状态的存取（全局，Cosyee 自己保存）；不传则不下发 skillOverrides（旧测试） */
  skills?: SkillStore;
  /** 已停用的内置工具名单的存取（全局）；不传则不下发 permissions.deny（旧测试） */
  tools?: ToolStore;
  /** 自动压缩窗口的存取（全局，null = 不覆盖）；不传则不下发（旧测试） */
  compactWindow?: CompactWindowStore;
  /** 闲置预压缩设置的存取（全局）；不传则按默认值、不持久化 */
  idleCompact?: IdleCompactStore;
  /** 子代理配置（类型与各后端默认模型 / 强度）的存取（全局）；不传则使用默认配置（旧测试） */
  subagents?: SubagentStore;
  /** 工具 / 子代理设置的版本化快照存储；不传则由 tools / subagents 在内存中自动构造一份（旧测试） */
  toolProfiles?: ToolProfiles;
  /** 多账号：会话用哪个账号启动；不传则沿用当前账号（旧测试） */
  accounts?: SessionAccounts;
  /** 会话绑定、配置与来源关系的唯一读写存储 */
  sessionStore: SessionStore;
  /** 换账号对齐模型配置用的数据：账号记忆配置 / 全局默认 / 已缓存的 CLI 模型表；不传则只用内置规则（旧测试） */
  accountModels?: AccountModelSources;
  /** 回复关系（回复消息 id → 被回复原文列表）的记录；不传则不记录（旧测试） */
  replies?: ReplyStore;
  /** 委派执行过程的落盘；不传则不记（旧测试） */
  delegateRecord?: DelegateRecorder;
  isHubProtected?(sessionId: string): boolean;
  /** 委派后端集合（claude / agy / codex / remote）；不传则由 runner 用默认单例（旧测试） */
  delegateBackends?: Partial<Record<DelegateBackendId | 'remote', DelegateBackend>>;
  /** 查询会话标题（跨机协同委派给远端机器时填 origin.title） */
  delegateTitleOf?: (sessionId: string) => string;
  /** 查询跨机信箱里是否有未出结果的发起方任务（A 重启恢复用） */
  getPendingRemoteTask?: (conversationId: string) => { peer: string; sessionId: string | null } | null;
  /** 委派路线的候选账号（Claude 账号列表 + Antigravity 账号列表）；manager 只返回其中现在能用的。不传 = 没有可选账号（旧测试） */
  delegateAccounts?: () => SubagentAccountOption[];
  /** 仅供公共委派状态和增量使用，候选与运行环境均来自内存。 */
  subagentStateAccounts?: () => {
    accounts: SubagentAccountOption[];
    unavailableReason: (backend: SubagentAccountOption['backend']) => string | undefined;
  };
  /** 只在读取代理定义时查询当前有效的 Claude 用户目录。 */
  subagentConfigDir?: () => string | null;
  /** 公开路线只查内存中已知的账号模型，不刷新目录。 */
  subagentCachedModels?: (backend: SubagentAccountOption['backend'], accountId: string) => DelegateModelList | null;
  /** 各账号类型的默认委派账号 id（来自 state.json delegateDefaultAccounts） */
  delegateDefaultAccounts?: () => Partial<Record<DelegateAccountGroup, string>>;
  /** 查询单个账号的委派同时运行上限（来自 state.json accountMaxRuns） */
  accountMaxRuns?: (family: AccountFamily, id: string) => number;
  /** Cosyee 生成的 Claude 插件目录（内置浏览器的 skill），每次启动时读取；返回 null 不带（旧测试） */
  pluginDir?: () => string | null;
  /** 能力目录只读查询复用服务选定的根，不触发插件渲染。 */
  builtinRoot?: string;
  /** 是否处于源码模式（仅源码模式下启用内置 skill 自我优化） */
  sourceMode?: boolean;
  /** 注入给 claude 子进程的额外环境变量（如 2FA agent 接口地址与令牌） */
  extraEnv?: () => Record<string, string>;
  /** 工具包 RTK 可执行文件（已安装且开启时），主会话 Bash 用它改写命令 */
  rtkBin?: () => string | null;
  /** 工具包「回复精简」规则文本（开启时返回对应档位的提示词，关闭时返回空串） */
  cavemanLevel?: () => CavemanLevel | null;
  /** Kiro 账号每轮结束回调（账本用，内部节流查余额，不阻塞） */
  onKiroTurnEnd?: (accountId: string) => void;
  /** 查询 Codex 账号计费类型（账本用；不传默认 'subscription'） */
  codexAccountKind?: (accountId: string) => LedgerAccountKind;
  /** 查询 Pi 账号计费类型（账本用；不传默认 'api'） */
  piAccountKind?: (accountId: string) => LedgerAccountKind;
  /** 运行监控与问题清单服务（可选，供后续埋点使用） */
  evolve?: EvolveService;
  /** 重启自动续接时为指定会话追加的额外文案片段（如待投递的用户消息、编译重启结果），默认为空 */
  resumeExtras?: ResumeExtrasProvider;
  engineAccount?: (engine: Exclude<EngineId, 'claude'>, account?: string) => { id: string; dir: string | null } | null;
  engineLoggedIn?: (engine: Exclude<EngineId, 'claude'>, account: string) => boolean;
  agyModels?: (account?: string, refresh?: boolean) => Promise<EngineModelInfo[]>;
  codexModels?: ManagerOptions['agyModels'];
  /** 同步读取指定 Codex 账号最新缓存模型能力（优先 CodexPool，不触发 RPC）；主会话解析档位复用 */
  piModels?: (account?: string, refresh?: boolean) => Promise<EngineModelInfo[]>;
  /** CodeBuddy、DeepSeek Harness、Kiro CLI 的模型 */
  acpModels?: (engine: AcpEngineId, account: string, refresh?: boolean) => Promise<EngineModelInfo[]>;
  /** 非 Claude 引擎的账号 / 全局默认选择（server 接到 state.engineConfigs） */
  engineDefaults?: (engine: Exclude<EngineId, 'claude'>, account?: string) => SessionConfig | null;
  /** 主会话待回应请求与待送达提示持久化存储；不传时若 dots.stateDir 可用则自动创建 */
  prompts?: PromptStore;
  /** 主会话纪要持久化存储；不传时若 dots.stateDir 可用则自动创建 */
  decisions?: DecisionStore;
  /** 意图确认卡的倒计时设置（创建确认卡时读取） */
  promptCountdown?: () => PromptCountdownSettings;
  /** 截短的工具结果全文，永久删除会话时一并删 */
  toolResults?: Pick<ToolResults, 'deleteSession'>;
  /** 选中翻译的译文存储（永久删除会话时删 sidecar）；不传时若 dots.stateDir 可用则自动创建 */
  translations?: Pick<TranslationStore, 'delete'>;
  /** 宿主辅助模型自动标题（未传时默认不启用） */
  autoTitle?: Pick<AutoTitleDeps, 'generateTitle'> & { isEnabled?: () => boolean };
  /** 会话级账号切换状态通知回调 */
  onAccountSwitch?: (ev: AccountSwitchEvent) => void;
  /** 账号切换事件日志存储；不传时若 dots.stateDir 可用则自动创建 */
  switchLog?: AccountSwitchLog;
  /** rate_limit 时根据额度缓存推荐其它剩余最多的可用账号（无可用返回 null） */
  suggestAccount?: (exclude: string, engine: EngineId, model: string | undefined, update?: (pick: StopInfo['suggest'] | null) => void) => StopInfo['suggest'] | null | Promise<StopInfo['suggest'] | null>;
  /**
   * 新会话首条消息发出后记下它的选择（账号 + 对齐后的模型 / 强度）：写该账号的模型记忆、全局默认模型、上次新会话账号。
   * 由 server 接到 StateStore.rememberModelChoice / setLastDraftAccount（与 /api/defaults、draft-account 共用同一批方法）。
   */
  onNewSessionStart?: (account: string, config: SessionConfig) => void;
  /** 会话间消息新建会话时用的默认配置（不传 = 内置 sonnet / medium） */
  sessionDefaults?: () => SessionConfig | null;
  /** 会话间消息新建会话后通知外层（如把新目录加入工作空间列表、刷新侧栏） */
  onSessionCreated?: (sessionId: string, cwd: string) => void;
  /** 取某账号的交接设置记忆（到点自动交接时取新会话设置；没有返回 null） */
  handoffPrefOf?: (account: string) => HandoffPref | null;
  /** 用户发起交接时记下本次设置（key = 原会话交接前的账号），由 server 接到 StateStore.setHandoffPref */
  onHandoffStarted?: (fromAccount: string, pref: HandoffPref) => void;
}

/** 进行中的单会话账号切换摘要 */
export interface PendingAccountSwitch {
  to: string;
  since: number;
}

/** 重启自动续接的额外文案提供方：返回要追加到续接消息末尾的段落列表 */
export type ResumeExtrasProvider = (sessionId: string) => string[];

/** 目标引擎或其账号在本机不可用，需要重新选择，不属于信箱传输故障。 */
class EngineUnavailableError extends Error {}

export interface ReplyStore {
  record(sessionId: string, msgId: string, sources: ReplySource[]): void;
}

export interface PeerTurnStartParams {
  sessionId: string;
  cwd: string;
  config: SessionConfig;
  text: string;
  msgId: string;
  peer: PeerOrigin;
  isNew: boolean;
}

export type PeerTurnEvent =
  | { kind: 'start'; msgId: string }
  | { kind: 'event'; event: unknown }
  | { kind: 'end'; info?: TurnEndInfo };

export type PeerTurnListener = (sessionId: string, ev: PeerTurnEvent) => void;

export interface AccountModelSources {
  /** state.json accountConfigs[账号]：该账号上次使用的模型 / 强度 */
  remembered?(accountId: string): SessionConfig | null;
  /** 全局默认配置 */
  defaults?(): SessionConfig | null;
  /** 该账号已缓存的 CLI 模型表（同步读，没有返回 null） */
  cliModels?(accountId: string): CliModel[] | null;
  loadCliModels?(accountId: string, refresh: boolean): Promise<CliModel[]>;
  persisted?(engine: EngineId, accountId: string): EngineModelInfo[] | undefined;
}

export interface SessionAccounts {
  guestAccount?(id: string): { api: boolean } | undefined;
  guestModels?(id: string): ApiConfig['models'];
  /** dir 为 null 也可能是客体账号，先查位置。 */
  resolve(sessionId: string): { id: string; dir: string | null };
  /** 仅本地分支可在未绑定且无可用账号时返回 null。 */
  resolveForFork?(sessionId: string): { id: string; dir: string | null } | null;
  resolveApi?(accountId: string, dir: string | null): ApiConfig | null;
  sessionAccountState?(sessionId: string): { id: string; missing: boolean };
  /** 当前活跃主代理账号的配置目录（null = 默认账号）；用于无会话上下文的接口（如 GET /api/subagents） */
  activeDir?(): string | null;
  /** 该账号还没有 claude 进程、即将启动第一个时调用（回写子代理刷新后的凭据、补共享链接、同步 MCP 配置） */
  prepare(accountId: string): void;
  /** 每次启动该账号的主代理进程前，把子代理空间较新的凭据同步回主空间（失败静默不阻断） */
  syncFromSubagent?(accountId: string): void;
  /** 是否 API 账号（含 Kiro；账本用，可选） */
  isApi?(accountId: string): boolean;
  /** 是否 Kiro 账号（账本用，可选） */
  isKiro?(accountId: string): boolean;
  /** 校验目标账号是否存在、目录在、已登录 */
  validateTarget?(accountId: string): { ok: true; dir: string | null } | { ok: false; code: 400 | 404 | 410; error: string };
  /** 会话的原绑定，账号移除后仍保留 */
  boundAccount?(sessionId: string): string | null;
  directoryReady?(sessionId: string): Promise<void> | undefined;
  /** 当前全局默认账号 id（新会话默认账号） */
  activeId?(): string;
  /** 设置新会话默认账号：不停任何进程、不整页刷新；账号不可用时抛错 */
  setDefaultAccount?(accountId: string): void;
  /** 某账号的 claude 进程数归零时调用（补做被推迟的 MCP 同步） */
  onProcessesIdle?(accountId: string): void;
}

export interface CompactWindowStore {
  get(): number | null;
  set(window: number | null): void;
}

export interface IdleCompactStore {
  get(): IdleCompactSettings;
  set(s: IdleCompactSettings): void;
}

export interface SubagentStore {
  get(): SubagentConfig;
  set(config: SubagentConfig): void;
}

export interface ToolStore {
  /** 当前已停用的工具名 */
  get(): string[];
  /** 整体替换（调用方保证名字已校验、去重） */
  set(names: string[]): void;
  /** 最近一次 init 报告的内置工具名（落盘；探测进程收不到 init 时用它） */
  known?(): string[];
  setKnown?(names: string[]): void;
  /** 最近一次从会话记录观测到的懒加载工具名（落盘；新会话 / 已停用工具兜底用） */
  knownDeferred?(): string[];
  setKnownDeferred?(names: string[]): void;
  /** 已关闭的智能体名（全局）；以 Agent(名字) 并入 permissions.deny */
  agents?(): string[];
  setAgents?(names: string[]): void;
}

export interface SkillStore {
  get(): Record<string, SkillMode>;
  set(name: string, mode: SkillMode): void;
  /** 一次设置多个（只落盘一次） */
  setMany(modes: Record<string, SkillMode>): void;
  /** 删掉某个 skill 的已存状态（skill 被移除后不再留条目） */
  remove(name: string): void;
  /** 见过的外部 skill 基线；undefined = 尚未建立。不实现时不启用「新 skill 默认手动」 */
  seen?(): readonly string[] | undefined;
  /** 把名字并入基线（首次建立基线时使用） */
  addSeen?(names: string[]): void;
}

/** MCP 服务器还在连接（pending）时，隔多久再采一次上下文、最多几次 */
/** skill 映射的稳定签名（键排序后序列化），用于判断是否需要补发 */
const legacySkillMode = (v: SkillPolicyView): SkillMode =>
  v.mode === 'resident' ? 'on' : v.mode === 'disabled' ? 'off' : 'user-invocable-only';
const skillModesSig = (map: Record<string, SkillMode>): string =>
  JSON.stringify(Object.keys(map).sort().map((k) => [k, map[k]]));
const MCP_PENDING_RETRY_MS = 3000;
const MCP_PENDING_RETRIES = 5;

const TITLE_MAX_INPUT = 500;
/** 回合进行中，上下文用量的最小刷新间隔（毫秒）；节流 + 单飞，避免每条消息都打一次 get_context_usage */
const CONTEXT_LIVE_MS = 3000;
/** delegate.send 的消息长度上限 */
const DELEGATE_SEND_MAX = 100_000;
/** 临时账号不能因引擎缺失结束事件而一直占用会话。 */
const QUOTA_COMPACT_TIMEOUT_MS = 10 * 60_000;

/** 仅将重启前的普通问答转换为续接消息。 */
export function formatStalePromptReply(
  persisted: PersistedPrompt,
  reply: PromptReply,
): { text: string } | null {
  if (persisted.kind === 'question' && reply.kind === 'answer') {
    const rawQuestions = Array.isArray(persisted.input.questions) ? persisted.input.questions : [];
    const questions = sanitizeQuestions(rawQuestions);
    const lines: string[] = [];
    const used = new Set<string>();
    for (const q of questions) {
      if (Object.prototype.hasOwnProperty.call(reply.answers, q.question)) {
        const ans = reply.answers[q.question]!.trim();
        if (ans) lines.push(`- ${q.question}\n  回答：${ans}`);
        used.add(q.question);
      }
    }
    for (const [q, a] of Object.entries(reply.answers)) {
      if (used.has(q)) continue;
      const ans = a.trim();
      if (ans) lines.push(`- ${q}\n  回答：${ans}`);
    }
    const text =
      lines.length > 0
        ? `关于之前的问题，我的回答如下：\n${lines.join('\n')}`
        : '关于之前的问题，请按你的判断继续。';
    return { text };
  }
  if (persisted.kind === 'question' && reply.kind === 'skip') {
    return { text: '跳过之前的问题，请按你的判断继续。' };
  }
  return null;
}

function dirExists(p: string): boolean {
  try {
    return !!p && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** initialize 响应里的描述原文：commands（skill 与斜杠命令）、agents（含内置）与非 Claude 引擎上报的工具清单 */
interface InitDescs {
  commands: [string, string][];
  /** initialize 响应里全部命令名（不含 description 的也保留，供未收到 system/init 时 `/` 菜单兜底） */
  commandNames: string[];
  agents: [string, string][];
  /** 引擎 initInfo 上报的真实可用工具名（非 Claude 引擎按各自名称规则归一化并校验） */
  tools: string[];
}

/** CLI 在 commands 描述末尾追加的来源标记（不在系统提示词里） */
const SOURCE_TAG = /\s+\((?:user|project|plugin|bundled|managed|built-in)\)$/;

function pairs(list: unknown, strip: boolean): [string, string][] {
  const out: [string, string][] = [];
  for (const x of Array.isArray(list) ? list : []) {
    const o = x as { name?: unknown; description?: unknown } | null;
    if (typeof o?.name !== 'string' || typeof o.description !== 'string') continue;
    const d = (strip ? o.description.replace(SOURCE_TAG, '') : o.description).trim();
    if (o.name && d) out.push([o.name, d]);
  }
  return out;
}

function commandNamesOf(list: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const x of Array.isArray(list) ? list : []) {
    const name = typeof x === 'string' ? x : typeof (x as { name?: unknown } | null)?.name === 'string' ? (x as { name: string }).name : '';
    if (name && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

/** 引擎是否支持某个 control request subtype（caps 声明；claude 全部支持；没有 caps 的旧式替身按 claude 处理） */
function canRequest(r: V2MainEngine, subtype: string): boolean {
  const caps = (r as Partial<V2MainEngine>).caps;
  return caps ? caps.controlRequests.includes(subtype) : true;
}

function toolNamesOf(list: unknown, engine?: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const isNonClaude = !!engine && engine !== 'claude';
  for (const x of Array.isArray(list) ? list : []) {
    if (typeof x !== 'string' || !x) continue;
    const name = isNonClaude ? canonicalCosyeeToolName(x) : x;
    if (isNonClaude && isHostBlockedTool(name, engine)) continue;
    if (TOOL_NAME_RE.test(name) && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const x of sa) if (!sb.has(x)) return false;
  return true;
}

/** 取 runner 的 initialize 响应；最多等 3 秒（不拖慢上下文采集），拿不到为 null */
async function initInfoOf(r: V2MainEngine): Promise<InitDescs | null> {
  // 引擎没有 initialize 响应（initInfo 可选成员，新引擎不提供）：返回 null，调用方按「无描述」处理
  if (typeof r.initInfo !== 'function') return null;
  let timer: NodeJS.Timeout | undefined;
  const raw = await Promise.race([
    r.initInfo().catch(() => null),
    new Promise<null>((res) => { timer = setTimeout(() => res(null), 3000); timer.unref?.(); }),
  ]);
  clearTimeout(timer);
  if (!raw) return null;
  return {
    commands: pairs(raw.commands, true),
    commandNames: commandNamesOf(raw.commands),
    agents: pairs(raw.agents, false),
    tools: toolNamesOf(raw.tools, r.engine),
  };
}

function copyAgyConversation(src: string, dst: string, nativeId: string) {
  if (!isSafeId(nativeId)) throw new Error('agy 会话 id 不合法');
  const dir = path.join(dst, 'conversations');
  fs.mkdirSync(dir, { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) {
    const name = nativeId + '.db' + suffix;
    const source = path.join(src, 'conversations', name);
    const dest = path.join(dir, name);
    if (suffix && !fs.existsSync(source)) {
      fs.rmSync(dest, { force: true });
      continue;
    }
    const tmp = dest + '.' + randomUUID();
    fs.copyFileSync(source, tmp, fs.constants.COPYFILE_EXCL);
    fs.renameSync(tmp, dest);
  }
}

export class Manager {
  private runners = new Map<string, V2MainEngine>();
  // 会话可以先解绑或换进程。目录占用跟随原实例，直到它自己的退出回调。
  private readonly runnerUses = new Map<V2MainEngine, AccountUseLease>();
  private clients = new Set<Client>();
  private subs = new Map<string, Set<Client>>();
  /** 带 omitImages 选项的客户端订阅（只记开启的会话；普通订阅无需额外记录） */
  private omitImagesSubs = new WeakMap<Client, Set<string>>();
  /** 单条大消息入队后的临时积压额度（字节）：buffer 回落到基础阈值以下时清除 */
  private bufferAllowance = new WeakMap<Client, number>();
  /** 「会话\0消息」→ 发送它的连接，送达、撤回、拒发或断线后移除，不受订阅切换影响 */
  private sendOrigins = new Map<string, Client>();
  private resolvingSends = new Map<string, Promise<void>>();
  /** 新会话已登记、但还没有消息被引擎接收：会话 → 仍在途的用户消息。全部确定失败时退回草稿 */
  private unstarted = new Map<string, Set<string>>();
  /** 首条消息全部失败后退回草稿且无已落库回合的会话；改绑引擎前仍须复核 */
  private revertedDrafts = new Set<string>();
  /** 随首条消息失败一起作废的实例，它迟到的停止事件不能给草稿排上自动重试 */
  private abandoned = new WeakSet<V2MainEngine>();
  /** 每个会话实时事件的 tool_use id → 工具名（只在发送时裁剪图片，不改 runner 缓冲） */
  private eventNames = new Map<string, EventNameIndex>();
  private settingsCache = new Map<string, AppliedSettings>();
  /** 按会话记录已同步到 configs 的引擎配置序号，防止旧结果覆盖新结果 */
  private configRevisions = new Map<string, { createdAt: number; revision: number }>();
  private contextCache = new Map<string, ContextUsage>();
  private cwdOf = new Map<string, string>();
  private probing = new Map<string, Promise<ContextUsage | null>>();
  /** 回合进行中的上下文刷新节流状态（按会话） */
  private ctxLive = new Map<string, { timer: NodeJS.Timeout | null; last: number; busy: boolean }>();
  private readonly dots: DotState;
  private readonly sessions: Sessions;
  private readonly transcriptWrites: TranscriptWrites;
  private readonly store?: StateStore;
  private readonly pins?: Pins;
  private readonly stops?: StopStore;
  private readonly now: () => number;
  private readonly timings?: Partial<RunnerTimings>;
  private readonly claudePath?: string;
  private readonly skills?: SkillStore;
  private readonly tools?: ToolStore;
  private readonly compactWindow?: CompactWindowStore;
  private readonly idleCompactStore?: IdleCompactStore;
  private idleCompactMem: IdleCompactSettings = { ...IDLE_COMPACT_DEFAULT };
  private readonly subagents?: SubagentStore;
  private readonly profiles: ToolProfiles;
  /** 调用方显式传入了 toolProfiles（区别于旧测试无 store 时自动构造的内存实例） */
  private readonly customProfiles: boolean;
  /** 尚未发过首条消息的新会话草稿集合（含草稿探测进程）；首条消息发出后移出并绑定快照 */
  private drafts = new Set<string>();
  /** 按会话持有的动态压缩顾问（跨进程重建保留） */
  private readonly compression = new CompressionHost(id => {
    this.changed(id);
    this.activeAccountSwitches.get(id)?.wakeCompact?.();
    this.emitQueue(id);
    this.activeHandoffs.get(id)?.wake?.();
  });
  private readonly advisors = new Map<string, CompactAdvisor>();
  private readonly contextHandoff?: ManagerOptions['contextHandoff'];
  /** 按会话记录 CLI 曾报告过的 MCP 工具 token 数（运行中停用后 CLI 不再计，用它补回） */
  private learnedToolTokens = new Map<string, Map<string, number>>();
  /** 按会话持有的上次已向模型通告的工具/子代理状态（跨进程重建保留） */
  private announced = new Map<string, Announced>();
  /** 正在压缩的会话，流程由引擎宿主推进 */
  private readonly compactFlows = this.compression.active;
  private readonly quotaCompacts = new Map<string, QuotaCompactRuntime>();
  private readonly quotaRetryPaused = new Set<string>();
  /** 无 promptStore 时给新 runner 注入的一次性 pendingNote 队列 */
  private pendingInitNotes = new Map<string, string[]>();
  private readonly accounts?: SessionAccounts;
  private readonly sessionStore: SessionStore;
  private readonly accountModels?: AccountModelSources;
  private readonly replies?: ReplyStore;
  private readonly getPendingRemoteTask?: (conversationId: string) => { peer: string; sessionId: string | null } | null;
  private peerTurnListener: PeerTurnListener | null = null;
  private readonly turnEndListeners = new Map<string, Set<(r: { ok: boolean; error?: string; lastText?: string; msgId?: string }) => void>>();
  private peerSessions = new Set<string>();
  /** 普通会话消息发送入口，由 server 装配后注入 */
  private sessionSender: ((fromId: string, args: Record<string, unknown>) => Promise<SessionSendResult>) | null = null;
  private readonly sessionDefaults: () => SessionConfig | null;
  private readonly onSessionCreated?: (sessionId: string, cwd: string) => void;
  private readonly handoffPrefOf?: (account: string) => HandoffPref | null;
  private readonly onHandoffStarted?: (fromAccount: string, pref: HandoffPref) => void;
  /** 交接设置只属于当前请求，随整理轮和信箱投递的结果释放。 */
  readonly handoffs = new Handoff(this.handoffPorts());
  private readonly activeHandoffs = this.handoffs.active;

  private publishHandoff(id: string, active: ActiveHandoff, info: ActiveHandoff['info']) {
    active.info = info;
    this.changed(id, active.cwd);
    this.emit(id, { t: 'handoff', sessionId: id, info });
  }

  private removeHandoff(id: string, active: ActiveHandoff) {
    this.activeHandoffs.delete(id);
    this.changed(id, active.cwd);
  }

  private handoffPorts(): HandoffPorts {
    const host = this;
    return {
      publish: (id, active, info) => this.publishHandoff(id, active, info),
      remove: (id, active) => this.removeHandoff(id, active),
      get coordinator() { return host.coordinator; },
      get sessionStore() { return host.sessionStore; },
      get dual() { return host.dual; },
      get cwdOf() { return host.cwdOf; },
      get runners() { return host.runners; },
      get sessions() { return host.sessions; },
      get shuttingDown() { return host.shuttingDown; },
      get stops() { return host.stops; },
      get shutdownEpoch() { return host.shutdownEpoch; },
      get compactFlows() { return host.compactFlows; },
      get dots() { return host.dots; },
      get handoffPrefOf() { return host.handoffPrefOf; },
      get onHandoffStarted() { return host.onHandoffStarted; },
      sessionAccount: (...params) => this.sessionAccount(...params),
      applyModelToSession: (...params) => this.applyModelToSession(...params),
      emit: (...params) => this.emit(...params),
      changed: (...params) => this.changed(...params),
      trackSessionWork: (...params) => this.trackSessionWork(...params),
      engineIdOf: (...params) => this.engineIdOf(...params),
      checkRunnerAccount: (...params) => this.checkRunnerAccount(...params),
      requireSessionBinding: (...params) => this.requireSessionBinding(...params),
      jobsFor: (...params) => this.jobsFor(...params),
      buildDirectHandoff: async id => {
        const cwd = this.cwdOf.get(id) ?? await this.sessions.findCwd(id);
        if (!cwd) throw new Error('无法定位交接来源目录');
        return buildDirectHandoff({
          id, cwd, sessions: this.sessions, sessionStore: this.sessionStore, store: this.dual.local.store,
          notes: this.handoffNotesText(id), delegates: this.jobsFor(id).delegateStatus(),
        });
      },
      transferDelegates: (source, target) => this.jobsFor(source).transferDelegates(this.jobsFor(target)),
      clearColdPrompts: id => {
        this.promptStore?.clearPrompts(id);
        this.dots.clearInflight(id);
        this.dots.setAttention?.(id, false);
      },
      flushPending: (...params) => this.flushPending(...params),
      validateHandoffChoice: (...params) => this.validateHandoffChoice(...params),
      defaultConfigForAccount: (...params) => this.defaultConfigForAccount(...params),
      decisionsOf: (...params) => this.decisionsOf(...params),
      deliver: async params => {
        const outcome = await this.entries.session(params);
        if (outcome === 'bad_binding') throw new Error(ACCOUNT_UNAVAILABLE);
        return outcome;
      },
      inherit: (from, to, cwd) => this.inheritStageSession(from, to, cwd, true),
      title: (id, cwd, text) => this.autoTitle?.first(id, cwd, titleSeedText(text, true)),
      created: (id, cwd) => this.onSessionCreated?.(id, cwd),
      sendInternal: (...params) => this.sendInternal(...params),
      get accounts() { return !!host.accounts; },
      needsModels: (engine, account) => engine !== 'claude' && this.engineAccount?.(engine, account)?.id === account && this.hasModelLoader(engine),
      loadModels: (account, engine) => this.engineList(account, false, engine),
      modelError: key => this.modelLists.get(key)?.length ? undefined : this.modelBlocks.get(key) ?? '模型不可用',
    };
  }
  /** 回合结束后仍在等后台时的明细（供订阅快照补发） */
  private waitingOf = new Map<string, WaitingDetail>();
  /** 各会话当前运行中的常驻后台任务数（dev server / watch 等） */
  private persistentOf = new Map<string, number>();
  /** 会话最近一次 system/init 的 skills（带插件前缀），另按 cwd 存一份给探测进程（探测进程不发消息，收不到 init） */
  private initSkills = new Map<string, string[]>();
  private initSkillsByCwd = new Map<string, string[]>();
  /** 会话最近一次 system/init 的 slash_commands，同样按 cwd 留一份给探测进程 */
  private initSlash = new Map<string, string[]>();
  private initSlashByCwd = new Map<string, string[]>();
  private engineContext = new Map<string, { used: number; window: number }>();
  /** 会话最近一次 system/init 的内置工具名 */
  private initTools = new Map<string, string[]>();
  /** initTools 对应的 (engine, model) 元数据，防止跨引擎/跨模型串用 */
  private initToolsMeta = new Map<string, { engine: EngineId; model: string }>();
  /** 会话记录增量解析缓存（按文件 size + mtime 缓存工具加载方式与实时权重） */
  private toolLoadCache = new TranscriptToolLoadCache();
  /** MCP pending 重采：按会话的计时器与已重试次数 */
  private mcpRetry = new Map<string, { timer: NodeJS.Timeout | null; n: number }>();
  /** 会话的委派任务表（后台任务）：独立于 claude 进程，进程被空闲回收 / 重启后任务继续 */
  /** 仅供 AssignmentAuthority.current 核对已登记的原表，不能隐式加载。 */
  assignmentJobs(id: string) { return this.delegateJobs.get(id); }
  private assignmentStore?: TaskStore;
  private readonly isHubProtected?: ManagerOptions['isHubProtected'];
  private controlledOwner(id: string) {
    try {
      return !!this.delegateJobs.get(id)?.controlled || !!this.assignmentStore?.bySession(id) || !!this.delegateRecord?.isControlledOwner(id)
        || (this.isHubProtected !== undefined && this.isHubProtected(id) !== false);
    } catch { return true; }
  }
  private delegateJobs = new Map<string, DelegateJobs>();
  /** 正在补发待送达委派通知的会话 id，避免并发重复投递 */
  private flushing = new Map<string, { allowSpawn: boolean; upgrade: boolean }>();
  /** 外部来源共用的宿主能力；构造协调器前不能读取尚未初始化的依赖。 */
  private entryPorts() {
    const host = this;
    return {
      validateId: (id: string) => this.requireId(id), validateMessageId: (id: string) => this.requireMsgId(id),
      send: (...params: Parameters<Manager['sendInternal']>) => this.sendInternal(...params),
      invalidAccount: (id: string, use: ScheduledAccount) => {
        const current = this.acquireAgentAccount('claude', use.accountId, id);
        try {
          if (!current || current.generation !== use.generation || current.bound !== use.bound) return true;
          // 已绑定时占用入口已核对实际账号；未绑定时指定的租约账号不一定是会话默认账号。
          return !current.bound && this.resolveClaudeAccount(id)?.id !== use.accountId;
        } catch { return true; }
        finally { current?.release(); }
      },
      get dual() { return host.dual; },
      ultraNoticeAllowed: (id: string) => {
        const runner = this.runners.get(id);
        if (!runner?.alive || runner.resetPending || this.store?.executionMode(id).effective !== 'ultra') return false;
        const session = this.dual.local.registry.peekLocal(id);
        if (!session?.tools.has('AgentStart') || !session.tools.has('AgentList')) return false;
        const profile = this.profileOf(id);
        const jobs = this.delegateJobs.get(id);
        return !!jobs?.eligibleAgents(appDelegateContext({
          cwd: runner.cwd, account: this.sessionAccount(id) ?? undefined, disabledAgents: () => profile.disabledAgents,
          delegateBackends: this.delegateBackends, delegateAccounts: this.delegateAccounts,
          delegateDefaultAccounts: this.delegateDefaultAccounts, accountMaxRuns: this.accountMaxRuns,
          subagents: () => profile.subagents,
        }, runner.config)).length;
      },
      get purging() { return host.purging; },
      get cwdOf() { return host.cwdOf; },
      get sessions() { return host.sessions; },
      get sessionStore() { return host.sessionStore; },
      get activeHandoffs() { return host.activeHandoffs; },
      get activeAccountSwitches() { return host.activeAccountSwitches; },
      isQuotaCompactActive: this.isQuotaCompactActive.bind(this),
      get coordinator() { return host.coordinator; },
      missingClaudeBinding: this.missingClaudeBinding.bind(this),
      acquireAgentAccount: this.acquireAgentAccount.bind(this),
      sessionConfigOf: this.sessionConfigOf.bind(this),
      resolveConfig: this.resolveConfig.bind(this),
      replayExternal: this.replayExternal.bind(this),
      openWorkspace: (raw?: string) => {
        if (!raw || typeof raw !== 'string' || !path.isAbsolute(raw) || (process.platform === 'win32' && path.parse(raw).root.length < 3)) return;
        const key = pathKey(normalizeDir(raw));
        const cwd = this.store?.state.workspaces.find(w => pathKey(w.path) === key)?.path;
        return cwd && isExistingDir(cwd) ? cwd : undefined;
      },
      canCreateBound: (id: string) => isSessionUuid(id) && !this.purging.has(id) && !sessionEntry(this.store?.state.deleted, id) &&
        !this.cwdOf.has(id) && !this.runners.has(id) && !this.drafts.has(id) && !this.profiles.isBound(id) &&
        !this.sessionStore.hasEngineBinding(id) && !this.sessionStore.boundClaudeAccount(id) && !this.sessionStore.configOf(id) &&
        !this.dual.record(id) && !this.dual.hasOwner(id) && !this.dual.local.mailbox.opening(id) && !this.dual.local.store.hasManagedSession(id),
      boundPiConfig: this.boundPiConfig.bind(this),
      bindPiOpening: (id: string, account: string, config: SessionConfig) => {
        if (!this.engineLoggedIn?.('pi', account) || !this.modelLists.get('pi:' + account)?.some(m => m.id === config.model)) return false;
        this.validateSessionConfig(id, config, true, account);
        const saved = this.sessionStore.binding(id);
        return saved.engine === 'pi' && saved.accountId === account;
      },
      releaseUnacceptedOpening: (id: string, msgId: string, account: string) => {
        const saved = this.sessionStore.binding(id);
        if (saved.engine === 'pi' && saved.accountId === account && !saved.nativeId && !this.cwdOf.has(id) && !this.dual.record(id) &&
            !this.dual.local.mailbox.opening(id) && this.dual.local.mailbox.messageState(id, msgId) === 'absent') this.sessionStore.unbind(id, 'engine');
      },
      get handoffs() { return host.handoffs; },
      defaultFallbackConfig: this.defaultFallbackConfig.bind(this),
      engineIdOf: this.engineIdOf.bind(this),
      applyHandoffTarget: this.applyHandoffTarget.bind(this),
      get useAccount() { return host.useAccount; },
      hasModelLoader: this.hasModelLoader.bind(this),
      validateEngineModels: this.validateEngineModels.bind(this),
      get engineLoggedIn() { return host.engineLoggedIn; },
      engineModelMeta: this.engineModelMeta.bind(this),
      acpEffort: this.acpEffort.bind(this),
      validateSessionConfig: this.validateSessionConfig.bind(this),
      copyNotes: this.copyNotes.bind(this),
      queueInitNote: this.queueInitNote.bind(this),
      handoffNotesText: this.handoffNotesText.bind(this),
      requireSessionBinding: this.requireSessionBinding.bind(this),
      get peerSessions() { return host.peerSessions; },
      recordPeer: this.recordPeer.bind(this),
      get delegateJobs() { return host.delegateJobs; },
      controlledOwner: (id: string) => host.controlledOwner(id),
      get shuttingDown() { return host.shuttingDown; },
      get runners() { return host.runners; },
      checkRunnerAccount: this.checkRunnerAccount.bind(this),
      deliveryAccount: this.deliveryAccount.bind(this),
    };
  }
  readonly entries = createEntries(this.entryPorts());

  /** 正在执行重试发送的会话 id，避免轮询与手动重试并发重复触发 */
  private retrying = new Set<string>();
  private shutdownEpoch = 0;
  private readonly foreground = new ApplicationPriority();
  /** 本会话的 rate_limit 已写进 delegateQuota（下一轮成功时解除） */
  private quotaNoted = new Set<string>();
  private unsubStops: (() => void) | null = null;
  private readonly useAccount: ManagerOptions['useAccount'];
  private resumeExtrasProviders: ResumeExtrasProvider[] = [];
  private readonly engineAccount: ManagerOptions['engineAccount'];
  private readonly engineLoggedIn: ManagerOptions['engineLoggedIn'];
  private readonly agyModels: ManagerOptions['agyModels'];
  private readonly codexModels: ManagerOptions['codexModels'];
  private readonly modelRequests = new Map<string, number>();
  private readonly boundPiLoads = new Map<string, Promise<EngineListEntry[]>>();
  private readonly piModels: ManagerOptions['piModels'];
  private readonly acpModels: ManagerOptions['acpModels'];
  private readonly engineDefaults: ManagerOptions['engineDefaults'];
  private readonly modelLists = new Map<string, EngineModelInfo[]>();
  updateAccountModels(engine: string, account: string, models: EngineModelInfo[]) {
    const key = `${engine}:${account}`;
    this.modelLists.set(key, engine === 'pi' ? normalizePiModels(models) : models);
    this.modelBlocks.delete(key);
  }
  /** 上次取模型时账号缺的配置（没选网络、没登录等），键同 modelLists；取到了或是别的错误就清掉 */
  private readonly modelBlocks = new Map<string, string>();
  private readonly dual: DualApplication;
  readonly capabilities?: CapabilityService;
  private readonly purging = new Set<string>();
  private readonly activePurges = new Set<Promise<void>>();
  private readonly sessionWork = new Map<string, number>();
  /** 主会话待回应请求与待送达提示持久化存储 */
  private readonly promptStore?: PromptStore;
  /** 主会话纪要持久化存储 */
  private readonly decisionStore?: DecisionStore;
  private readonly decisions?: DecisionHost;
  private readonly toolResults?: Pick<ToolResults, 'deleteSession'>;
  private readonly promptCountdown?: () => PromptCountdownSettings;
  private readonly translationStore?: Pick<TranslationStore, 'delete'>;
  private readonly switches = new SwitchAccount(this.switchPorts());
  private readonly activeAccountSwitches = this.switches.active;
  private readonly switchLoading = this.switches.loading;

  private switchPorts(): SwitchPorts {
    const host = this;
    return {
      get coordinator() { return host.coordinator; },
      get accounts() { return host.accounts; },
      get engineLoggedIn() { return host.engineLoggedIn; },
      get engineAccount() { return host.engineAccount; },
      get useAccount() { return host.useAccount; },
      get sessionStore() { return host.sessionStore; },
      get dual() { return host.dual; },
      get runners() { return host.runners; },
      get cwdOf() { return host.cwdOf; },
      get stops() { return host.stops; },
      get dots() { return host.dots; },
      get settingsCache() { return host.settingsCache; },
      get switchLog() { return host.switchLog; },
      get sessions() { return host.sessions; },
      get store() { return host.store; },
      get shuttingDown() { return host.shuttingDown; },
      knownBinding: (...params) => this.knownBinding(...params),
      engineIdOf: (...params) => this.engineIdOf(...params),
      sessionAccount: (...params) => this.sessionAccount(...params),
      sessionConfigOf: (...params) => this.sessionConfigOf(...params),
      validateEngineChoice: (...params) => this.validateEngineChoice(...params),
      applyModelToSession: (...params) => this.applyModelToSession(...params),
      alignConfigToAccount: (...params) => this.alignConfigToAccount(...params),
      now: (...params) => this.now(...params),
      hasPendingPrompt: (...params) => this.hasPendingPrompt(...params),
      awaitRunnerExit: (...params) => this.awaitRunnerExit(...params),
      clearSessionAccountCache: (...params) => this.clearSessionAccountCache(...params),
      createEngine: (...params) => this.createEngine(...params),
      isQuotaCompactActive: (...params) => this.isQuotaCompactActive(...params),
      interruptSession: (...params) => this.interruptSession(...params),
      handoffSession: (...params) => this.handoffSession(...params),
      emitAccountSwitch: (...params) => this.emitAccountSwitch(...params),
      emit: (...params) => this.emit(...params),
      broadcast: (...params) => this.broadcast(...params),
      changed: (...params) => this.changed(...params),
      copyAgyConversation,
      quotaCancelled: id => !!this.quotaCompacts.get(id)?.cancelled,
      wakeHandoff: id => this.activeHandoffs.get(id)?.wake?.(),
    };
  }
  private shuttingDown = false;
  /** permissions.deny 下发串行链：防止并发调用导致 apply_flag_settings 与 contextCache 乱序覆盖 */
  private denyChain: Promise<void> = Promise.resolve();
  /** 没有标题的会话：首条消息被接收后立即让 CLI 生成一个（每轮结束时再兜底重试） */
  private readonly autoTitle?: AutoTitle;

  private readonly delegateRecord: DelegateRecorder | undefined;
  private readonly delegateBackends: Partial<Record<DelegateBackendId | 'remote', DelegateBackend>> | undefined;
  private readonly delegateTitleOf?: (sessionId: string) => string;
  private readonly delegateAccounts?: () => SubagentAccountOption[];
  private readonly subagentStateAccounts?: ManagerOptions['subagentStateAccounts'];
  private readonly subagentConfigDir?: ManagerOptions['subagentConfigDir'];
  private readonly subagentCachedModels?: ManagerOptions['subagentCachedModels'];
  private subagentAccountsStopped = false;
  private lastSubagentAccounts?: SubagentAccountView;
  private accountOptionsRevision = 0;
  private subagentAccountsQueued = false;
  private readonly delegateDefaultAccounts?: () => Partial<Record<DelegateAccountGroup, string>>;
  private readonly accountMaxRuns?: (family: AccountFamily, id: string) => number;
  private readonly pluginDir: (() => string | null) | undefined;
  private readonly builtinRoot: string | undefined;
  private readonly sourceMode: boolean;
  private readonly extraEnv: (() => Record<string, string>) | undefined;
  private readonly rtkBin: (() => string | null) | undefined;
  private readonly cavemanLevel: (() => CavemanLevel | null) | undefined;
  private readonly onKiroTurnEnd: ((accountId: string) => void) | undefined;
  private readonly codexAccountKind: ((accountId: string) => LedgerAccountKind) | undefined;
  private readonly piAccountKind: ((accountId: string) => LedgerAccountKind) | undefined;
  private readonly onAccountSwitch: ((ev: AccountSwitchEvent) => void) | undefined;
  private readonly switchLog: AccountSwitchLog | undefined;
  private readonly suggestAccount: ManagerOptions['suggestAccount'];
  private readonly onNewSessionStart: ((account: string, config: SessionConfig) => void) | undefined;
  /** 空闲进程因账号/配置不符需要重建时，串行等待旧进程真正退出再启动新进程 */
  private readonly replacingRunner = new Map<string, Promise<void>>();
  /** 正在回退或分支的会话 */
  private readonly exclusiveOps = new Map<string, string>();
  readonly evolve: EvolveService | undefined;

  readonly vaultCards?: VaultCardStore;
  private vault?: VaultService;

  attachVault(vault: VaultService) {
    this.vault = vault;
  }

  readonly browserCards?: BrowserCardStore;

  isSessionRunning(id: string): boolean {
    const runner = this.runners.get(id);
    return !!runner?.alive && (runner.status === 'running' || runner.status === 'starting');
  }

  interruptSession(id: string, accepted = cancelRequest?.({ operationId: randomUUID(), turnId: this.runners.get(id)?.turnId })): boolean {
    const cancelled = this.coordinator.recovery.cancel(id);
    const quota = this.quotaCompacts.get(id);
    if (quota) {
      quota.cancelled = '压缩已取消';
      quota.settle?.(quota.cancelled);
      if (quota.snapshot.phase === 'switching-out') {
        const entry = this.activeAccountSwitches.get(id);
        if (entry) {
          entry.cancelled = true;
          this.coordinator.cancelSessionDrain(id, { release: false });
        }
      }
      if (quota.snapshot.phase !== 'compacting') return true;
    } else if (!this.isSessionRunning(id) && !this.runners.get(id)?.compactRetryPending && !this.compactFlows.has(id)) return cancelled;
    abortSessionSecretWaiters(id);
    this.runners.get(id)?.interrupt(accepted);
    return true;
  }

  currentTurnUserId(id: string): string | undefined {
    const first = this.runners.get(id)?.snapshot().events[0] as Partial<CosyeeUserEvent> | undefined;
    return first?.type === 'cosyee_user' ? first.id : undefined;
  }

  private readonly claudeGeneration: ManagerOptions['claudeGeneration'];
  private readonly claudeQuota = new WeakMap<V2MainEngine, { current: () => boolean; noted: boolean }>();

  constructor(opts: ManagerOptions) {
    this.claudeGeneration = opts.claudeGeneration;
    if (opts.browserCardDir) {
      this.vaultCards = new VaultCardStore(opts.browserCardDir, (sessionId, cards) =>
        this.emit(sessionId, { t: 'vault_cards', sessionId, cards }));
      this.browserCards = new BrowserCardStore(opts.browserCardDir, (sessionId, cards) =>
        this.emit(sessionId, { t: 'browser_cards', sessionId, cards }));
    }
    this.dots = opts.dots;
    this.sessions = opts.sessions;
    this.transcriptWrites = opts.transcriptWrites!;
    this.store = opts.store;
    this.useAccount = opts.useAccount;
    this.pins = opts.pins;
    this.stops = opts.stops;
    this.now = opts.now ?? Date.now;
    this.timings = opts.timings;
    this.onKiroTurnEnd = opts.onKiroTurnEnd;
    this.codexAccountKind = opts.codexAccountKind;
    this.piAccountKind = opts.piAccountKind;
    this.onAccountSwitch = opts.onAccountSwitch;
    this.suggestAccount = opts.suggestAccount;
    this.onNewSessionStart = opts.onNewSessionStart;
    this.sessionDefaults = opts.sessionDefaults ?? (() => null);
    this.onSessionCreated = opts.onSessionCreated;
    this.handoffPrefOf = opts.handoffPrefOf;
    this.contextHandoff = opts.contextHandoff;
    this.onHandoffStarted = opts.onHandoffStarted;
    this.evolve = opts.evolve;
    if (opts.resumeExtras) this.resumeExtrasProviders.push(opts.resumeExtras);
    this.claudePath = opts.claudePath;
    this.skills = opts.skills;
    this.tools = opts.tools;
    this.compactWindow = opts.compactWindow;
    this.idleCompactStore = opts.idleCompact;
    this.subagents = opts.subagents;
    this.customProfiles = !!opts.toolProfiles;
    this.profiles =
      opts.toolProfiles ??
      new ToolProfiles(
        ToolProfiles.migrate({
          subagents: this.subagents?.get(),
          disabledTools: this.tools?.get(),
          disabledAgents: this.tools?.agents?.(),
        }),
        () => {},
      );
    this.accounts = opts.accounts;
    this.sessionStore = opts.sessionStore;
    this.accountModels = opts.accountModels;
    this.replies = opts.replies;
    this.getPendingRemoteTask = opts.getPendingRemoteTask;
    this.delegateRecord = opts.delegateRecord;
    this.isHubProtected = opts.isHubProtected;
    this.delegateBackends = opts.delegateBackends;
    this.delegateTitleOf = opts.delegateTitleOf;
    this.delegateAccounts = opts.delegateAccounts;
    this.subagentStateAccounts = opts.subagentStateAccounts;
    this.subagentConfigDir = opts.subagentConfigDir;
    this.subagentCachedModels = opts.subagentCachedModels;
    this.delegateDefaultAccounts = opts.delegateDefaultAccounts;
    this.accountMaxRuns = opts.accountMaxRuns;
    this.pluginDir = opts.pluginDir;
    this.builtinRoot = opts.builtinRoot;
    this.sourceMode = !!opts.sourceMode;
    this.extraEnv = opts.extraEnv;
    this.rtkBin = opts.rtkBin;
    this.cavemanLevel = opts.cavemanLevel;
    this.dual = opts.dual;
    // 在邮箱启动恢复之前对账，不能等到后台委派续接时才清理排队中的已读通知。
    this.delegateRecord?.recoverResultReceipts(this.completeDelegateResult);
    this.coordinator = createCoordinator({
      switches: this.switches, handoffs: this.handoffs,
      config: {
        read: id => this.sessionConfigOf(id),
        history: async id => {
          const cwd = await this.sessions?.findCwd?.(id);
          return cwd ? this.resolveConfig(id, cwd) : null;
        },
        engine: id => this.engineIdOf(id),
        models: (id, engine) => {
          if (hasAccountCatalog(engine)) return;
          const account = this.knownBinding(id)?.accountId;
          return account ? this.modelLists.get(engine + ':' + account) : undefined;
        },
        guard: id => {
          const owner = this.runners.get(id);
          const switching = this.activeAccountSwitches.get(id);
          const account = this.knownBinding(id)?.accountId;
          return () => !this.shuttingDown && !this.purging.has(id) && !sessionEntry(this.store?.state.deleted, id) &&
            this.runners.get(id) === owner && !owner?.exited && this.activeAccountSwitches.get(id) === switching &&
            this.knownBinding(id)?.accountId === account;
        },
        // 换号中的临时句柄不接收用户配置；由换号流程在成功或退回时核对本次选择。
        live: (id, patch, current) => this.activeAccountSwitches.get(id)?.stage === 'switching'
          ? undefined : this.runners.get(id)?.configureLive(patch, current),
        revision: () => ++this.configVersion,
        save: (id, config, revision) => {
          this.switches.notePicked(id, config);
          this.sessionStore.setConfig(id, config);
          const runner = this.runners.get(id);
          if (runner && hasAccountCatalog(runner.engine)) this.dual.refreshToolPermissions(runner);
          this.broadcast({ t: 'session.config', sessionId: id, config, revision, account: runner?.accountId ?? undefined });
        },
        tools: async (id, tools, project) => {
          let field: import('@cosyee/shared').ConfigFieldResult = { effective: 'next-start', enforced: false };
          const cwd = project ?? this.cwdOf.get(id) ?? this.dual.local.store.get(id)?.cwd ?? await this.sessions?.findCwd?.(id);
          const profile = await this.applyToolProfile(tools, 'session', id, cwd ?? undefined, result => { field = result; });
          return { ...field, profile };
        },
      },
      stop: async (id, messageId) => {
        if (messageId === undefined) {
          this.interruptSession(id);
          return 'session';
        }
        if ((await this.dual.local.mailbox.cancel(id, messageId, 'stop')).ok) return 'unqueued';
        const session = this.dual.local.registry.peekLocal(id);
        return session ? stopMessage(session, messageId) : 'unknown';
      },
      send: async ({ sessionId: id, message, fallbackCwd }, context) => {
        const cwd = context?.cwd ?? this.cwdOf.get(id) ?? this.runners.get(id)?.cwd ??
          (fallbackCwd && dirExists(fallbackCwd) ? fallbackCwd : await this.sessions.findCwd(id));
        // 会话间投递只接受目录登记或已核验的新建目录，不在每次受理时再同步访问文件系统。
        if (!cwd || (message.external && context?.external !== 'session' && !dirExists(cwd))) throw new HttpError(404, '会话不存在');
        const config = (context && message.config) ?? await this.resolveConfig(id, cwd);
        return this.submitInternal(id, cwd, message.text, config, {
          ...context, external: context?.external ?? (message.external ? 'notice' : undefined),
          msgId: message.messageId, mode: message.mode, origin: message.origin,
          source: message.source, auto: message.auto, machine: message.machine,
        });
      },
      manual: async (id, _focus, context) => {
        const cwd = context?.cwd ?? this.cwdOf.get(id) ?? this.runners.get(id)?.cwd ?? await this.sessions.findCwd(id);
        if (!cwd) throw new HttpError(404, '会话不存在');
        const config = context?.config ?? this.sessionStore.configOf(id) ?? this.runners.get(id)?.config;
        if (!config) throw new HttpError(409, '缺少原会话配置');
        await this.submitInternal(id, cwd, '/compact', config, context ?? {}, true);
      },
      quota: (id, target, expected = this.stops?.get(id) ?? undefined) => expected
        ? this.executeQuotaCompact(id, expected, target) : Promise.resolve({ ok: false, error: '该会话没有停止记录' }),
      retry: {
        interval: opts.retryPollMs, epoch: () => this.shutdownEpoch,
        beforeRetry: () => this.foreground.beforeRetry(),
        delegate: (id, foregroundOnly = false) => !!this.peekJobs(id)?.list().some(j =>
          j.state === 'running' && (!foregroundOnly || !j.background)),
        account: id => this.sessionAccount(id), defaultAccount: DEFAULT_ID,
        suggest: (account, id, update) => this.suggestForSession(id, account, update),
        check: (id, runner) => this.checkRunnerAccount(id, runner), align: (id, config) => this.alignedForSend(id, config),
        restored: (id, runtime) => this.quotaCompacts.get(id) === runtime,
        release: id => { if (this.quotaRetryPaused.delete(id)) this.coordinator.syncFlowHolds(id); },
        handoff: (id, stop) => {
          const { choice, from } = this.resetHandoff(id, stop);
          return this.coordinator.run({ type: 'handoff', sessionId: id, choice },
            { by: 'system', reason: 'quota' }, { resetFrom: from, record: false, background: true });
        },
        switch: async (id, stop) => {
          const engine = this.engineIdOf(id);
          const pick = await this.suggestForSession(id, this.sessionAccount(id)?.id ?? stop.account);
          if (!pick) return { ok: false, error: '没有其它可用账号' };
          if (!hasAccountCatalog(engine) && !this.modelLists.get(engine + ':' + pick.account)?.length
              && !this.engineDefaults?.(engine, pick.account)?.model) {
            await this.engineList(pick.account, false, engine);
            if (!this.modelLists.get(engine + ':' + pick.account)?.length) return { ok: false, error: '模型不可用' };
          }
          if ((await this.suggestForSession(id, this.sessionAccount(id)?.id ?? stop.account))?.account !== pick.account || this.engineIdOf(id) !== engine)
            return { ok: false, error: '没有其它可用账号' };
          const { model, effort } = this.defaultConfigForAccount(id, pick.account);
          if (!this.coordinator.retry.canSwitch(id, stop)) return { ok: false, busy: true };
          return this.coordinator.run({ type: 'switch-account', sessionId: id, account: pick.account, model, effort, run: true },
            { by: 'system', reason: 'quota' }, {});
        },
        compact: (id, stop, target) => this.coordinator.run({ type: 'compact', sessionId: id, target },
          { by: 'system', reason: 'quota' }, { expected: stop }),
      },
      recovery: {
        hasRetiredPrompt: id => {
          const { store } = this.dual.local;
          const turn = store.inflightTurnId(id);
          const since = turn ? store.recoveryTurn(id, turn)?.startedAt : store.receipts.blocked(id)[0]?.item.at;
          return this.promptStore?.hasRetiredPrompt(id, since) ?? false;
        },
        dual: this.dual, dots: this.dots, sessions: this.sessions, store: this.store, stops: this.stops,
        sessionStore: this.sessionStore, cwdOf: this.cwdOf, runners: this.runners, retrying: this.retrying,
        dirExists, now: () => this.now(), track: id => this.trackSessionWork(id),
        purging: id => this.purging.has(id), checkNotPurging: id => this.checkNotPurging(id),
        switching: id => this.activeAccountSwitches.has(id),
        prompt: (id, answered) => answered ? this.mergedPromptItems(id).some(p => p.id !== answered) : this.hasPendingPrompt(id),
        matches: (id, target) => this.matchesMailbox(id, target),
        unavailable: id => this.stopUnavailableEngine(id), directoryReady: id => this.accounts?.directoryReady?.(id),
        error: (id, message) => this.emit(id, { t: 'error', message }), queue: id => this.emitQueue(id),
        extras: id => this.collectResumeExtras(id), fallback: id => this.effectiveConfig(id), resolveConfig: (id, cwd) => this.resolveConfig(id, cwd),
        send: (id, cwd, text, config) => this.sendInternal(id, cwd, text, config, { source: 'system', resume: true }),
        acquire: (id, cwd, config) => this.recoveryRunner(id, cwd, config),
        admitCompactWork: (id, recordId, cwd, config) => {
          const { store, mailbox } = this.dual.local;
          const row = store.get(id);
          const record = store.readCompaction(id) as CompactionRecord | undefined;
          const binding = record?.completedBinding;
          const current = this.sessionStore.configOf(id);
          if (!row || row.cwd !== cwd || row.kind !== 'chat' || row.ephemeral || row.requests?.length ||
              !isMainEngineId(row.account.type) || !binding?.nativeId || binding.nativeId !== row.native?.id ||
              binding.engine !== row.account.type || binding.accountId !== row.account.accountId || !config.model ||
              (current && !isDeepStrictEqual(current, config)) || !record || record.id !== recordId || !nextCompactWork(record) ||
              record.work?.delivery?.kind === 'interrupted' || this.stops?.get(id) || this.hasPendingPrompt(id) ||
              mailbox.blocksOrdinary(id) || mailbox.hasOutstanding(id) || mailbox.hasBlockedDelivery(id) || store.hasAnyInflight(id) ||
              !this.matchesMailbox(id, { ...row.account, engine: binding.engine, cwd, isNew: false }) ||
              this.coordinator.admit(id, 'compact').action !== 'allow' || this.dual.hasOwner(id) || this.runners.has(id)) return false;
          validateEngineConfig(binding.engine, config, this.modelLists.get(binding.engine + ':' + binding.accountId));
          // 不在检查与登记之间让出执行权；启动时只认领这条 inject。
          const epoch = store.bindingEpoch(id);
          const runner = this.recoveryRunner(id, cwd, config);
          runner.startCompactRecovery(record, epoch);
          this.compactFlows.add(id);
          this.compression.apply(id, { origin: record.origin, phase: 'compact', startedAt: record.startedAt });
          return true;
        },
        dropWriter: (id, writer) => this.handoffs.dropHandoffTurn(id, writer), undelivered: id => this.coordinator.retry.undelivered(id),
        operations: () => this.recoverOperations(), quota: () => this.recoverQuotaCompacts(),
        poll: () => this.coordinator.retry.start(),
        protectedGhost: id => this.drafts.has(id) || this.protectedGhost(id) || this.missingClaudeBinding(id),
        accountDir: id => this.sessionAccount(id)?.dir ?? null,
        forgetGhost: (id, cwd) => this.forgetSession(id, { ghost: true, cwd }),
      },
      runners: this.runners,
      mailbox: () => this.dual.opened?.mailbox,
      dots: () => this.dots,
      now: () => Date.now(),
      abort: abortSessionSecretWaiters,
      drop: id => this.dropSuspended(id),
      release: id => { if (this.dual.opened) this.coordinator.recovery.releaseRecovery(id); },
      delegateIds: () => this.delegateJobs.keys(),
      drainingChanged: () => {
        for (const dir of this.sessions?.listedDirs ?? []) this.changes.structure(dir);
        this.changes.scope('pins', 'stage');
      },
      flush: id => { if (this.delegateJobs.has(id)) void this.flushPending(id, { allowSpawn: true }); },
      wake: id => {
        if (id) this.activeHandoffs.get(id)?.wake?.();
        else for (const active of this.activeHandoffs.values()) active.wake?.();
      },
      facts: id => ({ prompt: this.dots.hasAttention(id), stop: this.stops?.get(id)?.state }),
      flow: id => {
        const change = this.activeAccountSwitches.get(id);
        return { switching: !!change && !change.committed, internalSwitch: change?.internal,
          handoff: this.activeHandoffs.has(id), coldHandoff: () => !this.coordinator.recovery.recoveryStarted && this.dual.pendingHandoff(id),
          purge: this.purging.has(id), exclusive: this.exclusiveOps.get(id), replacing: this.replacingRunner.get(id),
          unknown: () => {
            const box = this.dual.opened?.mailbox;
            return !!box?.hasBlockedDelivery(id) && (!!this.stops?.get(id)?.undelivered ||
              (!this.runners.get(id)?.alive && box.entries(id).some(item => item.state === 'unknown')));
          },
          quota: this.isQuotaCompactActive(id), paused: this.quotaRetryPaused.has(id), compact: this.compactFlows.has(id),
          nativeCompact: this.compression.snapshot(id)?.phase === 'compact' };
      },
    });
    if (this.dots) this.dots.engineStatus = id => this.runners.get(id)?.reportedStatus;
    this.dual.connectMailbox({
      matches: (id, target) => this.matchesMailbox(id, target),
      create: (id, target, config) => {
        if (!this.matchesMailbox(id, target) || this.runners.has(id)) throw new Error('会话账号、目录或进程已变更');
        const runner = this.createEngine(id, target.cwd, target.isNew,
          this.sessionStore.configOf(id) ?? config ?? this.defaultFallbackConfig(id), false);
        this.runners.set(id, runner);
        return runner;
      },
      onQueueChange: id => {
        this.handoffs.targetAccepted(id);
        this.changed(id);
        this.emitQueue(id);
        this.activeHandoffs.get(id)?.wake?.();
      },
      onQueueEmpty: id => {
        this.coordinator.recovery.externalRecovery.delete(id);
        this.draftQueueEmpty(id);
      },
      deliveryGuard: id => {
        const owner = this.coordinator.retry.delivery(id);
        return { bind: owner.bind, release: owner.release, current: () => this.sendFailureOwner(id, owner.held) !== undefined };
      },
      onDeliveryDeferred: (id, _key, error, cause, current) => {
        this.foreground.end(id);
        if (this.shuttingDown || !error) return;
        const runner = this.runners.get(id);
        if (runner && this.useAccount) {
          try { this.checkRunnerAccount(id, runner); }
          catch { error = ACCOUNT_UNAVAILABLE; }
        }
        const setup = setupIssueOf(cause);
        if (!setup || (current && !current()) || !this.stopForSetup(id, error, setup)) this.emit(id, { t: 'error', message: error });
      },
      onDeliveryUnknown: (id, _key, _error, current) => {
        this.foreground.end(id);
        if (!this.shuttingDown && (!current || current())) this.coordinator.retry.undelivered(id);
      },
    });
    this.capabilities = opts.capabilities;
    this.engineAccount = opts.engineAccount;
    this.engineLoggedIn = opts.engineLoggedIn;
    this.codexModels = opts.codexModels;
    this.agyModels = opts.agyModels;
    this.piModels = opts.piModels;
    this.acpModels = opts.acpModels;
    this.engineDefaults = opts.engineDefaults;
    this.promptStore = opts.prompts ?? (opts.dots?.stateDir ? new PromptStore(opts.dots.stateDir) : undefined);
    this.decisionStore = opts.decisions ?? (opts.dots?.stateDir ? new DecisionStore(opts.dots.stateDir, {
      cwdOf: id => this.cwdOf.get(id) ?? this.runners.get(id)?.cwd ?? this.dual.record(id)?.cwd
        ?? this.dots.getInflight?.(id)?.cwd ?? this.stops?.get(id)?.cwd,
    }) : undefined);
    if (this.decisionStore) this.decisions = createDecisionHost({
      store: this.decisionStore, now: this.now,
      onChange: (sessionId, items, archived) => this.emit(sessionId, { t: 'decisions', sessionId, items, archived }),
    });
    this.promptCountdown = opts.promptCountdown;
    this.toolResults = opts.toolResults;
    this.translationStore = opts.translations ?? (opts.dots?.stateDir ? new TranslationStore(opts.dots.stateDir) : undefined);
    this.switchLog = opts.switchLog ?? (opts.dots?.stateDir ? new AccountSwitchLog(opts.dots.stateDir) : undefined);
    if (this.transcriptWrites?.titles) this.autoTitle = new AutoTitle({
      isEnabled: opts.autoTitle?.isEnabled ?? (() => false),
      store: this.transcriptWrites.titles,
      visible: id => this.sessions.titleVisible(id),
      describe: async (id, name, cwd) => {
        const detail = await this.readSkillDetail(id, name, cwd).catch(() => null);
        return detail?.frontmatter.description;
      },
      generateTitle: opts.autoTitle?.generateTitle ?? (async () => null),
      sync: async (id, cwd, title) => {
        const r = this.runners.get(id);
        if (r?.alive && canRequest(r, 'rename_session')) {
          try {
            await r.request('rename_session', { title, source: 'host', session_id: id });
            return;
          } catch { /* 退回直接写文件 */ }
        }
        await this.transcriptWrites.appendTitle(id, cwd, title);
        return;
      },
      onTitled: (id, cwd) => this.changed(id, cwd),
    });
    if (opts.autoTitle) this.autoTitle?.start();
    if (this.stops) {
      this.unsubStops = this.stops.onChange((id, info) => {
        this.coordinator.recovery.stopChanged(id);
        if (!info && this.quotaRetryPaused.delete(id)) this.coordinator.syncFlowHolds(id);
        this.emit(id, { t: 'stop', sessionId: id, info });
        // 出错 / 等重试的状态点：侧栏标题前标记，查看不清除，记录清除后才消失
        this.dots.setStop?.(id, info);
        this.changed(id, info?.cwd);
      });
    }
    if (!opts.deferRecover) this.coordinator.recovery.startRecovery();
    this.wireStatusPins();
  }

  private matchesMailbox(id: string, target: MainBinding): boolean {
    if (this.shuttingDown || this.purging.has(id) || sessionEntry(this.store?.state.deleted, id) || target.machine !== 'local') return false;
    try {
      const cwd = this.cwdOf.get(id) ?? this.runners.get(id)?.cwd ?? this.dual.record(id)?.cwd ?? this.dual.local.mailbox.opening(id)?.cwd;
      if (!cwd || cwd !== target.cwd || this.knownBinding(id, cwd).engine !== target.engine) return false;
      const runner = this.runners.get(id);
      if (runner) this.checkRunnerAccount(id, runner);
      else this.requireSessionBinding(id);
      return this.deliveryAccount(id, target.engine) === target.accountId;
    } catch { return false; }
  }

  /**
   * 状态点 → 置顶：出现状态点（橙 / 绿 / 蓝）自动置顶并一直保留，消失后开始计 15 分钟。
   * 并把重启前残留的待回应请求登记为橙点（需要处理）。
   */
  private wireStatusPins(): void {
    const pins = this.pins;
    if (pins || this.evolve) {
      this.dots.onRunningChange = (id) => {
        const cwd = this.cwdOf.get(id) ?? this.runners.get(id)?.cwd ?? this.dots.getInflight?.(id)?.cwd;
        this.changed(id, cwd);
      };
      this.dots.onChange = (id, before, after) => {
        if (pins) {
          const cwd = this.cwdOf.get(id) ?? this.runners.get(id)?.cwd ?? this.dots.getInflight?.(id)?.cwd;
          this.changed(id, cwd);
          if (pins.onStatus(id, cwd, after !== null)) this.changes.scope('pins');
        }
        if (
          this.evolve &&
          (before === 'running' || before === 'waiting') &&
          after !== 'running' &&
          after !== 'waiting' &&
          after !== 'attention' &&
          after !== 'retry'
        ) {
          this.evolve.onStageSessionIdle?.(id);
        }
      };
    }
    if (this.promptStore) {
      for (const id of this.promptStore.listSessions()) {
        if (this.promptStore.read(id).prompts.length > 0) this.dots.setAttention?.(id, true);
      }
    }
  }

  /** 某会话当前正在运行的常驻后台任务数（0 表示无） */
  persistentTasks(id: string): number {
    return this.persistentOf.get(id) ?? 0;
  }

  /** 关闭指定会话当前存活的 Runner 并等待旧进程真正退出（超时则同步强杀） */
  async awaitRunnerExit(id: string, timeoutMs = 5000): Promise<void> {
    if (this.replacingRunner.has(id)) throw new HttpError(409, '会话正在更换进程，请等待退出');
    const r = this.runners.get(id);
    if (!r) return;
    r.shutdown(Math.min(2000, timeoutMs));
    const deadline = Date.now() + timeoutMs;
    while (this.runners.get(id) === r && !r.exited && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 50));
    }
    if (this.runners.get(id) === r) {
      if (!r.exited) r.killSync();
      if (!r.exited) throw new HttpError(409, '会话尚未退出，已保留原账号占用');
      this.runners.delete(id);
    }
  }

  /** 不换号、不重启了：已经强停的回合就停在那里，以后也不再续跑 */
  private dropSuspended(id: string) {
    const store = this.dual.local.store;
    const runner = this.runners.get(id);
    if (store.get(id)?.requests?.length) return;
    if (runner?.alive) { runner.dropTurn(); return; }
    for (const item of [...store.inflight()]) if (item.sessionId === id) store.finishInflight(id, item.turnId);
  }

  readonly coordinator: ReturnType<typeof createCoordinator>;
  /** 排空所有会话的后台委派任务（供 DrainController 注入） */
  async drainDelegates(opts: { timeoutMs: number }): Promise<Record<string, unknown>> {
    const entries = [...this.delegateJobs.entries()];
    if (entries.length === 0) return {};
    const pairs = await Promise.all(entries.map(async ([id, jobs]) => [id, await jobs.drain(opts)] as const));
    return Object.fromEntries(pairs);
  }

  /** 取消所有会话的后台委派排空（供 DrainController 注入） */
  cancelDrainDelegates(): void {
    for (const jobs of this.delegateJobs.values()) {
      jobs.cancelDrain();
    }
  }

  // ───────────── 连接与订阅 ─────────────

  addClient(c: Client): void {
    this.clients.add(c);
    if (this.drainView.active) this.safeSend(c, { t: 'drain.state', state: this.drainView });
  }

  private drainView: DrainStateView = { active: false, phase: 'idle' };

  /** 排空状态变化：推给所有前端，新连接补发 */
  notifyDrain(state: DrainStateView): void {
    this.drainView = state;
    this.broadcast({ t: 'drain.state', state });
  }

  removeClient(c: Client): void {
    this.clients.delete(c);
    this.omitImagesSubs.delete(c);
    this.bufferAllowance.delete(c);
    for (const [key, origin] of this.sendOrigins) if (origin === c) this.sendOrigins.delete(key);
    for (const [id, set] of this.subs) {
      set.delete(c);
      if (set.size === 0) this.subs.delete(id);
    }
  }

  private isOmitImages(c: Client, sessionId: string): boolean {
    return this.omitImagesSubs.get(c)?.has(sessionId) === true;
  }

  private setOmitImages(c: Client, sessionId: string, omit: boolean): void {
    if (omit) {
      let ids = this.omitImagesSubs.get(c);
      if (!ids) this.omitImagesSubs.set(c, (ids = new Set()));
      ids.add(sessionId);
      return;
    }
    const ids = this.omitImagesSubs.get(c);
    if (!ids) return;
    ids.delete(sessionId);
    if (ids.size === 0) this.omitImagesSubs.delete(c);
  }

  private eventNameIndex(sessionId: string): EventNameIndex {
    let idx = this.eventNames.get(sessionId);
    if (!idx) this.eventNames.set(sessionId, (idx = new EventNameIndex()));
    return idx;
  }

  private bufferedBytes(c: Client): number | null {
    if (!c.bufferedAmount) return null;
    try {
      const n = c.bufferedAmount();
      return typeof n === 'number' && Number.isFinite(n) ? Math.max(0, n) : null;
    } catch {
      return null;
    }
  }

  /**
   * 慢连接保护：基础阈值 16MB；单条合法大消息（如 replay）入队时临时增加等量额度，
   * buffer 回落到基础阈值以下后清除。因此 replay 后的快照消息不会被误断，
   * 慢连接在 replay 之上继续积压超过基础阈值仍会断开。
   */
  private backpressured(c: Client, buffered: number | null): boolean {
    if (buffered === null) return false;
    if (buffered <= MAX_CLIENT_BUFFERED_BYTES) {
      this.bufferAllowance.delete(c);
      return false;
    }
    const allowance = this.bufferAllowance.get(c) ?? 0;
    if (buffered <= MAX_CLIENT_BUFFERED_BYTES + allowance) return false;
    try {
      c.close?.(1013, 'backpressure');
    } catch { /* 连接可能已经断开 */ }
    this.removeClient(c);
    return true;
  }

  /** 消息成功入队后，若它使 buffer 首次越过基础阈值，按本条新增字节授予一次临时额度 */
  private afterSend(c: Client, before: number | null): void {
    if (before === null || this.bufferAllowance.has(c)) return;
    const after = this.bufferedBytes(c);
    if (after === null || after <= MAX_CLIENT_BUFFERED_BYTES) return;
    const added = after - before;
    if (added > 0) this.bufferAllowance.set(c, added);
  }

  private configVersion = Date.now() * 1000;
  private broadcast(m: ServerMsg): void {
    if (m.t === 'session.config' && m.revision === undefined) m = { ...m, revision: ++this.configVersion };
    this.sendToSet(this.clients, m);
  }

  private emit(sessionId: string, m: ServerMsg): void {
    const set = this.subs.get(sessionId);
    if (m.t === 'event') {
      this.eventNameIndex(sessionId).observe(m.e);
      if (set && set.size > 0) this.sendEventToSet(sessionId, set, m);
      return;
    }
    if (set) this.sendToSet(set, m);
  }

  /** 实时事件按订阅者选项裁剪图片；同选项的客户端共享一次 JSON.stringify，只有普通/omitImages 混合且确有图片时才多序列化一份 */
  private sendEventToSet(sessionId: string, set: ReadonlySet<Client>, m: Extract<ServerMsg, { t: 'event' }>): void {
    let needNormal = false;
    let needOmit = false;
    for (const c of set) {
      if (this.isOmitImages(c, sessionId)) needOmit = true;
      else needNormal = true;
      if (needNormal && needOmit) break;
    }
    if (!needNormal && !needOmit) return;

    const names = this.eventNameIndex(sessionId);
    let normalMsg: ServerMsg | null = null;
    let omitMsg: ServerMsg | null = null;
    if (needNormal) {
      const e = stripEventImages(m.e, names, false);
      normalMsg = e === m.e ? m : { t: 'event', sessionId: m.sessionId, e };
    }
    if (needOmit) {
      if (needNormal && normalMsg) {
        // 普通裁剪后已无工具结果图片时，forceAll 结果完全相同：复用同一份，不重复序列化
        if (hasToolResultImages((normalMsg as Extract<ServerMsg, { t: 'event' }>).e)) {
          const e = stripEventImages(m.e, names, true);
          omitMsg = e === m.e ? m : { t: 'event', sessionId: m.sessionId, e };
        } else {
          omitMsg = normalMsg;
        }
      } else {
        const e = stripEventImages(m.e, names, true);
        omitMsg = e === m.e ? m : { t: 'event', sessionId: m.sessionId, e };
      }
    }

    if (set.size === 1) {
      for (const c of set) {
        const msg = this.isOmitImages(c, sessionId) ? omitMsg : normalMsg;
        if (msg) this.safeSend(c, msg);
      }
      return;
    }

    const sameVariant = normalMsg !== null && omitMsg === normalMsg;
    let normalRaw: string | null = null;
    let omitRaw: string | null = null;
    for (const c of set) {
      const omit = this.isOmitImages(c, sessionId);
      const msg = omit ? omitMsg : normalMsg;
      if (!msg) continue;
      const before = this.bufferedBytes(c);
      if (this.backpressured(c, before)) continue;
      const sendRaw = c.sendRaw;
      if (!sendRaw) {
        try {
          c.send(msg);
        } catch {
          continue; /* 连接已断，由 removeClient 清理 */
        }
        this.afterSend(c, before);
        continue;
      }
      try {
        let raw: string;
        if (omit && !sameVariant) {
          if (omitRaw === null) omitRaw = JSON.stringify(msg);
          raw = omitRaw;
        } else {
          if (normalRaw === null) normalRaw = JSON.stringify(msg);
          raw = normalRaw;
        }
        sendRaw(raw);
      } catch {
        continue; /* 连接已断，由 removeClient 清理 */
      }
      this.afterSend(c, before);
    }
  }

  private sendToSet(set: ReadonlySet<Client>, m: ServerMsg): void {
    if (set.size === 0) return;
    if (set.size === 1) {
      for (const c of set) this.safeSend(c, m);
      return;
    }
    let raw: string | null = null;
    for (const c of set) {
      const before = this.bufferedBytes(c);
      if (this.backpressured(c, before)) continue;
      const sendRaw = c.sendRaw;
      try {
        if (sendRaw) {
          if (raw === null) raw = JSON.stringify(m);
          sendRaw(raw);
        } else {
          c.send(m);
        }
      } catch {
        continue; /* 连接已断，由 removeClient 清理 */
      }
      this.afterSend(c, before);
    }
  }

  private safeSend(c: Client, m: ServerMsg): void {
    const before = this.bufferedBytes(c);
    if (this.backpressured(c, before)) return;
    try {
      c.send(m);
    } catch {
      return; /* 连接已断，由 removeClient 清理 */
    }
    this.afterSend(c, before);
  }

  readonly changes = new SessionChanges((id, cwd) => this.sessions?.cachedSummary?.(id, cwd) ?? null,
    frame => this.broadcast(frame), undefined, id => this.sessions?.cachedCwd?.(id));

  private changed(id: string, cwd?: string): void {
    this.changes.session(id, cwd ?? this.cwdOf.get(id) ?? this.runners.get(id)?.cwd ??
      this.store?.state?.pinned?.[id]?.cwd ?? this.store?.state?.autoPinned?.[id]?.cwd);
  }

  /** 视频任务进度：推给所有前端（前端按会话过滤） */
  notifyVideoJob(job: VideoJobView): void {
    this.broadcast({ t: 'video.job', job });
  }

  hasSubscribers(sessionId: string): boolean {
    return (this.subs.get(sessionId)?.size ?? 0) > 0;
  }

  /** 处理客户端消息；非法消息回 error，不抛出。 */
  handle(client: Client, msg: ClientMsg): void {
    try {
      switch (msg?.t) {
        case 'subscribe':
          this.requireId(msg.sessionId);
          if (msg.omitImages !== undefined && typeof msg.omitImages !== 'boolean') throw new Error('omitImages 不合法');
          void this.subscribe(client, msg.sessionId, msg.omitImages === true);
          break;
        case 'unsubscribe': {
          const set = this.subs.get(msg.sessionId);
          set?.delete(client);
          if (set && set.size === 0) this.subs.delete(msg.sessionId);
          this.setOmitImages(client, msg.sessionId, false);
          break;
        }
        case 'send':
          try {
            void this.send(client, msg).catch(error => {
              this.rejectSend(msg.sessionId, msg.id);
              if (!this.explainSend(msg.sessionId, error, client)) this.safeSend(client, { t: 'error', message: error instanceof Error ? error.message : String(error) });
            });
          } catch (e) {
            this.rejectSend(msg.sessionId, msg.id);
            if (!this.explainSend(msg.sessionId, e, client)) throw e;
          }
          break;
        case 'interrupt':
        case 'retry.now':
        case 'retry.cancel':
        case 'retry.compact': {
          this.requireId(msg.sessionId);
          const sessionId = msg.sessionId;
          void this.coordinator.run(msg.t === 'interrupt' ? { type: 'stop', sessionId } : {
            type: 'retry', sessionId, action: msg.t === 'retry.now' ? 'now' : msg.t === 'retry.cancel' ? 'cancel' : 'compact',
            target: msg.t === 'retry.compact' ? msg.compact : undefined,
          }, { by: 'user' }).then(result => {
            if (result.status === 'failed') this.safeSend(client, { t: 'error', message: result.error });
          });
          break;
        }
        case 'queue.cancel':
          this.requireId(msg.sessionId);
          this.requireMsgId(msg.id);
          void this.queueCancel(client, msg.sessionId, msg.id);
          break;
        case 'queue.sendNow':
          this.requireId(msg.sessionId);
          this.requireMsgId(msg.id);
          void this.queueSendNow(client, msg.sessionId, msg.id);
          break;
        case 'rewind':
          void this.rewind(client, msg);
          break;
        case 'prompt.reply':
          this.promptReply(client, msg);
          break;
        case 'prompt.hold':
          this.requireId(msg.sessionId);
          if (typeof msg.id !== 'string' || !msg.id) throw new Error('请求 id 不合法');
          if (typeof msg.hold !== 'boolean') throw new Error('hold 不合法');
          if (msg.manual !== undefined && typeof msg.manual !== 'boolean') throw new Error('manual 不合法');
          this.runners.get(msg.sessionId)?.holdPrompt(msg.id, msg.hold, msg.manual === true);
          break;
        case 'prompt.retime':
          this.requireId(msg.sessionId);
          if (typeof msg.id !== 'string' || !msg.id) throw new Error('请求 id 不合法');
          this.runners.get(msg.sessionId)?.retimePrompt(msg.id, msg.seconds);
          break;
        case 'delegate.stop':
          this.requireId(msg.sessionId);
          if (typeof msg.taskId !== 'string' || !TASK_RE.test(msg.taskId)) throw new Error('taskId 不合法');
          if (typeof msg.toolUseId !== 'string' || !msg.toolUseId) throw new Error('toolUseId 不合法');
          this.delegateJobs.get(msg.sessionId)?.stopByToolUse(msg.toolUseId, msg.taskId);
          break;
        case 'delegate.send':
          this.requireId(msg.sessionId);
          if (typeof msg.taskId !== 'string' || !TASK_RE.test(msg.taskId)) throw new Error('taskId 不合法');
          this.requireSessionBinding(msg.sessionId);
          if (typeof msg.toolUseId !== 'string' || !msg.toolUseId) throw new Error('toolUseId 不合法');
          if (typeof msg.text !== 'string' || msg.text.trim() === '' || msg.text.length > DELEGATE_SEND_MAX) throw new Error('消息不合法');
          if (msg.mode !== undefined && msg.mode !== 'steer' && msg.mode !== 'queue') throw new Error('mode 不合法');
          if (this.activeHandoffs.has(msg.sessionId)) throw new Error('正在交接，请先取消交接再追加委派消息');
          if (this.shuttingDown) throw new Error('服务正在关闭，未追加委派消息');
          void Promise.resolve(this.delegateJobs.get(msg.sessionId)?.sendByToolUseConfirmed(msg.toolUseId, msg.text, msg.mode, msg.taskId))
            .then(accepted => {
              if (!accepted) this.safeSend(client, { t: 'error', message: '当前委派不可追加，消息未发送，请核对任务状态。' });
            }, e => this.safeSend(client, { t: 'error', message: e instanceof Error ? e.message : '委派消息保存未确认，请先核对任务状态。' }));
          break;
        case 'delivery.resolve':
          this.requireId(msg.sessionId);
          this.requireMsgId(msg.messageId);
          if (msg.action !== 'resend' && msg.action !== 'discard') throw new Error('处置方式不合法');
          void this.coordinator.recovery.resolveDelivery(msg.sessionId, msg.messageId, msg.action)
            .catch(e => this.safeSend(client, { t: 'error', message: e instanceof Error ? e.message : '处理未成功，请重试' }));
          break;
        default:
          throw new Error('未知消息类型');
      }
    } catch (e) {
      this.safeSend(client, { t: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }

  private requireId(id: unknown): asserts id is string {
    if (!isSafeId(id)) throw new Error('sessionId 不合法');
  }

  /** 消息 id 必须是 UUID（CLI 要求 user 消息的 uuid 为 UUID 格式） */
  private requireMsgId(id: unknown): asserts id is string {
    if (!isSessionUuid(id)) throw new Error('消息 id 不合法');
  }

  /** 合并活跃 runner 内存中的待回应请求、发送前压缩卡与磁盘上重启残留的请求（磁盘残留项带 stale: true） */
  private mergedPromptItems(id: string, runnerItems?: PendingPrompt[]): PendingPrompt[] {
    const live = runnerItems ?? (this.runners.get(id)?.promptItems?.() ?? []);
    const out: PendingPrompt[] = live.map((p) => ({ ...p }));
    const liveIds = new Set(out.map((p) => p.id));
    if (this.promptStore) {
      for (const persisted of this.promptStore.read(id).prompts) {
        if (liveIds.has(persisted.id)) continue;
        const item = toPendingPrompt(persisted, { stale: true });
        if (item) {
          liveIds.add(item.id);
          out.push(item);
        }
      }
    }
    return out;
  }

  private emitPrompts(id: string, runnerItems?: PendingPrompt[]): void {
    const items = this.mergedPromptItems(id, runnerItems);
    this.emit(id, { t: 'prompts', sessionId: id, items });
    if (this.dots.setAttention?.(id, items.length > 0)) {
      const cwd = this.cwdOf.get(id) ?? this.runners.get(id)?.cwd;
      this.changed(id, cwd);
    }
  }

  private readonly answeringPrompts = new Set<string>();

  /** 回应待处理请求。向发起客户端回传结果（ok / stale） */
  private promptReply(client: Client, msg: Extract<ClientMsg, { t: 'prompt.reply' }>): void {
    this.requireId(msg.sessionId);
    if (typeof msg.id !== 'string' || !msg.id) throw new Error('请求 id 不合法');
    if (msg.reqId !== undefined && (typeof msg.reqId !== 'string' || !msg.reqId)) throw new Error('reqId 不合法');
    const rp = msg.reply as unknown as Record<string, unknown> | null;
    if (!rp || typeof rp !== 'object') throw new Error('回应不合法');
    switch (rp.kind) {
      case 'answer': {
        const a = rp.answers as Record<string, unknown> | null;
        if (!a || typeof a !== 'object' || Array.isArray(a) || !Object.values(a).every((v) => typeof v === 'string')) {
          throw new Error('answers 不合法');
        }
        break;
      }
      case 'intentCorrect':
        if (typeof rp.text !== 'string') throw new Error('text 不合法');
        break;
      case 'compactChoice':
        if (rp.choice !== 'check' && rp.choice !== 'direct' && rp.choice !== 'handoff') {
          throw new Error('choice 不合法');
        }
        break;
      case 'skip':
      case 'intentConfirm':
        break;
      default:
        throw new Error('回应类型不合法');
    }
    const reqId = msg.reqId !== undefined ? { reqId: msg.reqId } : {};
    const key = msg.sessionId + '\0' + msg.id;
    const items = this.mergedPromptItems(msg.sessionId);
    const target = items.find(p => p.id === msg.id);
    const stored = this.promptStore?.read(msg.sessionId).prompts ?? [];
    const persisted = stored.find(p => p.id === msg.id);
    if (this.answeringPrompts.has(key)) {
      this.safeSend(client, { t: 'prompt.reply.result', sessionId: msg.sessionId, id: msg.id, ...reqId, ok: false, reason: 'stale' });
      return;
    }
    const isStalePersisted = !!persisted && !!target && 'stale' in target && target.stale === true;
    const ok = !isStalePersisted && this.runners.get(msg.sessionId)?.reply(msg.id, msg.reply) === true;
    if (ok) {
      this.coordinator.recovery.releaseRecovery(msg.sessionId);
      this.safeSend(client, { t: 'prompt.reply.result', sessionId: msg.sessionId, id: msg.id, ...reqId, ok: true });
      return;
    }
    // 活跃进程无此请求或命中磁盘重启残留的 stale prompt：统一走旧卡续跑
    const formatted = persisted ? formatStalePromptReply(persisted, msg.reply) : null;
    if (!persisted || !formatted) {
      this.safeSend(client, { t: 'prompt.reply.result', sessionId: msg.sessionId, id: msg.id, ...reqId, ok: false, reason: 'stale' });
      return;
    }
    const syncCwd =
      this.cwdOf.get(msg.sessionId) ??
      this.runners.get(msg.sessionId)?.cwd ??
      this.dots.getInflight(msg.sessionId)?.cwd ??
      this.stops?.get(msg.sessionId)?.cwd;
    this.answeringPrompts.add(key);
    const task = syncCwd ? this.completeStalePromptReply(client, msg, persisted, formatted, syncCwd)
      : this.resolveAndCompleteStalePromptReply(client, msg, persisted, formatted);
    void task.catch(error => {
      this.safeSend(client, { t: 'error', message: error instanceof Error ? error.message : String(error) });
    }).finally(() => this.answeringPrompts.delete(key));
  }

  private async resolveAndCompleteStalePromptReply(
    client: Client,
    msg: Extract<ClientMsg, { t: 'prompt.reply' }>,
    persisted: PersistedPrompt,
    formatted: { text: string },
  ): Promise<void> {
    const reqId = msg.reqId !== undefined ? { reqId: msg.reqId } : {};
    let cwd: string | undefined;
    try {
      cwd = (await this.sessions?.findCwd?.(msg.sessionId)) ?? undefined;
    } catch { /* ignore */ }
    if (!cwd) {
      this.safeSend(client, { t: 'prompt.reply.result', sessionId: msg.sessionId, id: msg.id, ...reqId, ok: false, reason: 'stale' });
      return;
    }
    await this.completeStalePromptReply(client, msg, persisted, formatted, cwd);
  }

  private async completeStalePromptReply(
    client: Client,
    msg: Extract<ClientMsg, { t: 'prompt.reply' }>,
    persisted: PersistedPrompt,
    formatted: { text: string },
    rawCwd: string,
  ): Promise<void> {
    const id = msg.sessionId;
    const reqId = msg.reqId !== undefined ? { reqId: msg.reqId } : {};
    const cwd = normalizeDir(rawCwd);
    // 发起客户端自动订阅，保证收到续接回合事件与新的 prompts 列表
    let set = this.subs.get(id);
    if (!set) this.subs.set(id, (set = new Set()));
    set.add(client);

    try {
      // 查找目录期间同号问答可能已被替换，入箱前严格复核磁盘记录。
      const stored = this.promptStore?.recoveryPrompts(id) ?? [];
      if (!stored.some(p => p.id === persisted.id && isDeepStrictEqual(p, persisted))) {
        this.safeSend(client, { t: 'prompt.reply.result', sessionId: id, id: msg.id, ...reqId, ok: false, reason: 'stale' });
        return;
      }
      this.dual.local.mailbox.finishDeferredRestart(id);
      const config = this.sessionStore.configOf(id) ?? this.runners.get(id)?.config ?? this.defaultFallbackConfig(id);
      await this.sendInternal(id, cwd, formatted.text, config, { isNew: false });
    } catch (e) {
      this.safeSend(client, { t: 'prompt.reply.result', sessionId: id, id: msg.id, ...reqId, ok: false, reason: 'stale' });
      this.safeSend(client, { t: 'error', message: e instanceof Error ? e.message : String(e) });
      return;
    }
    // 已入箱的答复仍算成功，但不能消费同号新卡或替它解除恢复保护。
    if (!this.promptStore?.removePrompt(id, persisted.id, persisted)) {
      this.emitPrompts(id);
      this.safeSend(client, { t: 'prompt.reply.result', sessionId: id, id: msg.id, ...reqId, ok: true });
      return;
    }
    if (!this.undelivered(id)) this.stops?.clear(id);
    this.emitPrompts(id);
    this.dots.viewed(id);
    if (this.dots.getInflight(id)?.phase === 'waiting-user') {
      this.dots.clearInflight(id);
    }
    this.safeSend(client, { t: 'prompt.reply.result', sessionId: id, id: msg.id, ...reqId, ok: true });
    // 启动失败不撤回已入库的回复；重试开闸时再核对旧卡快照。
    this.coordinator.recovery.answeredPrompts.set(id, persisted.id);
    this.coordinator.recovery.releaseRecovery(id);
  }

  private async subscribe(client: Client, id: string, omitImages = false): Promise<void> {
    const switched = beginSpan('session.switch', { operationId: randomUUID(), turnId: this.runners.get(id)?.turnId });
    let set = this.subs.get(id);
    if (!set) this.subs.set(id, (set = new Set()));
    set.add(client);
    this.setOmitImages(client, id, omitImages);

    // 已查看：清除蓝点；置顶顺延 15 分钟
    this.pins?.touch(id);
    if (this.dots.viewed(id)) this.changed(id);

    const r = this.runners.get(id);
    const messages = this.sessions.snapshot(id, {
      status: r?.status ?? 'idle',
      mode: 'auto',
      waiting: this.waitingOf.get(id) ?? r?.waitingDetail?.(),
      stop: this.stops?.get(id) ?? null,
      handoff: this.handoffs.progress(id),
      replay: () => r?.snapshot(), compression: () => this.compression.snapshot(id),
      queue: () => this.dual.local.mailbox.queue(id, 'user'), prompts: () => this.mergedPromptItems(id),
      jobs: () => this.peekJobs(id)?.list() ?? [],
    }, omitImages);
    for (const message of messages) this.safeSend(client, message);
    this.safeSend(client, { t: 'browser_cards', sessionId: id, cards: this.browserCards?.list(id) ?? [] });
    this.safeSend(client, { t: 'vault_cards', sessionId: id, cards: this.vaultCards?.list(id) ?? [] });
    const st = this.settingsCache.get(id);
    if (st) this.safeSend(client, { t: 'settings', sessionId: id, applied: st });
    this.restoreIdleSkillContext(id);
    const ctx = this.contextCache.get(id);
    if (ctx) this.safeSend(client, { t: 'context', sessionId: id, usage: ctx });

    switched?.();
    // V2 subscriptions are observational. Only an explicit send or recovery
    // may start a CLI or move a saved message into the delivery journal.
    // 有停止记录时由它给出重新发送和放弃的选择。
    const error = this.dual.local.mailbox.sessionError(id);
    if (error) this.safeSend(client, { t: 'error', message: error });
    if (this.dual.local.mailbox.hasBlockedDelivery(id) && !this.stops?.get(id)?.undelivered) {
      this.safeSend(client, { t: 'error', message: '上次投递尚未确认，队列已保留，不会自动重发' });
    }
  }

  /** 注册跨机协作执行方的轮次钩子（只对 peer 会话触发） */
  setPeerTurnListener(fn: PeerTurnListener | null): void {
    this.peerTurnListener = fn;
  }

  /** 订阅单个会话的回合结束事件（供定时任务等内部模块使用），返回取消订阅函数 */
  onTurnEnd(sessionId: string, cb: (r: { ok: boolean; error?: string; lastText?: string; msgId?: string }) => void): () => void {
    let set = this.turnEndListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.turnEndListeners.set(sessionId, set);
    }
    set.add(cb);
    return () => {
      const cur = this.turnEndListeners.get(sessionId);
      if (!cur) return;
      cur.delete(cb);
      if (cur.size === 0) this.turnEndListeners.delete(sessionId);
    };
  }

  private notifyTurnEnd(id: string, runner: V2MainEngine, info?: TurnEndInfo): void {
    const listeners = this.turnEndListeners.get(id);
    if (!listeners || listeners.size === 0) return;
    const ok = info ? info.ok && !info.interrupted : true;
    const error = ok ? undefined : info?.interrupted ? '回合被中断' : '回合执行失败';
    let lastText: string | undefined;
    let msgId: string | undefined;
    try {
      const events = info?.turnEvents ?? runner.snapshot().events;
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i] as Record<string, unknown> | null;
        if (!ev || typeof ev !== 'object') continue;
        if (ev.type === 'cosyee_user') {
          if (typeof ev.id === 'string') msgId = ev.id;
          break;
        }
        if (lastText !== undefined) continue;
        if (ev.type === 'result' && typeof ev.result === 'string' && ev.result.trim()) {
          lastText = ev.result.trim();
          continue;
        }
        if (ev.type === 'assistant') {
          const msg = ev.message as { content?: unknown } | undefined;
          const content = msg?.content;
          if (typeof content === 'string' && content.trim()) {
            lastText = content.trim();
            continue;
          }
          if (Array.isArray(content)) {
            const texts = content
              .filter((b): b is { type?: unknown; text?: unknown } => Boolean(b) && typeof b === 'object')
              .filter((b) => b.type === 'text' && typeof b.text === 'string')
              .map((b) => (b.text as string).trim())
              .filter(Boolean);
            if (texts.length > 0) {
              lastText = texts.join('\n');
            }
          }
        }
      }
    } catch { /* 快照读取失败不阻断回调 */ }
    const payload = { ok, error, lastText, msgId };
    for (const cb of Array.from(listeners)) {
      try {
        cb(payload);
      } catch { /* 订阅方异常不影响主流程 */ }
    }
  }

  setSessionSender(fn: ((fromId: string, args: Record<string, unknown>) => Promise<SessionSendResult>) | null): void {
    this.sessionSender = fn;
  }

  sendSessionMessage(id: string, args: Record<string, unknown>): Promise<SessionSendResult> {
    if (this.activeHandoffs.get(id)?.writer && !(typeof args.session_id === 'string' && args.session_id.trim())) {
      return Promise.resolve({ ok: false, error: '交接说明由程序发送，请直接作为最后一条回复输出' });
    }
    return this.sessionSender?.(id, args) ?? Promise.resolve({ ok: false, error: '会话间消息暂不可用' });
  }

  /** 本机是否有这个会话（内存里有 cwd 或磁盘记录找得到） */
  async sessionExists(id: string): Promise<boolean> {
    if (!isSafeId(id)) return false;
    return Boolean(this.cwdOf.get(id) ?? (await this.sessions.findCwd(id)));
  }

  /** 本机会话的工作目录（内存或磁盘记录；找不到返回 null） */
  async cwdOfSession(id: string): Promise<string | null> {
    if (!isSafeId(id)) return null;
    return this.cwdOf.get(id) ?? (await this.sessions.findCwd(id)) ?? null;
  }

  /**
   * 交接的新会话：先对目标账号 / 模型再校验一遍，通过就绑定账号并把会话配置设为指定模型 / 思考程度（须在首条消息发出前调用）；
   * 不通过退回传入的默认配置并 warn。
   */
  private applyHandoffTarget(newId: string, target: HandoffChoice, base: SessionConfig, strict = false): SessionConfig {
    const v = this.validateHandoffChoice('claude', target, newId);
    if (!v.ok) {
      if (strict || this.accounts?.validateTarget?.(target.account)?.ok === false) throw new HttpError(409, ACCOUNT_UNAVAILABLE);
      console.warn(`[handoff] 新会话 ${newId} 的交接设置不可用，退回默认配置：${v.error}`);
      return base;
    }
    this.sessionStore.bind(newId, { engine: 'claude', accountId: target.account });
    this.sessionStore.setConfig(newId, base);
    return this.applyModelToSession(newId, target.account, target.model, target.effort) ?? base;
  }

  /** 单组交接设置校验：账号可用、模型在该账号可用 */
  private validateHandoffChoice(
    engine: EngineId,
    c: HandoffChoice,
    id: string,
  ) {
    if (!c.model?.trim()) return { ok: false, error: '模型不可用', code: 400 } as const;
    if (engine !== 'claude' && this.engineLoggedIn && !this.engineLoggedIn(engine, c.account)) {
      return { ok: false, error: ACCOUNT_UNAVAILABLE, code: 409 } as const;
    }
    return this.validateEngineChoice(engine, c.account, c.model, id, c.effort);
  }

  private hasModelLoader(engine: Exclude<EngineId, 'claude'>): boolean {
    return !!(engine === 'pi' ? this.piModels : engine === 'agy' ? this.agyModels
      : engine === 'codex' ? this.codexModels : this.acpModels);
  }

  /** CodeBuddy、DSH 只用模型列出的档位，不支持就跟随模型默认；Kiro 没有档位 */
  private acpEffort(engine: AcpEngineId, accountId: string, model: string, effort?: Effort): Effort {
    if (!effort || !isMainEffort(engine, effort)) return 'default';
    const meta = findEngineConfigModel(this.modelLists.get(engine + ':' + accountId), model);
    return meta?.efforts && !meta.efforts.includes(effort) ? 'default' : effort;
  }

  /** 已缓存的 Pi 模型元数据；没有加载模型表时返回 undefined（只做语法校验，不假造档位） */
  private engineModelMeta(engine: EngineId, accountId: string | undefined, model: string): EngineConfigModel | undefined {
    if (engine !== 'pi') return undefined;
    const id = accountId ?? this.engineAccount?.('pi', accountId)?.id;
    if (!id) return undefined;
    return findEngineConfigModel(this.modelLists.get('pi:' + id), model);
  }

  private validateEngineChoice(
    engine: EngineId,
    target: string,
    model: string | undefined,
    id: string,
    effort?: Effort,
    effortModel?: string,
  ): { ok: true } | { ok: false; error: string; code: 400 | 404 | 409 | 410 } {
    if (engine !== 'claude') {
      if (this.engineAccount?.(engine, target)?.id !== target) return { ok: false, error: '账号不存在', code: 404 };
      const models = this.modelLists.get(engine + ':' + target);
      if (model && models && !models.some(m => m.id === model)) return { ok: false, error: '模型不可用', code: 400 };
      if (effort !== undefined) {
        const checkModel = model ?? effortModel;
        const validationModels = checkModel && models?.some(m => m.id === checkModel) ? models : undefined;
        try {
          validateEngineConfig(engine, { model: checkModel ?? 'sonnet', effort }, validationModels);
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e), code: 400 };
        }
      }
    } else {
      if (!this.accounts) return { ok: false, error: '多账号未启用', code: 400 };
      const check = this.accounts.validateTarget?.(target);
      if (check && !check.ok) return { ok: false, error: check.error, code: check.code };
      if (model !== undefined && !this.modelAvailableOnAccount(id, target, model)) {
        return { ok: false, error: `该账号不支持模型 ${model}`, code: 400 };
      }
    }
    return { ok: true };
  }

  private copyNotes(source: string | undefined, id: string, cwd: string): boolean {
    const notes = this.decisionStore?.notes;
    if (!notes || !source) return false;
    try {
      const copied = notes.copyTo(source, id, cwd);
      if (copied) this.refreshDecisions(id);
      return copied;
    } catch (error) {
      console.warn('[notes] 复制纪要失败', id, error);
      return false;
    }
  }

  private handoffNotesText(id: string): string {
    try { return renderNotes(this.decisionStore?.notes.raw(id) ?? ''); }
    catch (error) {
      console.warn('[notes] 读取交接纪要失败', id, error);
      return '';
    }
  }

  /** 某账号下的默认模型 / 思考程度：accountConfigs[账号] → defaults → 第一个可用模型（与 alignConfigToAccount 同一套） */
  defaultConfigForAccount(id: string, accountId: string): SessionConfig {
    const engine = this.engineIdOf(id);
    if (engine !== 'claude') {
      const models = this.modelLists.get(engine + ':' + accountId) ?? [];
      const remembered = this.engineDefaults?.(engine, accountId) ?? null;
      if (models.length) {
        const match = remembered ? models.find(m => m.id === remembered.model) : undefined;
        const model = match ?? models[0]!;
        const meta = match ? findEngineConfigModel(models, model.id) : model;
        const effort = engine === 'pi'
          ? pickPiEffort(meta, remembered && match ? remembered.effort : undefined)
          : isAcpEngine(engine) ? this.acpEffort(engine, accountId, model.id, match ? remembered?.effort : undefined)
            : (remembered?.effort ?? 'medium');
        return { ...(remembered && match ? remembered : {}), engine, model: model.id, effort };
      }
      if (remembered) return { ...remembered, engine };
      // 没有模型列表时不猜，留空由校验拒绝
      if (isAcpEngine(engine)) return { engine, model: '', effort: 'default' };
      return { engine, model: 'sonnet', effort: 'medium' };
    }
    const acc = this.alignAccountOf(accountId, this.targetDirOf(id, accountId));
    return alignSessionConfig({ model: '', effort: 'medium' }, acc, {
      remembered: this.accountModels?.remembered?.(accountId) ?? null,
      defaults: this.accountModels?.defaults?.() ?? null,
    });
  }

  /** 按会话当前引擎生成兜底配置，避免非 Claude 会话拿到 Claude 的 sonnet */
  effectiveConfig(id: string, lastModel?: string): SessionConfig {
    const saved = this.sessionConfigOf(id);
    if (saved) return saved;
    const defaults = this.defaultFallbackConfig(id);
    const model = defaults.engine && defaults.engine !== 'claude' ? lastModel : canonicalModel(lastModel);
    return model && !model.startsWith('<') ? { ...defaults, model } : defaults;
  }

  private async resolveConfig(id: string, cwd: string): Promise<SessionConfig> {
    return this.sessionConfigOf(id) ?? this.effectiveConfig(id, await this.sessions?.historyModel?.(id, cwd));
  }

  private defaultFallbackConfig(id: string, fallbackAccountId?: string): SessionConfig {
    if (!this.sessionStore.hasEngineBinding(id)) {
      return this.sessionDefaults() ?? { model: 'sonnet', effort: 'medium' };
    }
    const engine = this.sessionStore.knownEngineId(id);
    if (!engine) return this.sessionDefaults() ?? { model: 'sonnet', effort: 'medium' };
    const nonClaude = engine as Parameters<NonNullable<typeof this.engineAccount>>[0];
    const accountId = fallbackAccountId ?? this.sessionStore.binding(id).accountId ?? this.engineAccount?.(nonClaude)?.id;
    if (accountId) {
      const models = this.modelLists.get(engine + ':' + accountId) ?? [];
      const remembered = this.engineDefaults?.(nonClaude, accountId) ?? null;
      if (models.length || remembered) return this.defaultConfigForAccount(id, accountId);
    }
    return { engine, model: '', effort: defaultMainEffort(engine) };
  }

  private isPeerSession(id: string): boolean {
    return this.peerSessions.has(id) || Boolean(this.sessionStore.peer(id));
  }

  private notifyPeerTurnEnd(id: string, info?: TurnEndInfo): void {
    if (!this.peerTurnListener || !this.isPeerSession(id)) return;
    if (this.shuttingDown || this.coordinator.isDraining(id) || this.coordinator.isHolding(id)) return;
    try {
      this.peerTurnListener(id, { kind: 'end', info });
    } catch { /* 回调出错不影响收尾 */ }
  }

  private recordPeer(id: string, cwd: string, peer: PeerOrigin) {
    const auto = this.pins?.kind?.(id) === 'auto';
    if (!this.sessionStore.setPeer(id, peer)) return;
    if (auto && this.pins?.kind(id) !== 'auto') this.changes.scope('pins');
    this.changed(id, cwd);
  }

  /** B 侧启动扫描入口：会话是否正在运行、压缩流水线中或处于重启自动续跑计划中 */
  isSessionActiveOrPendingResume(sessionId: string): boolean {
    if (this.coordinator.recovery.busy(sessionId) || this.compactFlows.has(sessionId) || this.isQuotaCompactActive(sessionId)) {
      return true;
    }
    const r = this.runners.get(sessionId);
    return Boolean(r && (r.status === 'running' || r.status === 'starting'));
  }

  // ───────────── 发送 ─────────────

  /**
   * 告诉发送者这条消息确定没有被接收，前端据此恢复原文。
   * 仍在任一队列里、已送达或投递不明时不通知，否则用户可能重复发送。
   */
  private rejectSend(id: string, messageId?: string): void {
    const key = id + '\0' + messageId, client = this.sendOrigins.get(key);
    if (!messageId || (!client && !this.unstarted.has(id)) || this.coordinator.isDraining(id)) return;
    if (this.dual.opened && this.dual.opened.mailbox.messageState(id, messageId) !== 'absent') return;
    this.draftQueueEmpty(id, messageId);
    if (!client) return; // 发送者已断线，只还原会话状态
    this.sendOrigins.delete(key);
    this.safeSend(client, { t: 'send.rejected', sessionId: id, id: messageId,
      ...(this.profiles.isBound(id) ? {} : { retryNew: true }) });
  }

  /** 受理可能清掉旧停止；空位仍归本次失败收尾，只有另一条记录（包括同值重写）才让位。 */
  private sendFailureOwner(id: string, held: StopInfo | null): StopInfo | null | undefined {
    if (!this.stops || this.stops.isCurrent(id, null)) return null;
    return this.stops.isCurrent(id, held) ? held : undefined;
  }

  /** 账号缺配置时写成停止提示，界面给出跳转。返回 false 表示不是这类错误，由调用方照常报错。 */
  private explainSend(id: string, error: unknown, client?: Client): boolean {
    const held = this.stops?.get(id) ?? null;
    const setup = setupIssueOf(error);
    const account = error instanceof EngineUnavailableError || (error instanceof HttpError && error.message === ACCOUNT_UNAVAILABLE);
    if (!setup && !account) return false;
    // 绑定检查早于自动订阅，发送者可能还收不到这个会话的消息。
    if (client) this.subs.set(id, (this.subs.get(id) ?? new Set()).add(client));
    const message = (error as Error).message;
    if (setup) return this.stopForSetup(id, message, setup, held);
    if (!this.stops) return false;
    // 宿主只知道账号不能用；问引擎的统一检查，才分得清没登录还是停用。
    void this.accountIssue(id).then(found => {
      if (this.shuttingDown) return;
      const owner = this.sendFailureOwner(id, held);
      if (owner === undefined) { this.emitQueue(id); return; }
      if (found && this.stopForSetup(id, found.message, found.setup, owner)) return;
      this.emit(id, { t: 'error', message });
    });
    return true;
  }

  private async accountIssue(id: string): Promise<{ message: string; setup: SetupIssue } | undefined> {
    try {
      const type = this.engineIdOf(id);
      const accountId = type === 'claude' ? this.accounts?.boundAccount?.(id) : this.knownBinding(id)?.accountId;
      await this.dual.local.registry.checkAccount(type, accountId ?? undefined);
    } catch (e) {
      const setup = setupIssueOf(e);
      if (setup) return { message: (e as Error).message, setup };
    }
  }

  private stopForSetup(id: string, reason: string, setup: SetupIssue, held = this.stops?.get(id)): boolean {
    if (!this.stops || this.quotaCompacts.has(id)) return false;
    this.onRunnerStopped(id, { kind: 'fatal', reason, setup: { ...setup, type: setup.type || this.sessionStore.knownEngineId(id) || 'claude' } }, undefined, held);
    return true;
  }

  /**
   * 新会话还没有任何消息被接收，在途的又全部失败：还原成草稿，下次仍按新会话发送。
   * 账号绑定、模型和强度保留；这次建的引擎实例、原生编号和运行时记录都作废。
   */
  private draftQueueEmpty(id: string, failed?: string): void {
    const waiting = this.unstarted.get(id);
    if (!waiting || (failed && (!waiting.delete(failed) || waiting.size))) return;
    if (this.dual.local.mailbox.hasOutstanding(id)) return;
    this.unstarted.delete(id);
    this.revertDraft(id);
  }

  private revertDraft(id: string): void {
    // 回合可能已落库、但 Manager 还没收到回执，不能拆掉已有绑定。
    try {
      if (this.dual.hasAnyTurn(id)) return;
    } catch {
      console.warn('[engine-v2] 无法确认回合记录，保留会话', id);
      return;
    }
    const runner = this.runners.get(id);
    if (runner) {
      this.abandoned.add(runner);
      this.runners.delete(id);
      runner.shutdown();
    }
    const binding = this.sessionStore.hasEngineBinding(id) ? this.knownBinding(id) : undefined;
    if (binding?.nativeId) this.sessionStore.bind(id, { engine: binding.engine, accountId: binding.accountId });
    if (!this.drafts.has(id) && this.pins?.kind?.(id)) this.changes.scope('pins');
    this.drafts.add(id);
    this.revertedDrafts.add(id);
    this.profiles.unbind(id);
    this.stops?.clear(id);
    this.dual.discard(id);
    const cwd = this.cwdOf.get(id);
    if (cwd) this.changes.structure(cwd);
  }

  private settleMerged(client: Client, sessionId: string, id: string) {
    // 没有后续开轮或队列移除事件，当前会话也须立即清除该编号的乐观项。
    const ack = { t: 'send.settled', sessionId, id, merged: true } as const;
    this.safeSend(client, ack);
  }

  private send(client: Client, msg: Extract<ClientMsg, { t: 'send' }>): Promise<void> {
    this.requireId(msg.sessionId);
    if (this.dual.local.store.hasManagedSession(msg.sessionId)) throw new Error('负责人会话只接受管家原信');
    if (isSessionUuid(msg.id)) {
      const mailbox = this.dual.local.mailbox;
      const state = mailbox.messageState(msg.sessionId, msg.id);
      if (state !== 'absent') {
        if (state === 'discarded' && mailbox.merged(msg.sessionId, msg.id)) {
          this.settleMerged(client, msg.sessionId, msg.id);
        }
        return Promise.resolve();
      }
      const key = msg.sessionId + '\0' + msg.id;
      // 同一编号重复提交时保留原记录：前一次可能已被接收。
      if (!this.sendOrigins.has(key)) this.sendOrigins.set(key, client);
    }
    this.checkNotPurging(msg.sessionId);
    if (typeof msg.cwd !== 'string' || !msg.cwd) throw new Error('cwd 不能为空');
    if (typeof msg.text !== 'string' || msg.text.trim() === '') throw new Error('消息不能为空');
    const fresh = msg.isNew === true && !this.profiles.isBound(msg.sessionId) && !this.dual.hasAnyTurn(msg.sessionId) &&
      !this.dual.local.mailbox.hasOutstanding(msg.sessionId) && !this.sessions?.locateSync?.(msg.sessionId);
    if (!fresh && (msg.config !== undefined || msg.isNew)) throw new Error('已有会话不能随消息修改配置，请刷新页面');
    if (fresh && !msg.config) throw new Error('新会话缺少配置，请刷新页面');
    if (fresh) this.validateSessionConfig(msg.sessionId, msg.config!, true, msg.account);
    if (msg.id !== undefined) this.requireMsgId(msg.id); // 没带 id 的旧客户端：runner 自己生成
    const id = msg.sessionId;
    const cwd = normalizeDir(msg.cwd);
    this.requireSessionBinding(id);
    const newClaude = fresh && this.engineIdOf(id) === 'claude';
    const config = newClaude ? this.newSessionConfig(id, { account: msg.account, config: msg.config! })
      : fresh ? msg.config : this.sessionConfigOf(id);

    // 发送者自动订阅，保证收到本轮事件
    let set = this.subs.get(id);
    if (!set) this.subs.set(id, (set = new Set()));
    set.add(client);

    const trusted = client.trustedUserInput && !('peer' in msg);
    this.foreground.begin(id);
    const messageId = msg.id ?? (client.trustedUserInput && this.capabilities ? randomUUID() : undefined);
    try {
      if (messageId && this.capabilities) {
        if (!trusted || msg.replyTo?.length || !/[@/]/.test(msg.text)) {
          // An id supplied by a peer or a non-local transport never proves user intent.
          this.capabilities.ingress.revoke(id,messageId);
        } else {
          this.capabilities.accept(id,messageId,msg.text,{
            session:id, engine:this.engineIdOf(id), account:this.sessionAccount(id)?.id ?? DEFAULT_ID,
            project:path.resolve(cwd), environment:'local',
          });
        }
      }
      const replies = sanitizeReplySources(msg.replyTo);
      const submit = (resolved: SessionConfig) => this.sendInternal(id, cwd, msg.text, resolved, {
        isNew: !!msg.isNew, msgId: messageId, mode: msg.mode, ...(trusted && { localReplies: replies }),
      });
      const accepted = config ? submit(config) : this.resolveConfig(id, cwd).then(submit);
      const done = Promise.resolve(accepted).then(result => {
        if (result?.duplicate || this.dual.local.mailbox.sessionError(id)) this.foreground.end(id);
        if (result?.duplicate) {
          if (messageId && this.dual.local.mailbox.merged(id, messageId)) {
            this.capabilities?.ingress.revoke(id, messageId);
            this.sendOrigins.delete(id + '\0' + messageId);
            this.settleMerged(client, id, messageId);
          }
          return;
        }
        if (result && trusted && newClaude && config) this.noteNewSessionStart(id, config);
        this.coordinator.recovery.cancelResume(id);
        if (!this.isQuotaCompactActive(id) && !this.undelivered(id)) this.stops?.clear(id);
        if (msg.id && replies.length) this.replies?.record(id, msg.id, replies);
        this.coordinator.recovery.releaseRecovery(id);
        this.dots.viewed(id);
      }, error => {
        if (messageId && this.dual.local.mailbox.messageState(id, messageId) === 'absent') this.capabilities?.ingress.revoke(id, messageId);
        this.foreground.end(id);
        throw error;
      });
      // 缺配置时受理要跨异步边界，紧随 send 到达的立即发送不能先于原件或墓碑。
      if (!config && messageId && trusted) {
        const key = id + '\0' + messageId;
        this.resolvingSends.set(key, done);
        return done.finally(() => {
          if (this.resolvingSends.get(key) === done) this.resolvingSends.delete(key);
        });
      }
      return done;
    } catch (e) {
      if (messageId) this.capabilities?.ingress.revoke(id,messageId);
      this.foreground.end(id);
      throw e;
    }
  }

  /** 先对齐执行账号和模型，不在受理前写默认值。 */
  private newSessionConfig(id: string, msg: { account?: string; config: SessionConfig }) {
    // 新会话指定了执行账号：先校验再绑定；草稿已有探测进程时，投递前按账号不符重建（见 sendInternal 的 accountMismatch）。
    // 校验不过直接报错，不发消息
    if (typeof msg.account === 'string' && msg.account) {
      if (!this.accounts) throw new Error('多账号未启用');
      const bound = this.accounts.boundAccount?.(id);
      if (bound !== msg.account && (this.profiles.isBound(id) || (bound && !this.drafts.has(id)))) {
        throw new HttpError(409, '会话已开始，请用「切换账号」');
      }
      const check = this.accounts.validateTarget?.(msg.account);
      if (check && !check.ok) throw new Error(check.error);
      this.sessionStore.bind(id, { engine: 'claude', accountId: msg.account });
    }
    return this.accounts ? this.alignedForSend(id, msg.config) : msg.config;
  }

  private noteNewSessionStart(id: string, config: SessionConfig) {
    const accounts = this.accounts;
    if (!accounts) return;
    try {
      const account = accounts.resolve(id).id;
      try { accounts.setDefaultAccount?.(account); } catch { /* 账号不可用：不改默认 */ }
      this.onNewSessionStart?.(account, config);
    } catch (e) {
      console.warn('[manager] 记录新会话默认账号 / 模型失败:', e instanceof Error ? e.message : e);
    }
  }

  /**
   * 内部发送入口（用户 send 与自动/手动重试共用）：不清除 stops、不修改订阅关系。
   * 压缩流水线进行中或满足发送前压缩条件时，用户消息由宿主暂存，等压缩（及按需重建）完成后再投递。
   */
  private sendInternal(id: string, cwd: string, text: string, config: SessionConfig, opts: Parameters<Manager['submitInternal']>[4] & { trigger?: import('../session/types.js').Trigger } = {}) {
    if (this.dual.local.store.hasManagedSession(id)) throw new Error('负责人会话只接受管家原信');
    const messageId = opts.msgId ?? randomUUID();
    return this.coordinator.run({ type: 'send', sessionId: id, message: {
      text, messageId, external: !!opts.external, mode: opts.mode ?? 'next', config, origin: opts.origin, source: opts.source,
      machine: opts.machine, ...(opts.auto && { auto: true }),
    } }, opts.trigger ?? (opts.external === 'scheduled' ? { by: 'schedule', jobId: messageId, machine: opts.machine }
      : opts.machine ? { by: 'peer', machine: opts.machine }
      : opts.source === 'system' ? { by: 'system', reason: opts.external === 'notice' ? 'notification' : 'retry' }
      : { by: 'user' }), { ...opts, cwd });
  }

  private compactPaused(id: string) {
    return this.dual.local.mailbox.blocksOrdinary(id);
  }

  private async submitInternal(
    id: string,
    cwd: string,
    text: string,
    config: SessionConfig,
    opts: { isNew?: boolean; msgId?: string; mode?: QueueMode; localReplies?: ReturnType<typeof sanitizeReplySources>; origin?: CosyeeUserEvent['origin']; source?: CosyeeUserEvent['source']; handoff?: ActiveHandoff; resume?: boolean; auto?: boolean; preserveBinding?: boolean; bound?: IncomingMessage['bound']; machine?: string; external?: 'peer' | 'session' | 'scheduled' | 'notice' } = {},
    compact = false, owner = false,
  ) {
    this.checkNotPurging(id);
    if (!owner && this.dual.local.store.hasManagedSession(id)) throw new Error('负责人会话只接受管家原信');
    if (this.shuttingDown) throw new Error('服务正在关闭');
    if (opts.isNew && !this.sessionStore.hasEngineBinding(id) && this.sessionStore.isRebuilt()) {
      this.sessionStore.bind(id, { engine: 'claude' });
    }
    while (!opts.handoff) {
      const decision = this.coordinator.admit(id, compact ? 'compact' : 'send');
      if (decision.action === 'reject') throw new Error(decision.error);
      if (!compact || decision.action !== 'wait') break;
      if (!await this.coordinator.waitReplacement(id)) throw new HttpError(409, '会话状态已变更');
      if (this.shuttingDown) throw new Error('服务正在关闭');
    }
    const engine = this.engineIdOf(id, cwd);
    if (this.accounts?.directoryReady?.(id)) throw new HttpError(409, '正在核验账号目录，请稍后重试');
    this.requireSessionBinding(id);
    const messageId = opts.msgId ?? randomUUID();
    const { mailbox } = this.dual.local;
    const quota = this.isQuotaCompactActive(id);
    const handoff = this.activeHandoffs.get(id);
    const epoch = this.shutdownEpoch;
    if (opts.handoff) {
      this.handoffs.checkHandoffWriter(id, opts.handoff, epoch);
      while (this.handoffs.handoffSafety(id).waiting) {
        await this.handoffs.waitForHandoff(id, opts.handoff);
        this.handoffs.checkHandoffWriter(id, opts.handoff, epoch);
      }
    }
    const accountId = this.deliveryAccount(id, engine);
    if (!accountId) throw new Error(ACCOUNT_UNAVAILABLE);
    if (opts.bound) {
      if (!opts.isNew || quota || handoff || engine !== 'pi' || accountId !== opts.bound.accountId || config.model !== opts.bound.model) {
        throw new HttpError(409, '指定的新会话绑定已变更');
      }
    } else if (quota) config = this.quotaCompacts.get(id)?.snapshot.originalConfig ?? this.stops?.get(id)?.quotaCompact?.originalConfig ?? config;
    else config = this.alignedForSend(id, config);
    const isNew = mailbox.opening(id)?.isNew ?? (!!opts.isNew || this.drafts.has(id));
    const existing = this.runners.get(id);
    if (existing?.status === 'idle' && (existing.engine !== engine || existing.accountId !== accountId ||
        (existing.profileId != null && existing.profileId !== this.profileIdOf(id)) ||
        (existing.startPeerPrompt != null && existing.startPeerPrompt !== this.peerPromptOf(id)))) {
      this.runners.delete(id);
      if (existing.accountId !== accountId) this.clearSessionAccountCache(id);
      existing.shutdown(2000);
    }
    if (compact || opts.handoff) {
      if (compact && this.compactPaused(id)) throw new HttpError(409, '会话已暂停，不能压缩');
      if (opts.handoff) this.handoffs.checkHandoffWriter(id, opts.handoff, epoch);
      const runner = this.recoveryRunner(id, cwd, config, !!opts.isNew);
      if (opts.handoff) {
        const active = opts.handoff;
        for (;;) {
          await runner.holdForHandoff(messageId);
          this.handoffs.checkHandoffWriter(id, active, epoch, runner);
          if (!this.handoffs.handoffSafety(id).waiting) break;
          // 跨过等待又开了一轮：回到安全点，重新登记同一条整理指令。
          await this.handoffs.waitForHandoff(id, active, true);
          this.handoffs.checkHandoffWriter(id, active, epoch, runner);
        }
        this.checkRunnerAccount(id, runner);
        active.writer = runner;
        active.writerMessageId = messageId;
        this.handoffs.beginWriting(id, active, messageId);
      }
      await runner.send(compact ? text.trim() : text, config, messageId, opts.mode, compact ? 'compact-request' : opts.origin, opts.source);
      return;
    }
    this.coordinator.syncFlowHolds(id);
    const accept = owner ? mailbox.acceptOwner.bind(mailbox) : mailbox.accept.bind(mailbox);
    const accepted = await accept({ sessionId: id, messageId, text, mode: opts.mode ?? 'next',
      opening: { engine, accountId, cwd, machine: 'local', isNew }, config, bound: opts.bound, origin: opts.origin, source: opts.source,
      ...(opts.auto && { auto: true }), ...(opts.external && { external: true }), ...(opts.machine && { machine: opts.machine }) }, opts.resume ? 'resume' : 'message', opts.localReplies);
    if (accepted.duplicate) {
      if (opts.external) this.coordinator.recovery.resumeExternal(id);
      return accepted;
    }
    this.cwdOf.set(id, cwd);
    if (!opts.origin) this.compression.dismiss(id);
    const own = this.sendOrigins.has(id + '\0' + messageId);
    if (!opts.origin && !opts.source) {
      // 有发送者的消息受理后立即作废旧许可；内部受理不能取消尚未执行的错峰放行。
      if (own) this.coordinator.recovery.cancelResume(id);
      this.handoffs.clearLostHandoff(id);
      try {
        if (opts.isNew || this.drafts.has(id)) this.autoTitle?.first(id, cwd, text);
        else if (this.autoTitle && this.transcriptWrites.titles.lookup(id, cwd) === undefined) {
          void this.transcriptWrites.importTitle(id, cwd, sid => this.sessions.titleVisible(sid)).catch(() => console.warn('[title] import failed', id));
        }
      } catch { console.warn('[title] capture failed', id); }
    }
    if (opts.isNew || this.drafts.has(id)) {
      if (own && !this.unstarted.has(id)) this.unstarted.set(id, new Set());
      this.drafts.delete(id);
      this.revertedDrafts.delete(id);
      this.profiles.bind(id, this.runners.get(id)?.profileId ?? this.profiles.resolve(id, true));
    }
    if (own) this.unstarted.get(id)?.add(messageId);
    else this.unstarted.delete(id);
    if (!quota && !handoff) {
      if (opts.isNew) {
        this.switches.notePicked(id, config);
        this.sessionStore.setConfig(id, config);
      }
      if (!opts.preserveBinding) this.bindDeliveryAccount(id, engine, accountId);
    }
    if (opts.external) {
      if (opts.external === 'peer' && !this.isQuotaCompactActive(id) && !this.undelivered(id)) this.stops?.clear(id);
      this.coordinator.recovery.resumeExternal(id);
    }
    if (isNew) {
      this.changes.structure(cwd);
      if (this.store?.getSkillOptSession?.(id)) this.changes.scope('stage');
    } else this.changed(id, cwd);
    void this.flushPending(id, { allowSpawn: false });
    return accepted;
  }

  // ───────────── 排队消息 / 回退 ─────────────

  private emitQueue(id: string): void {
    this.emit(id, { t: 'queue', sessionId: id, compression: this.compression.snapshot(id),
      items: this.dual.local.mailbox.queue(id, 'user') });
  }

  private settleSend(sessionId: string, id: string): void {
    const key = sessionId + '\0' + id;
    const origin = this.sendOrigins.get(key);
    if (!origin) return;
    this.sendOrigins.delete(key);
    this.safeSend(origin, { t: 'send.settled', sessionId, id });
  }

  /** 撤回成功后把信箱原文填回输入框。 */
  private async queueCancel(client: Client, sessionId: string, id: string): Promise<void> {
    // Withdraw the unconsumed grant before awaiting any driver. Cancellation itself remains best-effort.
    this.capabilities?.ingress.revoke(sessionId,id);
    try {
      const result = await this.dual.local.mailbox.cancel(sessionId, id);
      if (result.ok) {
        this.settleSend(sessionId, id);
        this.safeSend(client, { t: 'queue.cancelled', sessionId, id, ok: true, text: result.text });
        return;
      }
    } catch { /* 仍以信箱状态为准 */ }
    this.safeSend(client, { t: 'queue.cancelled', sessionId, id, ok: false });
  }

  /** 立即发送一条排队消息：中断当前轮并马上执行它。失败（已不在排队 / 处于 held）时重发一次队列快照让前端对齐 */
  private async queueSendNow(client: Client, sessionId: string, id: string): Promise<void> {
    try {
      const pending = this.resolvingSends.get(sessionId + '\0' + id);
      if (pending) {
        try { await pending; } catch { return; } // 发送入口负责报告拒收
      }
      const mailbox = this.dual.local.mailbox;
      if (mailbox.merged(sessionId, id)) return;
      const res = await mailbox.sendNow(sessionId, id);
      if (res.ok) return;
      this.safeSend(client, { t: 'error', message: res.error });
    } catch (e) {
      this.safeSend(client, { t: 'error', message: `立即发送失败：${e instanceof Error ? e.message : String(e)}` });
    }
    this.safeSend(client, { t: 'queue', sessionId, compression: this.compression.snapshot(sessionId), items: this.dual.local.mailbox.queue(sessionId, 'user') });
  }

  /**
   * 回退到某条用户消息。没有进程时用 --resume 拉起一个不发消息的探测进程（CLI 在收到第一条消息前就能响应
   * control_request，runner 启动时的 get_settings 就是这样发的），回退后它按探测进程的规则空闲回收，
   * 之后发消息时直接复用。结果只回给发起的连接。
   */
  private async rewind(client: Client, msg: Extract<ClientMsg, { t: 'rewind' }>): Promise<void> {
    const reply = (ok: boolean, extra: { prefillText?: string; error?: string } = {}): void => {
      const m: ServerMsg = { t: 'rewind.result', sessionId: String(msg?.sessionId), reqId: String(msg?.reqId), targetId: String(msg?.targetId), ok };
      if (extra.prefillText !== undefined) m.prefillText = extra.prefillText;
      if (extra.error !== undefined) m.error = extra.error;
      this.safeSend(client, m);
    };
    try {
      this.requireId(msg.sessionId);
      this.requireMsgId(msg.targetId);
      if (typeof msg.reqId !== 'string' || !msg.reqId) throw new Error('reqId 不能为空');
      await this.rewindSession(msg.sessionId, msg.cwd, msg.targetId, msg.config, reply);
    } catch (e) {
      reply(false, { error: e instanceof Error ? e.message : String(e) });
    }
  }

  private checkRewind(id: string) {
    const caps = this.runners.get(id)?.caps ?? mainCaps(this.engineIdOf(id));
    if (!caps.rewind) throw new HttpError(400, '当前引擎不支持回退');
  }

  async rewindSession(id: string, cwdHint: string, targetId: string, config: SessionConfig,
    reply?: (ok: boolean, extra: { prefillText?: string; error?: string }) => void) {
    this.checkRewind(id);
    if (proxyPending()) await waitProxyReady();
    return this.exclusive(id, '回退', () => this.rewindBoundSession(id, cwdHint, targetId, config, reply));
  }

  /** 会话正被哪项操作占着，空表示可以开始回退或分支。换号、交接等自己会等前一项做完，不查这里。 */
  private checkConfiguration(id: string, exclusiveOperation = false) {
    if (exclusiveOperation && this.shuttingDown) throw new HttpError(409, '服务正在关闭');
    const decision = this.coordinator.admit(id, 'configure', { exclusiveOperation });
    if (decision.action === 'reject') throw new HttpError(409, decision.error);
    if (decision.action === 'wait') throw new HttpError(409, '会话正在更换进程');
  }

  /** 回退和分支期间，别的操作不能插进来 */
  private async exclusive<T>(id: string, name: string, work: () => Promise<T>): Promise<T> {
    this.checkConfiguration(id, true);
    const done = this.trackSessionWork(id);
    this.exclusiveOps.set(id, name);
    try { this.coordinator.syncFlowHolds(id); return await work(); }
    finally { this.exclusiveOps.delete(id); done(); this.coordinator.syncFlowHolds(id); }
  }

  private historyRewound(id: string, cwd: string) {
    const loc = this.sessions.locateSync(id, cwd, this.sessionAccount(id)?.dir);
    if (loc) this.transcriptWrites.invalidateHistory(loc.file);
    this.stops?.clear(id);
  }

  private async rewindBoundSession(id: string, cwdHint: string, targetId: string, config: SessionConfig,
    reply?: (ok: boolean, extra: { prefillText?: string; error?: string }) => void) {
    let r = this.runners.get(id);
    if (r && !r.alive) throw new Error('claude 进程正在关闭，请稍后重试');
    if (r) this.checkRunnerAccount(id, r);
    if (!r) {
      if (typeof cwdHint !== 'string' || !cwdHint) throw new Error('cwd 不能为空');
      this.validateSessionConfig(id, config);
      r = this.openProbe(id, normalizeDir(cwdHint), config);
    }
    const discard = this.dual.local.store.pending(id, true).map(item => item.messageId);
    const res = await r.rewind(targetId, discard);
    if (res.rewound === true) {
      this.historyRewound(id, r.cwd);
      reply?.(true, { prefillText: typeof res.prefillText === 'string' ? stripAdded(res.prefillText) : '' });
      this.changes.structure(r.cwd);
    } else {
      reply?.(false, { error: String(res.error ?? res.reason ?? '回退失败') });
    }
    return res;
  }

  private openProbe(id: string, cwd: string, config: SessionConfig) {
    const r = this.createEngine(id, cwd, false, config, true);
    this.runners.set(id, r);
    try {
      r.start();
    } catch (e) {
      if (this.runners.get(id) === r) this.runners.delete(id);
      this.failedStart(r);
      throw e;
    }
    this.cwdOf.set(id, cwd);
    return r;
  }

  /** 上次回退没走完：拉起探测进程，打开会话时会按引擎的历史对齐 */
  private async recoverRewind(id: string, cwd: string) {
    if (proxyPending()) await waitProxyReady();
    const config = this.sessionStore.configOf(id);
    if (!config || this.runners.has(id) || this.shuttingDown || this.coordinator.admit(id, 'configure', { exclusiveOperation: true }).action !== 'allow') return;
    this.openProbe(id, cwd, config);
  }

  /** 闲置预压缩设置（缺省按默认值） */
  idleCompactSettings(): IdleCompactSettings {
    return { ...(this.idleCompactStore?.get() ?? this.idleCompactMem) };
  }

  /** 更新闲置预压缩设置并刷新各会话的面板占用推送 */
  setIdleCompact(patch: Partial<IdleCompactSettings>): IdleCompactSettings {
    const next = sanitizeIdleCompact({ ...this.idleCompactSettings(), ...patch });
    if (this.idleCompactStore) this.idleCompactStore.set(next);
    else this.idleCompactMem = next;
    for (const [id, usage] of this.contextCache) {
      const u = { ...usage, idleCompact: { ...next } };
      this.contextCache.set(id, u);
      if (this.hasSubscribers(id)) this.emit(id, { t: 'context', sessionId: id, usage: u });
    }
    return next;
  }

  /** 按会话取（或懒建）动态压缩顾问 */
  private advisorFor(id: string): CompactAdvisor {
    let a = this.advisors.get(id);
    if (!a) {
      a = new CompactAdvisor({
        limits: () => this.advisorLimits(id),
        mode: () => this.contextHandoff?.(id) === true && !!this.accounts ? 'handoff' : 'legacy',
        activeHandoff: () => this.activeHandoffs.has(id),
      });
      this.advisors.set(id, a);
    }
    return a;
  }

  private async afterContextTurn(id: string, runner: V2MainEngine) {
    if (this.shuttingDown || this.runners.get(id) !== runner || this.activeHandoffs.has(id) ||
        this.compactFlows.has(id) || this.isQuotaCompactActive(id) || this.activeAccountSwitches.has(id)) return;
    if (!runner.accountId || !this.advisors.get(id)?.takeHandoff()) return;
    const choice = this.handoffs.resetHandoffRequest(id, runner.accountId);
    const result = await this.coordinator.run({ type: 'handoff', sessionId: id, choice },
      { by: 'system', reason: 'context-threshold' }, { record: false, background: true });
    if (!result.ok) this.emit(id, { t: 'error', message: `自动交接未启动：${result.error}` });
  }

  /** 从会话最近一次采集的上下文用量推导压缩顾问的阈值上限 */
  private advisorLimits(id: string): CompactLimits | null {
    const ctx = this.contextCache.get(id);
    if (!ctx || ctx.totalTokens <= 0) return null;
    return {
      autoAt: typeof ctx.autoCompactThreshold === 'number' ? ctx.autoCompactThreshold : null,
      window: ctx.totalTokens,
    };
  }

  /** 给即将启动（或已存活）的 runner 排队一条一次性 pendingNote，经首轮 UserPromptSubmit additionalContext 注入 */
  private queueInitNote(id: string, note: string): void {
    const trimmed = note.trim();
    if (!trimmed) return;
    const r = this.runners.get(id);
    if (r?.alive) {
      r.addPendingNote(trimmed);
      return;
    }
    if (this.promptStore) {
      this.promptStore.addNote(id, trimmed);
      return;
    }
    let list = this.pendingInitNotes.get(id);
    if (!list) this.pendingInitNotes.set(id, (list = []));
    if (!list.includes(trimmed)) list.push(trimmed);
  }

  /** 满足压缩后重建条件时关闭旧进程；有订阅者且非紧接着发消息时用新探测进程刷新上下文 */
  private maybeResetRunner(id: string, r: V2MainEngine, cwd: string, opts?: { skipRefresh?: boolean }): boolean {
    if (this.runners.get(id) !== r) return false;
    if (r.caps?.compact === 'host' && !this.sessionStore.binding(id).nativeId) return false;
    if (!r.resetPending || r.compactedAt <= r.liveChangedAt || !r.canReset()) return false;
    // 压缩后带回的内容（委派状态、纪要）由旧进程的 SessionStart(compact) hook 送达，
    // CLI 会把它作为 hook_additional_context 写进会话记录，--resume 重建后照样在上下文里，这里不再补发（补发会重复）。
    this.runners.delete(id);
    r.shutdown(2000);
    if (!opts?.skipRefresh && this.hasSubscribers(id)) {
      void this.refreshContext(id, cwd, false).catch(() => {});
    }
    return true;
  }

  /** 回合结束编排：排空收尾 → 正常收尾与按需重建。压缩由引擎宿主自己推进，不会报到这里 */
  private onRunnerTurnEnd(id: string, runner: V2MainEngine, cwd: string, info?: TurnEndInfo): void {
    this.cancelLiveContext(id);

    this.coordinator.turnEnd(id, runner, info?.drainStopped, info?.turnId);

    // 额度压缩自己负责切回和续跑，不能让普通压缩收尾投递消息或重建临时进程。
    if (this.quotaCompacts.has(id)) return;

    this.dots.turnFinished(id, this.hasSubscribers(id));
    this.pins?.touch(id);
    this.changed(id, cwd);
    this.notifyPeerTurnEnd(id, info);
    this.notifyTurnEnd(id, runner, info);
    if (this.coordinator.isDraining(id)) return;
    const reset = this.maybeResetRunner(id, runner, cwd);
    if (!reset && runner.alive) void this.fetchContext(runner).catch(() => {});
  }

  /** 解析指定会话应使用的工具 / 子代理快照 id */
  private profileIdOf(sessionId: string): string {
    return this.profiles.resolve(sessionId, this.drafts.has(sessionId));
  }

  /** 解析指定会话应使用的工具 / 子代理快照内容 */
  private profileOf(sessionId: string): ToolProfile {
    return this.profiles.get(this.profileIdOf(sessionId));
  }

  /** 将当前全局快照镜像回旧的 tools / subagents store，兼容旧版 state.json 读取 */
  private mirrorCurrentProfile(): void {
    const { profile } = this.profiles.current();
    this.tools?.set(profile.disabledTools);
    this.tools?.setAgents?.(profile.disabledAgents);
    this.subagents?.set(profile.subagents);
  }

  /** 会话内存中活跃委派表的实时状态快照（不触盘、不建表；无则返回空数组） */
  liveDelegateIndex(id: string): DelegateIndexEntry[] {
    return this.delegateJobs.get(id)?.indexSnapshot() ?? [];
  }

  /** 已在内存或磁盘有 jobs.json 时取会话任务表（用于订阅展示，不为空会话凭空建表） */
  private peekJobs(id: string): DelegateJobs | undefined {
    const existing = this.delegateJobs.get(id);
    if (existing) return existing;
    if (this.delegateRecord?.readJobs(id)) return this.jobsFor(id);
    return undefined;
  }

  /** 计算指定后端账号的计费类型（账本用） */
  private resolveLedgerAccountKind(backend: LedgerBackend, accountId: string, claudeDir?: string | null): LedgerAccountKind {
    if (backend === 'agy' || backend === 'codebuddy') return 'subscription';
    // DeepSeek 只有按量计费（开放平台账号余额 / API Key）
    if (backend === 'dsh') return 'api';
    // Kiro CLI 用的就是 Kiro 账号：按 Kiro 月额度计
    if (backend === 'kirocli') return 'kiro';
    if (backend === 'pi') {
      try {
        return this.piAccountKind?.(accountId) ?? 'api';
      } catch {
        return 'api';
      }
    }
    if (backend === 'codex') {
      try {
        return this.codexAccountKind?.(accountId) ?? 'subscription';
      } catch {
        return 'subscription';
      }
    }
    try {
      if (this.accounts?.isKiro) {
        if (this.accounts.isKiro(accountId)) return 'kiro';
        if (this.accounts.isApi?.(accountId)) return 'api';
        return 'subscription';
      }
    } catch { /* 退回运行配置检查 */ }
    const api = claudeDir ? this.resolveApi(accountId, claudeDir) : null;
    return api?.kiro ? 'kiro' : api ? 'api' : 'subscription';
  }

  /** 会话的委派任务表（懒创建）：事件进 runner 的回合缓冲（没有 runner 就直接广播），完成时通知模型 */
  private jobsFor(id: string): DelegateJobs {
    let jobs = this.delegateJobs.get(id);
    if (!jobs) {
      jobs = new DelegateJobs({
        controlled: this.controlledOwner(id),
        sessionId: id,
        titleOf: (sid) => this.delegateTitleOf?.(sid) ?? this.sessions?.cachedTitle?.(sid) ?? '',
        isSkillEnabled: (name) => this.skills?.get()[name] !== 'off',
        ...(this.capabilities ? {
          authorizeSkill: (name: string, cwd: string) => this.capabilities?.get(id)?.delegateVersion(name,cwd),
        } : {}),
        evolveEnabled: () => (this.evolve ? this.evolve.enabled : true),
        accountKind: (backend, accId) => this.resolveLedgerAccountKind(backend, accId),
        useAccount: this.useAccount,
        isAccountDisabled: (family, accId) => this.store?.isAccountDisabled(family, accId) ?? false,
        ...(this.onKiroTurnEnd ? { onKiroTurnEnd: this.onKiroTurnEnd } : {}),
        onEvents: (evs) => {
          this.delegateRecord?.write(id, evs);
          const r = this.runners.get(id);
          for (const e of evs) {
            if (r) r.pushExternal(e);
            else this.emit(id, { t: 'event', sessionId: id, e });
          }
        },
        onChange: (list) => {
          this.emit(id, { t: 'delegates', sessionId: id, jobs: list });
          if (!this.dots) return;
          const active = list.filter((j) => j.state === 'running').length;
          const wasRunning = this.dots.isRunning(id);
          let dotChanged = this.dots.setBackground(id, active, 'delegate');
          // 后台委派全部结束且主进程已空闲：没人订阅时标记未读
          if (wasRunning && !this.dots.isRunning(id) && this.dots.turnFinished(id, this.hasSubscribers(id))) {
            dotChanged = true;
          }
          const cwd = this.cwdOf.get(id);
          if (dotChanged && cwd) this.changed(id, cwd);
        },
        onFinish: (n, opts) => void this.notifyDelegate(id, n, opts),
        onProgress: (n) => this.notifyDelegateProgress(id, n.text),
        ...(this.evolve
          ? {
              monitor: this.evolve.monitor,
              onOrphans: (o, a) => this.evolve?.reportOrphans(o, a),
              onLongRun: (info, a) => this.evolve?.reportLongRun(info, a),
              onJobResult: (info, a) => this.evolve?.reportJobResult({ ...info, agent: a }),
            }
          : {}),
        ...(this.delegateBackends
          ? {
              routeDeps: this.routeDeps(),
              resolveResumeCtx: (pj: PersistedJob) => this.buildResumeCtx(id, pj),
              ...(this.getPendingRemoteTask ? { getPendingRemoteTask: this.getPendingRemoteTask } : {}),
            }
          : {}),
        ...this.delegateRecord?.ports(id, this.completeDelegateResult),
      });
      this.delegateJobs.set(id, jobs);
    }
    return jobs;
  }

  private readonly completeDelegateResult = (session: string, id: string) => {
    this.dual.local.mailbox.completeDelegateResult(session, id);
  };

  /** 启动时主动续接未完成委派、补投尚未签收的结果，不依赖用户打开父会话。 */
  recoverInterruptedDelegates(): void {
    if (!this.delegateRecord || !this.delegateBackends) return;
    for (const sessionId of this.delegateRecord.listJobSessions()) {
      try {
        let jobs = this.delegateJobs.get(sessionId);
        if (!jobs) {
          const saved = this.delegateRecord.readJobs(sessionId);
          // 此时 Hub 可能尚未装配；不能触发普通恢复或改写待对账状态。
          if (!saved || saved.controlled || (!saved.pendingNotifications.length && !saved.jobs.some(j => isUnfinishedDelegate(j.state)))) continue;
          if (this.controlledOwner(sessionId)) continue;
          jobs = this.jobsFor(sessionId);
        }
        // 主会话恢复可能已经建表，不能重复启动，也不能漏掉先前未签收的结果。
        if (jobs.pendingNotifications().length && !this.controlledOwner(sessionId)) {
          void this.flushPending(sessionId, { allowSpawn: true }).catch(error => this.coordinator.recovery.backgroundFailure(sessionId, error));
        }
      } catch (error) { this.coordinator.recovery.backgroundFailure(sessionId, error); }
    }
  }

  /** 为重启恢复的未完成任务构造执行上下文（不拉起主会话进程） */
  private async buildResumeCtx(sessionId: string, pj: PersistedJob): Promise<DelegateCtx | null> {
    if (!this.delegateBackends) return null;
    let cwd = pj.cwd || this.cwdOf.get(sessionId);
    if (!cwd && this.sessions?.findCwd) {
      try {
        cwd = (await this.sessions.findCwd(sessionId)) ?? undefined;
        if (cwd) this.cwdOf.set(sessionId, cwd);
      } catch { /* ignore */ }
    }
    if (!cwd) return null;
    // pj.cwd may be the child workspace. Recover authorization from the parent
    // binding only, without creating a driver or inheriting a prior manual grant.
    if (pj.skills?.length && this.capabilities && !this.capabilities.get(sessionId)) {
      try {
        await this.capabilitySession(sessionId);
      } catch {
        // Existing child threads may resume without another injection. A fresh
        // launch must pass authorizeSkill below and cannot proceed without it.
      }
    }
    // 子会话由 DelegateJobs 用原绑定在实际续接时检查，避免重复读记录。
    if (this.missingClaudeBinding(sessionId)) return null;
    const resolved = this.sessionAccount(sessionId);
    if (!resolved && (this.accounts || this.engineIdOf(sessionId) !== 'claude')) return null;
    const account = resolved ?? { id: DEFAULT_ID, dir: null };
    const deps = this.routeDeps();
    const cfg = this.profileOf(sessionId).subagents;
    const savedCfg = this.sessionStore.configOf(sessionId);
    const parent = { model: savedCfg?.model ?? null, effort: savedCfg?.effort ?? null };
    const def = resolveRoute(cfg, '', deps);
    const persistedBackend = pj.route ? deps.backendFor(pj.route.backend) : null;
    const backend = persistedBackend ?? def?.backend ?? Object.values(this.delegateBackends).find((b) => b && b.id !== 'remote' && b.available()) ?? null;
    if (!backend) return null;
    const configDir = this.accounts?.guestAccount?.(account.id) ? '' : account.dir ?? baseClaudeHome();
    return {
      cwd,
      backend,
      backendFor: (bid) => deps.backendFor(bid),
      defaults: def ? routeDefaults(def, '', parent, deps) : null,
      routeDeps: deps,
      route: (agentName) => {
        if (pj.route) {
          const b = deps.backendFor(pj.route.backend);
          const acc = accountCandidates(pj.route.group, { model: pj.route.model, deps })[0];
          if (b && acc) {
            const r = { backend: b, route: pj.route, accountId: acc, own: true };
            return {
              backend: b,
              accountId: acc,
              group: pj.route.group,
              route: pj.route,
              defaults: routeDefaults(r, agentName, parent, deps),
            };
          }
        }
        const r = resolveRoute(cfg, agentName, deps);
        if (!r) return null;
        return {
          backend: r.backend,
          accountId: r.accountId,
          group: r.route.group,
          route: r.route,
          defaults: routeDefaults(r, agentName, parent, deps),
          own: r.own,
          ...(r.chainSkipped ? { chainSkipped: r.chainSkipped } : {}),
          ...(r.fallbackReason && r.fallbackFrom
            ? { skipped: { reason: r.fallbackReason, from: { backend: r.fallbackFrom.backend, accountId: r.fallbackFrom.group, model: r.fallbackFrom.model ?? null } } }
            : {}),
        };
      },
      fallbackRoute: (agentName, opts) => {
        const r = fallbackRoute(cfg, agentName, deps, opts);
        return r
          ? {
              backend: r.backend,
              accountId: r.accountId,
              group: r.route.group,
              route: r.route,
              defaults: routeDefaults(r, agentName, parent, deps),
              accountDefault: r.accountDefault,
              fallbackKind: r.kind,
              own: r.own,
            }
          : null;
      },
      chainInfo: (agentName, group) => nextChainGroup(cfg, agentName, group, deps),
      ...(this.accountMaxRuns
        ? {
            maxRuns: (family: string, accountId: string) =>
              isAccountFamily(family) ? this.accountMaxRuns!(family, accountId) : DEFAULT_DELEGATE_MAX_RUNS,
          }
        : {}),
      account,
      agents: { configDir, cwd, disabled: this.profileOf(sessionId).disabledAgents },
    };
  }

  /**
   * 后台委派任务结束：把结果作为一条用户消息注入 CLI，模型据此收到通知。
   * 只有固定结果编号经信箱持久受理后才移出 pending；任何失败（缺 cwd、进程正在关闭、受理失败）都保留在持久化待投队列中。
   * 服务重启后续跑完成的任务也允许自动拉起主会话进程并投递通知（allowSpawn: true）。
   */
  private async notifyDelegate(id: string, n: DelegateNotification, opts?: { fromRestart?: boolean }): Promise<void> {
    if (this.shuttingDown || this.coordinator.isDraining(id) || this.coordinator.isHolding(id)) return;
    if (opts?.fromRestart) return this.flushPending(id, { allowSpawn: true });
    await this.deliverNotification(id, n, { allowSpawn: true });
  }

  /** 后台委派用量 / 时长越过阈值：只发给还活着的主会话进程，送不到就丢弃（结束时仍有完成通知） */
  private notifyDelegateProgress(id: string, text: string): void {
    if (this.controlledOwner(id)) return;
    if (this.activeHandoffs.has(id)) return;
    if (this.shuttingDown || this.coordinator.isDraining(id) || this.coordinator.isHolding(id) || this.isQuotaCompactActive(id)) return;
    const r = this.runners.get(id);
    if (!r?.alive) return;
    const failed = (e: unknown) => console.warn(`[manager] 委派进度提醒注入失败 (${id.slice(0, 8)}):`, e instanceof Error ? e.message : e);
    try {
      this.checkRunnerAccount(id, r);
      void r.inject(text)?.catch(failed);
    } catch (e) { failed(e); }
  }

  private async deliverNotification(id: string, n: DelegateNotification, opts: { allowSpawn: boolean }): Promise<boolean> {
    const jobs = this.delegateJobs.get(id);
    const blocked = () => this.activeHandoffs.has(id) || this.shuttingDown || this.coordinator.isDraining(id) ||
      this.coordinator.isHolding(id) || this.isQuotaCompactActive(id);
    if (blocked()) return false;
    // 自动完成和重发共用同一受理/签收路径；未挂接或已撤销时保留原件，不拉起父会话。
    if (jobs?.assignment) return jobs.assignment.notify(n);
    if (this.controlledOwner(id)) return false;
    const accepted = await this.entries.delegate(id, n, opts);
    // 送入邮箱尚在等待时可能已从状态同步读到 EOF，回执此刻才出现。
    if (accepted && n.resultId && jobs?.readBeforeAck(n)) this.completeDelegateResult(id, n.resultId);
    return accepted;
  }


  /** 依次补发该会话待送达的委派通知（含服务重启恢复 / 续跑完成的通知） */
  private async flushPending(id: string, opts: { allowSpawn: boolean }): Promise<void> {
    if (this.activeHandoffs.has(id)) return;
    if (this.shuttingDown || this.coordinator.isDraining(id) || this.coordinator.isHolding(id) || this.isQuotaCompactActive(id)) return;
    const active = this.flushing.get(id);
    if (active) {
      // 只合并弱轮期间的拉起请求，强轮失败不能触发同级重试。
      if (!active.allowSpawn && opts.allowSpawn) active.upgrade = true;
      return;
    }
    const jobs = this.peekJobs(id);
    if (!jobs) return;
    const list = jobs.pendingNotifications();
    if (list.length === 0) return;
    const round = { allowSpawn: opts.allowSpawn, upgrade: false };
    this.flushing.set(id, round);
    try {
      try {
        await jobs.flushPersist(true);
      } catch (error) {
        console.warn('[delegate] 补投前保存失败，保留待投通知', error);
        return;
      }
      for (const item of list) {
        try {
          if (!await jobs.canRedeliver(item.n)) continue;
        } catch (error) {
          console.warn('[delegate] 无法确认结果可读，保留待投通知', error);
          continue;
        }
        if (this.shuttingDown || this.activeHandoffs.has(id) || this.delegateJobs.get(id) !== jobs ||
            this.coordinator.isDraining(id) || this.coordinator.isHolding(id) || this.isQuotaCompactActive(id)) return;
        const ok = await this.deliverNotification(id, item.n, { allowSpawn: opts.allowSpawn });
        if (!ok) {
          if (!opts.allowSpawn && !this.runners.get(id)) continue;
          break;
        }
      }
    } finally {
      this.flushing.delete(id);
      // 等代理或目录时可能恰好完成并取消了一次交接，旧快照没有这期间新增的结果。
      if (this.delegateJobs.get(id) === jobs && (round.upgrade || jobs.pendingNotifications().some(item => !list.includes(item)))) {
        void this.flushPending(id, { allowSpawn: true });
      }
    }
  }

  /** 本机句柄点查，不唤醒引擎；没有可核对的回执就返回未知。 */
  promptReceipt(id: string, messageId: string) {
    return this.dual.local.registry.peekLocal(id)?.receiptTrace(messageId) ?? null;
  }

  /**
   * 本应用当前会追加到系统提示词的各段（按当前配置计算，供系统提示词查看切段、无记录时重拼）。
   * 与 runner 启动时的取值可能不同（启动后改过设置），切段时找不到的段会被跳过。
   */
  appPromptParts(id: string): PromptSegment[] {
    const profile = this.profileOf(id);
    const runner = this.runners.get(id);
    const engine = runner?.engine ?? this.sessionStore.knownEngineId(id) ?? 'claude';
    const disable = this.denyForSession(id, profile, engine)
      .map(canonicalCosyeeToolName)
      .filter((n) => !isLockedTool(n, engine));
    const cwd = runner?.cwd ?? this.cwdOf.get(id);
    const account = this.sessionAccount(id);
    // 已启动的会话复用实际授权和路线判断，不把磁盘上存在但不可用的角色算作 Ultra 的触发条件。
    const jobs = this.delegateJobs.get(id);
    const agents = runner && jobs && cwd ? jobs.eligibleAgents(appDelegateContext({
      cwd, account: account ?? undefined, disabledAgents: () => profile.disabledAgents,
      delegateBackends: this.delegateBackends, delegateAccounts: this.delegateAccounts,
      delegateDefaultAccounts: this.delegateDefaultAccounts, accountMaxRuns: this.accountMaxRuns,
      subagents: () => profile.subagents,
    }, runner.config)) : undefined;
    // 预览只反映会话当前配置与技能设置，不模拟 unattended 与请求级 policy。
    return composeMainPrompt({
      engine,
      executionMode: this.store?.executionMode(id).effective,
      toolsPolicy: { disable },
      notesDir: id && this.decisionStore ? () => this.decisionStore!.notesDir(id, cwd) : undefined,
      agents,
      disabledAgents: profile.disabledAgents,
      peer: this.peerPromptOf(id),
      caveman: this.cavemanLevel?.() ?? null,
      evolveEnabled: this.evolve?.enabled ?? true,
      cwd,
      configDir: account?.dir ?? undefined,
      pluginDir: this.pluginDir?.() ?? undefined,
      skillOverrides: this.skillModes(id, cwd ?? null),
      capabilities: this.capabilities?.get(id),
    }).segments;
  }

  private peerPromptOf(id: string): string {
    const machine = this.sessionStore.peer(id)?.machine?.trim();
    if (!machine) return '';
    return eventText('collaboration/peer', 'system', 'main', { 'fact:machine': machine });
  }

  /** 某个账号的 claude 进程数归零（退出 / 空闲回收）时通知账号管理补做 MCP 同步；不影响退出流程 */
  private noteAccountProcessesGone(accountId: string | null): void {
    if (!accountId || this.shuttingDown || this.processCount(accountId) > 0) return;
    try {
      this.accounts?.onProcessesIdle?.(accountId);
    } catch { /* ignore */ }
  }

  private knownBinding(id: string, cwd?: string): SessionEngineBinding {
    return this.sessionStore.resolveExistingBinding(id, { cwd: cwd ?? this.cwdOf.get(id) });
  }

  /** 会话绑定的主引擎（已有会话先经 resolveExistingBinding 确认，绝不在绑定损坏/暂不可读时当 Claude 续跑） */
  engineIdOf(id: string, cwd?: string): EngineId {
    return this.knownBinding(id, cwd).engine;
  }

  /** 会话最近一次配置（configs 或存活引擎内存；没有返回 null） */
  sessionConfigOf(id: string): SessionConfig | null {
    return this.sessionStore.configOf(id) ?? this.runners.get(id)?.config ?? null;
  }

  private bindRunnerAccount(id: string, runner: V2MainEngine) {
    if (runner.accountId) this.bindDeliveryAccount(id, this.engineIdOf(id), runner.accountId);
  }

  private deliveryAccount(id: string, engine: EngineId) {
    return this.sessionAccount(id)?.id ?? (engine === 'claude' ? DEFAULT_ID : undefined);
  }

  private bindDeliveryAccount(id: string, engine: EngineId, accountId: string) {
    // 发送回调可能已切换绑定，旧实例不能覆盖新选择。
    if (engine !== 'claude' || !this.accounts || this.accounts.boundAccount?.(id)) return;
    this.sessionStore.bind(id, { engine, accountId });
  }

  // 只在运行入口拦截。摘要、历史和手动换号仍可使用原绑定。
  private missingClaudeBinding(id: string, runningId?: string | null): boolean {
    if (this.engineIdOf(id) !== 'claude' || !this.accounts) return false;
    const state = this.accounts.sessionAccountState?.(id);
    if (state?.missing) return true;
    const bound = this.accounts.boundAccount?.(id);
    if (!bound) return false;
    if (runningId !== undefined && runningId !== bound) return true;
    return state ? state.id !== bound : this.accounts.validateTarget?.(bound)?.ok === false;
  }

  private requireSessionBinding(id: string, runningId?: string | null): void {
    if (this.missingClaudeBinding(id, runningId)) throw new HttpError(409, ACCOUNT_UNAVAILABLE);
  }

  /** 定时任务只占用本次实际执行的账号。null 表示拒绝，undefined 留给未指定账号的后端或旧调用方。 */
  acquireAgentAccount(backend: DelegateBackendId, requested?: string, sessionId?: string): (ScheduledAccount & AccountUseLease) | null | undefined {
    if (!this.useAccount && (backend !== 'claude' || !this.accounts)) return;
    const family = familyForBackend(backend);
    if (!family) return null;
    let lease: AccountUseLease | undefined;
    try {
      let bound: string | null = null;
      let accountId = requested;
      if (backend === 'claude') {
        if (!sessionId || !this.accounts || this.engineIdOf(sessionId) !== 'claude' ||
            this.activeAccountSwitches.has(sessionId) || this.isQuotaCompactActive(sessionId)) return null;
        bound = this.accounts.boundAccount?.(sessionId) ?? null;
        if (bound && requested && bound !== requested) return null;
        accountId = bound || requested || this.resolveClaudeAccount(sessionId)?.id;
        if (!accountId) return null;
        const runner = this.runners.get(sessionId);
        if (runner && (runner.engine !== 'claude' || runner.accountId !== accountId)) return null;
        if (runner) this.checkRunnerAccount(sessionId, runner);
        else if (bound) this.requireSessionBinding(sessionId, accountId);
      }
      if (!accountId) return;
      if (this.useAccount) {
        const acquired = this.useAccount({ family, id: accountId });
        if (!acquired) return null;
        lease = acquired;
      }
      if (backend === 'kirocli' && !this.accounts?.isKiro?.(accountId)) throw new Error(ACCOUNT_UNAVAILABLE);
      if (backend === 'claude' && (this.accounts?.validateTarget?.(accountId)?.ok === false ||
          (bound && sessionId && this.resolveClaudeAccount(sessionId)?.id !== accountId))) throw new Error(ACCOUNT_UNAVAILABLE);
      return { accountId, bound, generation: lease?.generation, release: () => lease?.release() };
    } catch {
      lease?.release();
      return null;
    }
  }

  private resolveClaudeAccount(id: string) {
    if (!this.accounts) return undefined;
    const account = this.accounts.resolve(id);
    const bound = this.accounts.boundAccount?.(id);
    if (!account || (bound && account.id !== bound)) throw new HttpError(409, ACCOUNT_UNAVAILABLE);
    return account;
  }

  private suggestForSession(id: string, account?: string, update?: (pick: StopInfo['suggest'] | null) => void) {
    return account ? this.suggestAccount?.(account, this.engineIdOf(id), this.sessionConfigOf(id)?.model, update) : null;
  }

  private sessionAccount(id: string) {
    const b = this.knownBinding(id);
    return b && b.engine !== 'claude' ? this.engineAccount?.(b.engine, b.accountId) : this.resolveClaudeAccount(id);
  }

  async validateEngineModels(engine: EngineId, choices: { account?: string; model: string; effort?: Effort }[]) {
    if (engine === 'claude') {
      const load = this.accountModels?.loadCliModels;
      if (!load) return;
      for (const account of new Set(choices.map(c => c.account))) {
        const id = account ?? this.accounts?.activeId?.() ?? DEFAULT_ID;
        const models = await load(id, false);
        for (const choice of choices.filter(c => c.account === account)) {
          const model = models.find(m => m.value === choice.model);
          if (!model) throw new HttpError(400, '该账号不支持模型 ' + choice.model);
          if (choice.effort && choice.effort !== 'default' && !model.efforts?.includes(choice.effort)) {
            throw new HttpError(400, `模型 ${choice.model} 不支持强度 ${choice.effort}`);
          }
        }
      }
      return;
    }
    for (const id of new Set(choices.map(c => c.account))) {
      const account = this.engineAccount?.(engine, id);
      if (!account || (id && id !== account.id)) throw new HttpError(400, '账号不存在');
      await this.engineList(account.id, false, engine);
      if (this.engineAccount?.(engine, id)?.id !== account.id) throw new HttpError(400, '账号不存在');
      const models = this.modelLists.get(engine + ':' + account.id);
      const blocked = models?.length ? undefined : this.modelBlocks.get(engine + ':' + account.id);
      if (blocked) throw new HttpError(409, blocked);
      for (const choice of choices) {
        if (choice.account !== id) continue;
        if (!models?.some(m => m.id === choice.model)) throw new HttpError(400, '该账号不支持模型 ' + choice.model);
        if (choice.effort !== undefined) {
          try {
            validateEngineConfig(engine, { model: choice.model, effort: choice.effort }, models);
          } catch (e) {
            throw new HttpError(400, e instanceof Error ? e.message : String(e));
          }
        }
      }
    }
  }

  /** 取模型失败时返回空列表；账号缺配置就记下原因，选模型时才能告诉用户缺什么。其他错误可能带上游原文，不记。 */
  private async modelsOrBlock(key: string, load: Promise<EngineModelInfo[]> | undefined): Promise<EngineModelInfo[] | undefined> {
    try {
      const models = await load;
      this.modelBlocks.delete(key);
      return models;
    } catch (error) {
      this.noteModelBlock(key, error);
      return [];
    }
  }

  private noteModelBlock(key: string, error: unknown): void {
    const detail = error instanceof EngineFault ? error.error.detail : undefined;
    if (detail && typeof detail === 'object' && 'setup' in detail && detail.setup) this.modelBlocks.set(key, (error as EngineFault).message);
    else this.modelBlocks.delete(key);
  }

  private async boundPiConfig(accountId: string, model: string): Promise<SessionConfig | undefined> {
    const account = this.engineAccount?.('pi', accountId);
    if (!account?.dir || account.id !== accountId || !this.engineLoggedIn?.('pi', accountId)) return;
    // 显式新建不能使用展示用的旧目录，也不向跨机调用方开放强刷。
    // 同账号并发首发共用一次查询，避免各自递增目录序号、使先发请求失效。
    let load = this.boundPiLoads.get(accountId);
    if (!load) {
      load = this.engineList(accountId, false, 'pi', true).finally(() => this.boundPiLoads.delete(accountId));
      this.boundPiLoads.set(accountId, load);
    }
    const [list] = await load;
    const meta = list?.models.find(m => m.id === model);
    if (!meta || this.engineAccount?.('pi', accountId)?.dir !== account.dir) return;
    return { engine: 'pi', model, effort: pickPiEffort(meta) };
  }

  async engineList(account?: string, refresh = false, engine?: EngineId, strictPi = false): Promise<EngineListEntry[]> {
    const selected: readonly EngineId[] = engine === undefined ? MAIN_ENGINE_IDS : [engine];
    const acp = (id: AcpEngineId, name: string) => ({ name, caps: mainCaps(id), load: async () => {
      const row = this.engineAccount?.(id, account);
      if (!row || (account && row.id !== account)) return [];
      const key = id + ':' + row.id;
      const cached = this.accountModels?.persisted ? this.accountModels.persisted(id, row.id) : this.modelLists.get(key);
      if (cached) this.modelLists.set(key, cached);
      else this.modelLists.delete(key);
      // 取模型要启动命令行，汇总查询只给已有的
      if ((cached && !refresh) || engine === undefined) return cached ?? [];
      const seq = (this.modelRequests.get(key) ?? 0) + 1;
      this.modelRequests.set(key, seq);
      const models = await this.modelsOrBlock(key, this.acpModels?.(id, row.id, refresh));
      if (this.engineAccount?.(id, account)?.id !== row.id) return [];
      if (models?.length && this.modelRequests.get(key) === seq) this.modelLists.set(key, models);
      return this.modelLists.get(key) ?? [];
    } });
    const entries = {
      claude: { name: 'Claude', caps: mainCaps('claude'), load: async () => {
        const claudeId = account ?? this.accounts?.activeId?.() ?? this.accounts?.resolve('').id ?? DEFAULT_ID;
        const list = engine && this.accountModels?.loadCliModels
          ? await this.accountModels.loadCliModels(claudeId, refresh)
          : this.accountModels?.cliModels?.(claudeId);
        return list?.map(m => ({
          id: m.value, name: m.displayName,
          ...(m.efforts !== undefined ? { efforts: m.efforts } : {}),
          ...(m.defaultEffort !== undefined ? { defaultEffort: m.defaultEffort } : {}),
          ...(m.effortDescriptions !== undefined ? { effortDescriptions: m.effortDescriptions } : {}),
          ...(m.unsupportedEfforts !== undefined ? { unsupportedEfforts: m.unsupportedEfforts } : {}),
        })) ?? [];
      } },
      agy: { name: 'Agy', caps: mainCaps('agy'), load: async () => {
        const agy = this.engineAccount?.('agy', account);
        if (account && agy?.id !== account) return [];
        if (!agy) return [];
        const key = 'agy:' + agy.id;
        const models = await this.modelsOrBlock(key, this.agyModels?.(agy.id, refresh));
        if (models?.length) this.modelLists.set(key, models);
        return this.modelLists.get(key) ?? [];
      } },
      codex: { name: 'Codex', caps: mainCaps('codex'), load: async () => {
        const codex = this.engineAccount?.('codex', account);
        if (!codex || (account && codex.id !== account)) return [];
        const key = 'codex:' + codex.id;
        const cached = this.accountModels?.persisted ? this.accountModels.persisted('codex', codex.id) : this.modelLists.get(key);
        if (cached) this.modelLists.set(key, cached);
        else this.modelLists.delete(key);
        if (cached && !refresh) return cached;
        const seq = (this.modelRequests.get(key) ?? 0) + 1;
        this.modelRequests.set(key, seq);
        const models = await this.modelsOrBlock(key, this.codexModels?.(codex.id, refresh));
        if (this.engineAccount?.('codex', account)?.id !== codex.id) return [];
        if (models?.length && this.modelRequests.get(key) === seq) this.modelLists.set(key, models);
        return this.modelLists.get(key) ?? [];
      } },
      pi: { name: 'Pi', caps: mainCaps('pi'), load: async () => {
        const pi = this.engineAccount?.('pi', account);
        if (!pi || (account && pi.id !== account)) return [];
        const key = 'pi:' + pi.id;
        const seq = (this.modelRequests.get(key) ?? 0) + 1;
        this.modelRequests.set(key, seq);
        let models: EngineModelInfo[] | undefined;
        try {
          models = await this.piModels?.(pi.id, refresh);
          this.modelBlocks.delete(key);
        } catch (error) {
          this.noteModelBlock(key, error);
          // 自动同步失败不能把旧目录当作本次刷新成功；保留缓存供普通读取回退。
          const mgmt = error instanceof PiModelManagementError ? error
            : error instanceof Error && error.cause instanceof PiModelManagementError ? error.cause : null;
          if (refresh && mgmt) throw new HttpError(502, mgmt.message);
        }
        if (this.engineAccount?.('pi', account)?.id !== pi.id) return [];
        if (strictPi && (!models || this.modelRequests.get(key) !== seq)) return [];
        if (models && this.modelRequests.get(key) === seq) this.modelLists.set(key, normalizePiModels(models));
        return this.modelLists.get(key) ?? [];
      } },
      codebuddy: acp('codebuddy', 'CodeBuddy'),
      dsh: acp('dsh', 'DeepSeek Harness'),
      kirocli: acp('kirocli', 'Kiro CLI'),
    };
    return Promise.all(selected.map(async id => {
      const { name, caps: base, load } = entries[id];
      const { models, ...caps } = { ...base, models: load };
      return { id, name, caps, models: await models() };
    }));
  }

  /** 仅内部装配。未接入持久归属的普通 gate 不得创建或续投。 */
  hubOwnerPort(store: TaskStore, gate?: ManagerGate) {
    const owners = gate?.openManager?.((grant, conflict) => { this.checkHubOwner(grant, conflict); });
    this.assignmentStore = store;
    const { mailbox, store: engine } = this.dual.local;
    const existing = (id: string) => {
      if (!owners || !gate?.ready?.() || this.shuttingDown) return;
      const task = store.bySession(id);
      if (!task) return;
      const role = task.owners.analyst === id ? 'analyst' : task.owners.architect === id ? 'architect' : undefined;
      const grant = role && owners.gate.authorize(task, role, 'existing');
      if (grant?.action === 'resume' && grant.sessionId === id && grant.generation && grant.tree) return grant;
    };
    if (owners) gate?.bindRunners?.({
      existing,
      registered: runner => !!gate.ready?.() && !this.shuttingDown && this.runners.get(runner.sessionId) === runner,
      ordinary: id => !this.controlledOwner(id) && !engine.hasManagedSession(id) && !store.bySession(id),
      active: (id, instance) => {
        const current = this.dual.local.registry.peekLocal(id);
        return !!current && current === instance && engine.matchesSession(current.record) && engine.hasManagedSession(id);
      },
    });
    const takeover = (grant: OwnerGrant) => {
      const id = grant.sessionId;
      if (!gate?.letter || !grant.generation || !grant.tree || !this.coordinator.recovery.recoveryStarted ||
          this.coordinator.recovery.busy(id) || this.replacingRunner.has(id) || this.retrying.has(id)) return false;
      return mailbox.takeOwner(id, (message, text) => {
        const live = existing(id);
        return !!live && live.generation === grant.generation && live.tree === grant.tree && live.taskId === grant.taskId &&
          live.role === grant.role && live.accountId === grant.accountId && gate.letter?.(live, message) === text;
      });
    };
    if (owners) gate?.onRecovery?.(async () => {
      await this.coordinator.recovery.ownerChecksDone();
      if (!gate.ready?.() || this.shuttingDown) return;
      for (const id of mailbox.pendingSessions()) {
        try {
          if (!mailbox.ownerHeld(id) || mailbox.hasBlockedDelivery(id)) continue;
          const grant = existing(id);
          if (grant) takeover(grant);
        } catch { /* 该会话保留原件，不阻塞其他负责人的核验。 */ }
      }
    });
    return createOwnerPort(store, {
      ensure: grant => {
        if (grant.action === 'resume') { this.checkHubOwner(grant); return; }
        if (!owners || !this.store) throw new Error(ACCOUNT_UNAVAILABLE);
        const state = this.store;
        return owners.create(grant, async () => {
          this.checkHubOwner(grant);
          engine.markManagedSession(grant.sessionId);
          this.createDraft(grant.sessionId, grant.cwd, grant.config, grant.accountId);
          this.sessionStore.bind(grant.sessionId, { engine: 'claude', accountId: grant.accountId });
          await state.idle();
          if (!this.sessionStore.configOf(grant.sessionId)) throw new Error(ACCOUNT_UNAVAILABLE);
        });
      },
      submit: (grant, msgId, text) => {
        const config = this.checkHubOwner(grant);
        // 不经过用户首发偏好记录，也不经过 sendInternal 的斜杠命令分支。
        if (gate?.letter?.(grant, msgId) !== text) throw new Error(ACCOUNT_UNAVAILABLE);
        const managed = engine.hasManagedSession(grant.sessionId);
        if (managed && !takeover(grant)) throw new Error(ACCOUNT_UNAVAILABLE);
        return this.submitInternal(grant.sessionId, grant.cwd, text, config,
          { msgId, source: 'system', preserveBinding: true }, false, managed);
      },
      state: (id, msgId) => {
        const mailbox = this.dual.local.mailbox;
        return this.shuttingDown || mailbox.isIsolated(id) ? 'unknown' : mailbox.messageState(id, msgId);
      },
    }, owners && gate ? {
      authorize: (task, role, purpose) => gate.ready?.() === true ? owners.gate.authorize(task, role, purpose) : undefined,
      provesAbsent: (id, msgId) => {
        const mailbox = this.dual.local.mailbox;
        return gate.ready?.() === true && owners.gate.provesAbsent?.(id, msgId) === true && !this.hasPendingSessionWork(id) &&
          !this.replacingRunner.has(id) && !this.dual.hasOwner(id) && !mailbox.isIsolated(id) &&
          !mailbox.hasBlockedDelivery(id) && mailbox.messageState(id, msgId) === 'absent';
      },
    } : undefined);
  }

  // 普通 locateSync 允许跳过不可读目录，不能用于证明 UUID 未使用。
  private hubTranscript(id: string, cwd: string, targetDir: string | null) {
    if (!this.store) return 'indeterminate';
    try {
      const dirs = this.store.state.accounts.list.map(account => account.dir);
      if (targetDir !== null) dirs.push(targetDir);
      const bound = this.resolveClaudeAccount(id);
      if (!bound) return 'indeterminate';
      if (bound.dir !== null) dirs.push(bound.dir);
      if (dirs.some(dir => !path.isAbsolute(dir))) return 'indeterminate';
      const roots = new Set([path.join(baseClaudeHome(), 'projects'), path.join(cosyeeHome(), 'engine-projects'),
        ...dirs.map(dir => path.join(dir, 'projects'))]);
      const scanned = new Set<string>();
      const expected = encodeCwdCandidates(cwd);
      let found = false;
      for (const root of roots) {
        // 仅缺失的根可略过。悬空链接、列举失败及扫描中途消失均不能证明为空。
        if (!path.isAbsolute(root)) return 'indeterminate';
        if (!fs.lstatSync(root, { throwIfNoEntry: false })) continue;
        const real = fs.realpathSync.native(root);
        if (scanned.has(real)) continue; // 额外账号通常通过链接共享默认 projects。
        scanned.add(real);
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
          const dir = path.join(root, entry.name);
          if (!entry.isDirectory() && !(entry.isSymbolicLink() && fs.statSync(dir).isDirectory())) continue;
          const file = fs.lstatSync(path.join(dir, `${id}.jsonl`), { throwIfNoEntry: false });
          if (!file) continue;
          if (!file.isFile()) return 'indeterminate';
          if (!expected.includes(entry.name)) return 'conflict';
          found = true;
        }
      }
      return found ? 'present' : 'absent';
    } catch { return 'indeterminate'; }
  }

  private checkHubOwner({ sessionId: id, accountId, cwd, config, action }: OwnerGrant, confirmedConflict?: () => never) {
    this.checkNotPurging(id);
    const accounts = this.accounts;
    if (this.shuttingDown || this.sessionStore.isUnreadable() || !accounts?.boundAccount || accounts.activeId?.() !== accountId ||
        accounts.directoryReady?.(id) || this.isQuotaCompactActive(id) ||
        this.activeAccountSwitches.has(id) || this.switchLoading.has(id) || this.activeHandoffs.has(id) ||
        this.dual.local.mailbox.isIsolated(id)) throw new Error(ACCOUNT_UNAVAILABLE);
    const target = accounts.validateTarget?.(accountId);
    if (!target?.ok) throw new Error(ACCOUNT_UNAVAILABLE);
    const opening = this.dual.local.mailbox.opening(id);
    const runner = this.runners.get(id);
    const record = this.dual.record(id);
    const known = this.cwdOf.get(id);
    if (action === 'create') {
      if (this.dual.local.store.hasManagedSession(id) || opening || runner || record || known || this.drafts.has(id) || this.sessionStore.configOf(id) || accounts.boundAccount(id) ||
          this.sessionStore.hasEngineBinding(id) || this.profiles.isBound(id) || this.dual.hasOwner(id) || this.dual.hasAnyTurn(id) ||
          this.hubTranscript(id, cwd, target.dir) !== 'absent') throw new Error('负责人会话未证实为空');
      if (this.dual.local.mailbox.hasOutstanding(id) || this.replacingRunner.has(id)) throw new Error(ACCOUNT_UNAVAILABLE);
      return config;
    }
    const cold = !(known || runner || opening || record);
    if (cold && !confirmedConflict) throw new Error('负责人会话未确认');
    if ((known !== undefined && known !== cwd) ||
        (runner && (runner.cwd !== cwd || runner.engine !== 'claude' || runner.accountId !== accountId)) ||
        (record && (record.cwd !== cwd || record.account.machine !== 'local' || record.account.type !== 'claude' ||
          record.account.accountId !== accountId)) || (opening && (opening.cwd !== cwd || opening.machine !== 'local' ||
          opening.engine !== 'claude' || opening.accountId !== accountId))) {
      confirmedConflict?.();
      throw new Error('负责人会话环境不匹配');
    }
    const binding = this.knownBinding(id, cwd);
    if (binding.engine !== 'claude' || binding.accountId !== accountId) {
      confirmedConflict?.();
      throw new Error(ACCOUNT_UNAVAILABLE);
    }
    if (accounts.boundAccount(id) !== accountId ||
        this.deliveryAccount(id, 'claude') !== accountId) throw new Error(ACCOUNT_UNAVAILABLE);
    this.validateSessionConfig(id, config);
    if (cold && confirmedConflict) {
      // 只补尚未开场的草稿。已有转录而无运行记录时不猜测其归属。
      const disk = this.hubTranscript(id, cwd, target.dir);
      if (disk === 'conflict') confirmedConflict();
      if (disk !== 'absent') throw new Error('负责人转录归属未确认');
      if (!this.sessionStore.configOf(id) || this.drafts.has(id) || this.profiles.isBound(id) ||
          this.dual.hasOwner(id) || this.dual.hasAnyTurn(id) || this.replacingRunner.has(id) ||
          this.hasPendingSessionWork(id)) throw new Error(ACCOUNT_UNAVAILABLE);
      this.cwdOf.set(id, cwd);
      this.drafts.add(id);
    }
    return config;
  }

  createDraft(id: string, cwd: string, config: SessionConfig, account?: string) {
    const created = beginSpan('session.create', { operationId: randomUUID() });
    this.validateSessionConfig(id, config, true, account);
    this.sessionStore.setConfig(id, config);
    this.cwdOf.set(id, cwd);
    this.drafts.add(id);
    created?.();
  }

  validateSessionConfig(id: string, config: SessionConfig, draft = false, accountId?: string) {
    if (this.isQuotaCompactActive(id)) {
      if (draft) throw new Error('会话正在压缩并切回原账号');
      const engine = this.engineIdOf(id);
      if (config?.engine && config.engine !== engine) throw new Error('不能更换已有会话引擎');
      validateEngineConfig(engine, config);
      return engine;
    }
    const isExisting = !draft || this.sessionStore.hasEngineBinding(id) ||
      (this.runners.has(id) && !this.drafts.has(id)) ||
      this.profiles.isBound(id) || this.dual.hasAnyTurn(id) || !!this.sessions?.locateSync?.(id);
    const old = isExisting || this.sessionStore.isUnreadable() ? this.knownBinding(id) : undefined;
    const bound = old?.engine ?? 'claude';
    const engine = config?.engine === undefined ? bound : config.engine;
    if (!isMainEngineId(engine)) throw new Error('engine 不合法');
    const changingEngine = engine !== bound;
    if (changingEngine) {
      const reverted = draft && this.revertedDrafts.has(id) && this.drafts.has(id) && !old?.nativeId;
      if (!draft || (this.sessionStore.hasEngineBinding(id) && !reverted) || (this.runners.has(id) && !this.drafts.has(id)) ||
          this.profiles.isBound(id) || this.dual.hasAnyTurn(id) || this.sessions?.locateSync?.(id)) {
        throw new Error('不能更换已有会话引擎');
      }
      // 旧实例关闭前还可能落库一个回合；确认退出后才能改绑草稿。
      if (this.dual.hasOwner(id)) throw new Error('旧会话尚未退出，暂时无法更换引擎');
    }
    const requestedAccount = draft ? accountId ?? (changingEngine ? undefined : old?.accountId) : old?.accountId;
    const account = engine === 'claude' ? null : this.engineAccount?.(engine, requestedAccount);
    validateEngineConfig(engine, config, account ? this.modelLists.get(engine + ':' + account.id) : undefined);
    if (draft) {
      if (engine === 'claude') {
        if (changingEngine) this.sessionStore.unbind(id, 'engine');
        if (!isExisting) this.sessionStore.bind(id, { engine: 'claude' });
      } else {
        if ((requestedAccount && requestedAccount !== account?.id) ||
            (!changingEngine && old?.accountId && old.accountId !== account?.id && (old.nativeId || this.profiles.isBound(id)))) {
          throw new EngineUnavailableError('引擎账号不可用');
        }
        this.sessionStore.bind(id, { ...(changingEngine ? {} : old), engine, accountId: account?.id });
      }
    }
    return engine;
  }

  private createEngine(id: string, cwd: string, isNew: boolean, config: ClientMsgConfig, probe: boolean): V2MainEngine {
    this.checkNotPurging(id);
    if (isNew && !this.sessionStore.hasEngineBinding(id) && this.sessionStore.isRebuilt()) {
      this.sessionStore.bind(id, { engine: 'claude' });
    }
    const binding = this.knownBinding(id, cwd);
    const engine = binding.engine;
    if (engine === 'claude') return this.createRunner(id, cwd, isNew, config, probe);
    if (engine === 'pi' && !binding?.accountId) throw new EngineUnavailableError('Pi 会话缺少账号绑定');
    const account = this.engineAccount?.(engine, binding?.accountId);
    if (!account || (binding?.accountId && binding.accountId !== account.id)) throw new EngineUnavailableError('引擎账号不可用');
    if (!account.dir) throw new EngineUnavailableError('账号目录不可用');
    const lease = this.acquireRunnerUse(engine, account.id);
    try {
      if (isNew && !this.profiles.isBound(id)) this.drafts.add(id);
      const runner: V2MainEngine = this.buildRunner(id, cwd, isNew, config, probe, init =>
        this.buildDual(init, engine, account.id, binding?.nativeId, nativeId => {
          if (this.useAccount && this.runners.get(id) !== runner) return;
          const current = this.knownBinding(id);
          if (current?.engine !== engine || (current.accountId && current.accountId !== account.id)) return;
          this.sessionStore.bind(id, { engine, nativeId, accountId: account.id });
        }), account);
      this.prepareEngine(id, runner);
      if (lease) this.runnerUses.set(runner, lease);
      return runner;
    } catch (e) {
      lease?.release();
      throw e;
    }
  }

  private createRunner(id: string, cwd: string, isNew: boolean, config: ClientMsgConfig, probe: boolean): V2MainEngine {
    this.requireSessionBinding(id);
    // 仅注入占用时也要显式使用默认目录，不能让 undefined 跟随全局活动目录。
    const account = this.resolveClaudeAccount(id) ?? (this.useAccount ? { id: DEFAULT_ID, dir: null } : undefined);
    const lease = this.acquireRunnerUse('claude', account?.id ?? DEFAULT_ID);
    try {
      const runner = this.prepareClaudeRunner(id, cwd, isNew, config, probe, account);
      if (lease) this.runnerUses.set(runner, lease);
      return runner;
    } catch (e) {
      lease?.release();
      throw e;
    }
  }

  private acquireRunnerUse(engine: EngineId, id: string): AccountUseLease | undefined {
    if (!this.useAccount) return;
    try {
      const family = familyForBackend(engine);
      const lease = family && this.useAccount({ family, id });
      if (lease) return lease;
    } catch { /* 统一拒绝，避免暴露存储错误 */ }
    throw new HttpError(409, ACCOUNT_UNAVAILABLE);
  }

  private checkRunnerAccount(id: string, runner: V2MainEngine): void {
    this.requireSessionBinding(id, runner.accountId);
    if (!this.useAccount) return;
    const held = this.runnerUses.get(runner);
    const binding = this.knownBinding(id);
    if (!held || runner.exited || !runner.accountId || runner.engine !== (binding?.engine ?? 'claude') ||
        (runner.engine !== 'claude' && binding?.accountId && binding.accountId !== runner.accountId)) {
      throw new HttpError(409, ACCOUNT_UNAVAILABLE);
    }
    const current = this.acquireRunnerUse(runner.engine, runner.accountId);
    try {
      if (current?.generation !== held.generation) throw new HttpError(409, ACCOUNT_UNAVAILABLE);
    } finally {
      current?.release();
    }
  }

  private releaseRunnerUse(runner: V2MainEngine): void {
    const lease = this.runnerUses.get(runner);
    this.runnerUses.delete(runner);
    lease?.release();
  }

  /** 占用随退出回调释放，这里只负责让它退出 */
  private failedStart(runner: V2MainEngine): void {
    if (!runner.alive && this.runners.get(runner.sessionId) === runner) this.runners.delete(runner.sessionId);
    runner.shutdown();
  }

  private prepareClaudeRunner(id: string, cwd: string, isNew: boolean, config: ClientMsgConfig, probe: boolean, account: RunnerInit['account']): V2MainEngine {
    if (isNew && !this.profiles.isBound(id)) this.drafts.add(id);
    if (account && this.accounts) {
      if (this.processCount(account.id, 'claude') === 0) {
        try {
          this.accounts.prepare(account.id);
        } catch { /* 不影响启动 */ }
      } else {
        try {
          this.accounts.syncFromSubagent?.(account.id);
        } catch { /* 不影响启动 */ }
      }
    }
    const accountId = account?.id ?? DEFAULT_ID;
    const sameGeneration = captureClaudeGeneration(accountId, this.claudeGeneration);
    const isCurrentQuota = sameGeneration && ((): boolean =>
      this.runners.get(id) === runner && runner.accountId === accountId && sameGeneration());
    const accountKind = this.resolveLedgerAccountKind('claude', accountId, account?.dir ?? null);
    const ledgerCollector = new ClaudeSessionCollector({
      isCurrentQuota,
      sessionId: id,
      cwd,
      account: accountId,
      accountKind,
      getEffort: () => this.settingsCache.get(id)?.effort ?? config.effort ?? null,
      locateSession: (sid, c) => this.sessions.locate(sid, c),
      ...(this.onKiroTurnEnd ? { onKiroTurnEnd: this.onKiroTurnEnd } : {}),
      now: this.now,
    });
    const runner = this.buildRunner(id, cwd, isNew, config, probe, init =>
      this.buildDual(init, 'claude', accountId, init.isNew ? undefined : id, nativeId => {
        if (nativeId !== id) throw new Error('Claude 原生会话编号不匹配');
      }), account, ledgerCollector);
    if (isCurrentQuota) this.claudeQuota.set(runner, { current: isCurrentQuota, noted: false });
    return this.prepareEngine(id, runner);
  }

  private buildDual(init: RunnerInit, engine: EngineId, accountId: string,
    nativeId: string | undefined, onNativeId: (nativeId: string) => void) {
    const id = init.sessionId;
    return this.dual.create({
      engine, init: { ...init, decisions: this.decisions }, accountId, nativeId, onNativeId,
      deny: () => this.denyForSession(id, this.profileOf(id), engine),
      sendStop: () => this.coordinator.retry.delivery(id),
      onSendFailed: (messageId, error, delivery) => {
        const held = delivery ? delivery.held : this.stops?.get(id) ?? null;
        this.foreground.end(id);
        if (this.shuttingDown) return;
        const cancelled = error && typeof error === 'object' && 'code' in error && error.code === 'CANCELLED';
        const uncertain = this.dual.local.mailbox.hasBlockedDelivery(id);
        this.rejectSend(id, messageId);
        const reason = uncertain ? '投递结果尚未确认，已保留队列并暂停自动重发'
          : error instanceof EngineFault ? error.message : '引擎未能完成发送，请检查会话状态';
        const active = this.activeHandoffs.get(id);
        if (active?.writerMessageId === messageId && active.writer === this.runners.get(id)) {
          this.handoffs.failHandoff(id, active, cancelled && !uncertain ? '交接整理已取消' : reason);
        }
        if (this.coordinator.isDraining(id) || (cancelled && !uncertain)) return;
        const owner = this.sendFailureOwner(id, held);
        if (owner === undefined) { this.emitQueue(id); return; }
        if (uncertain) { this.coordinator.retry.undelivered(id, owner); this.emitQueue(id); return; }
        const setup = setupIssueOf(error);
        if (setup && this.stopForSetup(id, reason, setup, owner)) { this.emitQueue(id); return; }
        if (owner?.state === 'retrying') this.onRunnerStopped(id, { kind: 'fatal', reason }, undefined, owner);
        this.emit(id, { t: 'error', message: reason });
        this.emitQueue(id);
      },
      delegateStatus: () => this.peekJobs(id)?.delegateStatus() ?? '',
      onCompression: progress => {
        this.compression.apply(id, progress);
        if (progress.phase === 'done') this.advisors.get(id)?.observeCompact();
        if (progress.phase !== 'done' && progress.phase !== 'failed') return;
        this.foreground.end(id);
        this.quotaCompacts.get(id)?.settle?.(progress.phase === 'failed' ? progress.error ?? '压缩失败' : undefined);
        if (this.compactPaused(id)) return;
        this.activeHandoffs.get(id)?.wake?.();
        this.coordinator.recovery.releaseRecovery(id);
      },
      compactPaused: () => this.compactPaused(id),
      compactAllowed: origin => !this.shuttingDown && (origin === 'quota' || this.coordinator.admit(id, 'compact').action === 'allow'),
      compactRetryAllowed: (runner, record) => {
        if (this.runners.get(id) !== runner || !runner.alive || runner.exited || this.stops?.get(id) || this.hasPendingPrompt(id) ||
            this.dual.local.mailbox.blocksOrdinary(id) || this.dual.local.mailbox.hasBlockedDelivery(id) ||
            !this.matchesMailbox(id, { machine: 'local', engine, accountId, cwd: init.cwd, isNew: false })) return false;
        const progress = this.compression.snapshot(id);
        if (this.compactFlows.has(id) && (progress?.phase !== 'compact' || progress.startedAt !== record.startedAt ||
            progress.origin !== record.origin)) return false;
        return decide(this.coordinator.occupants(id).filter(held => held !== 'compact'), 'compact').action === 'allow';
      },
      manualCompactError: () => {
        if (this.shuttingDown) return '服务正在关闭';
        const decision = this.coordinator.admit(id, 'compact');
        if (decision.action === 'reject') return decision.error;
        if (decision.action === 'wait') return '会话正在更换进程';
      },
      onDelivery: messageId => {
        this.unstarted.delete(id);
        this.settleSend(id, messageId);
      },
      onRewound: () => {
        this.historyRewound(id, init.cwd);
        this.changes.structure(init.cwd);
      },
      onConfigured: (info, result) => this.syncEngineConfigured(info, result),
      onContext: ({ usedTokens, windowTokens }) => {
        // 压缩或回退后引擎还没报新值，旧值不能再用。
        if (usedTokens === null) this.engineContext.delete(id);
        if (usedTokens === null || !windowTokens) return;
        this.engineContext.set(id, { used: usedTokens, window: windowTokens });
        this.advisors.get(id)?.observeContext(usedTokens, windowTokens);
      },
    });
  }

  private prepareEngine(id: string, runner: V2MainEngine) {
    const initNotes = this.pendingInitNotes.get(id);
    if (initNotes && initNotes.length > 0) {
      this.pendingInitNotes.delete(id);
      for (const note of initNotes) runner.addPendingNote(note);
    }
    return runner;
  }

  private createManagedRunner(factory: (init: RunnerInit) => V2MainEngine, init: RunnerInit,
    holder: { owner?: V2MainEngine } = {}): V2MainEngine {
    const { sessionId: id, cwd, account } = init;
    const capabilities = init.capabilities ?? this.openCapabilities(id, cwd, account, () => holder.owner);
    if (!capabilities) return factory(init);
    try {
      if (this.engineIdOf(id) === 'pi' && capabilities.binding.generation === undefined) {
        throw new HttpError(409, 'Pi 账号代次不可用');
      }
      holder.owner = factory({ ...init, capabilities, hooks: {
        ...init.hooks,
        onExit: () => {
          try { capabilities.close(); } finally { init.hooks.onExit(); }
        },
      } });
      return holder.owner;
    } catch (error) {
      if (this.capabilities?.get(id) === capabilities) this.capabilities.forget(id);
      else capabilities.close();
      throw error;
    }
  }

  /** Pi 直接使用账号目录：登录、目录、绑定和当前进程任一变化都立即失效。 */
  private assertPiBinding(id: string, initial: string, dir: string, runner?: V2MainEngine): void {
    const binding = this.knownBinding(id);
    const live = this.engineAccount?.('pi', initial);
    const change = this.activeAccountSwitches.get(id);
    if (this.engineLoggedIn?.('pi', initial) !== true ||
        (change && (change.stage !== 'switching' || change.cancelled || change.to !== initial || change.from === initial)) ||
        binding?.engine !== 'pi' || binding.accountId !== initial || live?.id !== initial || live.dir !== dir ||
        (runner && (!runner.alive || runner.engine !== 'pi' || runner.sessionId !== id ||
          runner.accountId !== initial || this.runners.get(id) !== runner))) {
      throw new HttpError(409, 'Pi 能力目录所属会话或账号已变化');
    }
  }

  /** All filesystem and account bindings are resolved here. Requests can supply only a session id. */
  private openCapabilities(id: string, cwd: string, account: RunnerInit['account'], getRunner?: () => V2MainEngine | undefined) {
    const service = this.capabilities;
    const engine = this.engineIdOf(id);
    if (!service) return;
    if (engine === 'pi' && (!account?.id || !account.dir || !path.isAbsolute(account.dir) || !path.isAbsolute(cwd))) {
      throw new HttpError(409, 'Pi 能力目录缺少账号或项目绑定');
    }
    const initial = account?.id ?? DEFAULT_ID;
    const project = path.resolve(cwd);
    const current = () => {
      const runner = getRunner?.();
      if (engine === 'pi') this.assertPiBinding(id, initial, account!.dir!, runner);
      const live = this.runners.get(id);
      if (this.shuttingDown || (runner && live && runner !== live) ||
          (runner && path.resolve(runner.cwd) !== project) || engine !== this.engineIdOf(id)) {
        throw new HttpError(409, '能力目录所属会话已变化');
      }
      const bound = engine === 'claude' ? this.accounts?.boundAccount?.(id) : this.knownBinding(id)?.accountId;
      if ((bound && bound !== initial) || (runner?.accountId && runner.accountId !== initial) ||
          (engine === 'claude' && this.missingClaudeBinding(id, initial)) ||
          (engine !== 'claude' && this.engineAccount?.(engine, initial)?.id !== initial)) {
        throw new HttpError(409, '能力目录所属账号已变化');
      }
      return {session:id, engine, account:initial, project, environment:'local'};
    };
    const session = service.open({
      current, home: localHome(),
      inventory: { vault: !!(this.vault && this.vaultCards) },
      active: () => !!getRunner?.()?.alive,
      modes: () => this.skills?.get() ?? {},
      policyChanged: () => this.updateSkillContext(id),
      allowed: (kind, name) => {
        if (kind === 'skill') {
          const stored = this.skills?.get() ?? {};
          if (stored[name] === 'off') return false;
          if (isCosyeeSkill(name)) return true;
          return !isUnusableSkill(name, true);
        }
        const canonical = canonicalCosyeeToolName(name);
        return !isHostBlockedTool(canonical, engine) && (isLockedTool(canonical, engine) ||
          !this.profileOf(id).disabledTools.some(n => canonicalCosyeeToolName(n) === canonical));
      },
      native: () => configuredSources(engine, account?.dir),
      plugin: () => this.builtinRoot ?? builtinResourceRoot(),
      status: () => {
        const r = getRunner?.();
        if (!r || !r.alive || r !== this.runners.get(id)) return;
        return engine === 'pi' ? r.toolState : engine === 'claude' ? this.dual.toolState(r) : undefined;
      },
    });
    return session;
  }

  async capabilitySession(id: string, verifiedProject?: string) {
    this.requireId(id);
    this.checkNotPurging(id);
    if (!this.capabilities || this.shuttingDown) throw new HttpError(409, '能力服务不可用');
    if (this.activeAccountSwitches.has(id)) throw new HttpError(409, '会话正在切换账号');
    const existing = this.capabilities.get(id);
    if (existing) return existing;
    const cwd = (await this.cwdOfSession(id)) ?? verifiedProject;
    if (!cwd) throw new HttpError(404, '请先打开一个本机会话');
    this.checkNotPurging(id);
    if (this.shuttingDown || this.activeAccountSwitches.has(id)) throw new HttpError(409, '能力目录所属会话已变化');
    const live = this.capabilities.get(id);
    if (live) return live;
    if (this.runners.get(id)?.alive) throw new HttpError(409, '当前驱动尚未接入');
    const session = this.openCapabilities(id,cwd,this.sessionAccount(id) ?? undefined);
    if (!session) throw new HttpError(409, '当前驱动尚未接入');
    // A management request can precede WS resubscription after the previous runner exited.
    try { this.updateSkillContext(id); }
    catch (error) { session.close(); throw error; }
    return session;
  }

  private buildRunner(id: string, cwd: string, isNew: boolean, config: ClientMsgConfig, probe: boolean,
    factory: (init: RunnerInit) => V2MainEngine, account?: RunnerInit['account'], ledgerCollector: Pick<ClaudeSessionCollector, 'onEvent' | 'dispose'> = {
      onEvent() {}, dispose() {},
    }): V2MainEngine {
    const sessionExists = typeof this.sessions?.locateSync === 'function'
      ? () => !!this.sessions.locateSync(id, cwd, account?.dir)
      : undefined;
    const effectiveNew = isNew || (sessionExists ? !sessionExists() : false);
    const turn = turnObserver();
    let previousStatus: V2MainEngine['status'] = 'idle';
    let turnStop: StopInfo | null | undefined;
    const holder: { owner?: V2MainEngine } = {};
    const capabilities = this.openCapabilities(id, cwd, account, () => holder.owner);
    const init: RunnerInit = {
      drainGate: this.coordinator.openGate(id),
      capabilities,
      sessionId: id,
      cwd,
      account,
      isNew: effectiveNew,
      config,
      probe,
      timings: this.timings,
      claudePath: this.claudePath,
      // 探测进程也要传：它收到消息会直接转正成对话进程
      delegateJobs: this.jobsFor(id),
      ...(this.delegateBackends !== undefined ? { delegateBackends: this.delegateBackends } : {}),
      ...(this.delegateAccounts !== undefined ? { delegateAccounts: this.delegateAccounts } : {}),
      ...(this.delegateDefaultAccounts !== undefined ? { delegateDefaultAccounts: this.delegateDefaultAccounts } : {}),
      ...(this.accountMaxRuns !== undefined ? { accountMaxRuns: this.accountMaxRuns } : {}),
      executionMode: () => this.store?.executionMode(id).effective ?? 'standard',
      disabledAgents: () => this.profileOf(id).disabledAgents,
      subagents: () => this.profileOf(id).subagents,
      profileId: () => this.profileIdOf(id),
      advisor: this.advisorFor(id),
      announced: {
        get: () => this.announced.get(id) ?? null,
        set: (next) => this.announced.set(id, next),
      },
      now: this.now,
      expandText: (text) => capabilities ? capabilities.expand(text)
        : appendSkills(text, (name) => this.manualSkill(id, cwd, name)),
      flagSettings: () => ({ ...this.skillFlagSettings(id, cwd), ...this.toolFlagSettings(id), ...this.compactFlagSettings() }),
      ...(this.pluginDir ? { pluginDir: this.pluginDir } : {}),
      extraEnv: () => {
        const caller = sessionCallerOf(id);
        registerBrowserCaller({ caller, kind: 'session', sessionId: id, label: '' });
        return { ...(this.extraEnv?.() ?? {}), COSYEE_SESSION_ID: id, [BROWSER_CALLER_ENV]: caller };
      },
      ...(this.rtkBin ? { rtkBin: this.rtkBin } : {}),
      ...(this.cavemanLevel ? { cavemanLevel: this.cavemanLevel } : {}),
      peerPrompt: () => this.peerPromptOf(id),
      vaultDeps: this.vault && this.vaultCards ? {
        vault: this.vault, cards: this.vaultCards, currentTurnUserId: () => this.currentTurnUserId(id),
      } : undefined,
      sessionSend: (fromId, args) =>
        this.sendSessionMessage(fromId, args),
      ...(this.evolve ? { evolve: this.evolve } : {}),
      ...(this.promptStore ? { promptStore: this.promptStore } : {}),
      ...(this.decisionStore ? { decisionStore: this.decisionStore } : {}),
      promptCountdown: () => this.promptCountdown?.() ?? DEFAULT_PROMPT_COUNTDOWN,
      hooks: {
        onEvent: (e) => {
          this.emit(id, { t: 'event', sessionId: id, e });
          turn?.event(e);
          this.foreground.observe(id, e);
          ledgerCollector.onEvent(e);
          if (this.peerTurnListener && this.isPeerSession(id)) {
            const uev = e as { type?: unknown; id?: unknown } | null;
            if (uev?.type === 'cosyee_user' && typeof uev.id === 'string' && uev.id) {
              try {
                this.peerTurnListener(id, { kind: 'start', msgId: uev.id });
              } catch { /* ignore */ }
            } else {
              try {
                this.peerTurnListener(id, { kind: 'event', event: e });
              } catch { /* ignore */ }
            }
          }
          const ev = e as { type?: unknown; subtype?: unknown; skills?: unknown; slash_commands?: unknown; tools?: unknown } | null;
          if (ev?.type === 'system' && ev.subtype === 'init' && Array.isArray(ev.skills)) {
            const list = ev.skills.filter((x): x is string => typeof x === 'string');
            this.initSkills.set(id, list);
            capabilities?.initObserved('skill',list);
            if (!this.guestScope(id)) this.initSkillsByCwd.set(cwd, list);
            this.reapplySkillModesAfterInit(id, cwd);
          }
          if (ev?.type === 'system' && ev.subtype === 'init' && Array.isArray(ev.slash_commands)) {
            const list = ev.slash_commands.filter((x): x is string => typeof x === 'string');
            this.initSlash.set(id, list);
            if (!this.guestScope(id)) this.initSlashByCwd.set(cwd, list);
          }
          if (ev?.type === 'system' && ev.subtype === 'init' && Array.isArray(ev.tools)) {
            const list = toolNamesOf(ev.tools, runner.engine);
            if (list.length > 0) {
              const eng = runner.engine ?? 'claude';
              const model = typeof (ev as { model?: unknown }).model === 'string'
                ? String((ev as { model?: unknown }).model)
                : (runner.config?.model ?? this.sessionStore.configOf(id)?.model ?? '');
              this.initTools.set(id, list);
              capabilities?.initObserved('tool',list);
              this.initToolsMeta.set(id, { engine: eng, model });
              if (eng === 'claude') this.tools?.setKnown?.(list);
            }
          }
          // 一条完整的 assistant / user(tool_result) 消息落地后，上下文用量就变了：节流刷新，让右侧面板实时更新
          const type = (e as { type?: unknown } | null)?.type;
          if (type === 'assistant' || type === 'user') this.scheduleLiveContext(runner);
        },
        onStatus: (status, error) => {
          if (status === 'running') {
            if (turnStop === undefined) turnStop = this.stops?.get(id) ?? null;
            turn?.start({ operationId: randomUUID(), turnId: runner.turnId });
          }
          const running = status === 'running' || status === 'starting';
          const other = this.runners.get(id);
          if (other && other !== runner) return;
          if (!running) this.browserCards?.endTurn(id);
          if (running) {
            this.coordinator.running(id);
            this.dots.markInflight(id, cwd, runner.phase ?? 'generating', runner.phaseToolUseId, true);
          } else if (!this.coordinator.protectedInflight(id)) {
            this.dots.clearInflight(id);
          }
          if (running) this.cwdOf.set(id, cwd);
          // 状态点变化经 DotState.onChange 同步置顶（开始执行 → 自动置顶；状态消失 → 从此刻起计 15 分钟）
          this.dots.setRunning(id, running, previousStatus);
          previousStatus = status;
          this.emit(id, error ? { t: 'status', sessionId: id, status, error } : { t: 'status', sessionId: id, status });
          if (!running) this.activeHandoffs.get(id)?.wake?.();
          this.changed(id, cwd);
        },
        onPhase: (phase, toolUseId) => {
          const other = this.runners.get(id);
          if (other && other !== runner) return;
          if (this.shuttingDown) return;
          if (runner.status === 'running' || runner.status === 'starting') {
            this.dots.markInflight(id, cwd, phase, toolUseId, true);
            if (phase === 'waiting-user') this.coordinator.waitingUser(id, runner);
          }
        },
        onPrompts: (items) => {
          this.emitPrompts(id, items);
          if (items.length) this.activeHandoffs.get(id)?.wake?.();
        },
        onDecisions: (items) => this.emit(id, { t: 'decisions', sessionId: id, items, archived: this.decisionStore?.archivedCount(id) ?? 0 }),
        onBackgroundTasks: (count) => {
          const wasRunning = this.dots.isRunning(id);
          let dotChanged = this.dots.setBackground(id, count, 'claude');
          // 后台子代理全部结束且主进程已空闲：没人订阅时标记未读
          if (wasRunning && !this.dots.isRunning(id) && this.dots.turnFinished(id, this.hasSubscribers(id))) {
            dotChanged = true;
          }
          if (dotChanged) this.changed(id, cwd);
        },
        onPersistentTasks: (count) => {
          const other = this.runners.get(id);
          if (other && other !== runner) return;
          const prev = this.persistentOf.get(id) ?? 0;
          if (count === prev) return;
          if (count > 0) this.persistentOf.set(id, count);
          else this.persistentOf.delete(id);
          this.changed(id, cwd);
        },
        onWaiting: (waiting) => {
          const other = this.runners.get(id);
          if (other && other !== runner) return;
          if (waiting) this.waitingOf.set(id, waiting);
          else this.waitingOf.delete(id);
          const dotChanged = this.dots.setWaiting?.(id, !!waiting) ?? false;
          this.emit(id, { t: 'waiting', sessionId: id, waiting });
          if (dotChanged) this.changed(id, cwd);
        },
        onTasksEmpty: () => {
          this.maybeResetRunner(id, runner, cwd);
        },
        onSettings: (applied) => {
          const loading = this.switchLoading.get(id);
          if (loading) { loading.applied = { ...loading.applied, ...applied }; return; }
          this.settingsCache.set(id, { ...this.settingsCache.get(id), ...applied });
          this.emit(id, { t: 'settings', sessionId: id, applied });
        },
        onTurnEnd: (info) => {
          turnStop = undefined;
          turn?.end(info);
          // Some engines also issue onTurnOk after an interruption. Only a positively
          // completed turn of this live owner can nominate a keyword generation model.
          if (info?.ok && !info.interrupted && capabilities && this.runners.get(id) === runner &&
              !this.isQuotaCompactActive(id)) {
            this.capabilities?.succeeded(capabilities, this.settingsCache.get(id)?.model ?? runner.config.model);
          }
          capabilities?.endTurn();
          if (this.runners.get(id) === runner) this.refreshDecisions(id, info);
          this.onRunnerTurnEnd(id, runner, cwd, info);
          if (info?.ok && !info.interrupted && this.contextHandoff) {
            void this.afterContextTurn(id, runner).catch(() => {
              if (!this.shuttingDown) this.emit(id, { t: 'error', message: '自动交接失败，请检查会话状态。' });
            });
          }
          this.handoffs.handoffTurnEnded(id, runner, info);
        },
        onStopped: (ev) => {
          const cur = this.runners.get(id);
          if (this.abandoned.has(runner)) return;
          // 目标账号起不来由换号结果说明，会话随即退回原账号，不另记停止
          if (this.activeAccountSwitches.get(id)?.stage === 'switching') return;
          if (!cur || cur === runner) this.onRunnerStopped(id, ev, runner, turnStop);
        },
        onTurnOk: () => {
          if (this.isQuotaCompactActive(id) && !this.quotaCompacts.get(id)?.restored) return;
          if (turnStop) this.stops?.replaceIfCurrent(id, turnStop, null);
          this.noteQuotaTurnOk(id, runner.accountId, runner);
        },
        onExit: () => {
          turn?.end();
          capabilities?.close();
          if (this.runners.get(id) === runner) this.foreground.end(id);
          this.releaseRunnerUse(runner);
          ledgerCollector.dispose();
          this.coordinator.exit(id, runner);
          // 已被同一会话的新进程替换（并行模式换账号）：新进程的状态不能被旧进程退出清掉
          const other = this.runners.get(id);
          if (other && other !== runner) {
            // 不丢弃待送达通知：若新进程已活着就顺手送达，否则继续保留在 pending
            if (other?.alive) void this.flushPending(id, { allowSpawn: false });
            if (runner.engine === 'claude') this.noteAccountProcessesGone(runner.accountId);
            return;
          }
          abortSessionSecretWaiters(id);
          this.browserCards?.endTurn(id);
          this.cancelLiveContext(id);
          this.cancelMcpRetry(id);
          if (other === runner) this.runners.delete(id);
          // 记录还在库里，下次加载会话时接着做。
          this.compression.interrupted(id);
          if (other === runner && capabilities && this.hasSubscribers(id)) this.restoreIdleSkillContext(id);
          this.handoffs.handoffTurnEnded(id, runner);
          this.quotaCompacts.get(id)?.settle?.('压缩进程已退出');
          if (runner.engine === 'claude') this.noteAccountProcessesGone(runner.accountId);
          // 进程退出后 Claude 后台子代理不再存活，清掉；delegate 由 Cosyee 托管，保留其状态
          const hadWaiting = this.waitingOf.delete(id);
          const hadPersistent = this.persistentOf.delete(id);
          const d1 = this.dots.setRunning(id, false, previousStatus);
          const d2 = this.dots.setBackground(id, 0, 'claude');
          const d3 = this.dots.setWaiting?.(id, false) ?? false;
          if (hadWaiting) this.emit(id, { t: 'waiting', sessionId: id, waiting: null });
          if (d1 || d2 || d3 || hadPersistent) this.changed(id, cwd);
          // 关闭期间到达的委派完成通知（含服务重启续跑完成的通知）：允许重新拉起进程投递
          void this.flushPending(id, { allowSpawn: true });
        },
      },
    };
    const runner = this.createManagedRunner(factory, init, holder);
    return runner;
  }

  // ───────────── 上下文 ─────────────

  /** 启动参数里的 --settings 附加项：Cosyee 保存的 skill 状态 */
  private skillFlagSettings(sessionId: string, cwd: string | null): Record<string, unknown> {
    const map = this.skillModes(sessionId, cwd);
    this.appliedSkillSig.set(sessionId, skillModesSig(map));
    return Object.keys(map).length ? { skillOverrides: map } : {};
  }

  /** 每个会话最近一次下发的 skill 映射签名：init 报告了启动前不知道的 skill（CLI 升级带来的新 bundled 等）时据此补发 */
  private readonly appliedSkillSig = new Map<string, string>();

  /**
   * 收到 system/init 后：启动前不知道的 skill（新 bundled skill、CLI 自带但用不了的）会让完整映射变化，
   * 变了就给这个会话补发一次，让它们在同一会话里也按默认（手动 / 强制关）生效。
   */
  private reapplySkillModesAfterInit(sessionId: string, cwd: string): void {
    if (!this.skills) return;
    const map = this.skillModes(sessionId, cwd);
    const sig = skillModesSig(map);
    if (this.appliedSkillSig.get(sessionId) === sig) return;
    const r = this.runners.get(sessionId);
    if (!r?.alive) return;
    // 引擎不支持 apply_flag_settings：跳过（不记签名）
    if (!canRequest(r, 'apply_flag_settings')) return;
    this.appliedSkillSig.set(sessionId, sig);
    void r.request('apply_flag_settings', { settings: { skillOverrides: map } }).catch(() => {
      this.appliedSkillSig.delete(sessionId);
    });
  }

  private guestScope(sessionId: string) {
    if (!this.accounts?.guestAccount) return false;
    const id = this.accounts.boundAccount?.(sessionId) ?? this.accounts.activeId?.();
    return !!id && !!this.accounts.guestAccount(id);
  }

  /** 本会话 / 目录最近一次 system/init 报告的 skill 名 */
  private initSkillNames(sessionId: string, cwd: string | null): string[] {
    return this.initSkills.get(sessionId) ?? (cwd && !this.guestScope(sessionId) ? this.initSkillsByCwd.get(cwd) : null) ?? [];
  }

  /**
   * 新出现的外部 skill：不在基线（seenSkills）里、用户也没设过（含按短名设过）的非 cosyee: skill。
   * 基线还没建立（或 store 不支持）时返回空集，不改变任何现有行为。
   */
  private newSkillNames(sessionId: string, cwd: string | null, stored: Record<string, SkillMode>, disk: ReadonlyArray<Pick<DiskSkill, 'name'>>): Set<string> {
    const seen = this.skills?.seen?.();
    const out = new Set<string>();
    if (!seen) return out;
    const base = new Set(seen);
    const names = [...disk.map((d) => d.name), ...this.initSkillNames(sessionId, cwd)];
    for (const n of names) {
      if (isCosyeeSkill(n) || base.has(n) || n in stored || skillBase(n) in stored) continue;
      out.add(n);
    }
    return out;
  }

  /** 首次采集上下文时建立基线：以当时已有的全部 skill 为「见过的」，只写基线、不改任何已生效状态 */
  private seedSeenSkills(r: V2MainEngine, disk: DiskSkill[] | null, synced: ReadonlySet<string>, eff: unknown): void {
    if (!this.skills?.seen || !this.skills.addSeen || this.skills.seen() !== undefined) return;
    const names = new Set<string>([
      ...Object.keys(this.skills.get()),
      ...(disk ?? []).map((d) => d.name),
      ...synced,
      ...this.initSkillNames(r.sessionId, r.cwd),
      ...(eff && typeof eff === 'object' ? Object.keys(eff) : []),
    ]);
    this.skills.addSeen([...names].filter((n) => !isCosyeeSkill(n)));
  }

  /**
   * 下发给某个会话的完整 skill 状态：Cosyee 保存的 + 默认关掉的官方 agent-browser skill + 默认手动的 cosyee:2fa / cosyee:delegate-probe
   * （只补用户没设过的；不存进设置，用户在面板里改过就以用户的为准）。
   */
  private skillModes(sessionId: string, cwd: string | null,
                     policies = this.skillPoliciesFor(sessionId, cwd)): Record<string, SkillMode> {
    const stored = this.skills?.get() ?? {};
    const policyOverrides = policies
      ? Object.fromEntries([...policies].map(([name, value]) => [name, legacySkillMode(value)]))
      : undefined;
    const sources = { policyOverrides, userOverrides: stored };
    const out: Record<string, SkillMode> = { ...stored };
    // 内置 skill 由统一规则决定默认开启/手动；用户在面板里改过就以改过的为准
    for (const n of BUILTIN_SKILLS) {
      out[n] = resolveSkillMode({ name: n, origin: 'builtin', ...sources });
    }
    if (!this.skills) return out;
    if (this.pluginDir) {
      for (const n of BUILTIN_MANUAL_SKILLS) {
        out[n] = resolveSkillMode({ name: n, origin: 'builtin', ...sources });
      }
    }
    const disk = this.scanDiskSkills(sessionId, cwd) ?? [];
    const diskNames = new Set(disk.map((d) => d.name));
    const initNames = this.initSkillNames(sessionId, cwd);
    // 先把会话策略并入覆盖来源，再算一次重叠隐藏集合，后续逐项判定共用同一份结果。
    const overlapHidden = activeOverlapBases(sources);
    // 未设置的共享技能始终仅手动，不能因已扫描过而自动提权。
    const unbound = !policies && !!this.capabilities;
    for (const { name } of disk) {
      if (isCosyeeSkill(name)) continue;
      const mode = resolveSkillMode({ name, origin: 'shared', ...sources, overlapHidden, onDisk: true });
      out[name] = unbound && mode === 'on' ? 'user-invocable-only' : mode;
    }
    // 仅对 init 里未显式设置的官方 agent-browser 补写默认 off，不把短名设置复制到带命名空间的外部键。
    if (!(OFFICIAL_BROWSER_SKILL in stored)) {
      for (const name of initNames) {
        if (skillBase(name) === OFFICIAL_BROWSER_SKILL && !Object.hasOwn(stored, name) && !Object.hasOwn(out, name)) {
          out[name] = 'off';
        }
      }
    }
    for (const n of this.newSkillNames(sessionId, cwd, stored, disk)) if (!(n in out)) out[n] = 'user-invocable-only';
    if (policyOverrides) {
      for (const [name, mode] of Object.entries(policyOverrides)) out[name] = mode;
    }
    for (const n of UNUSABLE_CLOUD_SKILL_NAMES) out[n] = 'off';
    const candidates = new Set<string>([...diskNames, ...Object.keys(out), ...initNames]);
    for (const name of candidates) {
      if (isForcedOffSkill({ name, overlapHidden, onDisk: diskNames.has(name) })) out[name] = 'off';
    }
    return out;
  }

  /** A display projection, independent of CLI registration, visible content or a new delivery. */
  private skillPoliciesFor(id: string, cwd?: string | null) {
    const scope = this.capabilities?.get(id);
    if (!scope || (cwd && path.relative(scope.binding.project, cwd))) return;
    return scope.skillPolicies();
  }

  /** A global name preference does not establish membership in the current project. */
  private filterUnobservedSkills(id: string, cwd: string, usage: ContextUsage) {
    if (!this.capabilities || !this.skills) return;
    const configured = this.skills.get();
    const local = new Set(this.initSkillNames(id,cwd));
    usage.skills = usage.skills.filter(row =>
      row.source !== null || row.onDisk || row.tokens != null || local.has(row.name) || !Object.hasOwn(configured,row.name));
  }

  private projectSkillPolicies(usage: ContextUsage, policies: Map<string, SkillPolicyView> | undefined) {
    if (!policies) return;
    usage.skills = usage.skills.map(s => {
      const policy = policies.get(s.name);
      if (policy) return { ...s, mode: legacySkillMode(policy), skillPolicy: policy };
      if (!s.skillPolicy) return s;
      const { skillPolicy, ...original } = s;
      return { ...original, mode: skillPolicy.global };
    });
  }

  /** A process exit retires its grants and selection ids. Rebind only the local management
   * view of an already-open project, without warming the engine or restoring CLI receipts. */
  private restoreIdleSkillContext(id: string) {
    const cached = this.contextCache.get(id);
    if (!this.capabilities || !cached?.skills.some(s => s.skillPolicy) || this.runners.get(id)?.alive) return;
    const cwd = this.cwdOf.get(id);
    let created: ReturnType<Manager['openCapabilities']>;
    try {
      if (this.capabilities.get(id)) return;
      if (cwd && !this.shuttingDown && !this.coordinator.isDraining(id) && !this.coordinator.isHolding(id) &&
          !this.purging.has(id) && !this.replacingRunner.has(id) && !this.activeAccountSwitches.has(id)) {
        created = this.openCapabilities(id,cwd,this.sessionAccount(id) ?? undefined);
        if (created) {
          this.updateSkillContext(id);
          return;
        }
      }
    } catch { created?.close(); }
    // No verified scope is available. Drop obsolete choices and preserve observed token counts.
    const next = {...cached, skills:cached.skills.map(row => {
      if (!row.skillPolicy) return row;
      const {skillPolicy, ...item} = row;
      const mode: SkillMode = skillPolicy.global === 'on' && !isCosyeeSkill(row.name)
        ? 'user-invocable-only' : skillPolicy.global;
      return {...item, mode};
    })};
    this.contextCache.set(id,next);
    this.emit(id, {t:'context', sessionId:id, usage:next});
  }

  private updateSkillContext(id: string) {
    const cached = this.contextCache.get(id);
    const scope = this.capabilities?.get(id);
    if (!cached || !scope) return;
    scope.assertCurrent();
    // Reuse the current policy scan. Other files may have appeared since the CLI last reported context.
    const cwd = scope.binding.project;
    const disk: Array<{name:string; description:string; source:'userSettings'|'projectSettings'}> = [];
    const policies = scope.skillPolicies(row => disk.push(row));
    const fresh = this.newSkillNames(id, cwd, this.skills?.get() ?? {}, disk);
    const prior = new Map(cached.skills.map(s => [s.name, s]));
    const rows = new Map(prior);
    for (const old of cached.skills) {
      if (!old.onDisk || !old.skillPolicy || (old.source !== 'projectSettings' && old.source !== 'userSettings')) continue;
      if (old.tokens == null) rows.delete(old.name);
      else rows.set(old.name, { ...old, onDisk:false, removable:false });
    }
    const overlap = scope.overlapHidden();
    for (const item of disk) {
      if (this.managedHiddenReason(item.name, id, cwd, overlap)) continue;
      const previous = prior.get(item.name);
      const desc = item.description;
      rows.set(item.name, {
        name: item.name, source: item.source, onDisk: true, removable: true,
        mode: 'user-invocable-only', tokens: previous?.tokens ?? null,
        ...(desc && {description: desc.length > DESC_MAX ? desc.slice(0, DESC_MAX) + '…' : desc}),
        ...(fresh.has(item.name) && {isNew: true}),
      });
    }
    const next = { ...cached, skills: [...rows.values()] };
    this.projectSkillPolicies(next, policies);
    next.skills.sort(compareSkills);
    if (isDeepStrictEqual(next.skills, cached.skills)) return;
    this.contextCache.set(id, next);
    this.emit(id, { t: 'context', sessionId: id, usage: next });
  }

  private hasDiskSkill(name: string, sessionId?: string | null, cwd?: string | null): boolean {
    if (sessionId !== undefined || cwd !== undefined) {
      return (this.scanDiskSkills(sessionId ?? '', cwd ?? null) ?? []).some((d) => d.name === name);
    }
    if ((this.scanDiskSkills('', null) ?? []).some((d) => d.name === name)) return true;
    for (const r of this.runners.values()) {
      if (r.alive && (this.scanDiskSkills(r.sessionId, r.cwd) ?? []).some((d) => d.name === name)) return true;
    }
    return false;
  }

  /** 若该 skill 当前被服务端托管隐藏（不可用云端 skill 或被内置 skill 整合），返回拒绝原因；否则返回 null */
  private managedHiddenReason(
    name: string,
    sessionId?: string | null,
    cwd?: string | null,
    overlap?: ReadonlySet<string>,
  ): string | null {
    if (isCosyeeSkill(name)) return null;
    if (isUnusableSkill(name, !name.includes(':') && this.hasDiskSkill(name, sessionId, cwd))) {
      return `skill「${name}」在当前应用不可用，不能操作`;
    }
    const scope = sessionId ? this.capabilities?.get(sessionId) : undefined;
    const hidden = overlap ?? (scope && (!cwd || !path.relative(scope.binding.project, cwd))
      ? scope.overlapHidden()
      : activeOverlapBases({ userOverrides: this.skills?.get() ?? {} }));
    if (hidden.has(skillBase(name))) {
      return `skill「${name}」已由内置 skill 整合接管，不能直接操作`;
    }
    return null;
  }

  /** 启动参数里的 --settings 附加项：已停用的工具与关闭的智能体（permissions.deny）。启动时下发，模型根本看不到它们 */
  private toolFlagSettings(sessionId: string): Record<string, unknown> {
    const list = this.denyForSession(sessionId);
    return list.length ? { permissions: { deny: list } } : {};
  }

  /** 按 (engine, model) 校验并返回缓存的非空 initTools；不匹配时返回 null */
  private cachedInitTools(sessionId: string, engine: EngineId, model: string): string[] | null {
    const list = this.initTools.get(sessionId);
    if (!list?.length) return null;
    const meta = this.initToolsMeta.get(sessionId);
    if (meta) {
      if (meta.engine !== engine) return null;
      if (model && meta.model && meta.model !== model) return null;
    }
    return list;
  }

  /** 解析指定会话当前已知工具集合（用于过滤跨引擎外部 MCP 与原生工具） */
  private knownToolsSetForSession(sessionId: string, engine: EngineId): ReadonlySet<string> | undefined {
    const r = this.runners.get(sessionId);
    const model = r?.config?.model ?? this.sessionStore.configOf(sessionId)?.model ?? '';
    const cached = this.cachedInitTools(sessionId, engine, model);
    const boot = r?.bootTools;
    if (engine === 'claude') {
      const list = cached ?? this.tools?.known?.();
      if (!list?.length && !boot?.length) return undefined;
      return new Set([...(list ?? []), ...(boot ?? [])]);
    }
    const base = staticSessionTools(engine, model, { vaultEnabled: !!this.vault });
    return new Set([...base, ...(cached ?? []), ...(boot ?? [])]);
  }

  /**
   * 该会话实际下发的 permissions.deny：按引擎过滤后的停用工具，加上 CodeBuddy 网关主会话的 WebSearch。
   * 按独立工具授权，不回退原生。
   * CodeBuddy 网关不支持服务端 WebSearch（请求里会原样回一段伪装的 web_search 文本，没有任何结果），
   * 停用它让模型改用 WebFetch，而不是「看起来搜过其实没搜」。
   */
  private denyForSession(sessionId: string, profile?: ToolProfile, engineOverride?: EngineId): string[] {
    const prof = profile ?? this.profileOf(sessionId);
    const engine = engineOverride ?? this.runners.get(sessionId)?.engine ?? this.engineIdOf(sessionId);
    const known = this.knownToolsSetForSession(sessionId, engine);
    const list = filterDisabledToolsForEngine(prof.disabledTools, engine, known);
    if (engine === 'claude' && !list.includes('WebSearch') && this.isCodeBuddySession(sessionId)) list.push('WebSearch');
    return list;
  }

  /** 会话绑定的账号是否走 CodeBuddy 网关 */
  private isCodeBuddySession(sessionId: string): boolean {
    try {
      const account = this.accounts?.resolve(sessionId);
      return !!account && !!this.resolveApi(account.id, account.dir)?.codebuddy;
    } catch {
      return false;
    }
  }

  /**
   * 启动参数里的 --settings 附加项：自动压缩窗口。走 flag settings 而不是进程环境变量——
   * 用户 ~/.claude/settings.json 的 env 会盖过进程环境变量，flag settings 则盖过用户设置（实测）。
   */
  private compactFlagSettings(): Record<string, unknown> {
    const w = this.compactWindow?.get() ?? null;
    return w ? { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(w) }, autoCompactEnabled: true } : {};
  }

  /**
   * 合并非 Claude 引擎的可见工具列表（原生 + 宿主桥 + 已知外部 MCP），去重、排除宿主封禁项，
   * 不根据启动工具推断其余代理工具已注册。
   */
  private resolveEngineTools(engine: EngineId, model: string, observed?: readonly string[] | null, bootTools?: readonly string[] | null): string[] {
    const base = observed?.length
      ? [...staticEngineTools(engine, model), ...observed]
      : staticSessionTools(engine, model, { vaultEnabled: !!this.vault });
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (raw: string): void => {
      if (!raw) return;
      const name = canonicalCosyeeToolName(raw);
      if (isHostBlockedTool(name, engine) || seen.has(name)) return;
      seen.add(name);
      out.push(name);
    };
    for (const n of base) add(n);
    for (const n of bootTools ?? []) add(n);
    return out;
  }

  /** 全局开关与旧会话绑定的禁用名单分别呈现，避免把配置变化当作实时撤权。 */
  private showSessionPolicy(usage: ContextUsage, engine: EngineId, profileId: string) {
    usage.profileStale = true;
    const known = usage.tools ? new Set(usage.tools) : undefined;
    presentSessionPolicy(usage, filterDisabledToolsForEngine(this.profiles.get(profileId).disabledTools, engine, known));
  }

  /**
   * 采集上下文：get_context_usage 为主，get_settings（只取 effective.skillOverrides）与 mcp_status 失败时忽略。
   * get_settings 的其余内容含个人信息，这里不保留。
   */
  private async fetchContext(r: V2MainEngine, background = true): Promise<ContextUsage> {
    const engine = r.engine ?? this.engineIdOf(r.sessionId);
    const model = r.config?.model ?? this.sessionStore.configOf(r.sessionId)?.model ?? '';
    const cachedRaw = this.knownContext(r.sessionId, engine);
    const [raw, settings, mcp, init, sessionToolLoad] = await Promise.all([
      canRequest(r, 'get_context_usage')
        ? r.request('get_context_usage').catch((e) => { if ('totalTokens' in cachedRaw) return cachedRaw; throw e; })
        : cachedRaw,
      canRequest(r, 'get_settings') ? r.request('get_settings', background ? { background } : undefined).catch(() => null) : Promise.resolve(null),
      canRequest(r, 'mcp_status') ? r.request('mcp_status').catch(() => null) : Promise.resolve(null),
      initInfoOf(r),
      engine === 'claude' ? this.toolLoadCache.readSession(r.cwd, r.sessionId).catch(() => null) : null,
    ]);
    if (sessionToolLoad?.seenDelta) {
      const observed = [...sessionToolLoad.deferred].filter((n) => TOOL_NAME_RE.test(n)).sort();
      if (observed.length) this.tools?.setKnownDeferred?.(observed);
    }
    const eff = (settings as { effective?: { skillOverrides?: unknown } } | null)?.effective?.skillOverrides;
    const disk = this.scanDiskSkills(r.sessionId, r.cwd);
    const synced = new Set<string>();
    const desc = this.descriptions(r, init, disk);
    const cur = this.profiles.current();
    const sessionProfileId = this.profileIdOf(r.sessionId);
    const hasTools = !!(this.tools || this.customProfiles);
    const hasAgents = !!(this.tools?.agents || this.customProfiles);
    this.seedSeenSkills(r, disk, synced, eff);
    const policies = this.skillPoliciesFor(r.sessionId, r.cwd);
    const modes = this.skills ? this.skillModes(r.sessionId, r.cwd, policies) : null;
    const newSkills = this.skills ? this.newSkillNames(r.sessionId, r.cwd, this.skills.get(), disk ?? []) : null;
    const bundledHidden = [...UNUSABLE_BUNDLED_SKILLS].filter((u) => !(disk ?? []).some((d) => d.name === u));
    const observedTools = init?.tools?.length ? init.tools : this.cachedInitTools(r.sessionId, engine, model);
    const resolvedTools = engine === 'claude'
      ? (this.initTools.get(r.sessionId) ?? this.tools?.known?.() ?? null)
      : this.resolveEngineTools(engine, model, observedTools, r.bootTools);
    const knownSet = resolvedTools ? new Set(resolvedTools) : undefined;
    const disabledTools = hasTools ? filterDisabledToolsForEngine(cur.profile.disabledTools, engine, knownSet) : null;
    const liveDisabled = Array.isArray(r.liveDisabled)
      ? filterDisabledToolsForEngine(r.liveDisabled, engine, knownSet)
      : null;
    const usage = toContextUsage(raw, Date.now(), {
      initSkills: this.initSkills.get(r.sessionId) ?? (this.guestScope(r.sessionId) ? null : this.initSkillsByCwd.get(r.cwd) ?? null),
      overrides: eff && typeof eff === 'object' ? (eff as Record<string, unknown>) : null,
      cosyeeOverrides: modes,
      diskSkills: disk,
      syncedSkills: synced,
      hidden: [...this.hiddenSkills(disk, r.cwd), ...UNUSABLE_CLOUD_SKILL_NAMES, ...bundledHidden],
      hiddenBases: modes ? [...activeOverlapBases({ userOverrides: modes })] : null,
      newSkills,
      mcpStatus: mcp,
      disabledTools,
      disabledAgents: hasAgents ? [...cur.profile.disabledAgents] : null,
      tools: resolvedTools,
      slashCommands: this.initSlash.get(r.sessionId) ?? (this.guestScope(r.sessionId) ? null : this.initSlashByCwd.get(r.cwd)) ?? (init?.commandNames.length ? init.commandNames : null),
      compactWindow: this.compactWindow?.get() ?? null,
      idleCompact: this.idleCompactSettings(),
      skillDescriptions: desc.skills,
      agentDescriptions: desc.agents,
      engine, exposure: r.toolExposure,
      sessionToolLoad,
      cachedDeferredTools: engine === 'claude' ? this.tools?.knownDeferred?.() ?? null : null,
      liveDisabled,
      resetPending: r.resetPending === true,
      learnedToolTokens: this.learnedToolTokens.get(r.sessionId) ?? null,
    });
    if (r.bootTools?.length) usage.bootTools = [...r.bootTools];
    if (r.runningTools?.length) usage.runningTools = [...r.runningTools];
    usage.toolTokensKnown = engine === 'claude';
    usage.toolCatalog = buildToolCatalog({
      engine,
      model,
      tools: usage.tools ?? [],
      disabledTools: usage.disabledTools ?? [],
      bootTools: r.bootTools,
      liveDisabled: liveDisabled ?? [],
    });
    const toolState = engine === 'pi' ? r.toolState
      : engine === 'claude' ? this.dual.toolState(r) : undefined;
    if (toolState) presentHostTools(usage, toolState);
    if (usage.mcpTools.length > 0) {
      let learned = this.learnedToolTokens.get(r.sessionId);
      if (!learned) this.learnedToolTokens.set(r.sessionId, (learned = new Map()));
      for (const t of usage.mcpTools) if (t.name && t.tokens > 0) learned.set(t.name, t.tokens);
    }
    if (sessionProfileId !== cur.id) this.showSessionPolicy(usage, engine, sessionProfileId);
    this.filterUnobservedSkills(r.sessionId, r.cwd, usage);
    this.projectSkillPolicies(usage, policies);
    if (this.runners.get(r.sessionId) === r) this.capabilities?.get(r.sessionId)?.contextObserved(usage);
    this.contextCache.set(r.sessionId, usage);
    this.emit(r.sessionId, { t: 'context', sessionId: r.sessionId, usage });
    this.scheduleMcpRetry(r, usage);
    return usage;
  }

  /**
   * skill / 智能体的描述原文：以 CLI initialize 报告的为准（就是放进系统提示词的那段，含内置）；
   * 不在其中的（已关闭、仅手动）读磁盘上 SKILL.md / 智能体定义的 description。
   */
  private descriptions(r: V2MainEngine, init: InitDescs | null, disk: DiskSkill[] | null): { skills: Map<string, string>; agents: Map<string, string> } {
    const skills = new Map(init?.commands ?? []);
    for (const d of disk ?? []) {
      if (skills.has(d.name)) continue;
      const text = skillDescription(d.dir);
      if (text) skills.set(d.name, text);
    }
    let agents = new Map<string, string>();
    try {
      agents = listDiskAgentDescriptions(this.diskConfig(r.sessionId), r.cwd);
    } catch { /* 读不到磁盘：只用 CLI 报告的 */ }
    for (const [k, v] of init?.agents ?? []) agents.set(k, v);
    return { skills, agents };
  }

  private readonly removedSkills = new Set<string>();
  private readonly removedProjectSkills = new Map<string, Set<string>>();

  /** 空串表示没有宿主个人目录，只扫描项目。 */
  private diskConfig(sessionId: string | null): string {
    const account = sessionId ? this.accounts?.resolve(sessionId) : undefined;
    const id = account?.id ?? this.accounts?.activeId?.();
    if (id && this.accounts?.guestAccount?.(id)) return '';
    return account?.dir ?? baseClaudeHome();
  }

  /** 当前执行环境内的两处共享根。原生条目不参与加载。 */
  private scanDiskSkills(sessionId: string, cwd: string | null): DiskSkill[] | null {
    try {
      return listDiskSkills(this.diskConfig(sessionId), cwd);
    } catch {
      return null;
    }
  }

  /** 状态为「手动」、且磁盘上有正文的 skill；其它返回 null（关闭的不给，开着的模型自己会调） */
  private manualSkill(sessionId: string, cwd: string, name: string): MentionedSkill | null {
    // 管理包子 skill（/offices:xlsx）：入口 skill 没关就按名读快照
    const pack = parsePackSkill(name);
    if (pack) {
      if (this.skills?.get()[`cosyee:${pack.pack}`] === 'off') return null;
      const hit = readPackSkill(name, this.pluginDir?.());
      if (hit) return hit;
    }
    const mode = this.skills?.get()[name] ?? this.contextCache.get(sessionId)?.skills.find((s) => s.name === name)?.mode;
    if (mode !== 'user-invocable-only') return null;
    return readSkillContent(name, this.diskConfig(sessionId), cwd);
  }

  /** 被移除、且磁盘上确实没有了的 skill 名（磁盘上又出现就不再藏） */
  private hiddenSkills(disk: DiskSkill[] | null, cwd: string): string[] {
    const key = path.resolve(cwd);
    const removed = this.removedProjectSkills.get(key);
    for (const item of disk ?? []) {
      this.removedSkills.delete(item.name);
      removed?.delete(item.name);
    }
    if (removed?.size === 0) this.removedProjectSkills.delete(key);
    return [...this.removedSkills, ...(removed ?? [])];
  }

  /** 有 MCP 服务器还在连接：过一会儿再采一次，让状态与工具列表跟上 */
  private scheduleMcpRetry(r: V2MainEngine, usage: ContextUsage): void {
    const id = r.sessionId;
    const pending = usage.mcpServers.some((s) => s.status === 'pending');
    let st = this.mcpRetry.get(id);
    if (!pending) {
      if (st && !st.timer) this.mcpRetry.delete(id);
      return;
    }
    if (!st) this.mcpRetry.set(id, (st = { timer: null, n: 0 }));
    if (st.timer || st.n >= MCP_PENDING_RETRIES) return;
    const state = st;
    state.n++;
    state.timer = setTimeout(() => {
      state.timer = null;
      if (r.alive && this.runners.get(id) === r) void this.fetchContext(r).catch(() => {});
    }, MCP_PENDING_RETRY_MS);
    state.timer.unref();
  }

  private cancelMcpRetry(id: string): void {
    const st = this.mcpRetry.get(id);
    if (st?.timer) clearTimeout(st.timer);
    this.mcpRetry.delete(id);
  }

  /** 延迟若干毫秒后再采一次（MCP 打开后连接需要时间） */
  private refetchLater(r: V2MainEngine, ms: number): void {
    setTimeout(() => {
      if (r.alive && this.runners.get(r.sessionId) === r) void this.fetchContext(r).catch(() => {});
    }, ms).unref();
  }

  /**
   * 回合进行中按事件触发的上下文刷新：没人订阅就不采集；距上次不足 CONTEXT_LIVE_MS 则合并成一次尾部刷新；
   * 同一会话同时只有一个请求在途。回合结束时 onTurnEnd 还会再采一次最终值。
   */
  private scheduleLiveContext(r: V2MainEngine): void {
    const id = r.sessionId;
    if (!r.alive || !this.hasSubscribers(id)) return;
    let st = this.ctxLive.get(id);
    if (!st) this.ctxLive.set(id, (st = { timer: null, last: 0, busy: false }));
    if (st.timer || st.busy) return; // 已有待执行的刷新 / 正在采集
    const state = st;
    const run = () => {
      state.timer = null;
      if (!r.alive || !this.hasSubscribers(id)) return;
      state.busy = true;
      state.last = Date.now();
      void this.fetchContext(r)
        .catch(() => { /* 采集失败（进程忙 / 超时）：等下一条消息再试 */ })
        .finally(() => { state.busy = false; });
    };
    const wait = Math.max(0, state.last + CONTEXT_LIVE_MS - Date.now());
    state.timer = setTimeout(run, wait);
    state.timer.unref();
  }

  private cancelLiveContext(id: string): void {
    const st = this.ctxLive.get(id);
    if (st?.timer) clearTimeout(st.timer);
    this.ctxLive.delete(id);
  }

  async listModelVisibleSkills(): Promise<VisibleSkills> {
    const summaries = await Promise.all([...this.contextCache.keys()].map(async id => {
      const cwd = this.cwdOf.get(id) ?? await this.sessions.findCwd(id);
      return cwd ? this.sessions.get(id, cwd) : null;
    }));
    const session = summaries.filter(s => s && !s.hidden).sort((a, b) => b!.lastActiveAt - a!.lastActiveAt)[0];
    const sid = session?.id ?? '';
    const cwd = session?.cwd ?? null;
    const modes = this.skillModes(sid, cwd);
    const disk = session ? this.scanDiskSkills(sid, cwd) ?? [] : listDiskSkills(this.diskConfig(null), null);
    const entries = new Map<string, VisibleSkills['catalog'][number]>();
    for (const short of [...Object.keys(SKILL_DIR_BY_NAME), 'evolve']) {
      const name = 'cosyee:' + short;
      const target = 'skill:' + name;
      const description = effectiveDescription(readSkillEffectiveFiles(target)['SKILL.md'] ?? '');
      if (description) entries.set(name, { name, target, description });
    }
    const userDirs = new Map(listUserSkills().map(s => [s.name, path.resolve(s.dir)]));
    for (const skill of disk) {
      if (entries.has(skill.name)) continue;
      const description = skillDescription(skill.dir);
      if (description) entries.set(skill.name, { name: skill.name, description,
        ...(userDirs.get(skill.name) === path.resolve(skill.dir) ? { target: 'skill:user:' + skill.name } : {}) });
    }
    const usage = this.getContext(sid);
    const names = usage?.skills ?? [...entries.keys()].map(name => ({ name, mode: 'on' }));
    const overlap = activeOverlapBases({ userOverrides: modes });
    const catalog = names.flatMap(s => {
      const entry = entries.get(s.name);
      const mode = configuredSkillMode(s.name, { userOverrides: modes }) ?? s.mode;
      return entry && mode === 'on' && !isForcedOffSkill({ name: s.name, overlapHidden: overlap, onDisk: true }) ? [entry] : [];
    });
    return session ? { source: 'session', sessionId: sid, catalog } : { source: 'default', catalog };
  }

  getContext(id: string): ContextUsage | null {
    return this.contextCache.get(id) ?? null;
  }

  /**
   * 草稿选择账号后刷新上下文。V2 的 open 会写入绑定，首次发送前只查静态目录。
   * 只用于草稿：磁盘上已有会话记录时拒绝。
   * 旧进程退出期间发来的消息经 replacingRunner 排在后面，不会并发起两个进程。
   */
  async setDraftAccount(id: string, cwd: string, account: string | null): Promise<ContextUsage | null> {
    if (!this.accounts) throw new HttpError(400, '多账号未启用');
    const dir = normalizeDir(cwd);
    if (await this.sessions.locate(id, dir) || this.profiles.isBound(id)) {
      throw new HttpError(409, '会话已开始，请用「切换账号」');
    }
    const binding = this.knownBinding(id);
    if (binding && binding.engine !== 'claude') {
      if (binding.nativeId) throw new HttpError(409, '会话已开始，请用「切换账号」');
      const next = this.engineAccount?.(binding.engine, account ?? undefined);
      if (!next) throw new HttpError(400, '引擎账号不可用');
      this.sessionStore.bind(id, { engine: binding.engine, accountId: next.id });
    } else if (account) {
      const check = this.accounts.validateTarget?.(account);
      if (check && !check.ok) throw new HttpError(check.code, check.error);
      this.sessionStore.bind(id, { engine: 'claude', accountId: account });
    } else {
      this.sessionStore.unbind(id, 'account');
    }
    const old = this.runners.get(id);
    if (old && old.status === 'idle' && old.accountId !== this.sessionAccount(id)?.id) {
      this.runners.delete(id);
      this.clearSessionAccountCache(id);
      old.shutdown(2000);
      if (!old.exited) {
        const wait = (async () => {
          const deadline = Date.now() + 5000;
          while (!old.exited && Date.now() < deadline) await new Promise((res) => setTimeout(res, 50));
          if (!old.exited) old.killSync();
        })();
        this.replacingRunner.set(id, wait);
        void wait.finally(() => {
          if (this.replacingRunner.get(id) === wait) {
            this.replacingRunner.delete(id);
            this.coordinator.syncFlowHolds(id);
          }
        });
        this.coordinator.syncFlowHolds(id);
        await wait;
      }
    }
    return this.refreshContext(id, dir, true);
  }

  async refreshContext(id: string, cwdHint?: string, draft = false): Promise<ContextUsage | null> {
    if (this.isQuotaCompactActive(id)) return this.getContext(id);
    if (draft && !this.profiles.isBound(id)) this.drafts.add(id);
    const r = this.runners.get(id);
    if (r) {
      if (!r.alive) return this.getContext(id);
      try {
        return await this.fetchContext(r, false);
      } catch {
        return this.getContext(id);
      }
    }
    const running = this.probing.get(id);
    if (running) return running;
    const p = this.probeContext(id, cwdHint, draft).finally(() => this.probing.delete(id));
    this.probing.set(id, p);
    return p;
  }

  /** 本次运行收到的用量优先；重启后还没收到时用上次保存的，两者都没有返回空。 */
  private knownContext(id: string, engine: EngineId) {
    const known = this.engineContext.get(id) ?? this.dual.savedContext(id, engine);
    return known ? {
      totalTokens: known.used,
      maxTokens: known.window,
      percentage: known.window > 0 ? known.used / known.window * 100 : 0,
    } : {};
  }

  /** 草稿或无需启动 CLI 时，基于最近非空缓存 initTools 或静态目录组装上下文。 */
  private buildStaticEngineContext(id: string, cwd: string, engine: EngineId): ContextUsage {
    const model = this.sessionStore.configOf(id)?.model ?? '';
    const cachedRaw = this.knownContext(id, engine);
    const disk = this.scanDiskSkills(id, cwd);
    const synced = new Set<string>();
    const skillsDesc = new Map<string, string>();
    for (const d of disk ?? []) {
      const text = skillDescription(d.dir);
      if (text) skillsDesc.set(d.name, text);
    }
    let agentsDesc = new Map<string, string>();
    try {
      agentsDesc = listDiskAgentDescriptions(this.diskConfig(id), cwd);
    } catch { /* ignore */ }
    const cur = this.profiles.current();
    const sessionProfileId = this.profileIdOf(id);
    const hasTools = !!(this.tools || this.customProfiles);
    const hasAgents = !!(this.tools?.agents || this.customProfiles);
    const policies = this.skillPoliciesFor(id, cwd);
    const modes = this.skills ? this.skillModes(id, cwd, policies) : null;
    const newSkills = this.skills ? this.newSkillNames(id, cwd, this.skills.get(), disk ?? []) : null;
    const bundledHidden = [...UNUSABLE_BUNDLED_SKILLS].filter((u) => !(disk ?? []).some((d) => d.name === u));
    const observedTools = this.cachedInitTools(id, engine, model);
    // Claude drafts have no init event. Use the same last known inventory as
    // an idle Claude session without leaking that inventory into other engines.
    const knownClaude = engine === 'claude' ? observedTools ?? this.tools?.known?.() : null;
    const resolvedTools = knownClaude?.length ? [...knownClaude] : this.resolveEngineTools(engine, model, observedTools);
    const knownSet = new Set(resolvedTools);
    const disabledTools = hasTools ? filterDisabledToolsForEngine(cur.profile.disabledTools, engine, knownSet) : null;
    const usage = toContextUsage(cachedRaw, Date.now(), {
      engine,
      initSkills: this.initSkills.get(id) ?? (this.guestScope(id) ? null : this.initSkillsByCwd.get(cwd) ?? null),
      cosyeeOverrides: modes,
      diskSkills: disk,
      syncedSkills: synced,
      hidden: [...this.hiddenSkills(disk, cwd), ...UNUSABLE_CLOUD_SKILL_NAMES, ...bundledHidden],
      hiddenBases: modes ? [...activeOverlapBases({ userOverrides: modes })] : null,
      newSkills,
      disabledTools,
      disabledAgents: hasAgents ? [...cur.profile.disabledAgents] : null,
      tools: resolvedTools,
      slashCommands: this.initSlash.get(id) ?? (this.guestScope(id) ? null : this.initSlashByCwd.get(cwd) ?? null),
      compactWindow: this.compactWindow?.get() ?? null,
      idleCompact: this.idleCompactSettings(),
      skillDescriptions: skillsDesc,
      agentDescriptions: agentsDesc,
      cachedDeferredTools: engine === 'claude' ? this.tools?.knownDeferred?.() ?? null : null,
    });
    this.filterUnobservedSkills(id, cwd, usage);
    this.projectSkillPolicies(usage, policies);
    usage.toolTokensKnown = false;
    usage.toolCatalog = buildToolCatalog({
      engine,
      model,
      tools: usage.tools ?? [],
      disabledTools: usage.disabledTools ?? [],
    });
    if (sessionProfileId !== cur.id) this.showSessionPolicy(usage, engine, sessionProfileId);
    this.contextCache.set(id, usage);
    this.emit(id, { t: 'context', sessionId: id, usage });
    return usage;
  }

  private async probeContext(id: string, cwdHint?: string, draft = false): Promise<ContextUsage | null> {
    const done = this.trackSessionWork(id);
    try { return await this.readContext(id, cwdHint, draft); }
    finally { done(); }
  }

  private async readContext(id: string, cwdHint?: string, draft = false): Promise<ContextUsage | null> {
    // A draft may still change engine or account. Probing a persistent session
    // here would permanently claim the shared id for the default Claude engine.
    const unbound = (draft || this.drafts.has(id)) && !this.profiles.isBound(id);
    const knownCwd = cwdHint ? normalizeDir(cwdHint) : (this.cwdOf.get(id) ?? (unbound ? undefined : (await this.sessions.findCwd(id)) ?? undefined));
    const engine = unbound
      ? (this.sessionStore.knownEngineId(id) ?? 'claude')
      : this.engineIdOf(id, knownCwd);
    if (engine !== 'claude' || unbound || this.dual.local.mailbox.hasOutstanding(id)) {
      const existing = this.runners.get(id);
      if (existing?.alive) return this.fetchContext(existing, false);
      const cwd = cwdHint ? normalizeDir(cwdHint) : (this.cwdOf.get(id) ?? (await this.sessions.findCwd(id)));
      if (!cwd) throw new HttpError(404, '会话不存在');
      const loc = await this.sessions.locate(id, cwd);
      if (!loc && !draft) throw new HttpError(404, '会话不存在');
      this.cwdOf.set(id, cwd);
      if (loc && !unbound && !draft && !this.capabilities?.get(id) && this.capabilities) {
        // Static reads can consult saved policy, but cannot claim a draft or start a process.
        this.openCapabilities(id,cwd,this.sessionAccount(id) ?? undefined);
      }
      return this.buildStaticEngineContext(id, cwd, engine);
    }
    let probe: V2MainEngine;
    try {
      probe = await this.startProbe(id, cwdHint, draft);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      return this.getContext(id);
    }
    try {
      return await this.fetchContext(probe, false);
    } catch {
      if (!probe.alive && this.runners.get(id) === probe) this.runners.delete(id);
      return this.getContext(id);
    }
  }

  /**
   * 会话没有进程时，拉起一个不发消息的探测进程：有记录用 --resume；没有记录且 draft（新会话草稿）用 --session-id。
   * （实测：不发消息的 --session-id 进程不会写会话文件，探测进程空闲退出后再用 --session-id 新建不冲突。）
   * 会话不存在（且不是草稿）抛 404，启动失败抛原错误。
   */
  private async startProbe(id: string, cwdHint?: string, draft = false): Promise<V2MainEngine> {
    if (proxyPending()) await waitProxyReady();
    const cwd = cwdHint ? normalizeDir(cwdHint) : (this.cwdOf.get(id) ?? (await this.sessions.findCwd(id)));
    if (!cwd) throw new HttpError(404, '会话不存在');
    const loc = await this.sessions.locate(id, cwd);
    if (!loc && !draft) throw new HttpError(404, '会话不存在');
    if (this.isQuotaCompactActive(id)) throw new HttpError(409, '会话正在压缩并切回原账号');
    const existing = this.runners.get(id);
    if (existing?.alive) {
      this.checkRunnerAccount(id, existing);
      return existing;
    }
    // 配置只用于启动参数；进程随后可复用，真正发消息时 send 会按需 set_model 等
    const probe = this.createEngine(id, cwd, !loc, this.sessionStore.configOf(id) ?? this.defaultFallbackConfig(id), true);
    this.runners.set(id, probe);
    try {
      probe.start();
    } catch (e) {
      if (this.runners.get(id) === probe) this.runners.delete(id);
      this.failedStart(probe);
      throw e;
    }
    this.cwdOf.set(id, cwd);
    return probe;
  }

  // ───────────── Skill / MCP 开关 ─────────────

  /**
   * 设置一个 skill 的状态：先存下来（新启动的会话经 --settings 带上），再把完整映射下发给所有运行中的会话
   * （apply_flag_settings 里 skillOverrides 是整体替换，必须发完整映射），然后为有人看的会话重新采集上下文。
   */
  async setSkillMode(name: string, mode: SkillMode, selection?: SharedSkillSelection): Promise<void> {
    return this.setSkillModes({ [name]: mode }, selection);
  }

  /** 批量设置（勾选批量操作 / 撤销用）：只落盘、下发、采集一次 */
  async setSkillModes(modes: Record<string, SkillMode>, selection?: SharedSkillSelection): Promise<void> {
    if (!this.skills) throw new HttpError(500, '未启用 skill 设置');
    const entries = Object.entries(modes);
    if (entries.length === 0) return;
    for (const [name] of entries) {
      const inTargets = !!(selection && Object.hasOwn(selection.targets, name));
      const reason = this.managedHiddenReason(name, inTargets ? selection.session : null);
      if (reason) throw new HttpError(400, reason);
    }
    let confirm: (()=>void) | undefined;
    if (selection) {
      const active = this.capabilities?.get(selection.session);
      try {
        if (active && !this.activeAccountSwitches.has(selection.session) && !this.purging.has(selection.session)) {
          confirm = active.prepareGlobalSelection(modes, selection.targets);
        }
      } catch { /* Unavailable or changed targets must not partially update the legacy store. */ }
      if (!confirm) throw new HttpError(409, '共享技能或所属会话已变化，请刷新后重新选择');
    }
    try {
      this.capabilities?.choices.revoke(modes, this.skills.get());
      this.skills.setMany(Object.fromEntries(entries));
      confirm?.();
    } finally { this.capabilities?.invalidate(); }
    // 只对支持 apply_flag_settings 的引擎下发（其余跳过）
    const alive = [...this.runners.values()].filter((r) => r.alive && canRequest(r, 'apply_flag_settings'));
    await Promise.all(
      alive.map(async (r) => {
        try {
          const map = this.skillModes(r.sessionId, r.cwd);
          await r.request('apply_flag_settings', { settings: { skillOverrides: map } });
          this.appliedSkillSig.set(r.sessionId, skillModesSig(map));
        } catch { /* 进程忙 / 已退出：下次启动时经 --settings 生效 */ }
        if (this.hasSubscribers(r.sessionId)) void this.fetchContext(r).catch(() => {});
      }),
    );
    // 没有进程、但面板开着的会话：直接改缓存里的状态
    for (const id of this.contextCache.keys()) {
      if (this.runners.get(id)?.alive || !this.hasSubscribers(id)) continue;
      this.restoreIdleSkillContext(id);
      const usage = this.contextCache.get(id);
      if (!usage) continue;
      const managed = !!this.capabilities;
      const policies = this.skillPoliciesFor(id);
      let skills = usage.skills;
      for (const [name, mode] of entries) {
        // Reconciliation above already read this project's actual shared directory.
        if (managed && !isCosyeeSkill(name) && !skills.some(s=>s.name === name)) continue;
        skills = skills.some((s) => s.name === name)
          ? skills.map((s) => {
              if (s.name !== name) return s;
              const { isNew: _isNew, ...rest } = s;
              const unbound = managed && !policies && mode === 'on' && s.onDisk && !isCosyeeSkill(name);
              return { ...rest, mode: unbound ? 'user-invocable-only' as const : mode, tokens: s.tokens };
            })
          : [...skills, { name, mode, tokens: null, source: name.includes(':') ? 'plugin' : null }];
      }
      skills = [...skills].sort(compareSkills);
      const next = { ...usage, skills };
      this.projectSkillPolicies(next, policies);
      if (isDeepStrictEqual(next.skills, usage.skills)) continue;
      this.contextCache.set(id, next);
      this.emit(id, { t: 'context', sessionId: id, usage: next });
    }
  }

  /** 注入内容变更：核对受影响会话的启动输入，待下次压缩后重建进程生效 */
  onGlobalInjectionChanged(sessionId?: string): void {
    if (sessionId) {
      const runner = this.runners.get(sessionId);
      if (runner?.alive) runner.markInputsChanged();
      return;
    }
    for (const r of this.runners.values()) {
      if (r.alive) r.markInputsChanged();
    }
  }

  /** 校验 POST /api/tool-profile 的工具、角色及子代理补丁。 */
  private validateToolProfilePatch(patch: ToolProfilePatch): ToolProfilePatch {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new HttpError(400, 'patch 不合法');
    }
    const clean: ToolProfilePatch = {};
    if (patch.tools !== undefined) {
      if (!patch.tools || typeof patch.tools !== 'object' || Array.isArray(patch.tools)) {
        throw new HttpError(400, 'tools 不合法');
      }
      const tools: Record<string, boolean> = {};
      for (const [name, enabled] of Object.entries(patch.tools)) {
        if (!TOOL_NAME_RE.test(name)) throw new HttpError(400, '工具名不合法');
        if (typeof enabled !== 'boolean') throw new HttpError(400, 'enabled 不合法');
        if (isLockedTool(name) && !enabled) {
          throw new HttpError(400, `${name} 是锁定的必需工具，不能停用`);
        }
        if (isHostBlockedTool(name) && !enabled) {
          throw new HttpError(400, `${name} 已被宿主封禁，不能修改`);
        }
        tools[canonicalCosyeeToolName(name)] = enabled;
      }
      clean.tools = tools;
    }
    if (patch.agents !== undefined) {
      if (!patch.agents || typeof patch.agents !== 'object' || Array.isArray(patch.agents)) {
        throw new HttpError(400, 'agents 不合法');
      }
      const agents: Record<string, boolean> = {};
      for (const [name, enabled] of Object.entries(patch.agents)) {
        if (!AGENT_NAME_RE.test(name)) throw new HttpError(400, '智能体名不合法');
        if (typeof enabled !== 'boolean') throw new HttpError(400, 'agents 不合法');
        agents[name] = enabled;
      }
      clean.agents = agents;
    }
    if (patch.subagents !== undefined) {
      const parsed = parseSubagents(patch.subagents);
      if (!parsed) throw new HttpError(400, '子代理配置不合法');
      clean.subagents = parsed;
    }
    return clean;
  }

  private routeDeps(): RouteDeps {
    return {
      backendFor: (id: string) =>
        id === 'remote'
          ? (this.delegateBackends?.remote ?? null)
          : (DELEGATE_BACKEND_IDS as readonly string[]).includes(id)
            ? (this.delegateBackends?.[id as DelegateBackendId] ?? null)
            : null,
      ...(this.delegateAccounts
        ? {
            accountsForGroup: (group: DelegateAccountGroup) =>
              this.delegateAccounts!().filter((a) => a.group === group).map((a) => a.id),
          }
        : {}),
      ...(this.delegateDefaultAccounts
        ? { defaultAccountForGroup: (group: DelegateAccountGroup) => this.delegateDefaultAccounts!()[group] ?? null }
        : {}),
    };
  }

  private static readonly unsafeSubagentText = /[\x00-\x1f\x7f/\\{}]|\b(?:bearer|password|token|secret|api[_-]?key|authorization)\s*[:= ]|\b(?:sk|ghp|cbk)[_-][\w-]{6,}|\b[A-Za-z]*Error:/i;

  private static publicSubagentId(id: string): boolean {
    return typeof id === 'string' && /^[\p{L}\p{N}_-][\p{L}\p{N}_.@-]*$/u.test(id) &&
      !['constructor', 'prototype', '__proto__'].includes(id) && !Manager.unsafeSubagentText.test(id);
  }

  /** 仅保留路线可生成的展示文案。运行环境错误与未知模型名均不直接转发。 */
  private static publicRouteReason(reason: string, fallback = '路线不可用'): string {
    if (typeof reason !== 'string' || reason.length > 256 || Manager.unsafeSubagentText.test(reason)) return fallback;
    if (/^(?:委派工具已在工具面板停用|默认委派账号不可用|还没有选择委派账号|路线不可用|账号状态暂不可用|账号未登录|账号已停用|默认账号未登录|额度已用完)$/.test(reason) ||
        /^(?:Claude|API|Kiro|Antigravity|Codex|CodeBuddy|DeepSeek(?: Harness)?|Pi|Kiro CLI) (?:委派不可用|不可用|没有已登录账号|(?:子代理)?账号(?:未登录|已移除))$/.test(reason) ||
        /^未安装 (?:Claude(?: Code)?|Antigravity|Codex|CodeBuddy|DeepSeek Harness|Pi|Kiro|agy|dsh)(?: CLI)?$/.test(reason) ||
        /^没有 (?:Claude|Antigravity|Codex|CodeBuddy|DeepSeek|Pi|Kiro) 账号，请先在设置里添加$/.test(reason) ||
        /^DeepSeek Harness 需要 Node\.js [\d.vxX <>=≤≥+~^|*-]+(?: 以上)?(?:，(?:本机是 v?[\d.]+|没有找到可用的 node))?$/.test(reason) ||
        /^(?:Claude 等第三方模型|[\w.-]+ 模型|Opus 每周|Sonnet 每周)额度已用完，(?:约 \d+[dhm](?:\d+[hm])? 后重置|重置时间未知，稍后再试)$/.test(reason)) return reason;
    return fallback;
  }

  /** 公开状态只接受约定字段。初始快照不可用时不回退到运行账号源。 */
  private publicSubagentSource() {
    if (!this.subagentStateAccounts) return undefined;
    try {
      const source = this.subagentStateAccounts();
      const accounts: SubagentAccountOption[] = [];
      const seen = new Set<string>();
      for (const { backend, id, group, label, subscription } of source.accounts) {
        if (!isDelegateAccountGroup(group) || backendForGroup(group) !== backend ||
            !Manager.publicSubagentId(id) || typeof label !== 'string') continue;
        const key = group + '\0' + id;
        if (seen.has(key)) continue;
        seen.add(key);
        accounts.push({ backend, id, group, label: Manager.unsafeSubagentText.test(label) ? '委派账号' : label,
          ...(typeof subscription === 'boolean' ? { subscription } : {}) });
      }
      return { accounts, defaults: this.delegateDefaultAccounts?.() ?? {}, unavailableReason: (id: DelegateBackendId) => {
        try {
          const reason = source.unavailableReason(id);
          if (!reason) return undefined;
          return Manager.publicRouteReason(reason, groupLabel(id) + ' 不可用');
        } catch { /* 不公开本机探测异常 */ }
        return groupLabel(id) + ' 不可用';
      } };
    } catch {
      return { accounts: [], defaults: {}, unavailableReason: () => '账号状态暂不可用' };
    }
  }

  /** 公开快照不持有运行后端，避免路线计算隐式查询账号、CLI 或模型目录。 */
  private snapshotRouteDeps(
    allAccounts: readonly SubagentAccountOption[] | null,
    configuredDefaults: Partial<Record<DelegateAccountGroup, string>>,
    unavailableReason?: (id: DelegateBackendId) => string | undefined,
  ): RouteDeps {
    const byGroup = new Map<DelegateAccountGroup, string[]>();
    if (allAccounts) {
      for (const a of allAccounts) {
        let list = byGroup.get(a.group);
        if (!list) byGroup.set(a.group, (list = []));
        list.push(a.id);
      }
    }
    const wrapped = new Map<string, DelegateBackend | null>();
    const wrapBackend = (id: string): DelegateBackend | null => {
      if (wrapped.has(id)) return wrapped.get(id)!;
      if (unavailableReason) {
        if (!isDelegateBackendId(id)) return null;
        const reason = unavailableReason(id);
        const readOnly = async (): Promise<never> => { throw new Error('委派状态只读'); };
        const backend: DelegateBackend = {
          id, label: id,
          available: () => !reason,
          availability: () => reason ? { ok: false, reason } : { ok: true },
          models: readOnly, run: readOnly,
        };
        wrapped.set(id, backend);
        return backend;
      }
      const raw =
        id === 'remote'
          ? (this.delegateBackends?.remote ?? null)
          : (DELEGATE_BACKEND_IDS as readonly string[]).includes(id)
            ? (this.delegateBackends?.[id as DelegateBackendId] ?? null)
            : null;
      if (!raw) {
        wrapped.set(id, null);
        return null;
      }
      let cachedAvail: ReturnType<NonNullable<DelegateBackend['availability']>> | undefined;
      const cachedAccAvail = new Map<string, ReturnType<NonNullable<DelegateBackend['accountAvailability']>>>();
      let cachedAvailable: boolean | undefined;
      const proxy = new Proxy(raw, {
        get(target, prop, receiver) {
          if (prop === 'availability' && target.availability) {
            return () => (cachedAvail ??= target.availability!());
          }
          if (prop === 'accountAvailability' && target.accountAvailability) {
            return (accountId: string) => {
              let hit = cachedAccAvail.get(accountId);
              if (hit === undefined) {
                hit = target.accountAvailability!(accountId);
                cachedAccAvail.set(accountId, hit);
              }
              return hit;
            };
          }
          if (prop === 'available') {
            return () => (cachedAvailable ??= target.available());
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
      wrapped.set(id, proxy);
      return proxy;
    };
    const quotaCache = new Map<string, ReturnType<typeof delegateQuota.check>>();
    const quota: NonNullable<RouteDeps['quota']> = ref => {
      const key = JSON.stringify([ref.backend, ref.accountId, ref.model, ref.pool]);
      const cached = quotaCache.get(key);
      if (cached !== undefined) return cached;
      const block = delegateQuota.check(ref);
      // 全账号额度沿用简短提示。模型池名称只允许公开展示格式。
      const result = block && { ...block, reason: Manager.publicRouteReason(block.reason, '额度已用完') };
      quotaCache.set(key, result);
      return result;
    };
    const models = new Map<string, DelegateModelList | null>();
    const cachedModels: NonNullable<RouteDeps['cachedModels']> = (backend, accountId) => {
      const key = backend + '\0' + accountId;
      if (models.has(key)) return models.get(key)!;
      let list: DelegateModelList | null = null;
      try { list = this.subagentCachedModels?.(backend, accountId) ?? null; }
      catch { /* 缓存不可用时沿用未缓存语义，不探测运行后端 */ }
      models.set(key, list);
      return list;
    };
    return {
      backendFor: wrapBackend,
      ...(unavailableReason ? { quota, cachedModels } : {}),
      ...(allAccounts ? { accountsForGroup: (group: DelegateAccountGroup) => byGroup.get(group) ?? [] } : {}),
      defaultAccountForGroup: group => configuredDefaults[group] ?? null,
    };
  }

  /** 是否存在任意存活进程仍在用旧快照 */
  private hasStaleRunner(): boolean {
    const curId = this.profiles.current().id;
    for (const r of this.runners.values()) {
      if (r.alive && r.profileId != null && r.profileId !== curId) return true;
    }
    return false;
  }

  /**
   * 仅给指定会话创建并绑定专属工具 / 子代理快照，不改动全局 currentProfile / legacyProfile。
   * 须在新建会话首次发消息前调用。
   */
  bindSessionToolProfile(sessionId: string, patch: ToolProfilePatch): { id: string; profile: ToolProfile } {
    const clean = this.validateToolProfilePatch(patch);
    return this.profiles.createForSession(sessionId, clean);
  }

  /**
   * 统一提交工具 / 子代理补丁并按生效方式应用：
   * - new：只提交新快照，已有进程不受影响；
   * - live：提交并向所有存活进程推送最新的 permissions.deny（同步更新 r.profileId）；
   * - session：提交并仅向指定会话的存活进程推送（需传 sessionId）。
   * 内部通过 denyChain 串行化，避免并发修改导致 apply_flag_settings 与 contextCache 乱序覆盖。
   */
  async applyToolProfile(
    patch: ToolProfilePatch,
    apply: ToolProfileApply,
    sessionId?: string,
    cwd?: string,
    receipt?: (field: import('@cosyee/shared').ConfigFieldResult) => void,
  ): Promise<{ state: SubagentState; disabledTools: string[]; disabledAgents: string[] }> {
    if (apply !== 'new' && apply !== 'live' && apply !== 'session') {
      throw new HttpError(400, 'apply 只能是 new、live 或 session');
    }
    if (apply === 'session' && !sessionId) {
      throw new HttpError(400, 'apply 为 session 时必须提供 sessionId');
    }
    const clean = this.validateToolProfilePatch(patch);
    const run = async (): Promise<{ state: SubagentState; disabledTools: string[]; disabledAgents: string[] }> => {
      const hadStale = this.hasStaleRunner();
      // 记录提交前每个存活 runner 的生效快照，用于精确判断是否需要 liveApply
      const prevRunnerProfiles = new Map<string, ToolProfile>();
      for (const r of this.runners.values()) {
        if (!r.alive) continue;
        const pid = r.profileId ?? this.profileIdOf(r.sessionId);
        prevRunnerProfiles.set(r.sessionId, this.profiles.get(pid));
      }
      // apply 为 session / new 时，先锁定其他未显式绑定的非草稿存活 runner，防止被新 currentProfile 或 GC 污染
      if (apply === 'session' || apply === 'new') {
        for (const r of this.runners.values()) {
          if (!r.alive || this.drafts.has(r.sessionId)) continue;
          if (apply === 'session' && r.sessionId === sessionId) continue;
          if (!this.profiles.isBound(r.sessionId)) {
            this.profiles.bind(r.sessionId, r.profileId ?? this.profileIdOf(r.sessionId));
          }
        }
      }
      const { id: newId, profile: current } = this.profiles.commit(clean, apply, sessionId);
      this.mirrorCurrentProfile();

      const targets: V2MainEngine[] =
        apply === 'new'
          ? []
          : apply === 'live'
            ? [...this.runners.values()].filter((r) => r.alive)
            : (() => {
                const t = this.runners.get(sessionId!);
                return t?.alive ? [t] : [];
              })();

      if (targets.length > 0) {
        await Promise.all(targets.map(async (r) => {
          const prevProf = prevRunnerProfiles.get(r.sessionId) ?? current;
          const prevDeny = this.denyForSession(r.sessionId, prevProf, r.engine);
          const nextDeny = this.denyForSession(r.sessionId, current, r.engine);
          const effectiveUnchanged =
            sameStringSet(prevDeny, nextDeny) &&
            sameStringSet(prevProf.disabledAgents, current.disabledAgents) &&
            JSON.stringify(prevProf.subagents) === JSON.stringify(current.subagents);
          if (effectiveUnchanged) {
            r.profileId = newId;
            return;
          }
          // 配置快照已提交。在等待驱动确认前通知原调用，恢复开关不能让旧结果重新获准。
          this.capabilities?.get(r.sessionId)?.refresh();
          if (r.engine === 'claude') this.dual.refreshToolPermissions(r);
          await r.liveApply(nextDeny, newId, receipt);
        }));
      }

      // 刷新有订阅者的会话上下文（有存活进程重采，无进程直接改缓存）
      const hasTools = !!(this.tools || this.customProfiles);
      const hasAgents = !!(this.tools?.agents || this.customProfiles);
      for (const r of this.runners.values()) {
        if (r.alive && this.hasSubscribers(r.sessionId)) {
          void this.fetchContext(r).catch(() => {});
        }
      }
      for (const [id, usage] of this.contextCache) {
        if (this.runners.get(id)?.alive || !this.hasSubscribers(id)) continue;
        const pid = this.profileIdOf(id);
        const eng = this.sessionStore.knownEngineId(id);
        if (!eng) continue;
        const filteredDisabled = filterDisabledToolsForEngine(current.disabledTools, eng, usage.tools ? new Set(usage.tools) : undefined);
        const next: ContextUsage = {
          ...usage,
          ...(hasTools ? { disabledTools: filteredDisabled } : {}),
          ...(hasAgents ? { disabledAgents: [...current.disabledAgents] } : {}),
          ...(usage.toolCatalog
            ? {
                toolCatalog: buildToolCatalog({
                  engine: eng,
                  model: this.sessionStore.configOf(id)?.model,
                  tools: usage.tools ?? [],
                  disabledTools: filteredDisabled,
                }),
              }
            : {}),
        };
        if (pid !== newId) this.showSessionPolicy(next, eng, pid);
        else delete next.profileStale;
        this.contextCache.set(id, next);
        this.emit(id, { t: 'context', sessionId: id, usage: next });
      }

      const shouldNotifySubagents =
        apply !== 'live' ||
        hadStale ||
        clean.subagents !== undefined ||
        clean.agents !== undefined ||
        DELEGATE_TOOL_NAMES.some(name => clean.tools?.[name] !== undefined);
      if (shouldNotifySubagents) this.notifySubagents();
      return {
        state: await this.subagentStateAsync(cwd, sessionId),
        disabledTools: [...current.disabledTools],
        disabledAgents: [...current.disabledAgents],
      };
    };
    const next = this.denyChain.then(run, run);
    this.denyChain = next.then(() => {}, () => {});
    return next;
  }

  private subagentSnapshot() {
    const source = this.publicSubagentSource();
    const allAccounts = source ? source.accounts : this.delegateAccounts?.() ?? null;
    const configuredDefaults: Partial<Record<DelegateAccountGroup, string>> =
      source ? source.defaults : this.delegateDefaultAccounts?.() ?? {};
    const deps = this.snapshotRouteDeps(allAccounts, configuredDefaults, source?.unavailableReason);
    return { allAccounts, configuredDefaults, deps };
  }

  private subagentAccountView(profile: ToolProfile): SubagentAccountView {
    const config = profile.subagents;
    const { allAccounts, configuredDefaults, deps } = this.subagentSnapshot();
    const rawAccounts = (allAccounts ?? []).filter((a) => {
      const b = deps.backendFor(a.backend);
      if (!b) return false;
      if (b.accountAvailability) return b.accountAvailability(a.id).ok;
      if (b.availability) return b.availability().ok;
      return b.available();
    });
    const defaultAccounts: Partial<Record<DelegateAccountGroup, string>> = {};
    for (const group of DELEGATE_ACCOUNT_GROUPS) {
      const groupAccs = rawAccounts.filter((a) => a.group === group);
      if (!groupAccs.length) continue;
      const def = configuredDefaults[group];
      defaultAccounts[group] = def && groupAccs.some((a) => a.id === def) ? def : groupAccs[0]!.id;
    }
    const accounts: SubagentAccountOption[] = rawAccounts.map((a) =>
      defaultAccounts[a.group] === a.id ? { ...a, delegateDefault: true } : a,
    );
    const fallbacks = routeFallbacks(config, deps);
    const status = routeStatus(config, deps);
    // 旧配置允许空命名段等无法投影的名称，避免一项使整份增量失效。
    if (this.subagentStateAccounts) {
      for (const name of Object.keys(config.delegate.agents ?? {})) {
        if (name.split(':').every(Manager.publicSubagentId)) continue;
        delete fallbacks[name];
        delete status['agent:' + name];
      }
      for (const [name, reason] of Object.entries(fallbacks)) {
        fallbacks[name] = Manager.publicRouteReason(reason);
      }
      for (const entry of Object.values(status)) {
        if (entry.reason !== undefined) entry.reason = Manager.publicRouteReason(entry.reason);
      }
    }
    return { accounts, defaultAccounts, routeFallbacks: fallbacks, routeStatus: status };
  }

  /** GET 和通知共用同一发布点。GET 先看到变化时，也必须把差量发给已有订阅者。 */
  private syncSubagentAccounts(profile: ToolProfile): SubagentAccountView {
    this.subagentAccountsQueued = false;
    const empty: SubagentAccountView = { accounts: [], routeFallbacks: {} };
    if (this.subagentStateAccounts && this.subagentAccountsStopped) return empty;
    const view = this.subagentAccountView(profile);
    if (!this.subagentStateAccounts) return view;
    if (this.subagentAccountsStopped) return empty;
    const previous = this.lastSubagentAccounts;
    // 首帧同样经共享协议校验。等价或被拒绝时，GET 与后续差量都沿用已发布基准。
    const patch = makeSubagentAccountPatch(previous ?? empty, view, this.accountOptionsRevision);
    if (!patch) return this.lastSubagentAccounts ??= empty;
    this.lastSubagentAccounts = view;
    if (previous) {
      this.accountOptionsRevision = patch.revision;
      this.broadcast({ t: 'subagents.changed', accountPatch: patch });
    }
    return view;
  }

  private buildSubagentState(agents: ReturnType<typeof toSubagentTypeInfo>[], sessionId?: string | null): SubagentState {
    const cur = this.profiles.current();
    const view = this.syncSubagentAccounts(cur.profile);
    const disabledAgents = [...cur.profile.disabledAgents];
    const sessionStale = typeof sessionId === 'string' && sessionId.length > 0 && this.profileIdOf(sessionId) !== cur.id;
    return {
      config: structuredClone(cur.profile.subagents),
      ...(sessionStale ? { sessionStale: true } : {}),
      ...(this.subagentStateAccounts ? structuredClone(view) : view),
      ...(this.subagentStateAccounts ? { accountOptionsRevision: this.accountOptionsRevision } : {}),
      agents,
      disabledAgents,
    };
  }

  private subagentDirectory(sessionId?: string | null): string {
    const id = sessionId ? this.accounts?.boundAccount?.(sessionId) : undefined;
    if (id && this.accounts?.guestAccount?.(id)) return '';
    if (!this.subagentStateAccounts && !this.subagentConfigDir) return this.accounts?.activeDir?.() ?? baseClaudeHome();
    return this.subagentConfigDir?.() ?? baseClaudeHome();
  }

  /** 当前子代理状态（按全局当前快照计算）；传 sessionId 时若该会话仍用旧快照则标 sessionStale: true */
  subagentState(cwd?: string | null, sessionId?: string | null): SubagentState {
    let validCwd = '';
    if (typeof cwd === 'string' && cwd.trim()) {
      try {
        const norm = normalizeDir(cwd);
        if (fs.statSync(norm).isDirectory()) validCwd = norm;
      } catch { /* 非法或不存在的 cwd：退回只列内置与用户级 */ }
    }
    const configDir = this.subagentDirectory(sessionId);
    const agents = listAllAgents({ configDir, cwd: validCwd }).map(toSubagentTypeInfo);
    return this.buildSubagentState(agents, sessionId);
  }

  /** 异步版 subagentState（HTTP 请求路径使用）：cwd 校验与磁盘 agent 扫描全部异步并走 SWR 缓存 */
  async subagentStateAsync(cwd?: string | null, sessionId?: string | null): Promise<SubagentState> {
    let validCwd = '';
    if (typeof cwd === 'string' && cwd.trim()) {
      try {
        const norm = normalizeDir(cwd);
        if ((await fs.promises.stat(norm)).isDirectory()) validCwd = norm;
      } catch { /* 非法或不存在的 cwd：退回只列内置与用户级 */ }
    }
    const configDir = this.subagentDirectory(sessionId);
    const agents = (await listAllAgentsAsync({ configDir, cwd: validCwd })).map(toSubagentTypeInfo);
    return this.buildSubagentState(agents, sessionId);
  }

  /** 读取某个代理类型的定义正文（按与 GET /api/subagents 相同的合并规则：项目 > 用户 > 插件 > 内置） */
  async subagentAgentPrompt(name: string, cwd?: string | null): Promise<SubagentAgentPromptResponse | null> {
    let validCwd = '';
    if (typeof cwd === 'string' && cwd.trim()) {
      try {
        const norm = normalizeDir(cwd);
        if ((await fs.promises.stat(norm)).isDirectory()) validCwd = norm;
      } catch { /* 非法或不存在的 cwd：退回只列内置与用户级 */ }
    }
    const configDir = this.subagentDirectory();
    const agents = await listAllAgentsAsync({ configDir, cwd: validCwd });
    const found = agents.find((a) => a.name === name);
    if (!found || !found.prompt) return null;
    return {
      name: found.name,
      source: found.source,
      ...(found.path ? { path: found.path } : {}),
      prompt: found.prompt,
    };
  }

  /**
   * 设置自动压缩窗口（null = 不覆盖）：先存下来（新启动的进程经 --settings env 带上），再下发给所有运行中的进程。
   * 实测（claude 2.x）：运行中 apply_flag_settings 的 env 立即生效，get_context_usage 的 autoCompactThreshold 随之变为 窗口 - 33k；
   * 之后再下发 effortLevel / permissions 等其它顶层键不会冲掉它（按顶层键合并）。
   * 设了窗口就同时打开自动压缩（autoCompactEnabled: true 盖过用户 settings.json 的 false，实测启动与运行中都生效）；
   * 恢复默认时 autoCompactEnabled 下发 null，回到用户设置。
   * 恢复默认时下发空 env：进程里已经写入的环境变量未必撤销，重启进程后才确定回到默认。
   */
  async setCompactWindow(window: number | null): Promise<number | null> {
    if (!this.compactWindow) throw new HttpError(500, '未启用压缩窗口设置');
    if (this.compactWindow.get() === window) return window;
    this.compactWindow.set(window);
    const settings = window
      ? { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(window) }, autoCompactEnabled: true }
      : { env: {}, autoCompactEnabled: null };
    // 只对支持 apply_flag_settings 的引擎下发（其余跳过）
    const alive = [...this.runners.values()].filter((r) => r.alive && canRequest(r, 'apply_flag_settings'));
    await Promise.all(
      alive.map(async (r) => {
        try {
          await r.request('apply_flag_settings', { settings });
        } catch { /* 进程忙 / 已退出：下次启动时经 --settings 生效 */ }
        if (this.hasSubscribers(r.sessionId)) void this.fetchContext(r).catch(() => {});
      }),
    );
    // 没有进程、但面板开着的会话：只改设置值，触发点要等进程启动后由 CLI 报告
    for (const [id, usage] of this.contextCache) {
      if (this.runners.get(id)?.alive || !this.hasSubscribers(id)) continue;
      const next = { ...usage, compactWindow: window };
      this.contextCache.set(id, next);
      this.emit(id, { t: 'context', sessionId: id, usage: next });
    }
    return window;
  }

  /**
   * 共享技能只移出本范围。保留原策略，之后重新同步也不能自动解禁。
   */
  async removeSkill(sessionId: string | null, name: string, cwd: string | null): Promise<{ backup: string }> {
    const reason = this.managedHiddenReason(name, sessionId, cwd);
    if (reason) throw new HttpError(400, reason);
    const dir = this.diskConfig(sessionId);
    const source = listDiskSkills(dir,cwd).find(d=>d.name===name);
    const project = source?.source === 'projectSettings' && cwd ? path.resolve(cwd) : null;
    let backup: string;
    try {
      backup = removeDiskSkill(name, dir, cwd);
    } catch (e) {
      throw new HttpError(400, e instanceof Error ? e.message : String(e));
    }
    this.capabilities?.refreshSkills(new Set([name]),project);
    const affected = (id:string) => !project || path.relative(this.cwdOf.get(id) ?? this.runners.get(id)?.cwd ?? '.', project) === '';
    if (!project) this.removedSkills.add(name);
    else {
      const removed = this.removedProjectSkills.get(project) ?? new Set<string>();
      removed.add(name);
      this.removedProjectSkills.set(project, removed);
    }
    for (const [id,list] of this.initSkills) if (affected(id)) this.initSkills.set(id,list.filter(n=>n!==name));
    for (const [key,list] of this.initSkillsByCwd) {
      if (!project || path.relative(key,project)==='') this.initSkillsByCwd.set(key,list.filter(n=>n!==name));
    }
    // 只对支持 apply_flag_settings 的引擎下发（其余跳过）
    const alive = [...this.runners.values()].filter((r) => r.alive && affected(r.sessionId) && canRequest(r, 'apply_flag_settings'));
    await Promise.all(
      alive.map(async (r) => {
        try {
          await r.request('apply_flag_settings', { settings: { skillOverrides: { ...this.skillModes(r.sessionId, r.cwd), [name]: 'off' } } });
        } catch { /* 进程忙 / 已退出 */ }
        if (this.hasSubscribers(r.sessionId)) void this.fetchContext(r).catch(() => {});
      }),
    );
    for (const [id, usage] of this.contextCache) {
      if (!affected(id) || this.runners.get(id)?.alive || !this.hasSubscribers(id)) continue;
      const next = { ...usage, skills: usage.skills.filter((s) => s.name !== name) };
      this.contextCache.set(id, next);
      this.emit(id, { t: 'context', sessionId: id, usage: next });
    }
    return { backup };
  }

  /** 查找 skill 在磁盘上的目录（用于「打开文件位置」）；找不到返回 null */
  skillDir(sessionId: string | null, name: string, cwd: string | null): string | null {
    return listDiskSkills(this.diskConfig(sessionId), cwd).find((s) => s.name === name)?.dir ?? null;
  }

  private skillDetailOptions(sessionId: string | null, name: string, cwd: string | null): ReadSkillDetailOptions {
    const sid = sessionId ?? '';
    const effectiveCwd = cwd ?? (sessionId ? this.runners.get(sessionId)?.cwd ?? null : null);
    const configDir = this.diskConfig(sessionId);
    const modes = this.skillModes(sid, effectiveCwd);
    const ctx = sessionId ? this.contextCache.get(sessionId) ?? null : null;
    const contextSkill = ctx?.skills.find((s) => s.name === name) ?? null;
    const initSkills =
      (sessionId ? this.initSkills.get(sessionId) : null) ??
      (effectiveCwd && configDir ? this.initSkillsByCwd.get(effectiveCwd) : null) ??
      null;
    const hiddenReason = this.managedHiddenReason(name, sessionId, effectiveCwd);
    return {
      name,
      configDir,
      cwd: effectiveCwd,
      claudeJsonFile: configDir && claudeJsonPath(configDir === baseClaudeHome() ? null : configDir),
      pluginDir: this.pluginDir?.() ?? null,
      modes,
      contextSkill,
      initSkills,
      hiddenReason,
    };
  }

  /** 读取 skill 的 SKILL.md 全文与元信息；不存在时抛 404 */
  async readSkillDetail(sessionId: string | null, name: string, cwd: string | null): Promise<SkillDetail> {
    const detail = readSkillDetailFromDisk(this.skillDetailOptions(sessionId, name, cwd));
    if (!detail) throw new HttpError(404, '找不到这个 skill');
    const skillPolicy = sessionId ? this.skillPoliciesFor(sessionId, cwd)?.get(name) : undefined;
    return skillPolicy ? { ...detail, mode: legacySkillMode(skillPolicy), skillPolicy } : detail;
  }

  /** 保存或恢复默认 skill 的 SKILL.md；成功后触发活跃会话重新采集上下文 */
  async saveSkill(
    sessionId: string | null,
    name: string,
    cwd: string | null,
    raw: string,
    baseHash: string,
    opts?: { reset?: boolean },
  ): Promise<SkillSaveResult> {
    const result = saveSkillDetail({
      ...this.skillDetailOptions(sessionId, name, cwd),
      raw,
      baseHash,
      reset: opts?.reset === true,
    });
    const hit = this.scanDiskSkills(sessionId ?? '',cwd)?.find(d=>d.name===name);
    this.capabilities?.refreshSkills(new Set([name]),hit?.source==='projectSettings' && cwd ? path.resolve(cwd) : null);
    for (const r of this.runners.values()) {
      if (r.alive && (r.sessionId === sessionId || this.hasSubscribers(r.sessionId))) {
        void this.fetchContext(r).catch(() => {});
      }
    }
    return result;
  }

  /**
   * 开关 MCP 服务器（CLI 的 mcp_toggle，按项目写进 ~/.claude.json，与终端 /mcp 相同）。
   * 会话没有进程时先拉起探测进程。打开后服务器异步连接，稍后再采两次。
   */
  async toggleMcp(id: string, server: string, enabled: boolean, cwdHint?: string, draft = false): Promise<ContextUsage | null> {
    let r = this.runners.get(id);
    if (!r?.alive && (draft || this.drafts.has(id))) {
      throw new HttpError(400, '当前引擎不支持在草稿中切换 MCP');
    }
    if (!r?.alive) r = await this.startProbe(id, cwdHint, draft);
    // 引擎不支持 mcp_toggle：明确拒绝（用户主动操作，不静默吞掉）
    if (!canRequest(r, 'mcp_toggle')) throw new HttpError(400, '当前引擎不支持切换 MCP');
    try {
      await r.request('mcp_toggle', { serverName: server, enabled });
    } catch (e) {
      throw new HttpError(502, `切换 MCP 失败：${e instanceof Error ? e.message : String(e)}`);
    }
    const usage = await this.fetchContext(r).catch(() => this.getContext(id));
    if (enabled) {
      this.refetchLater(r, 2000);
      this.refetchLater(r, 6000);
    }
    return usage;
  }

  // ───────────── 改名 / 已读 ─────────────

  async rename(id: string, cwd: string, title: string): Promise<void> {
    const t = String(title ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (!t) throw new HttpError(400, '标题不能为空');
    if (t.length > TITLE_MAX_INPUT) throw new HttpError(400, '标题过长');
    if (!this.runners.has(id) && !await this.sessions.locate(id, cwd)) throw new HttpError(404, '会话不存在');
    if (!this.autoTitle) throw new HttpError(503, '会话标题存储不可用');
    await this.autoTitle.manual(id, cwd, t);
  }

  async migrateTitles(paths: string[]) {
    for (const cwd of paths) {
      if (this.shuttingDown) return;
      for (const { id } of await this.sessions.list(cwd)) {
        if (this.shuttingDown) return;
        try { await this.transcriptWrites.importTitle(id, cwd, sid => this.sessions.titleVisible(sid)); }
        catch { console.warn('[title] migration failed', id); }
      }
      this.changes.structure(cwd);
    }
  }

  viewed(id: string, cwd: string): void {
    // 点击查看：置顶顺延 15 分钟
    this.pins?.touch(id);
    if (this.dots.viewed(id)) this.changed(id, normalizeDir(cwd));
  }

  /** 源会话是自我优化 Skill 阶段会话时，让派生会话继承隐藏标记；movePointer=true 时把阶段指针与活跃跟踪切到新会话 */
  private inheritStageSession(fromId: string, toId: string, cwd: string, movePointer: boolean): boolean {
    const mark = this.store?.getSkillOptSession(fromId);
    if (!mark) return false;
    const current = this.store!.getSkillOptSession(toId);
    if (current && (current.target !== mark.target || current.stage !== mark.stage)) return false;
    this.store!.setSkillOptSession(toId, mark);
    if (movePointer) this.evolve?.onStageSessionContinued(fromId, toId, mark, cwd);
    return true;
  }

  // ───────────── 分支（fork） ─────────────

  private claudeForkAccountId(id: string): string | null {
    const runner = this.runners.get(id);
    if (runner?.accountId) {
      // 进程账号优先，但不能借它绕过已失效的显式绑定。
      if (this.accounts?.boundAccount?.(id) != null) this.resolveClaudeAccount(id);
      return runner.accountId;
    }
    if (runner || !this.accounts?.resolveForFork || !this.accounts.boundAccount) {
      const account = this.resolveClaudeAccount(id);
      if (!account?.id) throw new HttpError(409, ACCOUNT_UNAVAILABLE);
      return account.id;
    }
    const bound = this.accounts.boundAccount(id);
    const account = this.accounts.resolveForFork(id);
    if (account === null && bound === null) return null;
    if (!account?.id || (bound !== null && account.id !== bound)) throw new HttpError(409, ACCOUNT_UNAVAILABLE);
    return account.id;
  }

  /**
   * 从某条用户消息之前（省略 targetId 则复制整份记录）分支出一个新会话（只复制记录文件，不启动进程；源会话与它的进程都不受影响）。
   * 记下「新会话 ← 来源会话」，分支点之前的子代理记录仍在来源会话目录下，打开它们时顺着这条链找。
   */
  async fork(id: string, cwd: string, targetId?: string): Promise<{ sessionId: string }> {
    // Claude 只复制本地记录，源会话在做什么都不受影响。
    if (this.engineIdOf(id, normalizeDir(cwd)) !== 'claude') return this.exclusive(id, '分支', () => this.forkSession(id, cwd, targetId));
    const done = this.trackSessionWork(id);
    try { return await this.forkSession(id, cwd, targetId); }
    finally { done(); }
  }

  private async forkSession(id: string, cwd: string, targetId?: string): Promise<{ sessionId: string }> {
    const dir = normalizeDir(cwd);
    const srcProfileId = this.profileIdOf(id);
    // 发起不可撤销的原生分支前先检查；等待结束后仍须按当前原件核实复制。
    try { this.decisionStore?.notes.checkForkSource(id); }
    catch { throw new HttpError(409, '来源纪要受限或不可读，未创建分支；原件已保留'); }
    // 分支沿用来源会话的账号：消息段的提示词缓存按组织隔离，换了账号首轮会把整段历史重写一遍
    const binding = this.knownBinding(id, dir);
    const srcAccountId = binding.engine !== 'claude'
      ? this.runners.get(id)?.accountId ?? this.sessionAccount(id)?.id ?? null
      : this.claudeForkAccountId(id);
    let nativeId: string | undefined;
    let branchId: string | undefined;
    let temporary: V2MainEngine | undefined;
    // 之前没补完的分支留给下次启动，本次失败只撤掉自己新建的。
    const unfinished = new Set(binding && binding.engine !== 'claude'
      ? this.dual.pendingForks(id).map(({ session }) => session) : []);
    const releaseUnusedSource = async () => {
      // A second request can adopt or replace the source during either fork.
      // Only the current fork itself may still be using our temporary owner.
      if (temporary && this.runners.get(id) === temporary && temporary.status === 'idle' &&
          !temporary.phase && !temporary.queueItems().length && !this.hasPendingSessionWork(id, 1)) {
        await this.awaitRunnerExit(id);
      }
    };
    if (binding && binding.engine !== 'claude') {
      // 先拒绝，不为它启动进程
      if (isAcpEngine(binding.engine)) throw new HttpError(400, '不支持分支');
      if (binding.engine === 'agy' && targetId) throw new HttpError(400, 'agy 只支持整会话分支');
      if (!binding.nativeId || !await this.sessions.locate(id, dir)) throw new HttpError(404, '会话不存在');
      const existing = this.runners.get(id);
      const config = existing?.config ?? this.sessionStore.configOf(id);
      if (!config) throw new HttpError(400, '缺少会话配置');
      const engine = existing ?? this.createEngine(id, dir, false, config, true);
      if (!engine.fork || !engine.caps.fork) throw new HttpError(400, '不支持分支');
      if (!existing) this.runners.set(id, engine);
      if (!existing) temporary = engine;
      try {
        nativeId = await engine.fork(targetId);
        branchId = this.dual.forkId(id, nativeId);
      } catch (e) {
        this.dropForks(id, unfinished);
        if (temporary) await releaseUnusedSource();
        else if (!existing) await this.awaitRunnerExit(id);
        throw e;
      }
    }
    let res: { sessionId: string };
    try {
      res = branchId ? await this.transcriptWrites.fork(id, dir, targetId, branchId) : await this.transcriptWrites.fork(id, dir, targetId);
    } catch (error) {
      // 原生线程撤不掉，只撤登记，否则重启会把已经报错的分支又建出来。
      if (branchId) this.dropForks(id, unfinished);
      // Only release our own still-idle probe.
      if (temporary) await releaseUnusedSource();
      throw error;
    }
    if (nativeId && binding) this.bindFork(id, res.sessionId, { ...binding, nativeId });
    else if (!binding || binding.engine === 'claude') {
      // Claude 通过本地历史分支，没有额外的 nativeId。查看上下文时也应沿用来源会话的模型和模式。
      this.bindFork(id, res.sessionId);
    }
    if (!nativeId && this.accounts && srcAccountId) this.sessionStore.bind(res.sessionId, { engine: 'claude', accountId: srcAccountId });
    this.finishFork(id, res.sessionId, dir, srcProfileId);
    if (branchId) this.finishForkIntent(branchId);
    return res;
  }

  private bindFork(from: string, child: string, binding?: SessionEngineBinding) {
    if (binding) this.sessionStore.bind(child, binding);
    const config = this.runners.get(from)?.config ?? this.sessionStore.configOf(from);
    if (config) this.sessionStore.setConfig(child, { ...config });
  }

  /** 分支的历史和绑定都有了，登记其余附属信息。断电后可以重复执行 */
  private finishFork(from: string, child: string, dir: string, profileId = this.profileIdOf(from)) {
    // 不走交接的布尔降级路径。409 不撤销已有历史或 fork intent，恢复时只认同一复制。
    let copied = false;
    try {
      const result = this.decisionStore?.notes.copyForFork(from, child, dir);
      copied = result === 'copied' || result === 'restored';
    } catch {
      throw new HttpError(409, `分支 ${child} 的纪要复制未完成，原件已保留，请核实后恢复`);
    }
    this.sessionStore.setFork(child, dir, from);
    this.inheritStageSession(from, child, dir, false);
    this.profiles.bind(child, profileId);
    // 新开的分支会话自动置顶
    this.cwdOf.set(child, dir);
    if (copied) this.refreshDecisions(child);
    if (this.pins?.autoPin(child, dir)) this.changes.scope('pins');
    this.changes.structure(dir);
  }

  private finishForkIntent(child: string) {
    // 附属信息由 StateStore 异步写入，写完才能销掉记录。
    return Promise.resolve(this.sessionStore.idle() ?? this.store?.idle()).then(() => {
      if (!this.shuttingDown) this.dual.local.store.finishIntent(child, 'fork');
    }).catch(error => this.coordinator.recovery.backgroundFailure(child, error));
  }

  private dropForks(from: string, keep: ReadonlySet<string>) {
    if (this.shuttingDown) return;
    try {
      for (const { session } of this.dual.pendingForks(from)) if (!keep.has(session)) this.dropFork(session);
    } catch (error) { console.warn('[engine-v2] 撤销分支登记失败', from, error); }
  }

  private dropFork(child: string) {
    this.dual.dropFork(child);
    this.sessionStore.unbind(child, 'engine');
  }

  /** 上次分支没建完：接着建；来源历史已经没有时撤掉登记 */
  private async recoverFork(child: string, { from, messageId, cwd }: ForkIntent) {
    const done = this.trackSessionWork(child);
    try {
      await this.transcriptWrites.fork(from, cwd, messageId, child, true);
      if (this.shuttingDown) return;
      this.finishFork(from, child, cwd);
      return this.finishForkIntent(child);
    } catch (error) {
      if (this.shuttingDown) return;
      if (error instanceof HttpError && (error.status === 404 || error.status === 400)) this.dropFork(child);
      else this.coordinator.recovery.backgroundFailure(child, error);
      this.dots.markUnread(from);
    } finally { done(); }
  }

  /** 本进程里是否有这个会话的 CLI 进程（刚新建、会话文件还没写出来时也算） */
  hasLiveRunner(id: string): boolean {
    return this.runners.has(id) || this.replacingRunner.has(id);
  }

  /** 本进程里所有正在运行的主会话 id */
  liveSessionIds(): string[] {
    return [...new Set([...this.runners.keys(), ...this.replacingRunner.keys()])];
  }

  /** 是否为尚未发出首条消息的新会话草稿 */
  isDraft(id: string): boolean {
    return this.drafts.has(id);
  }

  private checkNotPurging(id: string): void {
    if (this.purging.has(id)) throw new HttpError(409, '会话正在永久删除');
  }

  /** Cover async gaps before the corresponding runner or queue owner exists. */
  private trackSessionWork(id: string) {
    this.checkNotPurging(id);
    this.sessionWork.set(id, (this.sessionWork.get(id) ?? 0) + 1);
    return () => {
      const left = (this.sessionWork.get(id) ?? 1) - 1;
      if (left) this.sessionWork.set(id, left);
      else this.sessionWork.delete(id);
    };
  }

  private hasPendingSessionWork(id: string, ownOperations = 0) {
    return this.shuttingDown || this.coordinator.occupants(id).some(f => f !== 'purge' && !(ownOperations && typeof f === 'object')) ||
      (this.sessionWork.get(id) ?? 0) > ownOperations ||
      this.coordinator.recovery.busy(id) || this.retrying.has(id) ||
      this.dots.isRunning(id) || !!this.dots.getInflight(id) ||
      this.hasPendingPrompt(id) || this.dual.local.mailbox.hasOutstanding(id);
  }

  /** No missing projection can prove that a durable native session is a ghost. */
  private protectedGhost(id: string): boolean {
    const dual = this.dual;
    return (this.purging.has(id) || this.hasPendingSessionWork(id) || this.hasLiveRunner(id) ||
      dual.hasOwner(id) || !!dual.local.store.get(id));
  }

  /** Called by Trash after validating the whole group and before any unlink. */
  async preparePurge(ids: readonly string[]) {
    const locked = new Set(ids);
    const release = () => {
      for (const id of locked) this.purging.delete(id);
      locked.clear();
    };
    const check = (id: string, allowIdle: boolean) => {
      const runner = this.runners.get(id);
      if (this.hasPendingSessionWork(id) || (runner ? !allowIdle || runner.status !== 'idle' ||
          runner.phase || runner.queueItems().length : this.dual.hasOwner(id))) {
        throw new HttpError(409, '会话仍有待处理任务、排队消息或未确认投递，无法永久删除');
      }
    };
    for (const id of locked) {
      const decision = this.coordinator.admit(id, 'delete');
      if (decision.action === 'reject') throw new HttpError(409, decision.error);
      check(id, true);
    }
    for (const id of locked) this.purging.add(id);
    try {
      for (const id of locked) {
        const runner = this.runners.get(id);
        if (!runner) continue;
        check(id, true);
        runner.shutdown();
        let timeout: NodeJS.Timeout | undefined;
        try {
          await Promise.race([runner.whenClosed(), new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new HttpError(409, '会话尚未退出，无法永久删除')), 5000);
          })]);
        } finally { clearTimeout(timeout); }
        if (runner.exited && this.runners.get(id) === runner) this.runners.delete(id);
      }
      for (const id of locked) check(id, false);
      // Trash may now be between unlinking the files and removing the
      // runtime binding. Do not dispose its store until Trash's finally.
      let finish!: () => void;
      const completed = new Promise<void>(resolve => { finish = resolve; });
      if (locked.size) this.activePurges.add(completed);
      return {
        remove: (id: string, cwd?: string) => {
          if (locked.has(id) && this.purging.has(id)) {
            this.coordinator.pendingFlows.delete(id);
            const { store, mailbox, handoffs } = this.dual.local;
            store.transaction(() => {
              handoffs.purge(id);
              mailbox.forget(id);
            });
          }
          // 冷会话也要保留位置到 forgetSession 清完纪要之后。
          if (cwd && !this.cwdOf.has(id)) this.cwdOf.set(id, cwd);
        },
        release: () => {
          release();
          this.activePurges.delete(completed);
          finish();
        },
      };
    } catch (error) {
      release();
      throw error;
    }
  }

  /** 永久删除 / 清理幽灵会话时清掉该会话的全部内存、sidecar 与 state.json 状态记录；软删除不调用 */
  forgetSession(id: string, opts?: { notify?: boolean; ghost?: boolean; cwd?: string }): void {
    const removedDir = opts?.cwd ?? this.cwdOf.get(id) ?? this.sessions?.cachedCwd?.(id);
    // A ghost check can race a send while awaiting the filesystem. Recheck
    // before any destructive side effects (including releasing browser tabs).
    if (this.replacingRunner.has(id)) throw new HttpError(409, '会话正在更换进程，无法清理');
    if (!this.purging.has(id) && ((opts?.ghost && this.protectedGhost(id)) || this.dual.local.mailbox.hasOutstanding(id))) {
      throw new HttpError(409, '会话仍有原生记录或未完成的投递，无法清理');
    }
    this.turnEndListeners.delete(id);
    this.foreground.end(id);
    this.coordinator.forget(id);
    this.quotaRetryPaused.delete(id);
    this.drafts.delete(id);
    this.unstarted.delete(id);
    this.revertedDrafts.delete(id);
    if (!opts?.ghost) this.decisionStore?.delete(id);
    this.toolResults?.deleteSession(id);
    this.cwdOf.delete(id);
    this.clearSessionAccountCache(id);
    this.pendingInitNotes.delete(id);
    const jobs = this.delegateJobs.get(id);
    if (jobs) {
      jobs.forget();
      this.delegateJobs.delete(id);
    }
    // 会话彻底删除：释放其浏览器页签与恢复清单，再注销 caller 登记
    const browserCaller = sessionCallerOf(id);
    const rel = releaseBrowserCallerId(browserCaller);
    if (rel && typeof (rel as PromiseLike<void>).then === 'function') {
      void Promise.resolve(rel).finally(() => unregisterBrowserCaller(browserCaller));
    } else {
      unregisterBrowserCaller(browserCaller);
    }
    this.stops?.clear(id);
    this.dots?.setStop?.(id, null);
    this.dots?.viewed?.(id);
    this.dots?.clearInflight(id);
    this.dots?.setBackground(id, 0, 'delegate');
    this.dots?.setAttention?.(id, false);
    this.dots?.setWaiting?.(id, false);
    this.pins?.clear(id);
    this.sessionStore.remove(id);
    if (!this.profiles.unbind(id)) this.profiles.gc();
    this.waitingOf.delete(id);
    this.persistentOf.delete(id);
    this.capabilities?.ingress.clear(id);
    this.promptStore?.delete(id);
    this.translationStore?.delete(id);
    abortSessionSecretWaiters(id);
    void this.delegateRecord?.deleteSession(id);
    this.store?.clearSessionState(id);
    if (opts?.notify !== false) {
      this.changes.structure(removedDir);
      this.changes.scope('pins', 'deleted');
    }
  }

  // ───────────── 错误停止与自动重试 ─────────────

  /** 注册重启自动续接消息的额外文案提供方（如待投递用户消息、编译重启结果）；返回取消注册函数 */
  registerResumeExtras(provider: ResumeExtrasProvider): () => void {
    this.resumeExtrasProviders.push(provider);
    return () => {
      const i = this.resumeExtrasProviders.indexOf(provider);
      if (i >= 0) this.resumeExtrasProviders.splice(i, 1);
    };
  }

  private collectResumeExtras(sessionId: string): string[] {
    const out: string[] = [];
    for (const fn of this.resumeExtrasProviders) {
      try {
        const items = fn(sessionId);
        if (Array.isArray(items)) {
          for (const s of items) {
            if (typeof s === 'string' && s.trim()) out.push(s);
          }
        }
      } catch { /* 单个扩展点异常不影响主流程续接 */ }
    }
    return out;
  }

  private stopUnavailableEngine(id: string): boolean {
    const held = this.stops?.get(id) ?? null;
    let reason: string | null = null;
    try {
      this.sessionStore.resolveExistingBinding(id, { cwd: this.cwdOf.get(id) });
      if (this.missingClaudeBinding(id)) reason = ACCOUNT_UNAVAILABLE;
    } catch (e) {
      reason = e instanceof Error ? e.message : String(e);
    }
    if (!reason) return false;
    this.coordinator.retry.unavailable(id, reason, held);
    return true;
  }

  private recoveryRunner(id: string, cwd: string, config: SessionConfig, isNew = false) {
    const existing = this.runners.get(id);
    if (existing) this.checkRunnerAccount(id, existing);
    const runner = existing ?? this.createEngine(id, cwd, isNew, config, false);
    if (!existing) this.runners.set(id, runner);
    return runner;
  }

  private replayExternal(id: string, key: string): boolean {
    if (this.shuttingDown) throw new Error('服务正在关闭');
    if (this.dual.local.mailbox.messageState(id, key) === 'absent') return false;
    this.coordinator.recovery.resumeExternal(id);
    return true;
  }

  /** 恢复非发送操作；旧发送意图已经由信箱迁移。 */
  private recoverOperations() {
    const store = this.dual.local.store;
    const recovery = this.coordinator.recovery;
    this.switches.recover();
    for (const { session: id, data } of recovery.recoveryIntents<ForkIntent>('fork')) {
      try { recovery.takeOperation('fork', id, () => {
        const row = store.get(id);
        if (!row || row.account.type === 'claude') return;
        // 历史文件可能已经可见，先绑好引擎，否则会被当成 Claude 会话打开。
        this.bindFork(data.from, id, { engine: row.account.type as EngineId, accountId: row.account.accountId, nativeId: data.nativeId });
        return this.recoverFork(id, data);
      }); } catch (error) { recovery.isolate(id, error, () => this.dots.markUnread(id)); }
    }
    this.handoffs.recoverSaved();
    for (const { session: id } of recovery.recoveryIntents('handoff')) {
      try { this.handoffs.recoverHandoff(id); }
      catch (error) { recovery.isolate(id, error); }
    }
    for (const { session: id } of recovery.recoveryIntents('rewind')) {
      try { recovery.takeOperation('rewind', id, () => {
        const row = store.get(id);
        if (row) return this.recoverRewind(id, row.cwd);
      }); } catch (error) { recovery.isolate(id, error, () => this.dots.markUnread(id)); }
    }
  }

  private undelivered(id: string) {
    return !!this.stops?.get(id)?.undelivered && this.dual.local.mailbox.hasBlockedDelivery(id);
  }

  /** Runner 报告本轮因错误停止或进程异常退出：按规则记录并安排自动重试 */
  private onRunnerStopped(id: string, ev: RunnerStopInfo, runner?: V2MainEngine, held?: StopInfo | null): void {
    const quota = this.quotaCompacts.get(id);
    if (quota && !quota.restored) {
      if (quota.snapshot.phase === 'compacting') {
        quota.failure = ev.reason.trim() || '压缩失败';
        quota.settle?.(quota.failure);
      }
      return;
    }
    const account = this.coordinator.retry.stopped(id, ev, held, runner)?.account;
    if (ev.kind === 'rate_limit' && account) {
      // 同时让委派路线知道这个账号额度用完了（routes 按 delegateQuota.check 跳过），下一轮成功时解除
      try {
        const quotaState = runner && this.claudeQuota.get(runner);
        if (this.claudeGeneration && (!quotaState?.current() || runner?.accountId !== account)) return;
        delegateQuota.noteFailure('claude', account, null, ev.reason);
        if (quotaState) quotaState.noted = true;
        else this.quotaNoted.add(id);
      } catch { /* ignore */ }
    }
  }

  /** 本回合成功：解除之前因 rate_limit 记下的额度用完 */
  private noteQuotaTurnOk(id: string, accountId: string | null, runner: V2MainEngine): void {
    if (this.claudeGeneration) {
      const state = this.claudeQuota.get(runner);
      if (!state?.noted || !state.current()) return;
      state.noted = false;
    } else if (!this.quotaNoted.delete(id)) return;
    if (!accountId) return;
    try {
      delegateQuota.noteSuccess('claude', accountId, null);
    } catch { /* ignore */ }
  }

  // ───────────── 关闭 ─────────────

  /** 优雅关闭：清理重试轮询、关闭所有进程并等待退出（最多 timeoutMs）。 */
  async shutdown(timeoutMs = 4000): Promise<void> {
    // 静默中止所有委派任务（保留磁盘上的 running 状态，下次启动时据此报告中断）
    this.shuttingDown = true;
    for (const entry of this.activeAccountSwitches.values()) entry.wakeCompact?.();
    this.changes.dispose();
    void this.coordinator.dispose();
    this.shutdownEpoch++;
    this.dual.stopDelivery();
    this.foreground.close();
    this.subagentAccountsStopped = true;
    this.subagentAccountsQueued = false;
    this.lastSubagentAccounts = undefined;
    for (const [id, active] of this.activeHandoffs) this.handoffs.endHandoff(id, active);
    for (const quota of this.quotaCompacts.values()) {
      quota.cancelled = '服务正在关闭';
      quota.settle?.(quota.cancelled);
    }
    this.autoTitle?.stop();
    this.turnEndListeners.clear();
    this.pendingInitNotes.clear();
    this.eventNames.clear();
    this.unsubStops?.();
    this.unsubStops = null;
    try {
      for (const [id, j] of this.delegateJobs) {
        j.abortAll();
        this.dots?.setBackground(id, 0, 'delegate');
      }
      const deadline = Date.now() + timeoutMs;
      await this.stopRunners(timeoutMs);
      // 进行中的换号会随进程退出而失败，等它把记录和绑定退回原账号，调用方随后就要关库。
      const switches = [...this.activeAccountSwitches.values()].map(s => s.promise);
      if (switches.length) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([Promise.all(switches),
          new Promise(r => { timer = setTimeout(r, Math.max(0, deadline - Date.now())); })]);
        clearTimeout(timer);
      }
    } finally {
      if (this.activePurges.size) await Promise.all(this.activePurges);
    }
  }

  /** 结束所有 claude 进程并等待退出（最多 timeoutMs）。委派任务不受影响 */
  private async stopRunners(timeoutMs: number): Promise<void> {
    const rs = [...this.runners.values()];
    for (const r of rs) r.shutdown(Math.min(2000, timeoutMs));
    const deadline = Date.now() + timeoutMs;
    // 只等这一批：等待期间委派完成通知可能为会话拉起新进程，它不该被杀
    const pending = () => rs.filter((r) => this.runners.get(r.sessionId) === r);
    while (pending().length > 0 && Date.now() < deadline) await new Promise((res) => setTimeout(res, 50));
    for (const r of pending()) r.killSync();
  }

  /** 发送账号切换状态事件（推给订阅该会话的连接） */
  emitAccountSwitch(ev: AccountSwitchEvent): void {
    const msg: ServerMsg = {
      t: 'account-switch',
      sessionId: ev.sessionId,
      state: ev.state,
      ...(ev.from !== undefined ? { from: ev.from } : {}),
      ...(ev.to !== undefined ? { to: ev.to } : {}),
      ...(ev.phase !== undefined ? { phase: ev.phase } : {}),
      ...(ev.error !== undefined ? { error: ev.error } : {}),
      ...(ev.forced !== undefined ? { forced: ev.forced } : {}),
    };
    this.emit(ev.sessionId, msg);
    if (ev.sessionId !== '*') this.changed(ev.sessionId);
    try {
      this.onAccountSwitch?.(ev);
    } catch {
      // 忽略通知回调异常
    }
  }

  /** 读取单个会话的账号切换事件日志 */
  accountSwitchLog(id: string): AccountSwitchLogEntry[] {
    return this.switchLog?.read(id) ?? [];
  }

  /** 查询单个会话当前进行中的账号切换信息（无则返回 null） */
  pendingAccountSwitch(id: string): PendingAccountSwitch | null {
    const active = this.activeAccountSwitches.get(id);
    // 同账号只写绑定，不发完成事件，目录不能留下等待态。
    if (!active || active.from === active.to) return null;
    return { to: active.to, since: active.since };
  }

  /** 列出当前有存活 Runner 的主会话（供全局账号切换筛选受影响会话） */
  listActiveSessions(): Array<{ id: string; accountId: string | null; running: boolean; cwd?: string }> {
    const out: Array<{ id: string; accountId: string | null; running: boolean; cwd?: string }> = [];
    for (const [id, r] of this.runners) {
      if (r.exited) continue;
      out.push({
        id,
        accountId: r.accountId,
        running: r.status !== 'idle',
        cwd: r.cwd,
      });
    }
    return out;
  }

  /** 查询单个主会话当前阶段（forced 排空时优先读 inflight 落盘阶段） */
  sessionPhase(id: string): InflightPhase | null {
    return this.dots.getInflight(id)?.phase ?? this.runners.get(id)?.phase ?? null;
  }

  /** 检查单个主会话是否存在待用户回应的 prompt */
  hasPendingPrompt(id: string): boolean {
    return (
      (this.runners.get(id)?.promptItems().length ?? 0) > 0 ||
      (this.promptStore?.read(id).prompts.length ?? 0) > 0
    );
  }

  /** 清理单个会话与账号相关的内存缓存（换号后下次启动重新采集） */
  clearSessionAccountCache(id: string): void {
    this.capabilities?.forget(id);
    this.cancelLiveContext(id);
    this.cancelMcpRetry(id);
    this.eventNames.delete(id);
    this.settingsCache.delete(id);
    this.configRevisions.delete(id);
    this.contextCache.delete(id);
    this.probing.delete(id);
    this.initSkills.delete(id);
    this.initSlash.delete(id);
    this.initTools.delete(id);
    this.initToolsMeta.delete(id);
    this.engineContext.delete(id);
    this.advisors.delete(id);
    this.compression.forget(id);
    this.learnedToolTokens.delete(id);
    this.announced.delete(id);
  }

  private resolveApi(accountId: string, dir: string | null): ApiConfig | null {
    if (!this.accounts?.resolveApi) return readApiConfig(dir);
    try {
      return this.accounts.resolveApi(accountId, dir);
    } catch {
      throw new HttpError(409, 'Claude 账号配置不可用');
    }
  }

  /** 目标账号的模型来源：订阅账号 api=false；API / Kiro / CodeBuddy 带生效映射 */
  private alignAccountOf(accountId: string, dir: string | null): AlignAccount {
    const guest = this.accounts?.guestAccount?.(accountId);
    const api = guest ? null : this.resolveApi(accountId, dir);
    return {
      api: guest?.api ?? !!api,
      models: (guest ? this.accounts?.guestModels?.(accountId) : api?.models) ?? null,
      cliModels: this.accountModels?.cliModels?.(accountId) ?? null,
    };
  }

  cancelHandoff(id: string) { return this.handoffs.cancelHandoff(id); }
  resetHandoff(id: string, stop = this.stops?.get(id)) {
    const from = stop?.account ?? this.sessionAccount(id)?.id ?? DEFAULT_ID;
    return { from, choice: this.handoffs.resetHandoffRequest(id, from) };
  }

  startHandoff(id: string, req: HandoffPref) { return this.handoffSession(id, req, { background: true }); }
  handoffSession(id: string, choice: HandoffPref, opts: HandoffOptions = {}) {
    return this.coordinator.run({ type: 'handoff', sessionId: id, choice },
      opts.record === false ? { by: 'system', reason: 'recovery' } : { by: 'user' }, opts);
  }

  isQuotaCompactActive(id: string): boolean {
    if (this.quotaCompacts.has(id)) return true;
    // 服务可在代理就绪、startRecovery 执行之前接收 HTTP / WS 请求。
    if (this.coordinator.recovery.recoveryStarted) return false;
    const info = this.stops?.get(id);
    return info?.state === 'compacting' || !!info?.quotaCompact;
  }

  private checkCompactTarget(id: string, target: CompactTarget): string | undefined {
    if (!isCompactTarget(target)) return '请选择压缩账号和模型';
    try {
      const engine = this.engineIdOf(id);
      const original = this.sessionAccount(id);
      if (!original) return '原账号不可用';
      if (original.id === target.account) return '请选择其它账号进行压缩';
      validateEngineConfig(engine, { model: target.model, effort: defaultMainEffort(engine) });
      const valid = this.validateEngineChoice(engine, target.account, target.model, id);
      if (!valid.ok) return valid.error;
      if (engine !== 'claude' && this.engineLoggedIn && !this.engineLoggedIn(engine, target.account)) return '压缩账号已停用或未登录';
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  private async executeQuotaCompact(id: string, expected: StopInfo, target: CompactTarget): Promise<{ ok: boolean; error?: string; busy?: boolean }> {
    const decision = this.coordinator.admit(id, 'compact', { quota: true });
    if (decision.action === 'reject') return { ok: false, busy: true, error: decision.error };
    if (this.shuttingDown || this.retrying.has(id) || !this.coordinator.retry.idle(id)) {
      return { ok: false, busy: true, error: '会话正在执行中，无法压缩' };
    }
    const stop = expected;
    if (!this.stops || !this.stops.isCurrent(id, stop) || stop.kind !== 'rate_limit' || stop.state !== 'waiting') {
      return { ok: false, error: '只有等待额度重置的会话可以压缩后继续执行' };
    }
    const invalid = this.checkCompactTarget(id, target);
    const config = this.sessionStore.configOf(id) ?? this.runners.get(id)?.config;
    if (invalid || !config) {
      const error = invalid ?? '缺少原会话配置';
      this.stops.replaceIfCurrent(id, stop, { ...stop, error, at: this.now() });
      return { ok: false, error };
    }
    const binding = this.knownBinding(id);
    const snapshot: QuotaCompactSnapshot = {
      phase: 'switching-out',
      target: { account: target.account, model: target.model },
      originalAccount: this.sessionAccount(id)!.id,
      originalBinding: binding && binding.engine !== 'claude'
        ? { kind: 'engine', binding }
        : { kind: 'claude', boundAccount: this.accounts?.boundAccount?.(id) ?? null },
      originalConfig: { ...config },
    };
    const runtime: QuotaCompactRuntime = { snapshot };
    this.quotaCompacts.set(id, runtime);
    this.changed(id);
    this.coordinator.syncFlowHolds(id);
    const original: StopInfo = { ...stop, error: undefined };
    runtime.held = this.stops.replaceIfCurrent(id, stop, { ...original, state: 'compacting', quotaCompact: snapshot });
    if (!runtime.held) {
      this.quotaCompacts.delete(id);
      this.coordinator.syncFlowHolds(id);
      return { ok: false, error: '停止记录已变更' };
    }
    let error: string | undefined;
    try {
      await this.stops.idle();
      const cwd = this.cwdOf.get(id) ?? this.runners.get(id)?.cwd ?? stop.cwd ?? await this.sessions.findCwd(id);
      if (!cwd) throw new Error('找不到会话的工作目录');
      this.cwdOf.set(id, cwd);
      const engine = this.engineIdOf(id);
      if (engine !== 'claude' && !this.modelLists.get(engine + ':' + target.account)?.length) {
        await this.validateEngineModels(engine, [target]);
      }
      if (runtime.cancelled) throw new Error(runtime.cancelled);
      const switched = await this.performAccountSwitch(id, target.account, { model: target.model, run: false }, snapshot);
      if (!switched.ok) throw new Error(switched.error);
      if (proxyPending()) await waitProxyReady();
      if (runtime.cancelled) throw new Error(runtime.cancelled);
      if (this.coordinator.isDraining(id) || this.coordinator.isHolding(id) || this.shuttingDown) throw new Error('服务正在关闭');
      const selected = this.sessionStore.configOf(id);
      if (this.sessionAccount(id)?.id !== target.account || selected?.model !== target.model) throw new Error('压缩账号或模型不可用');
      snapshot.phase = 'compacting';
      runtime.held = this.stops.replaceIfCurrent(id, runtime.held, { ...original, state: 'compacting', quotaCompact: snapshot });
      if (!runtime.held) throw new Error('停止记录已变更');
      const result = await new Promise<string | undefined>(resolve => {
        const timer = setTimeout(() => runtime.settle?.('压缩超时'), QUOTA_COMPACT_TIMEOUT_MS);
        timer.unref?.();
        runtime.settle = reason => {
          clearTimeout(timer);
          runtime.settle = undefined;
          resolve(reason);
        };
        try {
          void this.recoveryRunner(id, cwd, selected).startQuotaCompact()
            .catch(e => runtime.settle?.((e instanceof Error ? e.message : String(e)) || '无法启动压缩'));
        } catch (e) {
          runtime.settle?.((e instanceof Error ? e.message : String(e)) || '无法启动压缩');
        }
      });
      error = runtime.cancelled ?? runtime.failure ?? result;
      this.compression.finish(id, error);
    } catch (e) {
      error = (e instanceof Error ? e.message : String(e)) || '压缩失败';
    }
    return this.finishQuotaCompact(id, original, runtime, error);
  }

  private async restoreQuotaCompact(id: string, snapshot: QuotaCompactSnapshot, resume: boolean): Promise<void> {
    const { originalAccount, originalBinding, originalConfig, target } = snapshot;
    let restored = false;
    try {
      // 中断和进程错误可能先于 turnEnd 到达。即使反向换号的同步校验失败，也必须先停临时进程。
      await this.awaitRunnerExit(id);
      const current = this.dual.local.store.get(id)?.account.accountId ??
        (originalBinding.kind === 'engine' ? this.sessionStore.binding(id).accountId : this.accounts?.boundAccount?.(id));
      if (current === target.account) {
        const result = await this.performAccountSwitch(id, originalAccount, {
          run: false, model: originalConfig.model, effort: originalConfig.effort,
        }, snapshot, resume);
        if (!result.ok) throw new Error(result.error);
      }
      restored = true;
    } finally {
      // 普通换号失败会回滚到出发账号（本轮为临时账号），因此无论结果都要按原快照修复。
      if (!restored) this.clearSessionAccountCache(id);
      try {
        if (originalBinding.kind === 'claude') {
          const bound = originalBinding.boundAccount;
          if (!bound || this.accounts?.boundAccount?.(id) === target.account) this.sessionStore.unbind(id, 'account');
          if (bound) this.sessionStore.bind(id, { engine: 'claude', accountId: bound });
        } else {
          const nativeId = restored && this.sessionStore.binding(id).nativeId;
          this.sessionStore.bind(id, { ...originalBinding.binding, ...(nativeId && { nativeId }) });
        }
      } finally {
        this.sessionStore.setConfig(id, originalConfig);
        this.broadcast({ t: 'session.config', sessionId: id, config: originalConfig, account: originalAccount });
        this.changed(id);
      }
    }
    if (this.sessionAccount(id)?.id !== originalAccount) throw new Error('原账号已不可用或默认账号已改变');
  }

  private async finishQuotaCompact(id: string, stop: StopInfo, runtime: QuotaCompactRuntime, error?: string) {
    const { snapshot } = runtime;
    snapshot.phase = 'switching-back';
    if (runtime.held) runtime.held = this.stops!.replaceIfCurrent(id, runtime.held, { ...stop, state: 'compacting', quotaCompact: snapshot });
    try {
      await this.restoreQuotaCompact(id, snapshot, !error);
      error = runtime.cancelled ?? error;
    } catch (e) {
      error = '切回原账号失败：' + (e instanceof Error ? e.message : String(e));
      console.warn('[manager] 额度压缩', id, error);
      if (runtime.held) this.stops!.replaceIfCurrent(id, runtime.held, { ...stop, state: 'compacting', quotaCompact: snapshot, error, at: this.now() });
      return { ok: false, error };
    }
    // 先让原账号的重试系统头取得预留，普通消息仍受本次 compact 保护。
    try {
      const restored: StopInfo = { ...stop, state: 'waiting', quotaCompact: undefined, error, ...(error && { at: this.now() }) };
      const saved = runtime.held && this.stops!.replaceIfCurrent(id, runtime.held, restored);
      if (!saved) return { ok: false, error: '停止记录已变更' };
      if (error) return { ok: false, error };
      if (this.activeHandoffs.has(id)) return { ok: true };
      runtime.restored = true;
      const result = await this.coordinator.retry.execute(id, saved, runtime);
      if (!result.ok && this.stops!.get(id)) this.quotaRetryPaused.add(id);
      if (!result.ok) {
        this.stops!.replaceIfCurrent(id, saved, { ...restored, error: result.error || '续跑失败', at: this.now() });
      }
      return result;
    } finally {
      if (this.quotaCompacts.get(id) === runtime) {
        this.quotaCompacts.delete(id);
        this.changed(id);
      }
      this.coordinator.syncFlowHolds(id);
      this.activeHandoffs.get(id)?.wake?.();
      this.coordinator.recovery.releaseRecovery(id);
    }
  }

  private recoverQuotaCompacts(): void {
    for (const { sessionId: id, info } of this.stops?.list() ?? []) {
      // 代理就绪前 WS 可能已经接受了本次进程中的新操作。
      if (this.quotaCompacts.has(id) || (!info.quotaCompact && info.state !== 'compacting') || this.dual.local.mailbox.blocksOrdinary(id)) continue;
      if (!info.quotaCompact) {
        this.stops!.replaceIfCurrent(id, info, { ...info, state: 'waiting', error: '服务重启时缺少压缩快照，请检查账号', at: this.now() });
        continue;
      }
      const runtime = { snapshot: info.quotaCompact, held: info };
      this.quotaCompacts.set(id, runtime);
      this.changed(id, info.cwd);
      this.coordinator.syncFlowHolds(id);
      if (info.cwd) this.cwdOf.set(id, info.cwd);
      void this.finishQuotaCompact(id, info, runtime, '服务重启已切回原账号，压缩已中断');
    }
  }

  /** 只在 rate_limit 且 waiting 时允许；重新选择会清除上一次的错误和旧目标。 */
  setStopOnReset(id: string, action: StopResetAction, compact?: CompactTarget): { ok: true } | { ok: false; error: string; code: 400 } {
    const info = this.stops?.get(id);
    if (!info || info.kind !== 'rate_limit' || info.state !== 'waiting' || this.isQuotaCompactActive(id)) {
      return { ok: false, error: '只有等待额度重置的会话可以设置到点后的动作', code: 400 };
    }
    const { onReset: _old, onResetCompact: _target, error: _error, ...rest } = info;
    if (action === 'compact') {
      if (!compact) return { ok: false, error: '请选择压缩账号和模型', code: 400 };
      const error = this.checkCompactTarget(id, compact);
      if (error) return { ok: false, error, code: 400 };
      const engine = this.engineIdOf(id);
      if (engine !== 'claude' && !this.modelLists.get(engine + ':' + compact.account)?.length) {
        return { ok: false, error: this.modelBlocks.get(engine + ':' + compact.account) ?? '压缩账号模型列表不可用', code: 400 };
      }
      this.stops!.replaceIfCurrent(id, info, { ...rest, onReset: action, onResetCompact: compact });
    } else if (action === 'retry' || action === 'handoff' || action === 'switch') {
      this.stops!.replaceIfCurrent(id, info, action === 'retry' ? rest : { ...rest, onReset: action });
    } else return { ok: false, error: 'action 不合法', code: 400 };
    return { ok: true };
  }

  /** 只使用目标账号自己的配置目录。 */
  private targetDirOf(id: string, accountId: string): string | null {
    if (this.accounts?.guestAccount?.(accountId)) return null;
    const check = this.accounts?.validateTarget?.(accountId);
    if (check) return check.ok ? check.dir : null;
    const account = this.accounts?.resolve(id);
    return account?.id === accountId ? account.dir : null;
  }

  /**
   * 让会话配置（模型 / 强度）跟上账号：当前模型在该账号下不可用（如上一个账号专属的映射别名 / 自定义型号）时，
   * 依次换成该账号的记忆配置 → 全局默认 → 第一个可用模型，强度夹取到模型支持的档位；
   * 变了就写回会话配置并广播 session.config，前端据此更新输入框与缓存。模型已可用时不写不广播。
   * 返回对齐后的配置；没有可对齐的配置（会话没记过配置、也没传 base）返回 null。
   */
  alignConfigToAccount(
    id: string,
    accountId: string,
    opts: { base?: SessionConfig; dir?: string | null } = {},
  ): SessionConfig | null {
    const base = opts.base ?? this.sessionStore.configOf(id) ?? this.runners.get(id)?.config ?? null;
    if (!base) return null;
    const engine = this.engineIdOf(id);
    if (engine !== 'claude') {
      if (engine !== 'pi' && !isAcpEngine(engine)) return base;
      const models = this.modelLists.get(engine + ':' + accountId) ?? [];
      // 模型目录为空/未加载时不猜测模型或档位（不假造四档），保持原配置
      if (!models.length) return base;
      let model = base.model;
      let meta = findEngineConfigModel(models, model);
      let preferredEffort = base.effort;
      if (!meta) {
        const remembered = this.engineDefaults?.(engine, accountId) ?? null;
        const rememberedModel = remembered ? models.find(m => m.id === remembered.model) : undefined;
        const picked = rememberedModel ?? models[0]!;
        model = picked.id;
        meta = findEngineConfigModel(models, model) ?? picked;
        if (rememberedModel && remembered) preferredEffort = remembered.effort;
      }
      const effort = engine === 'pi' ? pickPiEffort(meta, preferredEffort) : this.acpEffort(engine, accountId, model, preferredEffort);
      if (model === base.model && effort === base.effort) return base;
      const next: SessionConfig = { ...base, model, effort };
      this.sessionStore.setConfig(id, next);
      this.broadcast({ t: 'session.config', sessionId: id, config: next, account: accountId });
      return next;
    }
    const dir = opts.dir !== undefined ? opts.dir : this.targetDirOf(id, accountId);
    const acc = this.alignAccountOf(accountId, dir);
    const next = alignSessionConfig(base, acc, {
      remembered: this.accountModels?.remembered?.(accountId) ?? null,
      defaults: this.accountModels?.defaults?.() ?? null,
    });
    if (next === base) return base;
    this.sessionStore.setConfig(id, next);
    this.broadcast({ t: 'session.config', sessionId: id, config: next, account: accountId });
    return next;
  }

  /** 模型在目标账号下是否可用（与 alignConfigToAccount 同一判定） */
  modelAvailableOnAccount(id: string, accountId: string, model: string): boolean {
    return modelAvailable(model, this.alignAccountOf(accountId, this.targetDirOf(id, accountId)));
  }

  /**
   * 显式把 model / effort 应用到会话配置（用户在换号弹框里选的）：强度夹取到该模型支持的档位，
   * 写入 configs 并广播 session.config；配置没变不写不广播。没给 effort 沿用会话当前强度。
   */
  applyModelToSession(id: string, accountId: string, model: string, effort?: Effort): SessionConfig | null {
    const base = this.sessionStore.configOf(id) ?? this.runners.get(id)?.config ?? null;
    const engine = this.engineIdOf(id);
    const requested = effort ?? base?.effort ?? defaultMainEffort(engine);
    const nextEffort = engine === 'claude'
      ? clampEffort(requested, effortsFor(model, this.alignAccountOf(accountId, this.targetDirOf(id, accountId)).cliModels))
      : engine === 'pi'
        ? pickPiEffort(this.engineModelMeta(engine, accountId, model), requested)
        : isAcpEngine(engine) ? this.acpEffort(engine, accountId, model, requested) : requested;
    if (base && base.model === model && base.effort === nextEffort) return base;
    const next: SessionConfig = { ...(base ?? {}), model, effort: nextEffort };
    this.sessionStore.setConfig(id, next);
    this.broadcast({ t: 'session.config', sessionId: id, config: next, account: accountId });
    return next;
  }

  syncEngineConfigured(info: EngineSessionInfo, result?: ConfigureResult): void {
    const id = info.sessionId;
    // 换号加载期间不写宿主配置、不广播：强杀时宿主配置不能停在目标值，失败时界面不能闪现新模型；也不记 revision，退回后原会话回执照常生效
    if (this.switchLoading.has(id)) return;
    if (result) {
      const prev = this.configRevisions.get(id);
      if (prev && (prev.createdAt > info.createdAt || (prev.createdAt === info.createdAt && result.revision <= prev.revision))) return;
      this.configRevisions.set(id, { createdAt: info.createdAt, revision: result.revision });
      // 提交中的配置由协调器统一写回，这里只推进引擎回执水位。
      if (this.runners.get(id)?.configPending) return;
    }
    const modelField = result?.fields.model;
    const effortField = result?.fields.effort;
    const acceptModel = result ? !!(modelField && !modelField.error) : !!info.model;
    const acceptEffort = result ? !!(effortField && !effortField.error) : true;
    if (!acceptModel && !acceptEffort) return;
    const base = this.sessionStore.configOf(id) ?? this.runners.get(id)?.config ?? null;
    const nextModel = acceptModel ? (modelField?.actual ?? info.model) : (base?.model ?? info.model);
    const nextEffort = acceptEffort ? ((result ? (effortField?.actual ?? 'default') : (info.effort ?? 'default')) as Effort) : (base?.effort ?? 'default');
    const next: SessionConfig = {
      ...(base ?? {}),
      model: nextModel,
      effort: nextEffort,
    };
    if (base && base.model === next.model && base.effort === next.effort) return;
    this.sessionStore.setConfig(id, next);
    this.broadcast({ t: 'session.config', sessionId: id, config: next, account: info.account.accountId });
  }

  /** 发送前按「实际会用的账号」对齐配置；旧账号的进程还在跑时（消息直接进它的 stdin）不动 */
  private alignedForSend(id: string, config: SessionConfig): SessionConfig {
    const engine = this.engineIdOf(id);
    if (engine !== 'claude' && engine !== 'pi' && !isAcpEngine(engine)) return config;
    const res = this.sessionAccount(id);
    if (!res) return config;
    const existing = this.runners.get(id);
    if (existing && existing.status !== 'idle' && existing.accountId !== res.id) {
      this.requireSessionBinding(id, existing.accountId);
      return config;
    }
    return this.alignConfigToAccount(id, res.id, { base: config, dir: res.dir }) ?? config;
  }

  validateAccountSwitch(...params: Parameters<SwitchAccount['validateAccountSwitch']>) {
    return this.switches.validateAccountSwitch(...params);
  }

  switchSessionAccount(id: string, target: string, opts: { force?: boolean; run?: boolean; model?: string; effort?: Effort } = {}) {
    return this.coordinator.run({ type: 'switch-account', sessionId: id, account: target, ...opts }, { by: 'user' }, {});
  }

  private performAccountSwitch(id: string, account: string, opts: Parameters<SwitchAccount['start']>[2], quota: QuotaCompactSnapshot, loadSession = true) {
    return this.coordinator.run({ type: 'switch-account', sessionId: id, account, ...opts },
      { by: 'system', reason: 'quota' }, { quota, loadSession });
  }

  cancelSessionSwitch(id: string) { return this.switches.cancelSessionSwitch(id); }
  forceSessionSwitch(id: string) { return this.switches.forceSessionSwitch(id); }

  /**
   * 切换账号：结束所有进程，清掉与账号有关的缓存（设置、上下文、skill 列表…）。
   * 订阅关系保留（前端随后整页刷新会重新订阅）。
   * 后台委派任务继续跑（后端与 Claude 账号无关），完成通知在会话下次启动时送达。
   */
  async resetAll(timeoutMs = 5000): Promise<void> {
    this.pendingInitNotes.clear();
    // Detach flows before shutdown callbacks can deliver held messages to a dying runner.
    this.compression.clear();
    this.advisors.clear();
    await this.stopRunners(timeoutMs);
    this.capabilities?.reset();
    for (const id of [...this.ctxLive.keys()]) this.cancelLiveContext(id);
    for (const id of [...this.mcpRetry.keys()]) this.cancelMcpRetry(id);
    this.settingsCache.clear();
    this.contextCache.clear();
    this.probing.clear();
    this.initSkills.clear();
    this.initSkillsByCwd.clear();
    this.initSlash.clear();
    this.initSlashByCwd.clear();
    this.initTools.clear();
    this.initToolsMeta.clear();
    this.engineContext.clear();
    this.learnedToolTokens.clear();
    this.announced.clear();
    this.eventNames.clear();
  }

  /**
   * 只结束属于某些账号的进程（并行模式切回切换模式、移除账号），清掉这些会话的缓存；其它会话不受影响。
   * match 收到进程的账号 id（没有账号信息的进程为 null）。
   */
  async stopAccounts(match: (accountId: string | null) => boolean, timeoutMs = 5000): Promise<void> {
    this.capabilities?.forgetAccounts(match);
    const rs = [...this.runners.values()].filter((r) => match(r.accountId));
    if (!rs.length) return;
    for (const r of rs) {
      this.advisors.delete(r.sessionId);
      this.compression.forget(r.sessionId);
      r.shutdown(Math.min(2000, timeoutMs));
    }
    const deadline = Date.now() + timeoutMs;
    while (rs.some((r) => this.runners.get(r.sessionId) === r) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 50));
    for (const r of rs) {
      if (this.runners.get(r.sessionId) === r) {
        r.killSync();
        if (!r.exited) throw new HttpError(409, '会话尚未退出，已保留原账号占用');
        this.runners.delete(r.sessionId);
      }
      const id = r.sessionId;
      this.capabilities?.forget(id);
      this.cancelLiveContext(id);
      this.cancelMcpRetry(id);
      this.settingsCache.delete(id);
      this.configRevisions.delete(id);
      this.contextCache.delete(id);
      this.probing.delete(id);
      this.initSkills.delete(id);
      this.initSlash.delete(id);
      this.initTools.delete(id);
      this.initToolsMeta.delete(id);
      this.engineContext.delete(id);
      this.advisors.delete(id);
      this.compression.forget(id);
      this.learnedToolTokens.delete(id);
      this.announced.delete(id);
    }
  }

  /** 通知所有前端：账号变了（reload = 整页刷新） */
  notifyAccount(reload: boolean): void {
    this.broadcast({ t: 'account.changed', reload });
  }

  /** 通知所有前端：Antigravity 账号列表 / 当前账号 / 登录状态变了 */
  notifyAgy(): void {
    this.broadcast({ t: 'agy.changed' });
  }

  /** 通知所有前端：Codex 账号列表 / 当前账号 / 登录状态 / 额度 / 组件变了 */
  notifyCodex(): void {
    this.broadcast({ t: 'codex.changed' });
  }

  /** 通知所有前端：CodeBuddy 账号列表 / 当前账号 / 登录状态 / 观测到的额度变了 */
  notifyCodeBuddy(): void {
    this.broadcast({ t: 'codebuddy.changed' });
  }

  /** 通知所有前端：DeepSeek Harness 账号 / 登录 / 余额变了 */
  notifyDsh(): void {
    this.broadcast({ t: 'dsh.changed' });
  }

  /** 通知所有前端：Pi 账号列表 / 当前账号 / 登录状态 / 组件变了 */
  notifyPi(): void {
    this.broadcast({ t: 'pi.changed' });
  }

  /** 通知所有前端：Kiro CLI 组件（安装 / 版本）变了 */
  notifyKirocli(): void {
    this.broadcast({ t: 'kirocli.changed' });
  }

  /** 子代理配置、代理类型开关和旧调用方保留完整刷新通知。 */
  notifySubagents(): void {
    this.broadcast({ t: 'subagents.changed' });
  }

  /** 账号、环境或额度变化不重新读取代理目录。首个 GET 建立基准。 */
  notifySubagentAccounts(): void {
    if (this.subagentAccountsStopped) return;
    if (!this.subagentStateAccounts) return this.notifySubagents();
    if (!this.lastSubagentAccounts || this.subagentAccountsQueued) return;
    this.subagentAccountsQueued = true;
    queueMicrotask(() => {
      if (!this.subagentAccountsQueued) return;
      this.subagentAccountsQueued = false;
      if (!this.subagentAccountsStopped) this.syncSubagentAccounts(this.profiles.current().profile);
    });
  }

  /** 通知所有前端：2FA 条目 / 分组 / 标签 / 同步状态变了 */
  notifyTwoFa(): void {
    this.broadcast({ t: '2fa.changed' });
  }

  /** 通知所有前端：意图确认卡倒计时设置变了 */
  notifyPromptCountdown(value: PromptCountdownSettings): void {
    this.broadcast({ t: 'promptCountdown', value });
  }

  private refreshDecisions(sessionId: string, info?: TurnEndInfo): void {
    if (info?.compactedInTurn || info?.interrupted || info?.ok === false) this.decisions?.resetCycle(sessionId);
    if (!this.decisions || !this.hasSubscribers(sessionId)) return;
    try {
      this.emit(sessionId, { t: 'decisions', sessionId, ...this.decisions.snapshot(sessionId) });
    } catch (error) {
      // 文件正在被替换时，面板刷新失败不能打断轮末收尾。
      console.warn('[notes] 刷新纪要失败', sessionId, error);
    }
  }

  noteDetail(id: string, n: string): string | null {
    return this.decisionStore?.notes.detail(id, n) ?? null;
  }

  /** 读取会话纪要列表 */
  decisionsOf(sessionId: string): Decision[] {
    return this.decisionStore?.list(sessionId) ?? [];
  }

  /** 读取会话纪要归档摘要与按版本分组的条目 */
  decisionArchiveOf(sessionId: string): { archivedCount: number; versions: DecisionArchiveVersion[] } {
    const store = this.decisionStore;
    if (!store) return { archivedCount: 0, versions: [] };
    return { archivedCount: store.archivedCount(sessionId), versions: store.archiveVersions(sessionId) };
  }

  /** 同步强杀（process 'exit' 事件里使用）。 */
  killAllSync(): void {
    for (const r of this.runners.values()) r.killSync();
  }

  /** 会话所在的工作目录：该会话有过进程时的 cwd（文件预览用它划定可读范围）；没有则 undefined，调用方再查会话记录 */
  knownCwd(id: string): string | undefined {
    return this.cwdOf.get(id);
  }

  /** 正在执行（starting / running）的会话数；空闲的探测进程不算。传 accountId 只数该账号的。 */
  runningCount(accountId?: string): number {
    let n = 0;
    for (const r of this.runners.values()) {
      if (accountId !== undefined && r.accountId !== accountId) continue;
      if (r.status === 'running' || r.status === 'starting') n++;
    }
    return n;
  }

  /** 指定引擎和账号的进程数（含空闲的），默认统计 Claude。 */
  processCount(accountId: string, engine: EngineId = 'claude'): number {
    let n = 0;
    for (const r of this.runners.values()) if (r.engine === engine && r.accountId === accountId) n++;
    for (const r of this.runnerUses.keys()) {
      if (r.engine === engine && r.accountId === accountId && this.runners.get(r.sessionId) !== r) n++;
    }
    return n;
  }

  /** 会话当前进程所属的账号；没有进程为 null */
  runnerAccount(sessionId: string): string | null {
    const running = this.runners.get(sessionId)?.accountId;
    if (running) return running;
    return this.sessionStore.hasEngineBinding(sessionId)
      ? (this.sessionStore.binding(sessionId).accountId ?? null)
      : null;
  }

  get runnerCount(): number {
    return this.runners.size;
  }
}

type ClientMsgConfig = SessionConfig;
