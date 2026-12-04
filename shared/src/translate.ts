// 选中翻译：在助手答复里选中文字点「翻译」，由全局配置的「翻译子代理」生成译文，
// 内嵌显示在选区最后一行所在块的下方，按会话保存（切换会话、重启后仍显示）。
import type { DelegateAccountGroup, DelegateBackendId, ReplySource } from './protocol.ts';

/** 译文目标语言：auto = 原文以中文为主译成英文，否则译成简体中文 */
export type TranslateLang = 'zh' | 'en';

/**
 * 翻译子代理路线：选一个账号类型 + 模型。翻译固定不带工具、skill、MCP、项目说明文件，不开思考。
 * model null = 用该账号类型的默认模型。
 */
export interface TranslateRoute {
  backend: DelegateBackendId;
  group: DelegateAccountGroup;
  model: string | null;
}

/**
 * 翻译设置（全局，上下文栏「全局设置 → 翻译」）。
 * GET /api/translate/config → TranslateState；POST /api/translate/config 提交 TranslateConfig → TranslateState。
 * 变化时服务端广播 WS { t: 'translate.state', state }。
 */
export interface TranslateConfig {
  /** null = 还没选翻译子代理（点「翻译」时提示去配置） */
  route: TranslateRoute | null;
  /** 常驻热进程（默认开）：配置好后预先启动并保持一个待命进程，请求毫秒级发出 */
  warm: boolean;
}

export const DEFAULT_TRANSLATE_CONFIG: TranslateConfig = { route: null, warm: true };

/**
 * 待命进程状态：off = 未配置或关闭常驻；starting = 正在启动；ready = 待命中；busy = 正在翻译；
 * error = 启动失败（error 为原因，下次请求会重试）。
 */
export type TranslateEngineStatus = 'off' | 'starting' | 'ready' | 'busy' | 'error';

export interface TranslateState {
  config: TranslateConfig;
  status: TranslateEngineStatus;
  error?: string;
  /** 实际使用的模型显示名（服务端解析默认模型后给出），未知不给 */
  modelLabel?: string;
}

/** 一条保存的译文。msgId / exact / prefix / suffix 与回复引用同口径，用于在答复里找回原文位置 */
export interface TranslationEntry extends ReplySource {
  id: string;
  lang: TranslateLang;
  /** 译文（Markdown 纯文本，前端按纯文本 + 换行显示） */
  text: string;
  /** 创建时间（毫秒） */
  at: number;
  /** 生成译文的模型显示名 */
  model?: string;
}

/** 原文所在轮的 msgId → 译文列表（按 at 升序） */
export type TranslationMap = Record<string, TranslationEntry[]>;

/**
 * POST /api/translate 请求体。响应为 NDJSON 流（Content-Type: application/x-ndjson），每行一个 TranslateEvent；
 * 客户端中止请求即取消翻译（不保存）。完成时服务端已把 entry 写入该会话的译文表。
 * 同一 (msgId, exact, prefix, suffix) 再翻译会替换旧条目（沿用旧 id）。
 */
export interface TranslateRequest {
  sessionId: string;
  /** 会话 cwd（与其它会话级接口一致，用于校验会话存在；可省略） */
  cwd?: string;
  source: ReplySource;
  /** 缺省 = auto */
  lang?: TranslateLang | 'auto';
}

export type TranslateEvent =
  /** 已解析目标语言、开始生成 */
  | { type: 'start'; lang: TranslateLang; model?: string }
  /** 新增的一段译文（追加） */
  | { type: 'delta'; text: string }
  | { type: 'done'; entry: TranslationEntry }
  | { type: 'error'; message: string };

/** 原文以中文为主（CJK 字符占非空白字符 30% 以上）→ en，否则 zh */
export function autoTargetLang(text: string): TranslateLang {
  const chars = text.replace(/\s+/g, '');
  if (!chars) return 'zh';
  const cjk = chars.match(/[㐀-鿿豈-﫿]/g)?.length ?? 0;
  return cjk / chars.length >= 0.3 ? 'en' : 'zh';
}
