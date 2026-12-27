// 委派后端的统一接口：模型只认识 delegate 系列工具，不知道背后是谁在干活。
// 第一个实现是 Antigravity（acp.ts，agy acp 常驻进程池）；以后接别的后端只需再实现一个 DelegateBackend。
// 后端名（label）只给界面用，永远不进工具说明、提示词或返回给模型的文字。
import type { CachePoint, DelegateEffort, DelegateModelList, Effort, SetupNeed, SubagentAvailability, SubagentTypeOverrides } from '@cosyee/shared';
import { BROWSER_CALLER_ENV } from '../browser/caller.js';
import type { Json } from '../engine/shared/jsonLines.js';
import type { SyncedMcp } from './mcpSync.js';

export interface BackendDefaults {
  model: string | null;
  effort: DelegateEffort | null;
  /** 主会话当前的模型 / 强度：后端配置为 null 时作为回退（Claude 委派用） */
  parentModel?: string | null;
  parentEffort?: Effort | null;
  /** 按代理类型名单独配置（新会话按智能体名匹配） */
  agents?: SubagentTypeOverrides<string, DelegateEffort>;
}

export interface BackendRunOptions {
  onStopEvidence?(value: NonNullable<import('@cosyee/shared').DelegateJobInfo['stopEvidence']>): void;
  cwd: string;
  /** true = cwd 由调用方显式指定（跨机后端据此把目录带过去；不传 = 用默认目录） */
  cwdExplicit?: boolean;
  prompt: string;
  /** 续接的后端会话；不传 = 新会话 */
  sessionId?: string;
  /** 续接时绑定的后端账号 id；不传 = 新会话 */
  accountId?: string;
  /** 新会话用哪个账号（委派路线里选的）；不传 = 该后端的当前账号。续接时忽略（以 accountId 为准） */
  routeAccountId?: string;
  /** 主会话当前的 Claude 账号（dir 为 null = 默认账号）；Claude 委派新会话沿用 */
  account?: { id: string; dir: string | null };
  /** 发起委派的主会话 id：Claude 后端作为 COSYEE_SESSION_ID 传给子进程（hello 事件归到该会话） */
  parentSessionId?: string;
  /** 主会话处于计划模式（只读） */
  readOnly?: boolean;
  /** 智能体本身是只读的（内置 Explore / Plan）；仅 Claude / Pi 等按工具集限制的后端使用，Codex 委派不读取此字段 */
  agentReadOnly?: boolean;
  /** 智能体允许的内置工具白名单（frontmatter tools:，不含 '*'）；仅 Claude 后端生效 */
  tools?: readonly string[];
  /** 智能体额外禁用的工具（Explore / Plan 只读工具 + frontmatter disallowedTools:）；在 Claude 后端与 NATIVE_SUBAGENT_TOOLS 合并 */
  disallowedTools?: readonly string[];
  /** 只用于新会话：追加到后端系统提示词（智能体正文、项目规则）；续接的会话后端自己保留 */
  systemPrompt?: string;
  /** 用户设置里的默认模型 / 强度，只用于新会话 */
  defaults?: BackendDefaults;
  /** 智能体定义里的强度：用户设置没填强度时才用，只用于新会话 */
  effort?: DelegateEffort;
  /** 续接已有会话时按委派路线恢复的模型 / 强度 */
  resume?: { model: string | null; effort: DelegateEffort | null };
  /** 同步给子代理的 MCP server（已按后端能接收的类型过滤；只在新建 / 恢复会话时生效） */
  mcpServers?: readonly SyncedMcp[];
  signal: AbortSignal;
  /** 发 prompt 之前报告实际使用的模型（后端没报告时不调用） */
  onModel?: (m: { model: string; effort?: string | null }) => void;
  /** 本次 prompt 期间、本会话的进度（ACP session/update 的 update 对象形状；不含 load 回放） */
  onUpdate?: (update: Json) => void;
  /** 本次 prompt 期间产生的逐次 API 请求用量（同 id 可重发更新）；window 为模型上下文窗口（未知为 null） */
  onUsage?: (point: CachePoint, window: number | null, extra?: { reasoning?: number }) => void;
  /** 非致命告警（如 set_model / set_config_option 失败），写入委派过程记录便于排查 */
  onWarn?: (message: string) => void;
  /** 后端会话建立（或恢复）完成、开始 prompt 之前报告会话 id 与所属账号 id */
  onSession?: (sessionId: string, accountId?: string) => void;
  /** 本次运行使用的后端子进程 PID（用于孤儿进程检测；进程重建时会再次回调） */
  onPid?: (pid: number) => void;
  /** 来源会话（跨机协同委派给远端机器时带上，用于远端归组与提示头） */
  origin?: { sessionId: string; title: string };
  /** 跨机协同任务 id（= conversation_id，用于信箱持久化与续接） */
  taskId?: string;
  /** 本轮消息编号，用作幂等键；不传随机生成 */
  messageId?: string;
  /** 定时任务绑定的旧委派会话：新引擎里没有记录时按它接管，后端、会话、目录和账号须一致 */
  legacy?: { backend: string; sessionId: string; accountId?: string; cwd: string };
  /** 重启恢复模式：只等待远端结果与订阅进度，不重新发信 */
  attach?: boolean;
}

const INHERITED_IDENTITY_KEYS = new Set(['COSYEE_TASK_ID', 'COSYEE_SESSION_ID', BROWSER_CALLER_ENV]);

/** 剥离可能从父进程继承的 Cosyee 会话 / 任务 / 浏览器调用方身份，避免委派子进程未传时冒用父身份 */
export function stripInheritedIdentity(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (INHERITED_IDENTITY_KEYS.has(k.toUpperCase())) continue;
    out[k] = v;
  }
  return out;
}

/** 注入子进程的会话身份环境变量：COSYEE_SESSION_ID = 父会话 id，COSYEE_TASK_ID = 委派任务 id（conversationId）；cosyee-evolve / cosyee-hello 上报时带上 */
export function taskIdentityEnv(o: { parentSessionId?: string; taskId?: string }): Record<string, string> {
  return {
    ...(o.parentSessionId ? { COSYEE_SESSION_ID: o.parentSessionId } : {}),
    ...(o.taskId ? { COSYEE_TASK_ID: o.taskId } : {}),
  };
}

export interface BackendResult {
  stopReason: string;
  /** 最终回答（见实现：最后一个工具调用之后的文字，没有就是全部文字） */
  response: string;
  sessionId: string;
  /** 实际执行该会话的后端账号 id */
  accountId?: string;
  usage?: Json;
  /** 本次 prompt 期间结束（completed / failed）的不同工具调用个数 */
  toolCalls: number;
}

/** 带后端会话 id 的错误：上层据此保留会话映射，让模型可以续接重试 */
export class BackendError extends Error {
  /**
   * true = 这一轮流出来的回答文字就是这条错误本身（如 agy 额度提示、Claude 的 API 报错），不算子代理真正开始干活：
   * 委派任务据此判断还能不能换默认模型重跑（见 DelegateJobs 的回退）
   */
  readonly replyIsError: boolean;
  /** 失败是因为缺配置时，说明缺哪一项 */
  readonly setup?: SetupNeed;
  constructor(message: string, readonly sessionId?: string, readonly accountId?: string, opts?: { replyIsError?: boolean; setup?: SetupNeed }) {
    super(message);
    this.name = 'BackendError';
    this.replyIsError = opts?.replyIsError === true;
    if (opts?.setup) this.setup = opts.setup;
  }
}

/** 宿主发起的按需压缩：会话此时空闲（本轮已中断、交接轮已结束） */
export interface BackendCompactOptions {
  parentSessionId?: string;
  taskId?: string;
  /** 会话原工作目录（dsh resume 必须与原会话一致） */
  cwd: string;
  sessionId: string;
  accountId: string;
  /** 压缩时附加给摘要的指示（支持的后端带上，不支持的忽略） */
  instructions?: string;
  signal: AbortSignal;
  /** 压缩过程中的 session/update 形状进度（可选，写进委派过程记录） */
  onUpdate?: (update: Json) => void;
  /** 压缩产生的用量（如摘要请求）；window 为模型上下文窗口 */
  onUsage?: (point: CachePoint, window: number | null) => void;
  onWarn?: (message: string) => void;
}

export interface BackendCompactResult {
  /** true = 识别到压缩完成（后端完成事件 / 用量回落） */
  ok: boolean;
  /** 压缩前后上下文 token（后端报告了才有） */
  before?: number;
  after?: number;
  /** 失败原因或补充说明（写进过程记录） */
  detail?: string;
}

export interface DelegateBackend {
  /** 持久化统一用本机路径；由目标后端验证客体路径能否映射。 */
  hostDirectory?(cwd: string, accountId: string): string;
  migrate?(o: import('./migrate/index.js').MigrateOptions): Promise<import('./migrate/index.js').MigrateResult>;
  /**
   * 对空闲会话做一次按需压缩，等到识别出完成再返回（超时 / 失败返回 ok:false，不抛错；取消时可抛）。
   * 未实现 = 该后端不支持宿主压缩，只靠它自己的自动压缩。
   */
  compact?(o: BackendCompactOptions): Promise<BackendCompactResult>;
  /** 稳定 id，存进配置与任务映射（如 'agy'） */
  readonly id: string;
  /** 界面显示名（如 'Antigravity'）；不给模型看 */
  readonly label: string;
  /** 已安装且登录态可用（不保证网络可达） */
  available(): boolean;
  /** 详细可用性（含不可用原因，供界面显示与 fallbackReason）；未实现时按 available() 退回 */
  availability?(): SubagentAvailability;
  /** 指定账号能否用于新委派（后端已安装、账号存在且已登录；不起进程不联网）；未实现时按 availability() 退回 */
  accountAvailability?(accountId: string): SubagentAvailability;
  /** 可用模型；refresh = 强制重新拉取；accountId 不传 = 当前账号 */
  models(o: { cwd: string; refresh?: boolean; accountId?: string }): Promise<DelegateModelList>;
  /** 进程内已缓存的可用模型列表（不起进程不联网）；未缓存或无限制时返回 null */
  cachedModels?(accountId?: string): DelegateModelList | null;
  run(o: BackendRunOptions): Promise<BackendResult>;
  /** 后台预热该工作区（可用时才做，失败静默）；不阻塞调用方。accountId 不传 = 当前账号 */
  prewarm?(cwd: string, accountId?: string): void;
  /**
   * 该工作区有活着的主会话进程：持有期间不回收它的热进程（释放后才按空闲时间回收）。
   * 返回释放函数，重复调用无害。
   */
  hold?(cwd: string): () => void;
  /** 让进程池 / 后端忘记某账号上某会话的内存缓存（会话迁移到该账号后调用，避免命中旧缓存） */
  forgetSession?(accountId: string, sessionId: string): void;
  /** 池化后端查询某会话所在常驻进程的 PID、活跃会话数与是否独占该进程（孤儿进程检测用） */
  processFor?(sessionId: string, accountId?: string): { pid: number; activeSessions: number; exclusive?: boolean; browserCaller?: string;
    /** 共享进程自本次租用起是否一直只租给本会话；归还后仍可查 */
    sole?(): boolean } | null;
}
