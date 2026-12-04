// 强制自动标题。CLI 自带的 ai-title 只在首条用户消息 >= 10 个字符时才生成（中文短句常常不够），
// 模型回空时只重试两次，之后整个进程都不再尝试，所以很多会话一直没有标题。
// 这里在用户消息被 CLI 接收后（该消息之后的第一个本轮事件：init / stream_event / assistant）立即检查：
// 会话仍没有任何标题（用户标题 / ai-title）就主动发 control_request generate_session_title（persist: true），
// 素材就是这条用户消息，不等这一轮跑完。每轮结束时再检查一次，作为失败后的重试。
// 用户消息信息量不够时（带图片 / 视频——标题模型只看文字，看不到图；只发了 skill 没写参数；正文太短）
// 改为等 assistant 回复出 ASSISTANT_MIN 字正文（通常已读完图、说清了要做什么）或本轮结束再生成。
// 素材先清洗：@"路径" 引用换成 [图片] / [视频] / 文件名，斜杠命令只留参数——不让路径、文件名、skill 名进标题；
// 宿主代发的消息（cosyee_user 带 origin 或 source === 'system'，如压缩续轮、自动重试、重启 / 换账号续接、内部通知）不进素材、不触发生成。
// CLI 用同一套提示词生成，并自己写入 ai-title
// （更新内存状态，不会被后续的元数据重写覆盖；已有标题或已有在途请求时直接返回那个结果）。

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** 素材上限（字符）：CLI 自己生成标题时也只取约 1000 字 */
export const MATERIAL_MAX = 2000;
/** 每个会话（本后端进程生命周期内）最多主动尝试几次；模型回空 / 请求失败都算一次 */
export const MAX_ATTEMPTS = 3;
/** generate_session_title 请求的超时（毫秒）：要调一次小模型 */
export const TITLE_TIMEOUT_MS = 60_000;
/** CLI 对素材的最小长度要求（不足直接返回 null，不调模型） */
export const MIN_TEXT = 10;
/** 用户消息信息量不够时，等 assistant 正文攒到这么多字再生成 */
export const ASSISTANT_MIN = 200;

export interface AutoTitleDeps {
  /** 会话当前是否已有标题（用户标题或 ai-title）；读不到会话返回 null */
  hasTitle(id: string, cwd: string): Promise<boolean | null>;
  /** 会话首条真实用户消息（素材为空时兜底，例如重启后续聊、本进程没见过前面的对话） */
  firstPrompt(id: string, cwd: string): Promise<string | undefined>;
  /** 标题已写入：通知前端刷新列表 */
  onTitled(id: string, cwd: string): void;
}

/** 正在运行的会话进程里能发 control_request 的那部分 */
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
   * 仍没有标题就让 CLI 生成一个。不抛错。
   * eager：首条消息刚被接收时调用——新会话的会话文件可能还没落盘（读不到），此时也当作“没有标题”。
   */
  async ensure(r: TitleTarget, cwd: string, eager = false): Promise<void> {
    const id = r.sessionId;
    const s = this.state(id);
    if (s.done || s.busy || s.attempts >= MAX_ATTEMPTS || !r.alive) return;
    s.busy = true;
    try {
      const has = await this.deps.hasTitle(id, cwd);
      if (has === true) {
        // 已有标题（CLI 自己生成了 / 用户改过名）
        s.done = true;
        return;
      }
      // 读不到会话文件：非 eager 时下一轮再看
      if (has === null && !eager) return;
      s.waiting = false; // 本轮结束的兜底：不再等 assistant 正文
      const description = s.material || titleMaterial((await this.deps.firstPrompt(id, cwd)) ?? '').text;
      if (!description || !r.alive) return;
      s.attempts++;
      const res = await r.request('generate_session_title', { description, persist: true }, TITLE_TIMEOUT_MS);
      const title = typeof res?.title === 'string' ? res.title.trim() : '';
      if (title) {
        s.done = true;
        s.material = '';
        this.deps.onTitled(id, cwd);
      }
    } catch {
      /* 进程退出 / 超时 / 模型出错：下一轮再试（受 MAX_ATTEMPTS 限制） */
    } finally {
      s.busy = false;
    }
  }

  /** 会话被删除等场景可清理状态 */
  forget(id: string): void {
    this.states.delete(id);
  }
}
