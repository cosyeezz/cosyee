// 宿主自动标题：不再调用各 Agent CLI 原生标题生成，统一由宿主配置的「辅助模型 → 会话标题」路线生成，
// 并经由 rename_session / appendTitle 落盘到会话 transcript（custom-title）。
// 在用户消息被引擎接收后（该消息之后的第一个本轮事件：init / stream_event / assistant）立即检查：
// 会话仍没有任何标题且已配置辅助标题模型时，以清洗后的用户消息为素材生成标题，不等本轮跑完；每轮结束再兜底检查一次。
// 用户消息信息量不够时（带图片 / 视频；只发了 skill 没写参数；正文太短）
// 改为等 assistant 回复出 ASSISTANT_MIN 字正文或本轮结束再生成。
// 素材先清洗：@"路径" 引用换成 [图片] / [视频] / 文件名，斜杠命令只留参数——不让路径、文件名、skill 名进标题；
// 宿主代发的消息（cosyee_user 带 origin 或 source === 'system'，如压缩续轮、自动重试、重启 / 换账号续接、内部通知）不进素材、不触发生成。

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** 素材上限（字符） */
export const MATERIAL_MAX = 2000;
/** 每个会话（本后端进程生命周期内）最多主动尝试几次；模型回空 / 请求失败都算一次 */
export const MAX_ATTEMPTS = 3;
/** 单次标题生成的超时（毫秒） */
export const TITLE_TIMEOUT_MS = 60_000;
/** 素材最小长度参考（不足则视为信息量弱，等 assistant 回复后再生成） */
export const MIN_TEXT = 10;
/** 用户消息信息量不够时，等 assistant 正文攒到这么多字再生成 */
export const ASSISTANT_MIN = 200;
/** 清洗后的标题最大长度（字符） */
export const TITLE_MAX_LEN = 60;

/** 宿主标题生成系统提示词 */
export const TITLE_SYSTEM_PROMPT = [
  '你是会话标题生成器。根据给定的对话摘录生成一个简短准确的会话标题。',
  '要求：',
  '1. 语言与用户输入保持一致；',
  '2. 中文 4～18 字，英文 3～8 词；',
  '3. 只输出一行纯文本标题，不要引号、书名号、句号、“标题：”前缀、Markdown 标记或任何解释。',
].join('\n');

const WRAP_PAIRS: readonly [string, string][] = [
  ['"', '"'],
  ["'", "'"],
  ['“', '”'],
  ['‘', '’'],
  ['《', '》'],
  ['「', '」'],
  ['【', '】'],
  ['[', ']'],
  ['(', ')'],
  ['（', '）'],
  ['`', '`'],
];

/**
 * 清洗模型返回的会话标题：
 * 剥离 <think> 块、取首行非空文本、去掉常见前缀与成对包裹引号/书名号/括号、去掉末尾句号/分号、折叠空白并截断；
 * 清洗后长度不足 2 字符返回 null。
 */
export function cleanSessionTitle(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  let text = raw
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
    .replace(/<think\b[^>]*>[\s\S]*$/gi, '');
  const firstLine = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  if (!firstLine) return null;
  text = firstLine
    .replace(/^[#*\->\s]+/, '')
    .replace(/^(?:会话标题|标题|session\s*title|title)\s*[:：]\s*/i, '')
    .replace(/[。；;：:，,]+$/, '')
    .trim();
  let stripped = true;
  while (stripped && text.length >= 2) {
    stripped = false;
    for (const [open, close] of WRAP_PAIRS) {
      if (text.startsWith(open) && text.endsWith(close) && text.length > open.length + close.length) {
        text = text.slice(open.length, -close.length).replace(/[。；;：:，,]+$/, '').trim();
        stripped = true;
        break;
      }
    }
  }
  text = text
    .replace(/^(?:会话标题|标题|session\s*title|title)\s*[:：]\s*/i, '')
    .replace(/[。；;：:，,]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > TITLE_MAX_LEN) text = text.slice(0, TITLE_MAX_LEN).trim();
  return text.length >= 2 ? text : null;
}

export interface AutoTitleDeps {
  /** 是否启用（未配置辅助标题路线时返回 false，直接跳过且不消耗 attempts） */
  isEnabled?: () => boolean;
  /** 会话当前是否已有标题（用户标题或 ai-title）；读不到会话返回 null */
  hasTitle(id: string, cwd: string): Promise<boolean | null>;
  /** 会话首条真实用户消息（素材为空时兜底，例如重启后续聊、本进程没见过前面的对话） */
  firstPrompt(id: string, cwd: string): Promise<string | undefined>;
  /** 调用宿主辅助模型生成标题；返回 null 表示本次生成无效 */
  generateTitle(description: string, ctx: { sessionId: string; cwd: string; timeoutMs: number }): Promise<string | null>;
  /** 持久化标题（优先走 runner.request('rename_session')，否则回退 appendTitle）；返回是否写入成功 */
  saveTitle(id: string, cwd: string, title: string, runner?: TitleTarget): Promise<boolean>;
  /** 标题已写入：通知前端刷新列表 */
  onTitled(id: string, cwd: string): void;
}

/** 正在运行的会话进程里与标题写入相关的最小接口 */
export interface TitleTarget {
  readonly sessionId: string;
  readonly alive: boolean;
  request(subtype: string, extra?: Json, timeoutMs?: number): Promise<Json>;
}

interface State {
  material: string;
  attempts: number;
  done: boolean;
  busy: boolean;
  /** 刚收到一条用户消息，等 CLI 开始处理它时立即生成 */
  armed: boolean;
  /** 用户消息信息量不够：等 assistant 正文攒到 ASSISTANT_MIN 字（或本轮结束）再生成 */
  waiting: boolean;
  /** 素材里 assistant 正文的字数 */
  assistantChars: number;
}

/** CLI 已开始处理用户消息的标志事件（与 runner 判断回合开始的口径一致） */
function isTurnStart(e: unknown): boolean {
  const m = e as Json | null;
  if (!m || typeof m !== 'object') return false;
  return (m.type === 'system' && m.subtype === 'init') || m.type === 'stream_event' || m.type === 'assistant';
}

/** 从一个 CLI / 合成事件里取出可作素材的文本：用户发的消息（已清洗）+ assistant 的正文 */
export function eventText(e: unknown): string | null {
  const m = e as Json | null;
  if (!m || typeof m !== 'object') return null;
  if (m.type === 'cosyee_user') return typeof m.text === 'string' && !m.origin && m.source !== 'system' ? titleMaterial(m.text).text : null;
  if (m.type === 'assistant' && !m.parent_tool_use_id) {
    const c = m.message?.content;
    if (!Array.isArray(c)) return null;
    const parts = c.filter((b: Json) => b?.type === 'text' && typeof b.text === 'string').map((b: Json) => b.text as string);
    return parts.length ? parts.join('\n') : null;
  }
  return null;
}

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic', 'heif']);
const VIDEO_EXT = new Set(['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v']);
/** 与前端 composer 的引用格式一致：@"任意路径" 或 @/绝对路径、@~/、@C:\（到空白为止） */
const MENTION_RE = /(^|[\s(（[「“'])@(?:"([^\n]+?)"(?=$|[\s,.;:!?)\]，。；：！？）])|((?:[A-Za-z]:[\\/]|[\\/]|~[\\/])[^\s"]+))/g;
const PLACEHOLDER_RE = /\[(?:图片|视频)\]/g;

/** 一个路径引用在素材里的替代文字：图片 / 视频换成占位，其余取文件（夹）名 */
function mentionText(path: string): { text: string; media: boolean } {
  const base = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  if (IMAGE_EXT.has(ext)) return { text: '[图片]', media: true };
  if (VIDEO_EXT.has(ext)) return { text: '[视频]', media: true };
  return { text: base || path, media: false };
}

/**
 * 把一条用户消息清洗成标题素材：
 * - @"路径" 引用：图片 / 视频换成 [图片] / [视频]（标题模型看不到图，路径和 paste-xxx.png 这种文件名只会被当成标题），其余留文件名；
 * - 斜杠命令（"/skill 参数"）只留参数：skill 名不进标题，也避免 CLI 把素材识别成斜杠命令后要求来源是 human 而直接返回 null。
 * weak：信息量不够（带图片 / 视频，或去掉占位后不足 MIN_TEXT 字），应等 assistant 回复后再生成。
 */
export function titleMaterial(raw: string): { text: string; weak: boolean } {
  let media = false;
  let text = raw.replace(MENTION_RE, (_m, pre: string, quoted?: string, bare?: string) => {
    const r = mentionText((quoted ?? bare ?? '').trim());
    media ||= r.media;
    return pre + r.text;
  });
  const cmd = /^\s*\/[^\s/]+(?:\s+([\s\S]*))?$/.exec(text);
  if (cmd) text = cmd[1] ?? '';
  text = text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const plain = text.replace(PLACEHOLDER_RE, '').trim();
  return { text, weak: media || plain.length < MIN_TEXT };
}

export class AutoTitle {
  private states = new Map<string, State>();

  constructor(private readonly deps: AutoTitleDeps) {}

  private state(id: string): State {
    let s = this.states.get(id);
    if (!s) this.states.set(id, (s = { material: '', attempts: 0, done: false, busy: false, armed: false, waiting: false, assistantChars: 0 }));
    return s;
  }

  /**
   * 会话的每个事件都喂进来：攒素材；用户消息之后的第一个本轮事件到达时（CLI 已收到该消息、会话已建立）
   * 立即触发生成，不等本轮结束。用户消息信息量不够时改为等 assistant 正文攒够 ASSISTANT_MIN 字再触发。
   */
  observe(r: TitleTarget, cwd: string, e: unknown): void {
    const id = r.sessionId;
    this.collect(id, e);
    const s = this.state(id);
    if (s.done) return;
    const m = e as Json | null;
    if (m?.type === 'cosyee_user') {
      if (m.origin || m.source === 'system' || typeof m.text !== 'string') return; // 续轮 / 压缩 / 重试 / 续接等宿主发起的消息不算
      const mat = titleMaterial(m.text);
      // 已在等 assistant 回复的会话保持等待；否则看这条消息本身够不够
      if (!s.waiting && mat.weak) s.waiting = true;
      else if (!s.waiting) s.armed = true;
      return;
    }
    if (s.waiting) {
      if (s.assistantChars >= ASSISTANT_MIN || s.material.length >= MATERIAL_MAX) {
        s.waiting = false;
        void this.ensure(r, cwd, true);
      }
      return;
    }
    if (s.armed && isTurnStart(e)) {
      s.armed = false;
      void this.ensure(r, cwd, true);
    }
  }

  /** 每个事件都喂进来；只攒到 MATERIAL_MAX 为止（标题看开头就够） */
  collect(id: string, e: unknown): void {
    const s = this.state(id);
    if (s.done || s.material.length >= MATERIAL_MAX) return;
    const t = eventText(e)?.trim();
    if (!t) return;
    if ((e as Json).type === 'assistant') s.assistantChars += t.length;
    s.material = (s.material ? s.material + '\n\n' : '') + t;
    if (s.material.length > MATERIAL_MAX) s.material = s.material.slice(0, MATERIAL_MAX);
  }

  /**
   * 仍没有标题就通过宿主辅助模型生成一个并落盘。不抛错。
   * eager：首条消息刚被接收时调用——新会话的会话文件可能还没落盘（读不到），此时也当作“没有标题”。
   */
  async ensure(r: TitleTarget, cwd: string, eager = false): Promise<void> {
    const id = r.sessionId;
    const s = this.state(id);
    if (s.done || s.busy || s.attempts >= MAX_ATTEMPTS) return;
    if (this.deps.isEnabled && !this.deps.isEnabled()) return;
    s.busy = true;
    try {
      const has = await this.deps.hasTitle(id, cwd);
      if (has === true) {
        // 已有标题（用户改过名或已生成）
        s.done = true;
        return;
      }
      // 读不到会话文件：非 eager 时下一轮再看
      if (has === null && !eager) return;
      s.waiting = false; // 本轮结束的兜底：不再等 assistant 正文
      const description = s.material || titleMaterial((await this.deps.firstPrompt(id, cwd)) ?? '').text;
      if (!description) return;
      s.attempts++;
      const raw = await this.deps.generateTitle(description, { sessionId: id, cwd, timeoutMs: TITLE_TIMEOUT_MS });
      const title = typeof raw === 'string' ? cleanSessionTitle(raw) : null;
      if (!title) return;
      // 写前二次检查：防止生成期间用户刚好手动改名被覆盖
      if ((await this.deps.hasTitle(id, cwd)) === true) {
        s.done = true;
        s.material = '';
        return;
      }
      const saved = await this.deps.saveTitle(id, cwd, title, r);
      if (saved) {
        s.done = true;
        s.material = '';
        this.deps.onTitled(id, cwd);
      }
    } catch {
      /* 超时 / 模型出错：下一轮再试（受 MAX_ATTEMPTS 限制） */
    } finally {
      s.busy = false;
    }
  }

  /** 会话被删除等场景可清理状态 */
  forget(id: string): void {
    this.states.delete(id);
  }
}
