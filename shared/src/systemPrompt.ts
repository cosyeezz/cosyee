// 会话「系统提示词」查看：主会话取 CLI 落盘的实际请求形状，委派会话取组装时存档的各段。
// 服务端负责切段并附中文说明，前端只负责展示。

/** 段落来源 */
export type SpSource =
  /** CLI 内置（不可改） */
  | 'cli'
  /** 本应用追加的规则（路径约定、模式、委派指引、子代理角色、系统说明等） */
  | 'app'
  /** 用户自己的全局偏好 / 回复精简模式 */
  | 'user'
  /** 随首条消息发送的环境上下文（委派） */
  | 'context'
  /** 按名注入的 skill 正文（委派） */
  | 'skill';

export interface SpSegment {
  /** 稳定 id，用于目录定位，如 `cli:harness`、`app:path`、`skill:cosyee:hello` */
  id: string;
  /** 中文标题 */
  title: string;
  /** 原文里的小标题（英文段才有，如 `# Harness`） */
  heading?: string;
  source: SpSource;
  /** 主要语言 */
  lang: 'en' | 'zh';
  /** 中文说明：英文段必有（未收录的写「暂无中文说明」），中文段可省略 */
  descZh?: string;
  /** 原文 */
  text: string;
  /** 这一段在版本全文（SystemPromptVersion.text）里的起始位置 */
  start: number;
  /** 发送通道：system = 系统提示，message = 拼在首条消息前 */
  channel: 'system' | 'message';
}

export interface SystemPromptVersion {
  /** 内容哈希（主会话为 CLI 的 shapeHash） */
  hash: string;
  /** 这一版首次出现的时间（ms），未知为 null */
  at: number | null;
  segments: SpSegment[];
  /** 全文原样（主会话 = 实际发出的系统文本；委派 = 组装时的系统提示，随首条消息的段接在后面） */
  text: string;
  /** 全部原文字符数 */
  chars: number;
}

export interface SystemPromptView {
  kind: 'main' | 'delegate';
  /**
   * recorded：取自实际发出的请求（完整，含 CLI 内置）；
   * assembled：取自本应用组装时的存档（不含后端 CLI 自带部分）；
   * reconstructed：没有记录，按当前配置重新拼出（不含 CLI 内置部分）；
   * none：没有任何可显示的内容（如旧的委派记录）。
   */
  status: 'recorded' | 'assembled' | 'reconstructed' | 'none';
  /** 给用户看的一句话说明（如「CLI 内置部分未记录」「codex 后端自带的系统提示不在其中」） */
  note?: string;
  /** 委派后端名（委派才有） */
  backend?: string;
  /** 按时间先后，最后一个是当前版本 */
  versions: SystemPromptVersion[];
}

export type PromptSourceKind = 'factory' | 'user' | 'code' | 'backend';
export type PromptEditable = 'evolve' | 'direct' | 'code' | 'backend';
export interface PromptSegment {
  id: string;
  title: string;
  text: string;
  source: { kind: PromptSourceKind; ref: string };
  condition?: string;
  editable: PromptEditable;
}

/* ───── 自我优化面板「Prompt」页预览（GET /api/evolve/prompt-preview） ───── */

/** 预览段：在拼装段之上附所属的自我优化对象（有对象的段可看上报问题、发起优化） */
export interface PreviewSegment extends PromptSegment {
  target?: string;
}
/** 主会话里本应用注册的 MCP 工具描述 */
export interface PreviewTool {
  name: string;
  description: string;
  /** Declared parameters only, not evidence of registration or current authorization. */
  parameters?: Array<{ name: string; description: string; required: boolean }>;
  target?: string;
  condition?: string;
}
export interface MainPromptPreview {
  view: 'main';
  /** 后端自带部分只写一句说明 */
  backendNote: string;
  segments: PreviewSegment[];
  tools: PreviewTool[];
}
export interface DelegatePromptPreview {
  view: 'sub';
  backend: string;
  agent: string;
  /** 系统提示走哪条通道；message=true 时拼在首条消息前 */
  channel: { text: string; message: boolean };
  segments: PreviewSegment[];
  /** 首条消息的组成（只列结构不填内容） */
  firstMessage: { id: string; title: string; note?: string }[];
  backends: string[];
  agents: { name: string; description: string }[];
}
export interface GlobalPromptPreview {
  view: 'pref';
  /** 主会话收到的用户偏好块（readGlobalInjection('main')） */
  main: string;
  /** 子代理收到的用户偏好块（readGlobalInjection('sub')） */
  sub: string;
}
export type PromptPreview = MainPromptPreview | DelegatePromptPreview | GlobalPromptPreview;
