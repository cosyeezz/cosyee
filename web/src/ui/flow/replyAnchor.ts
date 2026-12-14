// 在助手回答的 DOM（.cz-flow__answer）里按 ReplySource 定位原文并返回 DOM Range。
// 支持 prefix / suffix 消除重复文字歧义，并对选区 toString 与 textContent 之间的空白 / 换行差异做规范化。
import type { ReplySource, Turn } from '@cosyee/shared';

interface TextSegment {
  node: Text;
  start: number;
  end: number;
}

interface NormalizedText {
  norm: string;
  /** norm[i] 对应 raw 的起始下标 */
  startMap: number[];
  /** norm[i] 对应 raw 的结束下标（不含） */
  endMap: number[];
}

const WS = /\s/;

/** 内嵌译文块（AnswerTranslations 插进答复里的节点）带这个属性：定位原文、计算选区上下文时跳过 */
export const TRANSLATION_HOST_ATTR = 'data-cz-translation';
const TRANSLATION_HOST_SEL = `[${TRANSLATION_HOST_ATTR}]`;

/** 收集容器内全部文本节点（不含内嵌译文）及其在拼接原文中的偏移 */
function collectText(root: Element): { raw: string; segments: TextSegment[] } {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest(TRANSLATION_HOST_SEL) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const segments: TextSegment[] = [];
  let raw = '';
  let cur: Node | null;
  while ((cur = walker.nextNode())) {
    const t = cur as Text;
    const data = t.data;
    if (!data) continue;
    const start = raw.length;
    raw += data;
    segments.push({ node: t, start, end: raw.length });
  }
  return { raw, segments };
}

/** 策略 1：把连续空白（含换行、制表、不间断空格）折叠成单个空格，保留原字符下标映射 */
function normalizeCollapsed(raw: string): NormalizedText {
  let norm = '';
  const startMap: number[] = [];
  const endMap: number[] = [];
  let i = 0;
  while (i < raw.length) {
    if (WS.test(raw[i]!)) {
      const start = i;
      while (i < raw.length && WS.test(raw[i]!)) i++;
      norm += ' ';
      startMap.push(start);
      endMap.push(i);
    } else {
      norm += raw[i]!;
      startMap.push(i);
      endMap.push(i + 1);
      i++;
    }
  }
  return { norm, startMap, endMap };
}

/** 策略 2（兜底）：去掉全部空白，处理跨块选区 toString 插入换行但 textContent 无空格的情况 */
function normalizeStripped(raw: string): NormalizedText {
  let norm = '';
  const startMap: number[] = [];
  const endMap: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (WS.test(raw[i]!)) continue;
    norm += raw[i]!;
    startMap.push(i);
    endMap.push(i + 1);
  }
  return { norm, startMap, endMap };
}

function collapseStr(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function stripStr(s: string): string {
  return s.replace(/\s+/g, '');
}

/** 计算 a 末尾与 b 末尾的最长公共后缀长度 */
function commonSuffixLen(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let k = 0;
  while (k < max && a[a.length - 1 - k] === b[b.length - 1 - k]) k++;
  return k;
}

/** 计算 a 开头与 b 开头的最长公共前缀长度 */
function commonPrefixLen(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let k = 0;
  while (k < max && a[k] === b[k]) k++;
  return k;
}

/** 在规范化后的文本里找 exact 的所有位置，并用 prefix / suffix 挑出最匹配的一个 */
function findBestMatch(
  norm: string,
  exact: string,
  prefix: string,
  suffix: string,
): { start: number; end: number } | null {
  if (!exact) return null;
  const hits: number[] = [];
  let from = 0;
  while (from <= norm.length - exact.length) {
    const idx = norm.indexOf(exact, from);
    if (idx < 0) break;
    hits.push(idx);
    from = idx + 1;
  }
  if (hits.length === 0) return null;
  if (hits.length === 1 || (!prefix && !suffix)) {
    return { start: hits[0]!, end: hits[0]! + exact.length };
  }

  let bestIdx = hits[0]!;
  let bestScore = -1;
  for (const pos of hits) {
    let score = 0;
    if (prefix) {
      const before = norm.slice(Math.max(0, pos - prefix.length - 2), pos).trimEnd();
      if (before.endsWith(prefix)) score += 1000 + prefix.length;
      else score += commonSuffixLen(before, prefix);
    }
    if (suffix) {
      const after = norm.slice(pos + exact.length, pos + exact.length + suffix.length + 2).trimStart();
      if (after.startsWith(suffix)) score += 1000 + suffix.length;
      else score += commonPrefixLen(after, suffix);
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = pos;
    }
  }
  return { start: bestIdx, end: bestIdx + exact.length };
}

/** 把 raw 中的 [rawStart, rawEnd) 转成 DOM Range */
function offsetsToRange(doc: Document, segments: readonly TextSegment[], rawStart: number, rawEnd: number): Range | null {
  if (rawStart < 0 || rawEnd <= rawStart) return null;
  let startNode: Text | null = null;
  let startOffset = 0;
  let endNode: Text | null = null;
  let endOffset = 0;
  for (const seg of segments) {
    if (!startNode && rawStart >= seg.start && rawStart < seg.end) {
      startNode = seg.node;
      startOffset = rawStart - seg.start;
    }
    if (rawEnd > seg.start && rawEnd <= seg.end) {
      endNode = seg.node;
      endOffset = rawEnd - seg.start;
      break;
    }
  }
  if (!startNode || !endNode) return null;
  const range = doc.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  return range;
}

/** 在答复容器里定位一段 ReplySource，找不到返回 null */
export function locateReplyRange(answerEl: Element, source: ReplySource): Range | null {
  const exactCollapsed = collapseStr(source.exact);
  if (!exactCollapsed) return null;
  const { raw, segments } = collectText(answerEl);
  if (!raw || segments.length === 0) return null;

  // 第一层：折叠空白匹配
  const c = normalizeCollapsed(raw);
  const hit1 = findBestMatch(
    c.norm,
    exactCollapsed,
    source.prefix ? collapseStr(source.prefix) : '',
    source.suffix ? collapseStr(source.suffix) : '',
  );
  if (hit1) {
    const rawStart = c.startMap[hit1.start]!;
    const rawEnd = c.endMap[hit1.end - 1]!;
    return offsetsToRange(answerEl.ownerDocument, segments, rawStart, rawEnd);
  }

  // 第二层：去空白兜底（跨段落选区在 toString 里带换行而 textContent 无空格）
  const exactStripped = stripStr(source.exact);
  if (!exactStripped) return null;
  const s = normalizeStripped(raw);
  const hit2 = findBestMatch(
    s.norm,
    exactStripped,
    source.prefix ? stripStr(source.prefix) : '',
    source.suffix ? stripStr(source.suffix) : '',
  );
  if (hit2) {
    const rawStart = s.startMap[hit2.start]!;
    const rawEnd = s.endMap[hit2.end - 1]!;
    return offsetsToRange(answerEl.ownerDocument, segments, rawStart, rawEnd);
  }

  return null;
}

/** 按 msgId（Turn.userId 或 turn.id）找到对应的轮 */
export function findTurnByMsgId(turns: readonly Turn[], msgId: string): Turn | undefined {
  return turns.find((t) => t.userId === msgId || t.id === msgId);
}

export const ANSWER_SELECTOR = '.cz-flow__answer, .cz-prompt-block__md';
export const REVEAL_PROMPT = 'cz-reveal-prompt';

function escapeId(id: string): string {
  return typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&');
}

export function findPromptBlock(container: Element, id: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-tool-use-id="${escapeId(id)}"]`);
}

export function findTurnItem(container: Element, turns: readonly Turn[], msgId: string): HTMLElement | null {
  const turnId = findTurnByMsgId(turns, msgId)?.id ?? msgId;
  return container.querySelector<HTMLElement>(`.cz-flow__item[data-turn-id~="${escapeId(turnId)}"]`);
}

export type AnswerCache = Map<string, { candidates: HTMLElement[]; targeted: boolean }>;

/** 每次重算只缓存候选列表。同一轮的旧引用可能各自命中不同正文。 */
export function findAnswerForMsgId(
  container: Element,
  turns: readonly Turn[],
  msgId: string,
  source?: ReplySource,
  cache?: AnswerCache,
): HTMLElement | null {
  const key = JSON.stringify([msgId, source?.toolUseId]);
  let group = cache?.get(key);
  if (!group) {
    let candidates: HTMLElement[];
    const block = source?.toolUseId && findPromptBlock(container, source.toolUseId);
    // 已折叠的卡片保留归属，避免同文译文和标记落到最终答复。
    const md = block && block.querySelector<HTMLElement>('.cz-prompt-block__md');
    const targeted = !!md || !!block && block.classList.contains('is-folded');
    if (targeted) candidates = md ? [md] : [];
    else {
      const item = findTurnItem(container, turns, msgId);
      candidates = item ? Array.from(item.querySelectorAll<HTMLElement>(ANSWER_SELECTOR)) : [];
    }
    group = { candidates, targeted };
    cache?.set(key, group);
  }
  const { candidates, targeted } = group;
  if (targeted) return candidates[0] ?? null;
  const answer = candidates.find((el) => el.matches('.cz-flow__answer'));
  if (source) {
    if (answer && (candidates.length === 1 || locateReplyRange(answer, source))) return answer;
    for (const el of candidates) {
      if (el !== answer && locateReplyRange(el, source)) return el;
    }
  }
  return answer ?? null;
}

/** DOM 位置在拼接原文（不含内嵌译文）里的偏移 */
function textOffsetAt(doc: Document, segments: readonly TextSegment[], rawLen: number, container: Node, offset: number): number {
  if (container.nodeType === Node.TEXT_NODE) {
    const seg = segments.find((x) => x.node === container);
    if (seg) return seg.start + Math.min(offset, seg.end - seg.start);
  }
  const point = doc.createRange();
  try {
    point.setStart(container, offset);
  } catch {
    return rawLen;
  }
  point.collapse(true);
  for (const seg of segments) {
    if (point.comparePoint(seg.node, 0) >= 0) return seg.start;
  }
  return rawLen;
}

/** 选区前后各 len 字的答复原文（跳过内嵌译文），用于 ReplySource 的 prefix / suffix */
export function answerContext(answerEl: Element, range: Range, len: number): { prefix: string; suffix: string } {
  const { raw, segments } = collectText(answerEl);
  const doc = answerEl.ownerDocument;
  const start = textOffsetAt(doc, segments, raw.length, range.startContainer, range.startOffset);
  const end = textOffsetAt(doc, segments, raw.length, range.endContainer, range.endOffset);
  return { prefix: raw.slice(Math.max(0, start - len), start), suffix: raw.slice(end, end + len) };
}

/** 判断节点是否在内嵌译文块里 */
export function inTranslationHost(node: Node | null): boolean {
  const el = node && (node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement);
  return !!el?.closest(TRANSLATION_HOST_SEL);
}
