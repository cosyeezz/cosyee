// 输入框流式听写的区间替换纯函数（不依赖 DOM / React，便于单测）。

export interface DictationSpan {
  from: number;
  to: number;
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

  move(next: string) {
    const old = this.body;
    if (old === next) return;
    let left = 0;
    while (left < old.length && old[left] === next[left]) left++;
    const delta = next.length - old.length;
    let right = old.length;
    while (right > left && right + delta > left && old[right - 1] === next[right + delta - 1]) right--;
    const { from, to } = this.span;
    if (right <= from) this.span = { from: from + delta, to: to + delta };
    else if (left < to || left < from) {
      const end = Math.max(right, to) + delta;
      this.span = { from: end, to: end };
      this.protectedPrefix = this.recognized;
    }
    this.body = next;
  }

  replace(body: string, text: string) {
    this.move(body);
    const suffix = text.startsWith(this.protectedPrefix) ? text.slice(this.protectedPrefix.length) : text;
    const { edit, nextSpan } = computeDictationReplace(body.length, this.span, suffix);
    this.span = nextSpan;
    this.body = body.slice(0, edit.from) + suffix + body.slice(edit.to);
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
