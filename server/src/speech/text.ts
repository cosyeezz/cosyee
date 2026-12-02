// 朗读用的文本处理：把交付文字（Markdown）清洗成适合念出来的纯文本，再切成一句句的小段。
// 分段是为了「第一句合成好就开始播」：整篇一起合成，长回答要等好几秒才出声。

/** 单段最长字符数：太长的句子在逗号等处再切，避免一段合成太久 */
const MAX_SEG = 120;
/** 太短的句子并到下一句（「好的。」单独一段会显得断断续续） */
const MIN_SEG = 8;

const CODE_SKIP = '代码略。';
const TABLE_SKIP = '表格略。';

/** 段后停顿类型 */
export type PauseKind = 'clause' | 'sentence' | 'item' | 'paragraph' | 'heading';

/** 各类停顿时长（毫秒） */
export const PAUSE_MS: Record<PauseKind, number> = {
  clause: 120,
  sentence: 220,
  item: 350,
  paragraph: 500,
  heading: 650,
};

/** 带结构停顿信息的朗读分段 */
export interface SpeechSegment {
  text: string;
  pause: PauseKind;
}

type BlockKind = 'heading' | 'item' | 'paragraph';
interface Block {
  kind: BlockKind;
  text: string;
}

/** 路径只念最后一段（文件名）：F:/Cosyee/server/src/http.ts → http.ts */
function shortPath(p: string): string {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

/** 行内格式：链接、图片、代码、强调、HTML 标签、裸 URL、长路径 */
function inline(s: string): string {
  return (
    s
      // 图片整个去掉
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      // 链接只留文字；文字本身是路径时只念文件名
      .replace(/\[([^\]]*)\]\([^)]*\)/g, (_, t: string) => (/[\\/]/.test(t) && !/\s/.test(t) ? shortPath(t) : t))
      // 行内代码：短的念出来（多是文件名、命令），长的略过
      .replace(/`([^`]+)`/g, (_, c: string) => (c.length > 40 ? CODE_SKIP : /[\\/]/.test(c) && !/\s/.test(c) ? shortPath(c) : c))
      .replace(/<[^>\n]+>/g, '')
      // 裸 URL：不吞掉紧跟其后的中文/全角标点与常见结尾半角标点
      .replace(/https?:\/\/[^\s<>"'「」『』（）【】《》，。！？；：、…—·“”‘’]+/g, (u) => {
        const trimmed = u.replace(/[.,;:!?)\]'"`]+$/, '');
        return '链接' + u.slice(trimmed.length);
      })
      // 裸路径（至少两级目录）
      .replace(/(?:[A-Za-z]:)?(?:[\\/][\w.@-]+){2,}[\\/]?/g, (p) => shortPath(p))
      // 强调符号：** __ ~~ 成对去掉；单个 * _ 只去掉包着词的那种，避免误伤 snake_case
      .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
      .replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)\*(?!\w)/g, '$1$2')
  );
}

/** Markdown → 结构化块列表（保留标题 / 列表项 / 段落边界） */
function parseBlocks(md: string): Block[] {
  const out: Block[] = [];
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  let fence: string | null = null;
  let inTable = false;
  for (const raw of lines) {
    const line = raw.trimEnd();
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (f) {
      fence = f[1]!;
      out.push({ kind: 'paragraph', text: CODE_SKIP });
      continue;
    }
    if (/^\s*\|/.test(line)) {
      if (!inTable) out.push({ kind: 'paragraph', text: TABLE_SKIP });
      inTable = true;
      continue;
    }
    inTable = false;
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) continue; // 分隔线

    let kind: BlockKind = 'paragraph';
    let stripped = line;
    if (/^\s*#{1,6}\s+/.test(stripped)) {
      kind = 'heading';
      stripped = stripped.replace(/^\s*#{1,6}\s+/, '');
    } else {
      stripped = stripped.replace(/^\s*(>\s*)+/, ''); // 引用
      if (/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/.test(stripped)) {
        kind = 'item';
        stripped = stripped.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '');
      }
    }
    const t = inline(stripped).trim();
    if (t) out.push({ kind, text: t });
  }
  // 连续的「略」只留一个
  return out.filter((b, i) => !(b.text === out[i - 1]?.text && (b.text === CODE_SKIP || b.text === TABLE_SKIP)));
}

/** Markdown → 朗读文本。段落之间用换行分隔（分句时当作句子边界）。 */
export function speechText(md: string): string {
  return parseBlocks(md)
    .map((b) => b.text)
    .join('\n');
}

/** 太长的句子尽量均匀地在逗号、顿号、空格处切开，避免切出极短碎片，实在切不开就硬切 */
export function splitLong(s: string, maxSeg = MAX_SEG): string[] {
  if (s.length <= maxSeg) return [s];
  const res: string[] = [];
  let rest = s;
  while (rest.length > maxSeg) {
    const chunksLeft = Math.ceil(rest.length / maxSeg);
    const ideal = Math.ceil(rest.length / chunksLeft);
    const minCut = Math.max(MIN_SEG, Math.floor(ideal * 0.5));
    const head = rest.slice(0, maxSeg);
    let bestAt = -1;
    let bestDist = Infinity;
    for (let i = 0; i < head.length; i++) {
      const ch = head[i];
      if (ch === '，' || ch === ',' || ch === '、' || ch === ' ') {
        const at = i + 1;
        if (at >= minCut && rest.length - at >= MIN_SEG) {
          const dist = Math.abs(at - ideal);
          if (dist < bestDist) {
            bestDist = dist;
            bestAt = at;
          }
        }
      }
    }
    let at = bestAt;
    if (at === -1) {
      const fallback = Math.max(head.lastIndexOf('，'), head.lastIndexOf(','), head.lastIndexOf('、'), head.lastIndexOf(' '));
      at = fallback > maxSeg / 3 ? fallback + 1 : ideal;
    }
    res.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) res.push(rest);
  return res;
}

/** 两段拼接：中文结尾直接接，英文结尾补一个空格 */
const join = (a: string, b: string) => `${a}${/[\p{Script=Han}，。！？；：]$/u.test(a) ? '' : ' '}${b}`;

/** 同一块内按句末标点分句、合并短句并切长句（不跨块） */
function splitBlock(text: string, blockKind: BlockKind, maxSeg = MAX_SEG): SpeechSegment[] {
  if (!/[\p{L}\p{N}]/u.test(text)) return [];
  if (blockKind === 'heading') {
    const parts = splitLong(text, maxSeg);
    return parts.map((p, idx) => ({ text: p, pause: idx === parts.length - 1 ? 'heading' : 'clause' }));
  }

  const pieces = text
    .split(/(?<=[。！？!?；;…])|(?<=\.)(?=\s)/)
    .map((s) => s.trim())
    .filter((s) => /[\p{L}\p{N}]/u.test(s));
  if (!pieces.length) return [];

  const merged: string[] = [];
  let buf = '';
  for (const p of pieces) {
    buf = buf ? join(buf, p) : p;
    if (buf.length >= MIN_SEG) {
      merged.push(buf);
      buf = '';
    }
  }
  if (buf) {
    const last = merged[merged.length - 1];
    if (last !== undefined && last.length + buf.length <= maxSeg) merged[merged.length - 1] = join(last, buf);
    else merged.push(buf);
  }

  const out: SpeechSegment[] = [];
  for (let i = 0; i < merged.length; i++) {
    const endPause: PauseKind = i === merged.length - 1 ? blockKind : 'sentence';
    const parts = splitLong(merged[i]!, maxSeg);
    for (let j = 0; j < parts.length; j++) {
      out.push({ text: parts[j]!, pause: j === parts.length - 1 ? endPause : 'clause' });
    }
  }
  return out;
}

/**
 * 朗读模型（MeloTTS）念不出的符号：词表里没有的字符会被直接丢掉。
 * 「87.5%」会变成「八十七点五」，所以改写成「百分之87.5」（数字交给模型的数字规则念）；
 * 全角冒号、分号不在词表里，停顿跟着丢了，换成逗号。
 */
export function speakable(s: string, stripTrailingPause = true): string {
  let out = s
    .replace(/(\d+(?:\.\d+)?)\s*[%％]/g, '百分之$1')
    .replace(/[%％]/g, '百分号');
  if (stripTrailingPause) out = out.replace(/[：；]+$/, ''); // 段尾的分号：段后本来就有停顿
  return out.replace(/[：；]/g, '，');
}

/**
 * 找出行内文本中「安全可立即送出」的前缀长度：
 * 遇到未闭合的行内代码、链接/图片、HTML 标签、强调符号，或行尾尚未输完的 URL / 路径 / 百分比数字时，
 * 把该结构及其后的内容留在缓冲区，等后续增量补齐再清洗。
 */
function findSafeInlineSplit(s: string): number {
  let limit = s.length;
  /** 已完整闭合的行内结构右边界：尾部单字符回退绝不能切进已闭合结构内部 */
  let protectedEnd = 0;

  // 1. 扫描未闭合的行内结构：`...`、![...](...) / [...](...)、<...>、**...**、__...__、~~...~~、*...*
  let i = 0;
  while (i < limit) {
    const ch = s[i]!;

    // 行内代码 `...`
    if (ch === '`') {
      const close = s.indexOf('`', i + 1);
      if (close === -1) {
        limit = Math.min(limit, i);
        break;
      }
      i = close + 1;
      protectedEnd = Math.max(protectedEnd, i);
      continue;
    }

    // 图片 ![alt](url) 或链接 [text](url)
    if (ch === '[' || (ch === '!' && s[i + 1] === '[')) {
      const start = i;
      const bracketOpen = ch === '!' ? i + 1 : i;
      const bracketClose = s.indexOf(']', bracketOpen + 1);
      if (bracketClose === -1) {
        limit = Math.min(limit, start);
        break;
      }
      if (bracketClose + 1 >= s.length) {
        // 刚收到 ]，下一个块可能是 (url)
        limit = Math.min(limit, start);
        break;
      }
      if (s[bracketClose + 1] === '(') {
        const parenClose = s.indexOf(')', bracketClose + 2);
        if (parenClose === -1) {
          limit = Math.min(limit, start);
          break;
        }
        i = parenClose + 1;
        protectedEnd = Math.max(protectedEnd, i);
        continue;
      }
      i = bracketClose + 1;
      continue;
    }

    // HTML 标签 <...>
    if (ch === '<') {
      const close = s.indexOf('>', i + 1);
      if (close === -1) {
        limit = Math.min(limit, i);
        break;
      }
      i = close + 1;
      protectedEnd = Math.max(protectedEnd, i);
      continue;
    }

    // 双字符强调 ** / __ / ~~
    if ((ch === '*' || ch === '_' || ch === '~') && s[i + 1] === ch) {
      const delim = ch + ch;
      const close = s.indexOf(delim, i + 2);
      if (close === -1) {
        limit = Math.min(limit, i);
        break;
      }
      i = close + 2;
      protectedEnd = Math.max(protectedEnd, i);
      continue;
    }

    // 单星号强调 *word*（前后边界与 inline() 一致）
    if (ch === '*') {
      const prev = i > 0 ? s[i - 1]! : '';
      const next = s[i + 1] ?? '';
      if ((!prev || !/[\w*]/.test(prev)) && next && !/\s/.test(next)) {
        let close = -1;
        for (let j = i + 1; j < s.length; j++) {
          if (s[j] === '*' && s[j + 1] !== '*' && !/\w/.test(s[j + 1] ?? '')) {
            close = j;
            break;
          }
        }
        if (close === -1) {
          limit = Math.min(limit, i);
          break;
        }
        i = close + 1;
        protectedEnd = Math.max(protectedEnd, i);
        continue;
      }
    }

    i++;
  }

  // 2. 检查安全前缀尾部是否有尚未输完的 URL / 路径 / 数字(%) / 多字符前缀
  const prefix = s.slice(0, limit);

  // 未输完的 URL（如 http / https://foo...，直到遇到空白或中文/全角标点才算结束）
  const urlTail = /(?:https?:\/\/[^\s<>"'「」『』（）【】《》，。！？；：、…—·“”‘’]*|h(?:t(?:t(?:p(?:s?:?\/?\/?)?)?)?)?)$/.exec(prefix);
  if (urlTail && urlTail.index !== undefined && urlTail.index >= protectedEnd) {
    // 只有独立开头（前面是行首或非字母数字）才视为潜在 URL
    const before = urlTail.index > 0 ? prefix[urlTail.index - 1]! : '';
    if (!before || !/[A-Za-z0-9]/.test(before)) {
      limit = Math.min(limit, urlTail.index);
    }
  }

  // 未输完的裸路径（含盘符 F / F: / F:/... 或 /path/...，直到遇到空白或中文标点）
  const pfx2 = s.slice(0, limit);
  const pathTail = /(?:[A-Za-z](?::(?:[\\/][^\s<>"'「」『』（）【】《》，。！？；：、…—·“”‘’]*)?)?|[\\/][\w.@-]*(?:[\\/][\w.@-]*)*)$/.exec(pfx2);
  if (pathTail && pathTail.index !== undefined && pathTail.index >= protectedEnd) {
    const before = pathTail.index > 0 ? pfx2[pathTail.index - 1]! : '';
    if (!before || !/[A-Za-z0-9_]/.test(before)) {
      limit = Math.min(limit, pathTail.index);
    }
  }

  // 尾部数字（可能紧跟 % / ％ 触发「百分之X」）
  const pfx3 = s.slice(0, limit);
  const numTail = /\d+(?:\.\d*)?\s*$/.exec(pfx3);
  if (numTail && numTail.index !== undefined && numTail.index >= protectedEnd) {
    limit = Math.min(limit, numTail.index);
  }

  // 尾部单字符可能是多字符标记的开头（!、*、_、~），但不切进已闭合结构
  const pfx4 = s.slice(0, limit);
  if (pfx4.length > 0 && pfx4.length - 1 >= protectedEnd && /[!*_~]$/.test(pfx4)) {
    limit = Math.min(limit, pfx4.length - 1);
  }

  return limit;
}

/** 当前不完整行是否仍可能是块级前缀（代码围栏 / 表格 / 分隔线 / 标题 / 引用 / 列表标记） */
function isPendingBlockPrefix(line: string): boolean {
  if (!line.trim()) return true;
  // 可能是代码围栏（` / `` / ```... 或 ~ / ~~ / ~~~...），围栏整行等换行再判
  if (/^\s*(?:`+|~+)/.test(line)) return true;
  // 表格行：等换行
  if (/^\s*\|/.test(line)) return true;
  // 可能是分隔线（--- / *** / ___）
  if (/^\s*[-*_][\s\-*_]*$/.test(line)) return true;
  // 可能是标题前缀（# .. ###### 后尚未见空格或正文）
  if (/^\s*#{1,6}\s*$/.test(line)) return true;
  // 可能是引用前缀（> ）
  if (/^\s*(?:>\s*)+$/.test(line)) return true;
  // 可能是列表项前缀（- / * / + / 1. / 1) / - [x] 后尚无正文）
  if (/^\s*(?:>\s*)*(?:[-*+]|\d+[.)]?)(?:\s+(?:\[[ xX]?\]?\s*)?)?$/.test(line)) return true;
  return false;
}

/** 剥离行首的标题 / 引用 / 列表标记，返回正文 */
function stripBlockPrefix(line: string): string {
  if (/^\s*#{1,6}\s+/.test(line)) {
    return line.replace(/^\s*#{1,6}\s+/, '');
  }
  let stripped = line.replace(/^\s*(>\s*)+/, '');
  if (/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/.test(stripped)) {
    stripped = stripped.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '');
  }
  return stripped;
}

/**
 * 增量 Markdown 朗读清洗器：用于流式 TTS（边生成边朗读）。
 * 复用了 speechText / speakable 的全部清洗规则，同时处理跨块边界（未闭合的代码围栏、表格、链接、行内代码、强调、URL、路径等），
 * 在安全位置立刻产出可朗读文本，无需等整段或整行结束。
 */
export class IncrementalSpeechCleaner {
  private fence: string | null = null;
  private inTable = false;
  private lastSkip: string | null = null;
  private lineBuf = '';
  private lineCommitted = false;
  private lineStartedOutput = false;
  private hasEmitted = false;
  private pendingCR = false;

  /** 推入一段增量 Markdown，返回当前可以安全送给 TTS 的清洗后文本 */
  push(chunk: string): string {
    if (!chunk) return '';
    let input = chunk;
    if (this.pendingCR) {
      this.pendingCR = false;
      if (input.startsWith('\n')) {
        input = input.slice(1);
      }
    }
    if (input.endsWith('\r')) {
      this.pendingCR = true;
      input = input.slice(0, -1) + '\n';
    }
    input = input.replace(/\r\n?/g, '\n');

    const out: string[] = [];
    let start = 0;
    while (true) {
      const nl = input.indexOf('\n', start);
      if (nl === -1) break;
      const piece = input.slice(start, nl);
      this.finishLine(this.lineBuf + piece, out);
      this.lineBuf = '';
      this.lineCommitted = false;
      this.lineStartedOutput = false;
      start = nl + 1;
    }

    this.lineBuf += input.slice(start);
    this.drainPartialLine(out);
    return out.join('');
  }

  /** 结束流，冲刷缓冲区里剩余的文本 */
  flush(): string {
    const out: string[] = [];
    if (this.lineBuf.length > 0) {
      this.finishLine(this.lineBuf, out);
      this.lineBuf = '';
      this.lineCommitted = false;
      this.lineStartedOutput = false;
    }
    this.pendingCR = false;
    return out.join('');
  }

  /** 重置状态 */
  reset(): void {
    this.fence = null;
    this.inTable = false;
    this.lastSkip = null;
    this.lineBuf = '';
    this.lineCommitted = false;
    this.lineStartedOutput = false;
    this.hasEmitted = false;
    this.pendingCR = false;
  }

  private emitBlock(text: string, out: string[]): void {
    if (!text) return;
    if (this.hasEmitted) out.push('\n');
    out.push(text);
    this.hasEmitted = true;
  }

  private emitSkip(skipText: string, out: string[]): void {
    if (this.lastSkip === skipText) return;
    this.lastSkip = skipText;
    this.emitBlock(skipText, out);
  }

  private finishLine(rawLine: string, out: string[]): void {
    const line = rawLine.trimEnd();
    if (this.lineCommitted) {
      const cleaned = speakable(inline(line).trimEnd(), true);
      if (cleaned) {
        if (!this.lineStartedOutput) {
          if (cleaned === CODE_SKIP || cleaned === TABLE_SKIP) {
            this.emitSkip(cleaned, out);
          } else {
            this.lastSkip = null;
            this.emitBlock(cleaned, out);
          }
          this.lineStartedOutput = true;
        } else {
          this.lastSkip = null;
          out.push(cleaned);
          this.hasEmitted = true;
        }
      }
      return;
    }

    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (this.fence) {
      if (f && f[1]![0] === this.fence[0] && f[1]!.length >= this.fence.length) {
        this.fence = null;
      }
      return;
    }
    if (f) {
      this.fence = f[1]!;
      this.inTable = false;
      this.emitSkip(CODE_SKIP, out);
      return;
    }
    if (/^\s*\|/.test(line)) {
      if (!this.inTable) this.emitSkip(TABLE_SKIP, out);
      this.inTable = true;
      return;
    }
    this.inTable = false;
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) return;

    const stripped = stripBlockPrefix(line);
    const t = speakable(inline(stripped).trim(), true);
    if (!t) return;
    if (t === CODE_SKIP || t === TABLE_SKIP) {
      this.emitSkip(t, out);
    } else {
      this.lastSkip = null;
      this.emitBlock(t, out);
    }
  }

  private drainPartialLine(out: string[]): void {
    if (this.fence !== null) return;
    if (!this.lineCommitted) {
      if (isPendingBlockPrefix(this.lineBuf)) return;
      this.inTable = false;
      const stripped = stripBlockPrefix(this.lineBuf).trimStart();
      if (!stripped) return;
      this.lineBuf = stripped;
      this.lineCommitted = true;
    }

    const safeLen = findSafeInlineSplit(this.lineBuf);
    if (safeLen <= 0) return;
    const head = speakable(inline(this.lineBuf.slice(0, safeLen)), false);
    this.lineBuf = this.lineBuf.slice(safeLen);
    if (head) {
      if (!this.lineStartedOutput) {
        this.lastSkip = null;
        this.emitBlock(head, out);
        this.lineStartedOutput = true;
      } else {
        this.lastSkip = null;
        out.push(head);
        this.hasEmitted = true;
      }
    }
  }
}

/** Markdown → 带段后停顿类型的分段列表。短句合并绝不跨越标题 / 列表项 / 段落边界；标题前一段停顿至少达到段落级别。 */
export function speechSegments(md: string, maxSeg = MAX_SEG): SpeechSegment[] {
  const blocks = parseBlocks(md);
  const out: SpeechSegment[] = [];
  for (const block of blocks) {
    const segs = splitBlock(block.text, block.kind, maxSeg);
    if (!segs.length) continue;
    if (block.kind === 'heading' && out.length > 0) {
      const prev = out[out.length - 1]!;
      if (PAUSE_MS[prev.pause] < PAUSE_MS.paragraph) prev.pause = 'paragraph';
    }
    out.push(...segs);
  }
  return out.map((seg) => ({ ...seg, text: speakable(seg.text) }));
}

/** 朗读文本 → 小段。按中英文句末标点和换行切，过短的并到后面，过长的再切。 */
export function splitSentences(text: string): string[] {
  const pieces = text
    .split(/(?<=[。！？!?；;…])|(?<=\.)(?=\s)|\n+/)
    .map((s) => s.trim())
    .filter((s) => /[\p{L}\p{N}]/u.test(s)); // 只剩标点的不要
  const merged: string[] = [];
  let buf = '';
  for (const p of pieces) {
    buf = buf ? join(buf, p) : p;
    if (buf.length >= MIN_SEG) {
      merged.push(...splitLong(buf));
      buf = '';
    }
  }
  if (buf) {
    const last = merged[merged.length - 1];
    if (last !== undefined && last.length + buf.length <= MAX_SEG) merged[merged.length - 1] = join(last, buf);
    else merged.push(buf);
  }
  return merged;
}
