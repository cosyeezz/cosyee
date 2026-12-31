/**
 * 通用 Engine 服务端接口。只由主代理修改；本文件不得引入任何重依赖（驱动代码会打包进虚拟机）。
 *
 * 第一层 EngineRegistry / Engine / EngineSession：上层（主会话、委派、自动化、一问一答）唯一入口。
 * 第二层 EngineAdapter（宿主机侧）+ EngineDriver（CLI 所在位置）：引擎作者实现。
 * 第三层 Placement / AccountGate / VmHost / SandboxHost / Link：内部接口，不给上层用。
 *
 * 与共享契约同一规则：第 1 步并行开发开始后冻结，签名只增不改；冻结前由主代理定稿。
 *
 * 所有失败都抛 EngineFault，不得返回假成功，不得悄悄换账号、换引擎或改走直连。
 */
import type { ChildProcess } from 'node:child_process';
import type { Duplex } from 'node:stream';
import type { SessionSpec } from './spec.js';
import type {
  AccountPlace,
  AccountRef,
  CapabilityDecl,
  CapabilityOps,
  ConfigField,
  ConfigFieldResult,
  ConfigureResult,
  ConfigureSession,
  DelegateTuningPolicy,
  EgressInfo,
  EngineAccountInfo,
  EngineContent,
  EngineBackgroundTask,
  EngineContextUsage,
  EngineDescriptor,
  EngineError,
  EngineErrorCode,
  EngineEvent,
  EngineEventMap,
  EngineMcpInfo,
  EngineMessage,
  EngineModel,
  EngineReply,
  EngineSessionInfo,
  EngineSessionState,
  EngineSkillInfo,
  EngineToolInfo,
  EngineType,
  EventCursor,
  TopologyImpact,
  HistoryPage,
  HistoryQuery,
  McpServerSpec,
  OpenSession,
  PermissionMode,
  QuotaWindow,
  ReplyResult,
  ResourcePolicy,
  Route,
  SendResult,
  SessionKind,
  ToolCategory,
  ToolPolicy,
} from '@cosyee/shared';

// ───────────────────────── 错误 ─────────────────────────

export class EngineFault extends Error {
  readonly error: EngineError;
  constructor(error: EngineError, options?: { cause?: unknown }) {
    super(error.message, options);
    this.name = 'EngineFault';
    this.error = error;
  }
  get code(): EngineErrorCode {
    return this.error.code;
  }
}

// 请求失败后虚拟机可能已经重启；超时也会报 CANCELLED，不能据此判断停机。
// 途中停机时先断的是与虚拟机的连接，同样不算账号本身失败。
export function vmStopped(error: unknown) {
  return error instanceof EngineFault && (error.code === 'vm_not_running' || error.code === 'TRANSPORT_LOST');
}

export function fault(
  code: EngineErrorCode,
  message: string,
  extra?: Partial<Omit<EngineError, 'code' | 'message'>> & { cause?: unknown },
): EngineFault {
  const { cause, ...rest } = extra ?? {};
  return new EngineFault({ code, message, retryable: false, ...rest }, cause === undefined ? undefined : { cause });
}

const unsentErrors = new WeakSet<Error>();
/** 驱动在发出任何内容之前就失败。只有确定没有送达才能标记，写出或等待应答时的错误不行 */
export function notSent<T>(error: T): T {
  if (error instanceof Error) unsentErrors.add(error);
  return error;
}
export const isNotSent = (error: unknown) => error instanceof Error && unsentErrors.has(error);

export function toEngineError(e: unknown): EngineError {
  if (e instanceof EngineFault) return e.error;
  return { code: 'INTERNAL', message: e instanceof Error ? e.message : String(e), retryable: false };
}

// ───────────────────────── 第一层：上层使用 ─────────────────────────

/** 有 sessionId 时以该会话的账号、目录和策略为准 */
export interface ResourceScope {
  sessionId?: string;
  account?: AccountRef;
  cwd?: string;
}

export interface SessionFilter {
  type?: EngineType;
  accountId?: string;
  kind?: SessionKind;
  parentId?: string;
  cwd?: string;
  /** true 只返回进程在跑的 */
  live?: boolean;
}

export type RegistryChange =
  | { kind: 'engines'; machine: string }
  | { kind: 'accounts'; machine: string; type: EngineType }
  | { kind: 'session'; machine: string; info: EngineSessionInfo }
  | { kind: 'session.removed'; machine: string; sessionId: string };

/** machine 不传都指本机 */
export interface EngineRegistry {
  readonly machine: string;
  /**
   * 重复类型抛 CONFLICT；返回注销函数。Engine 没有单独的 dispose，注销就是销毁该类型：
   * 先 close 该类型全部运行中的会话，之后旧 Engine 句柄调用抛 ENGINE_UNAVAILABLE，
   * 旧会话句柄调用抛 SESSION_CLOSED；同类型可再次注册。
   * 注销函数在全部会话关闭完成后 resolve；注销进行中再注册同类型抛 CONFLICT，重复调用注销函数返回同一个 Promise。
   */
  register(adapter: EngineAdapter): () => Promise<void>;
  /** 本机加已连接的其他机器 */
  machines(): Promise<string[]>;
  list(machine?: string): Promise<EngineDescriptor[]>;
  /** 未知类型抛 ENGINE_UNAVAILABLE，不回落到别的引擎 */
  get(type: EngineType, machine?: string): Promise<Engine>;
  /** 取任何已有会话（含升级前的旧会话）；不启动进程。找不到抛 SESSION_NOT_FOUND */
  session(sessionId: string, machine?: string): Promise<EngineSession>;
  sessions(filter?: SessionFilter, machine?: string): Promise<EngineSessionInfo[]>;
  watch(cb: (change: RegistryChange) => void): () => void;
  dispose(): Promise<void>;
}

export interface Engine {
  readonly type: EngineType;
  readonly machine: string;
  describe(): Promise<EngineDescriptor>;
  accounts(): Promise<EngineAccountInfo[]>;
  models(o?: { account?: AccountRef; fresh?: boolean; startVm?: boolean }): Promise<EngineModel[]>;
  tools(scope: ResourceScope): Promise<EngineToolInfo[]>;
  skills(scope: ResourceScope): Promise<EngineSkillInfo[]>;
  mcp(scope: ResourceScope): Promise<EngineMcpInfo[]>;
  /** 引擎默认资源策略；会话没写的项沿用它 */
  policy(): Promise<ResourcePolicy>;
  setPolicy(policy: ResourcePolicy): Promise<void>;
  /**
   * 登记会话并返回；进程在 warm() 或第一次 send 时才启动。
   * 账号不存在或不可用、出口被阻断、策略做不到、参数不合法都在这里报错。
   */
  open(o: OpenSession): Promise<EngineSession>;
}

export interface EngineProcessInfo {
  pid: number;
  activeSessions?: number;
  exclusive?: boolean;
  /** 仅共享进程提供：从本次租用到调用时，进程是否一直只租给本会话。归还后仍可查，再租给别人即为 false */
  sole?(): boolean;
}

export type SessionParent = { sessionId?: string; toolUseId?: string; taskId?: string };

export interface EngineSession {
  readonly sessionId: string;
  readonly machine: string;
  info(): Promise<EngineSessionInfo>;
  /** 最近一次已知状态的同步镜像，不发请求 */
  state(): EngineSessionState;
  /** 不传游标：先给快照再给后续；游标失效同样先给快照 */
  events(after?: EventCursor, o?: { signal?: AbortSignal }): AsyncIterable<EngineEvent>;
  /** 提前启动进程，不调用模型 */
  warm(): Promise<void>;
  send(message: EngineMessage): Promise<SendResult>;
  /** 撤回还没被引擎处理的消息；已处理返回 false。要拿回原文时，调用方在调用前先从 state().queue 读取 */
  unqueue(messageId: string): Promise<boolean>;
  /** 把已排队的一条提前：中断当前回合后立刻执行 */
  sendNow(messageId: string): Promise<SendResult>;
  /** 指定 turnId 时只中断那一回合，已结束返回 false；fastCancel 仅对支持急停的引擎生效 */
  interrupt(o?: { turnId?: string; fastCancel?: boolean }): Promise<boolean>;
  configure(patch: ConfigureSession): Promise<ConfigureResult>;
  reply(requestId: string, reply: EngineReply): Promise<ReplyResult>;
  /** 读历史不启动进程 */
  history(q?: HistoryQuery): Promise<HistoryPage>;
  toolDetail(toolUseId: string): Promise<unknown | null>;
  context(): Promise<EngineContextUsage | null>;
  /** 当前底层子进程的 PID 与独占信息；未启动或无效时返回 null */
  processInfo?(): EngineProcessInfo | null;
  /** 仅用于无父会话号的会话在定时任务续用时更新任务号；持久化失败时可用 fallback 兜底本次启动。 */
  syncParent?(parent: SessionParent, fallback?: SessionParent): Promise<boolean>;
  /** 分支续接时显式覆写本次启动的父会话来源，不改持久归属；返回释放函数。 */
  overrideLaunchParent?(parentSessionId: string): () => void;
  /** 可选能力；未声明抛 UNSUPPORTED */
  invoke<C extends keyof CapabilityOps, O extends keyof CapabilityOps[C]>(
    cap: C,
    op: O,
    payload: CapabilityOps[C][O] extends { in: infer I } ? I : never,
  ): Promise<CapabilityOps[C][O] extends { out: infer R } ? R : never>;
  /** 结束进程，会话仍可接着聊；drain 等当前回合做完 */
  close(o?: { drain?: boolean; fastCancel?: boolean }): Promise<void>;
  /** 关闭并删除会话记录和引擎的原生历史 */
  remove(): Promise<void>;
}

// ───────────────────────── 第二层：适配器（宿主机侧） ─────────────────────────

/** 原生会话定位；kind 由适配器定义（uuid、文件路径等），运行时只存不解释 */
export interface NativeSessionRef {
  kind: string;
  id: string;
  extra?: Record<string, unknown>;
}

export interface SandboxMount {
  host: string;
  /** 沙箱里的绝对路径 */
  guest: string;
  mode: 'ro' | 'rw';
  /** 宿主目录不存在时先建 */
  create?: boolean;
}

/** 账号在某个位置上的样子。宿主机上 mounts、loopback 为空 */
export type GuestAccountSource = { engine: string; accountId: string } | { txId: string };

export interface AccountSite {
  /** 客体仓库只接受标识，挂到 home，不经过宿主路径转换。 */
  guestAccount?: GuestAccountSource;
  /** 多个子目录分别挂载时，原生记录所在的宿主隔离账号根。 */
  isolatedRoot?: string;
  /** 登录目录在该位置的绝对路径 */
  home: string;
  env: Record<string, string>;
  /** 必须从继承环境里清掉的变量 */
  unset?: string[];
  mounts: SandboxMount[];
  /**
   * 沙箱里要能访问的宿主机回环端口（如 CodeBuddy 网关）；同号转发，所以地址不用改写。
   * 同一 Namespace 的多个沙箱使用同号端口时由沙箱宿主按槽位隔离；端口列表在 open 后冻结。
   */
  loopback?: number[];
  /** cli 表示登录信息由引擎命令行自己保存在 home 里，宿主不提供凭据 */
  auth?: 'cli';
}

/** 在虚拟机里安装该引擎 CLI 的方法；版本跟随宿主机当前使用的版本 */
export type GuestInstall =
  | { kind: 'npm'; package: string; version: string; bin: string; node?: string }
  | ({ kind: 'archive'; url: string; version: string; bin: string;
      /** 包内文件名，与 bin 不同时才写 */
      member?: string;
      /** 安装后离线预解包运行时到 /cli/runtime，供沙箱只读复用 */
      preunpack?: 'kiro-runtime' } & ({ sha256: string; sha512?: never } | { sha512: string; sha256?: never }));

export interface AdoptedSession {
  native: NativeSessionRef;
  accountId: string;
  cwd: string;
  kind?: SessionKind;
  parent?: { sessionId?: string; taskId?: string };
  model?: string;
  effort?: string;
  title?: string;
  createdAt?: number;
  unattended?: boolean;
  ephemeral?: boolean;
  resources?: ResourcePolicy;
}

/** history 为 native 的引擎实现：只读宿主机文件，不启动 CLI */
export interface NativeHistory {
  page(native: NativeSessionRef, cwd: string, q: HistoryQuery): Promise<HistoryPage>;
  toolDetail(native: NativeSessionRef, cwd: string, toolUseId: string): Promise<unknown | null>;
  subagent?(native: NativeSessionRef, cwd: string, toolUseId: string, q: HistoryQuery): Promise<HistoryPage>;
  remove(native: NativeSessionRef, cwd: string): Promise<void>;
}

/**
 * 永远在 Cosyee 进程里运行：账号目录、历史、迁移、旧会话认领。
 * 不得自己联网或起进程；需要时经 Placement。
 */
export interface EngineAdapter {
  readonly type: EngineType;
  readonly label: string;
  readonly icon: string;
  /** 引擎能做到的上限；当前 CLI 版本缺的由 driver.probe() 标注 */
  readonly capabilities: readonly CapabilityDecl[];
  /** native：引擎自己的记录；runtime：由运行时写宿主机转录 */
  readonly history: 'native' | 'runtime';
  /** 只有实现技能回环协议的驱动才能请求端口。 */
  readonly skillLoopback?: true;
  accounts(): Promise<EngineAccountInfo[]>;
  /** 没传账号时的默认规则，与改造前一致；没有可用账号返回 null */
  defaultAccount(o: { cwd?: string; preferDelegate?: boolean }): Promise<string | null>;
  watchAccounts?(cb: () => void): () => void;
  site(accountId: string, where: 'host' | 'sandbox'): Promise<AccountSite>;
  /** 沙箱里按项目追加的挂载，如 Claude 历史目录别名 */
  projectMounts?(accountId: string, p: { hostCwd: string; guestCwd: string }): Promise<SandboxMount[]>;
  guestInstall(): Promise<GuestInstall>;
  /** 驱动代码：宿主机直接调用；虚拟机里的引擎宿主程序加载同一份 */
  createDriver(ctx: DriverContext): Promise<EngineDriver>;
  /**
   * 启动交互式登录进程；账号闸门、界面和登录完成后的刷新由账号服务负责。
   * mode 由引擎自定义，未知 mode 报 INVALID_ARGUMENT 或 UNSUPPORTED。
   */
  login?(accountId: string, o?: { signal?: AbortSignal; mode?: string }): Promise<DriverProcess>;
  nativeHistory?: NativeHistory;
  /** since（毫秒时间戳）之后引擎自己的记录里是否有压缩完成的证据；用于超时重试和重启恢复。读不出来时抛错，不当作没压完 */
  compactedAfter?(o: { native: NativeSessionRef; accountId: string; cwd: string; since: number }): Promise<boolean>;
  /** 换账号时搬原生会话；缺失则换账号报 UNSUPPORTED。不得改动来源 */
  migrate?(m: { native: NativeSessionRef; from: string; to: string; cwd: string }): Promise<NativeSessionRef>;
  /** 按 id 认领旧格式或用户在终端里建的会话 */
  adopt?(sessionId: string): Promise<AdoptedSession | null>;
  /** 驱动反向调用的宿主侧操作（如取短期令牌）；只会收到该驱动所属账号的请求 */
  hostCall?(op: string, payload: unknown, ctx: { accountId: string; sessionId?: string }): Promise<unknown>;
  dispose?(): Promise<void>;
}

// ───────────────────────── 第二层：驱动（CLI 所在位置） ─────────────────────────

export interface EngineLog {
  (level: 'debug' | 'info' | 'warn' | 'error', message: string, fields?: Record<string, unknown>): void;
}

export interface DriverSpawnOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** 沙箱里本进程额外能看到的目录 */
  mounts?: SandboxMount[];
  signal?: AbortSignal;
}

/** 普通子进程，但 stop() 结束整棵进程树并等它退出 */
export interface DriverProcess {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stop(o?: { graceMs?: number }): Promise<void>;
}

/** 驱动不得直接用 child_process、不得判断自己是否在虚拟机里、不得关心代理 */
export interface DriverContext {
  readonly machine: string;
  /** 只用于挑可执行文件和路径写法 */
  readonly platform: NodeJS.Platform;
  /** 私有可写目录，放生成的插件、配置、套接字；驱动销毁时清理 */
  readonly workDir: string;
  /** 虚拟机里指定用内置 CLI；宿主机为空，由驱动按现有规则定位 */
  readonly cli?: { command: string; args?: string[]; version?: string };
  spawn(command: string, args: readonly string[], o?: DriverSpawnOptions): DriverProcess;
  readonly fetch: typeof globalThis.fetch;
  readonly host: HostServices;
  readonly log: EngineLog;
}

/** 某账号在本位置的登录目录与环境，由运行时取好后传入 */
export interface DriverAccount {
  accountId: string;
  home: string;
  env: Record<string, string>;
  unset?: string[];
  auth?: AccountSite['auth'];
}

export interface DriverProbe {
  available: boolean;
  reason?: string;
  cliVersion?: string;
  /** 当前版本不可用的能力 → 原因 */
  disabled?: Record<string, string>;
}

export interface ResolvedSkill {
  id: string;
  name: string;
  description?: string;
  mode: 'on' | 'user-invocable-only';
  source: EngineSkillInfo['source'];
  /** 已按位置映射的目录，内含 SKILL.md */
  dir: string;
}

/** Engine-facing definition. Ownership and invocation routes stay in the capability service. */
export interface CapabilityToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  category: ToolCategory;
}

/** Single read boundary for drivers, including snapshots restored from old workers. */
export function resolvedTools(resources: ResolvedResources): CapabilityToolSpec[] {
  return resources.cosyeeTools;
}

/** 已并入引擎默认值、会话覆盖、unattended 和 ephemeral 规则的最终结果 */
export interface ResolvedResources {
  /** 驱动本次绑定的宿主入口，不进入持久配置和模型参数。 */
  agentBinding?: import('./shared/agentToolNames.js').AgentBinding;
  /** 内容哈希；相同即可跳过 */
  revision: string;
  tools: ToolPolicy;
  /** 已关闭的 skill 不在列表里 */
  skills: ResolvedSkill[];
  /** 最终关闭的 skill（含驱动侧有默认值的项）；驱动所有启动路径都要显式关闭，不能因不在 skills 里而沿用默认 */
  disabledSkills?: { id: string; name: string }[];
  /** 用户、项目、会话级 MCP；不含 Cosyee 自带工具 */
  mcp: McpServerSpec[];
  /** 已解析的工具；沿用旧序列化键，驱动通过 resolvedTools 读取。 */
  cosyeeTools: CapabilityToolSpec[];
  /** 委派工具调优覆盖（仅非纯文本委派会话携带） */
  tuning?: DelegateTuningPolicy;
}

export interface DriverStart {
  sessionId: string;
  /** Execution-site launch proof. Consumed before entering the adapter, never a model argument. */
  capabilityEpoch?: string;
  account: DriverAccount;
  /** 本位置的路径 */
  cwd: string;
  model?: string;
  effort?: string | null;
  /** 最终文本，已按位置渲染；新开、续接、重启都要重新传给引擎 */
  systemPrompt: string;
  resources: ResolvedResources;
  /** 会话属性；必填，驱动和适配器只读它。 */
  spec: SessionSpec;
  /** 委派的发起会话与任务，供子进程身份使用 */
  parent?: { sessionId?: string; taskId?: string };
  /** 有值为续接 */
  native?: NativeSessionRef;
}

export type DriverEventKind = Exclude<
  keyof EngineEventMap,
  'snapshot' | 'queue' | 'status' | 'egress' | 'closed' | 'turn.start'
>;

export interface DriverCompactOptions {
  focus?: string;
  /** 仅运行时与驱动之间关联一次手动压缩，不传给 CLI，不进入事件 data。 */
  operationId?: string;
}

/** 驱动只管如实上报；序号、状态、排队、用户消息帧、转录都由运行时处理 */
export type DriverEvent =
  | { [K in DriverEventKind]: { kind: K; data: EngineEventMap[K]; ts?: number } &
      (K extends 'compaction' ? Pick<DriverCompactOptions, 'operationId'> : {}) }[DriverEventKind]
  /** prompt 触发的回合用传入的 turnId；引擎自己续的回合由驱动生成。anchor 供回退和分叉定位，运行时原样保存 */
  | { kind: 'turn.start'; data: EngineEventMap['turn.start'] & { anchor?: string }; ts?: number }
  | { kind: 'native'; data: NativeSessionRef }
  /** 当前轮原生上下文已纳入这些输入；不能仅凭 RPC 返回或排队成功发出。 */
  | { kind: 'input.entered'; data: { messageIds: string[] } }
  /** 主模型原生助手消息开始时发一次；用后续帧的 assistant_id、api_message_id 或 message.id 关联。 */
  | { kind: 'assistant.started'; data: { assistantId: string } }
  /** 插话传输已消费，不代表已进入模型上下文。 */
  | { kind: 'steer.consumed'; data: { messageId: string } }
  /** 进程退出；若有回合在跑，先发它的 turn.end */
  | { kind: 'exit'; data: { reason: 'closed' | 'crashed'; error?: EngineError } };

export interface DriverMessage {
  messageId: string;
  /** 路径已映射到本位置 */
  content: EngineContent[];
  source: NonNullable<EngineMessage['source']>;
}

export interface DriverPatch {
  ultracode?: boolean;
  model?: string;
  effort?: string | null;
  systemPrompt?: string;
  resources?: ResolvedResources;
}

/** 模型当前真正能看到的东西，以引擎上报或实际请求为准，不能拿配置充数 */
export interface DriverInventory {
  tools: Omit<EngineToolInfo, 'enabled'>[];
  mcp: EngineMcpInfo[];
}

export interface DriverSession {
  readonly native: NativeSessionRef | null;
  /** resolve 表示引擎已接收；此前失败则回合没有开始，运行时可安全重试 */
  prompt(turn: { turnId: string; messages: DriverMessage[] }): Promise<void>;
  /** 有 steer 能力时必备 */
  steer?(message: DriverMessage): Promise<void>;
  /** 撤回已插话但还没被读到的消息 */
  retract?(messageId: string): Promise<boolean>;
  interrupt(o?: { fastCancel?: boolean }): Promise<void>;
  configure(patch: DriverPatch): Promise<Partial<Record<ConfigField, ConfigFieldResult>>>;
  reply(requestId: string, reply: EngineReply): Promise<ReplyResult>;
  inventory(): Promise<DriverInventory>;
  context?(): Promise<EngineContextUsage | null>;
  /** 当前底层子进程的 PID 与独占信息；未启动或无效时返回 null */
  processInfo?(): EngineProcessInfo | null;
  /** 回退和分叉传 anchor 而不是 messageId；分叉返回新的原生会话 */
  rewind?(to: { anchor?: string; dropTurns: number }): Promise<NativeSessionRef>;
  /** 核对没等到结果的回退。真表示原生会话已在回退后的状态，假表示没有执行；未实现等于没有执行 */
  rewound?(to: { anchor?: string; dropTurns: number }): Promise<boolean>;
  fork?(at: { anchor?: string; dropTurns: number }): Promise<NativeSessionRef>;
  compact?(o: DriverCompactOptions): Promise<void>;
  stopBackground?(taskId: string): Promise<boolean>;
  /** 等进程真正退出才 resolve：同一原生会话同一时刻只能有一个写入者 */
  close(o?: { drain?: boolean; fastCancel?: boolean }): Promise<void>;
}

export interface EngineDriver {
  probe(): Promise<DriverProbe>;
  models(account: DriverAccount, o?: { fresh?: boolean }): Promise<EngineModel[]>;
  quota?(account: DriverAccount, o?: { signal?: AbortSignal }): Promise<QuotaWindow[] | null>;
  /** 引擎私有的只读账号/限额探测（如 Codex 原始登录态与多组限额） */
  inspect?(account: DriverAccount, op: string, signal?: AbortSignal): Promise<unknown>;
  /** 没有会话时列工具和 MCP；不得调用模型 */
  inventory(account: DriverAccount, o: { cwd: string; resources: ResolvedResources }): Promise<DriverInventory>;
  start(spec: DriverStart, emit: (event: DriverEvent) => void): Promise<DriverSession>;
  /** 停掉该账号留下的常驻进程（预热、额度、模型查询） */
  release(accountId: string): Promise<void>;
  dispose(): Promise<void>;
}

// ───────────────────────── 宿主服务：驱动反向调用 ─────────────────────────

export interface CosyeeToolCall {
  /** 驱动从启动快照取得的实际入口和版本，不能从模型参数填充。 */
  agentRegistration?: { version: string; actual: string };
  sessionId: string;
  turnId?: string;
  toolUseId?: string;
  /** 调用来自引擎内的子代理；宿主据此拒绝只允许主会话调用的工具 */
  subagent?: boolean;
  name: string;
  args: Record<string, unknown>;
}

export interface CosyeeToolResult {
  content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mediaType: string })[];
  isError?: boolean;
}

/** 引擎工具执行完、结果交给模型之前的内容 */
export interface EngineToolOutput {
  sessionId: string;
  turnId?: string;
  toolUseId?: string;
  /** 来自子代理；能区分时给出它的编号 */
  subagent?: boolean | string;
  toolName: string;
  content: CosyeeToolResult['content'];
  isError?: boolean;
  exitCode?: number;
  /** 引擎已经存了全文的文件；有值时不重复截短 */
  storedPath?: string;
}

export interface HostServices {
  callTool(call: CosyeeToolCall, o?: { signal?: AbortSignal }): Promise<CosyeeToolResult>;
  /** 截短过大的工具结果并保存全文；null 表示保持原样。出错或超时也返回 null，不影响工具结果 */
  toolResult?(output: EngineToolOutput, o?: { signal?: AbortSignal }): Promise<Pick<CosyeeToolResult, 'content'> | null>;
  /** Skill 脚本访问 Cosyee 接口用的地址和会话令牌，在本位置可直接访问 */
  api(sessionId: string): Promise<{ url: string; token: string }>;
  /**
   * 调用本引擎适配器的 hostCall；op 由引擎约定，未知 op 报 UNSUPPORTED。
   * Claude 的 compactContext 入参为 { phase: 'before' | 'after' }，返回 string | null；
   * toolGate 在每次执行工具前询问，返回拒绝理由或 null；
   * rewriteCommand 在每次执行 Bash 前询问，入参为钩子输入，返回改写后的完整工具参数或 null；
   * toolBatch 在主代理每批工具执行完后询问，入参为 { name, input }[]，返回要附带的提醒或 null。
   */
  call(op: string, payload: unknown, o?: { sessionId?: string; signal?: AbortSignal }): Promise<unknown>;
}

// ───────────────────────── 第三层：资源解析 ─────────────────────────

export interface ResourceRequest {
  /** 宿主为本次驱动绑定生成；不属于可持久化资源策略。 */
  agentVersion?: string;
  type: EngineType;
  accountId: string;
  cwd: string;
  sessionId?: string;
  policy?: ResourcePolicy;
  systemPrompt?: string;
  /** 会话属性；必填，资源层只读它。 */
  spec: SessionSpec;
  /** 会话权限模式 */
  permissionMode?: PermissionMode;
  /** 沙箱里的路径映射；宿主机为空 */
  paths?: PathMap;
}

export interface ResourceResolver {
  /** 本机宿主的 resolve 会提交启动权限，查询清单只能使用已有驱动。 */
  readonly liveInventoryOnly?: boolean;
  /** Read-only call-time check: unlike resolve, never commit registrations or refresh a turn. */
  invocationPolicy?(r: ResourceRequest): Promise<Pick<ResolvedResources,'mcp'|'tools'|'cosyeeTools'> | null>;
  resolve(r: ResourceRequest): Promise<{ resources: ResolvedResources; systemPrompt: string; mounts: SandboxMount[] }>;
  skills(r: ResourceRequest): Promise<EngineSkillInfo[]>;
  /** 把策略和驱动上报的可见性合成给界面看的列表 */
  tools(r: ResourceRequest, seen: DriverInventory | null): Promise<EngineToolInfo[]>;
  /** 合成给界面看的完整 MCP 清单；提供时优先调用，seen 是驱动上报的清单，用于与配置项合并 */
  mcp?(r: ResourceRequest, seen?: DriverInventory | null): Promise<EngineMcpInfo[]>;
  /**
   * 按 id 读取 Skill 正文；source 由宿主判定，不得信任客户端传入。
   * model 只能读 on 项，user 可点名普通项和手动项（off 仍拒绝）。
   */
  skillContent?(r: ResourceRequest, id: string, source: 'user' | 'model'):
    Promise<{ dir: string; body: string } | null>;
  policy(type: EngineType): Promise<ResourcePolicy>;
  setPolicy(type: EngineType, policy: ResourcePolicy): Promise<void>;
  watch(cb: (change: { type?: EngineType; cwd?: string }) => void): () => void;
}

// ───────────────────────── 第三层：运行位置与出口 ─────────────────────────

export interface PathMap {
  toGuest(hostPath: string): string;
  /** 不是共享目录返回 null */
  toHost(guestPath: string): string | null;
}

export type { AccountPlace, Route };

/** 查询位置的唯一入口。只读账号表和网络配置，不启动虚拟机 */
export interface RouteResolver {
  routeOf(ref: AccountRef): Route;
  onChange(cb: (refs: AccountRef[]) => void): () => void;
}

export type PlacementTarget = { mode: 'host' } | { mode: 'vm'; namespaceId: string; vmId?: string };

export interface Placement {
  /** 同步读当前位置；接入 RouteResolver 后只读账号表 place 与网络绑定 */
  resolve(account: AccountRef): PlacementTarget;
  egress(account: AccountRef): EgressInfo;
  /** 该账号当前位置上的驱动；startVm=false 时虚拟机未运行直接抛 vm_not_running 不拉起 */
  driver(
    account: AccountRef,
    options?: { startVm?: boolean },
  ): Promise<{ driver: EngineDriver; account: DriverAccount; paths?: PathMap }>;
  /** 在虚拟机占用期（startVm=false 时为非活动占用）内使用驱动执行回调，结束或抛错自动释放占用 */
  withDriver<T>(
    account: AccountRef,
    options: { startVm?: boolean },
    fn: (site: { driver: EngineDriver; account: DriverAccount; paths?: PathMap }) => Promise<T>,
  ): Promise<T>;
  /** 沙箱里补挂项目目录；宿主机为空操作 */
  mount(account: AccountRef, mounts: SandboxMount[], cwd?: string): Promise<void>;
  /** 宿主机侧代码替账号发 HTTP；绑定后由沙箱里的引擎宿主程序代发，支持流式 */
  fetch(account: AccountRef, input: string | URL, init?: RequestInit): Promise<Response>;
  /** 宿主机侧代码替账号起命令（登录、状态探测）；标准输入输出流式转发 */
  spawn(
    account: AccountRef,
    command: string,
    args: readonly string[],
    o?: Omit<DriverSpawnOptions, 'mounts'>,
  ): Promise<DriverProcess>;
  /**
   * 把宿主 127.0.0.1:port 转发到沙箱内同号端口，返回撤销函数。
   * 与 AccountSite.loopback（沙箱 → 宿主）方向相反，不能混用；Codex ChatGPT 登录固定用 1455。
   */
  forwardLogin?(account: AccountRef, port: number): Promise<() => Promise<void>>;
  onChange(cb: (e: { account: AccountRef; target: PlacementTarget; egress: EgressInfo }) => void): () => void;
}

export interface KiroEndpoint {
  namespaceId: string | null;
  baseUrl: string;
  group: string;
  credentialId: number;
}

/**
 * Kiro 账号当前位置上的实例地址；只在 AccountGate 占用期内调用，
 * 每次按当前位置刷新，不得跨迁移缓存。
 */
export interface KiroEndpoints {
  resolve(account: AccountRef): Promise<KiroEndpoint>;
}

/** 切换出口、重新登录、删除账号之前先清空所有占用者，保证登录态只有一处在写 */
export interface AccountGate {
  /** 任何用到账号登录态或出口的活动开始前登记，结束时释放；排空期间可取消等待 */
  enter(
    account: AccountRef,
    holder: { label: string; sessionId?: string; stop(): Promise<void> },
    signal?: AbortSignal,
  ): Promise<() => void>;
  holders(account: AccountRef): { label: string; sessionId?: string }[];
  /** 停掉全部占用者并等它们退出，再执行 fn，完成后放行 */
  exclusive<T>(account: AccountRef, reason: string, fn: () => Promise<T>): Promise<T>;
}

// ───────────────────────── 第三层：虚拟机与沙箱 ─────────────────────────

export interface VmStatus {
  kind: 'wsl2' | 'macos' | 'none';
  state: 'unsupported' | 'missing' | 'installing' | 'stopped' | 'starting' | 'running' | 'fault';
  /** 不支持或故障原因，直接给用户看 */
  reason?: string;
  version?: string;
  diskBytes?: number;
  memoryBytes?: number;
  progress?: number;
  /** 只在 missing 时出现：wsl 要先装 Windows 的 WSL 组件；restart 组件已装，重启电脑后才能继续 */
  needs?: 'wsl' | 'restart';
}

export interface VmHost {
  /** 不跑外部命令就能确定的状态：平台不支持，或本数据目录没有装过虚拟机的痕迹。返回 null 时要用 status() 查询 */
  knownStatus?(): VmStatus | null;
  status(): Promise<VmStatus>;
  /** 安装、升级、启动；重复调用安全。install 为 false 时不执行首次安装，未安装时直接报错且不标 fault */
  ensure(o?: { onProgress?: (s: VmStatus) => void; signal?: AbortSignal; install?: boolean }): Promise<void>;
  /** 虚拟机内的管理命令，只给 H、I、K 组的内部代码用 */
  exec(
    argv: readonly string[],
    o?: { input?: string | Uint8Array; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ code: number; stdout: string; stderr: string }>;
  spawn(argv: readonly string[]): DriverProcess;
  readonly paths: PathMap;
  /** 停止虚拟机：先核实归属，在运行就关，不区分由谁启动 */
  stop(): Promise<void>;
  /** 服务退出时最后调用：取消并等待在途的探测、启动和保活核查，之后不再探测、启动或执行命令；不触发停机 */
  drain(): Promise<void>;
  onState(cb: (s: VmStatus) => void): () => void;
}

/** 出口在虚拟机里：走节点，或明确标为虚拟机的直连。没有标记的直连一律算本机。 */
export function vmEgress(info: Pick<EgressInfo, 'mode' | 'placement'>): boolean {
  return info.mode === 'proxy' || info.placement === 'vm';
}

/** 由 I 组实现：拓扑里账号的绑定，A 组的 Placement 只读它 */
export interface EgressBindings {
  /** 同步读当前绑定；null 表示在本机运行，空串表示没有网络配置、不能启动 */
  namespaceOf(account: AccountRef): string | null;
  /** 本机直连返回 { mode: 'direct', state: 'ok' }，虚拟机直连带 placement: 'vm' */
  info(account: AccountRef): EgressInfo;
  /** 绑定或 Namespace 状态变了；应用改动时，I 组先经 AccountGate.exclusive 停掉占用者再改绑定再通知 */
  onChange(cb: (accounts: AccountRef[]) => void): () => void;
}

/** 由 A 组实现：给拓扑预览列出受影响的会话 */
export interface EngineSessionLookup {
  byAccounts(accounts: AccountRef[]): Promise<TopologyImpact['sessions']>;
}

/** 由 K 组实现：给拓扑预览列出、停止受影响的浏览器身份 */
export interface BrowserProfileLookup {
  list(): Promise<{ profileId: string; label: string; tabs: number }[]>;
  byProfiles(profileIds: string[]): Promise<TopologyImpact['browsers']>;
  /** 停掉该身份的浏览器并等它退出 */
  stop(profileId: string): Promise<void>;
  onChange(cb: () => void): () => void;
}

/** 由 I 组实现：浏览器身份的出口，K 组只读它 */
export interface BrowserEgress {
  namespaceOf(profileId: string): string | null;
  info(profileId: string): EgressInfo;
  onChange(cb: (profileIds: string[]) => void): () => void;
}

/** 由 I 组实现：建好网络命名空间、TUN 和网关 */
export interface NamespaceNetwork {
  ensure(namespaceId: string, o?: { startVm?: boolean }): Promise<{ netns: string }>;
  state(namespaceId: string): EgressInfo['state'];
  onState(cb: (namespaceId: string, state: EgressInfo['state']) => void): () => void;
  /** 为浏览器 netns 挂到所属 Namespace 网关；浏览器专用入口，不得用账号沙箱或父 netns 代替 */
  attachBrowser?(spec: {
    key: string;
    namespaceId: string;
    netns: string;
    parentNetns: string;
    allowDirect: false;
  }): Promise<{ verified: boolean; close(): Promise<void> }>;
}

/** 由 H 组实现：每个「Namespace + 账号」一个沙箱和引擎宿主程序 */
export interface SandboxHost {
  /** 设备只能在开机前添加的平台：仅在本次网络准备期间持有挂载申请。 */
  stageBootMounts?(key: string, mounts: readonly SandboxMount[]): Promise<() => void>;
  open(spec: {
    key: string;
    namespaceId: string;
    type: EngineType;
    site: AccountSite;
    /** 仅预留沙箱回环规则；宿主转发还须逐会话授权。 */
    skillPort?: number;
    /** 仅用于只读查询时传 false，内层占位不拉起虚拟机也不重置空闲计时 */
    startVm?: boolean;
    /** 能否更新旧版命令行，默认随 startVm；登录已自持虚拟机占用，单独传 true */
    updateCli?: boolean;
    /** 开始等待命令行安装或更新，可能长达数分钟 */
    onCliUpdate?(): void;
  }): Promise<SandboxHandle>;
  /** 普通用户，私有 /tmp、IPC 和 PID；dataDir 只挂到 /home/browser，不挂项目或宿主套接字 */
  openBrowser?(spec: {
    key: string;
    namespaceId: string;
    netns: string;
    dataDir: string;
    /** 首次安装和启动阶段的说明文字 */
    onProgress?(message: string): void;
  }): Promise<SandboxHandle>;
}

export interface SandboxHandle {
  readonly link: Link;
  grantSkillPort?(port: number): () => void;
  mount(mounts: SandboxMount[]): Promise<void>;
  /** 结束沙箱内全部进程 */
  close(): Promise<void>;
}

/** 占用虚拟机的事。有任何一项在用就不算空闲 */
export type VmUseKind = 'session' | 'delegate' | 'background' | 'login' | 'browser' | 'node-test' | 'account-test';

export interface VmUseLease {
  /** 可重复调用，只生效一次 */
  release(): void;
}

/** L4/运行时向虚拟机启停层登记占用的最小接口，避免反向引用 L3 */
export interface VmUseTracker {
  acquire(use: { kind: VmUseKind; id: string }, o: { start: boolean; signal?: AbortSignal }): Promise<VmUseLease>;
}

// ───────────────────────── 第三层：链路 ─────────────────────────

/**
 * 双向调用、事件和字节流。虚拟机与其他机器共用同一实现。
 * 断开后自动重连并补发未确认的帧，不丢不重；超过缓冲上限或对端重启时关闭，在途调用抛 TRANSPORT_LOST。
 */
export interface Link {
  readonly id: string;
  readonly state: 'open' | 'reconnecting' | 'closed';
  call<T = unknown>(method: string, params: unknown, o?: { signal?: AbortSignal; timeoutMs?: number }): Promise<T>;
  handle(method: string, fn: (params: unknown, ctx: { signal: AbortSignal }) => Promise<unknown>): () => void;
  emit(channel: string, data: unknown): void;
  on(channel: string, cb: (data: unknown) => void): () => void;
  /** 带流量控制的字节流：HTTP 正文、进程标准输入输出、端口转发 */
  openStream(name: string, meta?: unknown): Promise<Duplex>;
  onStream(name: string, cb: (stream: Duplex, meta: unknown) => void): () => void;
  onState(cb: (state: Link['state']) => void): () => void;
  close(reason?: string): void;
}
