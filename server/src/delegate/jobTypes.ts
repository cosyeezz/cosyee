import type { DelegateAccountGroup, DelegateJobInfo, DelegateJobState, DelegateRunRoute, SubagentRoute } from '@cosyee/shared';
import type { MentionedSkill } from '../engine/shared/skillMention.js';
import type { AgentScope, DelegateAgent } from './agents.js';
import type { BackendDefaults, DelegateBackend } from './backend.js';
import type { RunStats, StaleInfo, TokenSplit, UsagePoint } from './format.js';
import type { AcpProgress } from './progress.js';
import type { RouteDeps } from './routes.js';

/** 一次委派选用的后端 / 账号 / 默认值 */
export interface DelegateRouteChoice {
  backend: DelegateBackend;
  accountId: string;
  /** 账号类型（同类型换账号时按它查 accountCandidates）；未传时从 backend.id 推断 */
  group?: DelegateAccountGroup;
  /** 原始路线（用于 modelForAccount 与重启持久化） */
  route?: SubagentRoute;
  defaults: BackendDefaults;
  /** true = 不传模型，用账号自己的默认模型（回退用；智能体定义里的 model 与主会话模型都不再沿用） */
  accountDefault?: boolean;
  /** 类型自己的路线一开始就不可用（未登录 / 额度用完等），这里已经是默认路线：原因与原来的路线 */
  skipped?: { reason: string; from: { backend: string; accountId: string; model: string | null } };
  /** true = 走的是类型自己的路线；false = 默认路线；不传按「没有 skipped 即自己的路线」算 */
  own?: boolean;
  /** 路线链里排在选中类型前面、因不可用被跳过的类型与原因（选中的是备选项时才有） */
  chainSkipped?: { group: DelegateAccountGroup; reason: string }[];
  /** 回退选择的种类（仅 fallbackRoute 返回）：chain = 链里下一个类型；default = 改走默认路线；accountDefault = 同账号默认模型 */
  fallbackKind?: 'chain' | 'default' | 'accountDefault';
}

/** 路线链里 afterGroup 之后的下一个可用账号类型（中途失效提示用） */
interface DelegateChainInfo {
  /** 该代理类型所在的路线链是否配了备选 */
  hasChain: boolean;
  next: { group: DelegateAccountGroup; label: string } | null;
}

export interface DelegateCtx {
  assignment?: { authority: import('../hub/assignmentRuntime.js').JobAuthority; requestId: string; valid(): boolean };
  cwd: string;
  backend: DelegateBackend;
  /** 续接历史会话时按原后端 id 取回对应后端（切换子代理类型后继续已有对话） */
  backendFor?: (id: string) => DelegateBackend | null;
  defaults?: BackendDefaults | null;
  /** 路线依赖（账号列表、默认账号、额度等）；不传则退回 DelegateJobsOptions.routeDeps 或进程默认 */
  routeDeps?: RouteDeps;
  /**
   * 委派路线：按代理类型名取新会话用的后端、账号与默认值（SubagentConfig.delegate）；
   * 返回 null 或不传 = 用上面的 backend / defaults
   */
  route?: (agentName: string) => Omit<DelegateRouteChoice, 'accountDefault'> | null;
  /**
   * 新建派发时 route(agentName) 返回 null 的具体原因（供错误提示用）；
   * 不传时 jobs 用通用原因。非新建操作（续聊 / 查结果 / 列表）不调用。
   */
  routeUnavailableReason?: (agentName: string) => string | undefined;
  /**
   * 新委派还没开始（没有模型输出 / 工具调用）就失败时换的路线：类型自己的路线 → 默认路线；默认路线 → 同账号默认模型
   * （accountDefault = true，不传模型）。返回 null 或不传 = 不回退，直接报错。
   * opts.onDefault = 类型自己的路线一开始就因额度跳过、这次跑的是默认路线
   */
  fallbackRoute?: (
    agentName: string,
    opts?: {
      onDefault?: boolean;
      /** 已经没能开始的账号类型（own = 在类型自己的路线里） */
      failed?: { group: DelegateAccountGroup; own: boolean }[];
      /** 已经从自己的路线改走过默认路线 */
      afterDefault?: boolean;
    },
  ) => DelegateRouteChoice | null;
  /** 路线链里 afterGroup 之后下一个可用账号类型；不传 = 没有备选链（中途失败行为不变） */
  chainInfo?: (agentName: string, afterGroup: DelegateAccountGroup) => DelegateChainInfo | null;
  /** 按账号（family, accountId）查询委派同时运行上限；不传 = 沿用 limiter 默认上限 */
  maxRuns?: (family: string, accountId: string) => number;
  /** 主会话当前的 Claude 账号（Claude 委派新会话沿用） */
  account?: { id: string; dir: string | null };
  agents: AgentScope;
  /** 委派授权的只读约束 */
  readOnly?: boolean;
}

export type DelegateWarnKind = 'tokens' | 'time';

/** 运行中委派触发自我优化问题（上下文过长 / 单次任务运行过久 / 长时间无动作）时的上报信息 */
export interface DelegateLongRunInfo {
  kind: 'long_context' | 'long_job' | 'silent';
  sessionId: string;
  jobId: string;
  /** 任务自有 id（定位点用） */
  conversationId?: string;
  backend: string;
  /** 触发时的当前上下文占用（long_context 时有值） */
  contextTokens?: number;
  /** 触发时的已运行时长（毫秒，不含排队） */
  elapsedMs: number;
  /** 触发所依据的阈值（token 数或毫秒数） */
  threshold: number;
  description: string;
  prompt: string;
  at: number;
}

export type StopBy = 'user' | 'model' | 'signal' | 'timeout' | 'abort';

/** 一次运行（从启动到结束 / 被停止）的结果 */
export interface Outcome {
  state: Exclude<DelegateJobState, 'running' | 'resuming'>;
  by?: StopBy;
  response: string;
  stopReason?: string;
  error?: string;
  /** 受理回执中的子会话 session_id */
  conv: string | null;
  stats: RunStats;
  files: string[];
  /** 账号中途失效（任务已有输出后同类型账号全部失效，不跨类型切换）：结果正文要写的内容 */
  stale?: StaleInfo;
}

/** 一次运行（一代）：start 到 endGen / stopJob 之间。续跑会开新的一代，旧的一代的残余回调靠它识别并忽略 */
export interface Gen {
  /** 暂停即失效，即使恢复还在等待上下文、尚未换代。 */
  retired?: boolean;
  stopEvidence?: DelegateJobInfo['stopEvidence'];
  /** 本次新委派指定的账号。自动恢复时保留，主动续聊分配新 Gen 时清除。 */
  requestedAccountId?: string;
  done: Promise<Outcome>;
  resolve: (o: Outcome) => void;
  /** 本次运行在运行监控中的任务 id（toolUseId 优先，缺省退回 conversationId） */
  jobId: string;
  /** 保证每代只写一次 JobRecord */
  jobRecorded: boolean;
  /** 本次运行中因临时失败 / 换账号 / 回退触发的重试次数 */
  retries: number;
  /** 本次运行当前使用的后端 id */
  backendId: string;
  /** 本次运行中是否出现过 cancelled / backgrounded 的工具调用（触发孤儿检测） */
  hadCancelledOrBackgrounded: boolean;
  /** 当前正在执行的后端实例（池化后端查 processFor 用） */
  activeRunner: DelegateBackend | null;
  activeBackendSessionId: string;
  activeAccountId: string;
  /** 非池化后端（claude / pi 等）经 onPid 上报的独占子进程 pid */
  activePid: number | null;
  /** 本代次第一次工具调用的时间（墙钟）；孤儿检测只看这之后启动的进程，排除后端常驻进程与 MCP 服务 */
  firstToolAt?: number;
  /** 本代次的原始 prompt（供 long_context / long_job 证据摘要） */
  prompt: string;
  /** 本代次观测到的单次请求上下文占用峰值（token） */
  peakContextTokens?: number;
  /** 本代次已上报过的长上下文 / 长耗时问题类型（每代每类最多报一次） */
  longRunReported: Set<DelegateLongRunInfo['kind']>;
  /** 已交付但本地新会话尚未登记时，冷启动仍需恢复原项；远端以发件箱提交为准。 */
  sending?: { parts: QItem[]; handedOff: boolean; awaitingSession?: boolean };
  /** 跨机重启恢复模式：只等待信箱结果，不重新发信 */
  attach?: boolean;
  /** 新会话在 start() 时已固定好的委派路线；loop() 优先使用，不再重读配置 */
  initialRouted?: DelegateRouteChoice | null;
  hasInitialRouted?: boolean;
  /** 满额自动换号拿到名额后的实际账号 id（无 initialRouted 时供 loop() 读取） */
  slotAccountId?: string;
  /** 本代次最近一次已发出的 cosyee_delegate_route 事件序列化键（去重用） */
  lastRouteKey?: string;
}

export interface LatestAppend {
  text: string;
  mode: 'steer' | 'queue';
}

export function appendSummary(text: string, mode: LatestAppend['mode']): LatestAppend {
  const line = text.trim().replace(/\s+/g, ' ');
  const preview = line.length > 240 ? line.slice(0, 239).replace(/[\uD800-\uDBFF]$/, '') + '…' : line;
  return { text: preview, mode };
}

export interface QItem {
  text: string;
  /** steer 追加：发出时加上「上一轮被打断」的前缀；相邻的合并成一条 */
  steer: boolean;
  /** 这次运行本身的任务（AgentStart 的 prompt / 续跑的那条消息），不是 AgentAppend 纠偏 */
  initial?: boolean;
  /** 宿主自动压缩的内部轮次：handoff = 交接笔记轮（回答不进 responses），resume = 压缩后续接轮 */
  compact?: 'handoff' | 'resume';
  /** AgentAppend 追加的消息：真正下发时给前端/记录发一条 user 事件（原文） */
  visible?: boolean;
  /** 即将入跨机信箱的一轮；合并发送的插话共用一个邮件号。 */
  mailId?: string;
}

/** 终态 AgentAppend 的首条也是待送达输入；普通启动提示和内部压缩轮不入恢复队列。 */
export function isPendingInput(item: QItem): boolean {
  return !item.compact && (!item.initial || item.visible !== undefined);
}

export function pendingFollowUps(job: { gen: Pick<Gen, 'sending'>; queue: readonly QItem[] }, recovering = false): QItem[] {
  const sending = job.gen.sending;
  const queued = job.queue.filter(isPendingInput);
  return sending && (!sending.handedOff || (recovering && sending.awaitingSession)) ? sending.parts.concat(queued) : queued;
}

export interface Job {
  /** 每次独立受理生成；恢复与同一任务内重试沿用，不复用界面调用 id。 */
  taskId?: string;
  toolUseId: string;
  conversationId: string;
  description: string;
  agent: DelegateAgent;
  /** 新会话首条消息要附上的 skill */
  skills: MentionedSkill[];
  /** 本任务的系统提示已存进过程记录 */
  promptRecorded?: boolean;
  /** true = 从持久化快照恢复，尚未在本次运行里按 ctx.agents 重新解析 */
  restored: boolean;
  background: boolean;
  state: DelegateJobState;
  startedAt: number;
  endedAt?: number;
  error?: string;
  tail: string;
  /** 这次运行里各个正常结束或被 steer 打断的 prompt 的回答 */
  responses: string[];
  /** 最终结果：responses 拼起来 */
  lastResponse: string;
  lastStop: string;
  toolCalls: number;
  totalTokens: number | undefined;
  /** 本次运行的逐次请求用量，按点 id 记：同 id 重发（流式补全、估算值换精确值）是覆盖，不重复累计 */
  usagePoints: Map<string, UsagePoint>;
  /** usagePoints 的合计；还没有任何 token 数据时为 null */
  usageSum: TokenSplit | null;
  /** 本次运行最近一次请求的上下文占用（contextTokensOf）；还没有数据时为 undefined */
  lastContextTokens: number | undefined;
  /** 本次运行已经提醒过的阈值档 */
  warned: Set<DelegateWarnKind>;
  /** 拿到工作区名额、开始运行的时间 */
  runningSince: number;
  watchdogObservation?: string;
  warnTimer: ReturnType<typeof setTimeout> | null;
  longJobTimer: ReturnType<typeof setTimeout> | null;
  silentTimer: ReturnType<typeof setTimeout> | null;
  /** 本次运行期间由结构化编辑/删除/移动工具修改的文件路径（按顺序去重） */
  filesChanged: Set<string>;
  /** 当前 prompt 中尚未完成（非 completed/failed）的 toolCallId 集合 */
  inProgressTools: Set<string>;
  /** 当前 prompt 中已见过的 toolCallId -> kind（tool_call_update 可能省略 kind） */
  toolKinds: Map<string, string>;
  /** 有 steer 正在等当前进行中的工具结束（或超时） */
  pendingSteer: boolean;
  steerTimer: ReturnType<typeof setTimeout> | null;
  queue: QItem[];
  progress: AcpProgress | null;
  ctx: DelegateCtx | null;
  /** 当前这一轮 prompt 的累计文字（被取消的 prompt 不会返回文字，所以自己攒） */
  turnText: string;
  cur: AbortController | null;
  steered: WeakSet<AbortController>;
  gen: Gen;
  loopP: Promise<void>;
  browserRelease?: Promise<void>;
  maxTimer: ReturnType<typeof setTimeout> | null;
  tailTimer: ReturnType<typeof setTimeout> | null;
  lastTailEmit: number;
  /** 本次运行发生过回退（配置的路线没能开始，换默认重跑）时的说明；每次运行开始时清掉 */
  fallbackNote?: string;
  /** 在等工作区名额时可以取消等待（stopJob 用） */
  slotAbort: AbortController | null;
  /** 在退避重试等待时可以取消等待（stopJob 用） */
  retryAbort: AbortController | null;
  /** 这个会话之前用过的界面调用 id（续聊换了卡片 / AgentAppend 续跑）：界面从这些卡片停止 / 追加也认 */
  aliasToolUseIds: string[];
  /** 本次 taskId 的原始任务参数（重启恢复与迁移失败兜底用） */
  originalPrompt: string;
  /** 当前任务最近受理的追加，不表示已送达或执行。 */
  latestAppend?: LatestAppend;
  cwd: string;
  /** cwd 由 delegate 调用方显式指定（跨机后端只在这种情况下把目录带过去） */
  cwdExplicit?: boolean;
  persistedRoute: SubagentRoute | null;
  /** 最近一次发给前端的实际运行路线（供委派索引持久化） */
  runRoute?: DelegateRunRoute;
  skillNames: string[];
  /** true = 本次运行是服务重启后自动续接的 */
  fromRestart: boolean;
  /** 正在等待工作区名额（或排空期间挂起等待名额），尚未进入执行循环 */
  queuedForSlot: boolean;
  /** 当前写入 tail 的排队提示原文（用于离开排队或中止时精确清除） */
  queuedNote: string | null;
  /** 排空期间：等当前进行中的工具结束后再触发协议级取消 */
  drainPendingCancel: boolean;
  /** 排空取消微任务是否已排队 */
  drainCancelScheduled: boolean;
  /** 因排空主动 abort 的控制器（不走失败分类 / 重试 / 换号 / 通知） */
  drainAborted: WeakSet<AbortController>;
  /** 本任务宿主自动压缩已禁用（compact 失败或交接轮失败后交由后端原生自动压缩兜底） */
  compactDisabled: boolean;
  /** 已触发宿主压缩，正在等待上下文用量回落到阈值以下才重新武装（防重复触发） */
  compactAwaitDrop: boolean;
  /** 已达到宿主压缩阈值，正在等当前进行中的工具结束（或超时）再中断本轮 */
  pendingCompact: boolean;
  compactTimer: ReturnType<typeof setTimeout> | null;
  /** 为宿主自动压缩主动 abort 的控制器（与用户 steer / drain 区分） */
  compactAborted: WeakSet<AbortController>;
  /** 正在执行宿主压缩流程（交接轮或 runner.compact 期间）：用户 steer 排队不打断 */
  compacting: boolean;
  /** 正在执行 runner.compact()（排空时可立即取消） */
  compactRunning: boolean;
  /** 最近一次交接轮产出的交接笔记（随任务持久化，不写入项目目录） */
  compactNote?: string;
}

export const isActiveState = (s: DelegateJobState): boolean => s === 'running' || s === 'resuming';
