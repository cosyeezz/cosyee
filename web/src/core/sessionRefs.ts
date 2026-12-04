// 会话 id 识别（纯函数）：文本里出现的本机已知会话的完整 sessionId → 「会话标题 + 复制按钮」。
// 两种写法都认：
//   - 裸的完整 UUID：3f2a…-…（前后不能紧贴字母数字、- 或 _）
//   - 输入框会话芯片发送出去的文字：会话「<标题>」（sessionId: <id>），整段当作一个会话标识（标题不重复显示）
// 查不到标题的 id（已删除、别的机器上的、随便一个 UUID）保持原样；围栏代码块与行内代码里的不识别。
// 会话流 markdown（remarkSessionRefs）只用 scanSessionRefs 找候选（代码节点已由语法树排除），由组件再查标题。

/** 按会话 id 查标题；查不到或标题为空返回 undefined / null / '' */
export type SessionTitleLookup = (id: string) => string | null | undefined;

export interface SessionRefMatch {
  start: number;
  end: number;
  id: string;
  /** 原文（查不到标题时原样显示） */
  raw: string;
}

export type SessionRefSeg =
  | { kind: 'text'; text: string }
  | { kind: 'ref'; id: string; title: string; raw: string };

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
// 第一支：会话「标题」（sessionId: id）；第二支：裸 UUID
const REF_RE = new RegExp(`会话「([^\\n]{0,200}?)」（sessionId:\\s*(${UUID})）|(?<![0-9A-Za-z_-])(${UUID})(?![0-9A-Za-z_-])`, 'g');

/** 输入框会话芯片发送给模型时还原成的文字 */
export function sessionRefText(title: string, id: string): string {
  return `会话「${title}」（sessionId: ${id}）`;
}

/** 找出一段（不含代码的）文本里所有会话 id 候选，不查标题 */
export function scanSessionRefs(text: string): SessionRefMatch[] {
  if (!text.includes('-')) return [];
  const out: SessionRefMatch[] = [];
  for (const m of text.matchAll(REF_RE)) {
    const id = m[2] ?? m[3]!;
    out.push({ start: m.index!, end: m.index! + m[0].length, id, raw: m[0] });
  }
  return out;
}

/** 查标题：先按原样，再按小写（会话 id 都是小写 UUID）；空白标题算查不到 */
export function resolveSessionTitle(id: string, lookup: SessionTitleLookup | undefined): string | null {
  if (!lookup) return null;
  const t = lookup(id) ?? (id !== id.toLowerCase() ? lookup(id.toLowerCase()) : undefined);
  const s = t?.trim();
  return s ? s : null;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** 一行里不在行内代码里的区间 [from, to)（相对整段文本的偏移） */
function plainRanges(line: string, base: number, out: [number, number][]): void {
  let i = 0;
  let plain = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      i++;
      continue;
    }
    let k = i;
    while (line[k] === '`') k++;
    const mark = line.slice(i, k);
    const close = line.indexOf(mark, k);
    if (close !== -1 && line[close + mark.length] !== '`') {
      if (i > plain) out.push([base + plain, base + i]);
      i = plain = close + mark.length;
    } else {
      i = k;
    }
  }
  if (line.length > plain) out.push([base + plain, base + line.length]);
}

/** 整段 Markdown 文本里不在围栏代码块 / 行内代码里的区间 */
function markdownPlainRanges(text: string): [number, number][] {
  const out: [number, number][] = [];
  let fence: { ch: string; len: number } | null = null;
  let pos = 0;
  for (const line of text.split('\n')) {
    const m = FENCE.exec(line);
    if (fence) {
      if (m && m[1][0] === fence.ch && m[1].length >= fence.len && m[2].trim() === '') fence = null;
    } else if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      fence = { ch: m[1][0], len: m[1].length };
    } else {
      plainRanges(line, pos, out);
    }
    pos += line.length + 1;
  }
  return out;
}

/**
 * 文本 + 已知会话表 → 片段（文字 / 会话标识）。按 Markdown 规则跳过围栏代码块和行内代码；
 * 查不到标题的候选留在文字里。没有会话标识时返回单个文字片段（空串返回 []）。
 */
export function splitSessionRefs(text: string, lookup: SessionTitleLookup | undefined): SessionRefSeg[] {
  const refs = lookup ? findSessionRefs(text, lookup) : [];
  const out: SessionRefSeg[] = [];
  let pos = 0;
  for (const r of refs) {
    if (r.start > pos) out.push({ kind: 'text', text: text.slice(pos, r.start) });
    out.push({ kind: 'ref', id: r.id, title: r.title, raw: r.raw });
    pos = r.end;
  }
  if (pos < text.length) out.push({ kind: 'text', text: text.slice(pos) });
  return out;
}

/** 同 splitSessionRefs，返回带偏移的命中（输入框按偏移把文字换成芯片） */
export function findSessionRefs(text: string, lookup: SessionTitleLookup): (SessionRefMatch & { title: string })[] {
  if (!text.includes('-')) return [];
  const out: (SessionRefMatch & { title: string })[] = [];
  for (const [from, to] of markdownPlainRanges(text)) {
    for (const m of scanSessionRefs(text.slice(from, to))) {
      const title = resolveSessionTitle(m.id, lookup);
      if (!title) continue;
      out.push({ ...m, start: from + m.start, end: from + m.end, title });
    }
  }
  return out;
}
