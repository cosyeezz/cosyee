// 确定性量字：不依赖系统字体，桌面、手机、服务端排版结果完全一致。
// 中文与全角字符 1em，ASCII 0.6em，空格 0.3em，整体再乘 1.1 留余量（真实字体通常更窄）。

export const MEASURE_SLACK = 1.1;

function charEm(ch: string): number {
  if (ch === ' ' || ch === '\t') return 0.3;
  const code = ch.codePointAt(0) ?? 0;
  if (code < 0x1100) return 0.6;
  // 半角片假名与半角符号
  if (code >= 0xff61 && code <= 0xffdc) return 0.6;
  return 1;
}

/** 文字宽度（px） */
export function textWidth(s: string, size: number): number {
  let em = 0;
  for (const ch of s) em += charEm(ch);
  return em * size * MEASURE_SLACK;
}

/** 按字符折行（中文无空格，按字切最稳） */
export function wrapText(s: string, maxW: number, size: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const ch of s) {
    if (cur && textWidth(cur + ch, size) > maxW) {
      out.push(cur.trimEnd());
      cur = ch === ' ' ? '' : ch;
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out.length ? out : [''];
}

export interface TextRow { s: string; size: number; muted?: boolean }
export interface TextBlock { rows: TextRow[]; w: number; h: number; lines: number }

export const LINE_HEIGHT = 1.4;

/** 标签排版：主行 + 可选副行（a|b），副行字号小一号、灰色 */
export function textBlock(label: string, maxW: number, size = 18, subSize = 14): TextBlock {
  const [a = '', ...restParts] = label.split('|');
  const b = restParts.join('|');
  const rows: TextRow[] = [];
  if (a) for (const s of wrapText(a, maxW, size)) rows.push({ s, size });
  if (b) for (const s of wrapText(b, maxW, subSize)) rows.push({ s, size: subSize, muted: true });
  return {
    rows,
    w: rows.length ? Math.max(...rows.map((r) => textWidth(r.s, r.size))) : 0,
    h: rows.reduce((h, r) => h + r.size * LINE_HEIGHT, 0),
    lines: (a ? 1 : 0) + (b ? 1 : 0),
  };
}
