// 截短和回查共用的行号：去掉颜色码后分行，过长的行折成多行。
// 工作线程直接加载本文件，只能用可擦除的类型语法，不引入别的模块。

/** 一行最多多少字符；全中文时约 875 Token，单次回查放得下 */
export const ROW_CHARS = 700;

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][0-9A-Za-z]|[=>78cDEHMNOZ])/g;

/** ASCII 每 3.5 字符、其他每 0.8 字符算 1 个 Token */
export function tokensOf(text: string): number {
  return Math.ceil(weight(text));
}

/** 不取整的 Token 数，逐行累加时用 */
export function weight(text: string): number {
  let wide = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 127) wide++;
  return (text.length - wide) / 3.5 + wide * 1.25;
}

/** 一行连同换行符 */
export const rowWeight = (text: string) => weight(text) + 1 / 3.5;

export interface Rows {
  /** 未折行的原始行 */
  lines: string[];
  /** 每个原始行的第一行行号（从 1 起），末尾多一项 */
  starts: Uint32Array;
  total: number;
  folded: boolean;
}

export function toRows(text: string): Rows {
  const plain = text.includes('\x1b') ? text.replace(ANSI, '') : text;
  const lines = plain.split(/\r\n|\r|\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const starts = new Uint32Array(lines.length + 1);
  let next = 1;
  for (let i = 0; i < lines.length; i++) {
    starts[i] = next;
    next += Math.max(1, Math.ceil(lines[i]!.length / ROW_CHARS));
  }
  starts[lines.length] = next;
  return { lines, starts, total: next - 1, folded: next - 1 > lines.length };
}

/** 行号所在的原始行下标 */
export function lineAt(rows: Rows, row: number): number {
  let low = 0, high = rows.lines.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (rows.starts[mid]! <= row) low = mid; else high = mid - 1;
  }
  return low;
}

/** 不把一个字符（代理对）切成两半 */
function boundary(text: string, at: number): number {
  const code = text.charCodeAt(at);
  return at > 0 && at < text.length && code >= 0xdc00 && code <= 0xdfff ? at + 1 : at;
}

export function rowText(rows: Rows, row: number, line = lineAt(rows, row)): string {
  const text = rows.lines[line]!;
  if (text.length <= ROW_CHARS) return text;
  const from = (row - rows.starts[line]!) * ROW_CHARS;
  return text.slice(boundary(text, from), boundary(text, Math.min(text.length, from + ROW_CHARS)));
}

/** 按 Token 预算截断一段文字；fromEnd 时保留末尾 */
export function clip(text: string, budget: number, fromEnd = false): string {
  let used = 0, n = 0;
  while (n < text.length) {
    used += text.charCodeAt(fromEnd ? text.length - 1 - n : n) > 127 ? 1.25 : 1 / 3.5;
    if (used > budget) break;
    n++;
  }
  if (n === text.length) return text;
  return fromEnd ? `…${text.slice(boundary(text, text.length - n))}` : `${text.slice(0, boundary(text, n))}…`;
}
