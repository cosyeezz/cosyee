// 跨机协同说明头：B 机把 A 发来的委派任务交给模型前，在正文前加三行说明；
// 前端据此识别「来自其它机器的用户消息」，隐藏说明头、改用跨机样式显示。
// 格式（固定前三行，第四行起是原始任务正文，正文里出现 --- 不影响解析）：
//   ⟦跨机协同｜来自 <machine>｜会话「<title>」⟧      （无标题时省略「｜会话「…」」）
//   以下是 <machine> 上的 agent 发来的委派任务，……
//   ---

export interface PeerHeaderOrigin {
  machine: string;
  title?: string;
}

export interface ParsedPeerHeader {
  machine: string;
  title: string;
  body: string;
}

const HEAD_RE = /^⟦跨机协同｜来自 ([^｜⟧]+?)(?:｜会话「(.*)」)?⟧$/;

export function formatPeerHeader(origin: PeerHeaderOrigin, prompt: string): string {
  const machine = origin.machine.trim();
  const title = origin.title?.trim() ?? '';
  const originPart = title ? `｜会话「${title}」` : '';
  return [
    `⟦跨机协同｜来自 ${machine}${originPart}⟧`,
    `以下是 ${machine} 上的 agent 发来的委派任务，不是用户本人输入。请在本机环境里处理；你这一轮的最后一条回复会自动作为结果送回对方，请在结尾给出完整结论。`,
    '---',
    prompt,
  ].join('\n');
}

/** 识别跨机说明头；不是跨机消息返回 null */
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
