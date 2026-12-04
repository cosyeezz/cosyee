// 布局图排版：自下而上算自然宽度，不拉满画布；w= 只分配同一容器内的比例；
// fill / grow 撑满剩余空间；同一行的容器等高，多出的高度分给 grow。
import { textBlock, textWidth, wrapText, LINE_HEIGHT } from './measure.ts';
import type { SDoc, SNode } from './types.ts';

export const PAD = 12;
export const BAR = 30;
export const HEAD = 24;
const LINES_W = 60;
export const MARGIN = 16;

const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
const num = (v: unknown, d: number) => (typeof v === 'number' ? v : d);
const gapOf = (n: SNode) => num(n.attrs.gap, 12);
const wOf = (n: SNode) => num(n.attrs.w, 0);
const hOf = (n: SNode) => num(n.attrs.h, 0);
const textSize = (n: SNode) => (n.flags.has('big') ? 24 : 17);

export const isLayoutContainer = (n: SNode) =>
  ['row', 'col', 'grid', 'win'].includes(n.kind) || (n.kind === 'box' && n.children.length > 0);

const nodeName = (n: SNode) => n.id || n.label || n.kind;

function colNat(n: SNode): number[] {
  const c = num(n.attrs.cols, 2);
  const out = Array<number>(c).fill(0);
  n.children.forEach((k, i) => { out[i % c] = Math.max(out[i % c], nat(k)); });
  return out;
}

function nat(n: SNode): number {
  if (n.natW != null) return n.natW;
  const k = n.children;
  const g = gapOf(n) * Math.max(0, k.length - 1);
  let v: number;
  if (n.kind === 'text') v = textWidth(n.label, textSize(n));
  else if (n.kind === 'lines') v = LINES_W;
  else if (n.kind === '_') v = 0;
  else if (n.kind === 'diamond') v = Math.min(300, Math.max(150, textBlock(n.label, 1e4).w / 0.72));
  else if (n.kind === 'box' && !k.length) v = Math.min(240, Math.max(104, textBlock(n.label, 1e4).w + 32));
  else if (n.kind === 'row') {
    if (k.some(wOf)) {
      const ws = k.map((c) => wOf(c) || 1);
      const S = sum(ws);
      v = Math.max(...k.map((c, i) => (nat(c) * S) / ws[i])) + g;
    } else v = sum(k.map(nat)) + g;
  } else if (n.kind === 'grid') {
    v = sum(colNat(n)) + gapOf(n) * (num(n.attrs.cols, 2) - 1);
  } else {
    const side = n.kind === 'col' ? 0 : PAD * 2;
    const own = n.kind === 'win' ? textWidth(n.label, 16) + 80 : n.label ? textWidth(n.label, 15) : 0;
    v = Math.max(k.length ? Math.max(...k.map(nat)) : 0, own) + side;
  }
  n.natW = v;
  return v;
}

const topOf = (n: SNode) => (n.kind === 'win' ? BAR + PAD : n.kind === 'box' ? PAD + (n.label ? HEAD : 0) : 0);
const sideOf = (n: SNode) => (n.kind === 'col' ? 0 : PAD);

function measure(n: SNode, w: number): void {
  const gap = gapOf(n);
  if (n.kind === 'text') {
    const size = textSize(n);
    n.size = size;
    n.rows = wrapText(n.label, w, size);
    n.mw = Math.max(...n.rows.map((r) => textWidth(r, size)));
    n.mh = n.rows.length * size * LINE_HEIGHT;
  } else if (n.kind === 'lines') {
    n.mw = w;
    n.mh = (n.count ?? 3) * 18;
  } else if (n.kind === '_') {
    n.mw = 0;
    n.mh = 0;
  } else if (n.kind === 'diamond') {
    const maxW = Math.min(w, 300);
    n.tb = textBlock(n.label, maxW * 0.72);
    n.mw = Math.min(maxW, Math.max(150, n.tb.w / 0.72));
    n.mh = Math.max(84, n.tb.h / 0.45);
  } else if (n.kind === 'box' && !n.children.length) {
    const fill = n.flags.has('fill');
    const maxW = fill ? w : Math.min(w, 240);
    n.tb = textBlock(n.label, maxW - 28);
    n.mw = fill ? w : Math.max(104, n.tb.w + 32);
    n.mh = Math.max(hOf(n), 52, n.tb.h + 26);
  } else if (n.kind === 'row') {
    const k = n.children;
    const inner = w - gap * (k.length - 1);
    if (k.some(wOf)) {
      const ws = k.map((c) => wOf(c) || 1);
      const S = sum(ws);
      n.cw = ws.map((x) => (inner * x) / S);
    } else {
      const ns = k.map(nat);
      const s = sum(ns);
      n.cw = s > inner ? ns.map((x) => (x * inner) / s) : ns.slice();
      const extra = inner - sum(n.cw);
      const g = k.filter((c) => c.flags.has('grow') || c.flags.has('fill'));
      if (extra > 0 && g.length) k.forEach((c, i) => { if (g.includes(c)) n.cw![i] += extra / g.length; });
    }
    k.forEach((c, i) => measure(c, n.cw![i]));
    n.mw = sum(n.cw) + gap * Math.max(0, k.length - 1);
    n.mh = Math.max(hOf(n), 0, ...k.map((c) => c.mh ?? 0));
  } else if (n.kind === 'grid') {
    const c = num(n.attrs.cols, 2);
    const inner = w - gap * (c - 1);
    const cn = colNat(n);
    const s = sum(cn);
    n.colW = s > inner ? cn.map((x) => (x * inner) / s) : cn;
    n.rowH = [];
    n.children.forEach((k, i) => {
      measure(k, n.colW![i % c]);
      const r = Math.floor(i / c);
      n.rowH![r] = Math.max(n.rowH![r] || 0, k.mh ?? 0);
    });
    n.mw = sum(n.colW) + gap * (c - 1);
    n.mh = sum(n.rowH) + gap * Math.max(0, n.rowH.length - 1);
  } else {
    const side = sideOf(n);
    n.children.forEach((k) => measure(k, w - side * 2));
    const stackH = sum(n.children.map((k) => k.mh ?? 0)) + gap * Math.max(0, n.children.length - 1);
    n.mw = w;
    n.mh = Math.max(hOf(n), topOf(n) + stackH + (n.kind === 'col' ? 0 : PAD));
  }
}

function place(n: SNode, x: number, y: number, w: number, h: number, issues: string[]): void {
  const gap = gapOf(n);
  if (!isLayoutContainer(n)) {
    const fill = n.flags.has('fill');
    const aw = fill || n.kind === 'lines' ? w : n.mw ?? 0;
    const ah = fill ? h : n.mh ?? 0;
    n.x = n.kind === 'text' || n.kind === 'lines' ? x : x + (w - aw) / 2;
    n.y = y + (h - ah) / 2;
    n.w = aw;
    n.h = ah;
    return;
  }
  n.x = x; n.y = y; n.w = w; n.h = h;
  if (n.kind === 'row') {
    let cx = x;
    n.children.forEach((k, i) => { place(k, cx, y, n.cw![i], h, issues); cx += n.cw![i] + gap; });
    return;
  }
  if (n.kind === 'grid') {
    const c = num(n.attrs.cols, 2);
    let ry = y;
    n.rowH!.forEach((rh, r) => {
      let gx = x;
      for (let ci = 0; ci < c; ci++) {
        const k = n.children[r * c + ci];
        if (k) place(k, gx, ry, n.colW![ci], rh, issues);
        gx += n.colW![ci] + gap;
      }
      ry += rh + gap;
    });
    return;
  }
  const side = sideOf(n);
  let cy = y + topOf(n);
  const bottom = y + h - (n.kind === 'col' ? 0 : PAD);
  const kids = n.children;
  const natural = sum(kids.map((k) => k.mh ?? 0)) + gap * Math.max(0, kids.length - 1);
  let growers = kids.filter((k) => k.flags.has('grow'));
  // 末尾是容器时默认由它撑满
  const last = kids[kids.length - 1];
  if (!growers.length && last && isLayoutContainer(last)) growers = [last];
  const extra = Math.max(0, bottom - cy - natural);
  if (!growers.length && extra > 24 && n.kind !== 'box' && n.line >= 0) {
    issues.push(`留白：${nodeName(n)} 底部空 ${Math.round(extra)}px（给某个子元素加 grow，或去掉写死的 h）`);
  }
  for (const k of kids) {
    const kh = (k.mh ?? 0) + (growers.includes(k) ? extra / growers.length : 0);
    place(k, x + side, cy, w - side * 2, kh, issues);
    cy += kh + gap;
  }
}

/** 布局图排版。坐标以 (MARGIN, MARGIN) 为原点，宽度不超过 doc.maxWidth。 */
export function layoutDoc(doc: SDoc): void {
  const root = doc.root;
  const maxInner = doc.maxWidth - MARGIN * 2;
  const w = Math.min(maxInner, Math.ceil(nat(root)));
  measure(root, w);
  place(root, MARGIN, MARGIN, w, root.mh ?? 0, doc.layoutIssues);
}
