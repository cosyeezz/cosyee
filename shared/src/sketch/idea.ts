// 创意图排版：6 种构图按槽位摆放元素；near 相对微调，at 粗网格（12×8）兜底。
import { textBlock, textWidth } from './measure.ts';
import type { Rect, SDoc, SNode } from './types.ts';

export const ICON_SHAPES: Record<string, [number, number]> = {
  person: [40, 58], db: [48, 56], check: [40, 40], cross: [36, 36], magnifier: [44, 44], spark: [44, 44],
};
/** 文字写在图形里面的：[最大文字宽, 横向内边距, 纵向内边距, 最小宽, 最小高, 底部附加高度] */
const INSIDE_SHAPES: Record<string, [number, number, number, number, number, number]> = {
  screen: [160, 18, 16, 120, 76, 18],
  phone: [84, 12, 26, 66, 112, 0],
  doc: [120, 16, 18, 84, 100, 0],
  bubble: [170, 16, 12, 90, 48, 14],
  think: [150, 30, 22, 110, 64, 18],
  cloud: [150, 30, 24, 120, 70, 0],
  box: [170, 14, 13, 96, 48, 0],
};
export const LABEL_GAP = 6;
const SUB = 13;

export const isEmphasis = (n: SNode) => n.flags.has('bold') || n.flags.has('ring') || n.flags.has('underline');

/** 图形主体底部附加高度（屏幕支架、气泡尾巴） */
export const shapeExtra = (n: SNode) => (n.render === 'inside' ? INSIDE_SHAPES[n.kind]?.[5] ?? 0 : 0);

export function sizeElement(n: SNode, scale = 1): void {
  n.scale = scale;
  if (n.kind === 'text') {
    const size = n.flags.has('big') ? 24 : 17;
    n.render = 'text';
    n.tb = textBlock(n.label, 300, size, SUB);
    n.w = Math.max(20, n.tb.w);
    n.h = Math.max(size * 1.4, n.tb.h);
    return;
  }
  const icon = ICON_SHAPES[n.kind];
  if (icon) {
    n.render = 'icon';
    n.iconW = icon[0] * scale;
    n.iconH = icon[1] * scale;
    n.tb = textBlock(n.label, 150, 17, SUB);
    n.w = Math.max(n.iconW, n.tb.w);
    n.h = n.iconH + (n.label ? LABEL_GAP + n.tb.h : 0);
    return;
  }
  const [maxT, px, py, minW, minH, extra] = INSIDE_SHAPES[n.kind] ?? INSIDE_SHAPES.box;
  n.render = 'inside';
  n.tb = textBlock(n.label, maxT, 17, SUB);
  n.w = Math.max(minW * scale, n.tb.w + px * 2);
  n.h = Math.max(minH * scale, n.tb.h + py * 2) + extra;
}

const elementsOf = (n: SNode): SNode[] => n.children.filter((k) => k.kind !== 'side');
const free = (n: SNode) => !n.near && !n.at;
const cxOf = (r: Rect) => r.x + r.w / 2;
const cyOf = (r: Rect) => r.y + r.h / 2;
const setCenter = (n: SNode, cx: number, cy: number) => { n.x = cx - n.w / 2; n.y = cy - n.h / 2; };
const hit = (a: Rect, b: Rect, m: number) =>
  a.x - m < b.x + b.w && b.x - m < a.x + a.w && a.y - m < b.y + b.h && b.y - m < a.y + a.h;

export function bboxOf(rs: Rect[]): Rect {
  if (!rs.length) return { x: 0, y: 0, w: 0, h: 0 };
  const x1 = Math.min(...rs.map((r) => r.x));
  const y1 = Math.min(...rs.map((r) => r.y));
  const x2 = Math.max(...rs.map((r) => r.x + r.w));
  const y2 = Math.max(...rs.map((r) => r.y + r.h));
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/** 矩形边界上朝 (tx,ty) 方向的点 */
export function rectBorderToward(r: Rect, tx: number, ty: number): [number, number] {
  const cx = cxOf(r), cy = cyOf(r);
  const dx = tx - cx, dy = ty - cy;
  if (!dx && !dy) return [cx, cy];
  const sx = dx ? r.w / 2 / Math.abs(dx) : Infinity;
  const sy = dy ? r.h / 2 / Math.abs(dy) : Infinity;
  const s = Math.min(sx, sy);
  return [cx + dx * s, cy + dy * s];
}

function layoutCompare(doc: SDoc, comp: SNode): void {
  const sides = comp.children.filter((k) => k.kind === 'side');
  const cols = sides.map((s) => s.children.filter(free));
  const titleH = 34, rowGap = 32, colGap = 96;
  const colW = sides.map((s, i) => Math.max(textWidth(s.label, 18) + 8, 60, ...cols[i].map((e) => e.w)));
  const rows = Math.max(0, ...cols.map((c) => c.length));
  const rowH: number[] = [];
  for (let r = 0; r < rows; r++) rowH[r] = Math.max(0, ...cols.map((c) => c[r]?.h ?? 0));
  const totalH = titleH + 14 + rowH.reduce((a, b) => a + b, 0) + rowGap * Math.max(0, rows - 1);
  let x = 0;
  sides.forEach((s, i) => {
    let y = titleH + 14;
    cols[i].forEach((e, r) => { setCenter(e, x + colW[i] / 2, y + rowH[r] / 2); y += rowH[r] + rowGap; });
    s.x = x; s.y = 0; s.w = colW[i]; s.h = totalH;
    doc.decos.push({ t: 'text', x: x + colW[i] / 2, y: titleH / 2, s: s.label, size: 18, anchor: 'middle', weight: 700, line: s.line, key: s.key });
    if (i < sides.length - 1) {
      const dx = x + colW[i] + colGap / 2;
      doc.decos.push({ t: 'line', a: [dx, 0], b: [dx, totalH], dash: true, gray: true });
    }
    x += colW[i] + colGap;
  });
}

function layoutHub(doc: SDoc, els: SNode[]): void {
  const [c, ...sats] = els;
  if (!c) return;
  setCenter(c, 0, 0);
  const n = sats.length;
  if (!n) return;
  const maxSat = Math.max(...sats.map((s) => Math.hypot(s.w, s.h)));
  let R = Math.hypot(c.w, c.h) / 2 + maxSat / 2 + 24;
  for (let iter = 0; iter < 80; iter++) {
    sats.forEach((s, i) => {
      const a = -Math.PI / 2 + (i * 2 * Math.PI) / n;
      setCenter(s, Math.cos(a) * R * 1.35, Math.sin(a) * R * 0.85);
    });
    const all = [c, ...sats];
    let ok = true;
    for (let i = 0; i < all.length && ok; i++) for (let j = i + 1; j < all.length; j++) if (hit(all[i], all[j], 18)) { ok = false; break; }
    if (ok) break;
    R += 10;
  }
  for (const s of sats) {
    const a = rectBorderToward(c, cxOf(s), cyOf(s));
    const b = rectBorderToward(s, cxOf(c), cyOf(c));
    const k = 6 / Math.max(1, Math.hypot(b[0] - a[0], b[1] - a[1]));
    doc.decos.push({ t: 'line', a: [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k], b: [b[0] - (b[0] - a[0]) * k, b[1] - (b[1] - a[1]) * k], width: 1.3 });
  }
}

function layoutJourney(doc: SDoc, els: SNode[]): void {
  const per = 4, gap = 72, rowGap = 64;
  const cellW = Math.max(0, ...els.map((e) => e.w)) + gap;
  const rowsN = Math.ceil(els.length / per);
  let y = 0;
  for (let r = 0; r < rowsN; r++) {
    const row = els.slice(r * per, r * per + per);
    const rh = Math.max(...row.map((e) => e.h));
    row.forEach((e, j) => {
      const col = r % 2 === 0 ? j : per - 1 - j;
      setCenter(e, col * cellW + cellW / 2, y + rh / 2);
    });
    y += rh + rowGap;
  }
  for (let i = 0; i < els.length - 1; i++) {
    doc.edges.push({ a: els[i].key, b: els[i + 1].key, label: '', bold: false, dash: false, line: -1, auto: true });
  }
}

const isBubble = (n: SNode) => n.kind === 'bubble' || n.kind === 'think';

function layoutScene(doc: SDoc, els: SNode[]): void {
  const actors = els.filter((e) => !isBubble(e));
  const over = new Map<SNode, SNode[]>();
  els.forEach((e, i) => {
    if (!isBubble(e)) return;
    const prev = els.slice(0, i).reverse().find((k) => !isBubble(k));
    const host = prev ?? els.slice(i + 1).find((k) => !isBubble(k));
    if (!host) { actors.push(e); return; }
    over.set(host, [...(over.get(host) ?? []), e]);
  });
  let x = 0;
  for (const a of actors) {
    const bubbles = over.get(a) ?? [];
    const cell = Math.max(a.w, ...bubbles.map((b) => b.w));
    a.x = x + (cell - a.w) / 2;
    a.y = -a.h;
    let top = a.y - 12;
    for (const b of bubbles) {
      b.x = a.x + a.w / 2 - b.w / 2 + Math.min(18, (cell - b.w) / 2);
      b.y = top - b.h;
      top = b.y - 12;
    }
    x += cell + 48;
  }
  if (actors.length) doc.decos.push({ t: 'line', a: [-24, 6], b: [x - 48 + 24, 6], gray: true, width: 1.4 });
}

function layoutZoom(doc: SDoc, els: SNode[]): void {
  const [whole, ...detail] = els;
  if (!whole) return;
  sizeElement(whole, 1.7);
  whole.x = 0;
  whole.y = 0;
  const stackW = Math.max(0, ...detail.map((d) => d.w));
  const stackH = detail.reduce((h, d) => h + d.h, 0) + 16 * Math.max(0, detail.length - 1);
  const D = Math.max(140, Math.hypot(stackW, stackH) + 28);
  const bcx = whole.w + 90 + D / 2;
  const bcy = whole.h / 2;
  let y = bcy - stackH / 2;
  for (const d of detail) { d.x = bcx - d.w / 2; d.y = y; y += d.h + 16; }
  // 小圈放在整体的右下区域，避开居中的文字
  const bodyH = whole.render === 'icon' ? whole.iconH ?? 0 : whole.h - shapeExtra(whole);
  const scx = whole.x + whole.w * 0.74;
  const scy = whole.y + bodyH * 0.72;
  const sd = 30;
  doc.decos.push(
    { t: 'circle', cx: scx, cy: scy, d: sd },
    { t: 'circle', cx: bcx, cy: bcy, d: D },
    { t: 'line', a: [scx, scy - sd / 2], b: [bcx, bcy - D / 2], dash: true, gray: true },
    { t: 'line', a: [scx, scy + sd / 2], b: [bcx, bcy + D / 2], dash: true, gray: true },
  );
}

function layoutStack(els: SNode[]): void {
  const h = 52, gap = 14;
  const W = Math.max(260, ...els.map((e) => (e.tb?.w ?? 0) + (ICON_SHAPES[e.kind] ? 40 : 0) + 120));
  els.forEach((e, i) => {
    e.render = 'slab';
    e.w = W;
    e.h = Math.max(h, (e.tb?.h ?? 0) + 20);
    e.x = 0;
    e.y = (els.length - 1 - i) * (h + gap);
  });
}

function placeNear(doc: SDoc, n: SNode): void {
  const t = doc.byKey.get(n.near!.target);
  if (!t) return;
  const g = 28;
  switch (n.near!.dir) {
    case 'right': n.x = t.x + t.w + g; n.y = cyOf(t) - n.h / 2; break;
    case 'left': n.x = t.x - g - n.w; n.y = cyOf(t) - n.h / 2; break;
    case 'above': n.x = cxOf(t) - n.w / 2; n.y = t.y - g - n.h; break;
    case 'below': n.x = cxOf(t) - n.w / 2; n.y = t.y + t.h + g; break;
  }
}

/** 创意图排版；返回所有元素（叶子） */
export function layoutIdea(doc: SDoc): SNode[] {
  const top = doc.root.children;
  const comp = top.find((k) => k.kind === doc.composition);
  const titles = top.filter((k) => k.kind === 'text');
  const all: SNode[] = [];
  if (comp) {
    for (const k of comp.children) {
      if (k.kind === 'side') for (const e of k.children) all.push(e);
      else all.push(k);
    }
  }
  for (const e of all) sizeElement(e);
  for (const t of titles) sizeElement(t);
  if (comp) {
    const els = elementsOf(comp).filter(free);
    switch (comp.kind) {
      case 'compare': layoutCompare(doc, comp); break;
      case 'hub': layoutHub(doc, els); break;
      case 'journey': layoutJourney(doc, els); break;
      case 'scene': layoutScene(doc, els); break;
      case 'zoom': layoutZoom(doc, els); break;
      case 'stack': layoutStack(els); break;
    }
  }
  // near：按书写顺序依次相对目标摆放
  for (const e of all) if (e.near && !e.at) placeNear(doc, e);
  // at：12×8 粗网格，网格铺在已摆元素的外接框上（至少 640×400）
  const atEls = all.filter((e) => e.at);
  if (atEls.length) {
    const placed = all.filter((e) => !e.at);
    const b = bboxOf(placed);
    const gw = Math.max(640, b.w), gh = Math.max(400, b.h);
    const gx = placed.length ? b.x + b.w / 2 - gw / 2 : 0;
    const gy = placed.length ? b.y + b.h / 2 - gh / 2 : 0;
    for (const e of atEls) {
      const [c, r] = e.at!;
      setCenter(e, gx + ((Math.max(0, Math.min(11, c)) + 0.5) * gw) / 12, gy + ((Math.max(0, Math.min(7, r)) + 0.5) * gh) / 8);
    }
  }
  // 标题放在最上方，左对齐
  if (titles.length) {
    const b = bboxOf([...all, ...decoRects(doc)]);
    let y = b.y - 16 - titles.reduce((h, t) => h + t.h + 8, -8);
    for (const t of titles) { t.x = b.x; t.y = y; y += t.h + 8; }
  }
  return [...titles, ...all];
}

/** 装饰的外接框（用于算画布和批注避让） */
export function decoRects(doc: SDoc): Rect[] {
  return doc.decos.map((d) => {
    if (d.t === 'line') return { x: Math.min(d.a[0], d.b[0]), y: Math.min(d.a[1], d.b[1]), w: Math.abs(d.a[0] - d.b[0]), h: Math.abs(d.a[1] - d.b[1]) };
    if (d.t === 'circle') return { x: d.cx - d.d / 2, y: d.cy - d.d / 2, w: d.d, h: d.d };
    const w = textWidth(d.s, d.size);
    return { x: d.anchor === 'middle' ? d.x - w / 2 : d.x, y: d.y - d.size * 0.7, w, h: d.size * 1.4 };
  });
}
