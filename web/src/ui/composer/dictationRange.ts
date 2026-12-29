// 输入框流式听写的区间替换纯函数（不依赖 DOM / React，便于单测）。

export interface DictationSpan {
  from: number;
  to: number;
}

function splitsPair(text: string, at: number) {
  return text.charCodeAt(at) >= 0xdc00 && text.charCodeAt(at) <= 0xdfff;
}

function inferEdit(old: string, next: string, caret?: number): DictationSpan {
  const delta = next.length - old.length;
  const end = caret === undefined ? -1 : caret - delta;
  const anchored = end >= 0 && caret !== undefined && caret <= next.length && !splitsPair(next, caret)
    && old.endsWith(next.slice(caret));
  const limit = anchored ? Math.min(end, caret) : Math.min(old.length, next.length);
  let from = 0;
  if (old.startsWith(next.slice(0, limit))) from = limit;
  else while (from < limit && old[from] === next[from]) from++;
  if (splitsPair(old, from)) from--;
  if (anchored) return { from, to: end };

  // 没有可信光标时，重复文字可让首尾匹配重叠；取所有最小编辑的并集。
  let to = old.length;
  while (to > 0 && to + delta > 0 && old[to - 1] === next[to + delta - 1]) to--;
  if (splitsPair(old, to)) to++;
  return { from: Math.min(from, to, to + delta), to: Math.max(to, from, from - delta) };
}

/** 坐标与 scanEditor 一致，附件占一格。跨越识别段的编辑一律按用户接管处理。 */
export class DictationRange {
  shown = false;
  private recognized = '';
  private protectedPrefix = '';
  constructor(private body: string, private span: DictationSpan) {}

  reset() {
    this.body = '';
    this.span = { from: 0, to: 0 };
  }

  move(next: string, target?: DictationSpan, caret?: number) {
    if (!target && next === this.body) return;
    const delta = next.length - this.body.length;
    const { from: left, to: right } = target ?? inferEdit(this.body, next, caret);
    const { from, to } = this.span;
    const adjacent = !target && left < right;
    if (right < from || (!adjacent && right === from)) this.span = { from: from + delta, to: to + delta };
    else if (left < to || (adjacent && left === to)) {
      const end = Math.max(right, to) + delta;
      this.span = { from: end, to: end };
      this.protectedPrefix = this.recognized;
    }
    this.body = next;
  }

  replace(body: string, text: string, apply: (edit: DictationReplaceResult['edit']) => { body: string; span: DictationSpan }) {
    this.move(body);
    const suffix = text.startsWith(this.protectedPrefix) ? text.slice(this.protectedPrefix.length) : text;
    const { edit } = computeDictationReplace(body.length, this.span, suffix);
    const actual = apply(edit);
    this.span = actual.span;
    this.body = actual.body;
    this.recognized = text;
    this.shown = true;
    return edit;
  }
}

export interface DictationReplaceResult {
  edit: { from: number; to: number; insert: string; caret: number };
  nextSpan: DictationSpan;
}

/**
 * 计算把输入框内当前听写区间 [span.from, span.to) 替换为 nextText 的编辑指令与新区间。
 * - 自动把区间钳制在当前文本长度 [0, textLen] 内，防止外部清空/删字后越界；
 * - 二遍识别改字或增删字时，始终整体替换这一段，光标保持在听写段末尾。
 */
export function computeDictationReplace(
  textLen: number,
  span: DictationSpan,
  nextText: string,
): DictationReplaceResult {
  const safeLen = Math.max(0, textLen);
  const from = Math.max(0, Math.min(span.from, safeLen));
  const to = Math.max(from, Math.min(span.to, safeLen));
  const nextEnd = from + nextText.length;
  return {
    edit: { from, to, insert: nextText, caret: nextEnd },
    nextSpan: { from, to: nextEnd },
  };
}
