// 只计算单个可编辑文本条目的候选值；不负责授权、契约校验或落盘。
export type ThreeWayResult =
  | { kind: 'merged'; text: string }
  | { kind: 'pending'; reason: 'no-base' | 'non-text' | 'limit' | 'ambiguous' | 'conflict' };

type Edit = { start: number; end: number; text: string };

// 同步路径限制行数和 LCS 矩阵大小，超限留给人工处理。
const MAX_LINES = 4096;
const MAX_CELLS = 1_000_000;

function lines(text: string): string[] | null {
  const out: string[] = [];
  for (let start = 0; start < text.length;) {
    if (out.length === MAX_LINES) return null;
    const newline = text.indexOf('\n', start);
    const end = newline < 0 ? text.length : newline + 1;
    out.push(text.slice(start, end));
    start = end;
  }
  return out;
}

/** 只接受唯一的最长公共子序列定位，避免重复行被当作错误的锚点。 */
function edits(base: string[], side: string[]): Edit[] | null {
  const width = side.length + 1;
  const suffix = new Uint16Array((base.length + 1) * width);
  for (let i = base.length - 1; i >= 0; i--) {
    for (let j = side.length - 1; j >= 0; j--) {
      const k = i * width + j;
      suffix[k] = base[i] === side[j]
        ? 1 + suffix[k + width + 1]!
        : Math.max(suffix[k + width]!, suffix[k + 1]!);
    }
  }

  const result: Edit[] = [];
  let start = 0;
  let from = 0;
  function gap(end: number, to: number) {
    if (start !== end || from !== to) result.push({ start, end, text: side.slice(from, to).join('') });
    start = end + 1;
    from = to + 1;
  }

  // 前缀长度 + 当前匹配 + 后缀长度等于最优值时，该行对可出现在最优解中。
  // 若所有这样的行对不能严格递增，就存在多种定位。
  const prefix = new Uint16Array(width);
  for (let i = 0; i < base.length; i++) {
    let diagonal = 0;
    for (let j = 0; j < side.length; j++) {
      const above = prefix[j + 1]!;
      if (base[i] === side[j]) {
        prefix[j + 1] = diagonal + 1;
        if (diagonal + 1 + suffix[(i + 1) * width + j + 1]! === suffix[0]) {
          if (i < start || j < from) return null;
          gap(i, j);
        }
      } else {
        prefix[j + 1] = Math.max(above, prefix[j]!);
      }
      diagonal = above;
    }
  }
  gap(base.length, side.length);
  return result;
}

/** 输入为调用方确认过的文本；null 表示无共同底稿，空字符串是有效底稿。 */
export function mergeThreeWay(base: string | null, user: string, next: string): ThreeWayResult {
  if (base === null) return { kind: 'pending', reason: 'no-base' };
  if ([base, user, next].some((s) => s.includes('\0'))) return { kind: 'pending', reason: 'non-text' };
  if (user === next || next === base) return { kind: 'merged', text: user };
  if (user === base) return { kind: 'merged', text: next };

  if (Math.max(base.length, user.length, next.length) > 256 * 1024) {
    return { kind: 'pending', reason: 'limit' };
  }
  const original = lines(base);
  const local = lines(user);
  const incoming = lines(next);
  if (!original || !local || !incoming ||
      (original.length + 1) * (Math.max(local.length, incoming.length) + 1) > MAX_CELLS) {
    return { kind: 'pending', reason: 'limit' };
  }
  const left = edits(original, local);
  const right = edits(original, incoming);
  if (!left || !right) return { kind: 'pending', reason: 'ambiguous' };

  // 底稿半开区间；同一位置的插入排在替换前，两个不同插入不能猜顺序。
  const ordered = [...left, ...right].sort((a, b) => a.start - b.start || a.end - b.end);
  const output: string[] = [];
  let cursor = 0;
  let previous: Edit | undefined;
  for (const edit of ordered) {
    if (previous && previous.start === edit.start && previous.end === edit.end) {
      if (previous.text === edit.text) continue;
      return { kind: 'pending', reason: 'conflict' };
    }
    if (edit.start < cursor) return { kind: 'pending', reason: 'conflict' };
    output.push(...original.slice(cursor, edit.start), edit.text);
    cursor = edit.end;
    previous = edit;
  }
  output.push(...original.slice(cursor));
  // 一方去掉末尾换行，另一方在其后追加时，不能把两行静默拼成一行。
  const chunks = output.filter(Boolean);
  if (chunks.slice(0, -1).some((part) => !part.endsWith('\n'))) {
    return { kind: 'pending', reason: 'conflict' };
  }
  return { kind: 'merged', text: chunks.join('') };
}
