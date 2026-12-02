// 输入框流式听写的区间替换纯函数（不依赖 DOM / React，便于单测）。

export interface DictationSpan {
  from: number;
  to: number;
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
