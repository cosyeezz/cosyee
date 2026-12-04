// 画布编辑回写源码：拖动生成 / 合并 `move id dx,dy`；改字只改这一行的文字。
import { parseSketch, splitNodeLine } from './parse.ts';

const lead = (line: string) => /^\s*/.exec(line)![0];
const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

/** 给没有 id 的元素补一个 id，返回新源码与 id */
export function ensureId(src: string, key: string): { src: string; id: string } {
  if (!key.startsWith('#')) return { src, id: key };
  const doc = parseSketch(src);
  const lineNo = Number(key.slice(1)) - 1;
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const raw = lines[lineNo];
  if (raw == null) return { src, id: key };
  const tokens = raw.trim().split(/\s+/);
  const base = (tokens[0] ?? 'n').replace(/[^a-z]/g, '') || 'n';
  let i = 1;
  while (doc.byKey.has(`${base}${i}`)) i++;
  const id = `${base}${i}`;
  lines[lineNo] = `${lead(raw)}${[tokens[0], id, ...tokens.slice(1)].join(' ')}`;
  return { src: lines.join('\n'), id };
}

const fmt = (v: number) => String(Math.round(v));

/** 记录一次拖动：已有同 id 的 move 行就累加，否则追加到末尾 */
export function applyMove(src: string, key: string, dx: number, dy: number): { src: string; id: string } {
  const r = ensureId(src, key);
  const lines = r.src.split('\n');
  const re = new RegExp(`^\\s*move\\s+${r.id.replace(/[-]/g, '\\-')}\\s+(-?\\d+(?:\\.\\d+)?),(-?\\d+(?:\\.\\d+)?)\\s*$`);
  const idx = lines.findIndex((l) => re.test(l));
  let tx = dx, ty = dy;
  if (idx >= 0) {
    const m = re.exec(lines[idx])!;
    tx += +m[1];
    ty += +m[2];
    lines.splice(idx, 1);
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (Math.round(tx) || Math.round(ty)) lines.push(`move ${r.id} ${fmt(tx)},${fmt(ty)}`);
  return { src: lines.join('\n'), id: r.id };
}

/** 改某一行的文字（元素、批注、连线标签）；其余 token 原样保留 */
export function setLabel(src: string, line: number, label: string): string {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const raw = lines[line];
  if (raw == null) return src;
  const text = clean(label);
  const t = raw.trim().split(/\s+/);
  let out: string[];
  if (t[1] === '->') {
    const flags = t.slice(3).filter((x) => x === 'bold' || x === 'dash');
    out = [t[0], '->', t[2], ...(text ? [text] : []), ...flags];
  } else if (t[0] === 'note') {
    if (!text) return src;
    out = ['note', t[1], text];
  } else {
    const p = splitNodeLine(t);
    out = [p.kind, ...(p.id ? [p.id] : []), ...(text ? [text] : []), ...p.extras];
  }
  lines[line] = `${lead(raw)}${out.join(' ')}`;
  return lines.join('\n');
}
