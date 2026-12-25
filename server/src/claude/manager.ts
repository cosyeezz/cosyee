import { proxyPending, waitProxyReady } from '../proxy/runtime.js';
import { EngineFault } from '../engine/contract.js';
import type { StagedSend } from '../engine/host/mainEngine.js';
import { isV2, type DualApplication } from '../engine/host/application.js';
import { isDeepStrictEqual } from 'node:util';
import { ApplicationPriority } from '../engine/host/applicationPriority.js';
import { configuredSources, localHome } from '../capabilities/local.js';
import type { CapabilityService } from '../capabilities/service.js';
import type { ConfigureResult, EngineSessionInfo, SharedSkillSelection, SkillPolicyView } from '@cosyee/shared';
import { handoffPrefKey, isUnfinishedDelegate, setupIssueOf, type HandoffProgress, type SetupIssue } from '@cosyee/shared';
import { readSkillEffectiveFiles } from '../evolve/skillOpt.js';
import { SKILL_DIR_BY_NAME, listUserSkills } from '../evolve/targets.js';
import { skillDescription as effectiveDescription } from '../evolve/structure.js';
import type { VisibleSkills } from '../evolve/triggerEval.js';
// 会话进程管理 + WebSocket 订阅分发。一个会话一个 Runner；订阅者按会话分组。
import { randomUUID } from 'node:crypto';
import { beginSpan, cancelRequest, turnObserver } from '../observability/host.js';
import fs from 'node:fs';
import path from 'node:path';
import {
  AUTO_CONTINUE_TEXT,
  BUILTIN_PRICES,
  DEFAULT_DELEGATE_MAX_RUNS,
  DEFAULT_PROMPT_COUNTDOWN,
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
  isMainEffort,
  type AccountFamily,
  type DelegateAccountGroup,
  type DelegateBackendId,
  type DelegateModelList,
  type DelegateNotification,
  type LedgerWindowKind,
  type LedgerWindowList,
  type PriceTable,
  type SubagentAccountOption,
  type SubagentAccountView,
  type SubagentAgentPromptResponse,
  type SubagentConfig,
  type SubagentState,
  type ToolProfile,
  type ToolProfileApply,
  type ToolProfilePatch,
  formatDelegateNotification,
  clampEffort,
  effortsFor,
  isSafeEffortValue,
  BUILTIN_SKILLS,
  compareSkills,
  isCosyeeSkill,
  planHandoffMessage,
  isLockedTool,
  isHostBlockedTool,
  canonicalCosyeeToolName,
  filterDisabledToolsForEngine,
} from '@cosyee/shared';
import { VaultCardStore } from '../vault/cards.js';
import { abortSessionSecretWaiters } from '../vault/mcp.js';
import type { VaultService } from '../vault/index.js';
import { BrowserCardStore } from '../browser/cards.js';
import type { AppliedSettings, ClientMsg, Decision, DecisionArchiveVersion, HandoffChoice, HandoffPref, CliModel, ContextUsage, CosyeeUserEvent, DrainStateView, Effort, LedgerAccountKind, LedgerBackend, ModelEffortMeta, PeerOrigin, PendingPrompt, PlanStatus, PromptCountdownSettings, PromptReply, QueueItem, QueueMode, ReplySource, ServerMsg, SessionConfig, SkillDetail, SkillMode, SkillSaveResult, StopInfo, StopKind, VideoJobView, WaitingDetail } from '@cosyee/shared';
import { readApiConfig, type ApiConfig } from '../accounts/api-config.js';
import { scheduler } from '../scheduler/index.js';
import { DEFAULT_ID } from '../accounts/index.js';
import { AccountSwitchLog, type AccountSwitchLogEntry } from '../accounts/switchLog.js';
import { ClaudeSessionCollector } from '../ledger/collect/claudeSession.js';
import { captureClaudeGeneration } from '../ledger/collect/claudeSnapshots.js';
import { DESC_MAX, skillBase, toContextUsage } from '../context.js';
import type { EvolveService } from '../evolve/service.js';
import { TranscriptToolLoadCache } from '../toolLoad.js';
import { listAllAgents, listAllAgentsAsync, toSubagentTypeInfo } from '../delegate/agents.js';
import type { DelegateBackend } from '../delegate/backend.js';
import { type DelegateCtx, DelegateJobs } from '../delegate/jobs.js';
import { DELEGATE_AUX_TOOL_NAMES, DELEGATE_TOOL_NAME } from '../delegate/mcp.js';
import { delegateQuota } from '../delegate/quota.js';
import { accountCandidates, fallbackRoute, groupLabel, nextChainGroup, resolveRoute, routeDefaults, routeFallbacks, routeStatus, type RouteDeps } from '../delegate/routes.js';
import type { DelegateIndexEntry, DelegateRecorder, PersistedJob } from '../delegate/record.js';
import { baseClaudeHome, claudeJsonPath, cosyeeHome, isExistingDir, isSafeId, isSessionUuid, normalizeDir } from '../paths.js';
import { BROWSER_CALLER_ENV, registerBrowserCaller, releaseBrowserCallerId, sessionCallerOf, unregisterBrowserCaller } from '../browser/caller.js';
import type { SessionSendResult } from '../collab/sessionMsg.js';
import type { Pins } from '../pins.js';
import { sanitizeReplySources } from '../replies.js';
import { Sessions } from '../sessions.js';
import { type DiskSkill, listDiskAgentDescriptions, listDiskSkills, readSkillContent, removeDiskSkill, skillDescription } from '../skillsDisk.js';
import { readSkillDetail as readSkillDetailFromDisk, saveSkillDetail, type ReadSkillDetailOptions } from '../skillDetail.js';
import { type MentionedSkill, appendSkills } from '../skillMention.js';
import { parsePackSkill, readPackSkill } from '../pack/subSkill.js';
import { EventNameIndex, stripAdded, stripEventImages } from '../transcript.js';
import type { DotState, InflightPhase } from '../state.js';
import { isCompactTarget, MAX_AUTO_RETRIES, RATE_LIMIT_BUFFER_MS, RATE_LIMIT_FALLBACK_MS, type StopStore, transientRetryDelay } from '../stops.js';
import type { CompactTarget, QuotaCompactSnapshot, StopResetAction } from '@cosyee/shared';
import { ToolProfiles } from '../toolProfiles.js';
import { AGENT_NAME_RE, HttpError, type PlanRecord, type StateStore, TOOL_NAME_RE, parseSubagents } from '../workspaces.js';
import { type AlignAccount, alignSessionConfig, modelAvailable } from './accountAlign.js';
import { buildHandoffInstruction, HANDOFF_DECISIONS_NOTE, HANDOFF_NOTES_COPIED_NOTE } from './handoff.js';
import { AutoTitle, titleSeedText, type AutoTitleDeps } from './autotitle.js';
import { CompressionHost, type CompactFlow, type HeldMessage } from './compressionHost.js';
import { CompactAdvisor, type CompactLimits } from './compactAdvisor.js';
import { cleanCompactFocus } from './compactChecklist.js';
import { estimateCompactCosts, pickSubscriptionUsdPer100 } from './compactCost.js';
import { IdleCompactWatch, idleCheckText } from './idleCompact.js';
import { IDLE_COMPACT_DEFAULT, sanitizeIdleCompact, type IdleCompactSettings } from '@cosyee/shared';
import { type Announced, PLAN_APPROVED_NOTE } from './notices.js';
import { createDecisionHost, type DecisionHost } from '../engine/host/decisions.js';
import type { ToolResults } from '../toolResults/index.js';
import { notesPrompt, renderNotes, type NoteFile } from '../notes/index.js';
import { DecisionStore, renderDecisions } from './decisionStore.js';
import { type PersistedPrompt, PromptStore, sanitizeQuestions, toPendingPrompt } from './promptStore.js';
import { TranslationStore } from '../translate/store.js';
import { QueueStore, toQueueItems, type QueuedMessage } from './queueStore.js';
import { agyCaps, createAgyEngine } from '../engine/agy/index.js';
import { buildToolCatalog, staticEngineTools, staticSessionTools } from '../engine/kit/catalog.js';
import { presentHostTools, presentSessionPolicy } from '../engine/tools/presentation.js';
import { migrateSession as migrateCodexSession } from '../delegate/migrate/codex.js';
import { resolveCodexInfo } from '../delegate/codex.js';
import { createCodexEngine, codexCaps } from '../engine/codex/index.js';
import { createPiEngine, piCapabilities } from '../engine/pi/index.js';
import { PiModelManagementError } from '../accounts/pi-status.js';
import { resolveAgy } from '../delegate/agy.js';
import { resolvePiInfo } from '../delegate/pi.js';
import { effortAllowedForEngine, findEngineConfigModel, pickPiEffort, validateEngineConfig, type EngineConfigModel } from '../engine/validate.js';
import { isEngineId, requireKnownBinding, unavailableEngineReason } from '../engine/sessionEngines.js';
import { cachePointToRequest, emitLedgerRequest } from '../ledger/collect/common.js';
import { acpCaps, claudeCaps, isAcpEngine, type AcpEngineId, type EngineCaps, type EngineModel, type EngineId, type MainEngine } from '../engine/types.js';
import type { SessionEngineBinding, SessionEngines } from '../engine/sessionEngines.js';
import type { ForkIntent } from '../engine/runtime/operations.js';
import type { RecordData } from '../engine/runtime/store.js';
import { Runner } from './runner.js';
import {
  type DrainReason,
  reportPrompt,
  type RunnerStopInfo,
  type RunnerTimings,
  type TurnEndInfo,
  type RunnerInit,
} from './runnerTypes.js';
import type { PromptSegment } from '@cosyee/shared';
import { guidanceTemplate } from '../delegate/texts.js';
import { bridgePromptParts } from '../systemPrompt/runtime.js';
import { assembleMainPrompt, enabledDelegateCoreAgents } from '../systemPrompt/assemble.js';
import type { CavemanLevel } from '../toolkit/caveman.js';
import { readGlobalInjection } from '../hello/global.js';

/** 内存中的发送前压缩卡（不落 promptStore；服务重启时不恢复卡片，held 消息留在 queueStore） */
interface CompactPromptEntry {
  prompt: Extract<PendingPrompt, { kind: 'compact' }>;
  held: HeldMessage[];
  cwd: string;
  config: SessionConfig;
  isNew?: boolean;
  timer: NodeJS.Timeout | null;
  remainingMs: number;
}

interface QuotaCompactRuntime {
  snapshot: QuotaCompactSnapshot;
  cancelled?: string;
  failure?: string;
  settle?: (error?: string) => void;
}

/** 会话运行中收到的手动 /compact：先排队，等当前轮结束出队后再走「清单轮 → 压缩轮」 */
interface PendingManualCompact {
  id: string;
  text: string;
  userFocus: string;
  cwd: string;
  config: SessionConfig;
  mode: QueueMode;
  at: number;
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

type LedgerWindowsReader = (filter: { backend: LedgerBackend; account: string; kind: LedgerWindowKind }) => Promise<LedgerWindowList>;

export interface ManagerOptions {
  /** Always installed by startServer. Standalone Manager fixtures may omit the host. */
  dual?: DualApplication;
  piV2?: boolean;
  capabilities?: CapabilityService;
  claudeGeneration?: (accountId: string) => number | undefined;
  useAccount?: (key: AccountKey) => AccountUseLease | null;
  browserCardDir?: string;
  dots: DotState;
  sessions: Sessions;
  /** 持久化状态存储（用于彻底清理会话记录与启动对账）；不传则只清理内存与各子存储（旧测试） */
  store?: StateStore;
  /** 置顶：会话开始 / 停止执行时自动置顶、顺延到期时间；不传则不做自动置顶（旧测试） */
  pins?: Pins;
  /** 会话因错误停止的记录与自动重试存储；不传则关闭该功能（旧测试） */
  stops?: StopStore;
  /** 自动重试轮询间隔（毫秒），默认 60 秒；测试可覆盖 */
  deferRecover?: boolean;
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
  /** 每个会话最近一次使用的配置（模型 / 强度）的存取；不传则不记录（旧测试） */
  configs?: SessionConfigStore;
  /** 换账号对齐模型配置用的数据：账号记忆配置 / 全局默认 / 已缓存的 CLI 模型表；不传则只用内置规则（旧测试） */
  accountModels?: AccountModelSources;
  /** 分支关系（新会话 ← 来源会话）的记录；不传则不记录（旧测试），分支仍可用，只是分支点之前的子代理面板打不开 */
  forks?: ForkStore;
  /** 回复关系（回复消息 id → 被回复原文列表）的记录；不传则不记录（旧测试） */
  replies?: ReplyStore;
  /** 跨机协同来源（sessionId → 来源机器与会话）的记录；不传则不记录（旧测试） */
  peers?: PeerStore;
  /** 计划记录（计划结局与转新会话来源）；不传则不记录（旧测试） */
  plans?: PlanStore;
  /** 委派执行过程的落盘；不传则不记（旧测试） */
  delegateRecord?: DelegateRecorder;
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
  /** 会话 → 主引擎绑定表；不传 = 全部按 claude */
  engines?: SessionEngines;
  engineAccount?: (engine: Exclude<EngineId, 'claude'>, account?: string) => { id: string; dir: string | null } | null;
  engineLoggedIn?: (engine: Exclude<EngineId, 'claude'>, account: string) => boolean;
  agyModels?: (account?: string, refresh?: boolean) => Promise<EngineModelInfo[]>;
  codexModels?: ManagerOptions['agyModels'];
  /** 同步读取指定 Codex 账号最新缓存模型能力（优先 CodexPool，不触发 RPC）；主会话解析档位复用 */
  codexCachedModels?: (accountId?: string) => EngineModel[] | null;
  piModels?: (account?: string, refresh?: boolean) => Promise<EngineModelInfo[]>;
  /** CodeBuddy、DeepSeek Harness、Kiro CLI 的模型 */
  acpModels?: (engine: AcpEngineId, account: string, refresh?: boolean) => Promise<EngineModelInfo[]>;
  /** 非 Claude 引擎的账号 / 全局默认选择（server 接到 state.engineConfigs） */
  engineDefaults?: (engine: Exclude<EngineId, 'claude'>, account?: string) => SessionConfig | null;
  /** 主会话消息队列持久化存储；不传时若 dots.stateDir 可用则自动创建 */
  queues?: QueueStore;
  /** 主会话待回应请求与待送达提示持久化存储；不传时若 dots.stateDir 可用则自动创建 */
  prompts?: PromptStore;
  /** 主会话纪要持久化存储；不传时若 dots.stateDir 可用则自动创建 */
  decisions?: DecisionStore;
  /** 意图确认卡与计划卡的倒计时设置（创建确认卡时读取） */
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
  suggestAccount?: (exclude: string) => { account: string; remainPct: number } | null;
  /**
   * 新会话首条消息发出后记下它的选择（账号 + 对齐后的模型 / 强度）：写该账号的模型记忆、全局默认模型、上次新会话账号。
   * 由 server 接到 StateStore.rememberModelChoice / setLastDraftAccount（与 /api/defaults、draft-account 共用同一批方法）。
   */
  onNewSessionStart?: (account: string, config: SessionConfig) => void;
  /** 会话间消息新建会话时用的默认配置（不传 = 内置 sonnet / medium） */
  sessionDefaults?: () => SessionConfig | null;
  /** 会话间消息新建会话后通知外层（如把新目录加入工作空间列表、刷新侧栏） */
  onSessionCreated?: (sessionId: string, cwd: string) => void;
  /** 取某账号的交接设置记忆（到点自动交接时取整理用设置；没有返回 null） */
  handoffPrefOf?: (account: string) => HandoffPref | null;
  /** 用户发起交接时记下本次设置（key = 原会话交接前的账号），由 server 接到 StateStore.setHandoffPref */
  onHandoffStarted?: (fromAccount: string, pref: HandoffPref) => void;
  /** 获取当前价格表（发送前压缩卡费用估算用；不传退回内置价格表） */
  priceTable?: () => PriceTable;
  /** 查询订阅账本窗口列表（发送前压缩卡换算额度百分比用；不传则按 API 价折算） */
  ledgerWindows?: LedgerWindowsReader;
}

/** 会话级账号切换状态事件 */
export interface AccountSwitchEvent {
  sessionId: string;
  state: 'waiting' | 'done' | 'failed' | 'cancelled';
  from?: string | null;
  to?: string;
  phase?: string;
  error?: string;
  forced?: boolean;
}

/** 单会话切换账号返回结果 */
export type SwitchAccountResult = { ok: true } | { ok: false; error: string; code: 400 | 404 | 409 | 410 };

interface HandoffOptions {
  record?: boolean;
  heldTexts?: readonly string[];
  compactHeld?: HeldMessage[];
  background?: boolean;
}

/** 交接做到哪一步，存在引擎库里，断电后按它收尾。lost 只用来提示用户重新发起 */
type HandoffStep = 'wrapping' | 'writing' | 'sending' | 'done' | 'lost';
interface HandoffIntent {
  cwd: string;
  /** 整理指令的消息编号 */
  writer?: string;
  msgId?: string;
  toId?: string;
  notifications?: DelegateNotification[];
}
type HandoffMail = 'pending' | 'done' | { error: string } | undefined;

interface ActiveHandoff {
  info: HandoffProgress;
  jobs: DelegateJobs;
  cwd: string;
  heldIds: Set<string>;
  deferred?: boolean;
  pausing?: MainEngine;
  pending?: HandoffChoice;
  wake?: () => void;
  writer?: MainEngine;
  writerMessageId?: string;
  writerEnded?: boolean;
  /** 重启后接着等送达，整理回合已不在 */
  recovered?: boolean;
  sending?: boolean;
  msgId?: string;
  toId?: string;
  notifications?: DelegateNotification[];
}

function activeDelegates(list: ReturnType<DelegateJobs['list']>): number {
  return list.filter(j => isUnfinishedDelegate(j.state)).length;
}

/** 进行中的单会话账号切换摘要 */
export interface PendingAccountSwitch {
  to: string;
  since: number;
}

/** 重启自动续接的额外文案提供方：返回要追加到续接消息末尾的段落列表 */
export type ResumeExtrasProvider = (sessionId: string) => string[];

/** 单个主会话排空的结果类型 */
export type SessionDrainOutcome = 'idle' | 'waiting-user' | 'tool-boundary' | 'text-done' | 'forced';

/** 主会话续接触发原因 */
export type ResumeReason = 'account' | 'restart';

/** 主会话续接阶段：InflightPhase 之外支持 deliver-only（仅投递暂存消息、不发续接说明） */
export type ResumePhase = InflightPhase | 'deliver-only';

/** 排空时非工具执行阶段（generating 等）的宽限时长（毫秒），超过后立即强停 */
export const DRAIN_GENERATING_GRACE_MS = 20_000;

/** 宽限期过后轮询检查已离开 tool-running 阶段会话的间隔（毫秒） */
const DRAIN_GRACE_POLL_MS = 1_000;
const ACCOUNT_UNAVAILABLE = '会话账号不可用，请重新选择账号';
/** 目标引擎或其账号在本机不可用，需要重新选择，不属于信箱传输故障。 */
class EngineUnavailableError extends Error {}

/** Manager.drainSessions 的返回结果 */
export interface DrainSessionsResult {
  sessions: Record<string, SessionDrainOutcome>;
  timedOut: boolean;
}

/** Manager.drainSession 的参数 */
export interface DrainSessionOptions {
  timeoutMs?: number;
  force?: boolean;
  reason?: DrainReason;
}

export interface ForkStore {
  set(sessionId: string, cwd: string, src: string): void;
}

export interface ReplyStore {
  record(sessionId: string, msgId: string, sources: ReplySource[]): void;
}

export interface PeerStore {
  set(sessionId: string, peer: PeerOrigin): boolean;
  get?(sessionId: string): PeerOrigin | undefined;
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

export interface PlanStore {
  upsert(sessionId: string, rec: { promptId: string; toolUseId?: string; status: PlanStatus; at: number; handoffTo?: string; auto?: boolean }): void;
  get(sessionId: string, promptId: string): PlanRecord | undefined;
  setOrigin(newId: string, origin: { sessionId: string; toolUseId?: string }): void;
  /** 交给新会话新建的会话：记 新会话 → 原会话 */
  setHandoffOrigin?(newId: string, fromId: string): void;
  setSendOrigin?(newId: string, fromId: string): void;
  forget(sessionId: string): void;
}

export interface AccountModelSources {
  /** state.json accountConfigs[账号]：该账号上次使用的模型 / 强度 */
  remembered?(accountId: string): SessionConfig | null;
  /** 全局默认配置 */
  defaults?(): SessionConfig | null;
  /** 该账号已缓存的 CLI 模型表（同步读，没有返回 null） */
  cliModels?(accountId: string): CliModel[] | null;
}

export interface SessionConfigStore {
  get(sessionId: string): SessionConfig | null;
  set(sessionId: string, config: SessionConfig): void;
  delete?(sessionId: string): void;
}

export interface SessionAccounts {
  /** 会话应当用哪个账号启动进程（dir 为 null = 默认账号） */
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
  /** 会话发出了消息：记下它用的账号 */
  bind(sessionId: string, accountId: string): void;
  /** 是否 API 账号（含 Kiro；账本用，可选） */
  isApi?(accountId: string): boolean;
  /** 是否 Kiro 账号（账本用，可选） */
  isKiro?(accountId: string): boolean;
  /** 校验目标账号是否存在、目录在、已登录 */
  validateTarget?(accountId: string): { ok: true; dir: string | null } | { ok: false; code: 400 | 404 | 410; error: string };
  /** 会话的原绑定，账号移除后仍保留 */
  boundAccount?(sessionId: string): string | null;
  /** 去掉会话绑定（草稿清掉选择时用，之后会话跟随新会话默认账号） */
  unbind?(sessionId: string): void;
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
/** 官方的 agent-browser skill：内置 cosyee:browser 关掉时仍默认关掉（用户在面板里设过就按用户的） */
const OFFICIAL_BROWSER_SKILL = 'agent-browser';
/** 内置 2FA skill：默认设为仅手动触发（用户可在技能面板里改） */
const BUILTIN_TWOFA_SKILL = 'cosyee:2fa';
/** 默认手动的内置 skill：模型看不到，只能 /名字 调用（用户在面板里改过就以改过的为准） */
export const BUILTIN_MANUAL_SKILLS = [BUILTIN_TWOFA_SKILL, 'cosyee:delegate-probe', 'cosyee:builtin-skill-creator', 'cosyee:engine-onboarding'] as const;
/** 内置 skill 已整合的外部 skill 短名：内置开着时（非 off）同名外部 skill 强制关掉且隐藏；内置关掉后恢复显示和可操作 */
const BUILTIN_OVERLAP_SKILLS: Record<string, readonly string[]> = {
  'cosyee:offices': ['docx', 'pdf', 'pptx', 'xlsx', 'markitdown', 'mineru'],
  'cosyee:toolkit': ['find-docs', 'context7', 'tailscale-direct', 'android-mirror'],
  'cosyee:browser': ['agent-browser'],
  'cosyee:ui-design': ['interaction-motion', 'impeccable', 'frontend-design'],
  'cosyee:evolve': ['skill-creator'],
};
const CLOUD_SYNC_PREFIX = 'anthropic-skills:';
/** 云端同步、在本应用 CLI 会话里用不了的 skill 短名（依赖 Claude 桌面版 / claude.ai 专属工具与连接器，且本应用不以 --chrome 启动）：不论内置开关一律强制 off + 隐藏 */
const UNUSABLE_CLOUD_SKILLS = new Set(['built-in-browser', 'chrome-browser', 'computer-use', 'import-memory', 'docs', 'google-workspace', 'morning', 'setup-writing-style', 'artifact-emulator']);
const UNUSABLE_CLOUD_SKILL_NAMES = [...UNUSABLE_CLOUD_SKILLS].map((n) => `${CLOUD_SYNC_PREFIX}${n}`);
/** CLI 自带、在本应用一定用不了的 skill 裸名（claude-approvals 需要 GitHub 团队/企业版的 Approvals App）：磁盘没有同名自建 skill 时一律强制 off + 隐藏 */
const UNUSABLE_BUNDLED_SKILLS = new Set(['claude-approvals']);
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
/** 自动重试轮询默认间隔（毫秒） */
const DEFAULT_RETRY_POLL_MS = 60_000;
/** 临时账号不能因引擎缺失结束事件而一直占用会话。 */
const QUOTA_COMPACT_TIMEOUT_MS = 10 * 60_000;
/** 重启自动续接多会话之间的错峰间隔（毫秒） */
export const RESUME_STAGGER_MS = 1_000;

/** 根据错误类型构造重试消息文案 */
export function retryPromptText(kind: StopKind): string {
  switch (kind) {
    case 'rate_limit':
      return '【自动重试】上一次请求因额度用尽中断，现已恢复。请从中断处继续，不要重复已完成的步骤。';
    case 'transient':
      return '【自动重试】上一次请求因网络或服务异常中断。请从中断处继续，不要重复已完成的步骤。';
    case 'fatal':
      return '【重试】上一次请求出错中断，请从中断处继续，不要重复已完成的步骤。';
    case 'interrupted':
      return '【重试】上一次请求因服务重启中断，请从中断处继续，不要重复已完成的步骤。';
  }
}

/** 将单会话排空结果映射为 resumeSession 所需的续接阶段 */
export function resumePhaseOf(outcome: SessionDrainOutcome, runnerPhase?: InflightPhase | null): ResumePhase {
  switch (outcome) {
    case 'idle':
    case 'text-done':
      return 'deliver-only';
    case 'waiting-user':
      return 'waiting-user';
    case 'tool-boundary':
      return 'tool-boundary';
    case 'forced':
      return runnerPhase === 'tool-running' ? 'tool-running' : 'generating';
  }
}

/** 根据中断前所处阶段与原因构造主会话自动续接消息文案（不含产品品牌名） */
export function resumePromptText(
  phase: InflightPhase,
  extras?: readonly string[],
  reason: ResumeReason = 'restart',
): string {
  const lead = reason === 'account' ? '执行账号已切换，从中断处继续。' : '服务已重启，从中断处继续。';
  const base =
    phase === 'tool-running'
      ? `${lead}上次的工具调用在执行中被中断，结果可能不完整，先核实再继续。`
      : lead;
  const parts = (extras ?? []).map((s) => s.trim()).filter(Boolean);
  return parts.length > 0 ? `${base}\n\n${parts.join('\n\n')}` : base;
}

/** 重启后批准待确认计划时发送给主会话的用户消息文案（不含产品品牌名） */
export const STALE_PLAN_APPROVE_TEXT = '计划已批准，按计划执行。';

/** 将重启后恢复的待回应请求（stale prompt）的用户回应转换为续接消息与权限切换标记；类型不匹配返回 null */
export function formatStalePromptReply(
  persisted: PersistedPrompt,
  reply: PromptReply,
): { text: string; switchToAuto: boolean } | null {
  if (persisted.kind === 'plan' && reply.kind === 'approve') {
    return { text: STALE_PLAN_APPROVE_TEXT, switchToAuto: true };
  }
  if (persisted.kind === 'plan' && reply.kind === 'revise') {
    const fb = reply.feedback.trim();
    const text = fb
      ? `请根据以下意见修改计划：\n${fb}`
      : '暂不批准当前计划，请继续完善计划或询问需要调整的地方。';
    return { text, switchToAuto: false };
  }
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
    return { text, switchToAuto: false };
  }
  if (persisted.kind === 'question' && reply.kind === 'skip') {
    return { text: '跳过之前的问题，请按你的判断继续。', switchToAuto: false };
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
function canRequest(r: MainEngine, subtype: string): boolean {
  const caps = (r as Partial<MainEngine>).caps;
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
async function initInfoOf(r: MainEngine): Promise<InitDescs | null> {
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
  private runners = new Map<string, MainEngine>();
  // 会话可以先解绑或换进程。目录占用跟随原实例，直到它自己的退出回调。
  private readonly runnerUses = new Map<MainEngine, AccountUseLease>();
  private clients = new Set<Client>();
  private subs = new Map<string, Set<Client>>();
  /** 带 omitImages 选项的客户端订阅（只记开启的会话；普通订阅无需额外记录） */
  private omitImagesSubs = new WeakMap<Client, Set<string>>();
  /** 单条大消息入队后的临时积压额度（字节）：buffer 回落到基础阈值以下时清除 */
  private bufferAllowance = new WeakMap<Client, number>();
  /** 「会话\0消息」→ 发送它的连接，只用来回送明确拒发；送达、拒发或断线后移除，最多保留 500 条 */
  private sendOrigins = new Map<string, Client>();
  /** 新会话已登记、但还没有消息被引擎接收：会话 → 仍在途的用户消息。全部确定失败时退回草稿 */
  private unstarted = new Map<string, Set<string>>();
  /** 首条消息全部失败后退回草稿且无已落库回合的会话；改绑引擎前仍须复核 */
  private revertedDrafts = new Set<string>();
  /** 随首条消息失败一起作废的实例，它迟到的停止事件不能给草稿排上自动重试 */
  private abandoned = new WeakSet<MainEngine>();
  /** 每个会话实时事件的 tool_use id → 工具名（只在发送时裁剪图片，不改 runner 缓冲） */
  private eventNames = new Map<string, EventNameIndex>();
  private settingsCache = new Map<string, AppliedSettings>();
  /**
   * 换号加载目标会话期间（从迁移到换号成功前）：引擎回报的配置不写宿主配置、不推给界面。
   * 成功后由换号按最终值写一次、广播一次；失败退回时丢弃。值为期间暂存的最后一次 settings。
   */
  private switchLoading = new Map<string, { applied?: AppliedSettings }>();
  /** 按会话记录已同步到 configs 的引擎配置序号，防止旧结果覆盖新结果 */
  private configRevisions = new Map<string, { createdAt: number; revision: number }>();
  private contextCache = new Map<string, ContextUsage>();
  private cwdOf = new Map<string, string>();
  private probing = new Map<string, Promise<ContextUsage | null>>();
  /** 回合进行中的上下文刷新节流状态（按会话） */
  private ctxLive = new Map<string, { timer: NodeJS.Timeout | null; last: number; busy: boolean }>();
  private readonly dots: DotState;
  private readonly sessions: Sessions;
  private readonly store?: StateStore;
  private readonly pins?: Pins;
  private readonly stops?: StopStore;
  private readonly retryPollMs: number;
  private readonly now: () => number;
  private readonly timings?: Partial<RunnerTimings>;
  private readonly claudePath?: string;
  private readonly skills?: SkillStore;
  private readonly tools?: ToolStore;
  private readonly compactWindow?: CompactWindowStore;
  private readonly idleCompactStore?: IdleCompactStore;
  private idleCompactMem: IdleCompactSettings = { ...IDLE_COMPACT_DEFAULT };
  /** 闲置预压缩看门狗 */
  private readonly idleWatch: IdleCompactWatch;
  /** 看门狗回合进行中的标记（按回合精确消费；quiet=false 表示用户已插话，收尾恢复正常） */
  private idleTurns = new Map<string, { runner: MainEngine; quiet: boolean }>();
  private readonly subagents?: SubagentStore;
  private readonly profiles: ToolProfiles;
  /** 调用方显式传入了 toolProfiles（区别于旧测试无 store 时自动构造的内存实例） */
  private readonly customProfiles: boolean;
  /** 尚未发过首条消息的新会话草稿集合（含草稿探测进程）；首条消息发出后移出并绑定快照 */
  private drafts = new Set<string>();
  /** 按会话持有的动态压缩顾问（跨进程重建保留） */
  private readonly compression = new CompressionHost({
    now: () => this.now(),
    advisor: id => this.advisorFor(id),
    decisions: id => this.decisionStore?.list(id) ?? [],
    tasks: id => this.runners.get(id)?.compactTasks?.() ?? [],
    idle: id => this.idleTurns.has(id),
    publish: id => {
      this.emitQueue(id);
      this.activeHandoffs.get(id)?.wake?.();
    },
    interrupt: id => this.runners.get(id)?.interrupt(),
    settled: (id, flow) => this.settleCompacted(id, flow, false),
  });
  private readonly advisors = this.compression.advisors;
  /** 按会话记录 CLI 曾报告过的 MCP 工具 token 数（运行中停用后 CLI 不再计，用它补回） */
  private learnedToolTokens = new Map<string, Map<string, number>>();
  /** 按会话持有的上次已向模型通告的工具/子代理状态（跨进程重建保留） */
  private announced = new Map<string, Announced>();
  /** 进行中的动态压缩流水线（含宿主暂存的待发送用户消息） */
  private readonly compactFlows = this.compression.flows;
  private readonly quotaCompacts = new Map<string, QuotaCompactRuntime>();
  /** 发送前压缩卡（内存态，不写 promptStore） */
  private compactPrompts = new Map<string, CompactPromptEntry>();
  /** 会话运行中排队的手动 /compact，出队时再走「清单轮 → 压缩轮」 */
  private pendingManualCompacts = new Map<string, PendingManualCompact>();
  /** 无 promptStore 时给新 runner 注入的一次性 pendingNote 队列 */
  private pendingInitNotes = new Map<string, string[]>();
  /** 已为某次 compact_boundary 补发过重建带回 note 的时间戳（避免重复送达） */
  private priceTable: () => PriceTable = () => BUILTIN_PRICES;
  private ledgerWindows?: LedgerWindowsReader;
  /** 引擎事件是否已直接入账；是则这里不再重复记 Codex、Pi 主会话 */
  private engineUsage?: () => boolean;
  private readonly accounts?: SessionAccounts;
  private readonly configs?: SessionConfigStore;
  private readonly accountModels?: AccountModelSources;
  private readonly forks?: ForkStore;
  private readonly replies?: ReplyStore;
  private readonly peers?: PeerStore;
  private readonly getPendingRemoteTask?: (conversationId: string) => { peer: string; sessionId: string | null } | null;
  private peerTurnListener: PeerTurnListener | null = null;
  private readonly turnEndListeners = new Map<string, Set<(r: { ok: boolean; error?: string; lastText?: string; msgId?: string }) => void>>();
  private peerSessions = new Set<string>();
  /** 会话间消息（session_send）发送入口，由 server 装配后注入（Runner 的 session_send 工具回调用） */
  private sessionSender: ((fromId: string, args: Record<string, unknown>) => Promise<SessionSendResult>) | null = null;
  private readonly sessionDefaults: () => SessionConfig | null;
  private readonly onSessionCreated?: (sessionId: string, cwd: string) => void;
  private readonly handoffPrefOf?: (account: string) => HandoffPref | null;
  private readonly onHandoffStarted?: (fromAccount: string, pref: HandoffPref) => void;
  /** 交接设置只属于当前请求，随整理轮和信箱投递的结果释放。 */
  private readonly activeHandoffs = new Map<string, ActiveHandoff>();
  private readonly lostHandoffs = new Set<string>();
  private handoffMail?: (msgId: string) => HandoffMail;
  /** 本进程已投递过的会话间消息 id（崩溃重分发 / 临时失败重试时防重复轮次） */
  private deliveredSessionMsgs = new Set<string>();
  private readonly plans?: PlanStore;
  /** 各会话上次 emitPrompts 见过的 plan prompt id 集合（用于 diff 判 pending / dropped；服务重启后首次 emit 不判消失） */
  private lastPlanIds = new Map<string, Set<string>>();
  /** 刚执行过 planHandoff 的原会话：随后收到的中断回合结束跳过蓝点 */
  private handoffQuiet = new Set<string>();
  /** 当前处于 limbo 等后台时的明细（供订阅快照补发） */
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
  private delegateJobs = new Map<string, DelegateJobs>();
  /** 正在补发待送达委派通知的会话 id，避免并发重复投递 */
  private flushing = new Set<string>();
  /** 正在等引擎受理的委派通知（result_id），避免同一条被并发投两次 */
  private readonly delivering = new Set<string>();
  /** 正在执行重试发送的会话 id，避免轮询与手动重试并发重复触发 */
  private retrying = new Set<string>();
  private retryPoll?: Promise<void>;
  private shutdownEpoch = 0;
  private readonly foreground = new ApplicationPriority();
  /** 本会话的 rate_limit 已写进 delegateQuota（下一轮成功时解除） */
  private quotaNoted = new Set<string>();
  private retryPollRegistered = false;
  private unsubStops: (() => void) | null = null;
  private readonly useAccount: ManagerOptions['useAccount'];
  private resumeExtrasProviders: ResumeExtrasProvider[] = [];
  /** 主会话消息队列持久化存储 */
  private readonly queueStore?: QueueStore;
  private readonly engineAccount: ManagerOptions['engineAccount'];
  private readonly engineLoggedIn: ManagerOptions['engineLoggedIn'];
  private readonly agyModels: ManagerOptions['agyModels'];
  private readonly codexModels: ManagerOptions['codexModels'];
  private readonly codexCachedModels: ManagerOptions['codexCachedModels'];
  private readonly modelRequests = new Map<string, number>();
  private readonly piModels: ManagerOptions['piModels'];
  private readonly acpModels: ManagerOptions['acpModels'];
  private readonly engineDefaults: ManagerOptions['engineDefaults'];
  private readonly hostCompact = this.compression.due;
  private readonly modelLists = new Map<string, EngineModelInfo[]>();
  private readonly engines?: SessionEngines;
  private readonly dual?: DualApplication;
  private readonly piV2: boolean;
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
  /** 排空重启开关：打开后新收到的用户消息存为 held(restart) 落盘，不写 stdin */
  private _holdForRestart = false;
  /** 排空模式：打开后主会话在安全点停下、不开续轮、保留 drained inflight 记录 */
  private _draining = false;
  /** 单会话级暂存开关（与全局 _holdForRestart 取并集） */
  private holdingSessions = new Set<string>();
  /** 单会话级排空集合及其停止原因（与全局 _draining 取并集） */
  private drainingSessions = new Map<string, DrainReason>();
  /** 排空期间正常停下并写入 drained inflight 的会话 id（关闭前不被 onStatus/onClose 清除） */
  private drainedSessions = new Set<string>();
  /** 排空超时强停并写入当前 phase inflight 的会话 id（关闭前不被 onStatus/onClose 清除） */
  private forcedDrainSessions = new Set<string>();
  /** 排空中正在等待停下的主会话回调 */
  private drainWaiters = new Map<string, { runner: MainEngine; resolve: (outcome: SessionDrainOutcome) => void }>();
  /** 当前进行中的单会话排空任务 */
  private activeSessionDrains = new Map<string, { promise: Promise<SessionDrainOutcome>; cancel: () => void; forceNow: () => void }>();
  /** 当前进行中的单会话账号切换任务（同一会话串行） */
  private activeAccountSwitches = new Map<
    string,
    {
      from: string | null;
      to: string;
      since: number;
      stage: 'validating' | 'waiting' | 'switching';
      cancelled: boolean;
      forced: boolean;
      promise: Promise<SwitchAccountResult>;
      /** 换号前的配置 */
      original?: SessionConfig;
      /** 换号途中用户改过的配置，失败退回时保留 */
      picked?: SessionConfig;
    }
  >();
  /** 当前进行中的全局主会话排空任务 */
  private activeDrain: { promise: Promise<DrainSessionsResult>; cancel: () => void } | null = null;
  /** 正在等待 recoverInterrupted 错峰续接的会话 id */
  private readonly pendingResume = new Map<string, NodeJS.Timeout>();
  /** 正在执行合并续接发送的会话 id（避免 sendToRunner 重复投递恢复队列） */
  private resumingSession = new Set<string>();
  /** 正在投递重启恢复队列的会话 id（防并发重入） */
  private deliveringQueue = new Set<string>();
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
  private readonly sourceMode: boolean;
  private readonly extraEnv: (() => Record<string, string>) | undefined;
  private readonly rtkBin: (() => string | null) | undefined;
  private readonly cavemanLevel: (() => CavemanLevel | null) | undefined;
  private readonly onKiroTurnEnd: ((accountId: string) => void) | undefined;
  private readonly codexAccountKind: ((accountId: string) => LedgerAccountKind) | undefined;
  private readonly piAccountKind: ((accountId: string) => LedgerAccountKind) | undefined;
  private readonly onAccountSwitch: ((ev: AccountSwitchEvent) => void) | undefined;
  private readonly switchLog: AccountSwitchLog | undefined;
  private readonly suggestAccount: ((exclude: string) => { account: string; remainPct: number } | null) | undefined;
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

  interruptSession(id: string, accepted = cancelRequest?.()): boolean {
    const quota = this.quotaCompacts.get(id);
    if (quota) {
      quota.cancelled = '压缩已取消';
      quota.settle?.(quota.cancelled);
      if (quota.snapshot.phase !== 'compacting') return true;
    } else if (!this.isSessionRunning(id)) return false;
    this.compression.cancel(id);
    abortSessionSecretWaiters(id);
    this.runners.get(id)?.interrupt(accepted);
    return true;
  }

  currentTurnUserId(id: string): string | undefined {
    const first = this.runners.get(id)?.snapshot().events[0] as Partial<CosyeeUserEvent> | undefined;
    return first?.type === 'cosyee_user' ? first.id : undefined;
  }

  private readonly claudeGeneration: ManagerOptions['claudeGeneration'];
  private readonly claudeQuota = new WeakMap<MainEngine, { current: () => boolean; noted: boolean }>();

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
    this.store = opts.store;
    this.useAccount = opts.useAccount;
    this.pins = opts.pins;
    this.stops = opts.stops;
    this.retryPollMs = opts.retryPollMs ?? DEFAULT_RETRY_POLL_MS;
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
    this.onHandoffStarted = opts.onHandoffStarted;
    this.evolve = opts.evolve;
    if (opts.resumeExtras) this.resumeExtrasProviders.push(opts.resumeExtras);
    this.claudePath = opts.claudePath;
    this.skills = opts.skills;
    this.tools = opts.tools;
    this.compactWindow = opts.compactWindow;
    this.idleCompactStore = opts.idleCompact;
    this.idleWatch = new IdleCompactWatch({
      now: () => this.now(),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      settings: () => this.idleCompactSettings(),
      advisor: (id) => {
        const a = this.advisors.get(id);
        return a ? { used: a.used, lastAssistantAt: a.lastAssistantAt, ttlMs: a.ttlMs } : undefined;
      },
      quiescent: (id) => this.idleQuiescent(id),
      fire: (id) => this.fireIdleCheck(id),
    });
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
    this.configs = opts.configs;
    this.accountModels = opts.accountModels;
    this.forks = opts.forks;
    this.replies = opts.replies;
    this.peers = opts.peers;
    this.getPendingRemoteTask = opts.getPendingRemoteTask;
    this.plans = opts.plans;
    this.delegateRecord = opts.delegateRecord;
    this.delegateBackends = opts.delegateBackends;
    this.delegateTitleOf = opts.delegateTitleOf;
    this.delegateAccounts = opts.delegateAccounts;
    this.subagentStateAccounts = opts.subagentStateAccounts;
    this.subagentConfigDir = opts.subagentConfigDir;
    this.subagentCachedModels = opts.subagentCachedModels;
    this.delegateDefaultAccounts = opts.delegateDefaultAccounts;
    this.accountMaxRuns = opts.accountMaxRuns;
    this.pluginDir = opts.pluginDir;
    this.sourceMode = !!opts.sourceMode;
    this.extraEnv = opts.extraEnv;
    this.rtkBin = opts.rtkBin;
    this.cavemanLevel = opts.cavemanLevel;
    this.engines = opts.engines;
    this.dual = opts.dual;
    this.piV2 = opts.piV2 === true;
    if (this.piV2 && !this.dual) throw new Error("Pi V2 缺少宿主");
    this.capabilities = opts.capabilities;
    this.engineAccount = opts.engineAccount;
    this.engineLoggedIn = opts.engineLoggedIn;
    this.codexModels = opts.codexModels;
    this.codexCachedModels = opts.codexCachedModels;
    this.agyModels = opts.agyModels;
    this.piModels = opts.piModels;
    this.acpModels = opts.acpModels;
    this.engineDefaults = opts.engineDefaults;
    this.queueStore = opts.queues ?? (opts.dots?.stateDir ? new QueueStore(opts.dots.stateDir) : undefined);
    this.promptStore = opts.prompts ?? (opts.dots?.stateDir ? new PromptStore(opts.dots.stateDir) : undefined);
    this.decisionStore = opts.decisions ?? (opts.dots?.stateDir ? new DecisionStore(opts.dots.stateDir, {
      cwdOf: id => this.cwdOf.get(id) ?? this.runners.get(id)?.cwd ?? this.dual?.record(id)?.cwd
        ?? this.dots.getInflight?.(id)?.cwd ?? this.stops?.get(id)?.cwd,
    }) : undefined);
    if (this.decisionStore) this.decisions = createDecisionHost({
      store: this.decisionStore, notesPrompts: true, now: this.now,
      onChange: (sessionId, items, archived) => this.emit(sessionId, { t: 'decisions', sessionId, items, archived }),
    });
    this.promptCountdown = opts.promptCountdown;
    this.toolResults = opts.toolResults;
    if (opts.priceTable) this.priceTable = opts.priceTable;
    this.ledgerWindows = opts.ledgerWindows;
    this.translationStore = opts.translations ?? (opts.dots?.stateDir ? new TranslationStore(opts.dots.stateDir) : undefined);
    this.switchLog = opts.switchLog ?? (opts.dots?.stateDir ? new AccountSwitchLog(opts.dots.stateDir) : undefined);
    if (this.sessions?.titles) this.autoTitle = new AutoTitle({
      isEnabled: opts.autoTitle?.isEnabled ?? (() => false),
      store: this.sessions.titles,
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
        await this.sessions.appendTitle(id, cwd, title);
        return;
      },
      onTitled: (_id, cwd) => {
        this.changed(cwd);
        setTimeout(() => this.changed(cwd), 800).unref();
      },
    });
    if (opts.autoTitle) this.autoTitle?.start();
    if (this.stops) {
      this.unsubStops = this.stops.onChange((id, info) => {
        this.emit(id, { t: 'stop', sessionId: id, info });
        // 出错 / 等重试的状态点：侧栏标题前标记，查看不清除，记录清除后才消失
        if (this.dots.setStop?.(id, info)) {
          const cwd = info?.cwd ?? this.cwdOf.get(id) ?? this.runners.get(id)?.cwd;
          if (cwd) this.changed(cwd);
          else this.notifySidebar();
        }
      });
    }
    this.cleanPersistedQueuesOnStartup();
    if (!opts.deferRecover) this.startRecovery();
    this.wireStatusPins();
  }

  private recoveryStarted = false;

  startRecovery(): void {
    if (this.recoveryStarted || this.shuttingDown) return;
    this.recoveryStarted = true;
    this.recoverOperations();
    this.recoverQuotaCompacts();
    for (const active of this.activeHandoffs.values()) active.wake?.();
    if (this.stops) this.startRetryPoller();
    this.recoverInterrupted();
    this.recoverIdleRestartQueues();
    this.reconcileGhostSessions();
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
        if (cwd) this.changed(cwd);
        else this.notifySidebar();
      };
      this.dots.onChange = (id, before, after) => {
        if (pins) {
          const cwd = this.cwdOf.get(id) ?? this.runners.get(id)?.cwd ?? this.dots.getInflight?.(id)?.cwd;
          if (pins.onStatus(id, cwd, after !== null)) this.notifySidebar();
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

  /** 注入发送前压缩卡用的价格表与订阅账本查询（由 server 在初始化完 pricing/ledger 后调用） */
  setCompactPricing(opts: {
    priceTable?: () => PriceTable;
    ledgerWindows?: LedgerWindowsReader;
    engineUsage?: () => boolean;
  }): void {
    if (opts.priceTable) this.priceTable = opts.priceTable;
    if ('ledgerWindows' in opts) this.ledgerWindows = opts.ledgerWindows;
    if (opts.engineUsage) this.engineUsage = opts.engineUsage;
  }

  /** 某会话当前正在运行的常驻后台任务数（0 表示无） */
  persistentTasks(id: string): number {
    return this.persistentOf.get(id) ?? 0;
  }

  /** 某会话是否处于排空模式（全局排空或该会话单独排空） */
  private isDraining(id: string): boolean {
    return this._draining || this.drainingSessions.has(id);
  }

  /** 某会话是否处于暂存模式（全局暂存或该会话单独暂存） */
  private isHolding(id: string): boolean {
    return this._holdForRestart || this.holdingSessions.has(id);
  }

  /** 某会话当前的排空原因（全局排空优先按 restart） */
  private drainReasonOf(id: string): DrainReason {
    return this._draining ? 'restart' : (this.drainingSessions.get(id) ?? 'restart');
  }

  /** 是否已开启排空重启开关（打开后新用户消息只落盘为 held/restart，不写 stdin） */
  get holdingForRestart(): boolean {
    return this._holdForRestart;
  }

  /** 开关排空重启模式（供服务排空阶段调用），同步下发到所有存活 Runner */
  setHoldForRestart(enabled: boolean): void {
    this._holdForRestart = enabled;
    for (const [id, r] of this.runners) r.setHoldForRestart(this.isHolding(id));
    if (!enabled) for (const active of this.activeHandoffs.values()) active.wake?.();
  }

  /** 是否处于主会话排空模式 */
  get draining(): boolean {
    return this._draining;
  }

  /**
   * 单个主会话排空的内部等待原语：根据当前状态立即返回或挂 waiter，支持超时、generating 宽限期与强制中断。
   * 供 drainSession 与 drainSessions 共用。
   */
  private stopForResume(r: MainEngine) {
    if (isV2(r) && !this.compactFlows.has(r.sessionId)) r.suspendTurn();
    else r.interrupt();
  }

  private waitForSessionDrain(
    id: string,
    r: MainEngine,
    opts: { timeoutMs: number; force: boolean; reason: DrainReason; onTimeout?: () => void },
  ): { promise: Promise<SessionDrainOutcome>; cancel: () => void; forceNow: () => void } {
    if (!r.alive || r.status === 'idle') {
      r.setDraining(true, opts.reason);
      return { promise: Promise.resolve('idle'), cancel: () => {}, forceNow: () => {} };
    }
    if (r.phase === 'waiting-user' || r.promptItems().length > 0) {
      this.dots.markInflight(id, r.cwd, 'waiting-user');
      r.setDraining(true, opts.reason);
      return { promise: Promise.resolve('waiting-user'), cancel: () => {}, forceNow: () => {} };
    }
    if (opts.force) {
      const curPhase: InflightPhase = r.phase === 'tool-running' ? 'tool-running' : 'generating';
      const curToolUseId = curPhase === 'tool-running' ? r.phaseToolUseId : undefined;
      this.dots.markInflight(id, r.cwd, curPhase, curToolUseId);
      this.forcedDrainSessions.add(id);
      abortSessionSecretWaiters(id);
      this.stopForResume(r);
      r.setDraining(true, opts.reason);
      return { promise: Promise.resolve('forced'), cancel: () => {}, forceNow: () => {} };
    }

    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    let graceTimer: NodeJS.Timeout | null = null;
    let graceInterval: NodeJS.Timeout | null = null;
    let resolveOutcome!: (outcome: SessionDrainOutcome) => void;

    const clearTimers = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      if (graceInterval) {
        clearInterval(graceInterval);
        graceInterval = null;
      }
    };

    const finish = (outcome: SessionDrainOutcome) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolveOutcome(outcome);
    };

    const promise = new Promise<SessionDrainOutcome>((resolve) => {
      resolveOutcome = resolve;
    });

    const waiter = {
      runner: r,
      resolve: (outcome: SessionDrainOutcome) => finish(outcome),
    };

    const forceDrain = () => {
      if (settled || this.drainWaiters.get(id) !== waiter) return;
      this.drainWaiters.delete(id);
      const curPhase: InflightPhase = r.phase === 'tool-running' ? 'tool-running' : 'generating';
      const curToolUseId = curPhase === 'tool-running' ? r.phaseToolUseId : undefined;
      this.dots.markInflight(id, r.cwd, curPhase, curToolUseId);
      this.forcedDrainSessions.add(id);
      abortSessionSecretWaiters(id);
      this.stopForResume(r);
      finish('forced');
    };

    const cancel = () => {
      if (this.drainWaiters.get(id) === waiter) this.drainWaiters.delete(id);
      finish('idle');
    };

    this.drainWaiters.set(id, waiter);
    r.setDraining(true, opts.reason);

    if (!settled) {
      timer = setTimeout(() => {
        clearTimers();
        if (settled || this.drainWaiters.get(id) !== waiter) return;
        opts.onTimeout?.();
        forceDrain();
      }, opts.timeoutMs);
      timer.unref?.();

      if (DRAIN_GENERATING_GRACE_MS < opts.timeoutMs) {
        const checkGenerating = () => {
          if (settled || this.drainWaiters.get(id) !== waiter) return;
          // 切换账号时回合已答完、只在等后台任务：不算卡在生成，继续等任务跑完（仍受总超时约束）
          if (opts.reason === 'account' && r.awaitingBackground) return;
          const ph = r.phase;
          if (ph === 'generating' || ph === null) forceDrain();
        };
        graceTimer = setTimeout(() => {
          graceTimer = null;
          if (settled) return;
          checkGenerating();
          if (!settled && this.drainWaiters.get(id) === waiter) {
            graceInterval = setInterval(() => {
              if (settled || this.drainWaiters.get(id) !== waiter) {
                if (graceInterval) {
                  clearInterval(graceInterval);
                  graceInterval = null;
                }
                return;
              }
              checkGenerating();
            }, DRAIN_GRACE_POLL_MS);
            graceInterval.unref?.();
          }
        }, DRAIN_GENERATING_GRACE_MS);
        graceTimer.unref?.();
      }
    }

    return { promise, cancel, forceNow: forceDrain };
  }

  /** 会话级排空开始时（以及停下兜底），把执行中已写入 stdin 但尚未被 CLI 处理的排队消息撤回到 queueStore（held/restart） */
  private reclaimRunnerStdinQueued(id: string, r: MainEngine | undefined): void {
    const reclaimed = r?.reclaimStdinQueued() ?? [];
    let storeUpdated = reclaimed.length > 0;
    if (this.queueStore) {
      const pending = this.queueStore.read(id).filter((m) => m.state === 'pending');
      if (pending.length > 0) {
        for (const m of pending) {
          this.queueStore.upsert(id, { ...m, state: 'held', heldReason: 'restart' });
        }
        storeUpdated = true;
      }
    }
    if (storeUpdated) this.emitQueue(id);
  }

  /**
   * 排空单个主会话：打开该会话的 hold，立即撤回已写入 stdin 尚未开始的排队消息（next / later）回 queueStore 暂存，
   * 再打开 draining 等待其在安全点停下（或超时 / force 强停）。
   * 同一会话重复调用返回进行中的 Promise；若传入 force: true 则立即中断当前等待。
   */
  drainSession(
    id: string,
    opts: { timeoutMs?: number; force?: boolean; reason?: DrainReason } = {},
  ): Promise<SessionDrainOutcome> {
    const existing = this.activeSessionDrains.get(id);
    if (existing) {
      if (opts.force) existing.forceNow();
      return existing.promise;
    }
    const reason: DrainReason = opts.reason ?? 'restart';
    const timeoutMs = Math.max(0, opts.timeoutMs ?? 180_000);
    const force = opts.force === true;

    this.holdingSessions.add(id);
    this.drainingSessions.set(id, reason);

    const r = this.runners.get(id);
    if (!r) {
      this.reclaimRunnerStdinQueued(id, undefined);
      return Promise.resolve('idle');
    }
    r.setHoldForRestart(true);
    // 必须在排空开始（钩子停止与 result 之前）立即撤回并向 CLI 发 cancel_async_message，
    // 否则 priority:next/later 的已排队消息会在钩子停止后数毫秒内被 CLI 当成新一轮立刻执行
    this.reclaimRunnerStdinQueued(id, r);

    let cancelled = false;
    const handle = this.waitForSessionDrain(id, r, { timeoutMs, force, reason });
    const promise = handle.promise.then((outcome) => {
      if (this.activeSessionDrains.get(id)?.promise === promise) {
        this.activeSessionDrains.delete(id);
      }
      if (!cancelled) {
        this.reclaimRunnerStdinQueued(id, r);
      }
      return outcome;
    });

    this.activeSessionDrains.set(id, {
      promise,
      cancel: () => {
        cancelled = true;
        handle.cancel();
      },
      forceNow: handle.forceNow,
    });

    return promise;
  }

  /** 关闭指定会话当前存活的 Runner 并等待旧进程真正退出（超时则同步强杀） */
  async awaitRunnerExit(id: string, timeoutMs = 5000): Promise<void> {
    if (this.dualFor(id) && this.replacingRunner.has(id)) throw new HttpError(409, '会话正在更换进程，请等待退出');
    const r = this.runners.get(id);
    if (!r) return;
    r.shutdown(Math.min(2000, timeoutMs));
    const deadline = Date.now() + timeoutMs;
    while (this.runners.get(id) === r && !r.exited && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 50));
    }
    if (this.runners.get(id) === r) {
      if (!r.exited) r.killSync();
      if (isV2(r) && !r.exited) throw new HttpError(409, '会话尚未退出，已保留原账号占用');
      this.runners.delete(id);
    }
  }

  /**
   * 排空所有主会话：先打开 hold，再让运行中的会话在安全点停下，超时则 interrupt 并按当前 phase 记 inflight。
   * 重复调用返回同一个进行中的 Promise。
   */
  drainSessions(opts: { timeoutMs?: number } = {}): Promise<DrainSessionsResult> {
    if (this.activeDrain) return this.activeDrain.promise;
    const timeoutMs = Math.max(0, opts.timeoutMs ?? 180_000);
    this._draining = true;
    this.setHoldForRestart(true);

    const sessions: Record<string, SessionDrainOutcome> = {};
    let timedOut = false;
    let settled = false;
    let resolveAll!: (res: DrainSessionsResult) => void;
    const handles: { id: string; cancel: () => void }[] = [];

    const finish = () => {
      if (settled) return;
      settled = true;
      if (this.activeDrain?.promise === promise) this.activeDrain = null;
      resolveAll({ sessions: { ...sessions }, timedOut });
    };

    const promise = new Promise<DrainSessionsResult>((resolve) => {
      resolveAll = resolve;
    });

    const cancel = () => {
      for (const h of handles) {
        h.cancel();
        if (!(h.id in sessions)) sessions[h.id] = 'idle';
      }
      finish();
    };

    this.activeDrain = { promise, cancel };

    const pendingPromises: Promise<void>[] = [];
    for (const [id, r] of [...this.runners]) {
      const activeSession = this.activeSessionDrains.get(id);
      if (activeSession) {
        pendingPromises.push(
          activeSession.promise.then((outcome) => {
            sessions[id] = outcome;
          }),
        );
        continue;
      }
      const handle = this.waitForSessionDrain(id, r, {
        timeoutMs,
        force: false,
        reason: 'restart',
        onTimeout: () => {
          timedOut = true;
        },
      });
      handles.push({ id, cancel: handle.cancel });
      pendingPromises.push(
        handle.promise.then((outcome) => {
          sessions[id] = outcome;
        }),
      );
    }

    if (pendingPromises.length === 0) {
      finish();
    } else {
      void Promise.all(pendingPromises).then(() => finish());
    }

    return promise;
  }

  /** 取消单个会话的排空与暂存标记，清理其排空写入的 inflight；默认放行暂存消息与委派通知（传 release:false 时交由调用方如 resumeSession 统一处理） */
  cancelSessionDrain(id: string, opts?: { release?: boolean }): void {
    const wasActive =
      this.drainingSessions.has(id) ||
      this.holdingSessions.has(id) ||
      this.activeSessionDrains.has(id) ||
      this.drainedSessions.has(id) ||
      this.forcedDrainSessions.has(id);

    this.drainingSessions.delete(id);
    this.holdingSessions.delete(id);

    const r = this.runners.get(id);
    if (r) {
      if (!this.isHolding(id)) r.setHoldForRestart(false);
      if (!this.isDraining(id)) r.setDraining(false);
    }

    const active = this.activeSessionDrains.get(id);
    if (active) {
      this.activeSessionDrains.delete(id);
      active.cancel();
    }
    if (!this.isDraining(id)) {
      this.drainWaiters.delete(id);
    }

    if (!this.isDraining(id)) {
      if (this.drainedSessions.delete(id)) {
        if (this.dots.getInflight(id)?.phase === 'drained') {
          this.dots.clearInflight(id);
        }
      }
      if (this.forcedDrainSessions.delete(id)) {
        if (!r || !r.alive || r.status === 'idle') {
          this.dots.clearInflight(id);
        }
      }
    }

    this.activeHandoffs.get(id)?.wake?.();
    if (opts?.release !== false && wasActive && !this.isHolding(id) && !this.isDraining(id)) {
      this.dropSuspended(id);
      this.releaseHeldRestartQueues(id);
    }
  }

  /** 放弃全局排空，恢复正常：关 hold 与 draining、清理排空写入的 inflight、放行 held 消息与被压住的续轮 */
  cancelDrainSessions(): void {
    const wasActive =
      this._draining ||
      this._holdForRestart ||
      this.activeDrain !== null ||
      this.drainedSessions.size > 0 ||
      this.forcedDrainSessions.size > 0;
    this._draining = false;
    this.setHoldForRestart(false);
    for (const [id, r] of this.runners) {
      if (!this.isDraining(id)) r.setDraining(false);
    }
    if (this.activeDrain) {
      const cur = this.activeDrain;
      this.activeDrain = null;
      cur.cancel();
    }
    for (const sid of [...this.drainWaiters.keys()]) {
      if (!this.isDraining(sid)) this.drainWaiters.delete(sid);
    }
    for (const id of [...this.drainedSessions]) {
      if (this.isDraining(id)) continue;
      if (this.dots.getInflight(id)?.phase === 'drained') {
        this.dots.clearInflight(id);
      }
      this.drainedSessions.delete(id);
    }
    for (const id of [...this.forcedDrainSessions]) {
      if (this.isDraining(id)) continue;
      const r = this.runners.get(id);
      if (!r || !r.alive || r.status === 'idle') {
        this.dots.clearInflight(id);
      }
      this.forcedDrainSessions.delete(id);
    }
    if (wasActive) {
      for (const id of this.runners.keys()) if (!this.isDraining(id)) this.dropSuspended(id);
      this.releaseHeldRestartQueues();
    }
  }

  /** 不换号、不重启了：已经强停的回合就停在那里，以后也不再续跑 */
  private dropSuspended(id: string) {
    const store = this.dualFor(id)?.queue.store;
    const runner = this.runners.get(id);
    if (!store || store.get(id)?.requests?.length) return;
    if (runner?.alive) { if (isV2(runner)) runner.dropTurn(); return; }
    for (const item of [...store.inflight()]) if (item.sessionId === id) store.finishInflight(id, item.turnId);
  }

  /** 放行排空期间暂存的 held(restart) 消息与被压住的待送达委派通知（传 id 时仅放行该会话） */
  releaseHeldRestartQueues(id?: string): void {
    for (const sid of id !== undefined ? [id] : [...this.runners.keys()]) {
      const dual = this.dualFor(sid);
      if (!dual || this.activeHandoffs.has(sid) || this.isQuotaCompactActive(sid) || this.isHolding(sid) || this.isDraining(sid)) continue;
      const runner = this.runners.get(sid);
      if (runner?.alive) runner.clearHeldForRestart();
      // 会话可能在暂扣写入前就关闭了，没有标记的也要发。压缩暂扣的由压缩流程放行。
      else if (dual.queue.pending(sid).some(item => item.held !== 'compact')) void this.deliverRecoveredQueue(sid);
    }
    if (this.queueStore) {
      const sids = id !== undefined ? [id] : this.queueStore.listSessions();
      for (const sid of sids) {
        if (this.activeHandoffs.has(sid) || this.isHolding(sid) || this.isDraining(sid) || this.isQuotaCompactActive(sid)) continue;
        const items = this.queueStore.read(sid);
        const restartHeld = items.filter((m) => m.state === 'held' && m.heldReason === 'restart');
        if (restartHeld.length === 0) continue;
        const r = this.runners.get(sid);
        r?.clearHeldForRestart();
        if (r && r.alive && r.status !== 'idle') {
          const config = this.configs?.get(sid) ?? r.config ?? { model: 'sonnet', effort: 'medium' };
          if (isV2(r)) {
            this.flushPersistedQueueBeforeSend(sid, r.cwd, config, false, new Set(restartHeld.map(m => m.id)));
            continue;
          }
          this.queueStore.removeMany(sid, new Set(restartHeld.map((m) => m.id)));
          this.emitQueue(sid);
          let idx = 0;
          try {
            for (; idx < restartHeld.length; idx++) {
              const m = restartHeld[idx]!;
              this.sendToRunner(sid, r.cwd, m.text, config, { msgId: m.id, mode: m.mode, ...(m.source ? { source: m.source } : {}),
                ...(m.auto ? { auto: true, preserveBinding: true } : {}) });
            }
          } catch (e) {
            for (const m of restartHeld.slice(idx)) this.queueStore.upsert(sid, m);
            this.emitQueue(sid);
            this.emit(sid, { t: 'error', message: e instanceof Error ? e.message : String(e) });
          }
        } else {
          void this.deliverRecoveredQueue(sid);
        }
      }
    }
    const delegateSids = id !== undefined ? (this.delegateJobs.has(id) ? [id] : []) : [...this.delegateJobs.keys()];
    for (const sid of delegateSids) {
      if (this.isHolding(sid) || this.isDraining(sid)) continue;
      void this.flushPending(sid, { allowSpawn: true });
    }
  }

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

  private broadcast(m: ServerMsg): void {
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

  private changed(cwd: string): void {
    this.broadcast({ t: 'sessions.changed', cwd });
  }

  /** 视频任务进度：推给所有前端（前端按会话过滤） */
  notifyVideoJob(job: VideoJobView): void {
    this.broadcast({ t: 'video.job', job });
  }

  /** 置顶 / 已删除集合变了（手动置顶、删除、恢复、自动置顶到期）：通知所有前端重取侧栏数据 */
  notifySidebar(): void {
    this.broadcast({ t: 'sidebar.changed' });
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
            this.send(client, msg);
          } catch (e) {
            this.rejectSend(msg.sessionId, msg.id);
            if (!this.explainSend(msg.sessionId, e, client)) throw e;
          }
          break;
        case 'interrupt': {
          const accepted = cancelRequest?.();
          this.requireId(msg.sessionId);
          if (this.isQuotaCompactActive(msg.sessionId)) {
            this.interruptSession(msg.sessionId, accepted);
            break;
          }
          this.compression.cancel(msg.sessionId);
          abortSessionSecretWaiters(msg.sessionId);
          this.runners.get(msg.sessionId)?.interrupt(accepted);
          break;
        }
        case 'config': {
          this.requireId(msg.sessionId);
          if (this.isQuotaCompactActive(msg.sessionId)) throw new Error('会话正在压缩并切回原账号');
          this.validateSessionConfig(msg.sessionId, msg.config, true);
          this.notePicked(msg.sessionId, msg.config);
          this.configs?.set(msg.sessionId, msg.config); // 没有进程时也要记下：刷新页面后据此还原
          const current = this.runners.get(msg.sessionId);
          current?.setConfig(msg.config);
          if (current?.engine === 'claude' && isV2(current)) this.dual?.refreshToolPermissions(current);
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
          if (!this.holdCompactPrompt(msg.sessionId, msg.id, msg.hold)) {
            this.runners.get(msg.sessionId)?.holdPrompt(msg.id, msg.hold, msg.manual === true);
          }
          break;
        case 'prompt.retime':
          this.requireId(msg.sessionId);
          if (typeof msg.id !== 'string' || !msg.id) throw new Error('请求 id 不合法');
          this.runners.get(msg.sessionId)?.retimePrompt(msg.id, msg.seconds);
          break;
        case 'delegate.stop':
          this.requireId(msg.sessionId);
          if (typeof msg.toolUseId !== 'string' || !msg.toolUseId) throw new Error('toolUseId 不合法');
          this.delegateJobs.get(msg.sessionId)?.stopByToolUse(msg.toolUseId);
          break;
        case 'delegate.send':
          this.requireId(msg.sessionId);
          this.requireSessionBinding(msg.sessionId);
          if (typeof msg.toolUseId !== 'string' || !msg.toolUseId) throw new Error('toolUseId 不合法');
          if (typeof msg.text !== 'string' || msg.text.trim() === '' || msg.text.length > DELEGATE_SEND_MAX) throw new Error('消息不合法');
          if (msg.mode !== undefined && msg.mode !== 'steer' && msg.mode !== 'queue') throw new Error('mode 不合法');
          if (this.activeHandoffs.has(msg.sessionId)) throw new Error('正在交接，请先取消交接再追加委派消息');
          this.delegateJobs.get(msg.sessionId)?.sendByToolUse(msg.toolUseId, msg.text, msg.mode);
          break;
        case 'retry.now':
          this.requireId(msg.sessionId);
          void this.retryNow(client, msg.sessionId);
          break;
        case 'delivery.resolve':
          this.requireId(msg.sessionId);
          this.requireMsgId(msg.messageId);
          if (msg.action !== 'resend' && msg.action !== 'discard') throw new Error('处置方式不合法');
          void this.resolveDelivery(msg.sessionId, msg.messageId, msg.action)
            .catch(e => this.safeSend(client, { t: 'error', message: e instanceof Error ? e.message : '处理未成功，请重试' }));
          break;
        case 'retry.compact':
          this.requireId(msg.sessionId);
          void this.retryCompact(client, msg.sessionId, msg.compact);
          break;
        case 'retry.cancel':
          this.requireId(msg.sessionId);
          this.retryCancel(msg.sessionId);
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
    const compact = this.compactPrompts.get(id);
    if (compact && !liveIds.has(compact.prompt.id)) {
      liveIds.add(compact.prompt.id);
      out.push({ ...compact.prompt });
    }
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

    let planChanged = false;
    if (this.plans) {
      const prev = this.lastPlanIds.get(id);
      const cur = new Set<string>();
      for (const p of items) {
        if (p.kind !== 'plan') continue;
        cur.add(p.id);
        if (!prev?.has(p.id) && !this.plans.get(id, p.id)) {
          this.plans.upsert(id, {
            promptId: p.id,
            ...(p.toolUseId ? { toolUseId: p.toolUseId } : {}),
            status: 'pending',
            at: this.now(),
          });
          planChanged = true;
        }
      }
      // 服务重启后首次 emit（prev === undefined）只做加入不判消失，避免误标重启残留项
      if (prev) {
        for (const oldId of prev) {
          if (cur.has(oldId)) continue;
          const rec = this.plans.get(id, oldId);
          if (rec && rec.status === 'pending') {
            this.plans.upsert(id, { ...rec, status: 'dropped', at: this.now() });
            planChanged = true;
          }
        }
      }
      this.lastPlanIds.set(id, cur);
    }

    // 有待回应的提问 / 计划审阅 → 橙点（需要处理）
    const dotChanged = this.dots.setAttention?.(id, items.length > 0) ?? false;
    if (dotChanged || planChanged) {
      const cwd = this.cwdOf.get(id) ?? this.runners.get(id)?.cwd;
      if (cwd) this.changed(cwd);
    }
  }

  /** 回应 AskUserQuestion / ExitPlanMode。向发起客户端回传结果（ok / stale） */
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
      case 'revise':
        if (typeof rp.feedback !== 'string') throw new Error('feedback 不合法');
        break;
      case 'intentCorrect':
        if (typeof rp.text !== 'string') throw new Error('text 不合法');
        break;
      case 'compactChoice':
        if (rp.choice !== 'check' && rp.choice !== 'direct' && rp.choice !== 'handoff') {
          throw new Error('choice 不合法');
        }
        break;
      case 'skip':
      case 'approve':
      case 'intentConfirm':
        break;
      default:
        throw new Error('回应类型不合法');
    }
    const reqId = msg.reqId !== undefined ? { reqId: msg.reqId } : {};
    const compactEntry = this.compactPrompts.get(msg.sessionId);
    if (compactEntry && compactEntry.prompt.id === msg.id) {
      if (msg.reply.kind !== 'compactChoice') {
        this.safeSend(client, { t: 'prompt.reply.result', sessionId: msg.sessionId, id: msg.id, ...reqId, ok: false, reason: 'stale' });
        return;
      }
      this.resolveCompactPrompt(msg.sessionId, msg.reply.choice);
      this.safeSend(client, { t: 'prompt.reply.result', sessionId: msg.sessionId, id: msg.id, ...reqId, ok: true });
      return;
    }
    // 在 runner.reply（会同步触发 emitPrompts）前先写计划结局，防止被 emitPrompts 快照 diff 误判为 dropped
    const planTarget = this.mergedPromptItems(msg.sessionId).find((p) => p.id === msg.id);
    if (planTarget?.kind === 'plan' && (msg.reply.kind === 'approve' || msg.reply.kind === 'revise')) {
      const status: PlanStatus = msg.reply.kind === 'approve' ? 'approved' : 'dropped';
      this.plans?.upsert(msg.sessionId, {
        promptId: planTarget.id,
        ...(planTarget.toolUseId ? { toolUseId: planTarget.toolUseId } : {}),
        status,
        at: this.now(),
      });
      const cwd = this.cwdOf.get(msg.sessionId) ?? this.runners.get(msg.sessionId)?.cwd;
      if (cwd) this.changed(cwd);
    }
    const persisted = this.promptStore?.read(msg.sessionId).prompts.find((p) => p.id === msg.id);
    const isStalePersisted = !!persisted && !!planTarget && 'stale' in planTarget && planTarget.stale === true;
    const ok = !isStalePersisted && this.runners.get(msg.sessionId)?.reply(msg.id, msg.reply) === true;
    if (ok) {
      if (msg.reply.kind === 'approve') {
        // 批准计划后会话已切到 auto：记下，刷新页面后据此还原
        const cur = this.configs?.get(msg.sessionId);
        if (cur) this.configs?.set(msg.sessionId, { ...cur, permissionMode: 'auto' });
      }
      this.restoreStaged(msg.sessionId);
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
    if (syncCwd) {
      this.completeStalePromptReply(client, msg, persisted, formatted, syncCwd);
    } else {
      void this.resolveAndCompleteStalePromptReply(client, msg, persisted, formatted);
    }
  }

  private async resolveAndCompleteStalePromptReply(
    client: Client,
    msg: Extract<ClientMsg, { t: 'prompt.reply' }>,
    persisted: PersistedPrompt,
    formatted: { text: string; switchToAuto: boolean },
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
    // 等待期间可能已被其它请求消费
    if (!this.promptStore?.read(msg.sessionId).prompts.some((p) => p.id === persisted.id)) {
      this.safeSend(client, { t: 'prompt.reply.result', sessionId: msg.sessionId, id: msg.id, ...reqId, ok: false, reason: 'stale' });
      return;
    }
    this.completeStalePromptReply(client, msg, persisted, formatted, cwd);
  }

  private completeStalePromptReply(
    client: Client,
    msg: Extract<ClientMsg, { t: 'prompt.reply' }>,
    persisted: PersistedPrompt,
    formatted: { text: string; switchToAuto: boolean },
    rawCwd: string,
  ): void {
    const id = msg.sessionId;
    const reqId = msg.reqId !== undefined ? { reqId: msg.reqId } : {};
    const cwd = normalizeDir(rawCwd);
    // 发起客户端自动订阅，保证收到续接回合事件与新的 prompts 列表
    let set = this.subs.get(id);
    if (!set) this.subs.set(id, (set = new Set()));
    set.add(client);

    const prevCfg = this.configs?.get(id) ?? this.runners.get(id)?.config ?? { model: 'sonnet', effort: 'medium' };
    const nextCfg: SessionConfig = formatted.switchToAuto
      ? { ...prevCfg, permissionMode: 'auto' }
      : prevCfg;
    const prevNotes = this.promptStore?.read(id).notes ?? [];
    if (formatted.switchToAuto) {
      this.configs?.set(id, nextCfg);
      // 通过 pendingNotes 在本轮 UserPromptSubmit hook 注入一次 PLAN_APPROVED_NOTE（按内容去重，避免重复注入）
      this.promptStore?.addNote(id, PLAN_APPROVED_NOTE);
      this.runners.get(id)?.addPendingNote(PLAN_APPROVED_NOTE);
    }
    this.stops?.clear(id);
    try {
      this.sendInternal(id, cwd, formatted.text, nextCfg, { isNew: false });
    } catch (e) {
      if (formatted.switchToAuto) {
        this.configs?.set(id, prevCfg);
        this.promptStore?.setNotes(id, prevNotes);
      }
      this.safeSend(client, { t: 'prompt.reply.result', sessionId: id, id: msg.id, ...reqId, ok: false, reason: 'stale' });
      this.safeSend(client, { t: 'error', message: e instanceof Error ? e.message : String(e) });
      return;
    }
    this.promptStore?.removePrompt(id, persisted.id);
    this.emitPrompts(id);
    this.dots.viewed(id);
    if (this.dots.getInflight(id)?.phase === 'waiting-user') {
      this.dots.clearInflight(id);
    }
    this.safeSend(client, { t: 'prompt.reply.result', sessionId: id, id: msg.id, ...reqId, ok: true });
  }

  private async subscribe(client: Client, id: string, omitImages = false): Promise<void> {
    const switched = beginSpan('session.switch');
    let set = this.subs.get(id);
    if (!set) this.subs.set(id, (set = new Set()));
    set.add(client);
    this.setOmitImages(client, id, omitImages);

    // 已查看：清除蓝点；置顶顺延 15 分钟
    this.pins?.touch(id);
    if (this.dots.viewed(id)) {
      const cwd = this.cwdOf.get(id) ?? (await this.sessions.findCwd(id));
      if (cwd) this.changed(cwd);
    }

    const r = this.runners.get(id);
    const status = r ? r.status : 'idle';
    this.safeSend(client, { t: 'status', sessionId: id, status });
    // 模式快照：t:'mode' 只推一次，重连 / 刷新 / 重新打开时靠这条恢复输入框模式标签
    const mode = r && 'autoTurn' in r && r.autoTurn ? 'auto' : (this.configs?.get(id)?.permissionMode ?? r?.config?.permissionMode);
    if (mode) this.safeSend(client, { t: 'mode', sessionId: id, permissionMode: mode });
    const waiting = this.waitingOf.get(id) ?? r?.waitingDetail?.() ?? null;
    if (waiting) this.safeSend(client, { t: 'waiting', sessionId: id, waiting });
    // 停止记录快照（紧跟 status；没有记录发 null）
    this.safeSend(client, { t: 'stop', sessionId: id, info: this.stops?.get(id) ?? null });
    this.safeSend(client, { t: 'handoff', sessionId: id, info: this.activeHandoffs.get(id)?.info ??
      (this.lostHandoffs.has(id) ? { state: 'failed', error: '服务重启，交接已中断，请重新发起' } : null) });
    if (r) {
      const snap = r.snapshot();
      if (snap.events.length > 0) {
        const names = new EventNameIndex();
        const events = snap.events.map((e) => {
          names.observe(e);
          return stripEventImages(e, names, omitImages);
        });
        this.safeSend(client, { t: 'replay', sessionId: id, events, status: snap.status });
      }
    }
    // 排队消息快照（紧跟 replay；没有排队也发空数组，前端据此清掉旧状态）
    this.safeSend(client, { t: 'queue', sessionId: id, compression: this.compression.snapshot(id), items: this.mergedQueueItems(id) });
    // 待回应请求快照（同上，空数组也发；含服务重启后从磁盘恢复的 stale 请求）
    this.safeSend(client, { t: 'prompts', sessionId: id, items: this.mergedPromptItems(id) });
    // 委派任务快照（同上，空数组也发；有落盘记录时一并恢复展示）
    this.safeSend(client, { t: 'delegates', sessionId: id, jobs: this.peekJobs(id)?.list() ?? [] });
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
    const dual = this.dualFor(id);
    if (dual) {
      // 有停止记录时由它给出重新发送和放弃的选择。
      if (dual.queue.blocked(id) && !this.stops?.get(id)?.undelivered) {
        this.safeSend(client, { t: 'error', message: '上次投递尚未确认，队列已保留，不会自动重发' });
      }
      return;
    }
    // 其他引擎保留原有的订阅后恢复行为。
    if (
      !this.shuttingDown &&
      !this.isHolding(id) &&
      !this.pendingResume.has(id) &&
      !this.compactFlows.has(id) &&
      !this.compactPrompts.has(id) &&
      (!r || r.status === 'idle') &&
      this.hasUndeliveredPersistedQueue(id)
    ) {
      void this.deliverRecoveredQueue(id);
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

  private notifyTurnEnd(id: string, runner: MainEngine, info?: TurnEndInfo): void {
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

  /** 只撤回指定消息或中断正在执行该消息的回合。 */
  async cancelScheduledMessage(sessionId: string, msgId: string): Promise<void> {
    const runner = this.runners.get(sessionId);
    if (runner?.queueItems().some((item) => item.id === msgId)) {
      if ((await runner.cancelQueued(msgId)).ok) return;
    } else if (!this.dualFor(sessionId)?.queue.owns(sessionId, msgId) &&
        this.queueStore?.read(sessionId).some((item) => item.id === msgId && item.state !== 'started')) {
      this.queueStore.remove(sessionId, msgId);
      this.emitQueue(sessionId);
      return;
    }
    if (runner?.status !== 'running' && runner?.status !== 'starting') return;
    const latest = runner.snapshot().events.slice().reverse().find((event) => (event as { type?: string } | null)?.type === 'cosyee_user');
    if ((latest as { id?: string } | undefined)?.id === msgId) {
      abortSessionSecretWaiters(sessionId);
      runner.interrupt();
    }
  }

  /**
   * 绑定旧 Claude 会话的定时任务（新引擎）：在原会话里排一条无人值守消息。
   * 返回 unavailable 时确定没有投递。sent 时已交给会话（落库暂存或排队），release 归还账号占用。
   * 不新建、不改绑、不顺带绑定账号，沿用会话已保存的设置。
   */
  async deliverScheduledTurn(p: { sessionId: string; runId: string; text: string; accountId?: string; signal: AbortSignal }):
      Promise<{ state: 'sent'; accountId?: string; release(): void }
        | { state: 'unavailable'; cause: 'not-found' | 'account' | 'handoff' | 'switching' | 'unsettled' }> {
    const id = p.sessionId;
    this.requireMsgId(p.runId);
    const dual = isSafeId(id) ? this.dualFor(id) : undefined;
    if (!dual || this.engineIdOf(id) !== 'claude' || this.purging.has(id)) return { state: 'unavailable', cause: 'not-found' };
    const cwd = this.cwdOf.get(id) ?? (await this.sessions.findCwd(id));
    p.signal.throwIfAborted();
    if (!cwd || this.engineIdOf(id) !== 'claude') return { state: 'unavailable', cause: 'not-found' };
    if (this.activeHandoffs.has(id)) return { state: 'unavailable', cause: 'handoff' };
    if (this.activeAccountSwitches.has(id) || this.isQuotaCompactActive(id) || this.isHolding(id) || this.isDraining(id)) {
      return { state: 'unavailable', cause: 'switching' };
    }
    if (dual.queue.unsettled(id)) return { state: 'unavailable', cause: 'unsettled' };
    if (this.missingClaudeBinding(id)) return { state: 'unavailable', cause: 'account' };
    const use = this.acquireAgentAccount('claude', p.accountId, id);
    if (use === null) return { state: 'unavailable', cause: 'account' };
    try {
      const config = this.sessionConfigOf(id) ?? this.sessionDefaults() ?? { model: 'sonnet', effort: 'medium' };
      this.sendInternal(id, cwd, p.text, config, { msgId: p.runId, mode: 'later', source: 'system', auto: true, preserveBinding: true });
    } catch (error) {
      use?.release();
      throw error;
    }
    return { state: 'sent', accountId: use?.accountId, release: () => use?.release() };
  }

  /** 定时任务消息还在宿主手里：暂扣在旧队列文件，或正在交给引擎 */
  scheduledTurnHeld(sessionId: string, msgId: string): boolean {
    if (!isSafeId(sessionId)) return false;
    return !!this.queueStore?.read(sessionId).some(m => m.id === msgId && m.state !== 'started') ||
      !!this.dualFor(sessionId)?.queue.owns(sessionId, msgId);
  }

  /** 查交接说明有没有写进信箱、投递结果如何。没写进去返回 undefined */
  setHandoffMail(fn: (msgId: string) => HandoffMail): void {
    this.handoffMail = fn;
  }

  /** 注入会话间消息发送入口（session_send 工具） */
  setSessionSender(fn: ((fromId: string, args: Record<string, unknown>) => Promise<SessionSendResult>) | null): void {
    this.sessionSender = fn && (async (id, args) => {
      const active = this.activeHandoffs.get(id);
      // 发往已有会话或整理轮开始前的跨机消息，不是交接。
      if (!active || (typeof args.session_id === 'string' && args.session_id.trim()) ||
          (!active.writer && typeof args.machine === 'string' && args.machine.trim())) return fn(id, args);
      const pending = active.pending;
      if (!active.writer) return { ok: false, error: '尚未开始整理交接说明' };
      if (active.sending || !pending) return { ok: false, error: '交接说明已发送或正在发送，请勿重复新建会话' };
      active.sending = true;
      let result: SessionSendResult | undefined;
      try {
        result = await fn(id, args);
        if (result.ok) {
          active.msgId = result.msgId;
          // 跨机没有本地投递回调，以持久化入箱为准，失败仍走信箱通知。
          if (result.remoteHandoff) this.handoffDelivery(id, result.msgId, result.sessionId);
        }
        return result;
      } finally {
        active.sending = false;
        // session_send 先取走设置再写信箱，写失败后本轮仍可重试。
        if (!result?.ok && this.activeHandoffs.get(id) === active) {
          active.pending = pending;
          active.msgId = active.toId = undefined;
          this.saveHandoff(id, active, 'writing');
          if (active.writerEnded) this.failHandoff(id, active, '交接说明发送失败');
        }
      }
    });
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
   * 会话间消息投递（session_send 的接收侧）：返回 'ok' 表示已写入 stdin / 已开始执行 / 已写入 queueStore 排队；
   * 'not_found' 表示目标会话不存在且没指定 cwd（永久失败）；'bad_cwd' 表示要新建但目录不可用。
   * createCwd 有值 = 目标不存在时按普通会话新建（不进 peerSessions / peers），新会话 id 由调用方先用 session_id 决定。
   * 其余异常（如写 stdin 失败）原样抛出，由信箱保留重试。同一 msgId 重复调用不产生重复轮次。
   */
  async deliverSessionMessage(p: {
    toId: string;
    text: string;
    msgId: string;
    mode: 'next' | 'later';
    source?: 'peer' | 'system';
    /** 新建会话的目录；目标已存在时忽略 */
    createCwd?: string;
    /** 交接任务：新建会话时绑定到该账号并用指定模型 / 思考程度（校验不过退回服务端默认配置） */
    handoff?: HandoffChoice;
    notesBundle?: NoteFile[];
    /** 定时任务预检时的目标与原绑定。目录查询后必须仍然一致。 */
    strictAccount?: ScheduledAccount;
    /** 交接的原会话 id：新建且带 handoff 时记为新会话的来源 */
    handoffFrom?: string;
    /** 普通本机新建的发送方会话 id */
    sendFrom?: string;
    /** 持久化定时任务使用 auto，并在查找目录期间响应取消。 */
    permissionMode?: 'auto';
    signal?: AbortSignal;
  }): Promise<'ok' | 'not_found' | 'bad_cwd'> {
    this.requireId(p.toId);
    this.requireMsgId(p.msgId);
    if (this.deliveredSessionMsgs.has(p.msgId)) return 'ok';
    const queued =
      this.queueStore?.read(p.toId).some((m) => m.id === p.msgId) ||
      this.runners.get(p.toId)?.queueItems().some((q) => q.id === p.msgId);
    // 上次已经落库但没来得及告诉原会话就断电：不再发送，只补做后面的登记。
    const queue = this.dualFor(p.toId)?.queue;
    const owned = queued || !!queue && (queue.owns(p.toId, p.msgId) ||
      queue.store.intents('send', p.toId).some(item => item.id === p.msgId));
    if (owned && !(p.createCwd && p.handoff && p.handoffFrom)) {
      this.deliveredSessionMsgs.add(p.msgId);
      return 'ok';
    }
    let cwd = this.cwdOf.get(p.toId) ?? (await this.sessions.findCwd(p.toId));
    p.signal?.throwIfAborted();
    const creating = (owned || !cwd) && typeof p.createCwd === 'string' && p.createCwd.trim() !== '';
    if (!cwd && !creating) {
      if (p.handoff && p.handoffFrom) this.handoffDelivery(p.handoffFrom, p.msgId, p.toId, '新会话缺少工作目录');
      return 'not_found';
    }
    if (creating) {
      const target = normalizeDir(p.createCwd!);
      if (!isExistingDir(target)) {
        if (p.handoff && p.handoffFrom) this.handoffDelivery(p.handoffFrom, p.msgId, p.toId, '新会话工作目录不可用');
        return 'bad_cwd';
      }
      cwd = target;
    }
    let config =
      (creating ? null : (this.configs?.get(p.toId) ?? null)) ?? this.sessionDefaults() ?? { model: 'sonnet', effort: 'medium' };
    if (p.strictAccount) {
      const expected = p.strictAccount;
      const current = this.acquireAgentAccount('claude', expected.accountId, p.toId);
      if (!current) throw new HttpError(409, ACCOUNT_UNAVAILABLE);
      try {
        if (current.bound !== expected.bound || current.generation !== expected.generation ||
            !p.handoff || p.handoff.account !== expected.accountId || (p.handoff.engine && p.handoff.engine !== 'claude')) {
          throw new HttpError(409, ACCOUNT_UNAVAILABLE);
        }
        if (creating) config = this.applyHandoffTarget(p.toId, p.handoff, config, true);
        else if (!current.bound) this.accounts!.bind(p.toId, current.accountId);
        if (this.resolveClaudeAccount(p.toId)?.id !== current.accountId) throw new HttpError(409, ACCOUNT_UNAVAILABLE);
      } catch {
        throw new HttpError(409, ACCOUNT_UNAVAILABLE);
      } finally {
        current.release();
      }
    } else if (creating && p.handoff) {
      const engine = p.handoff.engine ?? (p.handoffFrom ? this.engineIdOf(p.handoffFrom) : 'claude');
      if (engine === 'claude') config = this.applyHandoffTarget(p.toId, p.handoff, config, !!this.useAccount || !!p.handoffFrom);
      else {
        if (this.hasModelLoader(engine)) await this.validateEngineModels(engine, [p.handoff]);
        if (this.engineLoggedIn && !this.engineLoggedIn(engine, p.handoff.account)) throw new HttpError(409, ACCOUNT_UNAVAILABLE);
        const fallback: Effort = engine === 'codex' ? 'default' : defaultMainEffort(engine);
        const effort: Effort = engine === 'pi'
          ? pickPiEffort(
            this.engineModelMeta(engine, p.handoff.account, p.handoff.model),
            isSafeEffortValue(p.handoff.effort) ? p.handoff.effort : undefined,
          )
          : isAcpEngine(engine) ? this.acpEffort(engine, p.handoff.account, p.handoff.model, p.handoff.effort)
            : (p.handoff.effort && effortAllowedForEngine(engine, p.handoff.effort) ? p.handoff.effort : fallback);
        config = { engine, model: p.handoff.model, effort };
        this.validateSessionConfig(p.toId, config, true, p.handoff.account);
      }
    }
    if (p.permissionMode) config = { ...config, permissionMode: p.permissionMode };
    if (owned) {
      this.configs?.set(p.toId, config);
      this.cwdOf.set(p.toId, cwd!);
    } else if (creating && (p.handoff || p.notesBundle)) {
      const copied = this.copyNotes(p.handoff ? p.handoffFrom : p.notesBundle, p.toId, cwd!);
      this.queueInitNote(p.toId, copied ? HANDOFF_NOTES_COPIED_NOTE : HANDOFF_DECISIONS_NOTE);
      // 整理指令在目标目录确定前发出；晚到的复制失败不能让新会话丢掉约束。
      if (!copied && p.handoffFrom) {
        const fallback = this.handoffNotesText(p.handoffFrom);
        if (fallback) this.queueInitNote(p.toId, fallback);
      }
    }
    if (!owned) this.sendInternal(p.toId, cwd!, p.text, config, {
      isNew: creating,
      msgId: p.msgId,
      mode: p.mode,
      source: p.source ?? 'peer',
    });
    this.deliveredSessionMsgs.add(p.msgId);
    if (creating) {
      if (p.handoff && !owned && this.autoTitle) {
        try { this.autoTitle.first(p.toId, cwd!, titleSeedText(p.text, true)); }
        catch { console.warn('[title] handoff capture failed', p.toId); }
      }
      const from = p.handoff ? p.handoffFrom : p.sendFrom;
      if (from && isSafeId(from) && from !== p.toId) {
        if (p.handoff) this.plans?.setHandoffOrigin?.(p.toId, from);
        else this.plans?.setSendOrigin?.(p.toId, from);
        this.inheritStageSession(from, p.toId, cwd!, true);
        if (p.handoff) this.handoffDelivery(from, p.msgId, p.toId);
      }
      try {
        this.onSessionCreated?.(p.toId, cwd!);
      } catch { /* 通知失败不影响投递 */ }
      // 启动恢复已经开始时，账号可能刚刚才补上，暂存的首条消息再发一次。
      if (owned && this.recoveryStarted) this.restoreStaged(p.toId);
    }
    return 'ok';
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
    this.accounts!.bind(newId, target.account);
    this.configs?.set(newId, base);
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

  private copyNotes(source: string | NoteFile[] | undefined, id: string, cwd: string): boolean {
    const notes = this.decisionStore?.notes;
    if (!notes || !source) return false;
    try {
      const copied = typeof source === 'string' ? notes.copyTo(source, id, cwd) : notes.importBundle(id, source, cwd);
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

  /** 跨机只消费正在整理的交接，不把本机账号设置发往对端。 */
  takeRemoteHandoff(id: string, sent?: { msgId: string; toId: string }) {
    if (!this.activeHandoffs.get(id)?.sending || !this.takePendingHandoff(id, sent)) return;
    const fallback = this.handoffNotesText(id);
    try {
      return { files: this.decisionStore?.notes.exportBundle(id) ?? [], fallback };
    } catch (error) {
      console.warn('[notes] 导出纪要失败', id, error);
      return { files: [], fallback };
    }
  }

  /** 一次性消费本次交接的目标。长时间整理不会让设置失效。 */
  takePendingHandoff(id: string, sent?: { msgId: string; toId: string }): HandoffChoice | null {
    const active = this.activeHandoffs.get(id);
    if (!active?.pending) return null;
    const target = active.pending;
    if (sent) {
      // 先记下信的编号再写信箱，断电后凭它查有没有写进去。
      this.saveHandoff(id, { ...active, ...sent }, 'sending');
      Object.assign(active, sent);
    }
    active.pending = undefined;
    return target;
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

  private isPeerSession(id: string): boolean {
    return this.peerSessions.has(id) || Boolean(this.peers?.get?.(id));
  }

  private notifyPeerTurnEnd(id: string, info?: TurnEndInfo): void {
    if (!this.peerTurnListener || !this.isPeerSession(id)) return;
    if (this.shuttingDown || this.isDraining(id) || this.isHolding(id)) return;
    try {
      this.peerTurnListener(id, { kind: 'end', info });
    } catch { /* 回调出错不影响收尾 */ }
  }

  /** B 侧执行器入口：启动或排队一轮跨机会话任务 */
  startPeerTurn(params: PeerTurnStartParams): void {
    this.requireId(params.sessionId);
    if (typeof params.cwd !== 'string' || !params.cwd) throw new Error('cwd 不能为空');
    if (typeof params.text !== 'string' || params.text.trim() === '') throw new Error('消息不能为空');
    this.validateSessionConfig(params.sessionId, params.config, !!params.isNew);
    this.requireMsgId(params.msgId);
    const id = params.sessionId;
    this.requireSessionBinding(id);
    const cwd = normalizeDir(params.cwd);
    this.peerSessions.add(id);
    if (!this.isQuotaCompactActive(id)) this.stops?.clear(id);
    const peerChanged = this.peers?.set(id, params.peer) ?? false;
    this.sendInternal(id, cwd, params.text, params.config, {
      isNew: params.isNew,
      msgId: params.msgId,
      mode: 'later',
      source: 'peer',
    });
    if (peerChanged) this.changed(cwd);
  }

  /** B 侧执行器入口：取消排队中或正在执行的跨机任务轮 */
  async cancelPeerTurn(sessionId: string, msgId: string): Promise<'cancelled_queued' | 'interrupted' | 'noop'> {
    const accepted = cancelRequest?.();
    const flow = this.compactFlows.get(sessionId);
    if (flow) {
      const idx = flow.held.findIndex((h) => h.id === msgId);
      if (idx >= 0) {
        flow.held.splice(idx, 1);
        this.queueStore?.remove(sessionId, msgId);
        this.emitQueue(sessionId);
        return 'cancelled_queued';
      }
    }
    const r = this.runners.get(sessionId);
    if (r?.alive && r.queueItems().some((q) => q.id === msgId)) {
      try {
        const res = await r.cancelQueued(msgId);
        if (res.ok) return 'cancelled_queued';
      } catch { /* ignore */ }
    }
    const persisted = !this.dualFor(sessionId)?.queue.owns(sessionId, msgId) &&
      this.queueStore?.read(sessionId).find((m) => m.id === msgId && m.state !== 'started');
    if (persisted) {
      this.queueStore?.remove(sessionId, msgId);
      this.emitQueue(sessionId);
      return 'cancelled_queued';
    }
    if (r?.alive) {
      try {
        const res = await r.cancelQueued(msgId);
        if (res.ok) return 'cancelled_queued';
      } catch { /* ignore */ }
      if (r.status === 'running' || r.status === 'starting') {
        abortSessionSecretWaiters(sessionId);
        r.interrupt(accepted);
        return 'interrupted';
      }
    }
    return 'noop';
  }

  /** B 侧启动扫描入口：主动补投重启残留的持久化排队消息 */
  async deliverPeerQueue(sessionId: string): Promise<void> {
    await this.deliverRecoveredQueue(sessionId);
  }

  /** B 侧启动扫描入口：会话是否正在运行、压缩流水线中或处于重启自动续跑计划中 */
  isSessionActiveOrPendingResume(sessionId: string): boolean {
    if (this.pendingResume.has(sessionId) || this.resumingSession.has(sessionId) || this.compactFlows.has(sessionId) || this.isQuotaCompactActive(sessionId)) {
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
    if (!messageId || (!client && !this.unstarted.has(id)) || this.isDraining(id)) return;
    if (this.queueStore?.read(id).some(m => m.id === messageId)) return;
    // 只看这条消息：会话里另有投递不明的消息时，本条仍可能确定没有接收。
    if (this.dualFor(id) && this.dual!.queue.owns(id, messageId)) return;
    this.revertDraft(id, messageId);
    if (!client) return; // 发送者已断线，只还原会话状态
    this.sendOrigins.delete(key);
    this.safeSend(client, { t: 'send.rejected', sessionId: id, id: messageId,
      ...(this.profiles.isBound(id) ? {} : { retryNew: true }) });
  }

  /** 消息确定没发出去：退回原文，再说明原因。退回会清掉停止记录，所以必须在前。 */
  private failSend(id: string, messageId: string | undefined, error: unknown): void {
    this.rejectSend(id, messageId);
    if (!this.explainSend(id, error)) this.emit(id, { t: 'error', message: error instanceof Error ? error.message : String(error) });
  }

  /** 账号缺配置时写成停止提示，界面给出跳转。返回 false 表示不是这类错误，由调用方照常报错。 */
  private explainSend(id: string, error: unknown, client?: Client): boolean {
    const setup = setupIssueOf(error);
    const account = error instanceof EngineUnavailableError || (error instanceof HttpError && error.message === ACCOUNT_UNAVAILABLE);
    if (!setup && !account) return false;
    // 绑定检查早于自动订阅，发送者可能还收不到这个会话的消息。
    if (client) this.subs.set(id, (this.subs.get(id) ?? new Set()).add(client));
    const message = (error as Error).message;
    if (setup) return this.stopForSetup(id, message, setup);
    if (!this.dual || !this.stops) return false;
    // 宿主只知道账号不能用；问引擎的统一检查，才分得清没登录还是停用。
    void this.accountIssue(id).then(found => {
      if (this.shuttingDown || (found && this.stopForSetup(id, found.message, found.setup))) return;
      this.emit(id, { t: 'error', message });
    });
    return true;
  }

  private async accountIssue(id: string): Promise<{ message: string; setup: SetupIssue } | undefined> {
    try {
      const type = this.engineIdOf(id);
      const accountId = type === 'claude' ? this.accounts?.boundAccount?.(id) : this.knownBinding(id)?.accountId;
      await this.dual!.local.registry.checkAccount(type, accountId ?? undefined);
    } catch (e) {
      const setup = setupIssueOf(e);
      if (setup) return { message: (e as Error).message, setup };
    }
  }

  private stopForSetup(id: string, reason: string, setup: SetupIssue): boolean {
    if (!this.stops || this.quotaCompacts.has(id)) return false;
    this.onRunnerStopped(id, { kind: 'fatal', reason, setup: { ...setup, type: setup.type || this.engineIdOf(id) } });
    return true;
  }

  /**
   * 新会话还没有任何消息被接收，在途的又全部失败：还原成草稿，下次仍按新会话发送。
   * 账号绑定、模型和强度保留；这次建的引擎实例、原生编号和运行时记录都作废。
   */
  private revertDraft(id: string, messageId: string): void {
    const waiting = this.unstarted.get(id);
    if (!waiting?.delete(messageId) || waiting.size) return;
    this.unstarted.delete(id);
    // 回合可能已落库、但 Manager 还没收到回执，不能拆掉已有绑定。
    try {
      if (this.dual?.hasAnyTurn(id)) return;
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
    const binding = this.engines?.has(id) ? this.knownBinding(id) : undefined;
    if (binding?.nativeId) this.engines!.set(id, { engine: binding.engine, accountId: binding.accountId });
    this.drafts.add(id);
    this.revertedDrafts.add(id);
    this.profiles.unbind(id);
    this.stops?.clear(id);
    this.dual?.discard(id);
    const cwd = this.cwdOf.get(id);
    if (cwd) this.changed(cwd);
  }

  private send(client: Client, msg: Extract<ClientMsg, { t: 'send' }>): void {
    this.requireId(msg.sessionId);
    if (isSessionUuid(msg.id)) {
      const key = msg.sessionId + '\0' + msg.id;
      // 同一编号重复提交时保留原记录：前一次可能已被接收。
      if (!this.sendOrigins.has(key)) this.sendOrigins.set(key, client);
      if (this.sendOrigins.size > 500) this.sendOrigins.delete(this.sendOrigins.keys().next().value!);
    }
    this.checkNotPurging(msg.sessionId);
    if (typeof msg.cwd !== 'string' || !msg.cwd) throw new Error('cwd 不能为空');
    if (typeof msg.text !== 'string' || msg.text.trim() === '') throw new Error('消息不能为空');
    this.validateSessionConfig(msg.sessionId, msg.config, !!msg.isNew, msg.account);
    if (msg.id !== undefined) this.requireMsgId(msg.id); // 没带 id 的旧客户端：runner 自己生成
    const id = msg.sessionId;
    const cwd = normalizeDir(msg.cwd);
    this.requireSessionBinding(id);
    const config = msg.isNew ? this.newSessionConfig(id, msg) : msg.config;

    // 发送者自动订阅，保证收到本轮事件
    let set = this.subs.get(id);
    if (!set) this.subs.set(id, (set = new Set()));
    set.add(client);

    // 用户手动发送消息：清除之前的错误停止记录。未决投递要等用户选完才能清，否则选项会消失。
    if (!this.isQuotaCompactActive(id) && !this.undelivered(id)) this.stops?.clear(id);
    if (msg.id && Array.isArray(msg.replyTo) && msg.replyTo.length > 0) {
      const clean = sanitizeReplySources(msg.replyTo);
      if (clean.length > 0) this.replies?.record(id, msg.id, clean);
    }
    const peerChanged = msg.peer ? this.peers?.set(id, msg.peer) : false;
    if (this.dualFor(id)) this.foreground.begin(id);
    const messageId = msg.id ?? (client.trustedUserInput && this.capabilities ? randomUUID() : undefined);
    try {
      if (messageId && this.capabilities) {
        if (!client.trustedUserInput || msg.peer || msg.replyTo?.length || !/[@/]/.test(msg.text)) {
          // An id supplied by a peer or a non-local transport never proves user intent.
          this.capabilities.ingress.revoke(id,messageId);
        } else if (this.engineIdOf(id) === 'pi' || this.dualFor(id)) {
          this.capabilities.accept(id,messageId,msg.text,{
            session:id, engine:this.engineIdOf(id), account:this.sessionAccount(id)?.id ?? DEFAULT_ID,
            project:path.resolve(cwd), environment:'local',
          });
        }
      }
      this.sendInternal(id, cwd, msg.text, config, { isNew: !!msg.isNew, msgId: messageId, mode: msg.mode });
    } catch (e) {
      if (messageId) this.capabilities?.ingress.revoke(id,messageId);
      this.foreground.end(id);
      throw e;
    }
    if (peerChanged) this.changed(cwd);
    this.dots.viewed(id);
  }

  /**
   * 新会话首条消息：算出实际会用的账号（绑定优先，否则新会话默认账号）并把配置对齐到它，
   * 再指定该账号为新会话默认账号并记下模型选择。返回对齐后的配置（后续 sendToRunner 再对齐一次不会重复广播）。
   * 记录失败不影响发送。
   */
  private newSessionConfig(id: string, msg: Pick<Extract<ClientMsg, { t: 'send' }>, 'account' | 'config'>) {
    if (this.engineIdOf(id) !== 'claude') return msg.config;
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
      this.accounts.bind(id, msg.account);
    }
    // 新会话首条消息：账号解析、模型对齐之后，把实际用的账号 / 模型记为新会话默认（不管有没有显式带 account）
    return this.noteNewSessionStart(id, msg.config);
  }

  private noteNewSessionStart(id: string, config: SessionConfig): SessionConfig {
    const accounts = this.accounts;
    if (!accounts) return config;
    const aligned = this.alignedForSend(id, config);
    try {
      const account = accounts.resolve(id).id;
      try {
        accounts.setDefaultAccount?.(account);
      } catch { /* 账号不可用（理论上 resolve 已排除）：不改默认 */ }
      this.onNewSessionStart?.(account, aligned);
    } catch (e) {
      console.warn('[manager] 记录新会话默认账号 / 模型失败:', e instanceof Error ? e.message : e);
    }
    return aligned;
  }

  /**
   * 内部发送入口（用户 send 与自动/手动重试共用）：不清除 stops、不修改订阅关系。
   * 压缩流水线进行中或满足发送前压缩条件时，用户消息由宿主暂存，等压缩（及按需重建）完成后再投递。
   */
  private sendInternal(
    id: string,
    cwd: string,
    text: string,
    config: SessionConfig,
    opts: { isNew?: boolean; msgId?: string; mode?: QueueMode; origin?: CosyeeUserEvent['origin']; source?: CosyeeUserEvent['source']; skipCompactCheck?: boolean; afterQuotaCompact?: boolean; handoff?: ActiveHandoff; auto?: boolean; preserveBinding?: boolean } = {},
  ): void {
    this.checkNotPurging(id);
    this.engineIdOf(id);
    const quota = this.isQuotaCompactActive(id);
    if (!opts.origin && !opts.source) this.clearLostHandoff(id);
    const handoff = !opts.origin && !opts.handoff && this.activeHandoffs.get(id);
    if (handoff && !this.queueStore) throw new Error('会话正在交接，暂时无法排队');
    if (!opts.handoff && (handoff || quota || (!opts.origin && this.isHolding(id)))) {
      const heldId = opts.msgId || randomUUID();
      const mode: QueueMode = opts.mode === 'later' ? 'later' : 'next';
      const at = this.now();
      if (opts.isNew && !this.profiles.isBound(id)) this.drafts.add(id);
      this.queueStore?.upsert(id, {
        id: heldId,
        text,
        mode,
        createdAt: at,
        state: 'held',
        heldReason: quota && !handoff ? 'compact' : 'restart',
        ...(opts.source ? { source: opts.source } : {}),
        ...(opts.auto ? { auto: true as const } : {}),
      });
      if (handoff) {
        handoff.deferred = true;
        handoff.heldIds.add(heldId);
      } else if (!quota) {
        this.notePicked(id, config);
        this.configs?.set(id, config);
        this.cwdOf.set(id, cwd);
      }
      this.emitQueue(id);
      return;
    }
    if (this.dualFor(id)) {
      if (!opts.handoff) this.restoreStaged(id);
      // 压缩和期间的暂存都由引擎宿主负责。
      if (!opts.origin) this.compression.dismiss(id);
      if (/^\/compact(?:\s|$)/.test(text.trim())) opts = { ...opts, origin: 'compact-request' };
    } else if (!opts.origin && !opts.skipCompactCheck) {
      this.compression.dismiss(id);
      const compactPrompt = this.compactPrompts.get(id);
      if (compactPrompt) {
        const heldId = opts.msgId || randomUUID();
        const mode: QueueMode = opts.mode ?? 'later';
        const at = this.now();
        const entry: HeldMessage = { id: heldId, text, cwd, config, mode, at, ...(opts.source ? { source: opts.source } : {}) };
        const existingIdx = compactPrompt.held.findIndex((h) => h.id === heldId);
        if (existingIdx >= 0) compactPrompt.held[existingIdx] = entry;
        else compactPrompt.held.push(entry);
        this.queueStore?.upsert(id, {
          id: heldId,
          text,
          mode,
          createdAt: at,
          state: 'held',
          heldReason: 'compact',
          ...(opts.source ? { source: opts.source } : {}),
        });
        this.emitQueue(id);
        this.configs?.set(id, config);
        this.cwdOf.set(id, cwd);
        return;
      }
      const active = this.compactFlows.get(id);
      if (active) {
        const heldId = opts.msgId || randomUUID();
        const mode: QueueMode = opts.mode ?? 'later';
        const at = this.now();
        const entry: HeldMessage = { id: heldId, text, cwd, config, mode, at, ...(opts.source ? { source: opts.source } : {}) };
        const existingIdx = active.held.findIndex((h) => h.id === heldId);
        if (existingIdx >= 0) active.held[existingIdx] = entry;
        else active.held.push(entry);
        this.queueStore?.upsert(id, {
          id: heldId,
          text,
          mode,
          createdAt: at,
          state: 'held',
          heldReason: 'compact',
          ...(opts.source ? { source: opts.source } : {}),
        });
        this.emitQueue(id);
        this.configs?.set(id, config);
        this.cwdOf.set(id, cwd);
        return;
      }
      const manualMatch = /^\/compact(?:\s+([\s\S]*))?$/.exec(text.trim());
      if (manualMatch) {
        const userFocus = cleanCompactFocus(manualMatch[1] ?? '');
        const existing = this.runners.get(id);
        if (!existing || existing.status === 'idle') {
          this.startCompactCheck(id, cwd, config, { origin: 'manual', held: [], userFocus, isNew: opts.isNew });
          return;
        }
        // 会话在跑时先排队，当前轮结束后出队再走「清单轮 → 压缩轮」
        const msgId = opts.msgId || randomUUID();
        const mode: QueueMode = opts.mode ?? 'later';
        const at = this.now();
        const prev = this.pendingManualCompacts.get(id);
        if (prev) this.queueStore?.remove(id, prev.id);
        this.pendingManualCompacts.set(id, { id: msgId, text, userFocus, cwd, config, mode, at });
        this.compression.show(id, 'manual', 'waiting');
        this.queueStore?.upsert(id, {
          id: msgId,
          text,
          mode,
          createdAt: at,
          state: 'held',
          heldReason: 'compact',
          ...(opts.source ? { source: opts.source } : {}),
        });
        this.configs?.set(id, config);
        this.cwdOf.set(id, cwd);
        this.emitQueue(id);
        existing.settleWaiting?.();
        return;
      }
      if (!text.trimStart().startsWith('/')) {
        const existing = this.runners.get(id);
        if (!existing || existing.status === 'idle') {
          const resetPending = existing?.resetPending === true;
          const advisor = this.advisors.get(id);
          if (advisor?.shouldPreCompact(resetPending)) {
            const heldId = opts.msgId || randomUUID();
            const mode: QueueMode = opts.mode ?? 'later';
            const at = this.now();
            const heldMsg: HeldMessage = { id: heldId, text, cwd, config, mode, at, ...(opts.source ? { source: opts.source } : {}) };
            this.queueStore?.upsert(id, {
              id: heldId,
              text,
              mode,
              createdAt: at,
              state: 'held',
              heldReason: 'compact',
              ...(opts.source ? { source: opts.source } : {}),
            });
            this.configs?.set(id, config);
            this.cwdOf.set(id, cwd);
            if (advisor.cacheExpired) {
              this.openCompactPrompt(id, cwd, config, heldMsg, advisor, opts.isNew);
              this.emitQueue(id);
              return;
            }
            // resetPending 且缓存未过期：直接走「清单轮 → 压缩轮」
            this.startCompactCheck(id, cwd, config, { origin: 'presend', held: [heldMsg], isNew: opts.isNew });
            return;
          }
        }
      }
    }
    this.sendToRunner(id, cwd, text, config, opts);
  }

  /** 直接写入 runner 的发送路径（发出 cosyee_user 事件、维护草稿与账号绑定） */
  private sendToRunner(
    id: string,
    cwd: string,
    text: string,
    config: SessionConfig,
    opts: { isNew?: boolean; msgId?: string; mode?: QueueMode; origin?: CosyeeUserEvent['origin']; source?: CosyeeUserEvent['source']; afterQuotaCompact?: boolean; preserveBinding?: boolean; handoff?: ActiveHandoff; legacy?: QueuedMessage; auto?: boolean } = {},
  ): void {
    const epoch = this.shutdownEpoch;
    if (this.shuttingDown && this.dualFor(id)) return;
    this.checkNotPurging(id);
    if (opts.handoff && this.activeHandoffs.get(id) !== opts.handoff) return;
    this.requireSessionBinding(id);
    if (!opts.handoff && this.isQuotaCompactActive(id) && opts.origin !== 'compact-presend') {
      if (opts.legacy) return;
      this.sendInternal(id, cwd, text, config, opts);
      return;
    }
    if (proxyPending()) {
      const done = this.trackSessionWork(id);
      void waitProxyReady().then(() => {
        if (!this.shuttingDown && this.shutdownEpoch === epoch) this.sendToRunner(id, cwd, text, config, opts);
      }).catch(e => {
        if (opts.handoff) this.failHandoff(id, opts.handoff, String(e));
        else {
          this.failSend(id, opts.msgId, e);
        }
      }).finally(done);
      return;
    }
    // 账号变了而配置还是上一个账号的：模型在新账号可能不存在，先对齐再发（覆盖续跑 / 重试 / 计划交接等所有路径）
    config = this.alignedForSend(id, config);
    // 任何新消息（看门狗自己发的除外）都结束本空闲期：取消定时器、清除「已检查」标记
    if (opts.origin !== 'idle-check') {
      this.idleWatch.cancel(id);
      if (!opts.origin) {
        const t = this.idleTurns.get(id);
        if (t) t.quiet = false;
        const f = this.compactFlows.get(id);
        if (f?.origin === 'idle') f.quiet = false;
      }
    }
    // 若冷会话还有重启残留的未投递队列（且非合并续接/压缩内部消息），先按原顺序发旧消息，再发当前新消息
    if (
      !opts.origin && !opts.afterQuotaCompact && !opts.handoff && !opts.legacy &&
      !this.isHolding(id) &&
      !this.resumingSession.has(id) &&
      !this.deliveringQueue.has(id) &&
      !this.compactFlows.has(id) &&
      !this.compactPrompts.has(id) &&
      !this.runners.get(id) &&
      this.hasUndeliveredPersistedQueue(id)
    ) {
      this.flushPersistedQueueBeforeSend(id, cwd, config);
    }
    if (opts.isNew && !this.profiles.isBound(id)) this.drafts.add(id);

    // 若上一次发送正在等待旧进程退出，串行排在后面避免并发起两个进程或消息乱序
    const pendingReplace = this.replacingRunner.get(id);
    if (pendingReplace) {
      // 替换者会先清除自己的占位。回调按登记顺序重试，不能让重试等待它自己。
      void pendingReplace.then(() => {
        if (!this.shuttingDown && this.shutdownEpoch === epoch) this.sendToRunner(id, cwd, text, config, opts);
      }).catch(e => {
        if (opts.handoff) this.failHandoff(id, opts.handoff, String(e));
        else this.failSend(id, opts.msgId, e);
      });
      return;
    }

    const deliver = () => {
      if (this.shuttingDown || this.shutdownEpoch !== epoch) return;
      const dual = this.dualFor(id);
      if (opts.legacy) {
        // A proxy or old-process barrier may have let the user withdraw the
        // message, replace its text or put this session back on hold.
        if (!dual || !this.queueStore || this.isHolding(id) || this.isDraining(id) ||
            this.isQuotaCompactActive(id) || this.activeHandoffs.has(id) ||
            !dual.queue.canTransfer(id, this.queueStore, opts.legacy)) return;
      } else if (dual && opts.msgId && dual.queue.owns(id, opts.msgId)) {
        this.emitQueue(id);
        return;
      }
      if (opts.handoff) {
        const active = opts.handoff;
        if (this.activeHandoffs.get(id) !== active) return;
        // 跨过代理就绪或旧进程退出后，若恰好又开了一轮，仍在安全点投递同一条整理指令。
        if (this.handoffBusy(id) || this.handoffTransition(id)) {
          void this.waitForHandoff(id, active, true).then(deliver).catch(e => this.failHandoff(id, active, String(e)));
          return;
        }
      }
      const existing = this.runners.get(id);
      if (existing) this.checkRunnerAccount(id, existing);
      const r = existing ?? this.createEngine(id, cwd, !!opts.isNew || this.drafts.has(id), config, false);
      if (!existing) this.runners.set(id, r);
      try {
        if (opts.legacy) dual!.queue.transferring(id, opts.legacy.id, r);
        let messageId = opts.msgId;
        if (opts.handoff) {
          opts.handoff.writer = r;
          if (isV2(r)) {
            opts.handoff.writerMessageId = messageId ??= randomUUID();
            this.saveHandoff(id, opts.handoff, 'writing');
            void r.holdForHandoff(messageId).catch(() => {}); // 失败时随后的发送同样失败，由它收尾
          }
        }
        if (opts.origin || opts.source) r.send(text, config, messageId, opts.mode, opts.origin, opts.source, opts.auto || undefined);
        else if (this.capabilities && isV2(r)) {
          this.capabilities.ingress.send(id, messageId, r.status === 'running' || !!opts.legacy,
            () => r.send(text, config, messageId, opts.mode));
        } else r.send(text, config, messageId, opts.mode);
      } catch (e) {
        if (opts.legacy) dual!.queue.release(id, r, opts.legacy.id);
        // 旧引擎写入时报错，无法确定有没有收到。
        if (!isV2(r)) this.sendOrigins.delete(id + '\0' + opts.msgId);
        if (!existing) this.failedStart(r);
        throw e;
      }
      if (!isV2(r)) this.sendOrigins.delete(id + '\0' + opts.msgId); // 旧引擎写入即视为接收
      // 重启暂存也可能正常返回但从未 spawn。
      if (!existing) this.releaseUnstarted(r);
      if (!opts.origin && !opts.source && this.autoTitle) {
        try {
          if (opts.isNew || this.drafts.has(id)) this.autoTitle.first(id, cwd, text);
          else if (this.sessions.titles.lookup(id, cwd) === undefined) {
            void this.sessions.importTitle(id, cwd).catch(() => console.warn('[title] import failed', id));
          }
        } catch { console.warn('[title] capture failed', id); }
      }
      const own = isV2(r) && !!opts.msgId && this.sendOrigins.has(id + '\0' + opts.msgId);
      if (opts.isNew || this.drafts.has(id)) {
        if (own) this.unstarted.set(id, new Set());
        this.drafts.delete(id);
        this.revertedDrafts.delete(id);
        this.profiles.bind(id, r.profileId ?? this.profiles.current().id);
      }
      if (own) this.unstarted.get(id)?.add(opts.msgId!);
      else this.unstarted.delete(id); // 会话里已有别的来源的内容，不再当草稿
      this.configs?.set(id, config);
      this.cwdOf.set(id, r.cwd);
      if (!opts.afterQuotaCompact && !opts.preserveBinding) this.bindRunnerAccount(id, r);
      this.changed(r.cwd);
      if (opts.afterQuotaCompact && this.stops?.get(id)?.state === 'retrying') {
        this.flushPersistedQueueBeforeSend(id, cwd, config, true);
      }
      // 进程刚因发送而就绪（新建或探测转正）：补发待送达的委派通知（含重启恢复的中断通知）
      void this.flushPending(id, { allowSpawn: false });
    };

    const existing = this.runners.get(id);
    // 空闲的进程与当前应使用的账号、工具快照或跨机系统提示不符 → 等旧进程真正退出再重建
    const accountMismatch = !!(existing && ((existing.engine && existing.engine !== this.engineIdOf(id)) ||
      ((this.accounts || (this.useAccount && existing.engine !== 'claude')) &&
        existing.accountId !== this.sessionAccount(id)?.id)));
    const profileMismatch = !!(existing && existing.profileId != null && existing.profileId !== this.profileIdOf(id));
    const peerPromptMismatch = !!(existing && existing.startPeerPrompt != null && existing.startPeerPrompt !== this.peerPromptOf(id));
    if (existing && existing.status === 'idle' && (accountMismatch || profileMismatch || peerPromptMismatch)) {
      const old = existing;
      this.runners.delete(id);
      if (accountMismatch) this.clearSessionAccountCache(id);
      old.shutdown(2000);
      if (!old.exited) {
        const waitAndDeliver = (async () => {
          const deadline = Date.now() + 5000;
          while (!old.exited && Date.now() < deadline) {
            await new Promise((res) => setTimeout(res, 50));
          }
          if (!old.exited) old.killSync();
          try {
            if (isV2(old) && !old.exited) throw new Error('旧会话仍在关闭，未发送');
            if (proxyPending()) await waitProxyReady();
            deliver();
          } catch (e) {
            if (opts.handoff) this.failHandoff(id, opts.handoff, String(e));
            else this.failSend(id, opts.msgId, e);
          }
        })();
        this.replacingRunner.set(id, waitAndDeliver);
        void waitAndDeliver.finally(() => {
          if (this.replacingRunner.get(id) === waitAndDeliver) this.replacingRunner.delete(id);
        });
        return;
      }
    }

    deliver();
  }

  // ───────────── 排队消息 / 回退 ─────────────

  private heldQueueItems(id: string): QueueItem[] {
    const out: QueueItem[] = [];
    const compactPrompt = this.compactPrompts.get(id);
    if (compactPrompt) {
      for (const h of compactPrompt.held) out.push({ id: h.id, text: h.text, mode: h.mode, at: h.at, held: 'compact' as const });
    }
    const flow = this.compactFlows.get(id);
    if (flow) {
      for (const h of flow.held) out.push({ id: h.id, text: h.text, mode: h.mode, at: h.at, held: 'compact' as const });
    }
    const manual = this.pendingManualCompacts.get(id);
    if (manual) {
      out.push({ id: manual.id, text: manual.text, mode: manual.mode, at: manual.at, held: 'compact' as const });
    }
    return out;
  }

  private mergedQueueItems(id: string, runnerItems?: QueueItem[]): QueueItem[] {
    const out: QueueItem[] = [];
    const seen = new Set<string>();
    const handoffHeld = this.activeHandoffs.get(id)?.heldIds;
    const dual = this.dualFor(id);
    const push = (item: QueueItem, runtime = false) => {
      if (seen.has(item.id)) return;
      seen.add(item.id);
      // 交接暂存沿用 restart 落盘，只在原会话的队列快照中区分。
      out.push(item.held === 'restart' && handoffHeld && (runtime || handoffHeld.has(item.id)) ? { ...item, held: 'handoff' } : item);
    };
    const base = runnerItems ?? this.runners.get(id)?.queueItems?.() ?? dual?.queue.pending(id) ?? [];
    if (this.queueStore) {
      const entries = this.queueStore.read(id);
      const legacy = dual ? dual.queue.unclaimed(id, this.queueStore, entries) : entries;
      for (const item of toQueueItems(legacy)) push(item);
    }
    for (const item of base) push(item, !!dual);
    for (const item of this.heldQueueItems(id)) push(item);
    return out;
  }

  private emitQueue(id: string, runnerItems?: QueueItem[]): void {
    this.emit(id, { t: 'queue', sessionId: id, compression: this.compression.snapshot(id), items: this.mergedQueueItems(id, runnerItems) });
  }

  /** 撤回一条排队消息：先查宿主暂存的压缩等待项，再查 CLI 队列，最后查磁盘持久化队列（如 restart held / 重启未投递项）；text 是原文，前端填回输入框 */
  private async queueCancel(client: Client, sessionId: string, id: string): Promise<void> {
    // Withdraw the unconsumed grant before awaiting any driver. Cancellation itself remains best-effort.
    this.capabilities?.ingress.revoke(sessionId,id);
    const compactPrompt = this.compactPrompts.get(sessionId);
    if (compactPrompt) {
      const idx = compactPrompt.held.findIndex((h) => h.id === id);
      if (idx >= 0) {
        const [removed] = compactPrompt.held.splice(idx, 1);
        this.queueStore?.remove(sessionId, id);
        if (compactPrompt.held.length === 0) this.dismissCompactPrompt(sessionId);
        this.emitQueue(sessionId);
        this.safeSend(client, { t: 'queue.cancelled', sessionId, id, ok: true, text: removed!.text });
        return;
      }
    }
    const manual = this.pendingManualCompacts.get(sessionId);
    if (manual && manual.id === id) {
      this.pendingManualCompacts.delete(sessionId);
      this.compression.dismiss(sessionId, true);
      this.queueStore?.remove(sessionId, id);
      this.emitQueue(sessionId);
      this.safeSend(client, { t: 'queue.cancelled', sessionId, id, ok: true, text: manual.text });
      return;
    }
    const flow = this.compactFlows.get(sessionId);
    if (flow) {
      const idx = flow.held.findIndex((h) => h.id === id);
      if (idx >= 0) {
        const [removed] = flow.held.splice(idx, 1);
        this.queueStore?.remove(sessionId, id);
        this.emitQueue(sessionId);
        this.safeSend(client, { t: 'queue.cancelled', sessionId, id, ok: true, text: removed!.text });
        return;
      }
    }
    const r = this.runners.get(sessionId);
    if (r?.alive && r.queueItems().some((q) => q.id === id)) {
      let res: { ok: boolean; text?: string } = { ok: false };
      try {
        res = await r.cancelQueued(id);
      } catch { /* 进程退出 / 超时：按失败回复 */ }
      const m: ServerMsg = { t: 'queue.cancelled', sessionId, id, ok: res.ok };
      if (res.ok && res.text !== undefined) m.text = res.text;
      this.safeSend(client, m);
      return;
    }
    // 未在活跃 CLI 队列中：检查磁盘持久化队列（restart held 或重启后尚未投递的消息）
    const persisted = !this.dualFor(sessionId)?.queue.owns(sessionId, id) &&
      this.queueStore?.read(sessionId).find((m) => m.id === id && m.state !== 'started');
    if (persisted) {
      this.queueStore?.remove(sessionId, id);
      this.emitQueue(sessionId);
      this.safeSend(client, { t: 'queue.cancelled', sessionId, id, ok: true, text: persisted.text });
      return;
    }
    let res: { ok: boolean; text?: string } = { ok: false };
    if (r?.alive) {
      try {
        res = await r.cancelQueued(id);
      } catch { /* 进程退出 / 超时：按失败回复 */ }
    }
    const m: ServerMsg = { t: 'queue.cancelled', sessionId, id, ok: res.ok };
    if (res.ok && res.text !== undefined) m.text = res.text;
    this.safeSend(client, m);
  }

  /** 立即发送一条排队消息：中断当前轮并马上执行它。失败（已不在排队 / 处于 held）时重发一次队列快照让前端对齐 */
  private async queueSendNow(client: Client, sessionId: string, id: string): Promise<void> {
    if (
      this.compactPrompts.get(sessionId)?.held.some((h) => h.id === id) ||
      this.pendingManualCompacts.get(sessionId)?.id === id ||
      this.compactFlows.get(sessionId)?.held.some((h) => h.id === id)
    ) {
      this.safeSend(client, { t: 'queue', sessionId, compression: this.compression.snapshot(sessionId), items: this.mergedQueueItems(sessionId) });
      return;
    }
    if (!this.dualFor(sessionId)?.queue.owns(sessionId, id) &&
        this.queueStore?.read(sessionId).some((m) => m.id === id && m.state === 'held')) {
      this.safeSend(client, { t: 'queue', sessionId, compression: this.compression.snapshot(sessionId), items: this.mergedQueueItems(sessionId) });
      return;
    }
    const r = this.runners.get(sessionId);
    try {
      if (!r?.alive) throw new Error('会话没有在运行');
      const res = await r.sendNow(id);
      if (res.ok) return;
    } catch (e) {
      this.safeSend(client, { t: 'error', message: `立即发送失败：${e instanceof Error ? e.message : String(e)}` });
    }
    this.safeSend(client, { t: 'queue', sessionId, compression: this.compression.snapshot(sessionId), items: this.mergedQueueItems(sessionId) });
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
    const caps = this.runners.get(id)?.caps ?? { claude: claudeCaps, agy: agyCaps, pi: piCapabilities, codex: codexCaps,
      codebuddy: acpCaps, dsh: acpCaps, kirocli: acpCaps }[this.engineIdOf(id)];
    if (!caps.rewind) throw new HttpError(400, '当前引擎不支持回退');
  }

  async rewindSession(id: string, cwdHint: string, targetId: string, config: SessionConfig,
    reply?: (ok: boolean, extra: { prefillText?: string; error?: string }) => void) {
    this.checkRewind(id);
    if (proxyPending()) await waitProxyReady();
    return this.exclusive(id, '回退', () => this.rewindBoundSession(id, cwdHint, targetId, config, reply));
  }

  /** 会话正被哪项操作占着，空表示可以开始回退或分支。换号、交接等自己会等前一项做完，不查这里。 */
  private sessionHold(id: string): string | undefined {
    if (this.shuttingDown) return '服务正在关闭';
    if (this.purging.has(id)) return '会话正在永久删除';
    if (this.exclusiveOps.has(id)) return `会话正在${this.exclusiveOps.get(id)}`;
    if (this.isQuotaCompactActive(id)) return '会话正在压缩并切回原账号';
    if (!this.dualFor(id)) return;
    if (this.activeHandoffs.has(id)) return '会话正在交接';
    if (this.activeAccountSwitches.has(id)) return '会话正在切换账号';
    if (this.replacingRunner.has(id)) return '会话正在更换进程';
    if (this.isDraining(id) || this.isHolding(id)) return '会话正在等待重启';
  }

  /** 回退和分支期间，别的操作不能插进来 */
  private async exclusive<T>(id: string, name: string, work: () => Promise<T>): Promise<T> {
    const hold = this.sessionHold(id);
    if (hold) throw new HttpError(409, hold);
    const done = this.trackSessionWork(id);
    this.exclusiveOps.set(id, name);
    try { return await work(); }
    finally { this.exclusiveOps.delete(id); done(); }
  }

  private historyRewound(id: string, cwd: string) {
    const loc = this.sessions.locateSync(id, cwd, this.sessionAccount(id)?.dir);
    if (loc) Sessions.invalidateHistory(loc.file);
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
    const res = await r.rewind(targetId);
    if (res.rewound === true) {
      this.historyRewound(id, r.cwd);
      reply?.(true, { prefillText: typeof res.prefillText === 'string' ? stripAdded(res.prefillText) : '' });
      this.changed(r.cwd);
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
    const config = this.configs?.get(id);
    if (!config || this.runners.has(id) || this.sessionHold(id)) return;
    try { this.openProbe(id, cwd, config); } catch { this.dots.markUnread(id); }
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
    if (!next.enabled) this.idleWatch.forgetAll();
    else for (const id of this.runners.keys()) if (!this.idleWatch.has(id) && this.idleQuiescent(id)) this.idleWatch.schedule(id);
    return next;
  }

  /** 看门狗到点时的静止校验：进程空闲、无压缩流水线 / 排空 / 暂存 / 待回应卡片 / 待发队列 */
  private idleQuiescent(id: string): boolean {
    if (this.activeHandoffs.has(id)) return false;
    const r = this.runners.get(id);
    if (!r || !r.alive || r.status !== 'idle') return false;
    if (this.shuttingDown || this.isDraining(id) || this.isHolding(id) || this.isQuotaCompactActive(id)) return false;
    if (
      this.compactFlows.has(id) ||
      this.compactPrompts.has(id) ||
      this.pendingManualCompacts.has(id) ||
      this.replacingRunner.has(id) ||
      this.resumingSession.has(id)
    ) return false;
    if (this.promptStore && this.promptStore.read(id).prompts.length > 0) return false;
    if (r.queueItems().length > 0) return false;
    if (this.queueStore && toQueueItems(this.queueStore.read(id)).length > 0) return false;
    return true;
  }

  /** 发看门狗消息：请模型判断是否预先压缩 */
  private fireIdleCheck(id: string): void {
    const r = this.runners.get(id);
    if (!r) return;
    const config = this.configs?.get(id) ?? r.config;
    const cwd = this.cwdOf.get(id) ?? r.cwd;
    this.idleTurns.set(id, { runner: r, quiet: true });
    try {
      this.sendToRunner(id, cwd, idleCheckText(), config, { origin: 'idle-check', source: 'system' });
    } catch (e) {
      this.idleTurns.delete(id);
      this.emit(id, { t: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }

  /** 按会话取（或懒建）动态压缩顾问 */
  private advisorFor(id: string): CompactAdvisor {
    let a = this.advisors.get(id);
    if (!a) {
      a = new CompactAdvisor({
        limits: () => this.advisorLimits(id),
        now: this.now,
      });
      this.advisors.set(id, a);
    }
    return a;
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

  /** 启动「清单轮 → 压缩轮」流水线的第一阶段（清单轮） */
  private startCompactCheck(
    id: string,
    cwd: string,
    config: SessionConfig,
    opts: { origin: 'presend' | 'manual' | 'threshold'; held: HeldMessage[]; userFocus?: string; isNew?: boolean; keepHeldOnError?: boolean },
  ): void {
    const at = this.now();
    const flow: CompactFlow = {
      origin: opts.origin,
      stage: 'check',
      ...(opts.userFocus ? { userFocus: opts.userFocus } : {}),
      startedAt: at,
      cwd,
      config,
      held: [...opts.held],
    };
    this.compression.begin(id, flow);
    const checkText = this.compression.checklist(id);
    try {
      this.sendToRunner(id, cwd, checkText, config, { isNew: opts.isNew, origin: 'compact-check', source: 'system' });
    } catch (e) {
      if (this.compactFlows.get(id) === flow) {
        this.compression.finish(id, '无法启动压缩');
        if (!opts.keepHeldOnError && opts.held.length > 0) {
          this.queueStore?.removeMany(id, new Set(opts.held.map((h) => h.id)));
          this.emitQueue(id);
        }
      }
      throw e;
    }
  }

  /** 按当前账号与价格表估算发送前压缩卡三个选项的费用 */
  private estimateCompactCard(id: string, config: SessionConfig, advisor: CompactAdvisor) {
    const accountId = this.runners.get(id)?.accountId ?? this.sessionAccount(id)?.id ?? DEFAULT_ID;
    const isKiro = this.accounts?.isKiro?.(accountId) === true;
    const isApi = this.accounts?.isApi?.(accountId) === true;
    const accountKind: LedgerAccountKind = isKiro ? 'kiro' : isApi ? 'api' : 'subscription';
    const input = {
      table: this.priceTable(),
      model: config.model,
      usedTokens: advisor.used,
      ttlMs: advisor.ttlMs,
      accountKind,
      allowHandoff: Boolean(this.accounts),
    };
    const windows = accountKind === 'subscription' ? this.ledgerWindows : undefined;
    return {
      now: estimateCompactCosts({ ...input, usdPer100: null }),
      /** 占额度的百分比要查账本，查不到就只有美元 */
      later: windows && (async () => {
        const usdPer100 = pickSubscriptionUsdPer100(
          await windows({ backend: 'claude', account: accountId, kind: 'session' }),
          await windows({ backend: 'claude', account: accountId, kind: 'weekly' }),
        );
        return usdPer100 && estimateCompactCosts({ ...input, usdPer100 });
      }),
    };
  }

  /** 缓存过期触发 presend 时弹出内存态压缩卡，并启动倒计时（到点默认走「先整理再压缩」） */
  private openCompactPrompt(
    id: string,
    cwd: string,
    config: SessionConfig,
    heldMsg: HeldMessage,
    advisor: CompactAdvisor,
    isNew?: boolean,
  ): void {
    this.dismissCompactPrompt(id, false);
    const { now: est, later } = this.estimateCompactCard(id, config, advisor);
    const seconds = this.promptCountdown?.().intentSeconds ?? DEFAULT_PROMPT_COUNTDOWN.intentSeconds;
    const remainingMs = Math.max(0, Math.round(seconds * 1000));
    const now = this.now();
    const promptId = randomUUID();
    const prompt: Extract<PendingPrompt, { kind: 'compact' }> = {
      id: promptId,
      kind: 'compact',
      at: now,
      seconds: remainingMs > 0 ? Math.round(remainingMs / 1000) : 0,
      deadline: remainingMs > 0 ? now + remainingMs : null,
      held: false,
      usedTokens: advisor.used,
      billing: est.billing,
      options: est.options,
    };
    const entry: CompactPromptEntry = {
      prompt,
      held: [heldMsg],
      cwd,
      config,
      ...(isNew !== undefined ? { isNew } : {}),
      timer: null,
      remainingMs,
    };
    this.compactPrompts.set(id, entry);
    this.armCompactPromptTimer(id, entry);
    this.emitPrompts(id);
    // 卡片先弹出、消息先扣住，百分比查到了再补，期间卡片可能已经处理掉。
    void later?.().then(full => {
      if (!full || this.compactPrompts.get(id) !== entry) return;
      prompt.billing = full.billing;
      prompt.options = full.options;
      this.emitPrompts(id);
    }).catch(() => { /* 账本不可用时只显示美元 */ });
  }

  private clearCompactPromptTimer(entry: CompactPromptEntry): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  private armCompactPromptTimer(id: string, entry: CompactPromptEntry): void {
    this.clearCompactPromptTimer(entry);
    if (entry.remainingMs <= 0) {
      entry.prompt.deadline = null;
      entry.prompt.held = false;
      return;
    }
    const delay = entry.remainingMs;
    entry.prompt.deadline = this.now() + delay;
    entry.prompt.held = false;
    entry.timer = setTimeout(() => {
      if (this.compactPrompts.get(id) !== entry) return;
      entry.timer = null;
      this.resolveCompactPrompt(id, 'check');
    }, delay);
    entry.timer.unref?.();
  }

  private holdCompactPrompt(id: string, promptId: string, hold: boolean): boolean {
    const entry = this.compactPrompts.get(id);
    if (!entry || entry.prompt.id !== promptId) return false;
    if (hold) {
      if (entry.timer) {
        this.clearCompactPromptTimer(entry);
        const left = entry.prompt.deadline ? Math.max(0, entry.prompt.deadline - this.now()) : entry.remainingMs;
        entry.remainingMs = left;
        entry.prompt.deadline = null;
        entry.prompt.held = true;
        this.emitPrompts(id);
      }
    } else if (!entry.timer && entry.remainingMs > 0) {
      this.armCompactPromptTimer(id, entry);
      this.emitPrompts(id);
    }
    return true;
  }

  private dismissCompactPrompt(id: string, emit = true): CompactPromptEntry | undefined {
    const entry = this.compactPrompts.get(id);
    if (!entry) return undefined;
    this.clearCompactPromptTimer(entry);
    this.compactPrompts.delete(id);
    if (emit) this.emitPrompts(id);
    return entry;
  }

  private activeDualCompact(id: string) {
    return this.dualFor(id) && this.compactFlows.get(id);
  }

  /** 宿主暂存的消息在 V2 收到交付回执前保留原件。 */
  private deliverHeldMessages(id: string, held: HeldMessage[]): void {
    if (held.length === 0) return;
    const active = this.activeHandoffs.get(id);
    if (active && this.queueStore) {
      for (const h of held) {
        this.queueStore.upsert(id, { id: h.id, text: h.text, mode: h.mode, createdAt: h.at,
          state: 'held', heldReason: 'restart', ...(h.source ? { source: h.source } : {}) });
        active.heldIds.add(h.id);
      }
      active.deferred = true;
      this.emitQueue(id);
      return;
    }
    if (this.dualFor(id) && this.queueStore) {
      this.flushPersistedQueueBeforeSend(id, held[0]!.cwd, held[0]!.config, false, new Set(held.map(h => h.id)));
      return;
    }
    this.queueStore?.removeMany(id, new Set(held.map((h) => h.id)));
    this.emitQueue(id);
    const cur = this.runners.get(id);
    if (cur && !cur.alive) this.runners.delete(id);
    for (const h of held) {
      try {
        this.sendToRunner(id, h.cwd, h.text, h.config, { msgId: h.id, mode: h.mode, ...(h.source ? { source: h.source } : {}) });
      } catch (e) {
        this.emit(id, { t: 'error', message: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  /** 发送前选择直接压缩、额度停止后借号压缩都跳过清单轮。 */
  private startDirectCompact(id: string, entry: Pick<CompactPromptEntry, 'cwd' | 'config' | 'held' | 'isNew'>): void {
    const flow: CompactFlow = {
      origin: 'presend', stage: 'compact', startedAt: this.now(),
      cwd: entry.cwd, config: entry.config, held: [...entry.held],
    };
    this.compression.begin(id, flow);
    try {
      this.sendToRunner(id, entry.cwd, '/compact', entry.config, { isNew: entry.isNew, origin: 'compact-presend' });
    } catch (e) {
      if (this.compactFlows.get(id) === flow) this.compression.finish(id, '无法启动压缩');
      throw e;
    }
  }

  /** 处理发送前压缩卡的三个分支：先整理再压缩 / 直接压缩 / 新会话执行 */
  private resolveCompactPrompt(id: string, choice: 'check' | 'direct' | 'handoff'): void {
    const entry = this.dismissCompactPrompt(id, true);
    if (!entry) return;
    if (this.shuttingDown) return;
    if (this.activeHandoffs.has(id)) {
      this.deliverHeldMessages(id, entry.held);
      return;
    }
    if (choice === 'handoff') {
      void this.executeCompactHandoff(id, entry);
      return;
    }
    if (this.isHolding(id) || this.isDraining(id)) {
      for (const h of entry.held) {
        this.queueStore?.upsert(id, {
          id: h.id,
          text: h.text,
          mode: h.mode,
          createdAt: h.at,
          state: 'held',
          heldReason: 'restart',
          ...(h.source ? { source: h.source } : {}),
        });
      }
      if (entry.held.length > 0) this.emitQueue(id);
      return;
    }

    if (choice === 'direct') {
      try {
        this.startDirectCompact(id, entry);
      } catch (e) {
        this.emit(id, { t: 'error', message: e instanceof Error ? e.message : String(e) });
        this.deliverHeldMessages(id, entry.held);
      }
      return;
    }

    // choice === 'check'（默认）
    try {
      this.startCompactCheck(id, entry.cwd, entry.config, {
        origin: 'presend',
        held: entry.held,
        isNew: entry.isNew,
        keepHeldOnError: true,
      });
    } catch (e) {
      this.emit(id, { t: 'error', message: e instanceof Error ? e.message : String(e) });
      this.deliverHeldMessages(id, entry.held);
    }
  }

  /** 收尾或换号期间，用户仍可撤回压缩卡上的消息。 */
  private remainingCompactHeld(id: string, held: HeldMessage[]): HeldMessage[] {
    const remaining = this.queueStore?.read(id);
    return held.filter(h => !remaining ||
      remaining.some(m => m.id === h.id && m.state === 'held' && m.heldReason === 'compact'));
  }

  /** 发送前压缩卡选「新会话执行」：启动交接并在交接成功启动后移除 held 队列；失败则报错并退回正常发送 */
  private async executeCompactHandoff(id: string, entry: CompactPromptEntry): Promise<void> {
    const account = this.runners.get(id)?.accountId ?? this.sessionAccount(id)?.id ?? DEFAULT_ID;
    let errMsg: string | null = null;
    try {
      const res = await this.handoffSession(id, this.resetHandoffRequest(id, account), {
        record: false,
        compactHeld: entry.held,
      });
      if (!res.ok) errMsg = res.error;
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    if (errMsg) {
      if (this.shuttingDown || this.isDraining(id) || this.isHolding(id)) return;
      this.emit(id, { t: 'error', message: `新会话交接启动失败，改为直接发送：${errMsg}` });
      // 若取消时已有后来消息，收尾解锁会把两批按入队次序一并退回，不能再次发送。
      this.deliverHeldMessages(id, this.remainingCompactHeld(id, entry.held));
      return;
    }
    if (entry.held.length > 0) {
      this.queueStore?.removeMany(id, new Set(entry.held.map((h) => h.id)));
      this.emitQueue(id);
    }
  }

  /** 满足压缩后重建条件时关闭旧进程；有订阅者且非紧接着发消息时用新探测进程刷新上下文 */
  private maybeResetRunner(id: string, r: MainEngine, cwd: string, opts?: { skipRefresh?: boolean }): boolean {
    if (this.runners.get(id) !== r) return false;
    if (r.caps?.compact === 'host' && !this.engines?.get(id).nativeId) return false;
    if (!r.resetPending || r.compactedAt <= r.liveChangedAt || !r.canReset()) return false;
    // 压缩后带回的内容（委派状态、计划交接块、纪要）由旧进程的 SessionStart(compact) hook 送达，
    // CLI 会把它作为 hook_additional_context 写进会话记录，--resume 重建后照样在上下文里，这里不再补发（补发会重复）。
    this.runners.delete(id);
    r.shutdown(2000);
    if (!opts?.skipRefresh && this.hasSubscribers(id)) {
      void this.refreshContext(id, cwd, false).catch(() => {});
    }
    return true;
  }

  private holdForRestart(id: string, held: HeldMessage[]): void {
    for (const h of held) {
      this.queueStore?.upsert(id, {
        id: h.id, text: h.text, mode: h.mode, createdAt: h.at,
        state: 'held', heldReason: 'restart', ...(h.source ? { source: h.source } : {}),
      });
    }
    if (held.length) this.emitQueue(id);
  }

  private settleCompacted(id: string, flow: CompactFlow, resume: boolean): void {
    if (this.isQuotaCompactActive(id)) return;
    this.compression.markSettled(id);
    this.runners.get(id)?.compactSettled?.();
    this.compression.finish(id);
    if (this.shuttingDown) return;
    if (this.isHolding(id) || this.isDraining(id)) {
      this.holdForRestart(id, flow.held);
    } else if (flow.held.length) {
      this.deliverHeldMessages(id, flow.held);
    } else if (resume && !this.activeHandoffs.has(id)) {
      try {
        this.sendToRunner(id, flow.cwd, AUTO_CONTINUE_TEXT, flow.config, { origin: 'continue' });
      } catch (e) {
        this.emit(id, { t: 'error', message: e instanceof Error ? e.message : String(e) });
      }
    }
    this.activeHandoffs.get(id)?.wake?.();
  }

  /** 回合结束编排：排空收尾 → 动态压缩流水线 → 自动压缩满足请求 → 发起模型请求的压缩 → 排队手动压缩 → 正常收尾与按需重建 */
  private onRunnerTurnEnd(id: string, runner: MainEngine, cwd: string, info?: TurnEndInfo): void {
    this.cancelLiveContext(id);

    // 0. 排空等待中的主会话正常停下：写入 drained inflight 并标记就绪
    const drainWaiter = this.drainWaiters.get(id);
    if (drainWaiter && drainWaiter.runner === runner) {
      this.drainWaiters.delete(id);
      const outcome: SessionDrainOutcome = info?.drainStopped ? 'tool-boundary' : 'text-done';
      this.dots.markInflight(id, cwd, 'drained');
      this.drainedSessions.add(id);
      drainWaiter.resolve(outcome);
    }

    // 额度压缩自己负责切回和续跑，不能让普通压缩收尾投递消息或重建临时进程。
    const quota = this.quotaCompacts.get(id);
    if (quota) {
      if (!isV2(runner) && this.runners.get(id) === runner && quota.settle) {
        const boundary = info?.compactedInTurn || this.compression.snapshot(id)?.phase === 'restore';
        quota.settle(info?.interrupted ? '压缩已中断' : !info?.ok ? '压缩失败' : !boundary ? '未收到压缩完成信号' : undefined);
      }
      return;
    }

    const settled = this.compression.takeSettled(id);
    // 看门狗回合：按回合精确消费标记（进程已换的旧标记直接丢弃）
    const idleEntry = this.idleTurns.get(id);
    if (idleEntry) this.idleTurns.delete(id);
    const idleTurn = idleEntry && idleEntry.runner === runner ? idleEntry : undefined;

    // 新引擎的整理、压缩回合不会报到这里，下面三段只服务旧进程。
    const legacy = !isV2(runner);

    // 1. 刚结束的是宿主发起的压缩流水线轮（清单轮或压缩轮）
    const flow = legacy ? this.compactFlows.get(id) : undefined;
    if (flow) {
      if (this.shuttingDown) {
        this.compression.finish(id, '服务正在关闭');
        return;
      }
      if (this.isHolding(id) || this.isDraining(id)) {
        this.compression.finish(id, '等待服务重启');
        this.holdForRestart(id, flow.held);
        return;
      }

      // 1a. 清单轮结束：转入 /compact 压缩轮；若出错/被中断/进程已死则不能卡住，held 照常投递
      const wasCheck = flow.stage === 'check';
      const outcome = this.compression.endStage(id, flow, info, runner.alive);
      if (wasCheck) {
        if (outcome.command) {
          const cmd = outcome.command;
          const origin: CosyeeUserEvent['origin'] = flow.origin === 'presend' ? 'compact-presend' : 'compact-request';
          try {
            this.sendToRunner(id, flow.cwd, cmd, flow.config, { origin });
            return;
          } catch (e) {
            this.emit(id, { t: 'error', message: e instanceof Error ? e.message : String(e) });
            // 发送 /compact 失败：退化为收尾并投递 held，绝不丢消息
          }
        }
        // 清单轮失败 / 被中断 / 本轮内 CLI 已自动压缩 / 发送 /compact 失败：结束流水线，照常投递 held
        if (outcome.command) this.compression.finish(id, '启动压缩失败');
        const held = flow.held;
        if (held.length > 0) {
          this.maybeResetRunner(id, runner, cwd, { skipRefresh: true });
          this.deliverHeldMessages(id, held);
          return;
        }
        const reset = this.maybeResetRunner(id, runner, cwd);
        this.dots.turnFinished(id, this.hasSubscribers(id));
        this.pins?.touch(id);
        this.changed(cwd);
        this.notifyPeerTurnEnd(id, info);
        this.notifyTurnEnd(id, runner, info);
        if (!reset && runner.alive) void this.fetchContext(runner).catch(() => {});
        return;
      }

      // 1b. 真实边界确认后才允许自动续接
      const held = flow.held;
      const shouldContinue = outcome.resume && !this.activeHandoffs.has(id);
      const willSend = held.length > 0 || shouldContinue;
      const reset = this.maybeResetRunner(id, runner, cwd, { skipRefresh: willSend });

      if (willSend) {
        if (!runner.alive && this.runners.get(id) === runner) this.runners.delete(id);
        if (held.length > 0) {
          this.deliverHeldMessages(id, held);
        } else {
          try {
            this.sendToRunner(id, flow.cwd, AUTO_CONTINUE_TEXT, flow.config, { origin: 'continue' });
          } catch (e) {
            this.emit(id, { t: 'error', message: e instanceof Error ? e.message : String(e) });
          }
        }
        return;
      }

      // 闲置预压缩的压缩回合：安静收尾（不改未读、排序，不通知委派方，不起标题），面板占用照常更新
      if (flow.origin === 'idle' && flow.quiet !== false) {
        this.changed(cwd);
        if (!reset && runner.alive) void this.fetchContext(runner).catch(() => {});
        return;
      }
      if (this.handoffQuiet.delete(id)) {
        this.dots.viewed(id);
      } else {
        this.dots.turnFinished(id, this.hasSubscribers(id));
      }
      this.pins?.touch(id);
      this.changed(cwd);
      this.notifyPeerTurnEnd(id, info);
      this.notifyTurnEnd(id, runner, info);
      if (!reset && runner.alive) void this.fetchContext(runner).catch(() => {});
      return;
    }

    const progress = legacy ? this.compression.snapshot(id) : undefined;
    const advisor = this.advisors.get(id);
    const requested = !(settled && info?.compactedInTurn) && (!!advisor?.requested || info?.compactRequestedInTurn === true);
    const deferReason = this.activeHandoffs.has(id) ? '正在交接' : this.shuttingDown ? '正在关闭'
      : this.isDraining(id) ? '排空' : this.isHolding(id) ? '暂存' : null;
    const skip = info?.interrupted ? '中断' : deferReason ?? (!runner.alive ? '进程已退出'
      : info?.ok === false ? '本轮出错' : info?.compactedInTurn ? '请求后已自动压缩' : null);
    if (requested && skip) console.info(`[compact ${id.slice(0, 8)}] 跳过：${skip}`);
    const failed = info?.interrupted || info?.ok === false || !runner.alive;
    if (progress?.origin === 'native' && progress.phase === 'compact' && !info?.compactedInTurn) {
      if (!requested || failed) this.compression.finish(id, progress.error ?? '原生压缩未完成');
      // 缺少撤销状态且暂时不能发送时，只撤掉原生压缩计时，留待下轮消费请求。
      else if (deferReason) this.compression.blocked(id);
    }
    if (progress?.phase === 'check') {
      if (failed) this.compression.finish(id, info?.interrupted ? '整理已中断' : '整理失败');
      else if (!requested) this.compression.clearCheck(id);
    }
    // 2. 普通回合结束：检查模型是否通过 request_compaction 请求了压缩（排空期间不开续轮）
    if (legacy && !deferReason) {
      const rawReq = advisor?.takeRequest() ?? null;
      const req = rawReq !== null ? cleanCompactFocus(rawReq) : null;
      if (requested && !info?.interrupted && info?.ok !== false) {
        const config = this.configs?.get(id) ?? runner.config ?? { model: 'sonnet', effort: 'medium' };
        if ((idleTurn || info?.resumedAfterCompact) && info?.compactedInTurn) {
          // 看门狗或压缩后已经继续工作的回合不再续接。
        } else if (info?.compactedInTurn) {
          // 本轮内 CLI 已自动压缩：不再发第二次 /compact，按需重建后直接续接
          this.maybeResetRunner(id, runner, cwd, { skipRefresh: true });
          if (!runner.alive && this.runners.get(id) === runner) this.runners.delete(id);
          try {
            this.sendToRunner(id, cwd, AUTO_CONTINUE_TEXT, config, { origin: 'continue' });
          } catch (e) {
            this.emit(id, { t: 'error', message: e instanceof Error ? e.message : String(e) });
          }
          return;
        }
        if (!skip && (req !== null || info?.ok)) {
          if (req === null) console.info(`[compact ${id.slice(0, 8)}] 请求已丢失，改发无参数 /compact`);
          const nextFlow: CompactFlow = {
            origin: idleTurn ? 'idle' : 'request',
            stage: 'compact',
            ...(idleTurn ? { quiet: idleTurn.quiet } : {}),
            startedAt: this.now(),
            cwd,
            config,
            held: [],
          };
          this.compression.begin(id, nextFlow);
          const cmd = req ? `/compact ${req}` : '/compact';
          try {
            this.sendToRunner(id, cwd, cmd, config, { origin: 'compact-request' });
          } catch (e) {
            if (this.compactFlows.get(id) === nextFlow) this.compression.finish(id, '启动压缩失败');
            this.emit(id, { t: 'error', message: e instanceof Error ? e.message : String(e) });
            return;
          }
          return;
        }
      }

      // 2b. 若运行中排队了手动 /compact，当前轮结束后出队并走「清单轮 → 压缩轮」
      const pendingManual = this.pendingManualCompacts.get(id);
      if (pendingManual && !info?.interrupted) {
        this.pendingManualCompacts.delete(id);
        this.queueStore?.remove(id, pendingManual.id);
        this.emitQueue(id);
        try {
          this.startCompactCheck(id, pendingManual.cwd, pendingManual.config, {
            origin: 'manual',
            held: [],
            userFocus: pendingManual.userFocus,
          });
          return;
        } catch (e) {
          this.emit(id, { t: 'error', message: e instanceof Error ? e.message : String(e) });
        }
      }
    }

    try {
      if (legacy && this.compression.startDue(id,
        () => runner.caps?.compact === 'host' && !!info?.ok && !info.compactedInTurn && !idleTurn &&
          runner.canReset() && !this.activeHandoffs.has(id) && !this.isHolding(id) && !this.isDraining(id) && !this.shuttingDown,
        () => this.startCompactCheck(id, cwd, runner.config, { origin: 'threshold', held: [] }),
      )) return;
    } catch (e) {
      this.emit(id, { t: 'error', message: String(e) });
    }

    // 3. 常规收尾（看门狗回合保持安静：不改未读 / 排序，不通知委派方，不起标题）
    const quietEnd = idleTurn?.quiet === true;
    if (!quietEnd) {
      if (this.handoffQuiet.delete(id)) {
        this.dots.viewed(id);
      } else {
        this.dots.turnFinished(id, this.hasSubscribers(id));
      }
      this.pins?.touch(id);
    }
    this.changed(cwd);
    if (!quietEnd) {
      this.notifyPeerTurnEnd(id, info);
      this.notifyTurnEnd(id, runner, info);
    }
    if (this.isDraining(id)) return;
    const reset = this.maybeResetRunner(id, runner, cwd);
    if (!reset && runner.alive) void this.fetchContext(runner).catch(() => {});
    // 看门狗回合结束不再重排（本空闲期已检查过）；普通回合结束安排下一次检查
    if (legacy && !reset && runner.alive && !this.isHolding(id) && !this.shuttingDown) this.idleWatch.schedule(id);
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
        sessionId: id,
        titleOf: (sid) => this.delegateTitleOf?.(sid) ?? this.sessions?.cachedTitle?.(sid) ?? '',
        isSkillEnabled: (name) => this.skills?.get()[name] !== 'off',
        ...(this.capabilities && (this.engineIdOf(id) === 'pi' || this.dualFor(id)) ? {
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
          const handoff = this.activeHandoffs.get(id);
          if (handoff?.info.state === 'wrapping') {
            const remaining = activeDelegates(list);
            if (remaining !== handoff.info.remaining) {
              this.updateHandoff(id, handoff, { ...handoff.info, total: Math.max(handoff.info.total ?? 0, remaining), remaining });
              // endGen 在 changed 后同步保存完成通知，等本次回调返回再读取结果。
              if (remaining === 0) handoff.wake?.();
            }
          }
          if (!this.dots) return;
          const active = list.filter((j) => j.state === 'running').length;
          const wasRunning = this.dots.isRunning(id);
          let dotChanged = this.dots.setBackground(id, active, 'delegate');
          // 后台委派全部结束且主进程已空闲：没人订阅时标记未读
          if (wasRunning && !this.dots.isRunning(id) && this.dots.turnFinished(id, this.hasSubscribers(id))) {
            dotChanged = true;
          }
          const cwd = this.cwdOf.get(id);
          if (dotChanged && cwd) this.changed(cwd);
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
        ...this.delegateRecord?.ports(id),
      });
      this.delegateJobs.set(id, jobs);
    }
    return jobs;
  }

  /** 服务启动时主动扫描所有会话的 jobs.json，对状态为 running 的任务优先续接 */
  recoverInterruptedDelegates(): void {
    if (!this.delegateRecord || !this.delegateBackends) return;
    for (const sessionId of this.delegateRecord.listJobSessions()) {
      if (this.delegateJobs.has(sessionId)) continue;
      const saved = this.delegateRecord.readJobs(sessionId);
      if (saved?.jobs.some((j) => j.state === 'running')) {
        this.jobsFor(sessionId);
      }
    }
  }

  /** 为重启恢复的 running 任务构造执行上下文（不拉起主会话进程） */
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
    if (pj.skills?.length && this.capabilities && !this.capabilities.get(sessionId)
        && (this.engineIdOf(sessionId) === 'pi' || this.dualFor(sessionId))) {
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
    const savedCfg = this.configs?.get(sessionId);
    const parent = { model: savedCfg?.model ?? null, effort: savedCfg?.effort ?? null };
    const def = resolveRoute(cfg, '', deps);
    const persistedBackend = pj.route ? deps.backendFor(pj.route.backend) : null;
    const backend = persistedBackend ?? def?.backend ?? Object.values(this.delegateBackends).find((b) => b && b.id !== 'remote' && b.available()) ?? null;
    if (!backend) return null;
    const configDir = account.dir ?? baseClaudeHome();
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
      readOnly: (savedCfg?.permissionMode ?? 'auto') === 'plan',
    };
  }

  /**
   * 后台委派任务结束：把结果作为一条用户消息注入 CLI，模型据此收到通知。
   * 只有 r.inject() 成功后才算送达并移出 pending；任何失败（缺 cwd、进程正在关闭、inject 抛错）都保留在 pending（随 jobs.json 落盘）待重发。
   * 服务重启后续跑完成的任务也允许自动拉起主会话进程并投递通知（allowSpawn: true）。
   */
  private async notifyDelegate(id: string, n: DelegateNotification, _opts?: { fromRestart?: boolean }): Promise<void> {
    if (this.shuttingDown || this.isDraining(id) || this.isHolding(id)) return;
    await this.deliverNotification(id, n, { allowSpawn: true });
  }

  /** 后台委派用量 / 时长越过阈值：只发给还活着的主会话进程，送不到就丢弃（结束时仍有完成通知） */
  private notifyDelegateProgress(id: string, text: string): void {
    if (this.activeHandoffs.has(id)) return;
    if (this.shuttingDown || this.isDraining(id) || this.isHolding(id) || this.isQuotaCompactActive(id)) return;
    const r = this.runners.get(id);
    if (!r?.alive) return;
    const failed = (e: unknown) => console.warn(`[manager] 委派进度提醒注入失败 (${id.slice(0, 8)}):`, e instanceof Error ? e.message : e);
    try {
      this.checkRunnerAccount(id, r);
      void r.inject(text, this.configs?.get(id) ?? { model: 'sonnet', effort: 'medium' })?.catch(failed);
    } catch (e) { failed(e); }
  }

  private async deliverNotification(id: string, n: DelegateNotification, opts: { allowSpawn: boolean }): Promise<boolean> {
    const jobs = this.delegateJobs.get(id);
    const blocked = () => this.activeHandoffs.has(id) || this.shuttingDown || this.isDraining(id) ||
      this.isHolding(id) || this.isQuotaCompactActive(id);
    if (blocked()) return false;
    const key = `${id}:${n.resultId ?? n.conversationId}`;
    let mine = false;
    try {
      let cwd = this.cwdOf.get(id);
      if (!cwd && this.sessions?.findCwd) {
        try {
          cwd = (await this.sessions.findCwd(id)) ?? undefined;
          if (cwd) this.cwdOf.set(id, cwd);
        } catch { /* ignore */ }
      }
      if (!cwd) {
        console.warn(`[manager] 委派任务完成但不知道会话 ${id.slice(0, 8)} 的工作目录，通知保留待重发`);
        return false;
      }
      if (proxyPending()) await waitProxyReady();
      // 目录查询或代理等待期间可能已进入交接、补投成功或删除会话。
      if (blocked() || this.delegateJobs.get(id) !== jobs) return false;
      if (jobs && !jobs.hasPendingNotification(n)) return true;
      // 另一次调用正在投这一条，补发可以接着投后面的
      if (this.delivering.has(key)) return true;
      const config = this.configs?.get(id) ?? { model: 'sonnet', effort: 'medium' };
      let r = this.runners.get(id);
      if (r && !r.alive) return false;
      if (r) this.checkRunnerAccount(id, r);
      const created = !r;
      const text = formatDelegateNotification(n);
      if (!r) {
        if (!opts.allowSpawn) return false;
        r = this.createEngine(id, cwd, false, config, false);
        this.runners.set(id, r);
      }
      this.delivering.add(key);
      mine = true;
      let accepted: void | Promise<void>;
      try {
        accepted = r.inject(text, config, n.resultId);
      } catch (e) {
        if (created) this.failedStart(r);
        throw e;
      }
      this.cwdOf.set(id, r.cwd);
      if (created) {
        this.bindRunnerAccount(id, r);
        this.changed(r.cwd);
      }
      if (accepted) {
        await accepted;
        // 等引擎受理期间会话可能已删除，旧任务表不能再写
        if (this.delegateJobs.get(id) !== jobs) return false;
      }
      jobs?.ackNotification(n);
      return true;
    } catch (e) {
      console.warn(`[manager] 委派任务完成通知注入失败 (${id.slice(0, 8)}):`, e instanceof Error ? e.message : e);
      return false;
    } finally {
      if (mine) this.delivering.delete(key);
    }
  }

  /** 依次补发该会话待送达的委派通知（含服务重启恢复 / 续跑完成的通知） */
  private async flushPending(id: string, opts: { allowSpawn: boolean }): Promise<void> {
    if (this.activeHandoffs.has(id)) return;
    if (this.shuttingDown || this.isDraining(id) || this.isHolding(id) || this.flushing.has(id) || this.isQuotaCompactActive(id)) return;
    const jobs = this.peekJobs(id);
    if (!jobs) return;
    const list = jobs.pendingNotifications();
    if (list.length === 0) return;
    this.flushing.add(id);
    try {
      for (const item of list) {
        const ok = await this.deliverNotification(id, item.n, { allowSpawn: opts.allowSpawn });
        if (!ok) {
          if (!opts.allowSpawn && !this.runners.get(id)) continue;
          break;
        }
      }
    } finally {
      this.flushing.delete(id);
      // 等代理或目录时可能恰好完成并取消了一次交接，旧快照没有这期间新增的结果。
      if (this.delegateJobs.get(id) === jobs && jobs.pendingNotifications().some(item => !list.includes(item))) {
        void this.flushPending(id, { allowSpawn: true });
      }
    }
  }

  /**
   * 本应用当前会追加到系统提示词的各段（按当前配置计算，供系统提示词查看切段、无记录时重拼）。
   * 与 runner 启动时的取值可能不同（启动后改过设置），切段时找不到的段会被跳过。
   */
  appPromptParts(id: string): PromptSegment[] {
    const profile = this.profileOf(id);
    const runner = this.runners.get(id);
    const engine = runner?.engine ?? this.engineIdOf(id);
    const disabledTools = this.denyForSession(id, profile, engine);
    const disabledAgents = profile.disabledAgents;
    const note = this.dualFor(id) && this.decisionStore
      ? (disabledTools.includes('mcp__cosyee__record_decision') ? '' : notesPrompt(path.dirname(this.decisionStore.filePath(id))))
      : undefined;
    if (engine !== 'claude') {
      const cwd = runner?.cwd ?? this.cwdOf.get(id);
      return bridgePromptParts({
        engine, cwd, disabledTools, disabledAgents, notesPrompt: note,
        permissionMode: runner?.promptPermissionMode ?? (runner?.config ?? this.configs?.get(id))?.permissionMode,
        pluginDir: this.pluginDir?.() ?? undefined, skillOverrides: this.skillModes(id, cwd ?? null),
        peer: this.peerPromptOf(id), caveman: this.cavemanLevel?.() ?? null,
      });
    }
    return assembleMainPrompt({
      planMode: !disabledTools.includes('EnterPlanMode'),
      intentTools: true, notesPrompt: note,
      delegate: disabledTools.includes(DELEGATE_TOOL_NAME)
        ? null
        : { enabled: enabledDelegateCoreAgents(disabledAgents), template: guidanceTemplate() },
      global: readGlobalInjection('main'),
      caveman: this.cavemanLevel?.() ?? null,
      peer: this.peerPromptOf(id),
      report: reportPrompt(this.evolve ? this.evolve.enabled : true),
    });
  }

  private peerPromptOf(id: string): string {
    const machine = this.peers?.get?.(id)?.machine?.trim();
    if (!machine) return '';
    return `本会话的消息来自 ${machine} 上的 agent 委派，不是本机用户直接输入；你每一轮的最后一条回复会自动作为结果送回对方，请在结尾给出完整结论。`;
  }

  /** 某个账号的 claude 进程数归零（退出 / 空闲回收）时通知账号管理补做 MCP 同步；不影响退出流程 */
  private noteAccountProcessesGone(accountId: string | null): void {
    if (!accountId || this.shuttingDown || this.processCount(accountId) > 0) return;
    try {
      this.accounts?.onProcessesIdle?.(accountId);
    } catch { /* ignore */ }
  }

  private knownBinding(id: string) {
    return this.engines && requireKnownBinding(this.engines.get(id));
  }

  private dualFor(id: string) {
    if (!this.dual) return;
    const engine = this.engines?.get(id).engine ?? 'claude';
    if (engine === 'claude' || engine === 'codex' || engine === 'agy' || (engine === 'pi' && this.piV2) || isAcpEngine(engine)) return this.dual;
  }

  /** 会话绑定的主引擎（SessionEngines 无记录 = claude） */
  engineIdOf(id: string): EngineId {
    return this.knownBinding(id)?.engine ?? 'claude';
  }

  /** 会话最近一次配置（configs 或存活引擎内存；没有返回 null） */
  sessionConfigOf(id: string): SessionConfig | null {
    return this.configs?.get(id) ?? this.runners.get(id)?.config ?? null;
  }

  private bindRunnerAccount(id: string, runner: MainEngine) {
    if (this.engineIdOf(id) !== 'claude' || !this.accounts || !runner.accountId) return;
    // 发送回调可能已切换绑定，旧实例不能覆盖新选择。
    if (this.accounts.boundAccount?.(id)) return;
    this.accounts.bind(id, runner.accountId);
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

  private sessionAccount(id: string) {
    const b = this.knownBinding(id);
    return b && b.engine !== 'claude' ? this.engineAccount?.(b.engine, b.accountId) : this.resolveClaudeAccount(id);
  }

  async validateEngineModels(engine: EngineId, choices: { account?: string; model: string; effort?: Effort }[]) {
    if (engine === 'claude') return;
    for (const id of new Set(choices.map(c => c.account))) {
      const account = this.engineAccount?.(engine, id);
      if (!account || (id && id !== account.id)) throw new HttpError(400, '账号不存在');
      await this.engineList(account.id, false, engine);
      if (this.engineAccount?.(engine, id)?.id !== account.id) throw new HttpError(400, '账号不存在');
      const models = this.modelLists.get(engine + ':' + account.id);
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

  async engineList(account?: string, refresh = false, engine?: EngineId): Promise<EngineListEntry[]> {
    const selected: readonly EngineId[] = engine === undefined ? MAIN_ENGINE_IDS : [engine];
    const acp = (id: AcpEngineId, name: string) => ({ name, caps: acpCaps, load: async () => {
      const row = this.engineAccount?.(id, account);
      if (!row || (account && row.id !== account)) return [];
      const key = id + ':' + row.id;
      const cached = this.modelLists.get(key);
      // 取模型要启动命令行，汇总查询只给已有的
      if ((cached && !refresh) || engine === undefined) return cached ?? [];
      const seq = (this.modelRequests.get(key) ?? 0) + 1;
      this.modelRequests.set(key, seq);
      const models = await this.acpModels?.(id, row.id, refresh).catch(() => []);
      if (this.engineAccount?.(id, account)?.id !== row.id) return [];
      if (models?.length && this.modelRequests.get(key) === seq) this.modelLists.set(key, models);
      return this.modelLists.get(key) ?? [];
    } });
    const entries = {
      claude: { name: 'Claude', caps: claudeCaps, load: async () => {
        const claudeId = account ?? this.accounts?.activeId?.() ?? this.accounts?.resolve('').id ?? DEFAULT_ID;
        return this.accountModels?.cliModels?.(claudeId)?.map(m => ({
          id: m.value, name: m.displayName,
          ...(m.efforts !== undefined ? { efforts: m.efforts } : {}),
          ...(m.defaultEffort !== undefined ? { defaultEffort: m.defaultEffort } : {}),
          ...(m.effortDescriptions !== undefined ? { effortDescriptions: m.effortDescriptions } : {}),
          ...(m.unsupportedEfforts !== undefined ? { unsupportedEfforts: m.unsupportedEfforts } : {}),
        })) ?? claudeCaps.models();
      } },
      agy: { name: 'Agy', caps: agyCaps, load: async () => {
        const agy = this.engineAccount?.('agy', account);
        if (account && agy?.id !== account) return [];
        if (!agy) return agyCaps.models();
        const key = 'agy:' + agy.id;
        const models = await this.agyModels?.(agy.id, refresh).catch(() => []);
        if (models?.length) this.modelLists.set(key, models);
        // 静态兜底仅供展示，不能用来拒绝账号可能支持的模型。
        return this.modelLists.get(key) ?? agyCaps.models();
      } },
      codex: { name: 'Codex', caps: codexCaps, load: async () => {
        const codex = this.engineAccount?.('codex', account);
        if (!codex || (account && codex.id !== account)) return [];
        const key = 'codex:' + codex.id;
        const cached = this.modelLists.get(key);
        if (cached && !refresh) return cached;
        const seq = (this.modelRequests.get(key) ?? 0) + 1;
        this.modelRequests.set(key, seq);
        const models = await this.codexModels?.(codex.id, refresh).catch(() => []);
        if (this.engineAccount?.('codex', account)?.id !== codex.id) return [];
        if (models?.length && this.modelRequests.get(key) === seq) this.modelLists.set(key, models);
        return this.modelLists.get(key) ?? [];
      } },
      pi: { name: 'Pi', caps: piCapabilities, load: async () => {
        const pi = this.engineAccount?.('pi', account);
        if (!pi || (account && pi.id !== account)) return [];
        const key = 'pi:' + pi.id;
        const seq = (this.modelRequests.get(key) ?? 0) + 1;
        this.modelRequests.set(key, seq);
        let models: EngineModelInfo[] | undefined;
        try { models = await this.piModels?.(pi.id, refresh); }
        catch (error) {
          // 自动同步失败不能把旧目录当作本次刷新成功；保留缓存供普通读取回退。
          if (refresh && error instanceof PiModelManagementError) throw new HttpError(502, error.message);
        }
        if (this.engineAccount?.('pi', account)?.id !== pi.id) return [];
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

  private codexModelCapabilities(accountId: string): EngineModel[] | null {
    try {
      const shared = this.codexCachedModels?.(accountId);
      if (shared?.length) return shared;
    } catch { /* 读取共享缓存失败时退回 Manager 自己的缓存 */ }
    const cached = this.modelLists.get('codex:' + accountId);
    return cached?.length ? cached : null;
  }

  createDraft(id: string, cwd: string, config: SessionConfig, account?: string) {
    const created = beginSpan('session.create');
    this.validateSessionConfig(id, config, true, account);
    this.configs?.set(id, config);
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
    const old = this.knownBinding(id);
    const bound = old?.engine ?? 'claude';
    const engine = config?.engine === undefined ? bound : config.engine;
    if (!isEngineId(engine)) throw new Error('engine 不合法');
    const changingEngine = engine !== bound;
    if (changingEngine) {
      const reverted = draft && this.revertedDrafts.has(id) && this.drafts.has(id) && !old?.nativeId;
      if (!draft || (this.engines?.has(id) && !reverted) || (this.runners.has(id) && !this.drafts.has(id)) ||
          this.profiles.isBound(id) || this.dual?.hasAnyTurn(id) || this.sessions?.locateSync?.(id)) {
        throw new Error('不能更换已有会话引擎');
      }
      // 旧实例关闭前还可能落库一个回合；确认退出后才能改绑草稿。
      if (this.dual?.hasOwner(id)) throw new Error('旧会话尚未退出，暂时无法更换引擎');
    }
    const requestedAccount = draft ? accountId ?? (changingEngine ? undefined : old?.accountId) : old?.accountId;
    const account = engine === 'claude' ? null : this.engineAccount?.(engine, requestedAccount);
    validateEngineConfig(engine, config, account ? this.modelLists.get(engine + ':' + account.id) : undefined);
    if (draft) {
      if (engine === 'claude') {
        if (changingEngine) this.engines?.delete(id);
      } else {
        if (!this.engines || (requestedAccount && requestedAccount !== account?.id) ||
            (!changingEngine && old?.accountId && old.accountId !== account?.id && (old.nativeId || this.profiles.isBound(id)))) {
          throw new EngineUnavailableError('引擎账号不可用');
        }
        this.engines.set(id, { ...(changingEngine ? {} : old), engine, accountId: account?.id });
      }
    }
    return engine;
  }

  private createEngine(id: string, cwd: string, isNew: boolean, config: ClientMsgConfig, probe: boolean): MainEngine {
    this.checkNotPurging(id);
    const binding = this.knownBinding(id);
    const engine = binding?.engine ?? 'claude';
    if (engine === 'claude') return this.createRunner(id, cwd, isNew, config, probe);
    let runner: MainEngine;
    if (engine === 'pi' && this.piV2 && !binding?.accountId) {
      throw new EngineUnavailableError('Pi V2 缺少账号绑定');
    }
    const account = this.engineAccount?.(engine, binding?.accountId);
    if (!account || (binding?.accountId && binding.accountId !== account.id)) throw new EngineUnavailableError('引擎账号不可用');
    const build = (factory: (init: RunnerInit) => MainEngine) =>
      this.buildRunner(id, cwd, isNew, config, probe, factory, account);
    const onNativeId = (nativeId: string) => {
      if (this.useAccount && this.runners.get(id) !== runner) return;
      const current = this.knownBinding(id);
      if (current?.engine !== engine || (current.accountId && current.accountId !== account.id)) return;
      this.engines!.set(id, { engine, nativeId, accountId: account.id });
    };
    const onUsage = (points: import('@cosyee/shared').CachePoint[]) => {
      for (const pt of points) emitLedgerRequest(cachePointToRequest(pt, {
        backend: engine, id: pt.id, at: this.now(), account: account.id,
        accountKind: this.resolveLedgerAccountKind(engine, account.id), session: id,
        layer: 'main', agent: null, toolUseId: null, effort: runner.config.effort,
      }));
    };
    const contextReporter = (init: RunnerInit) => (used: number, window: number) => {
      this.engineContext.set(id, { used, window });
      init.compression?.usage(used, window);
      if (used > 0 && !this.compactFlows.has(id) && !this.hostCompact.has(id)) {
        const reminder = this.advisors.get(id)?.reminder();
        if (reminder) runner.addPendingNote(reminder);
      }
    };
    const lease = this.acquireRunnerUse(engine, account.id);
    try {
      if (isNew && !this.profiles.isBound(id)) this.drafts.add(id);
      if (isAcpEngine(engine)) {
        if (!this.dual) throw new EngineUnavailableError('引擎不可用');
        if (!account.dir) throw new EngineUnavailableError('账号目录不可用');
        runner = build(init => this.buildDual(init, engine, account.id, binding?.nativeId, onNativeId));
      } else if (engine === 'agy' && this.dual) {
        if (!account.dir) throw new EngineUnavailableError('Agy 账号目录不可用');
        runner = build(init => this.buildDual(init, engine, account.id, binding?.nativeId, onNativeId));
      } else if (engine === 'agy') {
        const agyPath = resolveAgy();
        if (!agyPath) throw new EngineUnavailableError('未安装 agy');
        runner = build(init => createAgyEngine(init, {
          onContext: contextReporter(init),
          baseDeny: this.denyForSession(id, this.profileOf(id), 'agy'),
          agyPath, accountDir: account.dir, nativeId: binding?.nativeId, onNativeId, onUsage,
          apiUrl: this.extraEnv?.().COSYEE_API_URL,
        }));
      } else if (engine === 'codex') {
        if (this.dual) {
          runner = build(init => this.buildDual(init, engine, account.id, binding?.nativeId, onNativeId));
        } else {
          const info = resolveCodexInfo();
          if (!info || !account.dir) throw new EngineUnavailableError('Codex 不可用');
          runner = build(init => createCodexEngine(init, {
            onContext: contextReporter(init),
            baseDeny: this.denyForSession(id, this.profileOf(id), 'codex'),
            codexPath: info.execPath, accountDir: account.dir!, nativeId: binding?.nativeId, onNativeId, onUsage,
            cachedModels: () => this.codexModelCapabilities(account.id),
          }));
        }
      } else if (engine === 'pi' && this.piV2) {
        if (!account.dir) throw new EngineUnavailableError('Pi 账号目录不可用');
        runner = build(init => this.buildDual(init, engine, account.id, binding?.nativeId, onNativeId));
      } else {
        const pi = resolvePiInfo();
        if (!pi || !account.dir) throw new EngineUnavailableError('Pi 不可用');
        const native = binding?.nativeId;
        const legacyRoot = path.join(cosyeeHome(), 'pi-sessions');
        const sessionFile = !native || /^[\w-]{1,128}$/.test(native) ? path.join(legacyRoot, id + '.jsonl')
          : /^[\w-][\w.-]*\.jsonl$/.test(native) ? path.join(legacyRoot, native) : native;
        runner = build(init => createPiEngine(init, {
          onContext: contextReporter(init),
          piPath: pi.cliJs ?? pi.rawPath, accountDir: account.dir!, onNativeId, onUsage,
          sessionFile,
          summaryInstructions: () => '保留当前目标、用户约束、改过的文件、验证结果、未解决的问题与在跑的委派。',
        }));
      }
      this.prepareEngine(id, runner);
      if (lease) this.runnerUses.set(runner, lease);
      return runner;
    } catch (e) {
      lease?.release();
      throw e;
    }
  }

  private createRunner(id: string, cwd: string, isNew: boolean, config: ClientMsgConfig, probe: boolean): MainEngine {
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

  private checkRunnerAccount(id: string, runner: MainEngine): void {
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

  private releaseRunnerUse(runner: MainEngine): void {
    const lease = this.runnerUses.get(runner);
    this.runnerUses.delete(runner);
    lease?.release();
  }

  private releaseUnstarted(runner: MainEngine): void {
    if (!this.runnerUses.has(runner) || !runner.exited) return;
    if (this.runners.get(runner.sessionId) === runner) this.runners.delete(runner.sessionId);
    this.releaseRunnerUse(runner);
  }

  private failedStart(runner: MainEngine): void {
    if (!runner.alive && this.runners.get(runner.sessionId) === runner) this.runners.delete(runner.sessionId);
    if (!this.runnerUses.has(runner)) return;
    if (runner.exited) this.releaseUnstarted(runner);
    else runner.shutdown();
  }

  private prepareClaudeRunner(id: string, cwd: string, isNew: boolean, config: ClientMsgConfig, probe: boolean, account: RunnerInit['account']): MainEngine {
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
    const runner = this.buildRunner(id, cwd, isNew, config, probe, init => {
      if (!this.dual) return new Runner(init);
      return this.buildDual(init, 'claude', accountId, init.isNew ? undefined : id, nativeId => {
        if (nativeId !== id) throw new Error('Claude 原生会话编号不匹配');
      });
    }, account, ledgerCollector);
    if (isCurrentQuota) this.claudeQuota.set(runner, { current: isCurrentQuota, noted: false });
    return this.prepareEngine(id, runner);
  }

  private buildDual(init: RunnerInit, engine: EngineId, accountId: string,
    nativeId: string | undefined, onNativeId: (nativeId: string) => void) {
    const id = init.sessionId;
    return this.dual!.create({
      engine, init: { ...init, decisions: this.decisions }, accountId, nativeId, onNativeId,
      // Claude 走帧采集，委派走 Jobs。只用已绑定账号，不回退到默认账号类型。
      onMainUsage: engine === 'claude' ? undefined : (u, effort) => {
        const input = u.input ?? 0, read = u.cacheRead ?? 0, create = u.cacheWrite ?? 0;
        const total = input + read + create;
        if (this.engineUsage?.() || !accountId || !u.requestId || total <= 0 || u.model === '<synthetic>') return;
        const accountKind = engine === 'pi' ? this.piAccountKind?.(accountId)
          : engine === 'codex' ? this.codexAccountKind?.(accountId) : this.resolveLedgerAccountKind(engine, accountId);
        if (!accountKind) return;
        // 驱动已按 thread/turn 或 session/response 定位请求；修正和重放必须复用同一账本主键。
        const child = u.scope === 'subagent';
        const model = engine === 'pi' ? u.model?.replace(/^[^/]+\//, '') : u.model;
        emitLedgerRequest(cachePointToRequest({
          id: u.requestId, turn: 0, model, input, read, create, rate: read * 100 / total,
          output: u.output ?? undefined, create1h: u.cacheWrite1h ?? undefined, estimated: u.estimated || undefined,
        }, {
          backend: engine, id: u.requestId, at: u.at, account: accountId, accountKind, session: id,
          layer: child ? 'native' : 'main', agent: null, toolUseId: child ? u.toolUseId ?? null : null,
          effort: effort ?? null, reasoning: u.reasoning ?? undefined,
        }));
      },
      deny: () => this.denyForSession(id, this.profileOf(id), engine),
      onSendFailed: (messageId, error) => {
        this.foreground.end(id);
        if (this.shuttingDown) return;
        const cancelled = error && typeof error === 'object' && 'code' in error && error.code === 'CANCELLED';
        // 已明确失败的不留暂存；服务关停时在上面返回，留到重启再发。
        this.dual!.queue.store.finishIntent(id, 'send', messageId);
        const uncertain = this.dual!.queue.blocked(id);
        this.rejectSend(id, messageId);
        const reason = uncertain ? '投递结果尚未确认，已保留队列并暂停自动重发'
          : error instanceof EngineFault ? error.message : '引擎未能完成发送，请检查会话状态';
        const active = this.activeHandoffs.get(id);
        if (active?.writerMessageId === messageId && active.writer === this.runners.get(id)) {
          this.failHandoff(id, active, cancelled && !uncertain ? '交接整理已取消' : reason);
        }
        if (this.isDraining(id) || (cancelled && !uncertain)) return;
        if (uncertain) { this.stopUndelivered(id); this.emitQueue(id); return; }
        const setup = setupIssueOf(error);
        if (setup && this.stopForSetup(id, reason, setup)) { this.emitQueue(id); return; }
        if (this.stops?.get(id)?.state === 'retrying') this.onRunnerStopped(id, { kind: 'fatal', reason });
        this.emit(id, { t: 'error', message: reason });
        this.emitQueue(id);
      },
      onCompression: progress => {
        this.compression.apply(id, progress, { cwd: init.cwd, config: this.configs?.get(id) ?? init.config });
        if (progress.phase !== 'done' && progress.phase !== 'failed') return;
        this.foreground.end(id);
        this.quotaCompacts.get(id)?.settle?.(progress.phase === 'failed' ? progress.error ?? '压缩失败' : undefined);
        this.activeHandoffs.get(id)?.wake?.();
      },
      compactAllowed: () => !this.shuttingDown && !this.activeHandoffs.has(id) && !this.activeAccountSwitches.has(id) &&
        !this.isQuotaCompactActive(id) && !this.isDraining(id) && !this.isHolding(id),
      onDelivery: messageId => {
        this.unstarted.delete(id);
        this.sendOrigins.delete(id + '\0' + messageId);
        if (!this.queueStore?.read(id).some(item => item.id === messageId)) return;
        this.queueStore.remove(id, messageId);
        this.emitQueue(id);
      },
      onRewound: () => {
        this.historyRewound(id, init.cwd);
        this.changed(init.cwd);
      },
      onConfigured: (info, result) => this.syncEngineConfigured(info, result),
      onContext: ({ usedTokens, windowTokens }) => {
        // 压缩或回退后引擎还没报新值，旧值不能再用。
        if (usedTokens === null) this.engineContext.delete(id);
        if (usedTokens === null || !windowTokens) return;
        this.engineContext.set(id, { used: usedTokens, window: windowTokens });
        this.advisors.get(id)?.observeContext(usedTokens, windowTokens);
        if (usedTokens > 0 && !this.compactFlows.has(id)) {
          const note = this.advisors.get(id)?.reminder();
          if (note) this.runners.get(id)?.addPendingNote(note);
        }
      },
    });
  }

  private prepareEngine(id: string, runner: MainEngine) {
    if (this.isHolding(id)) runner.setHoldForRestart(true);
    if (this.isDraining(id)) runner.setDraining(true, this.drainReasonOf(id));
    const initNotes = this.pendingInitNotes.get(id);
    if (initNotes && initNotes.length > 0) {
      this.pendingInitNotes.delete(id);
      for (const note of initNotes) runner.addPendingNote(note);
    }
    return runner;
  }

  private createManagedRunner(factory: (init: RunnerInit) => MainEngine, init: RunnerInit,
    holder: { owner?: MainEngine } = {}): MainEngine {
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
  private assertPiBinding(id: string, initial: string, dir: string, runner?: MainEngine): void {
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
  private openCapabilities(id: string, cwd: string, account: RunnerInit['account'], getRunner?: () => MainEngine | undefined) {
    const service = this.capabilities;
    const engine = this.engineIdOf(id);
    if (!service || (engine !== 'pi' && !this.dualFor(id))) return;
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
      plan: () => !getRunner?.()?.autoTurn && (getRunner?.()?.config ?? this.configs?.get(id))?.permissionMode === 'plan',
      modes: () => this.skills?.get() ?? {},
      policyChanged: () => this.updateSkillContext(id),
      allowed: (kind, name) => {
        if (kind === 'skill') {
          const stored = this.skills?.get() ?? {};
          if (stored[name] === 'off') return false;
          if (isCosyeeSkill(name)) return true;
          return !this.activeOverlapBases(stored).has(skillBase(name)) && !UNUSABLE_CLOUD_SKILL_NAMES.includes(name);
        }
        const canonical = canonicalCosyeeToolName(name);
        return !isHostBlockedTool(canonical, engine) && (isLockedTool(canonical, engine) ||
          !this.profileOf(id).disabledTools.some(n => canonicalCosyeeToolName(n) === canonical));
      },
      native: () => configuredSources(engine, account?.dir),
      plugin: () => path.join(cosyeeHome(), 'claude-plugin'),
      status: () => {
        const r = getRunner?.();
        if (!r || !r.alive || r !== this.runners.get(id)) return;
        return engine === 'pi' ? r.toolState : engine === 'claude' && isV2(r) ? this.dual?.toolState(r) : undefined;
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
    factory: (init: RunnerInit) => MainEngine, account?: RunnerInit['account'], ledgerCollector: Pick<ClaudeSessionCollector, 'onEvent' | 'dispose'> = {
      onEvent() {}, dispose() {},
    }): MainEngine {
    const sessionExists = typeof this.sessions?.locateSync === 'function'
      ? () => !!this.sessions.locateSync(id, cwd, account?.dir)
      : undefined;
    const effectiveNew = isNew || (sessionExists ? !sessionExists() : false);
    const turn = turnObserver();
    const compression = this.compression.connect(id, (): 'host' | 'native' => runner.caps?.compact ?? 'native', turn);
    const holder: { owner?: MainEngine } = {};
    const capabilities = this.openCapabilities(id, cwd, account, () => holder.owner);
    const init: RunnerInit = {
      capabilities,
      compression,
      compactWaiting: () => this.pendingManualCompacts.has(id),
      sessionId: id,
      cwd,
      account,
      isNew: effectiveNew,
      ...(sessionExists ? { sessionExists } : {}),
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
        this.sessionSender ? this.sessionSender(fromId, args) : Promise.resolve({ ok: false as const, error: '会话间消息暂不可用' }),
      ...(this.evolve ? { evolve: this.evolve } : {}),
      ...(this.queueStore ? { queueStore: this.queueStore } : {}),
      ...(this.promptStore ? { promptStore: this.promptStore } : {}),
      ...(this.decisionStore ? { decisionStore: this.decisionStore } : {}),
      ...(this.promptCountdown ? { promptCountdown: this.promptCountdown } : {}),
      hooks: {
        onCompactSettled: () => {
          const flow = this.compactFlows.get(id);
          if (flow?.stage === 'compact') this.settleCompacted(id, flow, flow.origin === 'request');
        },
        onEvent: (e) => {
          this.emit(id, { t: 'event', sessionId: id, e });
          turn?.event(e);
          this.foreground.observe(id, e);
          ledgerCollector.onEvent(e);
          const compact = e as { parent_tool_use_id?: string; type?: string; subtype?: string; status?: string | null; compact_result?: unknown; compact_metadata?: { post_tokens?: number } } | null;
          if (compact?.type === 'system' && !compact.parent_tool_use_id && !isV2(runner)) {
            if (compact.subtype === 'compact_boundary') {
              const pending = !this.compactFlows.has(id) && this.pendingManualCompacts.get(id);
              compression.boundary(compact.compact_metadata?.post_tokens);
              if (pending && this.pendingManualCompacts.get(id) === pending) {
                if (pending.userFocus) this.compression.show(id, 'manual', 'waiting');
                else {
                  this.pendingManualCompacts.delete(id);
                  this.queueStore?.remove(id, pending.id);
                  this.emitQueue(id);
                }
              }
            } else if (compact.subtype === 'status' && compact.status === 'compacting') {
              const flow = this.compactFlows.get(id);
              if (flow?.stage !== 'compact') this.compression.show(id, flow?.origin ?? 'native', 'compact');
            } else if (compact.subtype === 'status' && compact.status === null) {
              if (compact.compact_result === undefined) this.compression.blocked(id);
              else if (compact.compact_result !== 'success') this.compression.clearCompactTimer(id);
            }
          }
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
            this.initSkillsByCwd.set(cwd, list);
            this.reapplySkillModesAfterInit(id, cwd);
          }
          if (ev?.type === 'system' && ev.subtype === 'init' && Array.isArray(ev.slash_commands)) {
            const list = ev.slash_commands.filter((x): x is string => typeof x === 'string');
            this.initSlash.set(id, list);
            this.initSlashByCwd.set(cwd, list);
          }
          if (ev?.type === 'system' && ev.subtype === 'init' && Array.isArray(ev.tools)) {
            const list = toolNamesOf(ev.tools, runner.engine);
            if (list.length > 0) {
              const eng = runner.engine ?? 'claude';
              const model = typeof (ev as { model?: unknown }).model === 'string'
                ? String((ev as { model?: unknown }).model)
                : (runner.config?.model ?? this.configs?.get(id)?.model ?? '');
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
          if (status === 'running') turn?.start();
          const running = status === 'running' || status === 'starting';
          const other = this.runners.get(id);
          const replaced = !!other && other !== runner;
          if (!replaced) {
            if (!running) this.browserCards?.endTurn(id);
            if (running) {
              this.drainedSessions.delete(id);
              this.forcedDrainSessions.delete(id);
              this.dots.markInflight(id, cwd, runner.phase ?? 'generating', runner.phaseToolUseId);
            } else if (!this.shuttingDown && !this.isDraining(id) && !this.drainedSessions.has(id) && !this.forcedDrainSessions.has(id)) {
              this.dots.clearInflight(id);
            }
          }
          if (running) this.cwdOf.set(id, cwd);
          // 状态点变化经 DotState.onChange 同步置顶（开始执行 → 自动置顶；状态消失 → 从此刻起计 15 分钟）
          const wasDot = this.dots.setRunning(id, running);
          this.emit(id, error ? { t: 'status', sessionId: id, status, error } : { t: 'status', sessionId: id, status });
          if (!running && !replaced) this.activeHandoffs.get(id)?.wake?.();
          if (wasDot) this.changed(cwd);
        },
        onPhase: (phase, toolUseId) => {
          const other = this.runners.get(id);
          if (other && other !== runner) return;
          if (this.shuttingDown) return;
          if (runner.status === 'running' || runner.status === 'starting') {
            this.dots.markInflight(id, cwd, phase, toolUseId);
            if (phase === 'waiting-user') {
              const w = this.drainWaiters.get(id);
              if (w && w.runner === runner) {
                this.drainWaiters.delete(id);
                w.resolve('waiting-user');
              }
            }
          }
        },
        onQueue: (items) => {
          this.emitQueue(id, items);
          if (items.length && isV2(runner)) this.activeHandoffs.get(id)?.wake?.();
        },
        onPrompts: (items) => {
          this.emitPrompts(id, items);
          if (items.length && isV2(runner)) this.activeHandoffs.get(id)?.wake?.();
        },
        onDecisions: (items) => this.emit(id, { t: 'decisions', sessionId: id, items, archived: this.decisionStore?.archivedCount(id) ?? 0 }),
        onPlanAutoApproved: (promptId, toolUseId) => this.recordPlanAutoApproved(id, promptId, toolUseId),
        onMode: (permissionMode) => {
          const other = this.runners.get(id);
          if (other && other !== runner) return;
          const cur = this.configs?.get(id) ?? runner.config;
          if (cur) this.configs?.set(id, { ...cur, permissionMode });
          // 驱动可以自行进入或退出计划模式，同样需要立即撤销在途写入的许可。
          capabilities?.refresh();
          if (runner.engine === 'claude' && isV2(runner)) this.dual?.refreshToolPermissions(runner);
          this.emit(id, { t: 'mode', sessionId: id, permissionMode });
          // 会话列表 / 阶段会话摘要里的 config 同步刷新
          const cwdOfSession = this.cwdOf.get(id) ?? runner.cwd;
          if (cwdOfSession) this.changed(cwdOfSession);
        },
        onTemporaryMode: (permissionMode) => {
          const other = this.runners.get(id);
          if (other && other !== runner) return;
          // 只推界面，不写 configs：刷新后由下面的模式快照按 autoTurn 还原
          capabilities?.refresh();
          if (runner.engine === 'claude' && isV2(runner)) this.dual?.refreshToolPermissions(runner);
          this.emit(id, { t: 'mode', sessionId: id, permissionMode });
        },
        onBackgroundTasks: (count) => {
          const wasRunning = this.dots.isRunning(id);
          let dotChanged = this.dots.setBackground(id, count, 'claude');
          // 后台子代理全部结束且主进程已空闲：没人订阅时标记未读
          if (wasRunning && !this.dots.isRunning(id) && this.dots.turnFinished(id, this.hasSubscribers(id))) {
            dotChanged = true;
          }
          if (dotChanged) this.changed(cwd);
        },
        onPersistentTasks: (count) => {
          const other = this.runners.get(id);
          if (other && other !== runner) return;
          const prev = this.persistentOf.get(id) ?? 0;
          if (count === prev) return;
          if (count > 0) this.persistentOf.set(id, count);
          else this.persistentOf.delete(id);
          this.changed(cwd);
        },
        onWaiting: (waiting) => {
          const other = this.runners.get(id);
          if (other && other !== runner) return;
          if (waiting) this.waitingOf.set(id, waiting);
          else this.waitingOf.delete(id);
          const dotChanged = this.dots.setWaiting?.(id, !!waiting) ?? false;
          this.emit(id, { t: 'waiting', sessionId: id, waiting });
          if (dotChanged) this.changed(cwd);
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
          turn?.end(info);
          // Some engines also issue onTurnOk after an interruption. Only a positively
          // completed turn of this live owner can nominate a keyword generation model.
          if (info?.ok && !info.interrupted && capabilities && this.runners.get(id) === runner &&
              !this.isQuotaCompactActive(id)) {
            this.capabilities?.succeeded(capabilities, this.settingsCache.get(id)?.model ?? runner.config.model);
          }
          capabilities?.endTurn();
          if (isV2(runner) && this.runners.get(id) === runner) this.refreshDecisions(id, info);
          this.onRunnerTurnEnd(id, runner, cwd, info);
          this.handoffTurnEnded(id, runner, info);
        },
        onStopped: (ev) => {
          const cur = this.runners.get(id);
          if (this.abandoned.has(runner)) return;
          if (!cur || cur === runner) this.onRunnerStopped(id, ev, runner);
        },
        onTurnOk: () => {
          if (this.isQuotaCompactActive(id)) return;
          this.stops?.clear(id);
          this.noteQuotaTurnOk(id, runner.accountId, runner);
        },
        onExit: () => {
          turn?.end();
          capabilities?.close();
          if (this.runners.get(id) === runner) this.foreground.end(id);
          this.releaseRunnerUse(runner);
          ledgerCollector.dispose();
          const drainWaiter = this.drainWaiters.get(id);
          if (drainWaiter && drainWaiter.runner === runner) {
            this.drainWaiters.delete(id);
            this.forcedDrainSessions.add(id);
            drainWaiter.resolve('forced');
          }
          // 已被同一会话的新进程替换（并行模式换账号）：新进程的状态不能被旧进程退出清掉
          const other = this.runners.get(id);
          if (other && other !== runner) {
            // 不丢弃待送达通知：若新进程已活着就顺手送达，否则继续保留在 pending
            if (other.alive) void this.flushPending(id, { allowSpawn: false });
            if (runner.engine === 'claude') this.noteAccountProcessesGone(runner.accountId);
            return;
          }
          abortSessionSecretWaiters(id);
          this.browserCards?.endTurn(id);
          this.cancelLiveContext(id);
          this.cancelMcpRetry(id);
          if (other === runner) this.runners.delete(id);
          // 记录还在库里，下次加载会话时接着做。
          if (isV2(runner)) this.compression.interrupted(id);
          if (other === runner && capabilities && this.hasSubscribers(id)) this.restoreIdleSkillContext(id);
          this.handoffTurnEnded(id, runner);
          this.quotaCompacts.get(id)?.settle?.('压缩进程已退出');
          if (runner.engine === 'claude') this.noteAccountProcessesGone(runner.accountId);
          // 进程退出后 Claude 后台子代理不再存活，清掉；delegate 由 Cosyee 托管，保留其状态
          const hadWaiting = this.waitingOf.delete(id);
          const hadPersistent = this.persistentOf.delete(id);
          const d1 = this.dots.setRunning(id, false);
          const d2 = this.dots.setBackground(id, 0, 'claude');
          const d3 = this.dots.setWaiting?.(id, false) ?? false;
          if (hadWaiting) this.emit(id, { t: 'waiting', sessionId: id, waiting: null });
          if (d1 || d2 || d3 || hadPersistent) this.changed(cwd);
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

  /** 本会话 / 目录最近一次 system/init 报告的 skill 名 */
  private initSkillNames(sessionId: string, cwd: string | null): string[] {
    return this.initSkills.get(sessionId) ?? (cwd ? this.initSkillsByCwd.get(cwd) : null) ?? [];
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
  private seedSeenSkills(r: MainEngine, disk: DiskSkill[] | null, synced: ReadonlySet<string>, eff: unknown): void {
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
    const out: Record<string, SkillMode> = { ...stored };
    // 内置 skill 默认开启（盖过用户 settings.json 里的设置）；在面板里改过就以改过的为准
    for (const n of BUILTIN_SKILLS) if (!(n in stored)) out[n] = 'on';
    if (!this.skills) return out;
    const disk = this.scanDiskSkills(sessionId, cwd) ?? [];
    if (!(OFFICIAL_BROWSER_SKILL in stored)) {
      // Preserve the default deny rule for names reported by the CLI without reading their directories.
      for (const name of [...disk.map(d=>d.name), ...this.initSkillNames(sessionId, cwd)]) {
        if (skillBase(name) === OFFICIAL_BROWSER_SKILL && !Object.hasOwn(stored,name)) out[name] = 'off';
      }
    }
    if (this.pluginDir) {
      for (const n of BUILTIN_MANUAL_SKILLS) if (!(n in stored)) out[n] = 'user-invocable-only';
    }
    // 未设置的共享技能始终仅手动，不能因已扫描过而自动提权。
    const unbound = !policies && !!this.capabilities && (this.engineIdOf(sessionId) === 'pi' || !!this.dualFor(sessionId));
    for (const { name } of disk) {
      if (!Object.hasOwn(out, name) || (unbound && out[name] === 'on')) out[name] = 'user-invocable-only';
    }
    for (const n of this.newSkillNames(sessionId, cwd, stored, disk)) if (!(n in out)) out[n] = 'user-invocable-only';
    if (policies) for (const [name, value] of policies) out[name] = legacySkillMode(value);
    for (const n of this.forcedOffSkills(sessionId, cwd, out, disk)) out[n] = 'off';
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
    if (!this.capabilities || !this.skills || (this.engineIdOf(id) !== 'pi' && !this.dualFor(id))) return;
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
      if (cwd && !this.shuttingDown && !this.isDraining(id) && !this.isHolding(id) &&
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
    for (const item of disk) {
      if (this.managedHiddenReason(item.name, id, cwd)) continue;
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

  /** 当前开着（非 off）的内置 skill 所整合的外部 skill 短名集合 */
  private activeOverlapBases(modes: Record<string, SkillMode>): Set<string> {
    const overlap = new Set<string>();
    for (const [builtin, subs] of Object.entries(BUILTIN_OVERLAP_SKILLS)) {
      if (modes[builtin] !== 'off') for (const s of subs) overlap.add(s);
    }
    return overlap;
  }

  /**
   * 必须强制关掉的外部 skill：
   * 1) 云端同步但在本应用一定用不了的（anthropic-skills:<名> 及无真实磁盘 skill 对应的同名裸名遗留键）；
   * 2) 当前开启的内置 skill 已整合的同类外部 skill（磁盘 / 云端同步 / 遗留设置 / init），内置关掉后恢复原样。
   */
  private forcedOffSkills(sessionId: string, cwd: string | null, modes: Record<string, SkillMode>, disk: DiskSkill[]): string[] {
    const out = new Set<string>(UNUSABLE_CLOUD_SKILL_NAMES);
    const diskNames = new Set(disk.map((d) => d.name));
    for (const u of UNUSABLE_CLOUD_SKILLS) {
      if (u in modes && !diskNames.has(u)) out.add(u);
    }
    const init = this.initSkillNames(sessionId, cwd);
    for (const u of UNUSABLE_BUNDLED_SKILLS) {
      if ((u in modes || init.includes(u)) && !diskNames.has(u)) out.add(u);
    }
    const overlap = this.activeOverlapBases(modes);
    if (overlap.size) {
      const names = [
        ...diskNames,
        ...Object.keys(modes),
        ...(this.initSkills.get(sessionId) ?? (cwd ? this.initSkillsByCwd.get(cwd) : null) ?? []),
      ];
      for (const n of names) {
        if (!isCosyeeSkill(n) && overlap.has(skillBase(n))) out.add(n);
      }
    }
    return [...out];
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
  private managedHiddenReason(name: string, sessionId?: string | null, cwd?: string | null): string | null {
    if (isCosyeeSkill(name)) return null;
    if (name.startsWith(CLOUD_SYNC_PREFIX) && UNUSABLE_CLOUD_SKILLS.has(name.slice(CLOUD_SYNC_PREFIX.length))) {
      return `skill「${name}」在当前应用不可用，不能操作`;
    }
    if (!name.includes(':') && (UNUSABLE_CLOUD_SKILLS.has(name) || UNUSABLE_BUNDLED_SKILLS.has(name)) && !this.hasDiskSkill(name, sessionId, cwd)) {
      return `skill「${name}」在当前应用不可用，不能操作`;
    }
    const stored = this.skills?.get() ?? {};
    const modes: Record<string, SkillMode> = { ...stored };
    for (const n of BUILTIN_SKILLS) if (!(n in stored)) modes[n] = 'on';
    if (this.activeOverlapBases(modes).has(skillBase(name))) {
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
    const model = r?.config?.model ?? this.configs?.get(sessionId)?.model ?? '';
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
   * delegate 在通用工具表中锁定，但旧快照显式停用它时仍需生效（固定委派侧，不回退原生）。
   * CodeBuddy 网关不支持服务端 WebSearch（请求里会原样回一段伪装的 web_search 文本，没有任何结果），
   * 停用它让模型改用 WebFetch，而不是「看起来搜过其实没搜」。
   */
  private denyForSession(sessionId: string, profile?: ToolProfile, engineOverride?: EngineId): string[] {
    const prof = profile ?? this.profileOf(sessionId);
    const engine = engineOverride ?? this.runners.get(sessionId)?.engine ?? this.engineIdOf(sessionId);
    const known = this.knownToolsSetForSession(sessionId, engine);
    const tools = filterDisabledToolsForEngine(prof.disabledTools, engine, known);
    if (prof.disabledTools.includes(DELEGATE_TOOL_NAME) && !tools.includes(DELEGATE_TOOL_NAME)) {
      tools.push(DELEGATE_TOOL_NAME);
    }
    const list = [...tools];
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
   * 并保证含 delegate 时补齐 4 项委派从属工具以便界面归组。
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
    if (seen.has(DELEGATE_TOOL_NAME)) {
      for (const aux of DELEGATE_AUX_TOOL_NAMES) add(aux);
    }
    return out;
  }

  /** 全局开关与旧会话绑定的禁用名单分别呈现，避免把配置变化当作实时撤权。 */
  private showSessionPolicy(usage: ContextUsage, engine: EngineId, profileId: string) {
    usage.profileStale = true;
    if (engine !== 'pi' && !this.dual) return;
    const known = usage.tools ? new Set(usage.tools) : undefined;
    presentSessionPolicy(usage, filterDisabledToolsForEngine(this.profiles.get(profileId).disabledTools, engine, known));
  }

  /**
   * 采集上下文：get_context_usage 为主，get_settings（只取 effective.skillOverrides）与 mcp_status 失败时忽略。
   * get_settings 的其余内容含个人信息，这里不保留。
   */
  private async fetchContext(r: MainEngine, background = true): Promise<ContextUsage> {
    const engine = r.engine ?? this.engineIdOf(r.sessionId);
    const model = r.config?.model ?? this.configs?.get(r.sessionId)?.model ?? '';
    const cachedRaw = this.knownContext(r.sessionId, engine);
    const [raw, settings, mcp, init, sessionToolLoad] = await Promise.all([
      canRequest(r, 'get_context_usage')
        ? r.request('get_context_usage').catch((e) => { if ('totalTokens' in cachedRaw) return cachedRaw; throw e; })
        : cachedRaw,
      canRequest(r, 'get_settings') ? r.request('get_settings', isV2(r) && background ? { background } : undefined).catch(() => null) : Promise.resolve(null),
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
      initSkills: this.initSkills.get(r.sessionId) ?? this.initSkillsByCwd.get(r.cwd) ?? null,
      overrides: eff && typeof eff === 'object' ? (eff as Record<string, unknown>) : null,
      cosyeeOverrides: modes,
      diskSkills: disk,
      syncedSkills: synced,
      hidden: [...this.hiddenSkills(disk, r.cwd), ...UNUSABLE_CLOUD_SKILL_NAMES, ...bundledHidden],
      hiddenBases: modes ? [...this.activeOverlapBases(modes)] : null,
      newSkills,
      mcpStatus: mcp,
      disabledTools,
      disabledAgents: hasAgents ? [...cur.profile.disabledAgents] : null,
      tools: resolvedTools,
      slashCommands: this.initSlash.get(r.sessionId) ?? this.initSlashByCwd.get(r.cwd) ?? (init?.commandNames.length ? init.commandNames : null),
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
    if (r.gateAlert) usage.toolGateAlert = r.gateAlert;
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
      : engine === 'claude' && isV2(r) ? this.dual?.toolState(r) : undefined;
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
  private descriptions(r: MainEngine, init: InitDescs | null, disk: DiskSkill[] | null): { skills: Map<string, string>; agents: Map<string, string> } {
    const skills = new Map(init?.commands ?? []);
    for (const d of disk ?? []) {
      if (skills.has(d.name)) continue;
      const text = skillDescription(d.dir);
      if (text) skills.set(d.name, text);
    }
    let agents = new Map<string, string>();
    try {
      agents = listDiskAgentDescriptions(this.accounts?.resolve(r.sessionId)?.dir ?? baseClaudeHome(), r.cwd);
    } catch { /* 读不到磁盘：只用 CLI 报告的 */ }
    for (const [k, v] of init?.agents ?? []) agents.set(k, v);
    return { skills, agents };
  }

  private readonly removedSkills = new Set<string>();
  private readonly removedProjectSkills = new Map<string, Set<string>>();

  /** 当前执行环境内的两处共享根。原生条目不参与加载。 */
  private scanDiskSkills(sessionId: string, cwd: string | null): DiskSkill[] | null {
    try {
      const dir = sessionId ? this.accounts?.resolve(sessionId)?.dir ?? null : null;
      return listDiskSkills(dir ?? baseClaudeHome(), cwd);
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
    return readSkillContent(name, this.accounts?.resolve(sessionId)?.dir ?? baseClaudeHome(), cwd);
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
  private scheduleMcpRetry(r: MainEngine, usage: ContextUsage): void {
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
  private refetchLater(r: MainEngine, ms: number): void {
    setTimeout(() => {
      if (r.alive && this.runners.get(r.sessionId) === r) void this.fetchContext(r).catch(() => {});
    }, ms).unref();
  }

  /**
   * 回合进行中按事件触发的上下文刷新：没人订阅就不采集；距上次不足 CONTEXT_LIVE_MS 则合并成一次尾部刷新；
   * 同一会话同时只有一个请求在途。回合结束时 onTurnEnd 还会再采一次最终值。
   */
  private scheduleLiveContext(r: MainEngine): void {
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
    const disk = session ? this.scanDiskSkills(sid, cwd) ?? [] : listDiskSkills(baseClaudeHome(), null);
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
    const overlap = this.activeOverlapBases(modes);
    const catalog = names.flatMap(s => {
      const entry = entries.get(s.name);
      const mode = modes[s.name] ?? modes[skillBase(s.name)] ?? s.mode;
      return entry && mode === 'on' && (isCosyeeSkill(s.name) || !overlap.has(skillBase(s.name))) ? [entry] : [];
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
      this.engines!.set(id, { engine: binding.engine, accountId: next.id });
    } else if (account) {
      const check = this.accounts.validateTarget?.(account);
      if (check && !check.ok) throw new HttpError(check.code, check.error);
      this.accounts.bind(id, account);
    } else {
      this.accounts.unbind?.(id);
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
          if (this.replacingRunner.get(id) === wait) this.replacingRunner.delete(id);
        });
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
    const known = this.engineContext.get(id) ?? this.dual?.savedContext(id, engine);
    return known ? {
      totalTokens: known.used,
      maxTokens: known.window,
      percentage: known.window > 0 ? known.used / known.window * 100 : 0,
    } : {};
  }

  /** 草稿或无需启动 CLI 时，基于最近非空缓存 initTools 或静态目录组装上下文。 */
  private buildStaticEngineContext(id: string, cwd: string, engine: EngineId): ContextUsage {
    const model = this.configs?.get(id)?.model ?? '';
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
      agentsDesc = listDiskAgentDescriptions(this.accounts?.resolve(id)?.dir ?? baseClaudeHome(), cwd);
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
      initSkills: this.initSkills.get(id) ?? this.initSkillsByCwd.get(cwd) ?? null,
      cosyeeOverrides: modes,
      diskSkills: disk,
      syncedSkills: synced,
      hidden: [...this.hiddenSkills(disk, cwd), ...UNUSABLE_CLOUD_SKILL_NAMES, ...bundledHidden],
      hiddenBases: modes ? [...this.activeOverlapBases(modes)] : null,
      newSkills,
      disabledTools,
      disabledAgents: hasAgents ? [...cur.profile.disabledAgents] : null,
      tools: resolvedTools,
      slashCommands: this.initSlash.get(id) ?? this.initSlashByCwd.get(cwd) ?? null,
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
    const engine = this.engineIdOf(id);
    // A draft may still change engine or account. Probing a persistent session
    // here would permanently claim the shared id for the default Claude engine.
    const unbound = (draft || this.drafts.has(id)) && !this.profiles.isBound(id);
    if (engine !== 'claude' || (this.dual && (unbound || this.dual.queue.blocked(id) ||
        this.dual.queue.pending(id).length || this.dual.queue.interrupted(id)))) {
      const existing = this.runners.get(id);
      if (existing?.alive) return this.fetchContext(existing, false);
      const cwd = cwdHint ? normalizeDir(cwdHint) : (this.cwdOf.get(id) ?? (await this.sessions.findCwd(id)));
      if (!cwd) throw new HttpError(404, '会话不存在');
      const loc = await this.sessions.locate(id, cwd);
      if (!loc && !draft) throw new HttpError(404, '会话不存在');
      this.cwdOf.set(id, cwd);
      if (loc && !unbound && !draft && !this.capabilities?.get(id) && this.capabilities &&
          (engine === 'pi' || this.dualFor(id))) {
        // Static reads can consult saved policy, but cannot claim a draft or start a process.
        this.openCapabilities(id,cwd,this.sessionAccount(id) ?? undefined);
      }
      return this.buildStaticEngineContext(id, cwd, engine);
    }
    let probe: MainEngine;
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
  private async startProbe(id: string, cwdHint?: string, draft = false): Promise<MainEngine> {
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
    const probe = this.createEngine(id, cwd, !loc, this.configs?.get(id) ?? { model: 'sonnet', effort: 'medium' }, true);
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
      const reason = this.managedHiddenReason(name);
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
      const managed = this.capabilities && (this.engineIdOf(id) === 'pi' || !!this.dualFor(id));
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

  /** 全局注入文件变更：标记所有存活会话的启动输入已变化，待下次压缩后重建进程生效 */
  onGlobalInjectionChanged(): void {
    for (const r of this.runners.values()) {
      if (r.alive) r.markInputsChanged();
    }
  }

  /** 校验工具 / 子代理补丁（与 /api/tools、/api/agents、/api/subagents 保持一致） */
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
        if (DELEGATE_AUX_TOOL_NAMES.includes(name) && !enabled) {
          throw new HttpError(400, '委派辅助工具跟随 delegate 一起启停，不能单独停用');
        }
        if (isLockedTool(name) && !enabled) {
          throw new HttpError(400, `${name} 是锁定的必需工具，不能停用`);
        }
        if (isHostBlockedTool(name) && !enabled) {
          throw new HttpError(400, `${name} 已被宿主封禁，不能修改`);
        }
        tools[name] = enabled;
      }
      clean.tools = tools;
    }
    if (patch.agents !== undefined) {
      if (!patch.agents || typeof patch.agents !== 'object' || Array.isArray(patch.agents)) {
        throw new HttpError(400, 'agents 不合法');
      }
      const entries = Object.entries(patch.agents as Record<string, unknown>);
      const agents: Record<string, boolean> = {};
      if (entries.every(([, v]) => typeof v === 'boolean')) {
        for (const [name, enabled] of entries) {
          if (!AGENT_NAME_RE.test(name)) throw new HttpError(400, '智能体名不合法');
          agents[name] = enabled as boolean;
        }
      } else {
        // 兼容旧客户端 { delegate: {...}, native: {...} }：只应用 delegate 部分，native 部分忽略
        if (!entries.every(([k]) => k === 'delegate' || k === 'native')) {
          throw new HttpError(400, 'agents 不合法');
        }
        for (const [, toggles] of entries) {
          if (!toggles || typeof toggles !== 'object' || Array.isArray(toggles)) {
            throw new HttpError(400, 'agents 不合法');
          }
        }
        const delegateToggles = (patch.agents as { delegate?: Record<string, unknown> }).delegate;
        if (delegateToggles) {
          for (const [name, enabled] of Object.entries(delegateToggles)) {
            if (!AGENT_NAME_RE.test(name)) throw new HttpError(400, '智能体名不合法');
            if (typeof enabled !== 'boolean') throw new HttpError(400, 'enabled 不合法');
            agents[name] = enabled;
          }
        }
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

      const targets: MainEngine[] =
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
          if (r.engine === 'claude' && isV2(r)) this.dual?.refreshToolPermissions(r);
          await r.liveApply(nextDeny, newId);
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
        const eng = this.engineIdOf(id);
        const filteredDisabled = filterDisabledToolsForEngine(current.disabledTools, eng, usage.tools ? new Set(usage.tools) : undefined);
        const next: ContextUsage = {
          ...usage,
          ...(hasTools ? { disabledTools: filteredDisabled } : {}),
          ...(hasAgents ? { disabledAgents: [...current.disabledAgents] } : {}),
          ...(usage.toolCatalog
            ? {
                toolCatalog: buildToolCatalog({
                  engine: eng,
                  model: this.configs?.get(id)?.model,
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
        (clean.tools !== undefined && DELEGATE_TOOL_NAME in clean.tools);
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

  /**
   * 启用 / 停用一个内置工具（兼容旧接口，等价于 applyToolProfile(..., 'live')）。
   */
  async setToolEnabled(name: string, enabled: boolean): Promise<string[]> {
    if (!this.tools && !this.customProfiles) throw new HttpError(500, '未启用工具设置');
    if (DELEGATE_AUX_TOOL_NAMES.includes(name) && !enabled) {
      throw new HttpError(400, '委派辅助工具跟随 delegate 一起启停，不能单独停用');
    }
    const cur = this.profiles.current().profile.disabledTools;
    const has = cur.includes(name);
    // 重新启用 delegate 时顺手清掉历史残留的委派辅助工具停用项
    const staleAux = name === DELEGATE_TOOL_NAME && enabled && cur.some((n) => DELEGATE_AUX_TOOL_NAMES.includes(n));
    if (enabled === !has && !staleAux && !this.hasStaleRunner()) return [...cur];
    const res = await this.applyToolProfile({ tools: { [name]: enabled } }, 'live');
    return res.disabledTools;
  }

  /**
   * 开启 / 关闭一个委派角色（等价于 applyToolProfile(..., 'live')）。
   */
  async setAgentEnabled(name: string, enabled: boolean): Promise<string[]> {
    if ((!this.tools?.agents || !this.tools.setAgents) && !this.customProfiles) throw new HttpError(500, '未启用智能体设置');
    const cur = this.profiles.current().profile.disabledAgents;
    const has = cur.includes(name);
    if (enabled === !has && !this.hasStaleRunner()) {
      return [...cur];
    }
    const res = await this.applyToolProfile({ agents: { [name]: enabled } }, 'live');
    return res.disabledAgents;
  }

  /** 当前全局生效的已关闭委派角色名单（副本） */
  currentDisabledAgents(): string[] {
    return [...this.profiles.current().profile.disabledAgents];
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

  private subagentDirectory(): string {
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
    const configDir = this.subagentDirectory();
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
    const configDir = this.subagentDirectory();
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
   * 更新子代理配置（兼容旧接口，等价于 applyToolProfile(..., 'live')）。
   */
  async setSubagents(config: SubagentConfig, cwd?: string | null): Promise<SubagentState> {
    if (!this.subagents && !this.customProfiles) throw new HttpError(500, '未启用子代理设置');
    const res = await this.applyToolProfile({ subagents: config }, 'live', undefined, cwd ?? undefined);
    return res.state;
  }

  /** 完整的 permissions.deny：停用的工具（原生子代理由固定委派规则在启动/运行时补齐） */
  private denyList(profile: ToolProfile = this.profiles.current().profile): string[] {
    return [...profile.disabledTools];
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
    const dir = sessionId ? this.accounts?.resolve(sessionId)?.dir ?? null : null;
    const source = listDiskSkills(dir ?? baseClaudeHome(),cwd).find(d=>d.name===name);
    const project = source?.source === 'projectSettings' && cwd ? path.resolve(cwd) : null;
    let backup: string;
    try {
      backup = removeDiskSkill(name, dir ?? baseClaudeHome(), cwd);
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
    const dir = sessionId ? this.accounts?.resolve(sessionId)?.dir ?? null : null;
    return listDiskSkills(dir ?? baseClaudeHome(), cwd).find((s) => s.name === name)?.dir ?? null;
  }

  private skillDetailOptions(sessionId: string | null, name: string, cwd: string | null): ReadSkillDetailOptions {
    const sid = sessionId ?? '';
    const effectiveCwd = cwd ?? (sessionId ? this.runners.get(sessionId)?.cwd ?? null : null);
    const accDir = sessionId ? this.accounts?.resolve(sessionId)?.dir ?? null : null;
    const configDir = accDir ?? baseClaudeHome();
    const modes = this.skillModes(sid, effectiveCwd);
    const ctx = sessionId ? this.contextCache.get(sessionId) ?? null : null;
    const contextSkill = ctx?.skills.find((s) => s.name === name) ?? null;
    const initSkills =
      (sessionId ? this.initSkills.get(sessionId) : null) ??
      (effectiveCwd ? this.initSkillsByCwd.get(effectiveCwd) : null) ??
      null;
    const hiddenReason = this.managedHiddenReason(name, sessionId, effectiveCwd);
    return {
      name,
      configDir,
      cwd: effectiveCwd,
      claudeJsonFile: claudeJsonPath(accDir),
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
    if (!r?.alive && this.dualFor(id) && (draft || this.drafts.has(id))) {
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
        try { await this.sessions.importTitle(id, cwd); }
        catch { console.warn('[title] migration failed', id); }
      }
      this.changed(cwd);
    }
  }

  viewed(id: string, cwd: string): void {
    // 点击查看：置顶顺延 15 分钟
    this.pins?.touch(id);
    if (this.dots.viewed(id)) this.changed(normalizeDir(cwd));
  }

  /** 源会话是自我优化 Skill 阶段会话时，让派生会话继承隐藏标记；movePointer=true 时把阶段指针与活跃跟踪切到新会话 */
  private inheritStageSession(fromId: string, toId: string, cwd: string, movePointer: boolean): boolean {
    const mark = this.store?.getSkillOptSession(fromId);
    if (!mark) return false;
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
    if (this.engineIdOf(id) !== 'claude') return this.exclusive(id, '分支', () => this.forkSession(id, cwd, targetId));
    const done = this.trackSessionWork(id);
    try { return await this.forkSession(id, cwd, targetId); }
    finally { done(); }
  }

  private async forkSession(id: string, cwd: string, targetId?: string): Promise<{ sessionId: string }> {
    const dir = normalizeDir(cwd);
    const srcProfileId = this.profileIdOf(id);
    // 分支沿用来源会话的账号：消息段的提示词缓存按组织隔离，换了账号首轮会把整段历史重写一遍
    const binding = this.knownBinding(id);
    const srcAccountId = binding && binding.engine !== 'claude'
      ? this.runners.get(id)?.accountId ?? this.sessionAccount(id)?.id ?? null
      : this.claudeForkAccountId(id);
    let nativeId: string | undefined;
    let branchId: string | undefined;
    let temporary: MainEngine | undefined;
    // 之前没补完的分支留给下次启动，本次失败只撤掉自己新建的。
    const unfinished = new Set(binding && binding.engine !== 'claude' && this.dualFor(id)
      ? this.dual!.pendingForks(id).map(({ session }) => session) : []);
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
      const config = existing?.config ?? this.configs?.get(id);
      if (!config) throw new HttpError(400, '缺少会话配置');
      const engine = existing ?? this.createEngine(id, dir, false, config, true);
      if (!engine.fork || !engine.caps.fork) throw new HttpError(400, '不支持分支');
      if (!existing) this.runners.set(id, engine);
      if (!existing && isV2(engine)) temporary = engine;
      try {
        nativeId = await engine.fork(targetId);
        if (isV2(engine)) branchId = this.dual!.forkId(id, nativeId);
      } catch (e) {
        this.dropForks(id, unfinished);
        if (temporary) await releaseUnusedSource();
        else if (!existing) await this.awaitRunnerExit(id);
        throw e;
      }
    }
    let res: { sessionId: string };
    try {
      res = branchId ? await this.sessions.fork(id, dir, targetId, branchId) : await this.sessions.fork(id, dir, targetId);
    } catch (error) {
      // 原生线程撤不掉，只撤登记，否则重启会把已经报错的分支又建出来。
      if (branchId) this.dropForks(id, unfinished);
      // Only release our own still-idle probe.
      if (temporary) await releaseUnusedSource();
      throw error;
    }
    if (nativeId && binding) this.bindFork(id, res.sessionId, { ...binding, nativeId });
    else if (this.dual && (!binding || binding.engine === 'claude')) {
      // Claude 通过本地历史分支，没有额外的 nativeId。查看上下文时也应沿用来源会话的模型和模式。
      this.bindFork(id, res.sessionId);
    }
    if (!nativeId && this.accounts && srcAccountId) this.accounts.bind(res.sessionId, srcAccountId);
    this.finishFork(id, res.sessionId, dir, srcProfileId);
    if (branchId) this.finishForkIntent(branchId);
    return res;
  }

  private bindFork(from: string, child: string, binding?: SessionEngineBinding) {
    if (binding) this.engines!.set(child, binding);
    const config = this.runners.get(from)?.config ?? this.configs?.get(from);
    if (config) this.configs?.set(child, { ...config });
  }

  /** 分支的历史和绑定都有了，登记其余附属信息。断电后可以重复执行 */
  private finishFork(from: string, child: string, dir: string, profileId = this.profileIdOf(from)) {
    this.forks?.set(child, dir, from);
    this.inheritStageSession(from, child, dir, false);
    this.profiles.bind(child, profileId);
    // 新开的分支会话自动置顶
    this.cwdOf.set(child, dir);
    this.copyNotes(from, child, dir);
    if (this.pins?.autoPin(child, dir)) this.notifySidebar();
    this.changed(dir);
  }

  private finishForkIntent(child: string) {
    // 附属信息由 StateStore 异步写入，写完才能销掉记录。
    void Promise.resolve(this.store?.idle()).then(() => {
      if (!this.shuttingDown) this.dual!.queue.store.finishIntent(child, 'fork');
    }).catch(() => { /* 保留记录，启动后再补 */ });
  }

  private dropForks(from: string, keep: ReadonlySet<string>) {
    if (this.shuttingDown || !this.dualFor(from)) return;
    try {
      for (const { session } of this.dual!.pendingForks(from)) if (!keep.has(session)) this.dropFork(session);
    } catch (error) { console.warn('[engine-v2] 撤销分支登记失败', from, error); }
  }

  private dropFork(child: string) {
    this.dual!.dropFork(child);
    this.engines?.delete(child);
  }

  /** 上次分支没建完：接着建；来源历史已经没有时撤掉登记 */
  private async recoverFork(child: string, { from, messageId, cwd }: ForkIntent) {
    const done = this.trackSessionWork(child);
    try {
      await this.sessions.fork(from, cwd, messageId, child, true);
      if (this.shuttingDown) return;
      this.finishFork(from, child, cwd);
      this.finishForkIntent(child);
    } catch (error) {
      if (error instanceof HttpError && (error.status === 404 || error.status === 400)) this.dropFork(child);
      else console.warn('[engine-v2] 分支未能补完，下次启动再试', child, error);
      this.dots.markUnread(from);
    } finally { done(); }
  }

  // ───────────── 计划：新会话执行 ─────────────

  /**
   * 计划审批卡片的「新会话执行」：中断原会话（拒掉这个 ExitPlanMode），在同一工作区新建一个 auto 会话，
   * 首条消息是计划全文 + 计划文件路径 + 原会话记录路径。原会话保持计划模式、配置不动；
   * 新会话默认沿用原账号，传 opts.account 时固定（pin）到该账号。
   */
  async planHandoff(id: string, promptId: string, opts: { account?: string } = {}): Promise<{ sessionId: string; cwd: string }> {
    const r = this.runners.get(id);
    const livePrompt = r?.promptItems().find((p) => p.id === promptId);
    let prompt: PendingPrompt | null = livePrompt ?? null;
    let fromDisk = false;
    if (!prompt && this.promptStore) {
      const persisted = this.promptStore.read(id).prompts.find((p) => p.id === promptId);
      if (persisted) {
        prompt = toPendingPrompt(persisted, { stale: true });
        fromDisk = true;
      }
    }
    if (!prompt || prompt.kind !== 'plan') throw new HttpError(409, '计划请求已失效');
    let plan = prompt.plan.trim();
    if (!plan && prompt.planFilePath) {
      try {
        plan = (await fs.promises.readFile(prompt.planFilePath, 'utf8')).trim();
      } catch { /* 读不到按空处理 */ }
    }
    if (!plan) throw new HttpError(400, '计划内容为空');
    const cwd =
      r?.cwd ??
      this.cwdOf.get(id) ??
      this.dots.getInflight(id)?.cwd ??
      this.stops?.get(id)?.cwd ??
      (await this.sessions.findCwd(id));
    if (!cwd) throw new HttpError(404, '找不到会话的工作目录');
    let transcript: string | null = null;
    try {
      transcript = (await this.sessions.locate(id, this.cwdOf.get(id) ?? cwd))?.file ?? null;
    } catch { /* 找不到就省略 */ }
    // 等磁盘期间请求可能已被回应 / 取消
    if (fromDisk) {
      if (!this.promptStore?.read(id).prompts.some((p) => p.id === promptId)) throw new HttpError(409, '计划请求已失效');
    } else if (!r || !r.promptItems().some((p) => p.id === promptId)) {
      throw new HttpError(409, '计划请求已失效');
    }

    const baseCfg = this.configs?.get(id) ?? r?.config ?? { model: 'sonnet', effort: 'medium' };
    const { permissionMode: _pm, ...base } = baseCfg;
    const config: SessionConfig = base;
    // 指定账号：在改动任何状态之前校验，失败时原会话不受影响
    const binding = this.knownBinding(id);
    const native = binding && binding.engine !== 'claude' ? { engine: binding.engine, accountId: binding.accountId } : null;
    if (native) {
      const target = opts.account ?? native.accountId;
      if (!target || !this.engineAccount?.(native.engine, target)) throw new HttpError(400, '引擎账号不可用');
    } else if (opts.account !== undefined) {
      if (!this.accounts) throw new HttpError(400, '多账号未启用');
      const check = this.accounts.validateTarget?.(opts.account);
      if (check && !check.ok) throw new HttpError(check.code, check.error);
    }
    const newId = randomUUID();
    this.plans?.upsert(id, {
      promptId,
      ...(prompt.toolUseId ? { toolUseId: prompt.toolUseId } : {}),
      status: 'handoff',
      at: this.now(),
      handoffTo: newId,
    });
    this.plans?.setOrigin(newId, {
      sessionId: id,
      ...(prompt.toolUseId ? { toolUseId: prompt.toolUseId } : {}),
    });
    this.inheritStageSession(id, newId, cwd, true);
    this.dots.clearInflight(id);
    const unpinned = !!this.pins && this.pins.kind(id) !== 'manual';
    if (unpinned) this.pins!.clear(id);
    if (fromDisk) {
      this.promptStore?.removePrompt(id, promptId);
      this.emitPrompts(id);
      this.dots.viewed(id);
    } else {
      this.handoffQuiet.add(id);
      abortSessionSecretWaiters(id);
      r!.interrupt();
    }

    if (native) {
      this.engines!.set(newId, { engine: native.engine, accountId: opts.account ?? native.accountId });
    } else if (this.accounts && opts.account !== undefined) {
      this.accounts.bind(newId, opts.account);
    } else {
      const srcAccountId = r?.accountId ?? this.accounts?.resolve?.(id)?.id ?? null;
      if (this.accounts && srcAccountId) this.accounts.bind(newId, srcAccountId);
    }
    if (this.copyNotes(id, newId, cwd)) this.queueInitNote(newId, HANDOFF_NOTES_COPIED_NOTE);
    const text = planHandoffMessage({ plan, planFilePath: prompt.planFilePath, transcript });
    this.sendInternal(newId, cwd, text, config, { isNew: true, msgId: randomUUID() });
    this.cwdOf.set(newId, cwd);
    const autoPinned = this.pins?.autoPin(newId, cwd) ?? false;
    if (autoPinned || unpinned) this.notifySidebar();
    this.changed(cwd);
    return { sessionId: newId, cwd };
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
    if (!this.dualFor(id)) return () => {};
    this.sessionWork.set(id, (this.sessionWork.get(id) ?? 0) + 1);
    return () => {
      const left = (this.sessionWork.get(id) ?? 1) - 1;
      if (left) this.sessionWork.set(id, left);
      else this.sessionWork.delete(id);
    };
  }

  private hasPendingSessionWork(id: string, ownOperations = 0) {
    return this.shuttingDown || this.handoffTransition(id) || this.activeHandoffs.has(id) ||
      this.replacingRunner.has(id) || (this.sessionWork.get(id) ?? 0) > ownOperations || this.deliveringQueue.has(id) ||
      this.pendingResume.has(id) || this.resumingSession.has(id) || this.retrying.has(id) ||
      this.pendingManualCompacts.has(id) || this.dots.isRunning(id) || !!this.dots.getInflight(id) ||
      this.hasPendingPrompt(id) || this.dual!.queue.outstanding(id) || this.hasUndeliveredPersistedQueue(id);
  }

  /** No missing projection can prove that a durable native session is a ghost. */
  private protectedGhost(id: string): boolean {
    const dual = this.dualFor(id);
    return !!dual && (this.purging.has(id) || this.hasPendingSessionWork(id) || this.hasLiveRunner(id) ||
      dual.hasOwner(id) || !!dual.local.store.get(id));
  }

  /** Called by Trash after validating the whole group and before any unlink. */
  async preparePurge(ids: readonly string[]) {
    const locked = new Set(ids.filter(id => this.dualFor(id)));
    const release = () => {
      for (const id of locked) this.purging.delete(id);
      locked.clear();
    };
    const check = (id: string, allowIdle: boolean) => {
      const runner = this.runners.get(id);
      if (this.hasPendingSessionWork(id) || (runner ? !allowIdle || !isV2(runner) || runner.status !== 'idle' ||
          runner.phase || runner.queueItems().length : this.dual!.hasOwner(id))) {
        throw new HttpError(409, '会话仍有待处理任务、排队消息或未确认投递，无法永久删除');
      }
    };
    for (const id of locked) {
      this.checkNotPurging(id);
      check(id, true);
    }
    for (const id of locked) this.purging.add(id);
    try {
      for (const id of locked) {
        const runner = this.runners.get(id);
        if (!runner || !isV2(runner)) continue;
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
          if (locked.has(id) && this.purging.has(id)) this.dual!.local.store.remove(id);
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
  forgetSession(id: string, opts?: { notify?: boolean; ghost?: boolean }): void {
    // A ghost check can race a send while awaiting the filesystem. Recheck
    // before any destructive side effects (including releasing browser tabs).
    if (this.dualFor(id) && this.replacingRunner.has(id)) throw new HttpError(409, '会话正在更换进程，无法清理');
    if (!this.purging.has(id) && ((opts?.ghost && this.protectedGhost(id)) || this.dualFor(id)?.queue.outstanding(id))) {
      throw new HttpError(409, '会话仍有原生记录或未完成的投递，无法清理');
    }
    clearTimeout(this.pendingResume.get(id));
    this.pendingResume.delete(id);
    this.turnEndListeners.delete(id);
    this.foreground.end(id);
    const handoff = this.activeHandoffs.get(id);
    if (handoff) this.endHandoff(id, handoff);
    this.drafts.delete(id);
    this.unstarted.delete(id);
    this.revertedDrafts.delete(id);
    if (!opts?.ghost) this.decisionStore?.delete(id);
    this.toolResults?.deleteSession(id);
    this.cwdOf.delete(id);
    this.clearSessionAccountCache(id);
    this.pendingInitNotes.delete(id);
    this.holdingSessions.delete(id);
    this.drainingSessions.delete(id);
    const activeSessionDrain = this.activeSessionDrains.get(id);
    if (activeSessionDrain) {
      this.activeSessionDrains.delete(id);
      activeSessionDrain.cancel();
    }
    this.drainWaiters.delete(id);
    this.drainedSessions.delete(id);
    this.forcedDrainSessions.delete(id);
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
    this.accounts?.unbind?.(id);
    this.engines?.delete(id);
    this.hostCompact.delete(id);
    if (!this.profiles.unbind(id)) this.profiles.gc();
    this.configs?.delete?.(id);
    this.waitingOf.delete(id);
    this.persistentOf.delete(id);
    this.lastPlanIds.delete(id);
    this.handoffQuiet.delete(id);
    this.plans?.forget(id);
    this.queueStore?.delete(id);
    this.promptStore?.delete(id);
    this.translationStore?.delete(id);
    abortSessionSecretWaiters(id);
    void this.delegateRecord?.deleteSession(id);
    this.store?.clearSessionState(id);
    if (opts?.notify !== false) this.notifySidebar();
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
    const engine = this.engines?.get(id).engine;
    const reason = engine !== undefined && !isEngineId(engine) ? unavailableEngineReason(engine)
      : this.missingClaudeBinding(id) ? ACCOUNT_UNAVAILABLE : null;
    if (!reason) return false;
    this.stops?.set(id, {
      kind: 'interrupted', reason,
      attempts: 0, state: 'stopped', at: this.now(),
    });
    this.dots.markUnread(id);
    return true;
  }

  private fallbackRestartInterrupted(id: string): void {
    if (this.stops && !this.stops.get(id)) {
      this.stops.set(id, {
        kind: 'interrupted',
        reason: '服务重启，这一轮没有执行完',
        attempts: 0,
        state: 'stopped',
        at: this.now(),
      });
    }
    this.dots.markUnread(id);
  }

  private fallbackResumeInterrupted(id: string, reason: ResumeReason): void {
    if (reason === 'restart') {
      this.fallbackRestartInterrupted(id);
      return;
    }
    if (this.stops && !this.stops.get(id)) {
      this.stops.set(id, {
        kind: 'interrupted',
        reason: '切换执行账号后没能自动继续',
        attempts: 0,
        state: 'stopped',
        at: this.now(),
      });
    }
    this.dots.markUnread(id);
  }

  /**
   * 续接一个停下的主会话（供服务重启恢复与切换执行账号共用）：
   * - waiting-user：不续跑、不发消息，直接返回。
   * - deliver-only（排空 outcome 为 text-done / idle）：不发续接说明，仅投递暂存队列与待送达委派通知。
   * - generating / tool-running / tool-boundary / drained：合并续接说明、extras 与未开始的暂存消息发出一轮，
   *   发出后从 queueStore 移除并 emitQueue；条件不满足或发送异常时按 reason 回退记 stop 并标未读。
   */
  async resumeSession(
    id: string,
    phase: ResumePhase,
    reason: ResumeReason,
    opts?: { cwd?: string },
  ): Promise<void> {
    if (this.purging.has(id)) return;
    const done = this.trackSessionWork(id);
    try { await this.resumeBoundSession(id, phase, reason, opts); }
    finally { done(); }
  }

  private async resumeBoundSession(id: string, phase: ResumePhase, reason: ResumeReason, opts?: { cwd?: string }) {
    if (this.activeHandoffs.has(id) || phase === 'waiting-user' ||
        this.isQuotaCompactActive(id) || this.stopUnavailableEngine(id)) return;
    if (this.shuttingDown || this.isDraining(id) || this.isHolding(id)) return;
    // 恢复出来的压缩可能已占着会话，续接消息由宿主暂存到压缩之后。
    const busy = (r?: MainEngine) => !!r && r.status !== 'idle' && !this.activeDualCompact(id);
    const existing = this.runners.get(id);
    if (busy(existing)) return;

    let cwd = opts?.cwd ?? this.cwdOf.get(id) ?? existing?.cwd;
    if (!cwd && this.sessions?.findCwd) {
      try {
        cwd = (await this.sessions.findCwd(id)) ?? undefined;
      } catch { /* ignore */ }
      if (this.activeHandoffs.has(id) || this.shuttingDown || this.isDraining(id) || this.isHolding(id) ||
          this.isQuotaCompactActive(id)) return;
      if (busy(this.runners.get(id))) return;
    }
    if (cwd) this.cwdOf.set(id, cwd);

    if (phase === 'deliver-only') {
      this.runners.get(id)?.clearHeldForRestart();
      await this.deliverRecoveredQueue(id);
      if (!this.shuttingDown && !this.isHolding(id) && !this.isDraining(id) && this.delegateJobs.has(id)) {
        void this.flushPending(id, { allowSpawn: true });
      }
      return;
    }

    if (!cwd || !dirExists(cwd)) {
      this.fallbackResumeInterrupted(id, reason);
      return;
    }
    const config = this.configs?.get(id) ?? null;
    if (!config) {
      this.fallbackResumeInterrupted(id, reason);
      return;
    }

    const dual = this.dualFor(id);
    if (dual) {
      if (dual.queue.blocked(id)) {
        if (!(await this.settleDelivery(id))) return;
        if (!dual.queue.interrupted(id)) return this.deliverRecoveredQueue(id);
      }
      // A V2 interrupted turn is recovered using its original durable id. Old
      // queue files are handed off individually, never pasted into a new prompt.
      const turnId = dual.queue.interrupted(id);
      let text = resumePromptText(phase, this.collectResumeExtras(id), reason);
      this.resumingSession.add(id);
      try {
        if (turnId) {
          const input = dual.queue.store.turnInput(id, turnId);
          const original = input.map(item => item.text).filter(Boolean).join('\n\n');
          if (original && await dual.local.evidence(id, input.map(item => item.id)) === 'absent') {
            text += `\n\n上一轮的用户消息没有写入历史，原文如下：\n${original}`;
          }
          const runner = this.recoveryRunner(id, cwd, config);
          await runner.resumeInterrupted(turnId, text, () => this.canRecover(id, runner));
          if (!this.canRecover(id, runner)) return;
        } else {
          this.sendInternal(id, cwd, text, config, { source: 'system' });
        }
        this.flushPersistedQueueBeforeSend(id, cwd, config);
      } catch {
        this.fallbackResumeInterrupted(id, reason);
      } finally {
        this.resumingSession.delete(id);
      }
      return;
    }
    const queued = this.queueStore?.read(id).filter((m) => m.state !== 'started') ?? [];
    const extras = [...this.collectResumeExtras(id), ...queued.map((m) => m.text)];
    const text = resumePromptText(phase, extras, reason);
    this.resumingSession.add(id);
    try {
      this.sendInternal(id, cwd, text, config, queued.length === 0 ? { source: 'system' } : undefined);
      if (queued.length > 0) {
        this.runners.get(id)?.clearHeldForRestart();
        this.queueStore?.removeMany(id, new Set(queued.map((m) => m.id)));
        this.emitQueue(id);
      }
    } catch {
      this.fallbackResumeInterrupted(id, reason);
    } finally {
      this.resumingSession.delete(id);
    }
  }

  /** 启动时扫描 queues/*.json：丢弃已进入 transcript 的 started 条目，按原顺序保留 pending / held */
  private cleanPersistedQueuesOnStartup(): void {
    if (!this.queueStore) return;
    for (const sid of this.queueStore.listSessions()) {
      const items = this.queueStore.read(sid);
      const kept = items.filter((m) => m.state !== 'started');
      if (kept.length !== items.length) {
        this.queueStore.write(sid, kept);
      }
    }
  }

  private canRecover(id: string, runner: MainEngine) {
    return this.runners.get(id) === runner && !this.shuttingDown && !this.isHolding(id) &&
      !this.isDraining(id) && !this.isQuotaCompactActive(id) && !this.activeHandoffs.has(id) &&
      !this.stops?.get(id)?.error;
  }

  private recoveryRunner(id: string, cwd: string, config: SessionConfig, isNew = false) {
    const existing = this.runners.get(id);
    if (existing) this.checkRunnerAccount(id, existing);
    const runner = existing ?? this.createEngine(id, cwd, isNew, config, false);
    if (!isV2(runner)) throw new Error('会话引擎已变更');
    if (!existing) this.runners.set(id, runner);
    return runner;
  }

  /** 检查会话是否存在尚未投递的持久化队列消息（pending / held） */
  private hasUndeliveredPersistedQueue(id: string): boolean {
    const dual = this.dualFor(id);
    if (dual && dual.queue.pending(id).length) return true;
    return this.queueStore?.read(id).some((m) => m.state !== 'started') ?? false;
  }

  /**
   * 无需续接的会话存在重启残留排队消息时，按原顺序恢复。V2 只在明确的恢复路径调用。
   * 第 1 条开轮消费，第 2 条及以后进入 running 状态下的 runner.send 重新落盘为 pending 并写 CLI stdin。
   */
  private async deliverRecoveredQueue(id: string): Promise<void> {
    if (await this.deliverQueue(id)) await this.resumeSession(id, 'generating', 'restart');
  }

  /** 返回 true 表示核对后发现上一轮已经开始，要改为续跑 */
  private async deliverQueue(id: string): Promise<boolean | void> {
    if (this.activeHandoffs.has(id)) return;
    if (!this.queueStore || this.deliveringQueue.has(id) || this.isQuotaCompactActive(id)) return;
    if (this.stopUnavailableEngine(id)) return;
    this.deliveringQueue.add(id);
    try {
      let cwd = this.cwdOf.get(id);
      if (!cwd && this.sessions?.findCwd) {
        try {
          cwd = (await this.sessions.findCwd(id)) ?? undefined;
          if (cwd) this.cwdOf.set(id, cwd);
        } catch { /* ignore */ }
      }
      if (!cwd || !dirExists(cwd)) return;
      if (this.activeHandoffs.has(id) || this.shuttingDown || this.isHolding(id) || this.isDraining(id) ||
          this.pendingResume.has(id) || (this.compactFlows.has(id) && !this.dualFor(id)) ||
          this.isQuotaCompactActive(id) || this.stops?.get(id)?.error) return;
      const curRunner = this.runners.get(id);
      if (curRunner && curRunner.status !== 'idle') return;
      const config = this.configs?.get(id) ?? { model: 'sonnet', effort: 'medium' };
      const dual = this.dualFor(id);
      if (dual?.queue.blocked(id)) {
        if (!(await this.settleDelivery(id))) return;
        if (dual.queue.interrupted(id)) return true;
      }
      if (dual && dual.queue.pending(id).length) {
        const runner = this.recoveryRunner(id, cwd, config);
        if (!this.canRecover(id, runner)) return;
        await runner.resumeQueue(() => this.canRecover(id, runner));
        if (!this.canRecover(id, runner)) return;
      }
      this.flushPersistedQueueBeforeSend(id, cwd, config);
    } catch {
      this.emit(id, { t: 'error', message: '恢复队列失败，未确认的消息已保留' });
    } finally {
      this.deliveringQueue.delete(id);
    }
  }

  /** 同步取出磁盘上该会话的 pending/held 消息并按原顺序送入 runner；若中途抛错，未发出的条目写回磁盘 */
  private flushPersistedQueueBeforeSend(id: string, cwd: string, config: SessionConfig, preserveBinding = false, heldIds?: ReadonlySet<string>): void {
    if (!this.queueStore) return;
    const dual = this.dualFor(id);
    const entries = this.queueStore.read(id).filter(m => heldIds ? m.state === 'held' && heldIds.has(m.id) : m.state !== 'started');
    const queued = dual ? dual.queue.unclaimed(id, this.queueStore, entries) : entries;
    if (queued.length === 0) return;
    const prevDelivering = this.deliveringQueue.has(id);
    this.deliveringQueue.add(id);
    if (!dual) this.queueStore.removeMany(id, new Set(queued.map((m) => m.id)));
    this.emitQueue(id);
    let idx = 0;
    try {
      for (; idx < queued.length; idx++) {
        const m = queued[idx]!;
        const opts = { msgId: m.id, mode: m.mode, preserveBinding: preserveBinding || !!m.auto, ...(m.source ? { source: m.source } : {}),
          ...(m.auto ? { auto: true } : {}) };
        if (heldIds && (/^\/compact(?:\s|$)/.test(m.text.trim()) || this.compactFlows.has(id))) {
          this.sendInternal(id, cwd, m.text, config, opts);
        } else this.sendToRunner(id, cwd, m.text, config, dual ? { ...opts, legacy: m } : opts);
      }
    } catch (e) {
      // 将尚未发出的条目写回磁盘，避免丢失
      const rest: QueuedMessage[] = queued.slice(idx);
      if (!dual) for (const m of rest) this.queueStore.upsert(id, m);
      this.emitQueue(id);
      this.emit(id, { t: 'error', message: e instanceof Error ? e.message : String(e) });
    } finally {
      if (!prevDelivering) this.deliveringQueue.delete(id);
    }
  }

  /**
   * 服务重启后恢复上次执行中的主会话：
   * - waiting-user：不续跑，保留原 inflight 记录（由后续计划/问答恢复逻辑处理）。
   * - 其余阶段：确认 cwd 存在且能拿到会话配置后，按 1 秒间隔错峰自动发续接消息；
   *   若该会话同时有重启前残留的 pending/held 排队消息，将续接说明与这些消息原文合成一轮发出，发出后从文件删除；
   *   条件不满足（cwd 不存在 / 拿不到配置 / 发送异常）时回退为补记「服务重启中断」stop 并标未读。
   */
  private recoverOperations() {
    const store = this.dual?.queue.store;
    if (!store) return;
    for (const { session: id, data } of store.intents<{ from: string; target: string; model?: string; effort?: Effort }>('switch')) {
      const row = store.get(id);
      if (!row || !this.dualFor(id)) continue;
      const { type, accountId } = row.account;
      if (accountId !== data.from && accountId !== data.target) continue;
      try {
        if (type === 'claude') this.accounts!.bind(id, accountId);
        else if (type === 'codex' || type === 'pi' || isAcpEngine(type)) this.engines!.set(id, { ...this.knownBinding(id), engine: type, accountId });
        else continue;
        const config = this.configs?.get(id);
        if (config && accountId === data.target && data.model) {
          this.configs?.set(id, { ...config, model: data.model, effort: data.effort ?? config.effort });
        }
        this.finishSwitchIntent(id, accountId);
      } catch { this.dots.markUnread(id); }
    }
    for (const { session: id, data } of store.intents<ForkIntent>('fork')) {
      const row = store.get(id);
      if (!row || row.account.type === 'claude') continue;
      // 历史文件可能已经可见，先绑好引擎，否则会被当成 Claude 会话打开。
      this.bindFork(data.from, id, { engine: row.account.type as EngineId, accountId: row.account.accountId, nativeId: data.nativeId });
      void this.recoverFork(id, data);
    }
    for (const { session: id } of store.intents('handoff')) this.recoverHandoff(id);
    for (const { session: id } of store.intents('rewind')) {
      const row = store.get(id);
      if (row && this.dualFor(id)) void this.recoverRewind(id, row.cwd);
    }
  }

  private finishSwitchIntent(id: string, account: string) {
    const store = this.dualFor(id)?.queue.store;
    if (!store) return;
    // Claude 绑定由 StateStore 异步写入。等待期间可能已有下一次切换。
    const intent = store.intents('switch', id)[0];
    if (!intent) return;
    void Promise.resolve(this.store?.idle()).then(() => {
      if (this.shuttingDown || store.get(id)?.account.accountId !== account) return;
      if (store.intents('switch', id)[0]?.step === intent.step) store.finishIntent(id, 'switch');
    }).catch(() => this.dots.markUnread(id));
  }

  private undelivered(id: string) {
    return !!this.stops?.get(id)?.undelivered && !!this.dualFor(id)?.queue.blocked(id);
  }

  /** 查不清引擎有没有收到：停下，由用户选重新发送或放弃 */
  private stopUndelivered(id: string) {
    const messageId = this.dualFor(id)?.queue.store.receipts.blocked(id)[0]?.item.messageId;
    if (!messageId || this.isQuotaCompactActive(id)) return;
    const cwd = this.cwdOf.get(id) ?? this.runners.get(id)?.cwd;
    this.stops?.set(id, { kind: 'fatal', reason: '上一条消息可能没有送达，请选择重新发送或放弃',
      attempts: 0, state: 'stopped', at: this.now(), ...(cwd && { cwd }), undelivered: messageId });
    this.dots.markUnread(id);
  }

  /** 结清没等到回执的投递：先查引擎自己的历史，查不清时按用户的选择办，没选就停下。 */
  private async settleDelivery(id: string, choice?: 'resend' | 'discard'): Promise<boolean> {
    const dual = this.dualFor(id);
    if (!dual) return true;
    for (;;) {
      const blocked = dual.queue.store.receipts.blocked(id);
      const first = blocked[0];
      if (!first) break;
      const { messageId } = first.item;
      const found = choice === 'discard' ? 'unknown' : await dual.local.evidence(id,
        blocked.filter(row => row.attempt === first.attempt).map(row => row.item.messageId));
      const action = found === 'present' ? 'confirm' : found === 'absent' ? 'resend' : choice;
      choice = undefined;
      const cwd = this.cwdOf.get(id) ?? dual.queue.store.get(id)?.cwd;
      if (!cwd || this.shuttingDown || this.isHolding(id) || this.isDraining(id)) return false;
      if (!action) { this.stopUndelivered(id); return false; }
      const runner = this.recoveryRunner(id, cwd, this.configs?.get(id) ?? { model: 'sonnet', effort: 'medium' });
      if (!this.canRecover(id, runner)) return false;
      if (!await runner.settleUnknown(messageId, action)) { this.stopUndelivered(id); return false; }
    }
    if (this.stops?.get(id)?.undelivered) this.stops.clear(id);
    this.emitQueue(id);
    return true;
  }

  private async resolveDelivery(id: string, messageId: string, action: 'resend' | 'discard') {
    this.checkNotPurging(id);
    const dual = this.dualFor(id);
    if (dual?.queue.store.receipts.blocked(id)[0]?.item.messageId !== messageId) throw new Error('这条消息已处理，请刷新后查看');
    if (this.retrying.has(id) || !this.isDeliveryIdle(id)) throw new Error('会话正忙，请稍后再试');
    this.retrying.add(id);
    try {
      if (!(await this.settleDelivery(id, action))) {
        if (dual.queue.store.receipts.blocked(id)[0]?.item.messageId === messageId) throw new Error('会话正忙，请稍后再试');
        return;
      }
      await this.resumeSession(id, dual.queue.interrupted(id) ? 'generating' : 'deliver-only', 'restart');
      this.restoreStaged(id);
    } finally { this.retrying.delete(id); }
  }

  /** 未决消息本身还在队列里，不能按队列为空判断空闲 */
  private isDeliveryIdle(id: string) {
    const runner = this.runners.get(id);
    return !this.activeHandoffs.has(id) && !this.activeAccountSwitches.has(id) && !this.isQuotaCompactActive(id)
      && !this.isHolding(id) && !this.isDraining(id) && (!runner || runner.status === 'idle');
  }

  /** 上一进程没来得及交给引擎的消息。必须在本进程写入新的暂存之前取。 */
  private orphanStaged?: Map<string, StagedSend[]>;
  private takeOrphans(id?: string) {
    if (!this.orphanStaged) {
      this.orphanStaged = new Map();
      for (const { session, data } of this.dual?.queue.store.intents<StagedSend>('send') ?? []) {
        const list = this.orphanStaged.get(session);
        if (list) list.push(data);
        else this.orphanStaged.set(session, [data]);
      }
    }
    return id === undefined ? undefined : this.orphanStaged.get(id);
  }

  private recoverInterrupted(): void {
    this.takeOrphans();
    if (!this.dots?.takeInflight) return;
    const store = this.dual?.queue.store;
    const entries = this.dots.takeInflight((rec) => rec.phase !== 'waiting-user')
      .filter(({ id }) => !store?.get(id));
    const pending = new Set(store?.pendingSessions());
    // 系统消息没有队列行，只留下未决收据。
    for (const item of store?.receipts.pendingSessions() ?? []) pending.add(item.sessionId);
    for (const id of this.orphanStaged?.keys() ?? []) pending.add(id);
    for (const item of store?.inflight() ?? []) {
      const id = item.sessionId;
      const row = store?.get(id);
      if (!row || row.kind !== 'chat' || row.ephemeral || !this.dualFor(id)) continue;
      pending.delete(id);
      if (row.requests?.length || this.store?.state.deleted[id]) continue;
      entries.push({ id, cwd: row.cwd, at: row.lastActiveAt, phase: item.tool ? 'tool-running' : 'generating' });
    }
    // 保留 waiting-user 记录不自动续接，但先登记其 cwd，供重启后 stale prompt 回应或 planHandoff 使用
    if (this.dots.allInflight) {
      for (const [id, rec] of Object.entries(this.dots.allInflight())) {
        if (rec.phase === 'waiting-user' && rec.cwd) this.cwdOf.set(id, rec.cwd);
      }
    }
    let delayIndex = 0;
    for (const { id, cwd, phase } of entries) {
      this.cwdOf.set(id, cwd);
      if (this.isQuotaCompactActive(id)) {
        this.dots.markUnread(id);
        continue;
      }
      if (this.stopUnavailableEngine(id)) continue;
      // 已有等待自动重试的记录（如 rate_limit / transient）：交由重试轮询按原 retryAt 触发，不抢跑
      if (this.stops?.get(id)?.state === 'waiting') {
        this.dots.markUnread(id);
        continue;
      }
      const config = this.configs?.get(id) ?? null;
      if (!dirExists(cwd) || !config) {
        this.fallbackRestartInterrupted(id);
        continue;
      }
      this.deferResume(id, delayIndex++, async () => {
        if (store?.get(id) && !store.hasAnyInflight(id)) return;
        await this.resumeSession(id, phase, 'restart', { cwd });
        this.restoreStaged(id);
      });
    }
    for (const id of pending) {
      const row = store?.get(id);
      if (!this.dualFor(id) || (!row && !store?.hasStaged(id)) || (row && (row.kind !== 'chat' || row.ephemeral || row.requests?.length))) continue;
      if (row) this.cwdOf.set(id, row.cwd);
      this.deferResume(id, delayIndex++, async () => {
        if (this.store?.state.deleted[id] || this.stops?.get(id) || this.hasLiveRunner(id)) return;
        if (row) await this.deliverRecoveredQueue(id);
        this.restoreStaged(id);
      });
    }
  }

  private restoreStaged(id: string) {
    if (!this.dualFor(id) || this.isQuotaCompactActive(id) || this.shuttingDown) return;
    const staged = this.takeOrphans(id);
    if (!staged) return;
    try {
      while (staged.length) {
        const data = staged[0]!;
        const runner = this.recoveryRunner(id, data.cwd, data.args[1], data.isNew);
        if (!this.canRecover(id, runner)) return;
        runner.resumeStaged(data);
        staged.shift();
      }
      this.orphanStaged!.delete(id);
    } catch (error) {
      this.emit(id, { t: 'error', message: error instanceof Error ? error.message : '恢复待发消息失败' });
      this.dots.markUnread(id);
    }
  }

  private deferResume(id: string, index: number, resume: () => Promise<void>) {
    if (this.pendingResume.has(id)) return;
    const timer = setTimeout(() => {
      if (this.pendingResume.get(id) !== timer) return;
      this.pendingResume.delete(id);
      if (!this.shuttingDown) void resume().catch(error => {
        if (this.shuttingDown) return;
        this.emit(id, { t: 'error', message: error instanceof Error ? error.message : '恢复会话失败' });
        this.dots.markUnread(id);
      });
    }, index * RESUME_STAGGER_MS);
    timer.unref?.();
    this.pendingResume.set(id, timer);
  }

  /** An idle session can accept input after draining, without an inflight
   * turn. Resume only that explicit restart backlog, independently of views. */
  private recoverIdleRestartQueues() {
    if (!this.dual || !this.queueStore) return;
    let index = this.pendingResume.size;
    for (const id of this.queueStore.listSessions()) {
      const dual = this.dualFor(id);
      if (!dual || this.pendingResume.has(id)) continue;
      const eligible = () => {
        if (this.store?.state.deleted[id] || this.stops?.get(id) || this.dots.getInflight(id) ||
            this.hasLiveRunner(id) || this.hasPendingPrompt(id) || this.activeHandoffs.has(id) ||
            this.activeAccountSwitches.has(id) || this.isQuotaCompactActive(id) || !this.configs?.get(id)) return false;
        const messages = this.queueStore!.read(id);
        return messages.length > 0 && messages.every(m => m.state === 'held' && m.heldReason === 'restart') &&
          !dual.queue.outstanding(id);
      };
      if (!eligible()) continue;
      this.deferResume(id, index++, async () => {
        if (eligible()) await this.resumeSession(id, 'deliver-only', 'restart');
      });
    }
  }

  /**
   * 启动对账：清理 stops 与 autoPinned 里残留的幽灵会话（jsonl 从未写出且无活进程 / 草稿 / 回收站记录）。
   * 只扫描这两类来源避免误删；若记录的 cwd 目录本身不存在（例如盘未挂载）则跳过不清理。
   */
  private reconcileGhostSessions(): void {
    if (!this.store || typeof this.sessions?.locateSync !== 'function') return;
    const st = this.store.state;
    const candidates = new Set<string>([...Object.keys(st.stops), ...Object.keys(st.autoPinned)]);
    if (candidates.size === 0) return;
    let cleaned = false;
    for (const id of candidates) {
      if (st.deleted[id] || this.hasLiveRunner(id) || this.drafts.has(id) || this.pendingResume.has(id) || this.isQuotaCompactActive(id)) continue;
      if (this.engines && !this.engines.knownEngineId(id)) continue;
      const dual = this.dualFor(id);
      if (dual && this.protectedGhost(id)) continue;
      const cwd = st.autoPinned[id]?.cwd ?? st.stops[id]?.cwd;
      if (cwd && !dirExists(cwd)) continue;
      if (this.missingClaudeBinding(id)) continue;
      let accountDir: string | null;
      try { accountDir = this.sessionAccount(id)?.dir ?? null; }
      catch { continue; } // 账号暂不可用时无法确认历史是否存在，保留记录
      if (this.sessions.locateSync(id, cwd, accountDir)) continue;
      this.forgetSession(id, { notify: false, ghost: true });
      cleaned = true;
    }
    if (cleaned) this.notifySidebar();
  }

  /** Runner 报告本轮因错误停止或进程异常退出：按规则记录并安排自动重试 */
  private onRunnerStopped(id: string, ev: RunnerStopInfo, runner = this.runners.get(id)): void {
    const quota = this.quotaCompacts.get(id);
    if (quota) {
      if (quota.snapshot.phase === 'compacting') {
        quota.failure = ev.reason.trim() || '压缩失败';
        quota.settle?.(quota.failure);
      }
      return;
    }
    if (!this.stops) return;
    const now = this.now();
    const prev = this.stops.get(id);
    // 自动重试发出的那一轮再次失败时沿用已累计的 attempts；其它情况从 0 起算
    const attempts = prev?.state === 'retrying' ? prev.attempts : 0;
    let state: StopInfo['state'];
    let retryAt: number | undefined;
    let resetsAt: number | undefined;
    if (ev.kind === 'fatal') {
      state = 'stopped';
    } else if (ev.kind === 'rate_limit') {
      const hasReset = typeof ev.resetsAt === 'number' && Number.isFinite(ev.resetsAt) && ev.resetsAt > 0;
      if (hasReset) {
        // 拿到新的 resetsAt 时不累计次数上限，等到额度重置后再试
        state = 'waiting';
        resetsAt = ev.resetsAt!;
        retryAt = resetsAt * 1000 + RATE_LIMIT_BUFFER_MS;
      } else if (attempts >= MAX_AUTO_RETRIES) {
        state = 'gave_up';
      } else {
        state = 'waiting';
        retryAt = now + RATE_LIMIT_FALLBACK_MS;
      }
    } else {
      // transient
      if (attempts >= MAX_AUTO_RETRIES) {
        state = 'gave_up';
      } else {
        state = 'waiting';
        retryAt = now + transientRetryDelay(attempts);
      }
    }
    const cwd = this.runners.get(id)?.cwd ?? this.cwdOf.get(id) ?? prev?.cwd;
    let account: string | undefined;
    let suggest: { account: string; remainPct: number } | undefined;
    if (ev.kind === 'rate_limit') {
      account = this.runners.get(id)?.accountId ?? this.sessionAccount(id)?.id ?? undefined;
      if (account && this.suggestAccount) {
        try {
          const picked = this.suggestAccount(account);
          if (picked) suggest = picked;
        } catch { /* ignore */ }
      }
    }
    const info: StopInfo = {
      kind: ev.kind,
      reason: ev.reason,
      ...(retryAt !== undefined ? { retryAt } : {}),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      ...(cwd ? { cwd } : {}),
      ...(account ? { account } : {}),
      ...(suggest ? { suggest } : {}),
      ...(ev.setup ? { setup: ev.setup } : {}),
      attempts,
      state,
      at: now,
    };
    this.stops.set(id, info);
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
  private noteQuotaTurnOk(id: string, accountId: string | null, runner: MainEngine): void {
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

  /** 判断会话当前是否满足重试的空闲条件 */
  private isSessionIdleForRetry(id: string): boolean {
    if (this.activeHandoffs.has(id)) return false;
    if (this.isQuotaCompactActive(id) || this.compactFlows.has(id)) return false;
    const r = this.runners.get(id);
    if (r) {
      if (!r.alive || r.status !== 'idle') return false;
      if (r.queueItems().length > 0) return false;
      if (r.promptItems().length > 0) return false;
    }
    const jobs = this.peekJobs(id);
    if (jobs && jobs.list().some((j) => j.state === 'running')) return false;
    if (this.dots?.hasBackground(id)) return false;
    return true;
  }

  private startRetryPoller(): void {
    if (this.retryPollRegistered || this.retryPollMs <= 0) return;
    this.retryPollRegistered = true;
    scheduler.register({
      id: 'claude.retryPoll',
      owner: 'claude',
      title: '限流/额度到期自动重试',
      group: 'session',
      lane: 'memory',
      cost: 'low',
      schedule: { kind: 'interval', everyMs: this.retryPollMs },
      run: async () => {
        await this.pollRetries();
      },
    });
  }

  /** 到点交接直接登记，其他自动动作仍需满足重试的空闲条件。 */
  async pollRetries(): Promise<void> {
    if (!this.dual) return this.pollDueRetries();
    if (this.retryPoll) return this.retryPoll;
    const work = this.pollDueRetries();
    this.retryPoll = work;
    try { await work; }
    finally { if (this.retryPoll === work) this.retryPoll = undefined; }
  }

  private async pollDueRetries(): Promise<void> {
    if (this.shuttingDown || this._draining || this._holdForRestart || !this.stops) return;
    const epoch = this.shutdownEpoch;
    const now = this.now();
    for (const { sessionId, info } of this.stops.list()) {
      if (epoch !== this.shutdownEpoch || this.shuttingDown || this._draining || this._holdForRestart) return;
      if (info.state !== 'waiting' || typeof info.retryAt !== 'number' || info.retryAt > now) continue;
      // 已经到点并失败的动作等用户重新选择，避免每次轮询重复借号。未到点的原排期仍有效。
      if (info.error && info.retryAt <= info.at) continue;
      if (this.dualFor(sessionId)) {
        await this.foreground.beforeRetry();
        if (epoch !== this.shutdownEpoch || this.shuttingDown || this._draining || this._holdForRestart) return;
        const current = this.stops.get(sessionId);
        if (!isDeepStrictEqual(current, info) || info.retryAt > this.now()) continue;
      }
      if (this.activeHandoffs.has(sessionId)) continue;
      if (this.retrying.has(sessionId)) continue;
      if (info.kind === 'rate_limit' && info.onReset === 'handoff') {
        if (this.stopUnavailableEngine(sessionId)) continue;
        await this.executeResetHandoff(sessionId, info);
        continue;
      }
      if (this.isDraining(sessionId) || this.isHolding(sessionId) || !this.isSessionIdleForRetry(sessionId)) continue;
      if (this.stopUnavailableEngine(sessionId)) continue;
      if (info.kind === 'rate_limit' && info.onReset === 'compact') {
        // 原生压缩可能耗时数分钟，不阻塞其它会话的到点动作。
        void this.executeResetCompact(sessionId, info).catch(e => console.warn('[manager] 到点压缩失败', sessionId, e));
        continue;
      }
      if (info.kind === 'rate_limit' && info.onReset === 'switch') {
        await this.executeResetSwitch(sessionId, info);
        continue;
      }
      await this.executeRetry(sessionId, info);
    }
  }

  /** 立即重试一次因错误停止的会话；无记录或会话不空闲时给客户端回 error */
  private async retryNow(client: Client, id: string): Promise<void> {
    if (!this.stops) {
      this.safeSend(client, { t: 'error', message: '未启用重试记录' });
      return;
    }
    const info = this.stops.get(id);
    if (!info) {
      this.safeSend(client, { t: 'error', message: '该会话没有停止记录' });
      return;
    }
    const res = await this.executeRetry(id, info);
    if (!res.ok) this.safeSend(client, { t: 'error', message: res.error ?? '重试失败' });
  }

  /** 取消自动重试：保留记录用于展示原因，state 置为 stopped 并去掉 retryAt */
  private retryCancel(id: string): void {
    if (!this.stops || this.isQuotaCompactActive(id)) return;
    const info = this.stops.get(id);
    if (!info) return;
    if (info.state === 'stopped' && info.retryAt === undefined) return;
    this.stops.set(id, {
      kind: info.kind,
      reason: info.reason,
      ...(info.cwd ? { cwd: info.cwd } : {}),
      ...(info.account ? { account: info.account } : {}),
      ...(info.suggest ? { suggest: info.suggest } : {}),
      ...(info.resetsAt !== undefined ? { resetsAt: info.resetsAt } : {}),
      attempts: info.attempts,
      state: 'stopped',
      at: info.at,
    });
  }

  private async executeRetry(id: string, expected: StopInfo, afterQuotaCompact = false): Promise<{ ok: boolean; error?: string }> {
    if (this.purging.has(id)) return { ok: false, error: '会话正在永久删除' };
    const epoch = this.shutdownEpoch;
    if (this.shuttingDown || this.isDraining(id) || this.isHolding(id) || !this.stops) return { ok: false, error: '服务正在关闭' };
    if (this.retrying.has(id)) return { ok: false, error: '正在重试中' };
    const dual = this.dualFor(id);
    if (dual?.queue.blocked(id)) {
      if (!this.isDeliveryIdle(id)) return { ok: false, error: '会话正在执行中，无法重试' };
      this.retrying.add(id);
      try {
        if (!(await this.settleDelivery(id))) return { ok: false, error: '上一条消息可能没有送达，请选择重新发送或放弃' };
        this.stops.clear(id);
        await this.resumeSession(id, dual.queue.interrupted(id) ? 'generating' : 'deliver-only', 'restart');
        return { ok: true };
      } finally { this.retrying.delete(id); }
    }
    if (!this.isSessionIdleForRetry(id)) return { ok: false, error: '会话正在执行中，无法重试' };
    this.retrying.add(id);
    try {
      let cwd = this.cwdOf.get(id) ?? this.runners.get(id)?.cwd ?? expected.cwd ?? this.stops.get(id)?.cwd;
      if (!cwd && this.sessions?.findCwd) {
        try {
          cwd = (await this.sessions.findCwd(id)) ?? undefined;
        } catch { /* ignore */ }
      }
      if (epoch !== this.shutdownEpoch || this.shuttingDown || this.isDraining(id) || this.isHolding(id)) {
        return { ok: false, error: '服务正在关闭或会话正在排空' };
      }
      if (cwd) this.cwdOf.set(id, cwd);
      if (!cwd) {
        if (!this.shuttingDown) {
          const latest = this.stops.get(id);
          if (latest && latest.state === expected.state) {
            this.stops.set(id, {
              kind: latest.kind,
              reason: latest.reason,
              attempts: latest.attempts,
              state: 'gave_up',
              at: this.now(),
            });
          }
        }
        return { ok: false, error: '找不到会话的工作目录' };
      }
      if (this.shuttingDown) return { ok: false, error: '服务正在关闭' };
      const latest = this.stops.get(id);
      if (!latest || latest.state !== expected.state) return { ok: false, error: '停止记录已变更' };
      if (!this.isSessionIdleForRetry(id)) return { ok: false, error: '会话正在执行中，无法重试' };
      const config = this.configs?.get(id) ?? { model: 'sonnet', effort: 'medium' };
      const retrying: StopInfo = {
        kind: latest.kind,
        reason: latest.reason,
        ...(latest.retryAt !== undefined ? { retryAt: latest.retryAt } : {}),
        ...(latest.resetsAt !== undefined ? { resetsAt: latest.resetsAt } : {}),
        cwd,
        attempts: latest.attempts + 1,
        state: 'retrying',
        at: this.now(),
      };
      // 切回后引擎可能在 send 内立即报告新限额，不能覆盖新记录或提前释放暂存消息。
      if (afterQuotaCompact) this.stops.set(id, retrying);
      this.sendInternal(id, cwd, retryPromptText(latest.kind), config, {
        source: 'system', ...(afterQuotaCompact && { skipCompactCheck: true, afterQuotaCompact }),
      });
      if (!afterQuotaCompact) this.stops.set(id, retrying);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      this.retrying.delete(id);
    }
  }

  private recordPlanAutoApproved(id: string, promptId: string, toolUseId?: string): void {
    this.plans?.upsert(id, {
      promptId,
      ...(toolUseId ? { toolUseId } : {}),
      status: 'approved',
      auto: true,
      at: this.now(),
    });
    const cwdOfSession = this.cwdOf.get(id) ?? this.runners.get(id)?.cwd;
    if (cwdOfSession) this.changed(cwdOfSession);
  }

  // ───────────── 关闭 ─────────────

  /** 优雅关闭：清理重试轮询、关闭所有进程并等待退出（最多 timeoutMs）。 */
  async shutdown(timeoutMs = 4000): Promise<void> {
    // 静默中止所有委派任务（保留磁盘上的 running 状态，下次启动时据此报告中断）
    this.shuttingDown = true;
    this.shutdownEpoch++;
    this.foreground.close();
    this.subagentAccountsStopped = true;
    this.subagentAccountsQueued = false;
    this.lastSubagentAccounts = undefined;
    for (const [id, active] of this.activeHandoffs) this.endHandoff(id, active);
    for (const quota of this.quotaCompacts.values()) {
      quota.cancelled = '服务正在关闭';
      quota.settle?.(quota.cancelled);
    }
    this.autoTitle?.stop();
    if (this.retryPollRegistered) {
      scheduler.unregister('claude.retryPoll');
      this.retryPollRegistered = false;
    }
    this.turnEndListeners.clear();
    for (const t of this.pendingResume.values()) clearTimeout(t);
    this.pendingResume.clear();
    for (const entry of this.compactPrompts.values()) this.clearCompactPromptTimer(entry);
    this.compactPrompts.clear();
    this.pendingManualCompacts.clear();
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
      // startServer disposes its runtime after this method returns. A late
      // exit must not spawn another CLI while the account services close.
      if (!this.dual) this.shuttingDown = false;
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
    if (!active) return null;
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
      this.compactPrompts.has(id) ||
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
    this.compression.forget(id);
    this.idleWatch.forget(id);
    this.idleTurns.delete(id);
    this.learnedToolTokens.delete(id);
    this.announced.delete(id);
    this.dismissCompactPrompt(id, false);
    this.pendingManualCompacts.delete(id);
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
    const api = this.resolveApi(accountId, dir);
    return {
      api: !!api,
      models: api?.models ?? null,
      cliModels: this.accountModels?.cliModels?.(accountId) ?? null,
    };
  }

  private updateHandoff(id: string, active: ActiveHandoff, info: HandoffProgress): void {
    if (this.activeHandoffs.get(id) !== active) return;
    active.info = info;
    this.emit(id, { t: 'handoff', sessionId: id, info });
  }

  /** 按请求身份释放。旧的换号回调或投递不能结束用户重试的另一轮交接。 */
  private endHandoff(id: string, active: ActiveHandoff, info?: HandoffProgress): void {
    if (this.activeHandoffs.get(id) !== active) return;
    this.activeHandoffs.delete(id);
    this.releaseHandoffPause(id, active);
    active.jobs.endWrapUp();
    this.finishHandoff(id, active);
    active.wake?.();
    if (!info) return; // 会话已删除或服务正在关闭
    if (info !== active.info) this.emit(id, { t: 'handoff', sessionId: id, info });
    active.info = info;
    if (this.shuttingDown || this.isDraining(id) || this.isHolding(id)) return;
    // 交接期间的消息仍在原队列。失败时委派结果也仍处于 pending，沿原有路径补投。
    const dual = this.dualFor(id);
    const runner = this.runners.get(id);
    // 引擎里的旧消息排在前面，先放行。没有进程时走启动恢复那条路。
    if (dual && runner) runner.clearHeldForRestart();
    if (dual && !runner) {
      void this.deliverRecoveredQueue(id).then(() => this.restoreStaged(id));
    } else if (active.deferred) {
      const config = this.configs?.get(id) ?? this.runners.get(id)?.config ?? this.sessionDefaults() ?? { model: 'sonnet', effort: 'medium' };
      this.flushPersistedQueueBeforeSend(id, active.cwd, config, false, active.heldIds);
    }
    if (dual && runner) this.restoreStaged(id);
    void this.flushPending(id, { allowSpawn: true });
  }

  private saveHandoff(id: string, active: ActiveHandoff, step: HandoffStep) {
    const data: HandoffIntent = { cwd: active.cwd, writer: active.writerMessageId, msgId: active.msgId, toId: active.toId,
      notifications: active.notifications };
    this.dualFor(id)?.queue.store.intent(id, 'handoff', step, data);
  }

  /** 委派结果的确认是异步落盘的，写完才能清记录，否则断电后会重复提醒。 */
  private finishHandoff(id: string, active: ActiveHandoff) {
    const store = this.dualFor(id)?.queue.store;
    const intent = store?.intents('handoff', id)[0];
    if (!store || !intent || this.shuttingDown) return;
    if (intent.step !== 'done') return store.finishIntent(id, 'handoff');
    void active.jobs.flushPersist().then(() => {
      if (this.shuttingDown || this.activeHandoffs.has(id)) return;
      if (store.intents('handoff', id)[0]?.step === 'done') store.finishIntent(id, 'handoff');
    }).catch(() => {}); // 没写成就留着，下次启动再确认一次
  }

  private clearLostHandoff(id: string) {
    if (!this.lostHandoffs.delete(id)) return;
    this.dualFor(id)?.queue.store.finishIntent(id, 'handoff');
    this.emit(id, { t: 'handoff', sessionId: id, info: null });
  }

  /**
   * 重启后收尾。以信箱里有没有交接说明为准：没有就恢复成普通会话，提示重新发起；有就等它送达再确认，不再新建。
   * 信箱可能先于启动恢复开始投递，两处都会调用，重复调用无害。
   */
  private recoverHandoff(id: string): void {
    const store = this.dualFor(id)?.queue.store;
    const intent = store?.intents<HandoffIntent>('handoff', id)[0];
    if (!store || !intent || this.activeHandoffs.has(id) || this.lostHandoffs.has(id)) return;
    const { step, data } = intent;
    if (step !== 'lost' && data.writer) this.dropHandoffTurn(id, data.writer);
    const mail = step === 'sending' && data.msgId ? this.handoffMail?.(data.msgId) : undefined;
    if (step === 'done' || mail) {
      this.cwdOf.set(id, data.cwd);
      const held = this.queueStore?.read(id).filter(m => m.state === 'held' && m.heldReason === 'restart') ?? [];
      const active: ActiveHandoff = {
        jobs: this.jobsFor(id), cwd: data.cwd, heldIds: new Set(held.map(m => m.id)), deferred: held.length > 0,
        info: { state: 'preparing' }, recovered: true, writerEnded: true, writerMessageId: data.writer,
        msgId: data.msgId, toId: data.toId, notifications: data.notifications,
      };
      this.activeHandoffs.set(id, active);
      if (step === 'done' || mail === 'done') this.handoffDelivery(id, data.msgId!, data.toId!);
      else if (mail !== 'pending') this.failHandoff(id, active, mail!.error);
      return;
    }
    if (step !== 'lost') {
      store.intent(id, 'handoff', 'lost', { cwd: data.cwd });
      this.dots.markUnread(id);
    }
    this.lostHandoffs.add(id);
  }

  /** 断电时没做完的整理回合直接丢掉：续跑可能再新建一个会话。 */
  private dropHandoffTurn(id: string, writer: string) {
    const store = this.dualFor(id)!.queue.store;
    const staged = this.takeOrphans(id)?.filter(item => item.args[2] !== writer);
    if (staged?.length) this.orphanStaged!.set(id, staged);
    else this.orphanStaged!.delete(id);
    store.transaction(() => {
      store.finishIntent(id, 'send', writer);
      for (const { attempt, item } of store.receipts.blocked(id)) {
        if (item.messageId === writer) store.receipts.resolve(id, attempt, 'discard');
      }
      const turns = [...store.inflight()].filter(item => item.sessionId === id && store.turnInput(id, item.turnId).some(input => input.id === writer));
      for (const { turnId } of turns) store.finishInflight(id, turnId);
    });
  }

  private failHandoff(id: string, active: ActiveHandoff, error: string): void {
    this.endHandoff(id, active, { state: 'failed', error });
  }

  cancelHandoff(id: string): boolean {
    const active = this.activeHandoffs.get(id);
    if (active?.info.state !== 'wrapping') return false;
    this.endHandoff(id, active, { state: 'cancelled' });
    return true;
  }

  private handoffTurnEnded(id: string, runner: MainEngine, info?: TurnEndInfo): void {
    const active = this.activeHandoffs.get(id);
    if (!active) return;
    active.wake?.();
    if (active.writer !== runner) return;
    active.writerEnded = true;
    if (active.info.state === 'done') this.endHandoff(id, active, active.info);
    else if (!active.sending && active.pending) {
      this.failHandoff(id, active, info?.interrupted ? '交接整理已取消' :
        info?.failureReason || '整理轮已结束，未发送交接说明');
    }
    // 信箱可能还在投递。只有实际新建成功才确认委派结果并发送 done。
  }

  private handoffDelivery(id: string, msgId: string, newSessionId: string, error?: string): void {
    this.recoverHandoff(id);
    const active = this.activeHandoffs.get(id);
    if (!(active?.writer || active?.recovered) || active.pending || (active.msgId && active.msgId !== msgId)) return;
    if (error) return this.failHandoff(id, active, error);
    active.msgId = msgId;
    active.toId = newSessionId;
    this.saveHandoff(id, active, 'done');
    active.jobs.ackNotification(active.notifications ?? [], newSessionId);
    this.updateHandoff(id, active, { state: 'done', newSessionId });
    // 整理轮若还在执行，继续防止同轮第二次新建。
    if (active.writerEnded) this.endHandoff(id, active, active.info);
  }

  /** 本机信箱投递时目标已失效，重复分发同一个目标无法恢复。临时故障仍由信箱重试。 */
  rejectHandoffDelivery(id: string, msgId: string, toId: string, error: unknown): boolean {
    const invalidTarget = error instanceof EngineUnavailableError || (error instanceof HttpError &&
      ([400, 404, 410].includes(error.status) || (error.status === 409 && error.message === ACCOUNT_UNAVAILABLE)));
    if (!invalidTarget) return false;
    this.handoffDelivery(id, msgId, toId, error.message);
    return true;
  }

  /** 换号、已有压缩和重启排空自己完成清理，交接跟随完成事件继续。 */
  private handoffTransition(id: string): boolean {
    return this.activeAccountSwitches.has(id) || this.isDraining(id) || this.isHolding(id) ||
      this.isQuotaCompactActive(id) || this.compactFlows.has(id) ||
      (this.runners.get(id)?.status === 'running' && this.compression.snapshot(id)?.phase === 'compact');
  }

  private dualHandoffConflict(id: string): string | undefined {
    const dual = this.dualFor(id);
    if (!dual) return;
    // 刚发出、还在等回执的会自己结清。没有进程在等，或已经停下让用户选的，才算查不清。
    if (this.undelivered(id) || (dual.queue.blocked(id) && !this.runners.get(id)?.alive)) return '上次投递尚未确认，暂时无法交接';
  }

  /** 引擎还在执行，或还有没暂扣住的消息会抢在整理指令前面 */
  private handoffBusy(id: string): boolean {
    const runner = this.runners.get(id);
    return runner?.status === 'running' || runner?.status === 'starting' || this.handoffUnsettled(id);
  }

  private handoffUnsettled(id: string): boolean {
    const queue = this.dualFor(id)?.queue;
    return !!queue && !!this.runners.get(id) && (queue.blocked(id) ||
      (queue.store.hasStaged(id) && !this.takeOrphans(id)) || queue.pending(id).some(item => !item.held));
  }

  /** 已经排队的消息留在原会话，可撤回，不能在整理前抢开下一轮。 */
  private holdHandoffQueue(id: string, active: ActiveHandoff): void {
    const card = this.dismissCompactPrompt(id);
    const cardIds = new Set(card?.held.map(m => m.id));
    const manual = this.pendingManualCompacts.get(id);
    if (manual && this.queueStore) {
      this.pendingManualCompacts.delete(id);
      this.compression.dismiss(id, true);
      cardIds.add(manual.id);
    }
    this.reclaimRunnerStdinQueued(id, this.runners.get(id));
    for (const item of this.queueStore?.read(id) ?? []) {
      if (item.state !== 'held' || active.heldIds.has(item.id)) continue;
      if (cardIds.has(item.id)) this.queueStore?.upsert(id, { ...item, heldReason: 'restart' });
      else if (item.heldReason !== 'restart') continue;
      active.heldIds.add(item.id);
      active.deferred = true;
    }
    if (active.deferred) this.emitQueue(id);
  }

  private releaseHandoffPause(id: string, active: ActiveHandoff): void {
    const runner = active.pausing;
    active.pausing = undefined;
    if (!runner || this.runners.get(id) !== runner || this.isDraining(id)) return;
    runner.setDraining(false);
    if (!isV2(runner)) runner.clearHeldForRestart();
  }

  /** 等待两个独立事件：主轮停在工具边界、最后一个委派自然结束。不等空闲时长，不强停。 */
  private async waitForHandoff(id: string, active: ActiveHandoff, delivering = false): Promise<void> {
    while (this.activeHandoffs.get(id) === active) {
      const conflict = this.dualHandoffConflict(id);
      if (conflict) throw new HttpError(409, conflict);
      const replacing = !delivering && this.replacingRunner.get(id);
      if (!replacing && !this.handoffTransition(id)) {
        const r = this.runners.get(id);
        const busy = this.handoffBusy(id);
        if (r && busy && (active.pausing !== r || !r.draining)) {
          active.pausing = r;
          if (r.queueItems().some(q => !q.held)) this.holdHandoffQueue(id, active);
          // 复用引擎的安全点，不进入换号/重启的超时强制排空流程。
          r.setDraining(true, 'handoff');
        }
        if (!activeDelegates(active.jobs.list())) {
          r?.settleWaiting?.();
          if (!r || r.status === 'exited' || !busy) {
            this.releaseHandoffPause(id, active);
            return;
          }
        }
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>(resolve => {
        active.wake = resolve;
        if (replacing) void replacing.then(resolve, resolve);
        // 投递结清、消息暂扣和压缩收尾没有唤醒事件。
        if (this.handoffUnsettled(id) || this.activeDualCompact(id)) timer = setTimeout(resolve, 100);
      });
      clearTimeout(timer);
      active.wake = undefined;
    }
  }

  startHandoff(id: string, req: HandoffPref): Promise<SwitchAccountResult & { wrapping?: number }> {
    return this.handoffSession(id, req, { background: true });
  }

  /** 一次交接只占用一个原会话，重复触发复用当前进度。 */
  async handoffSession(
    id: string,
    req: HandoffPref,
    opts: HandoffOptions = {},
  ): Promise<SwitchAccountResult & { wrapping?: number }> {
    if (this.purging.has(id)) return { ok: false, error: '会话正在永久删除', code: 409 };
    if (this.exclusiveOps.has(id)) return { ok: false, error: `会话正在${this.exclusiveOps.get(id)}`, code: 409 };
    const done = this.trackSessionWork(id);
    try { return await this.beginHandoff(id, req, opts); }
    finally { done(); }
  }

  private async beginHandoff(id: string, req: HandoffPref, opts: HandoffOptions): Promise<SwitchAccountResult & { wrapping?: number }> {
    if (!this.accounts) return { ok: false, error: '多账号未启用', code: 400 };
    if (this.shuttingDown) return { ok: false, error: '服务正在关闭', code: 409 };
    const cwd = this.cwdOf.get(id) ?? this.runners.get(id)?.cwd ?? this.stops?.get(id)?.cwd ?? await this.sessions.findCwd(id);
    if (!cwd) return { ok: false, error: '会话不存在', code: 404 };
    const existing = this.activeHandoffs.get(id);
    if (existing) return existing.info.state === 'wrapping'
      ? { ok: true, wrapping: existing.info.remaining ?? 0 } : { ok: true };
    const engine = this.engineIdOf(id);
    const conflict = this.dualHandoffConflict(id);
    if (conflict) return { ok: false, code: 409, error: conflict };
    if (req.organize.engine !== undefined && req.organize.engine !== engine) {
      return { ok: false, error: '整理引擎必须与原会话一致', code: 400 };
    }
    const runner = this.runners.get(id);
    const fromAccount = runner?.accountId ?? this.sessionAccount(id)?.id;
    if (!fromAccount) return { ok: false, code: 410, error: '原账号不可用' };
    if (!this.handoffTransition(id)) {
      try {
        if (runner) this.checkRunnerAccount(id, runner);
        else this.requireSessionBinding(id);
      } catch { return { ok: false, code: 409, error: ACCOUNT_UNAVAILABLE }; }
    }

    // 在异步读模型表之前占位。校验失败也走同一条释放路径，不改变原主轮或子代理。
    const jobs = this.jobsFor(id);
    const total = activeDelegates(jobs.list());
    const active: ActiveHandoff = {
      jobs, cwd, heldIds: new Set(opts.compactHeld?.map(h => h.id)),
      info: { state: 'wrapping', total, remaining: total },
    };
    jobs.beginWrapUp();
    this.activeHandoffs.set(id, active);
    const choices = [req.organize, req.target];
    const loaded = new Set<string>();
    const validate = (): SwitchAccountResult => {
      for (const choice of choices) {
        const e = choice.engine ?? engine;
        const valid = this.validateHandoffChoice(e, choice, id);
        if (!valid.ok) return valid;
        const key = e + ':' + choice.account;
        if (loaded.has(key) && !this.modelLists.get(key)?.length) return { ok: false, code: 400, error: '模型不可用' };
      }
      return { ok: true };
    };
    try {
      for (const choice of choices) {
        const e = choice.engine ?? engine;
        const key = e + ':' + choice.account;
        if (e === 'claude' || loaded.has(key) || this.engineAccount?.(e, choice.account)?.id !== choice.account) continue;
        if (!this.hasModelLoader(e)) continue;
        loaded.add(key);
        await this.engineList(choice.account, false, e);
        if (this.activeHandoffs.get(id) !== active) return { ok: false, code: 409, error: '交接已取消' };
      }
      const valid = validate();
      if (!valid.ok) {
        this.failHandoff(id, active, valid.error);
        return valid;
      }
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.failHandoff(id, active, error);
      return { ok: false, code: 400, error };
    }

    const run = async (): Promise<SwitchAccountResult> => {
      try {
        this.lostHandoffs.delete(id);
        this.saveHandoff(id, active, 'wrapping');
        this.idleWatch.cancel(id);
        this.holdHandoffQueue(id, active);
        const current = this.runners.get(id);
        if (current && isV2(current) && this.compactFlows.has(id)) await current.holdForHandoff(); // 压完不放行排队的消息
        if (active.info.remaining || this.handoffBusy(id) || this.replacingRunner.has(id) || this.handoffTransition(id)) {
          this.updateHandoff(id, active, active.info);
          await this.waitForHandoff(id, active);
          if (this.activeHandoffs.get(id) !== active) return { ok: false, code: 409, error: active.info.error ?? '交接已取消' };
          const valid = validate();
          if (!valid.ok) throw new Error(valid.error);
        }
        const conflict = this.dualHandoffConflict(id);
        if (conflict) throw new HttpError(409, conflict);
        this.updateHandoff(id, active, { state: 'preparing' });
        const result = await this.prepareHandoff(id, cwd, req, fromAccount, active, opts);
        if (!result.ok) this.failHandoff(id, active, result.error);
        return result;
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        this.failHandoff(id, active, error);
        return { ok: false, error, code: 409 };
      }
    };
    const result = run();
    return opts.background && active.info.state === 'wrapping' ? { ok: true, wrapping: active.info.remaining ?? 0 } : result;
  }

  private async prepareHandoff(
    id: string, cwd: string, req: HandoffPref, fromAccount: string, active: ActiveHandoff,
    opts: HandoffOptions,
  ): Promise<SwitchAccountResult> {
    const stop = this.stops?.get(id);
    if (stop?.state === 'waiting') this.retryCancel(id);
    const org = req.organize;
    // 等待期间可能完成一次已在进行的换号。用实际账号决定是否还需切换。
    const currentAccount = this.runners.get(id)?.accountId ?? this.sessionAccount(id)?.id;
    if (org.account === currentAccount) {
      this.applyModelToSession(id, org.account, org.model, org.effort);
    } else {
      const r = await this.performAccountSwitch(id, org.account, { model: org.model, ...(org.effort ? { effort: org.effort } : {}) });
      if (!r.ok) return r;
      if (this.activeHandoffs.get(id) !== active) return { ok: false, code: 409, error: '交接已取消' };
    }
    this.cwdOf.set(id, cwd);
    active.pending = { ...req.target };
    const config = this.configs?.get(id) ?? this.runners.get(id)?.config ?? this.sessionDefaults() ?? { model: org.model, effort: org.effort ?? 'medium' };
    const digest = active.jobs.handoffDigest();
    active.notifications = digest?.notifications;
    const heldTexts = opts.compactHeld ? this.remainingCompactHeld(id, opts.compactHeld).map(h => h.text) : opts.heldTexts;
    // 目标 id 和 cwd 要到 session_send 才确定，不能提前复制，否则会漏掉整理轮的补记。
    const items = this.decisionsOf(id);
    const handoffText = buildHandoffInstruction(items, heldTexts, digest?.text, items.length ? { notesCopied: true } : undefined);
    this.sendInternal(id, cwd, handoffText, config, { source: 'system', skipCompactCheck: true, handoff: active });
    // 交接指令已发出：停止记录（原请求）不再需要，新一轮若再次失败会重新记录
    this.stops?.clear(id);
    if (opts.record !== false) {
      try {
        this.onHandoffStarted?.(handoffPrefKey(this.engineIdOf(id), fromAccount), { organize: { ...req.organize }, target: { ...req.target } });
      } catch { /* 记录失败不影响交接 */ }
    }
    return { ok: true };
  }

  /**
   * 到点交接的设置：取该账号的交接记忆（停止提示条「设置」保存的，或上次手动交接记下的），某组失效时落到默认：
   * 整理用 = 原账号 + 会话当前模型，新会话用 = 原账号 + 该账号默认模型
   */
  private resetHandoffRequest(id: string, fromAccount: string): HandoffPref {
    const cur = this.configs?.get(id) ?? this.runners.get(id)?.config ?? this.sessionDefaults() ?? { model: 'sonnet', effort: 'medium' };
    let organize: HandoffChoice = { account: fromAccount, model: cur.model, effort: cur.effort };
    const def = this.defaultConfigForAccount(id, fromAccount);
    let target: HandoffChoice = { account: fromAccount, model: def.model, effort: def.effort };
    const engine = this.engineIdOf(id);
    const saved = this.handoffPrefOf?.(handoffPrefKey(engine, fromAccount)) ?? null;
    if (saved && (saved.organize.engine ?? engine) === engine && this.validateHandoffChoice(engine, saved.organize, id).ok) organize = { ...saved.organize };
    if (saved && this.validateHandoffChoice(saved.target.engine ?? engine, saved.target, id).ok) target = { ...saved.target };
    return { organize, target };
  }

  /** 额度重置到点、用户选了「原账号开新会话继续」：改为执行交接，不重试原请求；失败时 stop 转为 stopped 并写明原因 */
  private async executeResetHandoff(id: string, expected: StopInfo): Promise<void> {
    if (this.retrying.has(id) || !this.stops) return;
    this.retrying.add(id);
    try {
      const latest = this.stops.get(id);
      if (!latest || latest.state !== 'waiting' || latest.onReset !== 'handoff') return;
      const fromAccount = latest.account ?? expected.account ?? this.accounts?.resolve(id).id ?? 'default';
      // 到点动作只消费一次，等待过程中取消交接后，下一轮轮询不能重新发起。
      this.retryCancel(id);
      let error: string | null = null;
      try {
        const r = await this.handoffSession(id, this.resetHandoffRequest(id, fromAccount), { record: false, background: true });
        if (!r.ok) error = r.error;
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      if (error !== null) {
        const now = this.stops.get(id) ?? latest;
        this.stops.set(id, {
          kind: now.kind,
          reason: `交接失败：${error}`,
          ...(now.cwd ? { cwd: now.cwd } : {}),
          ...(now.account ? { account: now.account } : {}),
          ...(now.resetsAt !== undefined ? { resetsAt: now.resetsAt } : {}),
          attempts: now.attempts,
          state: 'stopped',
          at: this.now(),
        });
      }
    } finally {
      this.retrying.delete(id);
    }
  }

  /** 额度重置到点、用户选了「切换账号执行」：切到剩余额度最多的账号并重跑原请求；失败时 stop 转为 stopped 并写明原因 */
  private async executeResetSwitch(id: string, expected: StopInfo): Promise<void> {
    if (this.retrying.has(id) || this.activeAccountSwitches.has(id) || !this.stops) return;
    const latest = this.stops.get(id);
    if (!latest || latest.state !== 'waiting' || latest.onReset !== 'switch') return;
    const fromAccount = latest.account ?? expected.account ?? this.accounts?.resolve(id).id ?? 'default';
    const markFailed = (error: string): void => {
      const now = this.stops?.get(id) ?? latest;
      this.stops?.set(id, {
        kind: now.kind,
        reason: `切换账号失败：${error}`,
        ...(now.cwd ? { cwd: now.cwd } : {}),
        ...(now.account ? { account: now.account } : {}),
        ...(now.resetsAt !== undefined ? { resetsAt: now.resetsAt } : {}),
        attempts: now.attempts,
        state: 'stopped',
        at: this.now(),
      });
    };
    const pick = this.suggestAccount?.(fromAccount) ?? null;
    if (!pick) {
      markFailed('没有其它可用账号');
      return;
    }
    let error: string | null = null;
    try {
      const conf = this.defaultConfigForAccount(id, pick.account);
      const r = await this.switchSessionAccount(id, pick.account, {
        model: conf.model,
        effort: conf.effort,
        run: true,
      });
      if (!r.ok) error = r.error;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    if (error === null && !this.retrying.has(id) && this.stops.get(id)?.state === 'waiting') {
      error = '会话当前无法立即执行';
    }
    if (error !== null) markFailed(error);
  }

  isQuotaCompactActive(id: string): boolean {
    if (this.quotaCompacts.has(id)) return true;
    // 服务可在代理就绪、startRecovery 执行之前接收 HTTP / WS 请求。
    if (this.recoveryStarted) return false;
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

  private async retryCompact(client: Client, id: string, target: CompactTarget): Promise<void> {
    try {
      const info = this.stops?.get(id);
      const result = info ? await this.executeQuotaCompact(id, info, target) : { ok: false, error: '该会话没有停止记录' };
      if (!result.ok) this.safeSend(client, { t: 'error', message: result.error ?? '压缩失败' });
    } catch (e) {
      this.safeSend(client, { t: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }

  private async executeResetCompact(id: string, expected: StopInfo): Promise<void> {
    const info = this.stops?.get(id);
    if (!info || info.at !== expected.at || info.state !== 'waiting' || info.onReset !== 'compact') return;
    if (!info.onResetCompact) {
      this.stops!.set(id, { ...info, error: '缺少压缩账号或模型', at: this.now() });
      return;
    }
    await this.executeQuotaCompact(id, info, info.onResetCompact);
  }

  private async executeQuotaCompact(id: string, expected: StopInfo, target: CompactTarget): Promise<{ ok: boolean; error?: string }> {
    if (this.shuttingDown || this.isDraining(id) || this.isHolding(id) || this.activeAccountSwitches.has(id)
        || this.retrying.has(id) || this.replacingRunner.has(id) || this.pendingResume.has(id)
        || this.pendingManualCompacts.has(id) || !this.isSessionIdleForRetry(id) || this.hasPendingPrompt(id)) {
      return { ok: false, error: '会话正在执行中，无法压缩' };
    }
    const stop = this.stops?.get(id);
    if (!this.stops || !stop || stop.kind !== 'rate_limit' || stop.state !== 'waiting' || stop.at !== expected.at) {
      return { ok: false, error: '只有等待额度重置的会话可以压缩后继续执行' };
    }
    const invalid = this.checkCompactTarget(id, target);
    const config = this.configs?.get(id) ?? this.runners.get(id)?.config;
    if (invalid || !config) {
      const error = invalid ?? '缺少原会话配置';
      this.stops.set(id, { ...stop, error, at: this.now() });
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
    const original: StopInfo = { ...stop, error: undefined };
    this.idleWatch.cancel(id);
    this.stops.set(id, { ...original, state: 'compacting', quotaCompact: snapshot });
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
      if (this.isDraining(id) || this.isHolding(id) || this.shuttingDown) throw new Error('服务正在关闭');
      const selected = this.configs?.get(id);
      if (this.sessionAccount(id)?.id !== target.account || selected?.model !== target.model) throw new Error('压缩账号或模型不可用');
      snapshot.phase = 'compacting';
      this.stops.set(id, { ...original, state: 'compacting', quotaCompact: snapshot });
      const result = await new Promise<string | undefined>(resolve => {
        const timer = setTimeout(() => runtime.settle?.('压缩超时'), QUOTA_COMPACT_TIMEOUT_MS);
        timer.unref?.();
        runtime.settle = reason => {
          clearTimeout(timer);
          runtime.settle = undefined;
          resolve(reason);
        };
        try {
          if (this.dualFor(id)) {
            void this.recoveryRunner(id, cwd, selected).startQuotaCompact()
              .catch(e => runtime.settle?.((e instanceof Error ? e.message : String(e)) || '无法启动压缩'));
          } else this.startDirectCompact(id, { cwd, config: selected, held: [] });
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
      const current = this.dualFor(id)?.queue.store.get(id)?.account.accountId ??
        (originalBinding.kind === 'engine' ? this.engines?.get(id).accountId : this.accounts?.boundAccount?.(id));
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
          if (!bound || this.accounts?.boundAccount?.(id) === target.account) this.accounts?.unbind?.(id);
          if (bound) this.accounts?.bind(id, bound);
        } else {
          const nativeId = restored && this.engines?.get(id).nativeId;
          this.engines!.set(id, { ...originalBinding.binding, ...(nativeId && { nativeId }) });
        }
      } finally {
        this.configs?.set(id, originalConfig);
        this.broadcast({ t: 'session.config', sessionId: id, config: originalConfig, account: originalAccount });
        this.notifySidebar();
      }
    }
    if (this.sessionAccount(id)?.id !== originalAccount) throw new Error('原账号已不可用或默认账号已改变');
  }

  private async finishQuotaCompact(id: string, stop: StopInfo, runtime: QuotaCompactRuntime, error?: string) {
    const { snapshot } = runtime;
    snapshot.phase = 'switching-back';
    this.stops!.set(id, { ...stop, state: 'compacting', quotaCompact: snapshot });
    try {
      await this.restoreQuotaCompact(id, snapshot, !error);
      error = runtime.cancelled ?? error;
    } catch (e) {
      error = '切回原账号失败：' + (e instanceof Error ? e.message : String(e));
      console.warn('[manager] 额度压缩', id, error);
    } finally {
      this.quotaCompacts.delete(id);
      this.activeHandoffs.get(id)?.wake?.();
    }
    const restored: StopInfo = { ...stop, state: 'waiting', quotaCompact: undefined, error, ...(error && { at: this.now() }) };
    this.stops!.set(id, restored);
    if (error) return { ok: false, error };
    if (this.activeHandoffs.has(id)) return { ok: true };
    const result = await this.executeRetry(id, restored, true);
    if (!result.ok) {
      const current = this.stops!.get(id);
      if (current?.state === 'retrying' || (current?.state === 'waiting' && current.at === restored.at)) {
        this.stops!.set(id, { ...restored, error: result.error || '续跑失败', at: this.now() });
      }
    }
    return result;
  }

  private recoverQuotaCompacts(): void {
    for (const { sessionId: id, info } of this.stops?.list() ?? []) {
      // 代理就绪前 WS 可能已经接受了本次进程中的新操作。
      if (this.quotaCompacts.has(id) || (!info.quotaCompact && info.state !== 'compacting')) continue;
      if (!info.quotaCompact) {
        this.stops!.set(id, { ...info, state: 'waiting', error: '服务重启时缺少压缩快照，请检查账号', at: this.now() });
        continue;
      }
      const runtime = { snapshot: info.quotaCompact };
      this.quotaCompacts.set(id, runtime);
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
        return { ok: false, error: '压缩账号模型列表不可用', code: 400 };
      }
      this.stops!.set(id, { ...rest, onReset: action, onResetCompact: compact });
    } else if (action === 'retry' || action === 'handoff' || action === 'switch') {
      this.stops!.set(id, action === 'retry' ? rest : { ...rest, onReset: action });
    } else return { ok: false, error: 'action 不合法', code: 400 };
    return { ok: true };
  }

  /** 只使用目标账号自己的配置目录。 */
  private targetDirOf(id: string, accountId: string): string | null {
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
    const base = opts.base ?? this.configs?.get(id) ?? this.runners.get(id)?.config ?? null;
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
      this.configs?.set(id, next);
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
    this.configs?.set(id, next);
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
    const base = this.configs?.get(id) ?? this.runners.get(id)?.config ?? null;
    const engine = this.engineIdOf(id);
    const requested = effort ?? base?.effort ?? defaultMainEffort(engine);
    const nextEffort = engine === 'claude'
      ? clampEffort(requested, effortsFor(model, this.alignAccountOf(accountId, this.targetDirOf(id, accountId)).cliModels))
      : engine === 'pi'
        ? pickPiEffort(this.engineModelMeta(engine, accountId, model), requested)
        : isAcpEngine(engine) ? this.acpEffort(engine, accountId, model, requested) : requested;
    if (base && base.model === model && base.effort === nextEffort) return base;
    const next: SessionConfig = { ...(base ?? {}), model, effort: nextEffort };
    this.configs?.set(id, next);
    this.broadcast({ t: 'session.config', sessionId: id, config: next, account: accountId });
    return next;
  }

  /** 换号途中记下用户改的配置，须在写入 configs 前调用。模型和强度只认用户改过的，换号写入的目标值不算 */
  private notePicked(id: string, config: SessionConfig): void {
    const entry = this.activeAccountSwitches.get(id);
    if (!entry) return;
    const shown = this.configs?.get(id);
    const kept = entry.picked ?? entry.original ?? config;
    entry.picked = {
      ...config,
      model: config.model === shown?.model ? kept.model : config.model,
      effort: config.effort === shown?.effort ? kept.effort : config.effort,
    };
  }

  /** 新引擎会话配置确认后写回持久化配置并广播；按 revision 单调保护，不触发二次下发，被拒字段不写回 */
  syncEngineConfigured(info: EngineSessionInfo, result?: ConfigureResult): void {
    const id = info.sessionId;
    // 换号加载期间不写宿主配置、不广播：强杀时宿主配置不能停在目标值，失败时界面不能闪现新模型；也不记 revision，退回后原会话回执照常生效
    if (this.switchLoading.has(id)) return;
    if (result) {
      const prev = this.configRevisions.get(id);
      if (prev && (prev.createdAt > info.createdAt || (prev.createdAt === info.createdAt && result.revision <= prev.revision))) return;
      const runner = this.runners.get(id);
      // WS 已保存待生效的新配置，不能让在途 PATCH 的回执把下一条消息带回旧值。
      if (isV2(runner) && runner.configPending) return;
      this.configRevisions.set(id, { createdAt: info.createdAt, revision: result.revision });
    }
    const modelField = result?.fields.model;
    const effortField = result?.fields.effort;
    const acceptModel = result ? !!(modelField && !modelField.error) : !!info.model;
    const acceptEffort = result ? !!(effortField && !effortField.error) : true;
    if (!acceptModel && !acceptEffort) return;
    const base = this.configs?.get(id) ?? this.runners.get(id)?.config ?? null;
    const nextModel = acceptModel ? (modelField?.actual ?? info.model) : (base?.model ?? info.model);
    const nextEffort = acceptEffort ? ((result ? (effortField?.actual ?? 'default') : (info.effort ?? 'default')) as Effort) : (base?.effort ?? 'default');
    const next: SessionConfig = {
      ...(base ?? {}),
      model: nextModel,
      effort: nextEffort,
    };
    if (base && base.model === next.model && base.effort === next.effort) return;
    this.configs?.set(id, next);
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

  /**
   * 换号请求的同步校验（路由在返回 202 之前先调，错误才能以 400 回给调用方）：
   * 目标账号可用；给了 model 时它在目标账号可用（该账号不支持模型 X）；
   * run:true 只在会话有停止记录（额度停止 / 报错停下）且没在执行时允许。
   */
  validateAccountSwitch(
    id: string,
    target: string,
    opts: { model?: string; effort?: Effort; run?: boolean } = {},
  ): SwitchAccountResult {
    if (this.activeHandoffs.has(id)) return { ok: false, error: '会话正在交接', code: 409 };
    return this.checkAccountSwitch(id, target, opts);
  }

  private checkAccountSwitch(id: string, target: string, opts: { model?: string; effort?: Effort; run?: boolean }): SwitchAccountResult {
    const conflict = this.switchConflict(id);
    if (conflict) return { ok: false, error: conflict, code: 409 };
    if (this.isQuotaCompactActive(id)) return { ok: false, error: '会话正在压缩并切回原账号', code: 409 };
    const engine = this.engineIdOf(id);
    const current = this.sessionConfigOf(id);
    const valid = this.validateEngineChoice(engine, target, opts.model, id, opts.effort, current?.model ?? undefined);
    if (!valid.ok) return valid;
    if (opts.run === true) {
      const stop = this.stops?.get(id);
      if (!stop || stop.state === 'retrying') return { ok: false, error: '会话没有可重试的停止记录，无法直接执行', code: 400 };
      const r = this.runners.get(id);
      if (r && (r.status === 'running' || r.status === 'starting')) {
        return { ok: false, error: '会话正在执行中，无法直接执行', code: 400 };
      }
    }
    return { ok: true };
  }

  /**
   * 单会话换绑账号：
   * 校验目标账号与会话 → 通知 waiting → drainSession 安全点排空 → 再次校验 → awaitRunnerExit →
   * 绑定到目标账号 → 记录切换事件 → cancelSessionDrain(release:false) → 对齐 / 应用模型 → resumeSession → 通知 done。
   * 同一会话串行：同 target 返回进行中的 Promise；不同 target 返回 409。
   * model / effort：给了就显式写入会话配置（须在目标账号可用），没给按 alignConfigToAccount 对齐；
   * run：只有 true 才在换完后对停止记录里的原消息立即重试，空闲且没给 run 只改绑定、不执行。
   */
  switchSessionAccount(
    id: string,
    target: string,
    opts: { force?: boolean; run?: boolean; model?: string; effort?: Effort } = {},
  ): Promise<SwitchAccountResult> {
    if (this.activeHandoffs.has(id)) return Promise.resolve({ ok: false, error: '会话正在交接', code: 409 });
    if (this.isQuotaCompactActive(id)) return Promise.resolve({ ok: false, error: '会话正在压缩并切回原账号', code: 409 });
    return this.performAccountSwitch(id, target, opts);
  }

  /** Both the immediate 202 validation and the actual switch must observe
   * the same holds, including changes while waiting for a safe point. */
  private switchConflict(id: string, quota = false): string | undefined {
    if (this.purging.has(id)) return '会话正在永久删除';
    if (this.exclusiveOps.has(id)) return `会话正在${this.exclusiveOps.get(id)}`;
    const dual = this.dualFor(id);
    if (!dual) return;
    if (this.replacingRunner.has(id)) return '会话正在更换进程，暂时无法切换账号';
    if (!quota && this.activeDualCompact(id)) return '请先处理当前压缩请求，再切换账号';
    const status = this.runners.get(id)?.status;
    if (!quota && status !== 'running' && status !== 'starting' && dual.queue.blocked(id)) {
      return '上次投递尚未确认，暂时无法切换账号';
    }
  }

  private performAccountSwitch(
    id: string,
    target: string,
    opts: { force?: boolean; run?: boolean; model?: string; effort?: Effort },
    quota?: QuotaCompactSnapshot,
    loadSession = true,
  ): Promise<SwitchAccountResult> {
    const conflict = this.switchConflict(id, !!quota);
    if (conflict) return Promise.resolve({ ok: false, code: 409, error: conflict });
    const existing = this.activeAccountSwitches.get(id);
    if (existing) {
      if (existing.to === target) {
        if (opts.force) {
          existing.forced = true;
          void this.drainSession(id, { force: true, reason: 'account' });
        }
        return existing.promise;
      }
      return Promise.resolve({ ok: false, error: '该会话正在切换账号', code: 409 });
    }

    const validate = (): SwitchAccountResult => {
      if (!quota) return this.checkAccountSwitch(id, target, opts);
      const engine = this.engineIdOf(id);
      if (engine !== 'claude' && this.engineLoggedIn && !this.engineLoggedIn(engine, target)) {
        return { ok: false, error: '账号已停用或未登录', code: 400 };
      }
      const current = this.sessionConfigOf(id);
      return this.validateEngineChoice(engine, target, opts.model, id, opts.effort, current?.model ?? undefined);
    };
    if (!this.useAccount) {
      const valid = validate();
      if (!valid.ok) return Promise.resolve(valid);
    }
    const binding = this.knownBinding(id);
    const native = binding && binding.engine !== 'claude' ? binding : undefined;
    const engine = native?.engine ?? 'claude';
    const family = familyForBackend(engine);
    const prevBound = native ? native.accountId : this.accounts?.boundAccount?.(id) ?? null;
    const from = quota ? (quota.phase === 'switching-out' ? quota.originalAccount : quota.target.account)
      : this.runners.get(id)?.accountId ?? prevBound ?? this.sessionAccount(id)?.id;
    if (!from) return Promise.resolve({ ok: false, error: '原账号不可用', code: 410 });
    const saved = this.configs?.get(id);
    const previous = native ? saved ?? this.runners.get(id)?.config ?? quota?.originalConfig : undefined;
    const bind = () => {
      if (native) this.engines!.set(id, { ...this.knownBinding(id)!, accountId: target });
      else this.accounts!.bind(id, target);
    };
    const applyConfig = (): void => {
      // 反向切换由 restoreQuotaCompact 完整写回，避免夹取强度、重复广播。
      if (quota?.phase === 'switching-back') return;
      if (native) {
        if (previous) this.applyModelToSession(id, target, opts.model ?? previous.model, opts.effort);
        return;
      }
      // 模型配置跟着账号走：给了 model 就显式应用，否则旧账号专属的模型别名在新账号不存在时对齐
      if (opts.model !== undefined) this.applyModelToSession(id, target, opts.model, opts.effort);
      else this.alignConfigToAccount(id, target);
    };
    const maybeRun = (): void => {
      if (opts.run !== true) return;
      const stop = this.stops?.get(id);
      if (stop && stop.state !== 'retrying') void this.executeRetry(id, stop).catch(() => {});
    };

    let resolvePromise!: (res: SwitchAccountResult) => void;
    const promise = new Promise<SwitchAccountResult>((resolve) => {
      resolvePromise = resolve;
    });
    const entry = {
      from,
      to: target,
      since: this.now(),
      stage: 'validating' as 'validating' | 'waiting' | 'switching',
      cancelled: false,
      forced: opts.force === true,
      promise,
      original: previous ?? saved ?? undefined,
      picked: undefined as SessionConfig | undefined,
    };
    this.activeAccountSwitches.set(id, entry);

    const run = async (): Promise<SwitchAccountResult> => {
      let drainStarted = false;
      let bindWritten = false;
      let runtimeMoved = false;
      /** 换号前的会话记录，失败时按它还原模型和强度 */
      let recorded: RecordData | undefined;
      let restored = false;
      let sourceUse: AccountUseLease | null = null;
      let targetUse: AccountUseLease | null = null;
      let rebindOnly = false;
      let canHandoff = false;
      let failure = '账号不可用或会话迁移失败';
      const acquire = (account: string) => (family && this.useAccount?.({ family, id: account })) || null;
      const checkUse = () => {
        if (!this.useAccount) return;
        const latest = this.knownBinding(id);
        const bound = native ? latest?.accountId : this.accounts?.boundAccount?.(id);
        if ((latest?.engine ?? 'claude') !== engine ||
            (native && latest?.nativeId !== native.nativeId) ||
            ((native || this.accounts?.boundAccount) && bound !== (bindWritten ? target : prevBound))) {
          throw new Error(ACCOUNT_UNAVAILABLE);
        }
        for (const account of sourceUse ? [from, target] : [target]) {
          const probe = acquire(account);
          if (!probe) throw new Error(ACCOUNT_UNAVAILABLE);
          probe.release();
        }
        if (engine !== 'claude' && this.engineAccount?.(engine, target)?.id !== target) throw new Error(ACCOUNT_UNAVAILABLE);
      };

      try {
        if (this.useAccount) {
          if (prevBound && prevBound !== from) return { ok: false, error: ACCOUNT_UNAVAILABLE, code: 409 };
          targetUse = acquire(target);
          if (!targetUse) return { ok: false, error: ACCOUNT_UNAVAILABLE, code: 409 };
          if (from !== target) {
            sourceUse = acquire(from);
            // 仅用户显式改绑可跳过已失效来源。不得迁移旧目录、交接或恢复旧进程。
            rebindOnly = !sourceUse;
            const automatic = opts.run && this.stops?.get(id)?.onReset === 'switch';
            if (rebindOnly && (quota || automatic || prevBound !== from)) return { ok: false, error: ACCOUNT_UNAVAILABLE, code: 409 };
          }
          const valid = validate();
          if (!valid.ok) return valid;
        }
        let cwd = this.cwdOf.get(id) ?? this.runners.get(id)?.cwd;
        if (!cwd && this.sessions?.findCwd) {
          try {
            cwd = (await this.sessions.findCwd(id)) ?? undefined;
          } catch { /* ignore */ }
        }
        if (!cwd && !this.runners.has(id)) {
          return { ok: false, error: '会话不存在', code: 404 };
        }
        if (cwd) this.cwdOf.set(id, cwd);

        if (entry.cancelled) {
          return { ok: false, error: '已取消切换', code: 409 };
        }

        // 与当前实际账号相同：只改绑定 / 配置，不排空
        checkUse();
        if (from === target) {
          const valid = validate();
          if (!valid.ok) return valid;
          bind();
          bindWritten = true;
          checkUse();
          applyConfig();
          this.notifySidebar();
          maybeRun();
          return { ok: true };
        }

        entry.stage = 'waiting';
        const initialPhase = this.runners.get(id)?.phase ?? undefined;
        this.emitAccountSwitch({
          sessionId: id,
          state: 'waiting',
          from,
          to: target,
          ...(initialPhase ? { phase: initialPhase } : {}),
        });

        const journal = this.dualFor(id)?.queue.store;
        if (journal?.get(id)) journal.intent(id, 'switch', 'drain', { from, target, model: opts.model, effort: opts.effort, quota });
        drainStarted = true;
        const outcome = await this.drainSession(id, { reason: 'account', force: opts.force || entry.forced });

        if (entry.cancelled) {
          return { ok: false, error: '已取消切换', code: 409 };
        }

        checkUse();
        const held = this.switchConflict(id, !!quota);
        const recheck = held ? { ok: false, code: 409 as const, error: held }
          : native || quota ? validate() : this.accounts!.validateTarget?.(target);
        if (recheck && !recheck.ok) {
          const code: 400 | 404 | 409 | 410 = recheck.code === 404 ? 410 : recheck.code;
          this.cancelSessionDrain(id, { release: !quota && !rebindOnly });
          drainStarted = false;
          this.emitAccountSwitch({
            sessionId: id,
            state: 'failed',
            from,
            to: target,
            error: recheck.error,
          });
          return { ok: false, error: recheck.error, code };
        }

        entry.stage = 'switching';
        const prevPhase =
          (outcome === 'forced' ? this.dots.getInflight(id)?.phase : null) ??
          this.runners.get(id)?.phase ??
          this.dots.getInflight(id)?.phase ??
          null;
        const hasPrompt = outcome === 'waiting-user' || this.hasPendingPrompt(id);

        await this.awaitRunnerExit(id);
        checkUse();
        if (!validate().ok) throw new Error(ACCOUNT_UNAVAILABLE);
        this.clearSessionAccountCache(id);

        const latest = this.knownBinding(id);
        if (native && !rebindOnly && (!previous || !latest?.nativeId)) throw new Error('缺少原生会话或配置');
        this.switchLoading.set(id, {});
        const dual = this.dualFor(id);
        if (dual?.local.store.get(id)) {
          if (rebindOnly) throw new Error(ACCOUNT_UNAVAILABLE);
          journal!.intent(id, 'switch', 'migrate', { from, target, model: opts.model, effort: opts.effort, quota });
          recorded = dual.local.store.get(id);
          await dual.switchAccount(id, from, target);
          runtimeMoved = true;
          checkUse();
        } else if (!rebindOnly && latest?.engine === 'codex' && latest.nativeId) {
          const copied = await migrateCodexSession({ sessionId: latest.nativeId, cwd: cwd ?? '', fromAccountId: from, toAccountId: target });
          if (!copied.ok) {
            // 迁移器只有文本原因，只识别确定的缺失记录，不透传任何原文。
            if (copied.reason === `源账号 ${from} 中找不到 Codex rollout 文件 (${latest.nativeId})`) {
              failure = '未找到 Codex 会话记录';
            }
            throw new Error(failure);
          }
        }
        if (!rebindOnly && latest?.engine === 'agy' && latest.nativeId) {
          const src = this.engineAccount?.('agy', from)?.dir;
          const dst = this.engineAccount?.('agy', target)?.dir;
          if (!src || !dst) throw new Error('账号目录不可用');
          checkUse();
          canHandoff = true;
          try {
            copyAgyConversation(src, dst, latest.nativeId);
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') failure = '复制 Agy 会话记录所需的文件或目录不存在';
            throw new Error(failure);
          }
        }
        checkUse();
        if (!validate().ok) throw new Error(ACCOUNT_UNAVAILABLE);
        bind();
        bindWritten = true;
        checkUse();
        if (!rebindOnly && native && previous && cwd && latest?.nativeId && loadSession && (!quota || !this.quotaCompacts.get(id)?.cancelled)) {
          const next = this.createEngine(id, cwd, false, { ...previous, model: opts.model ?? previous.model, effort: opts.effort ?? previous.effort }, true);
          this.runners.set(id, next);
          await next.loadSession?.({ allowDuringDrain: true });
          checkUse();
          // Agy 拒绝 set_model 时仍能加载会话，但 config 会保留实际模型。
          if (quota && native.engine === 'agy' && next.config.model !== opts.model) {
            failure = 'Agy 未能切换到所选模型';
            throw new Error(failure);
          }
        }

        const forced = Boolean(opts.force || entry.forced || outcome === 'forced');
        try {
          this.switchLog?.append({
            sessionId: id,
            at: this.now(),
            from,
            to: target,
            forced,
          });
        } catch { /* ignore */ }

        this.cancelSessionDrain(id, { release: false });
        drainStarted = false;

        // 换号成功：结束加载期，按最终值写一次宿主配置、广播一次
        const heldSettings = this.switchLoading.get(id)?.applied;
        this.switchLoading.delete(id);
        if (heldSettings) {
          this.settingsCache.set(id, { ...this.settingsCache.get(id), ...heldSettings });
          this.emit(id, { t: 'settings', sessionId: id, applied: heldSettings });
        }
        applyConfig();
        if (runtimeMoved) {
          await this.store?.idle();
          journal!.finishIntent(id, 'switch');
        }

        const phase: ResumePhase = hasPrompt ? 'waiting-user'
          : runtimeMoved && !dual!.queue.interrupted(id) ? 'deliver-only' : resumePhaseOf(outcome, prevPhase);
        if (!quota) await this.resumeSession(id, phase, 'account', cwd ? { cwd } : undefined);
        checkUse();

        this.emitAccountSwitch({
          sessionId: id,
          state: 'done',
          from,
          to: target,
          forced,
        });
        // 账号变了：侧栏摘要里的 account / 配置要刷新（不依赖 HTTP 路由的同步 / 异步分支）
        this.notifySidebar();
        // 只有显式 run:true 才对停止记录里的原消息立即重试（空闲且没给 run 只改绑定）
        if (outcome === 'idle' && !hasPrompt) maybeRun();
        return { ok: true };
      } catch {
        if (runtimeMoved) {
          try {
            await this.awaitRunnerExit(id);
            this.dual!.queue.store.intent(id, 'switch', 'rollback', { from: target, target: from, model: previous?.model, effort: previous?.effort });
            await this.dual!.switchAccount(id, target, from, recorded);
            restored = true;
          } catch {
            // Do not resume against a binding that may have changed underneath us.
            failure = '账号切换未能安全还原，已暂停会话，请核对绑定';
            this.emitAccountSwitch({ sessionId: id, state: 'failed', from, to: target, error: failure });
            return { ok: false, error: failure, code: 409 };
          }
        }
        if (bindWritten) {
          try {
            if (native) {
              await this.awaitRunnerExit(id);
              this.engines!.set(id, { ...this.knownBinding(id)!, accountId: from });
              bindWritten = false;
            } else if (prevBound) this.accounts?.bind(id, prevBound);
            else this.accounts?.unbind?.(id);
            const { original, picked } = entry;
            let kept = picked ?? original;
            if (original && picked && (picked.model !== original.model || picked.effort !== original.effort)) {
              // 途中按目标账号的模型列表选的，原账号未必支持
              const valid = this.validateEngineChoice(engine, from, picked.model, id, picked.effort);
              if (!valid.ok) {
                kept = { ...picked, model: original.model, effort: original.effort };
                this.emit(id, { t: 'error', message: valid.error });
              }
            }
            const current = this.configs?.get(id);
            if (kept && (current?.model !== kept.model || current.effort !== kept.effort)) {
              this.configs?.set(id, kept);
              // 目标账号上的新值可能已经推给界面
              this.broadcast({ t: 'session.config', sessionId: id, config: kept, account: from });
            }
          } catch { restored = false; }
        }
        // 退回已完成：结束加载期，之后的交接兜底按正常路径同步配置
        this.switchLoading.delete(id);
        if (drainStarted) {
          this.cancelSessionDrain(id, { release: !quota && !rebindOnly });
        }
        if (!quota && canHandoff && native?.engine === 'agy' && previous && drainStarted && entry.stage === 'switching') {
          try {
            checkUse();
            if (!validate().ok) throw new Error(ACCOUNT_UNAVAILABLE);
          } catch {
            return { ok: false, error: ACCOUNT_UNAVAILABLE, code: 409 };
          }
          this.emitAccountSwitch({ sessionId: id, state: 'failed', from, to: target, error: '迁移失败，改用交接' });
          this.activeAccountSwitches.delete(id);
          this.activeHandoffs.get(id)?.wake?.();
          const { model, effort } = this.configs?.get(id) ?? previous;
          const organize = { account: from, model, effort };
          try {
            const result = await this.handoffSession(id, { organize, target: { account: target, model: opts.model ?? previous.model, effort: opts.effort ?? previous.effort } }, { record: false });
            if (result.ok) return result;
          } catch { /* 不回显后端异常 */ }
          return { ok: false, error: '会话交接失败', code: 409 };
        }
        this.emitAccountSwitch({
          sessionId: id,
          state: 'failed',
          from,
          to: target,
          error: failure,
        });
        return { ok: false, error: failure, code: 409 };
      } finally {
        // 失败退回：暂存的目标值丢弃，不写不广播
        this.switchLoading.delete(id);
        sourceUse?.release();
        targetUse?.release();
        if (restored || drainStarted && !bindWritten && !runtimeMoved) this.finishSwitchIntent(id, from);
        if (this.activeAccountSwitches.get(id) === entry) {
          this.activeAccountSwitches.delete(id);
          this.activeHandoffs.get(id)?.wake?.();
        }
      }
    };

    void run().then(resolvePromise, error => resolvePromise({ ok: false, error: String(error), code: 409 }));
    return promise;
  }

  /** 取消等待阶段的单会话账号切换，放行暂存消息到原账号 */
  cancelSessionSwitch(id: string): boolean {
    if (this.isQuotaCompactActive(id)) return this.interruptSession(id);
    const entry = this.activeAccountSwitches.get(id);
    if (!entry || entry.cancelled || entry.stage === 'switching') return false;
    entry.cancelled = true;
    this.cancelSessionDrain(id, { release: true });
    this.emitAccountSwitch({
      sessionId: id,
      state: 'cancelled',
      from: entry.from,
      to: entry.to,
    });
    return true;
  }

  /** 强制立即中断正在等待安全点的单会话切换（对全局切换等待中的会话也生效） */
  forceSessionSwitch(id: string): boolean {
    if (this.isQuotaCompactActive(id)) return false;
    const entry = this.activeAccountSwitches.get(id);
    if (entry && !entry.cancelled) {
      entry.forced = true;
      void this.drainSession(id, { force: true, reason: 'account' });
      return true;
    }
    if (this.activeSessionDrains.has(id) && this.drainingSessions.get(id) === 'account') {
      void this.drainSession(id, { force: true, reason: 'account' });
      return true;
    }
    return false;
  }

  /**
   * 切换账号：结束所有进程，清掉与账号有关的缓存（设置、上下文、skill 列表…）。
   * 订阅关系保留（前端随后整页刷新会重新订阅）。
   * 后台委派任务继续跑（后端与 Claude 账号无关），完成通知在会话下次启动时送达。
   */
  async resetAll(timeoutMs = 5000): Promise<void> {
    for (const entry of this.compactPrompts.values()) this.clearCompactPromptTimer(entry);
    this.compactPrompts.clear();
    this.pendingManualCompacts.clear();
    this.pendingInitNotes.clear();
    // Detach flows before shutdown callbacks can deliver held messages to a dying runner.
    this.compression.clear();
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
    this.idleWatch.forgetAll();
    this.idleTurns.clear();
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
      this.compression.forget(r.sessionId);
      this.dismissCompactPrompt(r.sessionId, false);
      this.pendingManualCompacts.delete(r.sessionId);
      r.shutdown(Math.min(2000, timeoutMs));
    }
    const deadline = Date.now() + timeoutMs;
    while (rs.some((r) => this.runners.get(r.sessionId) === r) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 50));
    for (const r of rs) {
      if (this.runners.get(r.sessionId) === r) {
        r.killSync();
        if (isV2(r) && !r.exited) throw new HttpError(409, '会话尚未退出，已保留原账号占用');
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
      this.compression.forget(id);
      this.idleWatch.forget(id);
      this.idleTurns.delete(id);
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

  /** 通知所有前端：意图确认卡 / 计划卡倒计时设置变了 */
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

  /** 该会话是否已排期等待重启自动续接（recoverInterrupted 尚未触发） */
  hasPendingResume(id: string): boolean {
    return this.pendingResume.has(id);
  }

  /** 向指定会话补发一条内部系统通知（如编译重启结果或切换失败说明） */
  async sendNotice(sessionId: string, text: string, fallbackCwd?: string): Promise<boolean> {
    if (this.shuttingDown) return false;
    try {
      let cwd = this.cwdOf.get(sessionId);
      if (!cwd && fallbackCwd && dirExists(fallbackCwd)) cwd = fallbackCwd;
      if (!cwd && this.sessions?.findCwd) {
        try {
          cwd = (await this.sessions.findCwd(sessionId)) ?? undefined;
          if (cwd) this.cwdOf.set(sessionId, cwd);
        } catch { /* ignore */ }
      }
      if (!cwd || !dirExists(cwd)) return false;
      const config = this.configs?.get(sessionId) ?? { model: 'sonnet', effort: 'medium' };
      this.sendInternal(sessionId, cwd, text, config, { source: 'system' });
      return true;
    } catch (e) {
      console.warn(`[manager] 补发内部通知失败 (${sessionId.slice(0, 8)}):`, e instanceof Error ? e.message : e);
      return false;
    }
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
    return this.runners.get(sessionId)?.accountId ?? this.engines?.get(sessionId).accountId ?? null;
  }

  get runnerCount(): number {
    return this.runners.size;
  }
}

type ClientMsgConfig = Extract<ClientMsg, { t: 'config' }>['config'];
