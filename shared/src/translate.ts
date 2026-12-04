// 选中翻译：在助手答复里选中文字点「翻译」，由全局配置的「翻译子代理」生成译文，
// 内嵌显示在选区最后一行所在块的下方，按会话保存（切换会话、重启后仍显示）。
import type { DelegateAccountGroup, DelegateBackendId, ReplySource } from './protocol.ts';

/** 可选的译文语言（设置里的「译成」「原文已是该语言时译成」都从这里选） */
export const TRANSLATE_LANGS = [
  { code: 'zh', label: '简体中文', name: '简体中文' },
  { code: 'zh-TW', label: '繁體中文', name: '繁體中文' },
  { code: 'en', label: 'English', name: 'English' },
  { code: 'ja', label: '日本語', name: '日本語（Japanese）' },
  { code: 'ko', label: '한국어', name: '한국어（Korean）' },
  { code: 'fr', label: 'Français', name: 'Français（French）' },
  { code: 'de', label: 'Deutsch', name: 'Deutsch（German）' },
  { code: 'es', label: 'Español', name: 'Español（Spanish）' },
  { code: 'pt', label: 'Português', name: 'Português（Portuguese）' },
  { code: 'it', label: 'Italiano', name: 'Italiano（Italian）' },
  { code: 'ru', label: 'Русский', name: 'Русский（Russian）' },
  { code: 'vi', label: 'Tiếng Việt', name: 'Tiếng Việt（Vietnamese）' },
] as const;

export type TranslateLang = (typeof TRANSLATE_LANGS)[number]['code'];

export function isTranslateLang(v: unknown): v is TranslateLang {
  return TRANSLATE_LANGS.some((l) => l.code === v);
}

/** 界面显示名（语言自称）；未知代码原样返回 */
export function translateLangLabel(code: string): string {
  return TRANSLATE_LANGS.find((l) => l.code === code)?.label ?? code;
}

/** 写进提示词的语言名 */
export function translateLangName(code: TranslateLang): string {
  return TRANSLATE_LANGS.find((l) => l.code === code)?.name ?? code;
}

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
  /** 译成哪种语言（默认简体中文） */
  target: TranslateLang;
  /** 原文已经是 target 时改译成哪种语言（默认 English）；与 target 相同时视为 English */
  alt: TranslateLang;
}

export const DEFAULT_TRANSLATE_CONFIG: TranslateConfig = { route: null, warm: true, target: 'zh', alt: 'en' };

/** 深拷贝一份翻译设置 */
export function copyTranslateConfig(c: TranslateConfig): TranslateConfig {
  return { route: c.route ? { ...c.route } : null, warm: c.warm, target: c.target, alt: c.alt };
}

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
  /** 缺省 = auto（按设置的 target / alt 与原文语言决定） */
  lang?: TranslateLang | 'auto';
}

export type TranslateEvent =
  /** 已解析目标语言、开始生成 */
  | { type: 'start'; lang: TranslateLang; model?: string }
  /** 新增的一段译文（追加） */
  | { type: 'delta'; text: string }
  | { type: 'done'; entry: TranslationEntry }
  | { type: 'error'; message: string }
  /** 账号额度用尽，换下一个账号重试（还没输出译文时才会发生；前端只做提示，不保存） */
  | { type: 'switch'; message: string };

// ---- 原文语言粗判：只用于决定「原文是不是已经是目标语言」 ----

const LATIN_STOPWORDS: Record<string, readonly string[]> = {
  en: ['the', 'and', 'is', 'are', 'of', 'to', 'in', 'that', 'it', 'for', 'with', 'this', 'you', 'not', 'be', 'was', 'on', 'as', 'have', 'can'],
  fr: ['le', 'la', 'les', 'des', 'et', 'est', 'une', 'un', 'du', 'que', 'pour', 'dans', 'pas', 'avec', 'sur', 'ce', 'qui', 'au', 'vous', 'nous'],
  de: ['der', 'die', 'das', 'und', 'ist', 'nicht', 'ein', 'eine', 'zu', 'mit', 'den', 'von', 'sich', 'auch', 'auf', 'für', 'dem', 'es', 'ich', 'wir'],
  es: ['el', 'los', 'las', 'del', 'que', 'y', 'es', 'una', 'por', 'con', 'para', 'no', 'se', 'como', 'más', 'pero', 'lo', 'al', 'está', 'muy'],
  pt: ['o', 'os', 'as', 'do', 'da', 'dos', 'das', 'que', 'e', 'é', 'um', 'uma', 'não', 'para', 'com', 'em', 'se', 'mais', 'você', 'isso'],
  it: ['il', 'gli', 'della', 'che', 'di', 'e', 'è', 'un', 'una', 'per', 'non', 'con', 'sono', 'del', 'lo', 'nel', 'alla', 'anche', 'questo', 'più'],
};
const STOP_SETS = Object.entries(LATIN_STOPWORDS).map(([code, words]) => [code as TranslateLang, new Set(words)] as const);
// 简繁各取一批只在一边出现的常用字
const SIMPLIFIED_ONLY = /[这们说时会过还个来为对没发问题动经让给开关进实现应该样当么与从车东门长见点书话机间认听写转边运处]/g;
const TRADITIONAL_ONLY = /[這們說時會過還個來為對沒發問題動經讓給開關進實現應該樣當麼與從車東門長見點書話機間認聽寫轉邊運處]/g;

/** 粗判原文语言；判断不出（如纯代码、符号）返回 null */
export function detectTranslateLang(text: string): TranslateLang | null {
  const letters = text.match(/\p{L}/gu);
  if (!letters || letters.length === 0) return null;
  const n = letters.length;
  const count = (re: RegExp) => text.match(re)?.length ?? 0;
  const han = count(/\p{Script=Han}/gu);
  const kana = count(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu);
  const hangul = count(/\p{Script=Hangul}/gu);
  if (kana / n >= 0.05 && (han + kana) / n >= 0.3) return 'ja';
  if (hangul / n >= 0.3) return 'ko';
  if (han / n >= 0.3) return count(TRADITIONAL_ONLY) > count(SIMPLIFIED_ONLY) ? 'zh-TW' : 'zh';
  if (count(/\p{Script=Cyrillic}/gu) / n >= 0.5) return 'ru';
  if (count(/\p{Script=Latin}/gu) / n < 0.5) return null;
  if (count(/[ăắằẳẵặấầẩẫậđếềểễệốồổỗộơớờởỡợưứừửữựạảẹẻẽịỉọỏụủỳỷỹỵ]/giu) / n >= 0.03) return 'vi';
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  let best: TranslateLang | null = null;
  let bestHits = 0;
  for (const [code, set] of STOP_SETS) {
    let hits = 0;
    for (const w of words) if (set.has(w)) hits++;
    if (hits > bestHits) { best = code; bestHits = hits; }
  }
  return best;
}

/** 同一种语言的不同写法（简繁）在判断「原文已是目标语言」时算同一种 */
const langFamily = (l: TranslateLang): string => (l === 'zh-TW' ? 'zh' : l);

/**
 * auto 模式的目标语言：原文已是 target（同语系）→ 译成 alt（alt 与 target 同语系时译成 English，
 * target 本身是 English 时译成简体中文），否则译成 target。
 */
export function resolveTargetLang(text: string, target: TranslateLang, alt: TranslateLang): TranslateLang {
  const src = detectTranslateLang(text);
  if (!src || langFamily(src) !== langFamily(target)) return target;
  if (langFamily(alt) !== langFamily(target)) return alt;
  return langFamily(target) === 'en' ? 'zh' : 'en';
}
