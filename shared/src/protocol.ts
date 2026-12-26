// 前后端约定。后端 server/ 与前端 web/ 都只通过这里的类型对接。
// 后端只监听 127.0.0.1:7878；前端开发时通过 Vite 代理访问 /api 与 /ws。
// 鉴权：每个请求带 token（REST 用请求头 `x-cosyee-token`，WS 用 `/ws?token=`），并校验 Origin。
import type { CostParts } from './pricing.ts';
import type { CachePoint } from './view.ts';
import type { EvolveSummary } from './evolve.ts';
import type { TransferRecord } from './transfer.ts';
import type { TailnetRemoteStatus } from './tailnet.ts';
import type { TranslateState } from './translate.ts';
import type { VaultChangedEvent, VaultLockEvent } from './vault.ts';
import type { MailDigestEvent, MailNotice } from './mail.ts';
import type { KeepLoginItem } from './keepLogin.ts';
import type { TopologyView } from './engine/topology.ts';
import type { EngineToolStatus } from './engine/tooling.ts';
import type { EngineErrorCode } from './engine/contract.ts';
import type { SetupIssue } from './engine/setup.ts';
import type { AccountDeltaMessage } from './accountSnapshot.ts';
export * from './accountSnapshot.ts';
export { makeSubagentAccountPatch, applySubagentAccountPatch } from './subagentAccountPatch.ts';

// ───────────── 基础数据 ─────────────

/**
 * 思考强度：Claude 仍只用 low..max；Codex 另支持 none..persistent；'default' 仅主会话 Codex 的「跟随模型默认」占位。
 * 保留已知档位的自动补全；Pi 等引擎可按模型返回声明顺序的动态档位
 */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'none' | 'minimal' | 'ultra' | 'persistent' | 'default' | (string & {});

/** 动态思考强度的语法白名单：非空 ASCII 标识符，校验层仍拒绝不安全/超长值 */
export const EFFORT_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export function isSafeEffortValue(v: unknown): v is string {
  return typeof v === 'string' && EFFORT_TOKEN_RE.test(v);
}

/** 引擎模型可选档位元数据（Pi 等动态模型用；Claude/Agy/Codex 可忽略） */
export interface ModelEffortMeta {
  /** 模型默认思考强度；与 efforts 同一命名，Pi 的 off 统一写成 none；不存在 / null = 没有明确默认值 */
  defaultEffort?: string | null;
  /** 档位展示说明：effort 值 -> 文案 */
  effortDescriptions?: Record<string, string>;
  /** 明确不支持的档位（即使出现在后端默认档位表中也不可用） */
  unsupportedEfforts?: string[];
}

/** Codex 模型实际可选的思考强度（不含 default 占位），按界面展示顺序 */
export const CODEX_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;

/** 委派后端（Antigravity / Codex 等）的思考强度，按强弱排序；Claude 原生仍只用 Effort，委派不使用 default 占位 */
export type DelegateEffort = Exclude<Effort, 'default'>;
export const DELEGATE_EFFORTS: readonly DelegateEffort[] = [...CODEX_EFFORTS];

export function isDelegateEffort(v: unknown): v is DelegateEffort {
  return typeof v === 'string' && (DELEGATE_EFFORTS as readonly string[]).includes(v);
}

/** 键顺序是主会话界面顺序；委派和费用各自保留原顺序。acp 指共用 ACP 适配器的三家。 */
export const MAIN_ENGINES = {
  claude:    { label: 'Claude',           family: 'claude',    acp: false, tunable: true,  delegate: 1, usage: 1 },
  agy:       { label: 'Antigravity',      family: 'agy',       acp: false, tunable: true,  delegate: 2, usage: 3 },
  codex:     { label: 'Codex',            family: 'codex',     acp: false, tunable: true,  delegate: 3, usage: 2 },
  pi:        { label: 'Pi',               family: 'pi',        acp: false, tunable: false, delegate: 6, usage: 6 },
  codebuddy: { label: 'CodeBuddy',        family: 'codebuddy', acp: true,  tunable: true,  delegate: 4, usage: 4 },
  dsh:       { label: 'DeepSeek Harness', family: 'dsh',       acp: true,  tunable: true,  delegate: 5, usage: 5 },
  kirocli:   { label: 'Kiro CLI',         family: 'claude',    acp: true,  tunable: true,  delegate: 7, usage: 7 },
} as const;
export type MainEngineId = keyof typeof MAIN_ENGINES;
export const MAIN_ENGINE_IDS: readonly MainEngineId[] = Object.keys(MAIN_ENGINES) as MainEngineId[];
export const USAGE_ENGINE_IDS: readonly MainEngineId[] = [...MAIN_ENGINE_IDS].sort((a, b) => MAIN_ENGINES[a].usage - MAIN_ENGINES[b].usage);
export const ENGINE_LABELS = Object.fromEntries(MAIN_ENGINE_IDS.map(id => [id, MAIN_ENGINES[id].label])) as Record<MainEngineId, string>;

export function isMainEngineId(v: unknown): v is MainEngineId {
  return typeof v === 'string' && (MAIN_ENGINE_IDS as readonly string[]).includes(v);
}

const CLAUDE_MAIN_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** 主会话配置里的思考强度是否合法，不核对具体模型。'default' 表示跟随模型默认，不发给引擎；Kiro 没有思考强度，只有它 */
export function isMainEffort(engine: MainEngineId, v: unknown): v is Effort {
  if (typeof v !== 'string') return false;
  if (engine === 'kirocli') return v === 'default';
  if (engine === 'pi' || engine === 'codebuddy' || engine === 'dsh') return isSafeEffortValue(v);
  if (engine === 'codex') return v === 'default' || (CODEX_EFFORTS as readonly string[]).includes(v);
  return CLAUDE_MAIN_EFFORTS.includes(v);
}

/** 没有选过思考强度时的取值 */
export function defaultMainEffort(engine: MainEngineId): Effort {
  return engine === 'codebuddy' || engine === 'dsh' || engine === 'kirocli' ? 'default' : 'medium';
}

export interface Workspace {
  /** 绝对路径，作为唯一 ID */
  path: string;
  /** 显示名（文件夹名） */
  name: string;
}

/**
 * 会话列表的状态点（优先级从高到低）：
 * attention=橙色（需要你处理：AskUserQuestion 提问 / ExitPlanMode 计划审阅等待回应），
 * waiting=绿色空心（模型这一轮已答完，在等后台委派 / 子代理 / 排队消息），
 * running=绿色（执行中），
 * error=红色（这一轮出错停下，查看不清除；重发消息 / 重试成功 / 回退后才消失），
 * retry=琥珀色空心（出错后在等自动重试，如额度用尽等重置），
 * unread=蓝色（已完成未查看），null=不显示（看过了）
 */
export type SessionDot = 'attention' | 'waiting' | 'running' | 'error' | 'retry' | 'unread' | null;

/** 计划结局：pending=待审批，approved=已批准执行，handoff=已转新会话执行，dropped=未执行（被改 / 被丢弃） */
export type PlanStatus = 'pending' | 'approved' | 'handoff' | 'dropped';

/** 会话最近一次计划的摘要（记录在 state.json，不扫描会话记录） */
export interface PlanBrief {
  status: PlanStatus;
  /** ExitPlanMode 的 tool_use id，用于定位计划块 */
  toolUseId?: string;
  /** status=handoff 时，执行计划的新会话 id */
  handoffTo?: string;
  /** status=approved 时，是否倒计时超时自动批准 */
  auto?: boolean;
  at: number;
}

/** 运行中但在等后台时的明细（模型这一轮已答完）；不在等时为 null */
export interface WaitingDetail {
  /** 还在跑的后台委派数 */
  delegates: number;
  /** 要等的后台子代理 / 任务数 */
  awaited: number;
  /** 排队 / 已注入待处理的消息数 */
  queued: number;
}

/**
 * 置顶来源：manual=用户手动置顶（一直保留到取消）；
 * auto=自动置顶（新会话 / 执行中 / 有状态点时一直保留；状态点消失后空闲满 15 分钟回到工作空间列表，查看会顺延）
 */
export type PinKind = 'manual' | 'auto';

export interface SessionOrigin {
  sessionId: string;
  kind: 'plan' | 'handoff' | 'send';
}

export interface SessionSummary {
  engine?: MainEngineId;
  id: string;
  cwd: string;
  title: string;
  /** 上次活动时间，毫秒时间戳 */
  lastActiveAt: number;
  dot: SessionDot;
  /** 会话正在启动、执行或等待活跃的后台任务 */
  running?: boolean;
  /** 首条消息没发出去、已退回草稿：磁盘上没有记录，打开时按新会话处理 */
  draft?: true;
  /** 置顶状态；null=未置顶 */
  pinned: PinKind | null;
  /** 这个会话实际使用的账号 id：会话绑定的账号 ?? 新会话默认账号 */
  account?: string | null;
  /** 会话绑定了账号但该账号已被移除（含被隐藏的本机默认账号）时为 true；此时 account 字段给绑定的原 id */
  accountMissing?: boolean;
  /** 正在进行中的单会话账号切换（等待安全点或切换中）；无则为 null */
  accountSwitching?: { to: string; since: number } | null;
  /** 这个会话最近一次使用的配置（发送 / 切换模型时由服务端记下）；没有记录的旧会话不带 */
  config?: SessionConfig;
  /** 没有 config 记录时，从会话记录里最后一条 assistant 消息推断出的模型（原始 id，如 claude-sonnet-5-5-20260101；前端用 canonicalModel 归一） */
  lastModel?: string;
  /** 这个会话最近一次生成的计划；没生成过计划不带 */
  plan?: PlanBrief;
  /** 这个会话里转到新会话执行的计划（按 ExitPlanMode 的 tool_use id 对应执行会话）；没有不带 */
  planHandoffs?: { toolUseId: string; to: string }[];
  /** 这个会话是执行别的会话的计划而新建的：来源会话与计划块 tool_use id */
  planFrom?: { sessionId: string; toolUseId?: string };
  /** 接续来源：计划执行、账号交接或本机 session_send 新建 */
  origin?: SessionOrigin;
  /** 正在跑的常驻后台任务数（不卡住一轮）；0 不带 */
  persistent?: number;
  /** 跨机协同：这个会话是别的机器上的 agent 委派过来的（来源机器与来源会话）；本机自己发起的会话不带 */
  peer?: PeerOrigin;
  /** 跨机协同：这个会话是由其他机器经 session_send 新建的（来源机器名）；本机新建或不经 session_send 新建不带 */
  createdBy?: string;
  /** 互动会话：会话里调用过 session_send 工具或收到过会话间消息；普通会话不带 */
  talk?: true;
  /** 自我优化 Skill 页的阶段会话：不进左侧会话列表与置顶，只在面板里内嵌展示 */
  hidden?: boolean;
  /** 阶段会话属于哪个 skill 的哪个阶段（hidden 时带） */
  skillOpt?: { target: string; stage: 'struct' | 'cases' | 'effect' | 'improve' | 'trigger' };
}

/** 跨机协同的来源：哪台机器上的哪个会话发来的委派（title 每次请求刷新） */
export interface PeerOrigin {
  machine: string;
  sessionId: string;
  title: string;
}

/** GET /api/collab/info：对方是支持跨机协同的 Cosyee 时返回 */
export interface CollabInfo {
  version: string;
  /** 本机别名（Tailscale 节点名，取不到时用主机名） */
  machine: string;
  /** 跨机协同工作空间：别的机器委派过来的会话在这里新建 */
  workspace: string;
  /** 新建协同会话用的默认配置 */
  defaults: SessionConfig;
  /** 系统：windows / macOS / linux 等 */
  os?: string;
  /** 跨机协作信箱协议版本（支持信箱时为 1） */
  mailbox?: number;
  /** 支持通用加密存储 vault 跨机同步与密钥下发时的协议版本（1 或 2） */
  vault?: 1 | 2;
}

/** GET /api/collab/peers：可协同的机器 */
export interface CollabPeer {
  /** 机器短名（也是委派时的代理名） */
  name: string;
  /** 委派时用的代理名（与本地代理重名时加 remote- 前缀） */
  agent: string;
  /** http://<ip>:<port> */
  url: string;
  os?: string;
  version?: string;
  workspace?: string;
  online: boolean;
  /** 对端支持 vault 跨机同步时的协议版本（1 或 2） */
  vault?: 1 | 2;
}

export interface CollabPeersResponse {
  /** 本机别名 */
  self: string;
  peers: CollabPeer[];
}

/** GET/POST /api/collab/settings */
export interface CollabSettings {
  /** 跨机协同工作空间；空 = ~/.cosyee/collab-workspace */
  workspace?: string;
}

/**
 * 会话悬浮卡片的详情：悬停时才读（不随列表下发），由会话记录统计得出。
 * 只统计主线程、当前链（rewind 废弃的分支不算）；文本都已压成单行并截断。读不到的项为 null，不编造。
 */
export interface SessionDetail {
  /** 第一条带时间戳的消息时间，毫秒 */
  createdAt: number | null;
  /** 最后一条带时间戳的消息时间，毫秒 */
  lastMessageAt: number | null;
  /** 用户真实发送的消息条数（不含工具结果、系统注入） */
  userMessages: number;
  /** 工具调用次数 */
  toolCalls: number;
  /** 用户的第一条 / 最后一条消息；只有一条时 lastPrompt 为 null */
  firstPrompt: string | null;
  lastPrompt: string | null;
  /** 助手最后一段文字回复 */
  lastReply: string | null;
  /** 助手最后一段文字回复的完整原文（未压行、未截断）；仅带 full=1 时返回 */
  lastReplyFull?: string | null;
  /** 最后一条 assistant 消息的模型（原始 id） */
  model: string | null;
  /** 记录里最后一次出现的 git 分支（detached HEAD 时为 null） */
  branch: string | null;
  /** 最近一次请求的上下文占用（输入 + 缓存读写），token */
  contextTokens: number | null;
  /** 正在进行中的单会话账号切换（等待安全点或切换中）；无则为 null */
  accountSwitching?: { to: string; since: number } | null;
}

/** GET /api/sessions/:id/usage/by-account 的单段账号用量 */
export interface SessionAccountUsageSegment {
  account: string;
  from: number;
  to: number | null;
  tokens: number;
  cost: number;
  switch?: { forced: boolean };
}

/** GET /api/sessions/:id/usage/by-account 返回体 */
export interface SessionUsageByAccount {
  segments: SessionAccountUsageSegment[];
}

/** 「已删除」列表里的一项（软删除：只是从列表隐藏，会话记录文件原样保留） */
export interface DeletedSession {
  id: string;
  cwd: string;
  /** 删除时的标题快照 */
  title: string;
  /** 删除时间，毫秒时间戳 */
  deletedAt: number;
  origin?: SessionOrigin;
}

export interface Account {
  name: string;
  /** 例如 'Pro' / 'Max'；未知为 null */
  plan: string | null;
}

/** 账号切换列表里的一项。不含邮箱、uuid 等身份信息。 */
export interface AccountEntry {
  /** 'default' = 默认账号（基础配置目录） */
  id: string;
  /** 用户起的备注名；默认账号为空 */
  label: string;
  /** 显示名（来自登录信息）；未登录 / 读不到为 null */
  name: string | null;
  plan: string | null;
  /** 本地有登录凭据（不保证凭据仍有效） */
  loggedIn: boolean;
  active: boolean;
  isDefault: boolean;
  /** 是否为本账号类型（claude / api / kiro）的默认委派账号；与 isDefault（基础配置目录账号）无关 */
  delegateDefault?: boolean;
  /** 用户在 Cosyee 里停用了：保持登录与刷新，但不出现在可选列表 */
  disabled?: boolean;
  /** 是否在额度面板显示 */
  showInQuota?: boolean;
  /** 委派同时运行上限（仅非默认 12 时下发） */
  maxRuns?: number;
  /** 订阅开始时间，毫秒（来自登录信息）。官方不提供到期日，前端据此按月推算并标明是推算；读不到为 null / 不带 */
  subscribedAt?: number | null;
  /** 登录凭据的失效时间，毫秒（到时需要重新登录）；读不到为 null / 不带 */
  loginExpiresAt?: number | null;
  /** API 账号（API Key + 可选的自定义 Base URL）才有；claude.ai 登录的账号没有 */
  api?: AccountApiInfo;
  /** Kiro 账号（本机 kiro.rs 代理）才有；这类账号不下发 api */
  kiro?: AccountKiroInfo;
  /** CodeBuddy 主代理账号：经内嵌网关用一个已登录的 CodeBuddy 账号（同时带 api，按 API 账号分组与计费） */
  codebuddy?: { accountId: string; loggedIn: boolean };
  /** API 接入账号（普通 API / Kiro / CodeBuddy 主账号）的类型标签（如 wb、kiro），用于主会话同类型自动换号分组；无类型不带 */
  apiTag?: string;
  /** 模型映射可编辑：账号有「模型来源」（能列出可选模型、能恢复默认映射）才带；界面按它显示「模型映射」按钮 */
  modelMap?: AccountModelMapInfo;
  /** 重置探测调度状态（仅 Claude 订阅账号下发） */
  resetProbe?: ResetProbeStatus;
  /** 最近一次测试连通性结果摘要 */
  lastTest?: AccountLastTest;
}

export interface AccountModelMapInfo {
  /** 映射是用户手动配置的；false = 自动 / 默认映射 */
  custom: boolean;
  /** 非自定义时后台是否按来源自动更新映射（true = 自动，false = 只是默认映射） */
  autoUpdates: boolean;
  /** 模型来源标识（仅用于区分，界面不据此分支） */
  source: string;
  /** 该账号没有单独配置，当前生效的是所在类型的组映射 */
  followsGroup?: boolean;
}

/** GET /api/accounts/model-map：模型来源信息与可选模型 */
export interface ModelMapOptions {
  source: { label: string; autoUpdates: boolean };
  models: string[];
}

/** API 账号的认证方式：apiKey = ANTHROPIC_API_KEY（x-api-key 头）；authToken = ANTHROPIC_AUTH_TOKEN（Authorization: Bearer） */
export type ApiAuthType = 'apiKey' | 'authToken';

/** API 账号的配置（不含密钥本身） */
export interface AccountApiInfo {
  /** 空字符串 = 官方地址 */
  baseUrl: string;
  authType: ApiAuthType;
  /** 下面的 models 来自类型分组的共享映射（账号自己没配）；编辑账号时不要把它当成账号自己的映射预填 */
  followsGroup?: boolean;
  /** 密钥末 4 位，用于辨认；密钥太短时为空 */
  keyHint: string;
  /** 模型映射；没配置时不存在（= 不介入，别名原样发给服务商） */
  models?: ApiModelMap;
}

/** 可重映射的模型别名：CLI 用 ANTHROPIC_DEFAULT_<别名>_MODEL 把它换成实际请求的模型 */
export const MODEL_ALIASES = ['sonnet', 'opus', 'fable', 'haiku'] as const;
export type ModelAlias = (typeof MODEL_ALIASES)[number];

/** 映射表里的一项：别名或自定义条目指向的实际模型 */
export interface ApiModelTarget {
  /** 实际发给服务商的模型 id */
  id: string;
  /** 菜单里显示的名字；空 = 用 id */
  label?: string;
  /** 声明该模型支持 100 万 token 上下文 */
  m1?: boolean;
}

/**
 * API 账号的模型映射。四个别名走 CLI 原生的别名重映射（环境变量），
 * extra 里的条目直接作为 --model 的值发出去。整个对象缺省 = 不介入。
 */
export interface ApiModelMap {
  /** 别名 → 实际模型；某个别名没配 = 该别名不重映射，也不进菜单 */
  alias?: Partial<Record<ModelAlias, ApiModelTarget>>;
  /** 兜底：映射表以外的模型名落到这里 */
  fallback?: string;
  /** 自由添加的条目，进菜单的「自定义模型」子菜单 */
  extra?: ApiModelTarget[];
}

/** 服务端探测到的模型列表（供映射表的下拉用） */
export interface ApiModelListing {
  /** 实际请求成功的端点 */
  url: string;
  /** 模型 id；按服务商返回的顺序 */
  models: string[];
}

/**
 * CLI 报告的可用模型（initialize 控制请求的 models，按账号拉取）。模型菜单以它为准，拉不到时退回内置表。
 * 订阅账号：别名 + 若干全名；API 账号：只有别名（映射过的别名 displayName 已是映射名）。
 */
export interface CliModel extends ModelEffortMeta {
  /** 传给 --model / set_model 的值 */
  value: string;
  /** 实际模型（别名解析后；映射过的别名是映射值，可能带 [1m]） */
  resolvedModel?: string;
  displayName: string;
  description?: string;
  /** 支持的思考强度（声明顺序，可为动态值）；不存在 = 不支持强度 */
  efforts?: Effort[];
  /** Codex：模型默认思考强度；不存在 / null = 没有明确默认值 */
  defaultEffort?: Effort | null;
}

export interface CliModelList {
  models: CliModel[];
  /** 拉取时间（ms） */
  at: number;
}

/** 委派后端：claude = Claude CLI（无头 claude -p）；agy = Antigravity（agy acp）；codex = OpenAI Codex（codex app-server）；codebuddy = 腾讯 CodeBuddy Code（codebuddy --acp）；dsh = DeepSeek Harness（dsh --profile acp）；pi = Pi Agent（pi --mode rpc）；kirocli = Kiro CLI（kiro-cli acp，v3 引擎，登录态与 kiro.rs 里的 Kiro 账号共用） */
export type DelegateBackendId = MainEngineId;
export const DELEGATE_BACKEND_IDS: readonly DelegateBackendId[] = [...MAIN_ENGINE_IDS].sort((a, b) => MAIN_ENGINES[a].delegate - MAIN_ENGINES[b].delegate);
export const DELEGATE_LABELS = {
  ...Object.fromEntries(DELEGATE_BACKEND_IDS.map(id => [id, ENGINE_LABELS[id]])), dsh: 'DeepSeek',
} as Readonly<Record<DelegateBackendId, string>>;
export function isDelegateBackendId(v: unknown): v is DelegateBackendId {
  return typeof v === 'string' && (DELEGATE_BACKEND_IDS as readonly string[]).includes(v);
}

/** 委派账号类型（group 唯一决定 backend） */
export type DelegateAccountGroup = DelegateBackendId | 'api' | 'kiro';
export const DELEGATE_ACCOUNT_GROUPS: readonly DelegateAccountGroup[] = DELEGATE_BACKEND_IDS.flatMap<DelegateAccountGroup>(
  id => id === 'claude' ? [id, 'api', 'kiro'] : [id],
);
export const DELEGATE_GROUP_BACKEND = Object.fromEntries(DELEGATE_ACCOUNT_GROUPS.map(group =>
  [group, group === 'api' || group === 'kiro' ? 'claude' : group],
)) as Readonly<Record<DelegateAccountGroup, DelegateBackendId>>;
export function isDelegateAccountGroup(v: unknown): v is DelegateAccountGroup {
  return typeof v === 'string' && (DELEGATE_ACCOUNT_GROUPS as readonly string[]).includes(v);
}
export function backendForGroup(group: DelegateAccountGroup): DelegateBackendId {
  return DELEGATE_GROUP_BACKEND[group];
}

/** 账号停用的存储族：claude 族覆盖 Claude 订阅 / API / Kiro（同在 AccountManager 一个存储里） */
export type AccountFamily = (typeof MAIN_ENGINES)[MainEngineId]['family'];
export const ACCOUNT_FAMILIES: readonly AccountFamily[] = [...new Set(DELEGATE_BACKEND_IDS.map(id => MAIN_ENGINES[id].family))];
export function isAccountFamily(v: unknown): v is AccountFamily {
  return typeof v === 'string' && (ACCOUNT_FAMILIES as readonly string[]).includes(v);
}
export function familyForGroup(group: DelegateAccountGroup): AccountFamily {
  return isDelegateAccountGroup(group) ? MAIN_ENGINES[backendForGroup(group)].family : group;
}
export function familyForBackend(backendId: string): AccountFamily | null {
  return isMainEngineId(backendId) ? MAIN_ENGINES[backendId].family : null;
}

/** GET /api/account-usage 返回：账号当前占用情况（移除确认提示用） */
export interface AccountUsage {
  /** 正在执行的会话或委派任务数 */
  running: number;
  /** 绑定该账号的会话数（仅统计 Claude 族，其他族为 0） */
  boundSessions: number;
  /** 是否为所属账号族当前生效的默认账号（适用于所有族） */
  isDefault: boolean;
  /** 移除该族默认账号后回落的下一个可用账号 id（没有则为 null；isDefault 为 true 时带） */
  nextDefault?: string | null;
  /** 它是哪些委派组的默认账号 */
  delegateDefault: DelegateAccountGroup[];
}

/**
 * 委派路线：某个代理类型由哪个账号类型（group，唯一决定 backend）、用什么模型与强度执行。
 * 不再绑定具体账号；运行时按该账号类型的「默认账号 → 其余已登录账号」顺序选择。
 * - claude / api / kiro（backend = 'claude'）：model 是别名或模型 id，null = 跟随主会话当前的模型；effort null = 跟随主会话（仅允许 Effort）。
 * - agy：model 是基础模型（DelegateModel.value），null = 用 agy 自己的默认；effort null = 默认。
 * - codex：model 是模型 id，null = 用该账号的默认模型；effort null = 默认（支持 DelegateEffort）。
 * - codebuddy：model 是模型 id，null = 用该账号的默认模型；effort null = 默认（按模型支持的档位就近取）。
 * - dsh：model 是模型名（如 deepseek-v4-pro），null = 用 dsh 的默认模型；effort null = 默认（off / low / high / max 就近取）。
 * - pi：model 是提供方下的模型 id，null = Pi 给该提供方选的默认模型；effort null = 默认（none → off，ultra → max）。
 * - kirocli：model 是 Kiro 模型 id（如 auto、claude-sonnet-4.5），null = auto；effort 不生效（Kiro 的模型都不支持强度）。
 * 生效优先级：类型自己的路线 > 智能体定义里的 model / effort > 默认路线。
 */
export interface SubagentRoute {
  backend: DelegateBackendId;
  /** 账号类型（唯一决定 backend） */
  group: DelegateAccountGroup;
  /** @deprecated 不再绑定具体账号，服务端忽略；保留可选字段仅作兼容 */
  accountId?: string;
  /** 仅由服务端内部（如 Skill 优化阶段会话专属快照）设置：该账号在 group 内可用时优先排到候选首位 */
  pinAccount?: string;
  model: string | null;
  effort: DelegateEffort | null;
  /**
   * 备选账号类型（有序）：主类型不可用（没有可用账号 / 额度回避）或新任务没能开始时，按顺序换下一个类型。
   * 同一条路线里账号类型只能出现一次（主类型也算）；只出现在配置里的路线，服务端展开出的单步路线不带它。
   */
  fallbacks?: SubagentRouteStep[];
}

/** 路线的一个备选账号类型：backend 由 group 推出，各自选模型与思考强度 */
export interface SubagentRouteStep {
  group: DelegateAccountGroup;
  model: string | null;
  effort: DelegateEffort | null;
}

/** 单个账号默认最多同时运行的委派数 */
export const DEFAULT_DELEGATE_MAX_RUNS = 12;
/** 委派同时运行上限的可配置上界 */
export const DELEGATE_MAX_RUNS_LIMIT = 64;

/**
 * 子代理配置（全局，上下文栏「子代理」里设置）。
 * GET /api/subagents 取 SubagentState；POST /api/subagents 整体提交 SubagentConfig，返回 { ok, state: SubagentState }。
 * 改动对运行中的会话立即生效（工具开关经 permissions.deny 推送；新启动的会话按启动时的配置注册）。
 */
export interface SubagentConfig {
  /**
   * 委派：
   * - default = 默认路线（null = 还没选）
   * - agents = 代理类型名 → 自己的路线，不含某类型 = 跟随默认
   */
  delegate: {
    default: SubagentRoute | null;
    agents?: Record<string, SubagentRoute>;
  };
  /** 在界面分组里隐藏的代理类型名（只影响界面分组显示，不影响启用/派发） */
  hiddenAgents?: string[];
}

/**
 * 某个代理类型（智能体，如 Explore / Plan / general-purpose / 自定义）的单独模型 / 强度配置。
 * null = 不单独设置。
 */
export interface SubagentTypeOverride<M extends string = string, E extends string = Effort> {
  model: M | null;
  effort: E | null;
}

/** 代理类型名 → 单独配置；缺省 / 不含某类型 = 该类型全部跟随默认 */
export type SubagentTypeOverrides<M extends string = string, E extends string = Effort> = Record<string, SubagentTypeOverride<M, E>>;

/**
 * 可配置的代理类型（GET /api/subagents 的 SubagentState.agents）：委派后端可用的智能体
 * （内置 Explore / Plan / general-purpose + 项目 / 用户 / 插件里的自定义智能体）。
 * 开关统一一份记录（POST /api/agents 传 { name, enabled }，状态见 SubagentState.disabledAgents）。
 */
export interface SubagentTypeInfo {
  name: string;
  description: string;
  source: 'builtin' | 'projectSettings' | 'userSettings' | 'plugin';
  /** 只读类型（Explore / Plan）：委派后端里强制不能改文件 */
  readOnly?: boolean;
  /** 智能体定义里写的模型 / 强度（frontmatter），没写不给 */
  model?: string;
  effort?: Effort;
}

/** GET /api/subagents/agent-prompt 返回的代理定义正文 */
export interface SubagentAgentPromptResponse {
  name: string;
  source: SubagentTypeInfo['source'];
  path?: string;
  prompt: string;
}

export const DEFAULT_SUBAGENTS: SubagentConfig = {
  delegate: {
    default: null,
    agents: {
      research: { backend: 'claude', group: 'claude', model: 'haiku', effort: 'xhigh' },
      verify: { backend: 'claude', group: 'claude', model: 'haiku', effort: 'high' },
      implement: { backend: 'claude', group: 'claude', model: 'sonnet', effort: 'high' },
      'ui-review': { backend: 'claude', group: 'claude', model: 'opus', effort: 'high' },
    },
  },
};

/** 某种子代理在本机能不能用；reason = 不能用的原因（给界面显示，如「未安装 Antigravity CLI」） */
export interface SubagentAvailability {
  ok: boolean;
  reason?: string;
}

/** 委派路线可选的账号（只列现在能用的：后端已安装、账号已登录） */
export interface SubagentAccountOption {
  backend: DelegateBackendId;
  /** AccountEntry.id、AgyAccountEntry.id、CodexAccountEntry.id 或 PiAccountEntry.id */
  id: string;
  /** 显示名（备注名 > 登录名） */
  label: string;
  /** 分组：Claude 订阅 / API / Kiro / Antigravity / Codex / CodeBuddy / DeepSeek / Pi / Kiro CLI */
  group: DelegateAccountGroup;
  /** 是否按订阅计费（目前只有 Pi 给：订阅登录 = true，API Key / 自定义接口 = false） */
  subscription?: boolean;
  /** 是否为本账号类型（group）的默认委派账号 */
  delegateDefault?: boolean;
}

export interface SubagentState {
  config: SubagentConfig;
  /** 查询时带了会话 id、且该会话仍在用修改前的设置（profile 与当前全局不同）时为 true */
  sessionStale?: boolean;
  /** 委派路线可选的账号（只含能用的） */
  accounts: SubagentAccountOption[];
  /** 当前服务进程的委派账号选项序号，从 0 起；重连后以 GET 重建，不是账号快照或配置版本。 */
  accountOptionsRevision?: number;
  /** 各账号类型当前生效的默认委派账号 id（显式设置或列表第一个可用账号）；该类型无可用账号时省略 */
  defaultAccounts?: Partial<Record<DelegateAccountGroup, string>>;
  /** 自己的路线不可用、改用默认路线的代理类型 → 原因；没有为空对象 */
  routeFallbacks: Record<string, string>;
  /**
   * 配置里每条路线现在能不能用（账号登录状态与额度窗口）：默认路线的 key 是 'default'，类型自己的路线是 `agent:<类型名>`。
   * mcp = false：该路线的子代理用不了 MCP。
   * chainIndex：路线配了备选且当前生效的不是主类型时，生效的是第几项（0 = 主类型，1 = 备选 1…）。
   * `group:<账号类型>`：该类型有合格候选账号但全部因运行环境（目前只有 dsh 的 Node.js 版本）被筛掉时的受控原因。老服务端不给
   */
  routeStatus?: Record<string, SubagentAvailability & { mcp?: boolean; chainIndex?: number }>;
  /** 可配置的代理类型（按当前工作区解析项目级智能体；GET /api/subagents?cwd=...）；老服务端不给 */
  agents?: SubagentTypeInfo[];
  /** 已关闭代理类型名（与 usage.disabledAgents 同源）；老服务端可能不给或返回按模式分组的对象 */
  disabledAgents?: string[];
  /** 上次探测启动成本之后 CLI 版本变了的委派后端（面板提醒运行探测 skill）；没有时不带 */
  probeStale?: DelegateProbeStale[];
}

export type SubagentAccountView = Pick<SubagentState,
  'accounts' | 'defaultAccounts' | 'routeFallbacks' | 'routeStatus'>;

/** 按 (group, id) 定位。先移出删除和更新的行，再按最终下标放入 upserts，其余行保持相对顺序。 */
export interface SubagentAccountPatch {
  baseRevision: number;
  revision: number;
  upserts: Array<{ index: number; account: SubagentAccountOption }>;
  removals: Array<Pick<SubagentAccountOption, 'group' | 'id'>>;
  /** 出现时完整替换路线展示字段，省略的可选字段一并清除。 */
  routes?: Omit<SubagentAccountView, 'accounts'>;
}

/** 委派后端 CLI 版本与上次探测时不同 */
export interface DelegateProbeStale {
  backend: DelegateBackendId;
  /** 上次探测时的版本 */
  from: string;
  /** 现在装的版本 */
  to: string;
}

/** 某个委派后端上次探测启动成本时的 CLI 版本（state.json delegateProbe） */
export interface DelegateProbeRecord {
  version: string;
  at: number;
}

/** 委派后端的一个基础模型；efforts 为空 = 不分思考强度 */
export interface DelegateModel extends ModelEffortMeta {
  value: string;
  displayName: string;
  efforts: DelegateEffort[];
  /** Codex：模型默认思考强度；不存在 / null = 没有明确默认值 */
  defaultEffort?: DelegateEffort | null;
  /** 是否为引擎报告的默认模型 */
  isDefault?: boolean;
}

/**
 * GET /api/delegate/models?backend=claude|agy|codex|codebuddy|dsh|pi|kirocli&account=<账号 id>&cwd=（?refresh=1 强制重新拉取）：该委派账号可用的模型。
 * 不传 backend = agy；不传 account = 该后端的当前账号。后端未安装 / 账号未登录时返回 503 + 错误信息。
 */
export interface DelegateModelList {
  models: DelegateModel[];
  /** 后端自己的默认模型与思考强度 */
  current: { model: string; effort: DelegateEffort | null } | null;
  at: number;
}

export interface AccountList {
  list: AccountEntry[];
  /** 当前正在进行的登录（添加 / 重新登录账号），没有为 null */
  login: AccountLogin | null;
  /** list() 去重时隐藏的重复条目数（同一个真实账号添加了多次）；没有时省略或为 0 */
  duplicates?: number;
  /** 上面的重复数按账号类型拆开：订阅（同一个 Claude 账号）、API（同一个地址 + Key）、Kiro（同一个登录邮箱） */
  duplicateKinds?: Partial<Record<'claude' | 'api' | 'kiro', number>>;
  /** 子代理按类型选用的账号；老服务端没有。见 SubagentAccounts */
  subagent?: SubagentAccounts;
  /** 类型分组（AccountEntry.apiTag）的共享模型映射；没配过的类型不在里面 */
  apiGroups?: Record<string, { models: ApiModelMap }>;
}

/**
 * 账号分主代理 / 子代理两部分：
 * - 主代理：上面的 list；每个会话绑定自己的账号（新会话默认账号 = list 里 active 的那个）。
 * - 子代理：按类型各选一个账号，复用账号列表里已有的登录态，不单独登录；与主代理当前账号无关。
 *   原生子代理（Agent 工具）在主进程里运行，只能跟随主代理的账号，没有单独的选项。
 *   Claude 委派：从上面的 list 里选（claude.ai 登录 / API / Kiro 都行）。执行环境与主代理隔离：
 *   每个账号另有一个子代理配置空间，登录态从主代理空间复制过去（双向同步令牌刷新），会话记录、输入历史等运行状态各自独立，
 *   skill / 智能体 / 命令 / 插件 / 设置 / 全局 CLAUDE.md 与主代理共享。
 *   Antigravity 委派：就是 AgyAccountList 里 active 的那个账号（原有接口不变）。
 * POST /api/accounts/subagent {id} → AccountList   设置 Claude 委派用的账号；只影响新的委派，已有的委派继续用原来的账号。
 */
export interface SubagentAccounts {
  /** Claude 委派使用的账号 id（AccountEntry.id）；该账号被移除时服务端退回 'default' */
  claude: string;
  /** 复制 / 同步登录态失败的原因（给界面显示）；正常时省略 */
  claudeError?: string;
}

export interface AccountDedupeResult {
  /** 删掉的重复条目数 */
  removed: number;
  /** 因默认账号 / 当前账号 / 正在登录 / 有执行中会话或委派任务而保留的条目数 */
  skipped: number;
}

/** Kiro 账号的登录方式：google / github = 在 Kiro 官方登录页授权；builderId / idc = 设备码登录；kiroIde / kiroCli = 导入本机已有的登录；apiKey = Kiro API Key（ksk_…） */
export type KiroLoginMethod = 'google' | 'github' | 'builderId' | 'idc' | 'kiroIde' | 'kiroCli' | 'apiKey';

/** Kiro 账号的公开信息：不含令牌、clientSecret、密钥 */
export interface AccountKiroInfo {
  method: KiroLoginMethod;
  /** 凭据的登录邮箱（kiro.rs 查过额度后才有；API Key 登录可能一直没有） */
  email?: string | null;
  /** 账号在虚拟机里登录和使用，不经 kiro.rs：proxy、credential 不适用，也不能用于 Claude 会话 */
  vm?: true;
  /** 内置 kiro.rs 服务的状态（全部 Kiro 账号共用一个服务，随 cosyee 启动） */
  proxy: 'stopped' | 'starting' | 'ready' | 'failed';
  error: string | null;
  /** 该账号凭据在 kiro.rs 里的状态（服务没在跑或还没读到 = unknown） */
  credential: KiroCredentialState;
  /** 仅 credential 为 unknown 时展示同一账号、代次、代理运行周期和已核实原目录的上次确认值。
   * at 为原确认时间（毫秒），不据余额、安装或登录推断。代理停止、账号失效、移除或来源不明时省略。 */
  lastCredential?: { state: Exclude<KiroCredentialState, 'unknown'>; at: number };
  /** credential 为 disabled 时 kiro.rs 给的原因 */
  credentialReason?: string | null;
  /** 模型映射：默认从服务 /v1/models 自动拉取生成；还没拉到 = 没有，菜单用 CLI 内置别名 */
  models?: ApiModelMap;
  /** models 是用户手动配置的（后台刷新不覆盖）；没有 = 自动 */
  modelsCustom?: boolean;
  /** 该账号能否作为 Kiro CLI 子代理后端（共用 kiro.rs 里的同一份凭据）：本机装了 kiro-cli 且凭据可用 */
  kirocli?: boolean;
  /** kirocli 为 false 时的原因（没装 kiro-cli / 旧版独立端口账号 / 凭据不可用） */
  kirocliReason?: string | null;
  /** 是否为 kirocli 账号类型的默认委派账号 */
  kirocliDelegateDefault?: boolean;
}

/** kirocliReason：本机没装 kiro-cli（界面上不当成账号问题提示） */
export const KIROCLI_NOT_INSTALLED = '未安装 Kiro CLI';

/** ok = 可用；quota = 额度用完被 kiro.rs 停用；disabled = 因其它原因被停用；missing = 服务里没有这个凭据 */
export type KiroCredentialState = 'ok' | 'quota' | 'disabled' | 'missing' | 'unknown';

export interface KiroBalance {
  subscription: string | null;
  used: number;
  limit: number;
  /** 重置时间，毫秒时间戳；未知为 null */
  resetsAt: number | null;
}

export interface KiroEngineVersion {
  /** 版本号：ZyphrZero/kiro.rs 的 release tag（如 v0.9.9）。字段名沿用旧的 commit */
  commit: string;
  /** 发布时间，毫秒 */
  date: number | null;
  /** release 名 */
  title: string | null;
}

/** kiro.rs 引擎：ZyphrZero/kiro.rs 的 GitHub Release 预编译包（校验 SHA256 后安装） */
export interface KiroEngineStatus {
  /** env = COSYEE_KIRO_RS 指定；managed = ~/.cosyee/kiro-rs 里下载的；none = 还没有 */
  source: 'env' | 'managed' | 'none';
  current: KiroEngineVersion | null;
  /** 上次检查到的上游最新版；没检查过为 null */
  latest: KiroEngineVersion | null;
  updateAvailable: boolean;
  checkedAt: number | null;
  build: { state: 'idle' | 'running' | 'failed'; step: string | null; error: string | null };
}

/** 内置 kiro.rs 服务：一个进程托管全部 Kiro 账号（每个账号 = 一个凭据 + 同名分组 + 绑定该分组的客户端 Key） */
export interface KiroServiceStatus {
  /** 总开关：false = 用户停止了服务，会话也不会再自动拉起代理；默认 true */
  enabled: boolean;
  /** Kiro 账号数 */
  accounts: number;
  /** 服务在运行 / 启动失败：0 或 1 */
  running: number;
  failed: number;
  /** 正在执行的 Kiro 会话数（停止 / 重启前确认用） */
  busySessions: number;
  /** 服务在运行但还是旧版引擎：0 或 1（重启后用新版） */
  outdated: number;
  /** 凭据可用的 Kiro 账号数 */
  usable: number;
}

/** Antigravity CLI（agy）本体的版本与运行情况；安装 / 升级都走官方渠道，不改它的文件 */
export interface AgyCliStatus {
  installed: boolean;
  /** COSYEE_AGY 指定的程序：只显示，不安装 / 升级 */
  custom: boolean;
  version: string | null;
  /** 官方最新版；没查过或查不到 = null */
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: number | null;
  checkError: string | null;
  /** Cosyee 持有的 agy acp 常驻进程数，其中正在执行任务的数量 */
  processes: number;
  busy: number;
  job: { kind: 'install' | 'update'; state: 'running' | 'failed'; error: string | null } | null;
}

/** OpenAI Codex CLI 本体的版本与运行情况；字段语义同 AgyCliStatus */
export interface CodexCliStatus {
  installed: boolean;
  /** COSYEE_CODEX 指定的程序：只显示，不安装 / 升级 */
  custom: boolean;
  /** 安装方式：npm 全局包 / 官方独立安装包 / 自定义路径；没装为 undefined */
  installKind?: 'npm' | 'standalone' | 'custom';
  version: string | null;
  /** 官方最新版；没查过或查不到 = null */
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: number | null;
  checkError: string | null;
  /** Cosyee 持有的 codex app-server 常驻进程数，其中正在执行任务的数量 */
  processes: number;
  busy: number;
  job: { kind: 'install' | 'update'; state: 'running' | 'failed'; error: string | null } | null;
}

/** 腾讯 CodeBuddy Code CLI（codebuddy）本体的版本与运行情况；字段语义同 CodexCliStatus */
export interface CodeBuddyCliStatus {
  installed: boolean;
  /** COSYEE_CODEBUDDY 指定的程序：只显示，不安装 / 升级 */
  custom: boolean;
  /** 安装方式：npm 全局包 / 其它（官方安装包、包管理器）/ 自定义路径；没装为 undefined */
  installKind?: 'npm' | 'standalone' | 'custom';
  version: string | null;
  /** npm 上的最新版；没查过或查不到 = null */
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: number | null;
  checkError: string | null;
  /** Cosyee 持有的 codebuddy --acp 常驻进程数，其中正在执行任务的数量 */
  processes: number;
  busy: number;
  job: { kind: 'install' | 'update'; state: 'running' | 'failed'; error: string | null } | null;
}

/** Kiro CLI（kiro-cli）本体的版本与运行情况；字段语义同 CodexCliStatus。登录态不归它管：账号共用 kiro.rs 的凭据 */
export interface KiroCliStatus {
  installed: boolean;
  /** COSYEE_KIROCLI 指定的程序：只显示，不安装 / 升级 */
  custom: boolean;
  /** 安装方式：官方安装包 / 自定义路径；没装为 undefined */
  installKind?: 'standalone' | 'custom';
  version: string | null;
  /** kiro-cli update --check 查到的最新版；没查过或查不到 = null */
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: number | null;
  checkError: string | null;
  /** Cosyee 持有的 kiro-cli acp 常驻进程数，其中正在执行任务的数量 */
  processes: number;
  busy: number;
  job: { kind: 'install' | 'update'; state: 'running' | 'failed'; error: string | null } | null;
}

/** DeepSeek Harness（dsh）本体的版本与运行情况；字段语义同 CodexCliStatus */
export interface DshCliStatus {
  installed: boolean;
  /** COSYEE_DSH 指定的程序：只显示，不安装 / 升级 */
  custom: boolean;
  /** 安装方式：npm 全局包 / 自定义路径；没装为 undefined */
  installKind?: 'npm' | 'custom';
  version: string | null;
  /** npm 上的最新版；没查过或查不到 = null */
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: number | null;
  checkError: string | null;
  /** 本机 Node.js 版本低于 dsh 要求（>= 24.9）时的提示；满足为 null */
  nodeError?: string | null;
  /** Cosyee 持有的 dsh acp 常驻进程数，其中正在执行任务的数量 */
  processes: number;
  busy: number;
  job: { kind: 'install' | 'update'; state: 'running' | 'failed'; error: string | null } | null;
}

/** Pi Agent CLI（pi）本体的版本与运行情况；字段语义同 AgyCliStatus（每次委派一个短进程，没有常驻池） */
export interface PiCliStatus {
  installed: boolean;
  /** COSYEE_PI 指定的程序：只显示，不安装 / 升级 */
  custom: boolean;
  /** 安装方式：npm 全局包 / 其它（官方安装器、源码等）/ 自定义路径；没装为 undefined */
  installKind?: 'npm' | 'other' | 'custom';
  version: string | null;
  /** npm 上的最新稳定版；没查过或查不到 = null */
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: number | null;
  checkError: string | null;
  /** 正在执行的委派进程数（Pi 每次委派一个进程，processes 与 busy 相同） */
  processes: number;
  busy: number;
  job: { kind: 'install' | 'update'; state: 'running' | 'failed'; error: string | null } | null;
}

/** 本机组件：Claude CLI、kiro.rs 引擎、Kiro CLI、Antigravity CLI、Codex CLI、CodeBuddy Code、DeepSeek Harness、Pi Agent、GitHub CLI（gh）、办公管理包（offices）、工具包（toolkit）、内置浏览器（agent-browser）、安卓模拟器（android）、代理内核（mihomo / xray）、cosyee 服务端 */
export type ComponentId = 'claude' | 'kiro' | 'kirocli' | 'agy' | 'codex' | 'codebuddy' | 'dsh' | 'pi' | 'gh' | 'ffmpeg' | 'ytdlp' | 'offices' | 'toolkit' | 'browser' | 'android' | 'mihomo' | 'xray' | 'server';
export const COMPONENT_IDS: readonly ComponentId[] = ['claude', 'kiro', 'kirocli', 'agy', 'codex', 'codebuddy', 'dsh', 'pi', 'gh', 'ffmpeg', 'ytdlp', 'offices', 'toolkit', 'browser', 'android', 'mihomo', 'xray', 'server'];

/** 本机组件分组（server 独立展示，不归入分组） */
export type ComponentGroup = 'agent-cli' | 'runtime' | 'cli-tool' | 'pack';
export const COMPONENT_GROUPS: readonly ComponentGroup[] = ['agent-cli', 'runtime', 'cli-tool', 'pack'];
export const COMPONENT_GROUP: Record<Exclude<ComponentId, 'server'>, ComponentGroup> = {
  claude: 'agent-cli',
  codex: 'agent-cli',
  kirocli: 'agent-cli',
  agy: 'agent-cli',
  codebuddy: 'agent-cli',
  dsh: 'agent-cli',
  pi: 'agent-cli',
  kiro: 'runtime',
  browser: 'runtime',
  android: 'runtime',
  mihomo: 'runtime',
  xray: 'runtime',
  gh: 'cli-tool',
  ffmpeg: 'cli-tool',
  ytdlp: 'cli-tool',
  offices: 'pack',
  toolkit: 'pack',
};

/** 管理包组件的一个部件：子 skill、工具开关项或托管依赖 */
export type ComponentPart = {
  id: string;
  name: string;
  kind: 'skill' | 'dep' | 'tool';
  installed: boolean;
  version: string | null;
  /** 上次检查到的最新版；没查过或查不到 = null */
  latest: string | null;
  updateAvailable: boolean;
  /** 只有 kind 'tool' 有：开关状态 */
  enabled?: boolean;
  /** 只有 kind 'tool' 且支持档位时有：可选档位列表与当前档位 */
  levels?: { id: string; name: string }[];
  level?: string;
  /** 只有 kind 'dep' 会有：用的是系统里已有的，不由我们托管更新 */
  system?: boolean;
  /** 给界面显示的补充说明（如需要用系统包管理器安装） */
  note?: string;
  /** 这个部件正在进行（或上次失败）的安装 / 更新任务 */
  job?: ComponentStatus['job'];
  /** 支持登录的部件（如 toolkit 的 context7）：只本地读凭证，不联网 */
  login?: { loggedIn: boolean | null; account?: string | null };
};

/** 本机组件的版本与自动更新状态（GET /api/components） */
export interface ComponentStatus {
  id: ComponentId;
  /** 组件所属分组（server 无分组） */
  group?: ComponentGroup;
  /** 显示名：Claude CLI / kiro.rs / Antigravity CLI / Cosyee 服务端 */
  name: string;
  installed: boolean;
  /** 用户用环境变量指定 / 源码运行：只显示，不检查安装、不自动更新 */
  custom: boolean;
  version: string | null;
  /** 上次检查到的最新版；没查过或查不到 = null */
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: number | null;
  checkError: string | null;
  /** 自动更新开关，默认 true（存 ~/.cosyee/components.json） */
  autoUpdate: boolean;
  /** 正在使用这个组件的任务数；>0 时不自动安装 */
  busy: number;
  /** 有新版、开关开着、不是 custom，但组件忙，等空闲后自动更新 */
  pending: boolean;
  /** 谁执行更新：server 组件由桌面客户端停服务、npm 安装、再启动 */
  updatedBy: 'server' | 'client';
  /** 没安装时能否在「本机组件」里直接安装 */
  installable?: boolean;
  job: { kind: 'install' | 'update'; state: 'running' | 'failed'; error: string | null } | null;
  /** 带常驻服务的组件（目前只有 kiro.rs）：服务状态，可以启动 / 停止 / 重启 */
  service?: ComponentService;
  /** 管理包组件（offices / toolkit）：各部件的状态，可单独安装 / 开关 */
  parts?: ComponentPart[];
  /** 有组件级设置（GET/POST /api/components/:id/settings），如 yt-dlp 的视频下载上限与缓存 */
  hasSettings?: boolean;
}

/** 组件级设置：数值项 + 可选缓存（GET /api/components/:id/settings） */
export interface ComponentSettingsView {
  fields: { key: string; label: string; unit: string; value: number; min: number; max: number; hint: string }[];
  cache?: { bytes: number; hint: string };
}

export interface ComponentService {
  state: 'stopped' | 'starting' | 'ready' | 'failed';
  error: string | null;
  /** false = 用户手动停止（持久化），cosyee 启动时不再自动拉起 */
  enabled: boolean;
  /** 在运行但还是旧版：重启后用新版 */
  outdated: boolean;
  port: number | null;
  /** kiro.rs：账号总数与凭据可用的账号数 */
  accounts: { total: number; usable: number };
}

/**
 * tailnet 内其它设备访问本机 kiro.rs（经 cosyee 服务端 /kiro/ 反代）：POST /api/kiro/tailnet（只给本机原生客户端）。
 * 同一把 Key 两种协议通用；available=false 时只有 reason。
 */
export interface KiroTailnetAccess {
  /** 内网访问开关（POST /api/kiro/tailnet/enabled?enabled=0|1）；关掉时 /kiro/ 转发一律 404 */
  enabled: boolean;
  available: boolean;
  reason?: string;
  /** 专用客户端 Key（x-api-key 或 Authorization: Bearer） */
  apiKey?: string;
  /** Anthropic 协议：客户端自己拼 /v1/messages（ANTHROPIC_BASE_URL） */
  anthropicBaseUrl?: string;
  /** OpenAI 协议：客户端自己拼 /chat/completions、/responses（OPENAI_BASE_URL） */
  openaiBaseUrl?: string;
}

// ───────────── 内置浏览器（agent-browser） ─────────────

/** 页面坐标系（CSS px，相对视口左上角）里的矩形 */
export interface BrowserRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 浏览器身份：每个身份一份独立的登录状态（profile），同一网站可以在不同身份里登录不同账号 */
export interface BrowserProfile {
  /** 'default' 是默认身份（不能删除），其余是 8 位十六进制 */
  id: string;
  name: string;
}

export interface BrowserProfileStatus extends BrowserProfile {
  /** 这个身份的 Chrome 是否在运行（各身份可以同时运行） */
  running: boolean;
  /** 窗口显示状态（没运行时为 'closed'；无界面主机为 'headless'） */
  display: BrowserDisplay;
  /** 谁在操作：user = 用户点了「我来操作」，AI 的点击和按键被暂停 */
  owner: BrowserOwner;
  url: string | null;
  title: string | null;
  /** 正在看画面的窗口数 */
  viewers: number;
}

/** GET /api/browser：内置浏览器的状态 */
export interface BrowserStatus {
  /** agent-browser 是否已安装（没装时面板里直接安装） */
  installed: boolean;
  /** 身份列表，默认身份在第一个 */
  profiles: BrowserProfileStatus[];
  /** 这台主机只能用无界面 Chrome（没有桌面），本机也走推流画面 */
  headless: boolean;
}

/**
 * Chrome 窗口的显示状态。front = 在最前面；hidden = 在后台（透明、点不到、不在任务栏）；
 * closed = 没运行或用户点了窗口的 ×；normal = 普通窗口（Mac、有桌面的 Linux，不做后台隐藏）；
 * headless = 无界面主机
 */
export type BrowserDisplay = 'front' | 'hidden' | 'closed' | 'normal' | 'headless';

/** 谁在操作浏览器 */
export type BrowserOwner = 'ai' | 'user';

// 推流 WebSocket（/api/browser/stream?profile=&view=full|state）上 Cosyee 自己的消息。
// view=state 不推画面，只推 cosyee_state / cosyee_picked / tabs / cosyee_titles 等，给本机窄栏用。
// agent-browser 原有的 frame / tabs / url 消息格式不变（tabs 里的项可带 favicon、loading）。

/** 页签归属方（用户 / 主会话 / 委派子代理） */
export interface BrowserTabOwner {
  kind: 'user' | 'session' | 'delegate';
  caller: string;
  label: string;
  sessionId?: string;
}

/** 面板可移交目标列表项（GET /api/browser/targets） */
export interface BrowserTransferTarget extends BrowserTabOwner {
  conversationId?: string;
  parentCaller?: string;
}

export interface BrowserControlRequest {
  profile?: string;
  owner: BrowserOwner;
  targetId?: string;
}

export type BrowserTabRequest =
  | { profile?: string; action: 'new'; url?: string }
  | { profile?: string; action: 'switch' | 'close'; targetId: string }
  | { profile?: string; action: 'give'; targetId: string; to: string };

export interface BrowserTransferTargetsResponse {
  targets: BrowserTransferTarget[];
}

export interface BrowserHandoffResult {
  targetId: string;
  from: string;
  to: string;
  changed: boolean;
  bound: boolean;
}

export interface BrowserHandoffResponse extends BrowserHandoffResult {
  ok: true;
  hint?: string;
}

export interface BrowserAgentTabRequest {
  profile?: string;
  caller?: string;
  targetId: string;
}

export interface BrowserAgentGiveRequest extends BrowserAgentTabRequest {
  to: string;
}

export type BrowserTabViewMode = 'text' | 'snapshot' | 'screenshot';

export interface BrowserAgentViewRequest extends BrowserAgentTabRequest {
  mode?: BrowserTabViewMode;
  path?: string;
}

export type BrowserTabViewResult = { targetId: string } & (
  | { mode: 'text' | 'snapshot'; url: string; title: string; content: string; truncated: boolean; totalChars: number }
  | { mode: 'screenshot'; path: string; bytes: number }
);

export type BrowserAgentViewResponse = { ok: true } & BrowserTabViewResult;

export type BrowserAgentTabItem = Pick<BrowserTabItem, 'targetId' | 'url' | 'title' | 'owner' | 'paused' | 'active'> & {
  mine: boolean;
};

export interface BrowserAgentTabsResponse {
  profile: string;
  caller: string;
  tabs: BrowserAgentTabItem[];
}

/** 服务端 cosyee_tabs 里的单个页签 */
export interface BrowserProfileTabs {
  id: string;
  name: string;
  running: boolean;
  tabs: BrowserTabItem[];
}

export interface BrowserTabItem {
  targetId: string;
  url: string;
  title: string;
  owner: BrowserTabOwner;
  /** 该页签是否正被用户暂停（「我来操作」） */
  paused: boolean;
  /** 该页签最近 3 秒内有 AI 指令 */
  ai: boolean;
  /** 是否为面板当前正在查看的页签 */
  active: boolean;
  favicon?: string;
  loading?: boolean;
  pinned?: boolean;
}

/** 服务端 → 前端：当前身份的全部页签（含用户、主会话与子代理），取代旧的 cosyee_children */
export interface BrowserTabsMsg {
  type: 'cosyee_tabs';
  /** 当前推流 / 面板正在查看的页签 targetId（无页签时为 null） */
  viewing: string | null;
  tabs: BrowserTabItem[];
  /** 当前身份的固定标签页（供前端标签栏展示） */
  pinned?: BrowserPin[];
}

/** 服务端 → 前端：窗口与当前查看页签的状态，连上时先发一次，之后变化就发 */
export interface BrowserStateMsg {
  type: 'cosyee_state';
  display: BrowserDisplay;
  /** 当前面板正在查看的页签 targetId（无页签时为 null） */
  viewing: string | null;
  /** 当前查看的页签是否被你暂停（「我来操作」） */
  paused: boolean;
  /** 当前查看的页签归属（无页签时为 null） */
  tabOwner: BrowserTabOwner | null;
  /** 当前查看的页签最近 3 秒内有 AI 指令；若归属为代理则附带 caller 与 label */
  ai: { active: boolean; caller?: string; label?: string };
  /** 本机抓取元素进行中（Esc 取消、点中后服务端置 false） */
  picking?: boolean;
}

export interface VaultCard {
  id: string;
  turnUserId?: string;
  kind: 'item' | 'secret';
  itemId: string;
  title: string;
  tags: string[];
  types: string[];
  excerpt?: string;
  action: 'saved' | 'found' | 'updated';
  keys?: string[];
  state?: 'pending' | 'done' | 'cancelled' | 'expired';
  at: number;
}

/** 浏览器卡片状态：ai = AI 操作中；user = 已暂停、等用户操作；done = 已结束 */
export type BrowserCardState = 'ai' | 'user' | 'done';

/**
 * 会话流里的浏览器卡片：主会话（不含委派）某一回合操作某个页签时产生，同一回合同一页签只有一张。
 * 服务端按会话落盘（<dataDir>/browser-cards/<sessionId>.json），WS `browser_cards` 推完整快照，
 * HTTP `GET /api/sessions/:id/browser-cards` 拉取。
 */
export interface BrowserCard {
  /** `${sessionId}:${turnUserId ?? at}:${targetId}` */
  id: string;
  sessionId: string;
  /** 产生卡片的回合的用户消息 id（cosyee_user.id），对应 Turn.userId；取不到时前端按 at 落到回合 */
  turnUserId?: string;
  /** 该回合首次操作该页签的时间（ms） */
  at: number;
  /** 浏览器身份 */
  profile: string;
  targetId: string;
  title: string;
  url: string;
  state: BrowserCardState;
  /** 暂停来源：user = 用户点「接管」；ai = AI 执行 handoff 主动交给用户 */
  by?: 'user' | 'ai';
  /** handoff 带来的「需要你做的事」 */
  steps?: string[];
  updatedAt: number;
}

/** 服务端 → 前端：页面弹出的提示框（远程画面里看不到 Chrome 自己画的框） */
export interface BrowserDialogMsg {
  type: 'cosyee_dialog';
  id: string;
  kind: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
  defaultValue?: string;
  url: string;
}

export interface BrowserSelectOption {
  label: string;
  disabled: boolean;
  selected: boolean;
  /** 所属 optgroup 的标题 */
  group?: string;
}

/** 服务端 → 前端：用户在画面里点了原生下拉框，由前端显示列表 */
export interface BrowserSelectMsg {
  type: 'cosyee_select';
  id: string;
  /** 下拉框在页面视口里的位置（CSS px，与画面同一坐标系） */
  rect: { x: number; y: number; w: number; h: number };
  multiple: boolean;
  options: BrowserSelectOption[];
}

/** 服务端 → 前端：页面要选文件（仅窗口在后台或无界面时由前端接管） */
export interface BrowserFileMsg {
  type: 'cosyee_file';
  id: string;
  multiple: boolean;
  /** input 的 accept 属性原文 */
  accept?: string;
}

/** 服务端 → 前端：HTTP 登录框（Basic / Digest） */
export interface BrowserAuthMsg {
  type: 'cosyee_auth';
  id: string;
  origin: string;
  realm?: string;
}

/** 服务端 → 前端：上面某个弹层已被处理（页面自己关掉、别的设备答了），按 id 收起 */
export interface BrowserDismissMsg {
  type: 'cosyee_dismiss';
  id: string;
}

/** 服务端 → 前端：本机抓取元素的结果 */
export interface BrowserPickedMsg {
  type: 'cosyee_picked';
  result: BrowserPickResult;
}

export type BrowserServerMsg =
  | BrowserStateMsg
  | BrowserTabsMsg
  | BrowserDialogMsg
  | BrowserSelectMsg
  | BrowserFileMsg
  | BrowserAuthMsg
  | BrowserDismissMsg
  | BrowserPickedMsg;

/** 前端 → 服务端（另有 agent-browser 原有的 input_mouse / input_keyboard / ack；ack 必须回传对应帧的 seq） */
export type BrowserClientMsg =
  /** 整句文字（中文、粘贴），≤ 16000 字，服务端用 Input.insertText */
  | { type: 'input_text'; text: string }
  | { type: 'answer_dialog'; id: string; accept: boolean; text?: string }
  /** index = 选中项在 options 里的下标；null = 取消 */
  | { type: 'answer_select'; id: string; index: number | null }
  | { type: 'answer_auth'; id: string; username: string; password: string }
  | { type: 'answer_auth'; id: string; cancel: true }
  /** 取消选文件 */
  | { type: 'answer_file'; id: string; cancel: true }
  /** 选中的文件已逐个 POST /api/browser/file?profile=&id=&name= 上传完，服务端把这个 id 下的文件一起交给页面 */
  | { type: 'answer_file'; id: string; done: true }
  /** 面板内容区尺寸（CSS px），服务端调整真实 Chrome 窗口使视口跟随 */
  | { type: 'panel_size'; width: number; height: number; /** 前端设备像素比，服务端据此限制截屏宽高（上限 2） */ dpr?: number }
  /** 推流页是否对用户可见（view=full 时发送）；所有 full 观众都隐藏时服务端停止截屏推流，弹层与认证拦截照常 */
  | { type: 'cast_visible'; visible: boolean }
  /** 前端告知当前所在主会话 id（打开或切换会话后发送），服务端据此优先切到该会话当前页 */
  | { type: 'session_context'; sessionId: string | null };

/** 抓取模式里鼠标悬停的元素（只用于画高亮框） */
export interface BrowserHover {
  rect: BrowserRect | null;
  /** 简短描述：tag#id.class */
  label: string;
}

/** 抓取到的元素 */
export interface BrowserElement {
  url: string;
  title: string;
  tag: string;
  /** 尽量唯一的 CSS 选择器 */
  selector: string;
  /** 可见文字（截断） */
  text: string;
  rect: BrowserRect;
  viewport: { width: number; height: number };
  scroll: { x: number; y: number };
  /** 是否在 iframe 里（此时选择器相对 iframe 文档） */
  inFrame: boolean;
}

/** POST /api/browser/pick：元素描述存成文件后，按「选出的文件」登记，前端当附件标签用 */
export interface BrowserPickResult {
  /** 插进输入框的一行定位文字 */
  text: string;
  element: BrowserElement;
}

/** GET /api/browser/history：地址栏的历史联想（读身份自己的 Chrome 历史） */
export interface BrowserHistoryItem {
  url: string;
  title: string;
  /** 来自收藏夹（排在历史前面） */
  bookmark?: boolean;
}

/** 收藏夹里的一项（每个身份一份） */
export interface BrowserBookmark {
  id: string;
  url: string;
  title: string;
}

/**
 * 固定的标签页（每个身份一份，重启后还在）。targetId 是它当前对应的浏览器标签页（CDP targetId）；
 * 浏览器重启后标签页没了，targetId 对不上任何标签页，点一下按 url 重新打开
 */
export interface BrowserPin {
  id: string;
  url: string;
  title: string;
  targetId: string | null;
}

/** GET /api/browser/marks：收藏夹和固定的标签页 */
export interface BrowserMarks {
  bookmarks: BrowserBookmark[];
  pins: BrowserPin[];
}

export interface ComponentList {
  list: ComponentStatus[];
}

export interface ComponentGroupSummary {
  total: number;
  installed: number | null;
  updates: number | null;
  running: number;
}

/** GET /api/components/summary：基于快照的分组概览（null = 无缓存） */
export interface ComponentSummary {
  groups: Record<ComponentGroup, ComponentGroupSummary>;
  at: number | null;
}

export interface KiroStatus {
  service: KiroServiceStatus;
  /** 本机有没有可导入的登录（只看文件 / 记录是否存在） */
  imports: { kiroIde: boolean; kiroCli: boolean };
  login: AccountLogin | null;
}

/** GET /api/kiro?loginOnly=1：仅供明确打开登录弹窗；有待续接任务时只返回登录进度。 */
export type KiroLoginStatus =
  | { login: NonNullable<KiroStatus['login']> }
  | { login: null; enabled: boolean; imports: KiroStatus['imports']; installed: boolean; job: 'running' | 'failed' | null;
      /** 虚拟机账号只支持网页登录和设备码登录，先添加账号、选好网络再登录 */
      vm?: true };

/** 添加 / 重新登录账号的进度 */
export interface AccountLogin {
  /** 设备码登录（Kiro）时要在网页上核对的验证码 */
  userCode?: string | null;
  /** Kiro 的 Google / GitHub 登录：正在等浏览器回调，也可以手动提交回调链接 */
  acceptsCallback?: boolean;
  /** 登录方式：Codex 为 CodexLoginMethod，DeepSeek Harness 为 DshLoginMethod（其它后端不给） */
  method?: CodexLoginMethod | DshLoginMethod;
  /** Pi 登录：模型提供方 id（如 'anthropic'、'openai-codex'）；其它后端不给 */
  provider?: string;
  /** Pi 登录：登录流程正在等用户回答的问题（选登录方式、粘贴授权码等）；没有为 null */
  prompt?: AccountLoginPrompt | null;
  /** Pi 登录：最近一条进度说明（如「正在换取令牌…」）；没有为 null */
  progress?: string | null;
  loginId: string;
  status: 'starting' | 'waiting' | 'done' | 'failed';
  /** 浏览器没自动打开时手动打开的登录页 */
  url: string | null;
  /** 完成后对应的账号 id */
  accountId: string | null;
  error: string | null;
}

/** Antigravity 一条额度窗口（同组模型共享）：window = '5h' | 'weekly' | 其它原样透传 */
export interface AgyQuotaBucket {
  window: string;
  /** 已用百分比 0–100（agy 给的是剩余比例，这里换算成已用，与 Claude 额度一致） */
  percent: number;
  severity: UsageSeverity;
  /** 重置时间，毫秒时间戳 */
  resetsAt: number | null;
}

/** Antigravity 一组共享额度的模型（如「Gemini」「Claude · GPT」） */
export interface AgyQuotaGroup {
  name: string;
  buckets: AgyQuotaBucket[];
}

export interface AgyQuota {
  groups: AgyQuotaGroup[];
  /** 采集时间 */
  at: number;
}

/** 账号「测试连通性」单次结果 */
export interface AccountTestResult {
  ok: boolean;
  /** 实际测试使用的完整模型 id（失败在选模型之前时为空串） */
  model: string;
  /** 耗时（毫秒） */
  ms: number;
  /** 模型回复文本（截断 200 字） */
  reply?: string;
  /** 失败原因（中文） */
  error?: string;
}

/** 最近一次测试连通性结果摘要 */
export interface AccountLastTest {
  ok: boolean;
  ms: number;
  model: string;
  at: number;
  error?: string;
}

/** Antigravity 账号「测试连通性」单次结果 */
export interface AgyTestResult extends AccountTestResult {
  /** 测试后回读的最新额度 */
  quota?: AgyQuota | null;
}

export type ResetProbeState = 'idle' | 'waiting' | 'sending' | 'checking' | 'warn';
export type ResetProbeWindow = '5h' | 'weekly';

export interface ResetProbeLastRun {
  at: number;
  ok: boolean;
  window: ResetProbeWindow;
  /** 固定成功时的目标窗口重置时间（毫秒时间戳） */
  resetsAt?: number;
  /** 失败或连续 3 次未固定时的错误原因 */
  error?: string;
}

/** 账号「重置探测」调度状态 */
export interface ResetProbeStatus {
  enabled: boolean;
  state: ResetProbeState;
  /** 当前探测目标窗口（如 5h 或 weekly） */
  window: ResetProbeWindow;
  /** 下次计划探测 / 检查时间（毫秒时间戳） */
  nextAt?: number;
  /** 本轮已完成的 1 分钟检查次数 */
  checks?: number;
  /** 告警原因（state = 'warn' 时） */
  warning?: string;
  /** 最近一次测试结果摘要 */
  lastTest?: AccountLastTest;
  /** 最近一次探测轮次结果（手动或自动探测完成后记录） */
  lastRun?: ResetProbeLastRun;
}

export type AgyResetProbeState = ResetProbeState;
export type AgyResetProbeWindow = ResetProbeWindow;
export type AgyResetProbeLastRun = ResetProbeLastRun;
export type AgyResetProbeStatus = ResetProbeStatus;

/** Antigravity（agy）账号列表里的一项；委派任务用。不含令牌；邮箱只用来显示。 */
export interface AgyAccountEntry {
  /** 在 Cosyee 里登录的账号 id（各自独立的数据目录）；没有「本机默认账号」 */
  id: string;
  /** 用户起的备注名；没填为空，界面显示邮箱 */
  label: string;
  /** 套餐名（如 'Google AI Pro'）；还没读到为 null */
  plan: string | null;
  /** 账号目录里有没有令牌文件；服务端不再返回 null（旧版本 null = 正在检测） */
  loggedIn: boolean | null;
  /** 新的委派任务用这个账号 */
  active: boolean;
  /** 恒为 false（旧版本的本机默认账号已去掉，字段保留兼容） */
  isDefault: boolean;
  /** 是否为 agy 账号类型的默认委派账号 */
  delegateDefault?: boolean;
  /** 用户在 Cosyee 里停用了：保持登录与刷新，但不出现在可选列表 */
  disabled?: boolean;
  /** 是否在额度面板显示 */
  showInQuota?: boolean;
  /** 委派同时运行上限（仅非默认 12 时下发） */
  maxRuns?: number;
  /** 正在用该账号执行的委派任务数 */
  running: number;
  /** 登录的 Google 账号邮箱（优先读自令牌文件，探测结果可作补充，不落盘）；读不到为 null。没起备注名时用它当标题 */
  email?: string | null;
  /** 各组模型的额度（有存活委派进程时直接读其 language server，无进程时后台探测）；还没读到 / 读取失败为 null */
  quota?: AgyQuota | null;
  /** 重置探测调度状态（开启或有最近测试记录时下发） */
  resetProbe?: AgyResetProbeStatus;
}

export interface AgyAccountList {
  /** 本机装了 agy；没装时 list 为空，不能添加 */
  installed: boolean;
  list: AgyAccountEntry[];
  /** 当前正在进行的登录，没有为 null */
  login: AccountLogin | null;
  /** list() 去重时隐藏的重复条目数（同一个真实账号添加了多次）；没有时省略或为 0 */
  duplicates?: number;
}

/**
 * 登录流程里要用户回答的一个问题（Pi 的 OAuth 登录）。回答：POST /api/pi-accounts/login/:loginId/answer {id, value}
 * - select：value 为选中项的 id；text / secret：输入的文字（可以为空）；code：浏览器里拿到的授权码或完整回调网址
 */
export interface AccountLoginPrompt {
  id: string;
  kind: 'select' | 'text' | 'secret' | 'code';
  message: string;
  placeholder?: string | null;
  options?: { id: string; label: string; description?: string | null }[] | null;
}

/** Pi 登录方式：oauth = 提供方的订阅登录（浏览器 / 设备码）；apiKey = 内置提供方的 API Key；custom = 自定义 OpenAI 兼容接口（地址 + Key） */
export type PiLoginMethod = 'oauth' | 'apiKey' | 'custom';

/** Pi 支持登录的模型提供方 */
export interface PiProviderInfo {
  id: string;
  name: string;
  /** 支持订阅登录（OAuth）时的套餐说明，如「Claude Pro / Max」；不支持为 null */
  oauth: string | null;
  /** 支持 API Key */
  apiKey: boolean;
}

/** Pi 内置的模型提供方（id 与 Pi 1.x 一致），常用的在前；oauth 不为 null 的支持订阅登录 */
export const PI_PROVIDERS: readonly PiProviderInfo[] = [
  { id: 'anthropic', name: 'Anthropic', oauth: 'Claude Pro / Max', apiKey: true },
  { id: 'openai-codex', name: 'OpenAI Codex', oauth: 'ChatGPT Plus / Pro', apiKey: false },
  { id: 'openai', name: 'OpenAI', oauth: 'ChatGPT 订阅', apiKey: true },
  { id: 'github-copilot', name: 'GitHub Copilot', oauth: 'GitHub Copilot', apiKey: false },
  { id: 'google', name: 'Google Gemini', oauth: null, apiKey: true },
  { id: 'xai', name: 'xAI', oauth: 'SuperGrok / X Premium', apiKey: true },
  { id: 'openrouter', name: 'OpenRouter', oauth: 'OpenRouter', apiKey: true },
  { id: 'kimi-coding', name: 'Kimi Code', oauth: 'Kimi 会员', apiKey: true },
  { id: 'meta', name: 'Meta', oauth: 'Muse 订阅', apiKey: true },
  { id: 'deepseek', name: 'DeepSeek', oauth: null, apiKey: true },
  { id: 'moonshotai-cn', name: 'Moonshot AI（国内）', oauth: null, apiKey: true },
  { id: 'moonshotai', name: 'Moonshot AI', oauth: null, apiKey: true },
  { id: 'zai-coding-cn', name: 'Z.AI Coding（国内）', oauth: null, apiKey: true },
  { id: 'zai', name: 'Z.AI', oauth: null, apiKey: true },
  { id: 'minimax-cn', name: 'MiniMax（国内）', oauth: null, apiKey: true },
  { id: 'minimax', name: 'MiniMax', oauth: null, apiKey: true },
  { id: 'qwen-token-plan-cn', name: 'Qwen Token Plan（国内）', oauth: null, apiKey: true },
  { id: 'mistral', name: 'Mistral', oauth: null, apiKey: true },
  { id: 'groq', name: 'Groq', oauth: null, apiKey: true },
  { id: 'cerebras', name: 'Cerebras', oauth: null, apiKey: true },
  { id: 'fireworks', name: 'Fireworks', oauth: null, apiKey: true },
  { id: 'together', name: 'Together', oauth: null, apiKey: true },
  { id: 'nvidia', name: 'NVIDIA', oauth: null, apiKey: true },
  { id: 'huggingface', name: 'Hugging Face', oauth: null, apiKey: true },
  { id: 'opencode', name: 'OpenCode Zen', oauth: null, apiKey: true },
  { id: 'vercel-ai-gateway', name: 'Vercel AI Gateway', oauth: null, apiKey: true },
];

/** 自定义 OpenAI 兼容接口账号在 Pi 里的 provider id */
export const PI_CUSTOM_PROVIDER = 'cosyee-custom';

/** Pi 账号列表里的一项；委派任务用。一个账号 = 一个独立的 Pi 配置目录 + 一个提供方的凭据。不含令牌 / Key；邮箱只用来显示。 */
export interface PiAccountEntry {
  id: string;
  /** 用户起的备注名；没填为空，界面显示邮箱或提供方名 */
  label: string;
  /** 提供方 id（PI_PROVIDERS 里的，或 PI_CUSTOM_PROVIDER） */
  provider: string;
  /** 提供方显示名（自定义接口为地址的主机名） */
  providerName: string;
  /** 凭据类型：订阅登录 / API Key / 自定义接口 */
  authType: PiLoginMethod;
  /** 套餐说明（订阅登录为 PiProviderInfo.oauth，如「Claude Pro / Max」）；API Key / 自定义接口为 null */
  plan: string | null;
  /** 账号目录里有这个提供方的凭据，且最近一次运行没有报认证失败 */
  loggedIn: boolean;
  /** 最近一次运行报了认证失败（令牌失效 / Key 无效）的原因，需要重新登录；正常时为 null */
  authError?: string | null;
  /** 新的委派任务用这个账号 */
  active: boolean;
  /** 是否为 pi 账号类型的默认委派账号 */
  delegateDefault?: boolean;
  /** 用户在 Cosyee 里停用了：保持登录与刷新，但不出现在可选列表 */
  disabled?: boolean;
  /** 是否在额度面板显示 */
  showInQuota?: boolean;
  /** 委派同时运行上限（仅非默认 12 时下发） */
  maxRuns?: number;
  /** 正在用该账号执行的委派任务数 */
  running: number;
  /** 登录的邮箱（能从令牌里读到才有）；读不到为 null */
  email?: string | null;
  /** 恒为 null：Pi 没有额度接口（字段保留，与其它后端的账号卡片一致） */
  quota?: null;
  /** 最近一次测试连通性结果摘要 */
  lastTest?: AccountLastTest;
}

export interface PiAccountList {
  /** 本机装了 pi；没装时 list 为空，不能添加 */
  installed: boolean;
  list: PiAccountEntry[];
  /** 当前正在进行的登录，没有为 null */
  login: AccountLogin | null;
  /** list() 去重时隐藏的重复条目数（同一个真实账号添加了多次）；没有时省略或为 0 */
  duplicates?: number;
}

/** Codex 登录方式：chatgpt = 浏览器 OAuth；deviceAuth = 设备码（无浏览器 / 远程）；apiKey = OpenAI API Key */
export type CodexLoginMethod = 'chatgpt' | 'deviceAuth' | 'apiKey';

/** Codex 一个限额窗口（primary = 短窗口如 5h，secondary = 长窗口如每周） */
export interface CodexQuotaWindow {
  /** 已用百分比 0–100 */
  usedPercent: number;
  /** 窗口时长（分钟）；未知为 null */
  windowMins: number | null;
  /** 重置时间，毫秒时间戳；未知为 null */
  resetsAt: number | null;
}

/** 一个限额分组（limitId 如 'codex'，limitName 为显示名，没有时用 limitId） */
export interface CodexQuotaGroup {
  limitId: string;
  limitName?: string | null;
  primary: CodexQuotaWindow | null;
  secondary: CodexQuotaWindow | null;
}

export interface CodexQuota {
  groups: CodexQuotaGroup[];
  /** 套餐类型（如 'plus' / 'pro'）；未知为 null */
  planType?: string | null;
  /** 采集时间，毫秒时间戳 */
  fetchedAt: number;
}

/** Codex 账号列表里的一项；委派任务用。不含令牌；邮箱只用来显示。 */
export interface CodexAccountEntry {
  /** 'default' = 默认账号（~/.cosyee/codex-accounts/default）；其它 = 另外添加的账号（各自独立的 CODEX_HOME） */
  id: string;
  /** 用户起的备注名；没填时服务端自动起「账号 2」这样的名字；默认账号为空 */
  label: string;
  /** 套餐名（如 'plus'）；还没读到为 null */
  plan: string | null;
  /** null = 正在检测 */
  loggedIn: boolean | null;
  /** 新的委派任务用这个账号 */
  active: boolean;
  isDefault: boolean;
  /** 是否为 codex 账号类型的默认委派账号；与 isDefault（基础配置目录账号）无关 */
  delegateDefault?: boolean;
  /** 用户在 Cosyee 里停用了：保持登录与刷新，但不出现在可选列表 */
  disabled?: boolean;
  /** 是否在额度面板显示 */
  showInQuota?: boolean;
  /** 委派同时运行上限（仅非默认 12 时下发） */
  maxRuns?: number;
  /** 正在用该账号执行的委派任务数 */
  running: number;
  /** 登录的邮箱；还没读到为 null。没起备注名时用它当标题 */
  email?: string | null;
  /** 登录方式：ChatGPT 账号 / API Key；未登录或未知为 null */
  authMode?: 'chatgpt' | 'apiKey' | null;
  /** 套餐类型原始值（同 quota.planType）；还没读到为 null */
  planType?: string | null;
  /** 限额；还没读到 / 读取失败 / API Key 账号为 null */
  quota?: CodexQuota | null;
  /** 重置探测调度状态（仅 Codex 订阅账号下发） */
  resetProbe?: ResetProbeStatus;
  /** 最近一次测试连通性结果摘要 */
  lastTest?: AccountLastTest;
}

export interface CodexAccountList {
  /** 本机装了 codex；没装时 list 为空，不能添加 */
  installed: boolean;
  list: CodexAccountEntry[];
  /** 当前正在进行的登录，没有为 null */
  login: AccountLogin | null;
  /** list() 去重时隐藏的重复条目数（同一个真实账号添加了多次）；没有时省略或为 0 */
  duplicates?: number;
}

/**
 * CodeBuddy 账号的添加方式：
 * - browser = 后台起一个隔离的 codebuddy --acp 走官方网页登录（给出登录链接，登录完自动结束）；
 * - importLocal = 复制本机 CodeBuddy 已有的登录（不用再登录一次；复制后两边共用同一个登录会话）。
 */
export type CodeBuddyLoginMethod = 'browser' | 'importLocal';

/** CodeBuddy 账号列表里的一项；委派任务用。不含令牌、手机号；昵称只用来显示。 */
export interface CodeBuddyAccountEntry {
  /** 在 Cosyee 里添加的账号 id（各自独立的数据目录）；没有「本机默认账号」 */
  id: string;
  /** 用户起的备注名；没填为空，界面显示昵称 */
  label: string;
  /** 账号类型 / 企业名（如「个人版」「某某企业」）；还没读到为 null */
  plan: string | null;
  /** 账号目录里有没有有效的凭据文件（不起进程判断） */
  loggedIn: boolean | null;
  /** 新的委派任务用这个账号 */
  active: boolean;
  /** 恒为 false（没有本机默认账号，字段与其它后端保持一致） */
  isDefault: boolean;
  /** 是否为 codebuddy 账号类型的默认委派账号 */
  delegateDefault?: boolean;
  /** 用户在 Cosyee 里停用了：保持登录与刷新，但不出现在可选列表 */
  disabled?: boolean;
  /** 是否在额度面板显示 */
  showInQuota?: boolean;
  /** 委派同时运行上限（仅非默认 12 时下发） */
  maxRuns?: number;
  /** 正在用该账号执行的委派任务数 */
  running: number;
  /** 登录的 CodeBuddy 昵称；读不到为 null。没起备注名时用它当标题 */
  nickname?: string | null;
  /** 怎么加进来的：复制本机登录 / 网页登录；旧数据没有 */
  source?: CodeBuddyLoginMethod | null;
  /**
   * 额度：CodeBuddy 没有查询额度的接口，这里是委派时从用量帧里观测到的各计费模型已用百分比（最近一次，只在内存里）；
   * 还没观测到为空数组。
   */
  quota?: CodeBuddyQuotaObserved[];
  /** WorkBuddy 积分余额快照（来自积分接口，节流刷新）；还没查到为空 */
  credits?: CodeBuddyCredits;
  /** 最近一次测试连通性结果摘要 */
  lastTest?: AccountLastTest;
}

/** WorkBuddy 积分余额快照 */
export interface CodeBuddyCredits {
  /** 剩余积分合计 */
  credits: number;
  /** 各积分类别（total>0）额度之和；接口没给分组时缺省 */
  total?: number;
  used?: number;
  /** 查询时间（毫秒时间戳） */
  at: number;
  planName?: string;
  /** 北京时间今日 / 昨日积分变化（负数为消耗） */
  today?: number;
  yesterday?: number;
  groups: CodeBuddyCreditGroup[];
}

/** 积分类别（套餐基础 / 套餐赠送 / 购买 / 平台奖励 ...） */
export interface CodeBuddyCreditGroup {
  kind: string;
  name: string;
  total: number;
  used: number;
  remain: number;
  /** 下次重置时间（毫秒时间戳）：套餐周期 / 月度包 / 今日切片 */
  resetsAt?: number;
  /** 最早过期时间（毫秒时间戳）：奖励 / 购买积分 */
  expiresAt?: number;
  /** 最早过期的那个包里剩余的积分 */
  expiringCredits?: number;
}

/** 委派时观测到的某个计费模型额度 */
export interface CodeBuddyQuotaObserved {
  /** 计费模型名（如 hy4-flash） */
  model: string;
  /** 已用百分比 0–100 */
  percent: number;
  /** 重置时间（毫秒时间戳）；未知为 null */
  resetAt: number | null;
  /** 观测时间 */
  at: number;
}

export interface CodeBuddyAccountList {
  /** 本机装了 codebuddy；没装时 list 为空，不能添加 */
  installed: boolean;
  list: CodeBuddyAccountEntry[];
  /** 当前正在进行的登录，没有为 null */
  login: AccountLogin | null;
  /** 本机 CodeBuddy 已登录、可以直接复制登录（只看凭据文件是否存在且有效，不读令牌内容） */
  localImport: { available: boolean; nickname: string | null; added: boolean };
  /** list() 去重时隐藏的重复条目数；没有时省略或为 0 */
  duplicates?: number;
}

/**
 * DeepSeek Harness 登录方式：
 * - account = DeepSeek 开放平台账号（浏览器授权，扣账号余额）；
 * - apiKey = DeepSeek API Key（可选自定义 Base URL，如兼容 Anthropic 接口的中转）。
 */
export type DshLoginMethod = 'account' | 'apiKey';

/** DeepSeek 一个币种的余额（元 / 美元）；total = 充值 + 赠送 */
export interface DshWallet {
  currency: string;
  total: number;
  /** 赠送余额；未知为 null */
  granted: number | null;
  /** 充值余额；未知为 null */
  toppedUp: number | null;
}

/** DeepSeek 账户余额（按量计费，没有百分比额度） */
export interface DshQuota {
  wallets: DshWallet[];
  /** 余额是否足够继续调用（API Key 的 is_available）；未知为 null */
  available: boolean | null;
  /** 采集时间，毫秒时间戳 */
  fetchedAt: number;
}

/** DeepSeek Harness 账号列表里的一项；委派任务用。不含令牌 / API Key；邮箱只用来显示。 */
export interface DshAccountEntry {
  /** 在 Cosyee 里登录的账号 id（各自独立的 DSH_HOME）；没有「本机默认账号」 */
  id: string;
  /** 用户起的备注名；没填为空，界面显示邮箱 / 手机号 */
  label: string;
  /** 套餐名：DeepSeek 都是按量计费，恒为 null */
  plan: string | null;
  /** 凭据有效（探测过）为 true；没有凭据或已失效为 false；还没探测且无法从凭据判断为 null */
  loggedIn: boolean | null;
  /** 新的委派任务用这个账号 */
  active: boolean;
  /** 恒为 false（字段保留与其它账号列表对齐） */
  isDefault: boolean;
  /** 是否为 dsh 账号类型的默认委派账号 */
  delegateDefault?: boolean;
  /** 用户在 Cosyee 里停用了：保持登录与刷新，但不出现在可选列表 */
  disabled?: boolean;
  /** 是否在额度面板显示 */
  showInQuota?: boolean;
  /** 委派同时运行上限（仅非默认 12 时下发） */
  maxRuns?: number;
  /** 正在用该账号执行的委派任务数 */
  running: number;
  /** 开放平台账号的邮箱或打码手机号；API Key 账号为 null */
  email?: string | null;
  /** 登录方式；未知为 null */
  authMode?: DshLoginMethod | null;
  /** API Key 账号的自定义 Base URL（只显示 origin）；官方地址为 null */
  baseUrl?: string | null;
  /** 余额；还没读到 / 读取失败 / 自定义 Base URL 为 null */
  quota?: DshQuota | null;
  /** 最近一次测试连通性结果摘要 */
  lastTest?: AccountLastTest;
}

export interface DshAccountList {
  /** 本机装了 dsh；没装时 list 为空，不能添加 */
  installed: boolean;
  list: DshAccountEntry[];
  /** 当前正在进行的登录，没有为 null */
  login: AccountLogin | null;
  /** list() 去重时隐藏的重复条目数（同一个真实账号添加了多次）；没有时省略或为 0 */
  duplicates?: number;
}

export interface PickedItem {
  path: string;
  kind: 'file' | 'folder';
  /** 预览令牌：只有经选择窗口选出的路径才能被预览 */
  previewToken: string;
  /** 根据扩展名判断是否为图片 */
  isImage: boolean;
}

export interface PreviewInfo {
  path: string;
  kind: 'file' | 'folder';
  size: number | null;
  /** 毫秒时间戳 */
  mtime: number | null;
  isImage: boolean;
  /** 根据扩展名判断是否为视频（mp4/mov/mkv/webm/avi/m4v） */
  isVideo?: boolean;
  /** 文件夹的直接子项数量；文件为 null */
  childCount?: number | null;
}

/**
 * 上下文面板数据。后端由 control_request get_context_usage 的响应换算（见 spike/FINDINGS2.md B1 §4）：
 * usedTokens=totalTokens，totalTokens=maxTokens（有效窗口），percent=percentage，
 * categories=kind 为 used/buffer/free 的类别，deferred=kind 为 deferred 的类别，
 * untilAutocompact=autoCompactThreshold-totalTokens（未开启自动压缩为 null）。
 */
/** 上下文大小分桶：[from, to)，to 为 null 表示不封顶 */
export interface TokenBucket {
  from: number;
  to: number | null;
}

/** 按「这次请求送给模型的上下文大小」分桶的请求统计（只含主线程） */
export interface ContextBucketStats extends TokenBucket {
  /** 请求数（一条 assistant 消息 = 一次请求） */
  requests: number;
  /** 这些请求发起的工具调用数 / 其中返回 is_error 的（含权限拒绝、用户拒绝） */
  toolCalls: number;
  toolErrors: number;
  /** 紧跟在这些请求之后的用户中断（[Request interrupted by user]） */
  interrupts: number;
  /** 输入 token 合计（未缓存 + 写缓存 + 读缓存），算平均每次请求的上下文 */
  inputTokens: number;
}

/** 按「压缩时的上下文大小（preTokens）」分桶的压缩统计；各字段为合计，比率由前端算 */
export interface CompactBucketStats extends TokenBucket {
  count: number;
  auto: number;
  /** postTokens 合计（有值的条数见 postCount） */
  post: number;
  postCount: number;
  /** 压缩前 / 后各 N 次请求（见 CompactStats.window）的工具调用与出错、中断 */
  callsBefore: number;
  errorsBefore: number;
  callsAfter: number;
  errorsAfter: number;
  interruptsAfter: number;
  /** 压缩后窗口内实际有的请求数（会话可能很快结束） */
  requestsAfter: number;
  /** 压缩后窗口内 Read 过的文件数（去重） / 其中压缩前（自上次压缩起）已经 Read 过的 */
  readsAfter: number;
  rereads: number;
  /** 到下一次压缩之间的请求数合计 / 有下一次压缩的条数 */
  gap: number;
  gapCount: number;
}

/** 跨会话的压缩效果统计（GET /api/compact/stats）：扫描全部主会话记录，观察性数据，不是对照实验 */
export interface CompactStats {
  byContext: ContextBucketStats[];
  byCompact: CompactBucketStats[];
  /** 压缩前后各取多少次请求做比较 */
  window: number;
  sessions: number;
  requests: number;
  at: number;
}

/** 跨会话的工具累计调用次数（GET /api/tools/stats）：扫描全部会话记录，含子智能体；已删除的会话不计 */
export interface ToolStats {
  /** 工具名 -> 调用次数（含 mcp__ 工具；子智能体派发按 CLI 记录的名字，新版为 Agent、旧版为 Task） */
  counts: Record<string, number>;
  /**
   * skill 名 -> 调用次数：模型调用 Skill 工具（按 input.skill，可能带或不带插件前缀）与用户输入 /名字。
   * 用户输入的斜杠命令里也有内置命令（clear 等），这里不区分；旧服务端没有这个字段
   */
  skills?: Record<string, number>;
  /** 统计到的会话数（主会话记录文件数） */
  sessions: number;
  at: number;
}

/** 单次工具或 skill 的近期调用摘要（GET /api/usage/recent） */
export interface RecentCall {
  /** 调用时间，毫秒时间戳（缺失时为 0） */
  at: number;
  /** 输入的简短摘要（≤120 字符） */
  summary: string;
  /** 所属会话 id（子智能体记录取主会话 id） */
  sessionId: string;
  /** 项目目录名 */
  project: string;
  /** 来自子智能体记录时为 true */
  subagent?: boolean;
}

/** 某个工具或 skill 的跨会话近期调用列表（GET /api/usage/recent） */
export interface RecentCalls {
  name: string;
  kind: 'tool' | 'skill';
  /** 该工具或 skill 的跨会话累计调用次数 */
  total: number;
  /** 按 at 倒序的最近若干次调用 */
  items: RecentCall[];
}

/**
 * 一个子智能体（subagents/agent-<id>.jsonl）的累计花费，按服务端当前价格表计算（GET /api/sessions/:id/subagent-costs）。
 * 同一条消息在记录里分成多行时按 message.id 去重；只算有 usage 的 assistant 消息。
 */
export interface SubagentCost {
  agentId: string;
  /** 派发它的 Agent 工具调用 id（来自 agent-<id>.meta.json）；没有 meta 的旧记录为 null */
  toolUseId: string | null;
  /** meta 里的 agentType，如 general-purpose / web-fetch；压缩等内部任务可能没有 */
  agentType?: string;
  /** 来源后端：native = 原生 Claude 子代理；translate = 选中翻译；其余为委派后端 */
  source?: 'native' | MainEngineId | 'translate';
  /** 有 usage 的请求数 */
  requests: number;
  /** 能定价的请求的花费 */
  cost: CostParts;
  /** 假如完全不用缓存的花费（能定价的请求） */
  uncached: number;
  /** 模型不在价格表里、没算进 cost 的请求数 */
  unpriced: number;
  /** 出现过的模型 id（原样） */
  models: string[];
  /** 按 credits 计量的请求（Kiro CLI）消耗合计；这些请求不计入 requests / cost / unpriced */
  credits?: number;
  /** 逐次 API 请求的用量记录（turn 一律为 0；同 id 已合并 tools 与最大 output） */
  points?: CachePoint[];
}

/** 一组 API 请求的 token 合计（按 message.id 去重后逐请求相加） */
export interface TokenTotals {
  /** 有 token 用量的请求数（不含只报 credits 的请求） */
  requests: number;
  /** 未命中缓存的输入 */
  input: number;
  /** 写缓存 */
  create: number;
  /** 读缓存 */
  read: number;
  /** 输出 */
  output: number;
  /** 其中拆分为估算值的请求数（agy 等）；没有时不设 */
  estimated?: number;
  /** 只报 credits 的请求（Kiro CLI）消耗合计，不计入上面各项；没有时不设 */
  credits?: number;
}

export interface ModelTokenTotals extends TokenTotals {
  /** 模型 id（原样）；未知时为 'unknown' */
  model: string;
}

/** 一方（主会话或子代理）的 token 用量 */
export interface TokenUsageSide {
  total: TokenTotals;
  /** 按 total 处理量（input+create+read+output）降序 */
  models: ModelTokenTotals[];
}

/**
 * 会话 token 用量（GET /api/sessions/:id/usage?cwd=）：服务端扫完整记录文件，不受前端 2000 点上限影响。
 * main = 主会话记录里的 assistant 请求；subs = 原生子代理 + 委派子代理（与 subagent-costs 同一批数据）
 */
export interface SessionUsage {
  main: TokenUsageSide;
  subs: TokenUsageSide;
  /** 生成时间 */
  at: number;
}

export type ToolLoadClass = 'resident' | 'deferred' | 'unknown';
export type ToolLoadSource = 'session' | 'cache' | 'static';

export interface ToolTokenEntry {
  name: string;
  tokens: number;
  deferred?: true;
  /** 按定义长度权重从 CLI 合计中分摊的估算值 */
  estimated?: true;
  /** 懒加载工具本会话已加载完整定义 */
  loaded?: true;
  /** 运行中被停用：调用会被拦截，但定义仍在上下文里，压缩后重建进程才释放 */
  inactive?: true;
}

export interface ToolLoadEntry {
  load: ToolLoadClass;
  /** 懒加载工具本会话已加载完整定义 */
  loaded?: true;
  /** 该条分类的来源（unknown 时省略） */
  source?: ToolLoadSource;
}

export interface ToolCatalogEntry {
  description?: string;
  source?: string;
  lockedReason?: 'essential' | 'fixed_builtin' | 'host_blocked';
  active?: boolean;
  /** 仅当会话绑定的开关与全局设置不同时提供。配置本身不证明工具已经注册或获准执行。 */
  sessionDisabled?: boolean;
  /** 仅当前会话的宿主权限及驱动回执。未知的注册和可见状态均保留 null。 */
  runtime?: Pick<EngineToolStatus, 'enabled' | 'mode' | 'registered' | 'visible' | 'blockedByPlan'> & {
    withheld?: true;
  };
}

export interface ContextUsage {
  usedTokens: number;
  totalTokens: number;
  /** 0–100 */
  percent: number;
  /** name 保持 CLI 的英文原名（System tools、Messages、MCP tools、System prompt、Skills、MCP server instructions、Custom agents、Autocompact buffer、Free space），前端按名字配色；percent 为 0–100 */
  categories: { name: string; tokens: number; percent: number | null; color?: string }[];
  deferred: { name: string; tokens: number }[];
  mcpTools: { name: string; server: string; tokens: number }[];
  agents: { name: string; tokens: number }[];
  /** 全部 skill（含已关闭 / 仅手动的），顺序同 CLI；数据来自 init.skills、get_context_usage 与 get_settings */
  skills: ContextSkill[];
  /** MCP 服务器（来自 mcp_status），工具 token 来自 get_context_usage.mcpTools */
  mcpServers: ContextMcpServer[];
  /** false 表示引擎仅提供只读工具列表，不支持停用管理 */
  toolsManaged?: false;
  /** Cosyee 保存的「已停用的内置工具」名单（全局）；前端据此显示开关。停用后的工具不再出现在 init.tools 里，所以要单独带上 */
  disabledTools?: string[];
  /**
   * Cosyee 保存的「已关闭的智能体」名单（智能体名如 Explore、my-reviewer），用于过滤委派工具可见的代理类型。
   * 关闭后它们可能不再出现在 init.agents 与 agents 里，前端据此保留在列表上
   */
  disabledAgents?: string[];
  /** 智能体名 → 描述原文（CLI initialize 的 agents，含内置；已关闭的读磁盘上的定义）。Agent 工具里列给模型的就是它 */
  agentDescriptions?: Record<string, string>;
  /**
   * 内置工具名（最近一次 system/init 的 tools，不含 mcp__ 工具）。探测进程不发消息、收不到 init，
   * 页面重开也会错过 init，所以服务端记下来随上下文下发：本会话的优先，否则用最近一次见到的（落盘）
   */
  tools?: string[];
  /**
   * 可用的斜杠命令名（来自 system/init 的 slash_commands；探测进程收不到 init 时取 initialize 响应的 commands）。
   * 供输入框 `/` 菜单在会话尚未发过消息、未收到 init 时兜底
   */
  slashCommands?: string[];
  /**
   * 单个内置工具定义的 token 占用。
   * CLI 直接给单工具值（systemTools / deferredBuiltinTools）或 Cosyee 自带工具（mcp__cosyee__*）为精确值；
   * 当前 CLI 只给「System tools」「System tools (deferred)」合计时，由服务端按定义长度权重分摊并标 estimated: true。
   * deferred = 懒加载：平时只列名字，ToolSearch 加载后才把完整定义放进上下文（loaded: true）。
   */
  toolTokens?: ToolTokenEntry[];
  /** 每个内置工具（含已停用）的加载方式（常驻 / 懒加载 / 未确定）与本会话是否已加载 */
  toolLoad?: Record<string, ToolLoadEntry>;
  /** 本次工具加载分类的主要来源：session=本会话记录 / cache=上次观测缓存 / static=静态默认表 */
  toolLoadSource?: ToolLoadSource;
  /** 距自动压缩还剩多少 token */
  untilAutocompact: number | null;
  /** 自动压缩的触发点（CLI 报告的 autoCompactThreshold，约等于 窗口 - 33k）；未开启自动压缩时没有 */
  autoCompactThreshold?: number;
  /** Cosyee 设置的自动压缩窗口（全局，CLAUDE_CODE_AUTO_COMPACT_WINDOW）；null = 不覆盖，沿用用户设置 / CLI 默认 */
  compactWindow?: number | null;
  /** 闲置预压缩设置（全局）；缺省按默认值显示 */
  idleCompact?: { enabled: boolean; minTokens: number };
  /** 本会话运行中被停用、但定义仍在上下文里的工具名（实时生效后、重建进程前） */
  liveDisabled?: string[];
  /** 当前存活进程启动时实际声明给模型的工具清单（无存活进程时省略） */
  bootTools?: string[];
  /** 当前正在执行中（in-flight）的工具名列表 */
  runningTools?: string[];
  /** 工具说明、来源标识（native / builtin / hosted / mcp:cosyee / mcp:<server>）及锁定原因 */
  toolCatalog?: Record<string, ToolCatalogEntry>;
  /** 单工具上下文 token 占用是否可获知（非 claude 引擎为 false） */
  toolTokensKnown?: boolean;
  /** 本会话仍在用修改前的工具 / 子代理设置（与全局当前设置不同） */
  profileStale?: boolean;
  /** 等下一次压缩完成、会话空闲时重建进程以释放被停用工具的占用 */
  resetPending?: boolean;
  /** 采集时间 */
  at: number;
}

/**
 * 工具 / 子代理设置的一个快照（profile）。会话绑定到某个版本：「新会话生效」时旧会话保持原版本。
 * disabledTools：停用的内置工具（含 mcp__cosyee__delegate）；disabledAgents：关闭智能体名
 */
export interface ToolProfile {
  subagents: SubagentConfig;
  disabledTools: string[];
  disabledAgents: string[];
}

/** 面板提交的修改（补丁）：只含改过的项，服务端按补丁叠加到对应快照上，避免回滚其它会话已生效的项 */
export interface ToolProfilePatch {
  subagents?: SubagentConfig;
  /** 工具名 → 是否启用 */
  tools?: Record<string, boolean>;
  /** 智能体名 → 是否启用 */
  agents?: Record<string, boolean>;
}

/** 生效方式：new = 新会话生效；live = 所有会话实时生效；session = 只应用到指定会话（同时更新全局） */
export type ToolProfileApply = 'new' | 'live' | 'session';

/**
 * 把已关闭智能体名单统一规范化为 string[]。
 * 旧格式可能是单一名单数组，也可能是按模式分组的 { delegate, native } 对象：
 * 只采用旧的 delegate 名单（native 名单与委派角色命名空间不同，不并入），避免误停用角色。
 */
export function normalizeDisabledAgents(
  v:
    | readonly string[]
    | { readonly native?: readonly string[]; readonly delegate?: readonly string[] }
    | null
    | undefined,
): string[] {
  if (!v) return [];
  if (Array.isArray(v)) return [...v];
  const map = v as { readonly delegate?: readonly string[] };
  return Array.isArray(map.delegate) ? [...map.delegate] : [];
}

/** 模型请求压缩后、宿主自动发出的续接消息（模型可见，英文） */
export const AUTO_CONTINUE_TEXT = 'The conversation was compacted at your request. Continue the task from the summary.';

/**
 * skill 的三种状态，取值与 CLI 设置 skillOverrides 相同：
 * on=模型能看到并自动调用；user-invocable-only=模型看不到，只能手动 /名字 调用；off=模型和 / 菜单都看不到。
 * （CLI 还有 name-only，Cosyee 不提供，读到时按 on 显示）
 */
export type SkillMode = 'on' | 'user-invocable-only' | 'off';
export const SKILL_MODES: readonly SkillMode[] = ['on', 'user-invocable-only', 'off'];
/** Cosyee 内置的 skill：默认开启（盖过用户 settings.json），面板里可以改成手动 / 关；列表上显示完整名 */
export const BUILTIN_SKILLS: readonly string[] = ['cosyee:browser', 'cosyee:video', 'cosyee:offices', 'cosyee:toolkit', 'cosyee:ship', 'cosyee:ui-design', 'cosyee:sketch', 'cosyee:hello', 'cosyee:social', 'cosyee:mail'];
export const isBuiltinSkill = (name: string): boolean => BUILTIN_SKILLS.includes(name);

export interface ContextSkill {
  skillPolicy?: import('./engine/capabilities.js').SkillPolicyView;
  /** CLI 里的名字（插件 skill 带前缀，如 anthropic-skills:pdf），也是设置状态时用的键 */
  name: string;
  mode: SkillMode;
  /** 名字与描述占用的 token；模型看不到（仅手动 / 已关闭）时为 null */
  tokens: number | null;
  /** 来源：userSettings / projectSettings / plugin 等；未知为 null */
  source: string | null;
  /** 磁盘上是用户级 / 项目级 skill，可以移除（插件、内置的不行）；读不到磁盘信息时不带 */
  removable?: boolean;
  /** 在磁盘上找得到目录（用户级 / 项目级 / 已安装插件 / 云端同步），可以打开文件位置；读不到磁盘信息时不带 */
  onDisk?: boolean;
  /**
   * 放进系统提示词 skill 清单里的描述原文（CLI initialize 的 commands，取不到时读 SKILL.md 的 description）；
   * 模型看到的那一行是「- 名字: 描述」。都取不到时不带
   */
  description?: string;
  /** 新出现的外部 skill（不在基线、用户也没设过）：默认手动，面板标「新」；设置一次后不再带 */
  isNew?: true;
}

/** 历史注入正文或磁盘上的 SKILL.md（GET /api/skills/content） */
export interface SkillContent {
  fromHistory?: boolean;
  name: string;
  /** frontmatter 的 description */
  description?: string;
  /** 磁盘正文去掉 frontmatter，历史正文保留调用时的参数替换。 */
  body: string;
  /** 技能目录 */
  dir: string;
}

/** skill 的 SKILL.md 全文与元信息（GET /api/skills/detail） */
export interface SkillDetail {
  skillPolicy?: import('./engine/capabilities.js').SkillPolicyView;
  name: string;
  /** 含 frontmatter 的 SKILL.md 全文 */
  raw: string;
  frontmatter: Record<string, string>;
  /** 去掉 frontmatter 的正文 */
  body: string;
  /** 与 ContextSkill.source 同口径 */
  source: string;
  dir: string | null;
  /** 实际读取的 SKILL.md 绝对路径 */
  path: string | null;
  writable: boolean;
  /** 只读原因（中文一句话） */
  readonlyReason?: string;
  mode: SkillMode;
  tokens: number | null;
  /** raw 的 sha256 hex 前 16 位 */
  hash: string;
  /** 内置 skill 是否存在用户副本 */
  customized?: boolean;
}

/** 保存 / 重置 skill 后的响应（POST /api/skills/save） */
export interface SkillSaveResult {
  /** 保存后内容的 sha256 hex 前 16 位 */
  hash: string;
  /** 内置 skill 是否仍与出厂原文不同 */
  customized?: boolean;
}

/** MCP 服务器：status 取 mcp_status 的 connected / pending / failed / needs-auth / disabled；读不到 mcp_status 时为 unknown */
export interface ContextMcpServer {
  /** mcp_status 里的原名（mcp_toggle 用它） */
  name: string;
  status: string;
  /** 各工具 token 合计 */
  tokens: number;
  /** description：mcp_status 报告的工具描述（随工具定义放进上下文）；CLI 没给时不带 */
  tools: { name: string; tokens: number | null; description?: string }[];
}

/**
 * 权限模式：auto=自动（CLI bypassPermissions，不需要审批）；plan=计划（CLI plan，只读调研并给出计划，
 * 模型调用 ExitPlanMode 时等用户批准，批准后切回 auto 开始执行）。
 */
export type PermissionMode = 'auto' | 'plan';

/** 每个会话可调的启动参数，改动后下一轮生效（permissionMode 运行中切换立即生效） */
export interface SessionConfig {
  engine?: MainEngineId;
  model: string;
  effort: Effort;
  ultracode?: boolean;
  /** 缺省 = auto */
  permissionMode?: PermissionMode;
}

// ───────────── 需要用户回应的请求（AskUserQuestion / ExitPlanMode） ─────────────

/** AskUserQuestion 的一个问题（CLI 工具输入 questions[] 的一项） */
export interface AskQuestion {
  question: string;
  /** 短标签（如 "Greeting"） */
  header?: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
}

/** 发送前压缩卡单个选项的费用估算 */
export interface CompactOptionCost {
  /** 估算美元；无法计价（如 Kiro / 第三方模型）时为 null */
  usd: number | null;
  /** 订阅账号按账本 usdPer100 折算的额度百分比；无法折算或非订阅账号时为 null */
  percent: number | null;
  /** 折算百分比所用的账本窗口类型 */
  window?: 'session' | 'weekly';
}

/**
 * CLI 发来的 can_use_tool 中需要用户回应的那几种（其余工具一律自动放行），以及宿主弹出的发送前压缩卡。
 * id = control_request 的 request_id（或宿主生成的卡片 id）；toolUseId = 对应 assistant tool_use 块的 id（前端可据此关联流里的工具步骤）。
 * stale = 服务重启后从磁盘恢复的待回应请求（原 CLI 进程已退出，回应时由服务端用 --resume 续接处理）。
 */
export type PendingPrompt =
  | { kind: 'question'; id: string; toolUseId?: string; questions: AskQuestion[]; at: number; stale?: boolean }
  | {
      kind: 'plan';
      id: string;
      toolUseId?: string;
      plan: string;
      planFilePath?: string;
      at: number;
      stale?: boolean;
      /** 倒计时总秒数（0 或未设 = 不倒计时） */
      seconds?: number;
      /** 自动批准截止毫秒时间戳；暂停或不倒计时时为 null */
      deadline?: number | null;
      /** 是否已暂停倒计时 */
      held?: boolean;
      /** 是否用户手动暂停倒计时（与卡内临时 hold 分开存，跨刷新/多端保持） */
      paused?: boolean;
      /** 暂停时的剩余毫秒数（仅 held 时有值，供刷新/多端展示剩余时间） */
      remainingMs?: number;
    }
  | {
      kind: 'intent';
      id: string;
      toolUseId?: string;
      understanding: string;
      at: number;
      /** 倒计时总秒数（0 = 不倒计时） */
      seconds: number;
      /** 自动通过截止毫秒时间戳；暂停或不倒计时时为 null */
      deadline: number | null;
      /** 是否已暂停倒计时 */
      held: boolean;
      /** 是否用户手动暂停倒计时（与卡内临时 hold 分开存，跨刷新/多端保持） */
      paused?: boolean;
      /** 暂停时的剩余毫秒数（仅 held 时有值，供刷新/多端展示剩余时间） */
      remainingMs?: number;
    }
  | {
      kind: 'compact';
      id: string;
      at: number;
      /** 倒计时总秒数（0 = 不倒计时） */
      seconds: number;
      /** 到点自动执行「先整理再压缩」的截止毫秒时间戳；暂停或不倒计时时为 null */
      deadline: number | null;
      /** 是否已暂停倒计时 */
      held: boolean;
      /** 当前上下文估算用量（token） */
      usedTokens: number;
      billing: 'api' | 'subscription' | 'other';
      options: {
        check: CompactOptionCost;
        direct: CompactOptionCost;
        handoff?: CompactOptionCost;
      };
    };

/**
 * 对一个 PendingPrompt 的回应：
 * - answer：回答问题。answers 的键 = 问题原文，值 = 选中的 label（多选用 ", " 连接；自定义回答直接是文字）
 * - skip：不回答（拒绝这次提问，模型自行继续）
 * - approve：批准计划，后端随即把会话切到 auto 模式
 * - revise：不批准，带上修改意见，模型留在计划模式继续完善
 * - intentConfirm：确认意图理解，继续执行
 * - intentCorrect：纠正意图理解，附纠正内容
 * - compactChoice：发送前压缩卡选项（先整理再压缩 / 直接压缩 / 新会话执行）
 */
export type PromptReply =
  | { kind: 'answer'; answers: Record<string, string> }
  | { kind: 'skip' }
  | { kind: 'approve' }
  | { kind: 'revise'; feedback: string }
  | { kind: 'intentConfirm' }
  | { kind: 'intentCorrect'; text: string }
  | { kind: 'compactChoice'; choice: 'check' | 'direct' | 'handoff' };

/** 意图确认卡与计划卡的倒计时设置（10–1800 整数；0 = 不倒计时） */
export interface PromptCountdownSettings {
  intentSeconds: number;
  planSeconds: number;
}

export const DEFAULT_PROMPT_COUNTDOWN: PromptCountdownSettings = {
  intentSeconds: 60,
  planSeconds: 180,
};

/** 纪要条目（每会话持久化于 ~/.cosyee/decisions/<sessionId>.md，压缩后自动重注入） */
export interface Decision {
  text: string;
  at: number;
}

/** 纪要整理前归档的一个版本（<stateDir>/decisions/<sessionId>.archive.md 中的一节） */
export interface DecisionArchiveVersion {
  version: number;
  /** 节标题里的 ISO 时间 */
  at: string;
  from: number;
  to: number;
  items: string[];
}

export type UsageSeverity = 'normal' | 'warning' | 'critical';

/** 订阅额度的一项限制（来自 CLI control_request get_usage 的 rate_limits.limits） */
export interface UsageLimit {
  /** 上游明确拒绝，不由百分比或颜色推断。 */
  rejected?: boolean;
  /** session=当前 5 小时会话窗口；weekly=每周总额；scoped=某个模型单独的每周额度 */
  kind: 'session' | 'weekly' | 'scoped';
  /** 0–100 */
  percent: number;
  severity: UsageSeverity;
  /** 重置时间，毫秒时间戳 */
  resetsAt: number | null;
  /** scoped：模型显示名，如 Fable */
  model?: string;
  /** scoped：最多可使用每周限额的百分比 */
  allowance?: number | null;
  /** weekly：其中各模型专属额度用掉的部分（占每周限额的百分比） */
  shares?: { model: string; percent: number }[];
}

export interface UsageInfo {
  limits: UsageLimit[];
  /** 采集时间 */
  at: number;
}

// ───────────── REST ─────────────
// 所有接口 JSON 进出；出错时返回 { error: string } 与非 2xx 状态码。
//
// GET  /api/bootstrap                       → Bootstrap
// GET  /api/workspaces                      → { current: string | null; list: Workspace[] }
// POST /api/workspaces/pick                 → { workspace: Workspace | null }   调起系统的文件夹选择窗口并加入列表
// POST /api/workspaces/current  {path}      → { ok: true }
// POST /api/workspaces/top      {path}      → { current: string | null; list: Workspace[] }   移到列表最前
// POST /api/workspaces/remove   {path}      → { current: string | null; list: Workspace[] }   仅从最近列表移除，不动磁盘；移除当前工作空间时 current 切到下一个（或 null）
// POST /api/workspaces/reveal   {path}      → { ok: true }   在系统文件管理器里打开；path 必须在工作空间列表里
// GET  /api/sessions?cwd=                   → SessionSummary[]   按 lastActiveAt 倒序
// GET  /api/sessions/:id/history?cwd=&since= → { version: string; entries?: unknown[]; unchanged?: true; replies: ReplyMap }
//                                             主会话 jsonl 过滤后的条目；since 等于当前 version 时不返回 entries，只回 unchanged
//                                             replies 总是返回（该会话记下的回复关系，没有为 {}）
// GET  /api/sessions/:id/subagent/:toolUseId?cwd= → { entries: unknown[] }  子代理 jsonl 原始条目
// GET  /api/sessions/:id/subagent-costs?cwd=  → { items: SubagentCost[] }  该会话所有子智能体的花费（没有子智能体为空数组）
// GET  /api/pricing                            → PriceTable   当前价格表（官方页面抓取成功则为 official，否则内置）
// POST /api/sessions/:id/rename {cwd,title} → { ok: true }
// POST /api/sessions/:id/viewed {cwd}       → { ok: true }   清除蓝点
// GET  /api/pins                            → SessionSummary[]   所有工作空间的置顶会话（手动置顶在前，其后是自动置顶；组内按进入置顶的先后正序，查看不改变顺序）
// POST /api/sessions/:id/pin    {cwd}       → { ok: true }   手动置顶
// POST /api/sessions/:id/unpin  {cwd}       → { ok: true }   取消置顶（自动置顶的会话取消后隐藏，直到下次开始执行）
// GET  /api/deleted                         → DeletedSession[]   已删除（软删除）的会话，按删除时间倒序
// POST /api/sessions/:id/delete {cwd}       → { ok: true }   软删除：移入已删除列表，不碰会话记录文件；执行中的会话返回 409
// POST /api/sessions/:id/restore                → { ok: true }   从已删除列表恢复
// POST /api/sessions/:id/purge                  → { ok: true }   永久删除：删除记录文件 <id>.jsonl 与同名目录；只允许已在已删除列表里的会话
// POST /api/sessions/delete-many {cwd, ids}  → { deleted: number; skipped: number }   批量软删除（工作空间分组的「删除全部会话」）：
//                                             只处理该工作空间里存在且未删除的 id；执行中的跳过（计入 skipped）
// POST /api/deleted/restore {ids}           → { restored: number }   批量恢复；不在已删除列表里的 id 忽略
// POST /api/deleted/purge   {ids}           → { purged: number; failed: number; error: string | null }   批量永久删除；
//                                             每个 id 走单个 purge 的全部校验，单个失败不影响其它，error 为第一个失败的原因
// GET  /api/git?cwd=                        → { branch: string | null }
// GET  /api/account                         → Account | null   新会话默认使用的账号
// GET  /api/accounts                        → AccountList   账号列表（默认账号 + 添加的账号）与进行中的登录
// GET  /api/accounts/quota[?refresh=1]      → Record<账号 id, UsageInfo | null>   各账号额度窗口：订阅账号 = 订阅额度；Kiro = 「本月」一个窗口；
//                                             CodeBuddy 主代理账号 = 「积分」窗口 + 未过期的按模型观测额度；普通 API 账号 / 未登录 = null；
//                                             已过重置时间的窗口不返回；refresh=1 强制刷新（订阅账号 / Kiro balance / CodeBuddy refresh）
// POST /api/sessions/:id/account {account, model?, effort?, run?, wait?, force?} → 200 { ok: true } | 202 { ok: true, pending: true }
//                                             会话换绑账号；给 model 时必须在目标账号可用（400「该账号不支持模型 X」）；run:true 只在会话有停止记录且空闲时允许（否则 400）
// POST /api/accounts/login {label?, accountId?} → AccountLogin   添加账号（或给已有账号重新登录）：后台运行 claude auth login，
//                                             自动打开浏览器；同一时间只允许一个
// GET  /api/accounts/login/:loginId         → AccountLogin
// POST /api/accounts/login/:loginId/code {code} → { ok: true }   浏览器回调失败时，把页面上的授权码交给 CLI
// POST /api/accounts/login/:loginId/cancel  → { ok: true }
// POST /api/accounts/remove {id}            → { ok: true }   移除添加的账号（删除其配置目录里的私有内容，共享内容只解除链接）；
//                                             默认账号与当前账号不能移除；并行模式下还有执行中会话的账号不能移除
// POST /api/accounts/label {id, label}      → { ok: true }   修改备注名
// POST /api/accounts/api {id?, label?, baseUrl?, apiKey?, authType?} → { ok: true, id }   添加（不带 id）或修改 API 账号。
//                                             baseUrl 空 = 官方地址；修改时 apiKey 留空 = 不变；该账号有执行中的会话时 409，空闲进程会先停掉
// GET  /api/kiro                            → KiroStatus   内置 kiro.rs 服务概况、可导入的登录、进行中的登录（安装 / 更新 / 启停走 /api/components/kiro/*）
// POST /api/kiro/service/admin              → { url, key }     内置 kiro.rs 服务的管理页面地址与管理密钥（全部账号共用）；服务没运行时先启动。仅本机的非浏览器请求（带 Origin / Sec-Fetch-Site 的一律 403），不写日志
// GET  /api/components                      → ComponentList   本机组件版本与自动更新状态；带服务的组件（kiro）附 service
// POST /api/components/<id>/check           → ComponentStatus   立即查询最新版；仅本机连接
// POST /api/components/<id>/update          → ComponentStatus   后台安装 / 更新；仅本机连接；已在进行 / 组件忙 409；custom 或没安装（且不可安装）409；server 组件 409「由桌面客户端更新」
// POST /api/components/<id>/auto?enabled=0|1 → ComponentStatus   自动更新开关（持久化）；仅本机连接
// GET  /api/components/<id>/log?from=<n>    → { lines: string[]; next: number }   本次更新日志的增量
// POST /api/components/<id>/start           → ComponentStatus   启动组件的服务（kiro：打开总开关并启动 kiro.rs；没装 409）；仅本机连接；没有服务的组件 404
// POST /api/components/<id>/stop[?force=1]  → ComponentStatus   停止服务（kiro：关闭总开关并持久化）；有执行中的会话且没带 force 时 409 { error, running }；仅本机连接
// POST /api/components/<id>/restart[?force=1] → ComponentStatus 用当前版本重启服务；409 同上；仅本机连接
// POST /api/components/<id>/parts/<part>/install          → ComponentStatus  后台安装 / 更新一个部件（进度见 parts[].job）；仅本机连接；组件没有部件或部件不存在 404
// POST /api/components/<id>/parts/<part>/enable?enabled=0|1 → ComponentStatus 工具开关（持久化）；仅本机连接；只有 kind 'tool' 的部件有开关，其它 404
// POST /api/components/<id>/parts/<part>/level?level=<id>   → ComponentStatus 工具档位（持久化）；仅本机连接；只有支持档位的工具部件可用
//                                             components/* 的 POST 都没有请求体；<id> 不是 ComponentId 时 404
// ── 管理包 agent 接口（<pack> = offices | toolkit，由 cosyee-<pack> CLI 调用）：{ ok: true, data } / { ok: false, error: { code, message, hint? } }
// GET  /api/<pack>/agent/doctor              → data: 子 skill 路径与版本、依赖状态、工具开关、平台提示
// POST /api/<pack>/agent/install {target}    → data: { job }    target 是子 skill / 工具 / 依赖 id；同一目标进行中复用同一任务
// GET  /api/<pack>/agent/job?id=&wait=<ms>   → data: { job, detail }   wait 最多 30000；detail 是任务最近一行日志
// POST /api/<pack>/agent/prepare {cmd}       → data: { job: PackJob | null }   运行命令前按需补装依赖；不用装时 job 为 null
// GET  /api/<pack>/agent/env                 → data: Record<string,string>   相对服务进程有变化的环境变量（空串 = 去掉这个变量）
// POST /api/kiro/login {method, label?, accountId?, startUrl?, region?, apiKey?} → AccountLogin   添加或重新登录 Kiro 账号；同一时间只允许一个
// GET  /api/kiro/login/:loginId             → AccountLogin
// POST /api/kiro/login/:loginId/cancel      → { ok: true }
// GET  /api/kiro/balance?account=<id>       → KiroBalance   Kiro 账号额度（会按需启动服务）
// GET  /api/agy-accounts                    → AgyAccountList   在 Cosyee 里登录的 Antigravity（agy）账号与进行中的登录；
//                                             登录状态看令牌文件，邮箱优先读自令牌文件，套餐与额度优先读存活委派进程、无进程时后台探测，变化时广播 agy.changed；
//                                             ?refresh=1 时对超过 90 秒没更新的已登录账号触发后台刷新
// POST /api/agy-accounts/switch {id}        → { ok: true }   新的委派任务改用该账号；执行中的任务和已有的委派会话继续用原来的账号，不停止任何进程
// POST /api/agy-accounts/login {label?, accountId?} → AccountLogin   添加账号（或重新登录）：后台运行 agy acp --login，不打开本机浏览器，
//                                             只给出登录链接，登录后把页面上的授权码（或完整网址）交回来；同一时间只允许一个
// GET  /api/agy-accounts/login/:loginId     → AccountLogin
// POST /api/agy-accounts/login/:loginId/code {code} → { ok: true }
// POST /api/agy-accounts/login/:loginId/cancel → { ok: true }
// POST /api/agy-accounts/remove {id}        → { ok: true }   移除账号并删除它的数据目录；正在登录 / 有执行中任务的不能移除（409）；移除当前账号后自动换到下一个
// POST /api/agy-accounts/label {id, label}  → { ok: true }   修改备注名
// GET  /api/codebuddy-accounts              → CodeBuddyAccountList   在 Cosyee 里添加的 CodeBuddy 账号；登录状态看隔离目录里的凭据文件，
//                                             昵称 / 账号类型后台用 _codebuddy.ai/getUserInfo 探测（不调用模型），变化时广播 codebuddy.changed
// POST /api/codebuddy-accounts/switch {id}  → { ok: true }   新的委派任务改用该账号
// POST /api/codebuddy-accounts/login {method, label?, accountId?} → AccountLogin   method = browser（网页登录，给出链接）或 importLocal（复制本机登录，立即完成）
// GET  /api/codebuddy-accounts/login/:loginId → AccountLogin
// POST /api/codebuddy-accounts/login/:loginId/cancel → { ok: true }
// POST /api/codebuddy-accounts/remove {id}  → { ok: true }   移除账号并删除它的数据目录；正在登录 / 有执行中任务的不能移除（409）
// POST /api/codebuddy-accounts/dedupe       → AccountDedupeResult
// POST /api/codebuddy-accounts/label {id, label} → { ok: true }
// GET  /api/pi-accounts                     → PiAccountList   在 Cosyee 里登录的 Pi 账号（每个账号一个独立的 PI_CODING_AGENT_DIR）与进行中的登录；
//                                             登录状态看凭据文件 + 最近一次运行是否报认证失败；没有额度接口；变化时广播 pi.changed
// POST /api/pi-accounts/switch {id}         → { ok: true }   新的委派任务改用该账号；执行中的任务不受影响
// POST /api/pi-accounts/login {method, provider?, label?, accountId?, apiKey?, baseUrl?, models?} → AccountLogin
//                                             添加账号（或重新登录）：oauth 在后台跑 Pi 自带的登录流程，不打开本机浏览器，只给出登录链接 / 设备码，
//                                             要选择 / 粘贴授权码时由 AccountLogin.prompt 给出问题；apiKey / custom 直接写入凭据
//                                             （Key 只进账号目录里的文件，不进命令行和日志）；同一时间只允许一个
// GET  /api/pi-accounts/login/:loginId      → AccountLogin
// POST /api/pi-accounts/login/:loginId/answer {id, value} → { ok: true }   回答 AccountLogin.prompt；id 不是当前问题时 409
// POST /api/pi-accounts/login/:loginId/cancel → { ok: true }
// POST /api/pi-accounts/remove {id}         → { ok: true }   移除账号并删除它的数据目录；有执行中任务的不能移除（409）
// POST /api/pi-accounts/dedupe              → AccountDedupeResult
// POST /api/pi-accounts/label {id, label}   → { ok: true }   修改备注名
// POST /api/pick {mode?: 'mixed'|'files'|'folders'} → { items: PickedItem[]; supportsMixed: boolean }   系统对话框，仅本机连接
// GET  /api/browse?path=                    → BrowseDir   网页版选择窗口（远程连接）：列出服务端目录
// POST /api/pick/paths {paths: string[]}    → { items: PickedItem[]; supportsMixed: true }   登记网页里选好的路径
// POST /api/workspaces/open {path}          → { workspace }   网页里选好的工作空间文件夹
// GET  /api/preview/:token/info             → PreviewInfo
// GET  /api/preview/:token/raw              → 文件原始内容（仅图片）
// POST /api/defaults {model,effort,account?} → { ok: true }   记住模型与思考强度（全局，下次启动沿用）；带 account 时同时记为该账号的
//                                             最后一次配置（Bootstrap.accountConfigs，新会话草稿切到该账号时选回）
// GET  /api/usage?refresh=1&session=&account= → UsageInfo | null   订阅额度（refresh=1 跳过缓存）；带 session 时取该会话所用账号的额度（并行模式），
//                                             否则取当前账号的；带 account=<账号 id> 时取指定账号的（各账号各自缓存，账号菜单逐个账号显示额度用），优先于 session；账号不存在 404
// POST /api/skills {name, mode}             → { ok: true }   设置一个 skill 的状态（全局，存 ~/.cosyee/state.json，不改 ~/.claude 配置）；
//                                             立即下发给所有运行中的会话，订阅者随后收到新的 context
// POST /api/skills {modes: {名字: mode}}    → { ok: true }   批量设置（勾选批量操作与撤销用），只落盘 / 下发 / 采集一次
// POST /api/skills/remove {name, session?, cwd?} → { ok: true, backup }   移除用户级 / 项目级 skill：目录移到 ~/.cosyee/removed-skills（可手动放回恢复）；
//                                             插件 / 内置 skill 不能移除（400），请改用「关」
// POST /api/skills/reveal {name, session?, cwd?} → { ok: true }   在文件管理器中选中它的 SKILL.md；只允许服务端本机（远程 403）；磁盘上找不到 404
// GET  /api/skills/content?name=&cwd=       → SkillContent   读磁盘上的 SKILL.md（技能面板展开时兜底：实时的 /技能 输入拿不到注入正文）；
//                                             项目级优先于用户级，插件 skill 按 plugin:name 找；找不到 404
// GET  /api/skills/detail?name=&session=&cwd= → SkillDetail  读 skill 的 SKILL.md 全文与元信息（含 frontmatter、可写性、hash 等）；找不到 404
// POST /api/skills/save {name, session?, cwd?, raw?, baseHash?, reset?} → SkillSaveResult  保存或重置 skill 的 SKILL.md；冲突 409 返回 {error, hash}
// POST /api/context/:id/mcp {cwd?, server, enabled} → ContextUsage | null   开关 MCP 服务器（CLI 的 mcp_toggle，
//                                             与终端 /mcp 里的启用 / 禁用相同：按项目写进 ~/.claude.json）
// GET  /api/context/:id                     → ContextUsage | null   最近一次采集的上下文数据
// POST /api/context/:id/refresh             → ContextUsage | null   立即重新采集
// GET  /api/design?session=&cwd=            → DesignOverview   读取项目根目录 design/ 规范与设计列表（不存在时 exists=false）
// PUT  /api/design/:id {session,cwd?,design} → DesignPutResult   写入 design/designs/<id>.json 并校验（design.id 必须等于 :id）
// DELETE /api/design/:id?session=&cwd=      → { ok: true }   删除设计文件；当前启用的设计返回 409
// POST /api/design/apply {session,cwd?,id}  → DesignApplyResult   切换 active.json 并跑 spec gen；gen 失败回滚并 400（带 errors）
// POST /api/design/check {session,cwd?}     → DesignCheckResult   跑 spec validate 与 spec lint --baseline（补上 baselineTotal）
// POST /api/design/init {session,cwd?,preset?:'cosyee'|'starter'}      → DesignOverview   design/ 不存在时跑 spec init；已存在 409

export interface Bootstrap {
  version: string;
  platform: 'win32' | 'darwin' | string;
  homeDir: string;
  supportsMixedPick: boolean;
  defaults: SessionConfig;
  /** 按主会话账号 id 记住的最后一次模型配置（model + effort）；老服务端不给 */
  accountConfigs?: Record<string, SessionConfig>;
  engineConfigs?: Record<string, SessionConfig>;
  /** 上次新会话底栏选的主代理类型（claude / agy / pi / codex）；老服务端不给按 claude */
  lastDraftEngine?: SessionConfig['engine'];
  /** 上次新会话底栏选的执行账号（POST /api/sessions/:id/draft-account 成功时记下，Claude）；null / 不给 = 没有 */
  lastDraftAccount?: string | null;
  /** 按主代理类型记住的上次新会话执行账号（claude / agy / pi / codex 各自独立记忆） */
  lastDraftAccounts?: Partial<Record<NonNullable<SessionConfig['engine']>, string>>;
  /**
   * 这次连接不是来自服务端本机（经 Tailscale 等远程访问）。此时不显示「在文件管理器中显示」「打开终端」
   * 「打开工作空间文件夹」——这些窗口会弹在服务端机器的桌面上，远程设备看不到；「添加文件」「打开文件夹」
   * 改用网页版选择窗口（/api/browse），在远端浏览服务端的文件。
   */
  remote: boolean;
  /**
   * 服务端的 Tailscale HTTPS 入口（https://<机器名>.<tailnet>.ts.net，tailscale serve 反代）。
   * 浏览器只在 HTTPS / 本机页面里允许用麦克风：经 http 远程访问时网页自动跳到这里。没有时 null。
   */
  httpsUrl?: string | null;
  /** 意图确认卡与计划卡的倒计时设置 */
  promptCountdown?: PromptCountdownSettings;
}

// ───────────── 语音：朗读交付文字（TTS）/ 语音输入（STT），支持豆包云端（3.0 → 2.0）与本机兜底 ─────────────
// 本机模型和运行库首次使用时下载到 ~/.cosyee/speech，之后离线可用；豆包密钥存于 ~/.cosyee/speech/doubao.json，用量存于 usage.json。
//   GET  /api/speech/status            → SpeechStatus
//   POST /api/speech/prepare { kind }  → SpeechStatus（未就绪则开始下载本机模型；已在下载 / 已就绪时不重复）
//   GET  /api/speech/settings          → SpeechSettingsView（含 hasKey / keyHint，不下发完整密钥）
//   POST /api/speech/settings          → SpeechSettingsView（可局部更新；apiKey 留空不改）
//   POST /api/speech/test              → SpeechTestResult（用当前配置合成一句短文本校验）
//   GET  /api/speech/usage             → SpeechUsageView（各项已用/免费额度/剩余/今日用量/近 30 天按天数组/本月估算费用/当前是否停用）
//   POST /api/speech/usage/calibrate   → SpeechUsageView（{ kind, remaining } 按控制台剩余量校准偏移）
//   POST /api/tts { text }             → TtsPrepared（未就绪 409；text 是交付文字原文 Markdown，服务端清洗、分句）
//   GET  /api/tts/:id/:i               → 第 i 段音频（audio/wav 或 audio/mpeg）
//   POST /api/stt?rate=16000           → { text }（请求体：单声道 16 位小端 PCM，application/octet-stream；未就绪 409）

export type SpeechKind = 'tts' | 'stt';
export type SpeechProvider = 'doubao' | 'local';
export type SpeechCloudState = 'ok' | 'no-key' | 'error';
export type SpeechTtsEngine = 'edge' | 'tts3' | 'tts2' | 'local';
export type SpeechUsageKind = 'tts3' | 'tts2' | 'asr';
export type SpeechBillingPolicy = 'free-only' | 'allow-paid';

/** 发音词典条目（原词 → 发音修正或替换文本，Edge 与豆包 3.0 生效） */
export interface SpeechPronunciationRule {
  word: string;
  say: string;
}

export interface SpeechAssetStatus {
  /** missing = 未下载；downloading = 下载 / 解压中；ready = 可用；error = 上次准备失败（可再次 prepare 重试） */
  phase: 'missing' | 'downloading' | 'ready' | 'error';
  /** 下载进度（字节，包含运行库），phase = downloading 时有；total 未知时为 0 */
  received?: number;
  total?: number;
  error?: string;
}

export interface SpeechStatus {
  tts: SpeechAssetStatus;
  stt: SpeechAssetStatus;
  /** 当前配置的语音提供方 */
  provider: SpeechProvider;
  /** 云端可用状态：ok = 有 key 且近期正常；no-key = 未配置密钥；error = 最近一次云端请求失败 */
  cloud: SpeechCloudState;
  /** cloud = error 时的简要错误说明（不含密钥） */
  cloudError?: string;
  /** 当前实际使用的朗读引擎（按 Edge → 3.0 → 2.0 → 本机 链路解析） */
  engine: SpeechTtsEngine;
  /** 云端免费额度或月度上限是否已触发停用 */
  quotaExhausted: boolean;
  /** 各项云端能力是否已因额度/上限停用 */
  stopped?: Record<SpeechUsageKind, boolean>;
  /** 云端朗读停用提示：全部停用回退本机，或仅 3.0 停用改走 2.0 */
  quotaNotice?: string;
}

export interface SpeechSettings {
  provider: SpeechProvider;
  /** 是否首选微软 Edge 免费朗读（provider='doubao' 时优先于豆包，不消耗豆包额度） */
  edgeEnabled: boolean;
  /** Edge 朗读音色（默认 zh-CN-XiaoxiaoNeural） */
  edgeVoice: string;
  /** 豆包 3.0 主音色 voice_id（默认小何 3.0） */
  voice3: string;
  /** 豆包 2.0 备用音色 speaker ID（默认爽快思思） */
  voice: string;
  /** 朗读语速（0.5–2.0，默认 1.0） */
  speed: number;
  /** 用户自定义识别热词列表 */
  hotwords: string[];
  /** 发音词典（Edge 与豆包 3.0 生效） */
  pronunciation: SpeechPronunciationRule[];
  /** 说完后等待静默时长（毫秒，500–5000，默认 3000；供后续流式识别使用） */
  endSilenceMs: number;
  /** 计费策略：free-only = 免费用完即停；allow-paid = 允许超出后按月度上限估算停用 */
  billing: SpeechBillingPolicy;
  /** 允许付费时的月度费用上限（元，默认 30，仅 allow-paid 生效） */
  monthlyCapYuan: number;
}

export const DEFAULT_SPEECH_EDGE_VOICE = 'zh-CN-XiaoxiaoNeural';
export const DEFAULT_SPEECH_VOICE3 = 'multi_female_xiaohe_taiwan_v3_uranus_bigtts';
export const DEFAULT_SPEECH_VOICE = 'zh_female_shuangkuaisisi_uranus_bigtts';
export const DEFAULT_SPEECH_END_SILENCE_MS = 3000;
export const DEFAULT_SPEECH_MONTHLY_CAP_YUAN = 30;

export const DEFAULT_SPEECH_SETTINGS: SpeechSettings = {
  provider: 'doubao',
  edgeEnabled: true,
  edgeVoice: DEFAULT_SPEECH_EDGE_VOICE,
  voice3: DEFAULT_SPEECH_VOICE3,
  voice: DEFAULT_SPEECH_VOICE,
  speed: 1.0,
  hotwords: [],
  pronunciation: [],
  endSilenceMs: DEFAULT_SPEECH_END_SILENCE_MS,
  billing: 'free-only',
  monthlyCapYuan: DEFAULT_SPEECH_MONTHLY_CAP_YUAN,
};

/** GET /api/speech/settings 返回视图（密钥只回末 4 位，绝不下发原文） */
export interface SpeechSettingsView extends SpeechSettings {
  hasKey: boolean;
  keyHint: string;
  defaultHotwords: string[];
}

/** POST /api/speech/settings 请求体 */
export interface SpeechSettingsPatch extends Partial<SpeechSettings> {
  /** 传非空字符串则更新密钥；不传或留空则保持不变 */
  apiKey?: string;
}

export type SpeechTestErrorCode = 'denied' | 'not-found' | 'key' | 'quota' | 'other';

export interface SpeechTestOptions {
  engine?: 'edge' | 'tts3' | 'tts2';
  voice?: string;
  speed?: number;
  text?: string;
}

/** POST /api/speech/test 返回结果 */
export interface SpeechTestResult {
  ok: boolean;
  provider: SpeechProvider;
  engine?: SpeechTtsEngine;
  logid?: string;
  error?: string;
  code?: SpeechTestErrorCode;
  /** data:audio/wav;base64,... 或 data:audio/mpeg;base64,...，仅带覆盖参数时返回 */
  audio?: string;
}

/** 单项（tts3 / tts2 / asr）的额度与用量汇总 */
export interface SpeechUsageItem {
  kind: SpeechUsageKind;
  /** 计费单位：tts3/tts2 为字符（3.0 汉字/全角计 2、其余计 1；2.0 每字计 1），asr 为秒 */
  unit: 'chars' | 'seconds';
  /** 免费额度总量（tts3: 20000，tts2: 20000，asr: 72000 秒 = 20 小时） */
  freeQuota: number;
  /** 累计已用量（含校准偏移，>= 0） */
  used: number;
  /** 剩余免费额度（max(0, freeQuota - used)） */
  remaining: number;
  /** 今日用量 */
  today: number;
  /** 本月用量 */
  month: number;
  /** 本月超出免费额度后的估算费用（元） */
  monthEstimatedYuan: number;
  /** 单价（元 / 万字符 或 元 / 小时） */
  unitPriceYuan: number;
  /** 当前是否因免费用完/过期/月度上限停用 */
  stopped: boolean;
  /** 停用原因（未停用时省略） */
  stopReason?: 'free-quota' | 'expired' | 'monthly-cap';
}

/** 按天统计的一条记录（近 30 天） */
export interface SpeechUsageDay {
  /** YYYY-MM-DD（本机日期） */
  date: string;
  tts3: number;
  tts2: number;
  /** 识别音频秒数 */
  asr: number;
  /** 当日估算费用（元） */
  estimatedYuan: number;
}

/** GET /api/speech/usage 与 POST /api/speech/usage/calibrate 返回结果 */
export interface SpeechUsageView {
  /** 免费额度起算日（YYYY-MM-DD） */
  quotaStartDate: string;
  /** 免费额度到期日（YYYY-MM-DD） */
  quotaExpireDate: string;
  /** 免费额度是否已过期 */
  quotaExpired: boolean;
  /** free-only 停用阈值比例（0.98） */
  stopThreshold: number;
  billing: SpeechBillingPolicy;
  monthlyCapYuan: number;
  items: Record<SpeechUsageKind, SpeechUsageItem>;
  /** 近 30 天按天数组（从旧到新，共 30 天） */
  days: SpeechUsageDay[];
  /** 本月估算总费用（元） */
  monthEstimatedYuan: number;
  /** 全部云端朗读（3.0 与 2.0）是否都已停用 */
  ttsStopped: boolean;
  /** 云端识别是否已停用 */
  asrStopped: boolean;
  /** 任意一项云端是否已停用 */
  anyStopped: boolean;
}

/** POST /api/speech/usage/calibrate 请求体（remaining 单位与对应项的 unit 一致：tts3/tts2 为字符，asr 为秒） */
export interface SpeechUsageCalibrateInput {
  kind: SpeechUsageKind;
  remaining: number;
}

/** 朗读准备结果：count 段音频，按 /api/tts/:id/0..count-1 依次播放；没有可朗读的内容时 count = 0 */
export interface TtsPrepared {
  id: string;
  count: number;
}

// ───────────── 回复关系 ─────────────

/**
 * 一段被回复的原文。msgId 是原文所在那一轮的 Turn.userId（缺省时为 turn.id）；
 * exact 为选中原文，prefix / suffix 为其前后约 32 字，用于在同一回答里重复出现时找准位置。
 */
export interface ReplySource {
  toolUseId?: string;
  msgId: string;
  exact: string;
  prefix?: string;
  suffix?: string;
}

/** 回复消息 id（send.id）→ 它回复的原文列表 */
export type ReplyMap = Record<string, ReplySource[]>;

// ───────────── WebSocket ─────────────

export type ClientMsg =
  /**
   * 订阅会话事件（打开会话时发送；可同时订阅多个）。
   * after 缺省时先发快照；游标失效同样先发快照。
   */
  | {
      t: 'subscribe';
      sessionId: string;
      after?: { epoch: string; seq: number };
      /** 省略所有工具结果图片（跨机进度订阅等低带宽场景）；缺省只省略非 MCP 工具的图片 */
      omitImages?: boolean;
    }
  | { t: 'unsubscribe'; sessionId: string }
  /**
   * 发送一条用户消息。
   * isNew=true：前端生成 UUID 作为 sessionId，后端用 --session-id 启动；
   * 否则后端若没有该会话的进程，用 --resume 启动。
   * text 中的标签已被替换为 @"<绝对路径>"。
   */
  | {
      t: 'send';
      sessionId: string;
      cwd: string;
      isNew: boolean;
      text: string;
      config: SessionConfig;
      /** 前端生成的 UUID，作为 CLI user 消息的 uuid（lifecycle / echo / transcript 的关联键，也是 rewind 的目标 id） */
      id: string;
      /**
       * 只在执行中发送时有意义（空闲时一律立即开始新的一轮）：
       * next=steering，并入当前这一轮（等当前工具返回后插入）；later=follow-up，这一轮结束后另开一轮。缺省 next。
       */
      mode?: QueueMode;
      /** 这条消息回复了哪些原文（选中回答文字回复时带上）。服务端按会话记下，历史接口随 replies 返回 */
      replyTo?: ReplySource[];
      /** 跨机协同：别的机器上的 agent 委派过来的消息，带来源机器与会话（服务端记进 sessionPeers，列表据此归组） */
      peer?: PeerOrigin;
      /** 只在 isNew 时有效：新会话固定用这个账号执行（新会话输入框旁「选择账号」），不随全局切换 */
      account?: string;
    }
  | { t: 'interrupt'; sessionId: string }
  /** 撤回一条还没开始执行的排队消息（CLI cancel_async_message）。结果用 queue.cancelled 回复 */
  | { t: 'queue.cancel'; sessionId: string; id: string }
  /** 立即发送一条排队消息：中断当前这一轮并马上执行它（CLI interrupt {send_now:true, message_uuid}） */
  | { t: 'queue.sendNow'; sessionId: string; id: string }
  /**
   * 回退到某条用户消息（CLI rewind_conversation，执行中时带 interrupt_if_running）：它及之后的对话从上下文中移除，
   * 原文通过 rewind.result 的 prefillText 填回输入框。没有该会话的进程时后端用 --resume 启动一个再回退。
   * reqId 由前端生成，用于对应 rewind.result。
   */
  | { t: 'rewind'; sessionId: string; cwd: string; config: SessionConfig; targetId: string; reqId: string }
  /** 修改模型、强度等，下一轮生效 */
  | { t: 'config'; sessionId: string; config: SessionConfig }
  /** 回应一个待处理的请求（id = PendingPrompt.id）。reqId 可选，用于前端对应 prompt.reply.result */
  | { t: 'prompt.reply'; sessionId: string; id: string; reply: PromptReply; reqId?: string }
  /** 暂停或恢复待处理请求（意图确认卡 / 计划卡 / 压缩卡）的倒计时；manual=true 表示用户手动暂停/继续 */
  | { t: 'prompt.hold'; sessionId: string; id: string; hold: boolean; manual?: boolean }
  /** 把待处理 intent/plan 卡的倒计时改成 seconds 并从头计时，0 = 不自动。 */
  | { t: 'prompt.retime'; sessionId: string; id: string; seconds: number }
  /** 停止一个委派任务（toolUseId = DelegateJobInfo.toolUseId）。前台任务的工具调用返回「用户已停止」 */
  | { t: 'delegate.stop'; sessionId: string; toolUseId: string }
  /** 给委派任务追加消息：steer=打断当前 prompt 立即带上这条重新执行（缺省）；queue=当前 prompt 结束后再执行 */
  | { t: 'delegate.send'; sessionId: string; toolUseId: string; text: string; mode?: DelegateSendMode }
  /** 立即重试一次因错误停止的会话（同样要求会话空闲）；没有停止记录时忽略 */
  | { t: 'retry.now'; sessionId: string }
  /** 处置查不清是否送达的消息（messageId = StopInfo.undelivered） */
  | { t: 'delivery.resolve'; sessionId: string; messageId: string; action: 'resend' | 'discard' }
  /** 临时借用同一引擎下的另一个账号直接压缩，再切回原账号重试 */
  | { t: 'retry.compact'; sessionId: string; compact: CompactTarget }
  /** 取消自动重试：停止记录保留（state=stopped）用于显示原因 */
  | { t: 'retry.cancel'; sessionId: string };

export type StopResetAction = 'retry' | 'handoff' | 'switch' | 'compact';
export interface CompactTarget {
  account: string;
  model: string;
}

export interface SessionEngineBinding {
  engine: NonNullable<SessionConfig['engine']>;
  accountId?: string;
  nativeId?: string;
}

export interface QuotaCompactSnapshot {
  phase: 'switching-out' | 'compacting' | 'switching-back';
  target: CompactTarget;
  originalAccount: string;
  originalBinding:
    | { kind: 'claude'; boundAccount: string | null }
    | { kind: 'engine'; binding: SessionEngineBinding };
  originalConfig: SessionConfig;
}

/**
 * 会话因错误停止的记录（服务端落盘，切换会话 / 重启后仍在）。
 * rate_limit：额度用尽，到 retryAt（额度重置时间之后）自动重试；transient：过载 / 5xx / 网络 / 进程异常退出，按退避自动重试；
 * fatal：安全拦截、未登录、上下文过长等，不自动重试，只用于显示原因；
 * interrupted：一轮执行中服务被关闭 / 重启 / 崩溃，启动时补记，state = stopped，只提供手动重试。
 * state：waiting = 等待重试；retrying = 正在重试；compacting = 临时换号压缩并恢复；gave_up = 多次自动重试仍失败；stopped = 用户取消、fatal 或 interrupted。
 * 用户自己发消息 / 回退 / 删除会话、或重试成功后记录清除。额度压缩期间发来的消息暂存，保留停止记录。
 */
export type StopKind = 'rate_limit' | 'transient' | 'fatal' | 'interrupted';
export type StopState = 'waiting' | 'retrying' | 'compacting' | 'gave_up' | 'stopped';
export interface StopInfo {
  kind: StopKind;
  /** 错误原文（额度提示 / API Error / 退出原因） */
  reason: string;
  /** 下次自动重试的时间（毫秒时间戳）；retrying 期间保留原值以便重启后按原计划排期 */
  retryAt?: number;
  /** 额度重置时间（epoch 秒，来自 CLI rate_limit_event） */
  resetsAt?: number;
  /** 会话工作目录（落盘保存，供服务重启后自动重试恢复使用） */
  cwd?: string;
  /** 已自动重试的次数 */
  attempts: number;
  state: StopState;
  /** 记录时间（毫秒时间戳） */
  at: number;
  /** 触发停止的这一轮实际使用的账号 id（rate_limit 时记录） */
  account?: string;
  /** rate_limit 时建议切换的其它可用账号（剩余额度最多的） */
  suggest?: { account: string; remainPct: number };
  /** 等待额度重置时的到点动作，缺省为自动重试 */
  onReset?: StopResetAction;
  onResetCompact?: CompactTarget;
  /** 临时换号之前落盘，恢复原绑定及配置后清除 */
  quotaCompact?: QuotaCompactSnapshot;
  /** 额度压缩或恢复失败的原因，保留原停止原因 reason */
  error?: string;
  /** 引擎有没有收到这条消息查不清，等用户选重新发送或放弃（值为消息编号） */
  undelivered?: string;
  /** 账号还缺哪项配置，界面据此给跳转按钮 */
  setup?: SetupIssue;
}

/** 交接时一组账号 / 模型 / 思考程度的选择 */
export interface HandoffChoice {
  account: string;
  model: string;
  effort?: Effort;
  /** 仅「新会话用」生效：目标引擎；缺省 = 原会话引擎（旧数据兼容）。「整理用」始终是原会话引擎，忽略此字段 */
  engine?: NonNullable<SessionConfig['engine']>;
}
/** 交接设置：整理用与新会话用各一组；按原会话交接前的账号 id 记忆（GET /api/handoff-prefs 返回整张表） */
export interface HandoffPref {
  organize: HandoffChoice;
  target: HandoffChoice;
}
export type HandoffPrefs = Record<string, HandoffPref>;

/** 交接进度。wrapping 时 remaining 为 0 表示只等主会话到达安全点。 */
export interface HandoffProgress {
  state: 'wrapping' | 'preparing' | 'failed' | 'cancelled' | 'done';
  total?: number;
  remaining?: number;
  error?: string;
  newSessionId?: string;
}

export function handoffPrefKey(engine: SessionConfig['engine'], account: string) {
  return !engine || engine === 'claude' ? account : engine + ':' + account;
}

/**
 * idle：进程在，等待输入；running：一轮进行中（含 result 之后仍有后台子代理在跑、CLI 自动续轮的阶段）；
 * exited：进程已退出（正常或异常，异常时带 error）。
 */
export type RunStatus = 'idle' | 'starting' | 'running' | 'exited';

export interface AppliedSettings {
  model?: string;
  effort?: Effort;
  ultracode?: boolean;
  ultracodeAvailable?: boolean;
}

/**
 * 后端合成的事件，和 CLI 事件一起通过 { t:'event' } 下发（CLI 不回显用户消息）：
 * - cosyee_user：后端把一条用户消息写进 stdin 时发出，前端据此开始新的一轮。
 */
export interface CosyeeUserEvent {
  type: 'cosyee_user';
  /** 发给 CLI 的原文（标签已是 @"路径"） */
  text: string;
  /** 毫秒时间戳 */
  at: number;
  /** 消息 uuid（= ClientMsg send 的 id）。旧缓存事件可能没有 */
  id?: string;
  /**
   * start=空闲时发送，写入 stdin 时立即发出；
   * next=steering，CLI 把它并入当前这一轮时（echo 到达）发出，前端结束当前轮、从这里起新的一轮显示；
   * later=follow-up，CLI 开始执行它时（echo 到达）发出。
   */
  mode?: 'start' | QueueMode;
  /**
   * 宿主自动发出的消息：compact-request = 模型请求的压缩（/compact）；compact-presend = 用户发消息前先压缩；
   * compact-check = 压缩前清单整理轮（前端渲染成系统提示，不显示成用户气泡）；
   * continue = 压缩后的续接消息（前端渲染成系统提示，不显示成用户气泡）；
   * idle-check = 闲置预压缩：缓存即将过期时请模型判断是否预先压缩（前端渲染成分隔线）。用户自己发的没有
   */
  origin?: 'compact-request' | 'compact-presend' | 'compact-check' | 'continue' | 'idle-check';
  /**
   * 消息来源：'system' 表示宿主以用户身份代发、非用户意图（如自动 / 手动重试、重启或换账号续接、内部系统通知，不当用户输入、不作标题素材）；
   * 'peer' 表示跨机 agent 委派发来的消息（作标题素材，前端渲染跨机样式）；
   * 缺省表示真实本机用户发出的消息。与 origin 独立——origin 会绕过压缩暂存 / 重启暂存并影响前端渲染，
   * source 不改变投递流程（照常参与排队与暂存），供自动标题与前端渲染区分消息来源。
   */
  source?: 'system' | 'peer';
}

/** 执行中发送的两种排队方式 */
export type QueueMode = 'next' | 'later';

/** 已发给 CLI、还没开始执行的消息（lifecycle 处于 queued） */
export interface QueueItem {
  id: string;
  text: string;
  mode: QueueMode;
  /** 入队时间，毫秒时间戳 */
  at: number;
  /** 暂存消息均可撤回。compact 等压缩完成，restart 等服务重启，handoff 仅用于快照，交接结束后发到原会话。 */
  held?: 'compact' | 'restart' | 'handoff';
}

// ───────────── 委派任务（cosyee MCP 的 delegate 系列工具） ─────────────

/** 服务排空状态（前端展示用）。phase：draining 正在等会话与委派停到安全点；drained 已停好，等待切换重启 */
export interface DrainStateView {
  active: boolean;
  phase: 'idle' | 'draining' | 'drained';
  reason?: string;
  startedAt?: number;
  deadlineAt?: number;
}

export type DelegateJobState = 'running' | 'resuming' | 'paused' | 'done' | 'error' | 'stopped';
export type DelegateSendMode = 'steer' | 'queue';

/** 暂停的委派仍会在排空取消或重启恢复后继续，交接也需要等它。 */
export function isUnfinishedDelegate(state: DelegateJobState): boolean {
  return state === 'running' || state === 'resuming' || state === 'paused';
}

/** 一个委派任务（按委派 conversation_id 计；toolUseId 是界面上对应的那次 delegate 调用） */
export interface DelegateJobInfo {
  /** stopped 只表示宿主不再等待。此字段单列对应引擎消息的实测结果。 */
  stopEvidence?: 'pending' | 'withdrawn' | 'interrupted' | 'completed' | 'failed' | 'unknown';
  toolUseId: string;
  conversationId: string;
  description: string;
  /** run_in_background 启动（或 delegate_send 续跑）的任务：结束时后端给 CLI 注入完成通知 */
  background: boolean;
  state: DelegateJobState;
  /** 毫秒时间戳 */
  startedAt: number;
  endedAt?: number;
  /** 排队中的追加消息数 */
  pending: number;
  /** 最近一次 prompt 的输出尾部（最多约 2KB）；结束后是最终回答的尾部 */
  tail: string;
  /** state=error 时的原因 */
  error?: string;
}

/** 后台委派结束时注入给 CLI 的 user 消息（模型看到的完成通知；界面与会话标题都把它当噪音隐藏） */
export interface DelegateNotification {
  conversationId: string;
  toolUseId: string;
  status: Exclude<DelegateJobState, 'running' | 'resuming' | 'paused'>;
  description: string;
  /** 完整结果的 id，任务结束时才生成；模型凭它用 delegate_result 取全文。旧通知没有 */
  resultId?: string;
  /** 完整结果。只在服务端内部用，不写进通知；旧通知解析出来的才有内容 */
  result: string;
  /** status=error 时的简短原因 */
  error?: string;
}

/**
 * 一次委派实际用的后端 / 账号 / 模型 / 强度。服务端在委派开始、换账号、确定实际模型时各发一次
 * system 事件（subtype = DELEGATE_ROUTE_SUBTYPE，tool_use_id = delegate 调用 id），并写进过程记录。
 * 界面以它为准，不再按「子代理」设置推算：设置改了以后，已经派出的委派仍显示当时的配置。
 */
export interface DelegateRunRoute {
  /** remote = 跨机协同（委派给 tailnet 里另一台 Cosyee），此时 accountId 是机器名 */
  backend: DelegateBackendId | 'remote';
  accountId: string;
  model?: string;
  effort?: string;
  /** 配置的路线还没开始就失败、换了默认重跑（这里的 backend / accountId / model 是重跑用的） */
  fallback?: DelegateRunFallback;
}

/** 委派回退：原来的路线、没能开始的原因；to = default 改走默认路线，accountDefault 同账号改用账号默认模型，chain 换路线链里的下一个账号类型 */
export interface DelegateRunFallback {
  reason: string;
  to: 'default' | 'accountDefault' | 'chain';
  /** true = 原路线一开始就判为不可用（未登录 / 额度用完等）、没去跑，直接走了默认；否则是跑了没能开始、换默认重跑 */
  skipped?: boolean;
  from: { backend: DelegateBackendId; accountId: string; model?: string };
}

function delegateFallbackOf(v: unknown): DelegateRunFallback | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const from = o.from && typeof o.from === 'object' ? (o.from as Record<string, unknown>) : null;
  if (typeof o.reason !== 'string' || (o.to !== 'default' && o.to !== 'accountDefault' && o.to !== 'chain') || !from) return null;
  if (!isDelegateBackendId(from.backend) || typeof from.account_id !== 'string' || !from.account_id) return null;
  return {
    reason: o.reason,
    to: o.to,
    ...(o.skipped === true ? { skipped: true } : {}),
    from: { backend: from.backend, accountId: from.account_id, ...(typeof from.model === 'string' && from.model ? { model: from.model } : {}) },
  };
}

export const DELEGATE_ROUTE_SUBTYPE = 'cosyee_delegate_route';

export const DELEGATE_COMPACT_SUBTYPE = 'cosyee_delegate_compact';

export type DelegateCompactPhase = 'triggered' | 'handoff' | 'compacting' | 'compacted' | 'failed' | 'resumed';

/** 委派宿主自动压缩的过程事件（信息级，写进过程记录并推送给前端） */
export interface DelegateCompactEvent {
  type: 'system';
  subtype: typeof DELEGATE_COMPACT_SUBTYPE;
  parent_tool_use_id: string;
  phase: DelegateCompactPhase;
  /** 触发时的上下文 token（phase='triggered' 等） */
  tokens?: number;
  /** 压缩前上下文 token */
  before?: number;
  /** 压缩后上下文 token */
  after?: number;
  /** 原因或补充说明 */
  detail?: string;
  /** 交接笔记全文（phase='handoff'） */
  note?: string;
  at?: number;
}

export function delegateCompactEvent(
  toolUseId: string,
  info: {
    phase: DelegateCompactPhase;
    tokens?: number;
    before?: number;
    after?: number;
    detail?: string;
    note?: string;
    at?: number;
  },
): DelegateCompactEvent {
  return {
    type: 'system',
    subtype: DELEGATE_COMPACT_SUBTYPE,
    parent_tool_use_id: toolUseId,
    phase: info.phase,
    ...(info.tokens !== undefined ? { tokens: info.tokens } : {}),
    ...(info.before !== undefined ? { before: info.before } : {}),
    ...(info.after !== undefined ? { after: info.after } : {}),
    ...(info.detail !== undefined && info.detail !== '' ? { detail: info.detail } : {}),
    ...(info.note !== undefined && info.note !== '' ? { note: info.note } : {}),
    ...(info.at !== undefined ? { at: info.at } : {}),
  };
}

export function isDelegateCompactEvent(e: unknown): e is DelegateCompactEvent {
  if (!e || typeof e !== 'object') return false;
  const o = e as Record<string, unknown>;
  return (
    o.type === 'system' &&
    o.subtype === DELEGATE_COMPACT_SUBTYPE &&
    typeof o.parent_tool_use_id === 'string' &&
    o.parent_tool_use_id.length > 0 &&
    (o.phase === 'triggered' ||
      o.phase === 'handoff' ||
      o.phase === 'compacting' ||
      o.phase === 'compacted' ||
      o.phase === 'failed' ||
      o.phase === 'resumed')
  );
}

function fmtCompactTokens(n: number): string {
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

/** 委派宿主压缩事件 → 过程记录显示文本（一行说明；带交接笔记时附全文） */
export function formatDelegateCompactStep(e: DelegateCompactEvent): string {
  let line: string;
  switch (e.phase) {
    case 'triggered':
      line = e.tokens !== undefined ? `上下文压缩：已触发（${fmtCompactTokens(e.tokens)} tokens）` : '上下文压缩：已触发';
      break;
    case 'handoff':
      line = '上下文压缩：已生成交接笔记';
      break;
    case 'compacting':
      line = '上下文压缩：正在压缩会话…';
      break;
    case 'compacted': {
      const range =
        e.before !== undefined && e.after !== undefined
          ? `（${fmtCompactTokens(e.before)} → ${fmtCompactTokens(e.after)}）`
          : e.after !== undefined
            ? `（压缩后 ${fmtCompactTokens(e.after)}）`
            : '';
      line = `上下文压缩：已完成${range}`;
      break;
    }
    case 'failed':
      line = '上下文压缩：失败，后续交由后端原生压缩';
      break;
    case 'resumed':
      line = '上下文压缩：已带交接笔记续接任务';
      break;
  }
  if (e.detail) line += ` — ${e.detail}`;
  if (e.note) line += `\n\n${e.note}`;
  return line;
}

/** 从 system 事件 / 过程记录条目里取出委派路线；不是这种事件或字段不全返回 null */
export function delegateRouteOf(e: unknown): DelegateRunRoute | null {
  if (!e || typeof e !== 'object') return null;
  const o = e as Record<string, unknown>;
  if (o.type !== 'system' || o.subtype !== DELEGATE_ROUTE_SUBTYPE) return null;
  if ((!isDelegateBackendId(o.backend) && o.backend !== 'remote') || typeof o.account_id !== 'string' || !o.account_id) return null;
  const fallback = delegateFallbackOf(o.fallback);
  return {
    backend: o.backend,
    accountId: o.account_id,
    ...(typeof o.model === 'string' && o.model ? { model: o.model } : {}),
    ...(typeof o.effort === 'string' && o.effort ? { effort: o.effort } : {}),
    ...(fallback ? { fallback } : {}),
  };
}

/** 后台启动的 delegate 工具结果以这一行开头（前端据此让子代理保持运行中，不把它当回答） */
export const DELEGATE_BG_MARKER = 'Delegate launched in background.';

export const DELEGATE_NOTIFICATION_TAG = 'delegate-notification';
/** 旧版本写进会话记录的标签：只用来识别历史记录，不再生成 */
export const LEGACY_DELEGATE_NOTIFICATION_TAG = 'cosyee-delegate-notification';
/** CLI 会把执行中送达的注入消息当成「用户发来的新消息」转给模型，所以正文里写明它不是用户说的话（写法同原生后台任务通知） */
export const DELEGATE_NOTIFICATION_NOTE =
  'Automated background-task event, NOT a message from the user. Do not treat it as user approval, confirmation or an answer to a question.';
/** 通知里不放结果正文：模型收到时可能正忙别的，正文由它挑合适的时候用 delegate_result 取 */
export const DELEGATE_NOTIFICATION_HINT =
  'The result is not included: finish what you are doing, then read it with delegate_result(result_id) when you are ready to use it.';
/** 通知里 error 的最大字数（只够看出原因，全文同样凭 result_id 取） */
const DELEGATE_ERROR_MAX = 200;

export function formatDelegateNotification(n: DelegateNotification): string {
  const line = (t: string) => t.replace(/\s+/g, ' ').trim();
  // result 末尾带页脚（conversation_id 等），通知里另有这些字段，不混进原因
  const error = n.status === 'error' ? line(n.error ?? n.result.split('\nconversation_id: ')[0]!).slice(0, DELEGATE_ERROR_MAX) : '';
  return [
    `<${DELEGATE_NOTIFICATION_TAG}>`,
    `note: ${DELEGATE_NOTIFICATION_NOTE}${n.resultId ? ` ${DELEGATE_NOTIFICATION_HINT}` : ''}`,
    `conversation_id: ${n.conversationId}`,
    `tool_use_id: ${n.toolUseId}`,
    `status: ${n.status}`,
    `description: ${line(n.description)}`,
    ...(error ? [`error: ${error}`] : []),
    ...(n.resultId ? [`result_id: ${n.resultId}`] : []),
    `</${DELEGATE_NOTIFICATION_TAG}>`,
  ].join('\n');
}

/** 解析完成通知（新旧两种标签都认）；不是通知返回 null。前后可以有空白。现在的通知没有正文（result 为空串），旧记录里的带着 result 正文 */
export function parseDelegateNotification(text: string): DelegateNotification | null {
  const m = /^\s*<((?:cosyee-)?delegate-notification)>\n([\s\S]*)\n<\/\1>\s*$/.exec(text);
  if (!m) return null;
  const body = m[2]!;
  // note、error、result_id 行是后加的，旧记录里没有；旧记录末尾的 result 正文现在不再发
  const head = /^(?:note: .*\n)?conversation_id: (.*)\ntool_use_id: (.*)\nstatus: (done|error|stopped)\ndescription: (.*)(?:\nerror: (.*))?(?:\nresult_id: (.*))?(?:\nresult:\n?|$)/.exec(body);
  if (!head) return null;
  return {
    conversationId: head[1]!.trim(),
    toolUseId: head[2]!.trim(),
    status: head[3] as DelegateNotification['status'],
    description: head[4]!.trim(),
    ...(head[5] ? { error: head[5].trim() } : {}),
    ...(head[6] ? { resultId: head[6].trim() } : {}),
    result: body.slice(head[0].length),
  };
}

// ───────────── 视频理解 ─────────────

export type VideoPlatform = 'youtube' | 'tiktok' | 'douyin' | 'xiaohongshu' | 'bilibili' | 'generic';

/** 社交站点：视频平台 ∪ 非视频站点（X、linux.do、微信公众号），用于登录态与风控冷却 */
export type SocialPlatform = Exclude<VideoPlatform, 'generic'> | 'x' | 'linuxdo' | 'wechat-mp';

export type VideoErrorCode =
  | 'AUTH_REQUIRED' | 'SECURITY_BLOCK' | 'COOLDOWN' | 'DAILY_LIMIT' | 'PAID_CONTENT' | 'UNAVAILABLE'
  | 'UNSUPPORTED_URL' | 'TOO_LONG' | 'BROWSER_BUSY' | 'COMPONENT_MISSING' | 'NETWORK' | 'EMPTY_RESULT'
  | 'CANCELLED' | 'INTERNAL';

export interface VideoError {
  code: VideoErrorCode;
  message: string;
  hint?: string;
}

export type VideoJobStage =
  | 'queued' | 'installing' | 'waiting' | 'opening' | 'downloading' | 'frames' | 'transcribing'
  | 'done' | 'error' | 'cancelled';

export interface VideoJobView {
  id: string;
  /** 缓存键：file:<sha1> 或 <platform>:<id> */
  key: string;
  /** 用户给的来源：本地路径或规范化后的链接 */
  source: string;
  platform: VideoPlatform | 'file';
  /** 发起任务的会话（CLI 从 COSYEE_SESSION_ID 带上）；没有时为 null，显示在所有会话 */
  sessionId: string | null;
  title?: string;
  stage: VideoJobStage;
  /** stage=waiting 时剩余等待毫秒（相对 updatedAt） */
  waitMs?: number;
  /** 当前阶段进度 0–100；未知为 null */
  pct?: number | null;
  /** 阶段补充说明，如「等待平台间隔」「安装 ffmpeg」 */
  detail?: string;
  error?: VideoError;
  createdAt: number;
  updatedAt: number;
}

export interface VideoSettings {
  /** 时长上限（分钟，1–180） */
  maxMinutes: number;
  /** 每平台每日上限（1–100） */
  dailyLimit: number;
}

export const DEFAULT_VIDEO_SETTINGS: VideoSettings = { maxMinutes: 30, dailyLimit: 30 };

export interface VideoPlatformStatus {
  platform: VideoPlatform;
  /** 冷却截止时间（毫秒时间戳）；不在冷却为 null */
  cooldownUntil: number | null;
  /** 冷却原因（风控信号摘要） */
  cooldownReason?: string;
  today: number;
  limit: number;
  /** 内置浏览器里该平台是否有登录 cookie；未知为 null */
  loggedIn: boolean | null;
  /** 登录用的站点首页 */
  homeUrl: string;
}

/** 社交站点状态（含非视频站点）；视频平台附带今日用量 */
export interface SocialSiteStatus {
  platform: SocialPlatform;
  name: string;
  /** video 支持视频解析（带 today / limit）；community 为社区与资讯站点 */
  category: 'video' | 'community';
  /** cookie：靠登录 Cookie 判断；none：免登录（loggedIn 恒为 null） */
  login: 'cookie' | 'none';
  cooldownUntil: number | null;
  cooldownReason?: string;
  today?: number;
  limit?: number;
  /** login 为 none 或未检测到时为 null */
  loggedIn: boolean | null;
  homeUrl: string;
  /** 登录态检测时间（毫秒时间戳）；从未检测为 null */
  checkedAt?: number | null;
  /** 登录态来源：cdp 浏览器在线读取，file 读 Cookie 文件，cache 上次结果，none 没有结果 */
  source?: 'cdp' | 'file' | 'cache' | 'none';
}

export interface VideoStatus {
  settings: VideoSettings;
  platforms: VideoPlatformStatus[];
  /** 全部社交站点（面板「网站」列表用） */
  sites: SocialSiteStatus[];
  components: { ffmpeg: boolean; ytdlp: boolean };
  /** 视频缓存总字节数 */
  cacheBytes: number;
  jobs: VideoJobView[];
}

export type ServerMsg =
  /** 视频理解任务进度（全局广播；前端按 sessionId 过滤显示） */
  | { t: 'video.job'; job: VideoJobView }
  /** CLI stdout 的一行 JSON，原样转发（包括 stream_event、system、assistant、user、result 等） */
  | { t: 'event'; sessionId: string; e: unknown; epoch?: string; seq?: number }
  /**
   * 订阅时补发：如果该会话当前这一轮还没结束，后端把这一轮从 cosyee_user 开始缓存的全部事件一次性发来。
   * 前端加载历史时，若 replay 非空，就丢掉历史里最后一条真实用户消息及其之后的条目，再按顺序应用 replay，避免重复。
   */
  | { t: 'replay'; sessionId: string; events: unknown[]; status: RunStatus; epoch?: string; seq?: number }
  /** error 是直接展示的文本；code 是对应的引擎错误码（可选） */
  | {
      t: 'status'; sessionId: string; status: RunStatus; error?: string; code?: EngineErrorCode;
      epoch?: string; seq?: number;
    }
  /** 运行中等后台的明细：变化时广播；订阅时若在等则补发一次；null=不在等 */
  | { t: 'waiting'; sessionId: string; waiting: WaitingDetail | null; epoch?: string; seq?: number }
  /** 排队消息列表（完整快照）。变化时广播；订阅时紧跟 replay 发一次（没有排队也发空数组） */
  | {
      t: 'queue'; sessionId: string; items: QueueItem[]; compression?: CompressionProgress;
      epoch?: string; seq?: number;
    }
  /**
   * 等用户回应的请求（完整快照，按到达顺序）。变化时广播；订阅时紧跟 queue 发一次（没有也发空数组）。
   * 计划被批准时后端已把会话切到 auto（runner 的已生效配置与服务端记下的会话配置都改成 auto），
   * 前端批准时自己把输入框的 config.permissionMode 改成 auto
   */
  | { t: 'prompts'; sessionId: string; items: PendingPrompt[]; epoch?: string; seq?: number }
  /** 会话纪要（完整快照），变更时广播 */
  | { t: 'decisions'; sessionId: string; items: Decision[]; archived?: number; epoch?: string; seq?: number }
  /** 意图确认卡 / 计划卡倒计时设置变更（全局广播） */
  | { t: 'promptCountdown'; value: PromptCountdownSettings }
  /** 会话权限模式由服务端主动变更（如模型调用 EnterPlanMode 经用户确认后切到 plan）：前端同步输入框与会话缓存 */
  | { t: 'mode'; sessionId: string; permissionMode: PermissionMode; epoch?: string; seq?: number }
  /** 会话的模型 / 强度由服务端改了（换账号后原模型在新账号不可用，已对齐到新账号的模型）：前端以它为准更新输入框与会话缓存 */
  | {
      t: 'session.config'; sessionId: string; config: SessionConfig; account?: string;
      epoch?: string; seq?: number;
    }
  /** 标签页 AI 搜索创建会话后，请网页切换到该会话。 */
  | { t: 'session.focus'; sessionId: string; cwd?: string; epoch?: string; seq?: number }
  /** 本会话的委派任务（完整快照）。变化时广播；订阅时紧跟 prompts 发一次（没有也发空数组）。只在内存里，服务端重启后为空 */
  | { t: 'delegates'; sessionId: string; jobs: DelegateJobInfo[]; epoch?: string; seq?: number }
  /** 本会话的浏览器卡片（完整快照）。变化时广播；订阅时紧跟 delegates 发一次（没有也发空数组）。落盘，重启后仍在 */
  | { t: 'browser_cards'; sessionId: string; cards: BrowserCard[]; epoch?: string; seq?: number }
  | { t: 'vault_cards'; sessionId: string; cards: VaultCard[]; epoch?: string; seq?: number }
  /** queue.cancel 的结果。ok=true 时 text 为被撤回消息的原文，前端填回输入框；ok=false 表示已开始执行或不存在 */
  | {
      t: 'queue.cancelled'; sessionId: string; id: string; ok: boolean; text?: string;
      epoch?: string; seq?: number;
    }
  /**
   * 引擎确定没有接收这条消息，只发给发送它的连接，不带原文。投递不确定、断线和执行失败都不发，只有通用 error。
   * retryNew=true 表示会话还没真正开始，下次发送仍按新会话处理。
   */
  | { t: 'send.rejected'; sessionId: string; id: string; retryNew?: boolean }
  /** rewind 的结果。ok=true 时 prefillText 为被回退消息的原文；失败时 error 为原因 */
  | {
      t: 'rewind.result'; sessionId: string; reqId: string; targetId: string; ok: boolean;
      prefillText?: string; error?: string; epoch?: string; seq?: number;
    }
  /** prompt.reply 的结果。ok=false 且 reason='stale' 表示请求已不存在（服务重启、被取消或已回应） */
  | {
      t: 'prompt.reply.result'; sessionId: string; id: string; reqId?: string; ok: true;
      epoch?: string; seq?: number;
    }
  | {
      t: 'prompt.reply.result'; sessionId: string; id: string; reqId?: string; ok: false;
      reason: 'stale'; epoch?: string; seq?: number;
    }
  /** 会话列表需要刷新（新会话、状态点变化、改名） */
  | { t: 'sessions.changed'; cwd: string }
  /** 置顶 / 已删除集合变化（手动置顶、删除、恢复、自动置顶到期）：前端重取置顶、已删除与当前工作空间的会话列表 */
  | { t: 'sidebar.changed' }
  /** 服务排空状态（编译重启前）：active 时前端显示「即将重启」横幅；连接建立时补发一次当前状态 */
  | { t: 'drain.state'; state: DrainStateView }
  /** 账号变了。reload = true：前端整页刷新（已不再发出，保留兼容）；false：只重取账号列表 / 会话列表 / 额度 */
  | { t: 'account.changed'; reload: boolean }
  | AccountDeltaMessage
  | { t: 'accounts.login'; event: import('./manage.ts').LoginFlowEvent }
  /** Antigravity 账号列表 / 当前账号 / 登录状态变了：前端重取列表，并丢掉缓存的委派模型列表 */
  | { t: 'agy.changed' }
  | { t: 'codex.changed' }
  | { t: 'codebuddy.changed' }
  /** DeepSeek Harness 账号列表 / 当前账号 / 登录状态 / 余额变了 */
  | { t: 'dsh.changed' }
  /** Pi 账号列表 / 当前账号 / 登录状态 / 组件变了：前端重取列表，并丢掉缓存的委派模型列表 */
  | { t: 'pi.changed' }
  /** Kiro CLI 组件装上 / 卸载 / 升级，或 Kiro 账号的子代理可用性变了 */
  | { t: 'kirocli.changed' }
  /** 委派账号选项增量；未带补丁时仍重新 GET /api/subagents 获取配置和可用性。 */
  | { t: 'subagents.changed'; accountPatch?: SubagentAccountPatch }
  /** 选中翻译的设置或待命进程状态变了（见 TranslateState） */
  | { t: 'translate.state'; state: TranslateState }
  /** 2FA 条目 / 分组 / 标签 / 同步状态变化：前端重新 GET /api/2fa/data */
  | { t: '2fa.changed' }
  /** 通用加密存储 vault 数据或同步状态变化 */
  | VaultChangedEvent
  | VaultLockEvent
  | { t: 'context'; sessionId: string; usage: ContextUsage; epoch?: string; seq?: number }
  /** 会话实际生效的设置（来自 control_request get_settings 的 applied）。ultracodeAvailable 为 true 时前端才显示 Ultracode 开关 */
  | { t: 'settings'; sessionId: string; applied: AppliedSettings; epoch?: string; seq?: number }
  /** 会话的停止记录（见 StopInfo）。变化时广播；订阅时紧跟 status 发一次（没有记录发 null） */
  | { t: 'stop'; sessionId: string; info: StopInfo | null; epoch?: string; seq?: number }
  /** 交接进度，订阅时补发当前快照。 */
  | { t: 'handoff'; sessionId: string; info: HandoffProgress | null }
  /** 会话级账号切换状态（推给订阅该会话的连接） */
  | {
      t: 'account-switch';
      sessionId: string;
      state: 'waiting' | 'done' | 'failed' | 'cancelled';
      from?: string | null;
      to?: string;
      phase?: string;
      error?: string;
      forced?: boolean;
      epoch?: string;
      seq?: number;
    }
  /** 自我优化：有对象达到阈值 / 出现严重问题（新出现时推送一次），或问题清单变化（trigger 为空，前端静默刷新） */
  | { t: 'evolve'; summary: EvolveSummary }
  /** 文件传输记录有变化；received 是刚收到的文件（用于弹出提示） */
  | { t: 'transfer.changed'; received?: TransferRecord }
  /** 邮件后台同步完成（面板打开时据此从缓存刷新列表）；added = 新到邮件数 */
  | { t: 'mail.synced'; accountId: string; added: number }
  /** 新的重要邮件通知（弹出浮窗） */
  | { t: 'mail.notify'; notice: MailNotice }
  | { t: 'mail.notify'; count: number }
  /** 通知列表变化（已读 / 过期清理），前端静默刷新 */
  | { t: 'mail.notices' }
  /** 定期邮件整理已生成 */
  | { t: 'mail.digest'; digest: MailDigestEvent }
  /** 内置浏览器登录态掉线提醒（同一次掉线只推一次） */
  | { t: 'browser.login'; item: KeepLoginItem }
  /** accountRevision 仅在每次连接的首帧提示账号版本，旧客户端可忽略；普通状态广播不带。 */
  | { t: 'proxy.state'; readiness: import('./proxy.ts').ProxyReadiness; accountRevision?: number }
  /** 代理泄露监控提醒，count 为本次新增事件数。 */
  | { t: 'proxy.leaks'; count: number }
  /** 内置浏览器登录态保持条目或检查结果变化，前端静默刷新 */
  | { t: 'browser.login.changed' }
  /** 调度器任务集合或运行状态变化，前端静默刷新 */
  | { t: 'schedule.changed' }
  /** 定时任务通知（应用内横幅 / 系统通知） */
  | {
      t: 'schedule.notify';
      taskId: string;
      title: string;
      body: string;
      level: 'info' | 'ok' | 'warn' | 'error';
      channels: ('app' | 'system')[];
    }
  /** 网络拓扑整份视图推送（配置、状态、进度变化都推整份） */
  | { t: 'engine.topology'; view: TopologyView }
  | { t: 'error'; message: string }
  | { t: 'error'; message: string; sessionId: string; epoch?: string; seq?: number };

// ───────────── Tailscale 官方 API v2（OAuth 凭据管理） ─────────────

/** GET/PUT /api/tailnet/cred 返回的脱敏凭据状态（永不包含 clientSecret） */
export interface TailnetCredInfo {
  configured: boolean;
  /** clientId 前缀提示（未配置时为空字符串） */
  clientIdHint: string;
  /** 创建 auth key 时默认附带的 ACL tags（默认 ['tag:cosyee']） */
  tags: string[];
}

/** PUT /api/tailnet/cred 请求体 */
export interface TailnetCredInput {
  clientId: string;
  clientSecret: string;
  /** 可选，默认 ['tag:cosyee'] */
  tags?: string[];
}

/** GET /api/tailnet/devices 合并后的设备项（官方 API + 本地 tailscale status） */
export interface TailnetDevice {
  /** 官方 API 设备 ID（删设备 / 改名 / key 过期用）；未配置凭据退回本地时为 nodeId */
  id: string;
  /** tailscaled 的稳定节点 ID */
  nodeId: string;
  /** 短名（MagicDNS 第一段或 hostname） */
  name: string;
  /** 完整 MagicDNS 名（不含尾点） */
  dnsName: string;
  hostName: string;
  addresses: string[];
  os: string;
  self: boolean;
  online: boolean;
  lastSeen: string | null;
  clientVersion: string;
  /** 是否有可用客户端更新；未配置凭据退回本地时为 null */
  updateAvailable: boolean | null;
  keyExpiry: string | null;
  /** 是否关闭 key 过期；未配置凭据退回本地时为 null */
  keyExpiryDisabled: boolean | null;
  expired: boolean;
  tags: string[];
  /** 装了 Cosyee 客户端（7879 可达）时的远程状态 */
  cosyee: TailnetRemoteStatus | null;
}

/** GET /api/tailnet/devices 返回 */
export interface TailnetDeviceList {
  /** true = 已配置 OAuth 凭据并合并官方设备列表；false = 未配置凭据，退回本地 tailscale status */
  managed: boolean;
  tailnet: string;
  devices: TailnetDevice[];
  /** 读取本地 status 失败时的提示 */
  error?: string;
}

/** POST /api/tailnet/devices/prune?days=N 返回 */
export interface TailnetPruneResult {
  days: number;
  deleted: Array<{ id: string; name: string }>;
  failed: Array<{ id: string; name: string; error: string }>;
}

/** POST /api/tailnet/auth-keys 请求体 */
export interface TailnetAuthKeyInput {
  reusable?: boolean;
  ephemeral?: boolean;
  preauthorized?: boolean;
  expirySeconds?: number;
  tags?: string[];
  description?: string;
}

/** POST /api/tailnet/auth-keys 返回 */
export interface TailnetAuthKey {
  id: string;
  key: string;
  created: string | null;
  expires: string | null;
  tags: string[];
  reusable: boolean;
  ephemeral: boolean;
  preauthorized: boolean;
  /** 加入 tailnet 的命令（tailscale up --auth-key=...） */
  command: string;
}

// ───────────── 设计规范（design/）：规范与设计方案读写、切换、校验与巡检 ─────────────

/** design/ui-spec.json 原样对象 */
export type DesignSpec = Record<string, unknown>;

/** design/designs/<id>.json 原样对象（保证含 id） */
export interface DesignData {
  id: string;
  name?: string;
  desc?: string;
  palette?: Record<string, Record<string, string>>;
  scales?: Record<string, Record<string, string>>;
  recipes?: Record<string, unknown>;
  passthrough?: Record<string, Record<string, string>>;
  [key: string]: unknown;
}

/** GET /api/design?session=&cwd= 返回 */
export interface DesignOverview {
  root: string;
  exists: boolean;
  activeId: string | null;
  spec: DesignSpec | null;
  designs: DesignData[];
  tokensOut?: string;
}

/** spec validate 单条对比度不达标项 */
export interface DesignContrastFail {
  fg: string;
  bg: string;
  mode: string;
  ratio: number;
  min: number;
}

/** spec validate 单个设计的校验结果 */
export interface DesignValidationItem {
  id: string;
  file: string;
  ok: boolean;
  errors: string[];
  warnings: string[];
  contrastFails: DesignContrastFail[];
}

/** spec validate 完整输出 */
export interface DesignValidateResult {
  ok: boolean;
  spec: string;
  active: string | null;
  errors: string[];
  designs: DesignValidationItem[];
}

/** PUT /api/design/:id 返回 */
export interface DesignPutResult {
  design: DesignData;
  validation: DesignValidationItem;
}

/** spec gen 产出的单个文件记录 */
export interface DesignGenFile {
  path: string;
  changed: boolean;
}

/** POST /api/design/apply 返回 */
export interface DesignApplyResult {
  activeId: string;
  prevId: string | null;
  files: DesignGenFile[];
  warnings?: string[];
}

/** spec lint 单条违规记录 */
export interface DesignLintIssue {
  file: string;
  line: number;
  rule: string;
  msg: string;
  fix: string;
}

/** spec lint --baseline 新增违规项 */
export interface DesignLintBaselineIncrease {
  rule: string;
  file: string;
  base: number;
  now: number;
}

/** spec lint --baseline 对比结果 */
export interface DesignLintBaseline {
  file: string;
  ok: boolean;
  increased: DesignLintBaselineIncrease[];
  decreased: number;
}

/** spec lint --baseline 输出（designApi 从 design/baseline.json 求和补上 baselineTotal） */
export interface DesignLintResult {
  total: number;
  files: number;
  byRule: Record<string, number>;
  byFile: Record<string, number>;
  issues: DesignLintIssue[];
  truncated?: number;
  baseline?: DesignLintBaseline;
  baselineTotal: number;
}

/** POST /api/design/check 返回 */
export interface DesignCheckResult {
  validate: DesignValidateResult;
  lint: DesignLintResult;
}

export interface CompressionProgress {
  origin: 'manual' | 'request' | 'threshold' | 'idle' | 'presend' | 'native' | 'quota';
  phase: 'waiting' | 'check' | 'compact' | 'restore' | 'inject' | 'done' | 'failed';
  /** 第几次尝试压缩，从 1 起 */
  attempt?: number;
  startedAt: number;
  before?: number;
  after?: number;
  error?: string;
}
