// 系统提示词里的选中翻译：按 ReplySource 在某一块的原文里找回选区，算出译文插在哪一行之后。
// 提示词是纯文本（pre-wrap），译文插在选区最后一行的换行之后；同一行的多条译文共用一处。
import type { ReplySource } from '@cosyee/shared';

/** 译文 msgId 前缀：sysprompt:<段 id>；首段之前没有段 id 的部分用 pre */
export const SP_MSG_PREFIX = 'sysprompt:';
export const SP_PRE_ID = 'pre';

export const spMsgId = (blockId: string | null): string => `${SP_MSG_PREFIX}${blockId ?? SP_PRE_ID}`;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 空白规整成单个空格（比较 prefix / suffix 用：选区文字和原文的换行、缩进可能不一致） */
const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

/** 选区在原文里的结束位置；找不到返回 null。多处相同时按 prefix / suffix 挑最吻合的 */
export function locateEnd(text: string, src: Pick<ReplySource, 'exact' | 'prefix' | 'suffix'>): number | null {
  const exact = src.exact.trim();
  if (!exact) return null;
  const words = exact.split(/\s+/).filter(Boolean).map(esc);
  if (!words.length) return null;
  const re = new RegExp(words.join('\\s+'), 'g');
  const pre = src.prefix ? squash(src.prefix) : '';
  const suf = src.suffix ? squash(src.suffix) : '';
  let best: { end: number; score: number } | null = null;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = m.index;
    const end = start + m[0].length;
    let score = 0;
    if (pre && squash(text.slice(Math.max(0, start - pre.length * 2 - 8), start)).endsWith(pre)) score += 2;
    if (suf && squash(text.slice(end, end + suf.length * 2 + 8)).startsWith(suf)) score += 1;
    if (!best || score > best.score) best = { end, score };
    if (m[0].length === 0) re.lastIndex++;
  }
  return best ? best.end : null;
}

/** 译文插入点：选区结束位置所在行的换行之后（没有换行就是全文末尾） */
export function cutAfterLine(text: string, end: number): number {
  const nl = text.indexOf('\n', end);
  return nl < 0 ? text.length : nl + 1;
}

export interface SpPiece<T> {
  text: string;
  /** 这段文字之后插的译文（没有为空） */
  after: T[];
}

/** 把一块原文按译文插入点切开；找不到原文的译文不显示 */
export function splitForTranslations<T extends { source: ReplySource }>(text: string, items: readonly T[]): SpPiece<T>[] {
  const at = new Map<number, T[]>();
  for (const it of items) {
    const end = locateEnd(text, it.source);
    if (end === null) continue;
    const cut = cutAfterLine(text, end);
    const list = at.get(cut);
    if (list) list.push(it);
    else at.set(cut, [it]);
  }
  if (!at.size) return [{ text, after: [] }];
  const cuts = [...at.keys()].sort((a, b) => a - b);
  const out: SpPiece<T>[] = [];
  let from = 0;
  for (const c of cuts) {
    out.push({ text: text.slice(from, c), after: at.get(c)! });
    from = c;
  }
  if (from < text.length) out.push({ text: text.slice(from), after: [] });
  return out;
}
