/**
 * 通用 Engine 契约：纯数据、可序列化，本机、虚拟机、其他机器用同一份。
 *
 * - 上层（主会话、委派、自动化、一问一答）只认这里的类型，不得按引擎类型写业务分支。
 * - 只增不改：第 1 步并行开发开始后（版本 1 冻结），字段只能新增可选项；冻结前由主代理定稿，可调整。
 *   未知的能力、事件种类、错误码一律忽略或按通用方式处理；快照缺少的字段按 createEngineSessionState 的默认值补齐。
 * - 数值缺失写 null，不写 0；估算值要标明。
 */
import type { AskQuestion, ContextUsage, PermissionMode, RunStatus, SkillMode } from '../protocol.ts';
import type { ContextWindowSource } from '../usage.ts';
import type { SetupNeed } from './setup.ts';

export const ENGINE_CONTRACT_VERSION = 1;

/** 不透明字符串：只能比较相等和查表，禁止解析、禁止按值分支 */
export type EngineType = string;

/** 账号属于它登录的机器；machine 是真实机器名，跨机传递时不改写 */
export interface AccountRef {
  machine: string;
  type: EngineType;
  accountId: string;
}

// ───────────────────────── 错误 ─────────────────────────

export type EngineErrorCode =
  | 'AUTH_REQUIRED'
  | 'QUOTA_EXCEEDED'
  /** 短时限流，额度没用完 */
  | 'RATE_LIMITED'
  | 'MODEL_UNAVAILABLE'
  /** CLI 没装、版本不符、启动失败 */
  | 'ENGINE_UNAVAILABLE'
  | 'VM_CLI_REQUIRED'
  /** 绑定了 Namespace 但没有节点或出口故障；绝不改走直连 */
  | 'EGRESS_BLOCKED'
  | 'UNSUPPORTED'
  /** 指定的账号 ID 在该引擎下不存在（从未有过或已删除）；不换号 */
  | 'ACCOUNT_NOT_FOUND'
  /** 账号存在但停用、未登录、目录丢失或被闸门占用；指定账号不可用时报错，不换号 */
  | 'ACCOUNT_UNAVAILABLE'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_CLOSED'
  | 'INVALID_ARGUMENT'
  /** 版本号过期、同一原生会话已有写入者等 */
  | 'CONFLICT'
  | 'TIMEOUT'
  | 'CANCELLED'
  /** 与虚拟机或其他机器的链路断开，结果未知；可凭 messageId 安全重发 */
  | 'TRANSPORT_LOST'
  | 'INTERNAL'
  | (string & {});

export interface EngineError {
  code: EngineErrorCode;
  /** 直接给用户看的中文说明，不含令牌、密钥、邮箱 */
  message: string;
  retryable: boolean;
  /** 毫秒时间戳：额度重置或限流解除时间 */
  retryAt?: number;
  detail?: Record<string, unknown>;
}

// ───────────────────────── 能力 ─────────────────────────

/**
 * 每个引擎都必须声明；当前不支持或版本受限时可用 CapabilityDecl.disabledReason 声明，
 * 接口测试按不支持跳过依赖用例；缺声明才是失败。
 */
export const REQUIRED_CAPS = [
  'session',
  'queue',
  'tools',
  'skills',
  'mcp',
  'system-prompt',
  'models',
  'accounts',
  'usage',
] as const;

/** 可选能力：没声明时界面不显示，调用返回 UNSUPPORTED */
export const OPTIONAL_CAPS = [
  /** send 的 steer 模式：插入当前回合 */
  'steer',
  'rewind',
  'fork',
  'compact',
  'images',
  /** 原生或经 Cosyee 工具提问 */
  'ask',
  'plan',
  'effort',
  'quota',
  'login',
  /** 原生子代理过程可读 */
  'subagents',
  /** 原生后台任务可观察、可停止 */
  'background',
] as const;

export type RequiredCap = (typeof REQUIRED_CAPS)[number];
export type OptionalCap = (typeof OPTIONAL_CAPS)[number];
export type CapabilityId = RequiredCap | OptionalCap | (string & {});

export interface CapabilityDecl {
  id: CapabilityId;
  version: number;
  /** 引擎支持但当前不可用的原因（如 CLI 版本过低）；有值时按不支持处理并显示原因 */
  disabledReason?: string;
}

/** 可选能力的操作：invoke(能力, 操作, in) → out。新能力用声明合并追加，不改已有项 */
export interface CapabilityOps {
  rewind: { apply: { in: { messageId: string; interrupt?: boolean }; out: { prefill?: EngineContent[] } } };
  /** track：宿主还要给子会话建展示历史和绑定，先记下来，断电后可补 */
  fork: { create: { in: { messageId?: string; title?: string; track?: boolean }; out: { sessionId: string } } };
  /** 立即返回受理结果，过程看 compaction 事件 */
  compact: { start: { in: { focus?: string }; out: Record<string, never> } };
  plan: { set: { in: { on: boolean }; out: Record<string, never> } };
  subagents: { history: { in: { toolUseId: string; query?: HistoryQuery }; out: HistoryPage } };
  background: { stop: { in: { taskId: string }; out: { ok: boolean } } };
}

export interface EngineDescriptor {
  type: EngineType;
  label: string;
  /** 图标资源名；前端查不到时用通用图标 */
  icon: string;
  machine: string;
  contractVersion: number;
  available: boolean;
  /** 不可用原因，直接给用户看 */
  reason?: string;
  cliVersion?: string;
  capabilities: CapabilityDecl[];
}

// ───────────────────────── 账号、模型、额度 ─────────────────────────

/** 不含凭据和目录 */
export interface EngineAccountInfo {
  ref: AccountRef;
  label: string;
  /** 同一引擎内的账号分组（如订阅、API）；上层只用来分组显示和匹配默认规则 */
  group?: string;
  /** 分组显示名；缺省时显示 group */
  groupLabel?: string;
  /** 图标资源名，与 BrandIcon 的 BrandKind 对齐 */
  icon?: string;
  /** 锁定原因（直接给用户看）；有值时不能修改绑定或出口 */
  locked?: string;
  state: 'ready' | 'auth-required' | 'disabled' | 'unknown';
  isDefault: boolean;
  plan?: string;
  /** 相同表示共用一份登录态（如 Claude 的 Kiro 账号与同一个 Kiro CLI 账号）：出口必须一致，绑定时一起移动 */
  loginId?: string;
}

export interface EngineModel {
  id: string;
  label: string;
  /** 可选思考强度；空数组表示不支持 */
  efforts: string[];
  defaultEffort?: string;
  /** 档位展示说明：effort 值 -> 文案 */
  effortDescriptions?: Record<string, string>;
  /** 明确不支持的档位 */
  unsupportedEfforts?: string[];
  contextWindow?: number | null;
  images?: boolean;
  isDefault?: boolean;
  /** 额外倍率等展示信息 */
  note?: string;
}

export interface QuotaWindow {
  id: string;
  rejected?: boolean;
  label: string;
  usedPercent: number | null;
  resetsAt?: number;
  /** 绝对量，如剩余 credits、余额 */
  remaining?: UsageAmount;
}

export interface QuotaInfo {
  account: AccountRef;
  windows: QuotaWindow[];
  asOf: number;
}

export interface UsageAmount {
  unit: 'token' | 'credit' | 'usd' | 'cny' | (string & {});
  value: number;
  estimated?: boolean;
}

// ───────────────────────── 工具、Skill、MCP ─────────────────────────

export type ToolCategory =
  | 'ask'
  | 'plan'
  | 'shell'
  | 'edit'
  | 'read'
  | 'web'
  | 'agent'
  | 'task'
  | 'other'
  | (string & {});

export interface EngineToolInfo {
  /** 策略里引用的稳定 id；MCP 工具为 mcp__服务名__工具名 */
  id: string;
  name: string;
  source: 'builtin' | 'mcp' | 'cosyee';
  category: ToolCategory;
  server?: string;
  description?: string;
  /** 策略允许 */
  enabled: boolean;
  /** 模型当前是否真的看得到；null 表示会话没启动、无从确认 */
  visible: boolean | null;
  /** 不能禁用，附原因 */
  locked?: string;
}

/**
 * 三者同时给出时：先按 only 圈定，再按 unattended 移除 ask/plan（不受 locked 豁免），
 * 最后由 disable 和 disableCategories 过滤（锁定工具保留）。
 * unattended 由解析器写入最终策略；驱动不得只凭三个名单推断无人值守。
 */
export interface ToolPolicy {
  only?: string[];
  disable?: string[];
  disableCategories?: ToolCategory[];
  /** 无人值守：移除 ask/plan，且不受 locked 豁免；由解析器写入最终策略 */
  unattended?: true;
}

export interface EngineSkillInfo {
  id: string;
  name: string;
  description?: string;
  source: 'cosyee' | 'user' | 'project' | 'plugin';
  mode: SkillMode;
}

export type McpServerSpec =
  | { name: string; transport: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }
  | { name: string; transport: 'http' | 'sse'; url: string; headers?: Record<string, string> };

export interface EngineMcpInfo {
  name: string;
  source: 'cosyee' | 'user' | 'project' | 'session';
  state: 'connected' | 'connecting' | 'failed' | 'disabled' | 'needs-auth' | 'unknown';
  error?: string;
  toolIds: string[];
}

/** 委派工具调优覆盖（只对非纯文本委派会话生效，由各适配器在安全底线内解释） */
export interface DelegateTuningPolicy {
  deny?: string[];
  allow?: string[];
}

/** 引擎有默认值，会话可覆盖；没写的项沿用默认 */
export interface ResourcePolicy {
  tools?: ToolPolicy;
  skills?: Record<string, SkillMode>;
  mcp?: { add?: McpServerSpec[]; remove?: string[] };
  /** 本次任务为只读；宿主尽力拦写入，不保证拦住 */
  readOnly?: boolean;
  /** 委派工具调优覆盖；仅 kind === 'delegate' 且非 ephemeral 时透传给驱动 */
  tuning?: DelegateTuningPolicy;
}

// ───────────────────────── 打开会话与发消息 ─────────────────────────

export type SessionKind = 'chat' | 'delegate' | 'automation' | 'oneshot' | (string & {});

export interface OpenSession {
  /** 上层可指定稳定 id（UUID）；同 id 已存在时报 CONFLICT */
  sessionId?: string;
  /** 不传则按该引擎的默认规则选，实际账号见返回的 info */
  account?: AccountRef;
  cwd: string;
  model?: string;
  effort?: string;
  /** 追加在引擎自带提示词之后；续接、重启进程时都要重新生效 */
  systemPrompt?: string;
  resources?: ResourcePolicy;
  kind?: SessionKind;
  parent?: { sessionId?: string; toolUseId?: string; taskId?: string };
  title?: string;
  /** 无人答复（委派、自动化）：提问类和计划类工具必须从模型工具表里去掉 */
  unattended?: boolean;
  /** 一问一答：不进列表、不留历史，默认关掉全部工具、Skill 和 MCP */
  ephemeral?: boolean;
}

export type EngineContent =
  | { type: 'text'; text: string }
  /** path 是会话所在机器的宿主路径；data 为 base64 */
  | { type: 'image'; path?: string; data?: string; mediaType?: string }
  | { type: 'file'; path: string };

/**
 * queue：空闲就开始，否则排到下一回合（默认）
 * steer：插入当前回合（可选能力；空闲时等同 queue）
 * now：中断当前回合后立刻执行
 */
export type SendMode = 'queue' | 'steer' | 'now';

export interface EngineMessage {
  /** 调用方生成。重发同一个 id 不会重复执行，返回 duplicate */
  messageId: string;
  content: EngineContent[];
  mode?: SendMode;
  /** 默认 user；system 是宿主注入，peer 来自其他会话 */
  source?: 'user' | 'system' | 'peer';
  /** 原样写进用户消息帧和历史（回复引用、来源机器、续跑原因等），引擎不解释 */
  meta?: Record<string, unknown>;
}

export interface SendResult {
  state: 'started' | 'queued' | 'steered' | 'duplicate';
  turnId?: string;
}

// ───────────────────────── 配置 ─────────────────────────

export interface ConfigureSession {
  model?: string;
  /** null 表示恢复该模型的默认强度 */
  effort?: string | null;
  /** 权限模式；类型同 EngineSettings.permissionMode */
  permissionMode?: EngineSettings['permissionMode'];
  /** 与旧 SessionConfig.ultracode 一致 */
  ultracode?: boolean;
  /** 换账号：先停旧进程、迁移原生历史、验证目标能打开，再提交；失败保持原账号 */
  account?: AccountRef;
  resources?: ResourcePolicy;
  systemPrompt?: string;
  title?: string;
}

export type ConfigField = 'model' | 'effort' | 'ultracode' | 'account' | 'tools' | 'skills' | 'mcp' | 'systemPrompt' | 'title';

export interface ConfigFieldResult {
  /** 什么时候对模型生效；next-start 时运行时会在空闲后自动重启进程 */
  effective: 'now' | 'next-turn' | 'next-start';
  /** 工具、Skill、MCP：还没从模型工具表移除时，是否已拦截执行 */
  enforced?: boolean;
  /** 引擎实际采用的值（如强度被就近调整） */
  actual?: string;
  error?: EngineError;
}

export interface ConfigureResult {
  revision: number;
  fields: Partial<Record<ConfigField, ConfigFieldResult>>;
}

// ───────────────────────── 会话信息与状态 ─────────────────────────

/** 只读：出口由拓扑页决定，会话不保存、不能改 */
export interface EgressInfo {
  mode: 'direct' | 'proxy';
  /** 直连时在哪里运行；没有值是本机。走节点的一定在虚拟机 */
  placement?: 'host' | 'vm';
  /** Namespace 名称 */
  label?: string;
  /** idle：网关还没启动，启动并核验通过后才放行 */
  state: 'idle' | 'applying' | 'ok' | 'blocked' | 'fault';
  /** 阻断或故障原因，直接给用户看 */
  reason?: string;
  /** 阻断时缺什么，不填按 network */
  need?: Extract<SetupNeed, 'engine' | 'network' | 'vm'>;
}

export interface EngineSessionInfo {
  sessionId: string;
  account: AccountRef;
  cwd: string;
  kind: SessionKind;
  parent?: OpenSession['parent'];
  title?: string;
  status: RunStatus;
  model: string;
  effort?: string;
  createdAt: number;
  lastActiveAt: number;
  /** 进程不在时能否接着聊；不能时给原因 */
  resumable: boolean;
  resumeBlockedReason?: string;
  epoch: string;
  lastSeq: number;
  egress: EgressInfo;
  /** 会话显式配置的资源策略；{} 表示显式沿用引擎默认，缺省表示旧会话或未知 */
  resources?: ResourcePolicy;
  /** 在虚拟机里运行时的路径对应；事件里的路径不改写，打开文件时按它换回宿主路径 */
  paths?: { guest: string; host: string }[];
}

export interface EngineQueueItem {
  messageId: string;
  content: EngineContent[];
  mode: SendMode;
  at: number;
  source?: EngineMessage['source'];
  meta?: Record<string, unknown>;
  /** 暂扣的兼容投影；信箱将叠加原因保存在 meta.holdReasons。 */
  heldReason?: 'compact' | 'restart';
  /** 持久化原件状态；投递在途和结果未明由信箱根据回执判定。 */
  state?: 'pending' | 'started' | 'held';
}

/** 引擎只产生这两种请求；确认意图、保险箱、浏览器接管等卡片归上层 */
export type EngineRequest =
  | {
      kind: 'question';
      requestId: string;
      toolUseId?: string;
      questions: AskQuestion[];
      at: number;
      /** 提问的进程已退出：答复会作为新消息续接 */
      stale?: boolean;
    }
  | {
      kind: 'plan';
      requestId: string;
      toolUseId?: string;
      plan: string;
      planFilePath?: string;
      at: number;
      stale?: boolean;
    };

export type EngineReply =
  /** 键是问题原文，值是选项文字或自由输入，多选用 ", " 连接 */
  | { kind: 'answer'; answers: Record<string, string> }
  | { kind: 'skip'; message?: string }
  | { kind: 'approve' }
  | { kind: 'revise'; feedback: string };

export interface ReplyResult {
  ok: boolean;
  /** stale：已被别人答复或已取消 */
  reason?: 'stale' | 'invalid' | (string & {});
}

export interface EngineBackgroundTask {
  taskId: string;
  toolUseId?: string;
  kind?: string;
  description?: string;
  state: 'running' | 'done' | 'failed' | 'stopped';
  /** 当前回合在等它的结果 */
  awaited?: boolean;
  /** 后台命令的原始命令行 */
  command?: string;
  /** 输出文件的绝对路径；引擎没有提供时不填 */
  outputPath?: string;
  startedAt?: number;
  endedAt?: number;
}

export interface EngineContextUsage {
  usedTokens: number | null;
  windowTokens: number | null;
  percent: number | null;
  estimated: boolean;
  asOf: number;
  /** 引擎自身的自动压缩线（已用 token 数）；引擎没有上报或不会自动压缩时不填 */
  compactAt?: number | null;
  /** 引擎能给出明细时附上现有上下文面板的数据 */
  detail?: ContextUsage;
  /** 窗口大小来源；仅按模型名推断时不触发宿主自动压缩和提醒 */
  windowSource?: ContextWindowSource;
}

/** 实际生效值 */
export interface EngineSettings {
  ultracode?: boolean;
  ultracodeAvailable?: boolean;
  model?: string;
  effort?: string | null;
  permissionMode?: PermissionMode;
  /** 已对模型生效的 configure 版本 */
  revision?: number;
}

export interface EngineTurn {
  turnId: string;
  /** 触发本回合的消息；引擎自己续的回合为空 */
  messageIds: string[];
  /** 已确认消费的插话，属于本轮但不能作为回退或分叉起点。 */
  consumedSteerIds?: string[];
  startedBy: 'message' | 'engine';
  startedAt: number;
}

export interface EngineTurnEnd {
  outcome: 'ok' | 'interrupted' | 'error';
  error?: EngineError;
  /** 本回合最后一段正文；有部分结果时即使失败也给 */
  text?: string;
  /** 引擎原始的停止原因，仅供诊断 */
  rawReason?: string;
  compacted?: boolean;
}

/** applyEngineEvent 折叠出来的会话状态；上层和前端各持一份镜像，同步读 */
export interface EngineSessionState {
  status: RunStatus;
  error?: EngineError;
  turn: EngineTurn | null;
  lastTurn: (EngineTurn & EngineTurnEnd & { endedAt: number }) | null;
  phase: string | null;
  phaseToolUseId?: string;
  queue: EngineQueueItem[];
  requests: EngineRequest[];
  background: EngineBackgroundTask[];
  settings: EngineSettings;
  context: EngineContextUsage | null;
  compaction: EngineCompaction | null;
  egress: EgressInfo;
  /**
   * 当前回合的用量，按 requestId 覆盖；没有当前回合时是刚结束那一回合的。
   * turn.start 时清空。没有进行中的回合时，turnId 等于 lastTurn 的迟到 usage 并入这里；
   * 有进行中的回合时，只收本回合的 usage，其他回合的迟到修正不进镜像，只进历史。不带 turnId 的 usage 视为当前（或刚结束）回合。
   */
  usage: EngineUsage[];
}

export interface EngineCompaction {
  phase: 'running' | 'done' | 'failed';
  trigger: 'manual' | 'auto';
  /** 压缩来源；对齐旧 CompressionProgress.origin */
  origin?: 'manual' | 'request' | 'threshold' | 'idle' | 'presend' | 'native' | 'quota';
  /** 开始时间（毫秒时间戳）；对齐旧 CompressionProgress.startedAt */
  startedAt?: number;
  /** 细阶段，只在 phase === 'running' 时有意义；对齐旧 CompressionProgress.phase 中更细的阶段 */
  stage?: 'waiting' | 'check' | 'compact' | 'restore' | 'inject';
  /** 第几次尝试压缩，从 1 开始 */
  attempt?: number;
  beforeTokens?: number | null;
  afterTokens?: number | null;
  error?: EngineError;
}

// ───────────────────────── 事件 ─────────────────────────

/** 一次模型请求的用量；同一个 requestId 后到的覆盖先到的 */
export interface EngineUsage {
  requestId: string;
  /** 所属回合；驱动知道时必须填，跨回合迟到的用量修正靠它归属。不填视为当前（或刚结束）回合（2026-12-17 增补） */
  turnId?: string;
  at: number;
  model?: string;
  scope: 'main' | 'subagent' | 'compaction';
  toolUseId?: string;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  /** 1 小时缓存写入量，计价要用 */
  cacheWrite1h?: number | null;
  reasoning?: number | null;
  /** credits、美元等引擎自报的量 */
  amounts?: UsageAmount[];
  estimated?: boolean;
  /**
   * 该请求的最终用量。后到的 true 可以下修之前的值；true 之后的 false 会被忽略。
   * false 是流式途中的中间值；不填按精确值处理（2026-12-22 增补）
   */
  final?: boolean;
}

export interface EngineSnapshot {
  state: EngineSessionState;
  /** 当前回合到快照为止的 message 帧；更早的用 history() 读 */
  turnMessages: unknown[];
  /** 当前回合过长、只保留了尾部 */
  truncated?: boolean;
  /** 与快照对应的历史版本，用来判断要不要重拉 */
  historyVersion?: string;
}

export interface EngineEventMap {
  /**
   * 游标缺失或失效时的第一条。它不占新序号：seq 等于快照包含的最后一条普通事件的 seq
   * （空会话为 0），之后只投递更大的 seq。
   */
  snapshot: EngineSnapshot;
  /** 现有渲染帧，原样携带（cosyee_user、stream_event、assistant、user、system、result…） */
  message: unknown;
  status: { status: RunStatus; error?: EngineError };
  phase: { phase: string | null; toolUseId?: string };
  /** 全量列表 */
  queue: { items: EngineQueueItem[] };
  request: EngineRequest;
  'request.closed': {
    requestId: string;
    reason: 'answered' | 'cancelled' | 'interrupted' | 'closed' | (string & {});
  };
  usage: EngineUsage;
  context: EngineContextUsage;
  settings: EngineSettings;
  /** 全量列表 */
  background: { tasks: EngineBackgroundTask[] };
  compaction: EngineCompaction;
  /** 不影响结果的提醒，如强度被调整、某个 MCP 没连上 */
  notice: { level: 'info' | 'warn'; code?: string; message: string };
  egress: EgressInfo;
  'turn.start': EngineTurn;
  /** 每回合恰好一次，在引擎真正收尾时发 */
  'turn.end': EngineTurnEnd;
  /** 运行实例结束；resumable 为真时会话仍可接着聊 */
  closed: { reason: 'closed' | 'idle' | 'crashed' | 'egress' | (string & {}); resumable: boolean; error?: EngineError };
}

export type EngineEventKind = keyof EngineEventMap;

export interface EngineEventBase {
  v: 1;
  sessionId: string;
  /** 事件流的连续性编号；运行时重建事件流时更换 */
  epoch: string;
  /** 同一 epoch 内普通事件从 1 起连续递增；snapshot 见 EngineEventMap.snapshot */
  seq: number;
  ts: number;
  /** 回合内产生的事件都带；turn.start、turn.end 必带 */
  turnId?: string;
}

/** 必须带 turnId 的事件 */
export type EngineTurnEventKind = 'turn.start' | 'turn.end';

/** 收到不认识的 kind 直接忽略 */
export type EngineEvent = {
  [K in EngineEventKind]: EngineEventBase & { kind: K; data: EngineEventMap[K] } &
    (K extends EngineTurnEventKind ? { turnId: string } : unknown);
}[EngineEventKind];

export interface EventCursor {
  epoch: string;
  seq: number;
}

// ───────────────────────── 历史 ─────────────────────────

/** 与现有历史接口同义 */
export interface HistoryQuery {
  turns?: number | 'all';
  limit?: number;
  before?: number;
  locate?: string;
  since?: string;
}

export interface HistoryPage {
  version: string;
  unchanged?: boolean;
  /** 现有历史条目形状，前端 fromHistory 直接可用 */
  entries: unknown[];
  hasMore?: boolean;
  range?: Record<string, unknown>;
  meta?: Record<string, unknown>;
  /** 页内回合的结果，用来还原插话、中断、失败 */
  turns?: (EngineTurn & Partial<EngineTurnEnd> & { endedAt?: number })[];
}
