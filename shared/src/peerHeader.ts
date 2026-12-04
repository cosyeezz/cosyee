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
// 接收方看到的文本 = 正文 + "\n\n" + 来源行（来源行在末尾）：
//   ⟦会话间消息｜来自会话「<标题>」｜machine: <机器名>｜sessionId: <id>⟧      （标题为空时省略「来自会话「…」｜」段）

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

export function buildSessionMsgFooter(origin: SessionMsgOrigin): string {
  const title = sanitizeSessionMsgTitle(origin.title);
  const from = title ? `来自会话「${title}」｜` : '';
  return `⟦会话间消息｜${from}machine: ${origin.machine}｜sessionId: ${origin.sessionId}⟧`;
}

export function appendSessionMsgFooter(body: string, origin: SessionMsgOrigin): string {
  return `${body}\n\n${buildSessionMsgFooter(origin)}`;
}

const SESSION_MSG_FOOTER_RE = /^⟦会话间消息(?:｜来自会话「(.*)」)?｜machine: ([^⟧\n]*?)｜sessionId: ([^｜⟧\n]*)⟧$/;

/** 识别末尾的会话间消息来源行；不是会话间消息返回 null */
export function parseSessionMsgFooter(text: string): ParsedSessionMsgFooter | null {
  const trimmed = text.replace(/\s+$/, '');
  const at = trimmed.lastIndexOf('\n');
  const last = (at >= 0 ? trimmed.slice(at + 1) : trimmed).replace(/\r$/, '');
  if (!last.startsWith('⟦会话间消息｜')) return null;
  const m = SESSION_MSG_FOOTER_RE.exec(last);
  if (!m) return null;
  const body = at >= 0 ? trimmed.slice(0, at).replace(/\s+$/, '') : '';
  return { title: m[1] ?? '', machine: m[2], sessionId: m[3], body };
}
