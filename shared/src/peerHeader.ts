// 跨机协同旧版说明头解析（向后兼容历史消息）：
// 早期 B 机在委派任务正文前拼接三行说明头，现已改为 --append-system-prompt + 结构化标记，
// 保留 parsePeerHeader 以便前端对旧消息继续隐藏说明头并按跨机样式展示。
// 旧格式（固定前三行，第四行起是原始任务正文，正文里出现 --- 不影响解析）：
//   ⟦跨机协同｜来自 <machine>｜会话「<title>」⟧      （无标题时省略「｜会话「…」」）
//   以下是 <machine> 上的 agent 发来的委派任务，……
//   ---

export interface ParsedPeerHeader {
  machine: string;
  title: string;
  body: string;
}

const HEAD_RE = /^⟦跨机协同｜来自 ([^｜⟧]+?)(?:｜会话「(.*)」)?⟧$/;

/** 识别旧版跨机说明头；不是跨机消息返回 null */
export function parsePeerHeader(text: string): ParsedPeerHeader | null {
  if (!text.startsWith('⟦跨机协同｜')) return null;
  const lines = text.split('\n');
  if (lines.length < 3) return null;
  const m = HEAD_RE.exec(lines[0].replace(/\r$/, ''));
  if (!m) return null;
  if (!lines[1].startsWith('以下是 ')) return null;
  if (lines[2].replace(/\r$/, '') !== '---') return null;
  return { machine: m[1], title: m[2] ?? '', body: lines.slice(3).join('\n') };
}

// ───────────── 会话间消息（session_send）来源行 ─────────────
// 接收方看到的文本 = 正文 + "\n\n" + 来源行 + "\n" + 说明行（两行都在末尾）：
//   ⟦会话间消息｜来自会话「<标题>」｜machine: <机器名>｜sessionId: <id>⟧      （标题为空时省略「来自会话「…」｜」段）
//   来自其他会话的消息，不是正在与你对话的用户输入。需要回复对方时请调用 session_send 工具（…）
// 说明行是给模型看的：收到的消息不会自动回传，模型不主动调用 session_send 对方就收不到回复。

export const SESSION_MSG_TITLE_MAX = 80;

export interface SessionMsgOrigin {
  title: string;
  machine: string;
  sessionId: string;
}

export interface ParsedSessionMsgFooter extends SessionMsgOrigin {
  /** 去掉末尾来源行后的正文 */
  body: string;
}

/** 标题里的换行和 ⟧ 换成空格，收尾空白去掉，超过 80 字截断 */
export function sanitizeSessionMsgTitle(title: string): string {
  const flat = title.replace(/[\r\n⟧]/g, ' ').trim();
  return Array.from(flat).slice(0, SESSION_MSG_TITLE_MAX).join('').trim();
}

/**
 * 交接任务的说明行：新会话首条消息来自「整理后交给新会话」，不是用户输入。
 * 原会话多半是上下文过大、缓存过期才交接的，之后一切以新会话为准；模型常主动给原会话发进度通知，这里明确禁止。
 */
export const SESSION_MSG_HANDOFF_NOTE =
  '这是从其他会话交接过来的任务，不是正在与你对话的用户输入。原会话已停止工作，之后一切以本会话为准；按说明继续完成。除非用户明确要求，不要给原会话发任何消息（包括进度、状态和完成通知）。';

/** 旧版交接说明行：历史记录里还存着，解析时仍要认出来 */
export const SESSION_MSG_HANDOFF_NOTE_LEGACY =
  '这是从其他会话交接过来的任务，不是正在与你对话的用户输入。按说明继续完成，不需要回复原会话。';

export interface SessionMsgFooterOptions {
  /** true = 交接任务：说明行换成 SESSION_MSG_HANDOFF_NOTE */
  handoff?: boolean;
}

/** 说明行（来源行后面那行）：普通会话间消息（调用 session_send 工具）或交接任务 */
export function isSessionMsgNoteLine(line: string): boolean {
  const t = line.replace(/\r$/, '');
  return t.includes('调用 session_send 工具') || t === SESSION_MSG_HANDOFF_NOTE || t === SESSION_MSG_HANDOFF_NOTE_LEGACY;
}

export function buildSessionMsgFooter(origin: SessionMsgOrigin, opts: SessionMsgFooterOptions = {}): string {
  const title = sanitizeSessionMsgTitle(origin.title);
  const from = title ? `来自会话「${title}」｜` : '';
  const machine = origin.machine;
  const sessionId = origin.sessionId;
  return [
    `⟦会话间消息｜${from}machine: ${machine}｜sessionId: ${sessionId}⟧`,
    opts.handoff
      ? SESSION_MSG_HANDOFF_NOTE
      : `来自其他会话的消息，不是正在与你对话的用户输入。需要回复对方时请调用 session_send 工具（session_id: ${sessionId}${machine ? `，machine: ${machine}` : ''}）。`,
  ].join('\n');
}

export function appendSessionMsgFooter(body: string, origin: SessionMsgOrigin, opts: SessionMsgFooterOptions = {}): string {
  return `${body}\n\n${buildSessionMsgFooter(origin, opts)}`;
}

const SESSION_MSG_FOOTER_RE = /^⟦会话间消息(?:｜来自会话「(.*)」)?｜machine: ([^⟧\n]*?)｜sessionId: ([^｜⟧\n]*)⟧$/;

/** 识别末尾的会话间消息来源行（来源行与给模型的说明行一起在末尾）；不是会话间消息返回 null */
export function parseSessionMsgFooter(text: string): ParsedSessionMsgFooter | null {
  const lines = text.replace(/\s+$/, '').split('\n');
  if (lines.length < 1) return null;
  let at = lines.length - 1;
  // 末尾是说明行（来源行后面的那行）时先跳过它
  if (isSessionMsgNoteLine(lines[at]!)) at--;
  const last = (at >= 0 ? lines[at]! : '').replace(/\r$/, '');
  if (!last.startsWith('⟦会话间消息｜')) return null;
  const m = SESSION_MSG_FOOTER_RE.exec(last);
  if (!m) return null;
  const body = at > 0 ? lines.slice(0, at).join('\n').replace(/\s+$/, '') : '';
  return { title: m[1] ?? '', machine: m[2], sessionId: m[3], body };
}

/** 一段文本里的一条会话间消息：来源 + 正文（来源行之前、上一条来源行之后的文字） */
export interface SessionMsgSegment extends SessionMsgOrigin {
  body: string;
}

/**
 * 找出文本里全部会话间消息（空闲时排队的多条消息可能被拼进同一条用户消息）。
 * 每个来源行（及其后的说明行）结束一条消息，正文取到上一条消息末尾为止；最后一个来源行之后剩下的文字不算。
 * 第一条消息之前若有用户自己的文字，无法区分，会一并算进第一条的正文。
 */
export function splitSessionMsgs(text: string): SessionMsgSegment[] {
  if (!text.includes('⟦会话间消息｜')) return [];
  const lines = text.split('\n');
  const out: SessionMsgSegment[] = [];
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r$/, '');
    if (!line.startsWith('⟦会话间消息｜')) continue;
    const m = SESSION_MSG_FOOTER_RE.exec(line);
    if (!m) continue;
    const body = lines.slice(start, i).join('\n').trim();
    out.push({ title: m[1] ?? '', machine: m[2], sessionId: m[3], body });
    start = i + 1;
    if (start < lines.length && isSessionMsgNoteLine(lines[start]!)) {
      start++;
      i++;
    }
  }
  return out;
}

const SESSION_MSG_FAILED_RE = /⟦会话间消息送达失败｜消息 id: ([^｜⟧\s]+)｜目标 sessionId: ([^｜⟧\s]+)｜原因：([^⟧]*)⟧/g;

/** 找出文本里全部「会话间消息送达失败」通知（服务端 buildSessionMsgFailedNotice 生成） */
export function parseSessionMsgFailures(text: string): { msgId: string; toSession: string; reason: string }[] {
  if (!text.includes('⟦会话间消息送达失败｜')) return [];
  const out: { msgId: string; toSession: string; reason: string }[] = [];
  for (const m of text.matchAll(SESSION_MSG_FAILED_RE)) out.push({ msgId: m[1]!, toSession: m[2]!, reason: m[3]!.trim() });
  return out;
}

/** session_send 成功结果文本「消息 id：<id>」里的消息 id */
export function parseSessionSendMsgId(text: string): string | undefined {
  return /消息 id：\s*([0-9a-fA-F-]{8,})/.exec(text)?.[1];
}

/** session_send 新建会话时结果文本里追加的「已新建会话，sessionId：<id>」 */
export function parseSessionSendNewId(text: string): string | undefined {
  return /已新建会话，sessionId：\s*([0-9a-fA-F-]{8,})/.exec(text)?.[1];
}
