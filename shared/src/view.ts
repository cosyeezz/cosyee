// 会话流视图模型。web/src/core/reducer.ts 把 CLI 事件（实时）或 jsonl 条目（历史）归约成这里的结构，
// web/src/ui/flow 只负责渲染。规则见 SPEC.md §4。
import type { CliModelCost } from './pricing.ts';
import type { BackgroundTaskKind } from './backgroundTask.ts';
import type { DelegateRunRoute } from './protocol.ts';

export interface BackgroundTaskInfo {
  id: string;
  kind: BackgroundTaskKind;
  /** 简短描述（来自 task_started / background_tasks_changed 的 description，或 Bash 命令） */
  description: string;
}

export interface ToolStep {
  kind: 'tool';
  /** tool_use id */
  id: string;
  name: string;
  /** 引擎原始工具名（非 Claude 引擎归一化前原名，供右栏按真实原生工具名独立统计调用次数） */
  rawTool?: string;
  input: unknown;
  /** 一行摘要，例如 `Bash: npm test`、`Read: src/a.ts` */
  summary: string;
  result?: { content: unknown; isError: boolean };
  /** 输入参数仍在流式生成中 */
  streaming?: boolean;
}

export interface TextStep {
  kind: 'text';
  text: string;
}

export interface ThinkingStep {
  kind: 'thinking';
  /** 部分模型不返回思考文本（始终为空串），此时 UI 显示「已思考（N tokens）」 */
  text: string;
  /** 思考 token 数（来自 system/thinking_tokens 估算或 usage） */
  tokens?: number;
  /** 仍在思考 */
  streaming?: boolean;
}

export type Step = ToolStep | TextStep | ThinkingStep;

export type TurnStatus =
  /** 已发送，还没有实质输出。UI 与 running 同样显示固定的「正在处理」 */
  | 'understanding'
  /** 执行中（有模型输出 / 工具调用）。状态行措辞固定，不显示模型文字 */
  | 'running'
  /** 后台委派暂时没有可核实的状态；不表示正在运行或已经结束。 */
  | 'unconfirmed'
  | 'done'
  | 'interrupted'
  | 'error';

export interface SubagentRun {
  /** 主代理里 Agent 工具调用的 tool_use id */
  toolUseId: string;
  /** Agent 工具调用的 description */
  title: string;
  subagentType?: string;
  /** delegate 工具发起的委派（不是 claude 原生子代理） */
  delegate?: boolean;
  /** 委派会话 id：AgentAppend 在同一会话续接的新工作沿用最初的 toolUseId。 */
  conversationId?: string;
  /** 原生子代理的 agent id，或委派的本次 task_id（同一 toolUseId 续接新工作时会变化）。 */
  taskId?: string;
  /** 实际使用的模型：子代理 assistant 消息里的 model；还没有输出时取 Agent 调用参数里的 model（如 sonnet） */
  model?: string;
  /** 思考等级：调用时点名的、服务端按「子代理模型」设置补上的，或子代理记录里的；为空时 UI 显示设置里的值 */
  effort?: string;
  /** 委派实际用的后端 / 账号 / 模型（服务端上报）；有它就按它显示，旧记录没有时才按设置推算 */
  route?: DelegateRunRoute;
  status: 'running' | 'unconfirmed' | 'done' | 'error';
  /** 后台运行（AgentStart / AgentAppend 续跑）：主轮结束不影响它，状态由委派任务快照或完成通知决定 */
  background?: boolean;
  /**
   * 委派时所在轮的 steps.length：它排在 steps[afterStep - 1] 之后。
   * 状态行把委派当作模型输出，与文字比先后、显示最新的那个；旧数据没有时视为排在最前。
   */
  afterStep?: number;
  /** 子代理自己的会话流的末轮（始终是最新一轮；不会再有 subagents） */
  turn: Turn;
  /** 末轮之前的各轮：AgentAppend 追加的消息开新一轮，旧轮收尾后推到这里；只有一轮时没有 */
  prevTurns?: Turn[];
  /** 子代理每次 API 请求的用量（turn 一律为 0） */
  cache?: CachePoint[];
  /** 子代理模型的上下文窗口（后端报告或推算） */
  contextWindow?: number;
}

/**
 * 一次技能加载。模型调用 Skill 工具、或用户输入「/技能名 参数」都算。
 * 同一轮里同名技能各自一条，UI 按名字合并成一行（×N）。
 */
export interface SkillLoad {
  /** 从未加载轮次的活动汇总补入的正文标识。 */
  historyId?: string;
  /** 模型调用：Skill 工具的 tool_use id；用户输入：`user:<turn.id>` */
  id: string;
  /** 技能名（插件技能带前缀，如 anthropic-skills:pdf） */
  name: string;
  /** 调用参数（Skill 工具的 args / 命令后面的文字）；没有为空 */
  args?: string;
  /** model = 模型调用 Skill 工具；user = 用户输入 /技能名（UI 标「手动」） */
  source: 'model' | 'user';
  status: 'loading' | 'loaded' | 'error';
  /**
   * 模型实际看到的注入正文（已替换参数、不含 frontmatter，去掉了首行「Base directory for this skill: …」）。
   * 实时的 /技能 输入 CLI 不回传正文，此时为空，UI 展开时调 GET /api/skills/content 读磁盘兜底。
   */
  body?: string;
  /** 「Base directory for this skill:」后的目录 */
  dir?: string;
  /** 加载失败的原因（已去掉 <tool_use_error> 标签） */
  error?: string;
  /** 加载时所在轮的 steps.length（同 SubagentRun.afterStep） */
  afterStep?: number;
}

export interface Attachment {
  /** el = 内置浏览器里抓取的页面元素（路径指向元素描述文件）；video = 视频文件 */
  kind: 'file' | 'img' | 'folder' | 'el' | 'video';
  /** 占位名：file1 / img1 / folder1 / el1 / video1，每条消息内编号 */
  label: string;
  path: string;
}

export interface Turn {
  id: string;
  /**
   * 这一轮用户消息的 uuid：实时为 cosyee_user.id；历史为 user 条目的 uuid，steering 为 queued_command 附件的 source_uuid。
   * rewind 的目标 id。旧数据可能没有。
   */
  userId?: string;
  /** 这条用户消息来自跨机协同的远端 agent 委派（实时由 cosyee_user.source='peer' 标记，历史由协同库 msg_id 标记） */
  fromPeer?: boolean;
  /** 这条用户消息是 steering（并入上一轮执行的插话）。CLI 的 rewind 选择列表不含它们 */
  steer?: boolean;
  /**
   * 这一轮是 CLI 自己处理的本地命令（/compact、/model 等），不会产生模型回复。
   * 仍然建一轮（后续事件落在它上面，不污染上一轮），但确认没有任何模型内容时整轮不渲染（见 web 的 isHiddenTurn）。
   */
  local?: boolean;
  /** 本地 /compact 轮的压缩已完成（收到 compact_boundary / Compacted 输出）；轮可能因等后台任务仍未结束，但不再显示「正在压缩」 */
  compacted?: true;
  /** continue = 压缩后宿主自动发出的续接消息；idle-check = 闲置预压缩的看门狗消息；compact-check = 压缩前清单整理轮：都渲染成系统提示，不显示成用户气泡 */
  note?: 'continue' | 'idle-check' | 'compact-check';
  /** 用户消息正文（标签处为占位名，例如「比较 file1 和 folder1」） */
  userText: string;
  attachments: Attachment[];
  status: TurnStatus;
  /**
   * reducer 记录的最近一句模型文字（understanding 时为「正在理解问题」）。
   * 仅保留作内部状态，UI 不再显示：状态行措辞固定，由 UI 按 status 拼出（见 web 的 getStatusLine）。
   */
  statusText: string;
  /** 执行过程，按时间顺序（思考 / 文字 / 工具），展开区全部列出；不含正在写的 answer */
  steps: Step[];
  /**
   * 正在写的一段模型文字，流式期间实时增长；若之后出现工具调用则作为 TextStep 并入 steps 并清空。
   * 状态行下方显示：折叠时为 answer，空则取 steps 里最后一段文字；展开时只显示 answer。结束后留下的即最终答复。
   */
  answer: string;
  /** 本轮所有子代理，按启动顺序追加 */
  subagents: SubagentRun[];
  /** 本轮加载的技能，按加载顺序追加（子代理加载的在子代理自己的 turn 里）。旧数据可能没有 */
  skills?: SkillLoad[];
  startedAt: number;
  endedAt?: number;
  /** interrupted / error 时的一句原因 */
  reason?: string;
  /**
   * 本回合的 result 已到，但还有「等结果（awaited）」类后台任务（如子代理 / Monitor / gh run watch）在跑，
   * 整轮保持进行中，状态行展示等待中的任务；CLI 续轮有新内容或本轮结束时清掉。只出现在实时事件里。
   */
  waitingTasks?: BackgroundTaskInfo[];
  /**
   * 仍有「常驻（persistent）」类后台任务（如开发服务器）在运行，用于在本轮已完成时给出轻量提示。
   * 任务结束或新开一轮时移除。只出现在实时事件里。
   */
  persistentTasks?: BackgroundTaskInfo[];
}

/** 一次 API 请求的缓存命中情况（主线程；一条 assistant 消息 = 一次请求） */
export interface CachePoint {
  /** assistant message.id（去重用） */
  id: string;
  /** 所属轮的序号（回退时按它截断） */
  turn: number;
  /** 未命中缓存的输入 token */
  input: number;
  /** 写入缓存的 token（cache_creation_input_tokens） */
  create: number;
  /** 命中缓存的 token（cache_read_input_tokens） */
  read: number;
  /** 命中率 0–100 = read / (input + create + read) */
  rate: number;
  /** 这次请求的回复里调用的工具（tool_use id，按出现顺序）；没有调用工具时为空 */
  tools?: string[];
  /** 输出 token（流式期间可能先是部分值，同 id 后到的更大值覆盖）；旧数据没有 */
  output?: number;
  /** 这次请求的模型（message.model，原样）；旧数据没有 */
  model?: string;
  /** create 里写入 1 小时缓存的部分（usage.cache_creation.ephemeral_1h_input_tokens）；没有明细时不设 */
  create1h?: number;
  /** usage.speed === 'fast' */
  fast?: true;
  /** usage.inference_geo === 'us'（价格 ×1.1） */
  usGeo?: true;
  /**
   * 未缓存 / 写缓存 / 读缓存 / 输出的拆分是估算值：后端只报每次请求的总量与整轮合计（如 agy），
   * 按各次请求总量占比分摊整轮合计得到；总量本身是准的。UI 悬停时注明「按本轮合计估算」
   */
  estimated?: true;
  /**
   * 估算点里「已按本轮合计分摊过」的最终值（同 id 重发，仍带 estimated）：账本用它直接替换之前
   * 把整段上下文算进 input 的临时估算点，而不是两者取大
   */
  allocated?: true;
  /** 后端直接报的计费额（Kiro CLI：本轮消耗的 credits；它不报 token，token 字段都是 0） */
  credits?: number;
  /** 估算的上下文占用 token（后端不报 token、只报上下文百分比时用，如 Kiro CLI）：只给上下文展示，不计费 */
  contextTokens?: number;
  /** 请求完成时间（毫秒时间戳，取记录行 timestamp 或实时收到时间）；旧数据没有 */
  at?: number;
}

/** 一次会话压缩（compact_boundary）：只含主线程 */
export interface CompactMark {
  /** compact_boundary 的 uuid（去重用） */
  id: string;
  /** 发生在第几轮（回退时按它截断） */
  turn: number;
  trigger: 'auto' | 'manual';
  /** 压缩前 / 后的上下文 token（CLI 报告） */
  pre: number | null;
  post: number | null;
  afterEstimated?: boolean;
  /** 压缩耗时（毫秒） */
  durationMs: number | null;
  /** 压缩前最后一次请求的 CachePoint id（图上把标记画在它之后）；会话开头就压缩时为 null */
  after: string | null;
  /** 时间戳（毫秒） */
  at: number;
}

export interface SessionMeta {
  sessionId?: string;
  model?: string;
  cwd?: string;
  tools?: string[];
  slashCommands?: string[];
  skills?: string[];
  agents?: string[];
  mcpServers?: { name: string; status: string }[];
  /** 缓存命中率走势：每次 API 请求一个点（只含主线程，按 message.id 去重） */
  cache?: CachePoint[];
  /** 会话压缩记录（主线程，按发生顺序） */
  compactions?: CompactMark[];
  /** 最近一次 result 事件的 modelUsage（CLI 自己算的本进程累计花费，用来核对价格表）；只有实时会话有 */
  cliCost?: CliModelCost[];
}

export interface Conversation {
  turns: Turn[];
  meta: SessionMeta;
}
