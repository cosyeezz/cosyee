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
