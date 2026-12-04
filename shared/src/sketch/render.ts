// 用 roughjs 的 generator（Node 与浏览器通用）把排好的场景转成按元素分组的 path。
// 种子由元素 key 决定：同一份源码每次画出来一样，拖动一个元素不影响其他元素的笔触。
import rough from 'roughjs';
import type { Options } from 'roughjs/bin/core';
import { buildSketch, type Built } from './engine.ts';
import { BAR, PAD, isLayoutContainer } from './layout.ts';
import { ICON_SHAPES, LABEL_GAP, shapeExtra } from './idea.ts';
import { EDGE_LABEL_SIZE } from './route.ts';
import { NOTE_SIZE } from './notes.ts';
import { LINE_HEIGHT } from './measure.ts';
import type { Rect, SNode } from './types.ts';

export const SKETCH_FONT = '"Kaiti SC", KaiTi, STKaiti, "LXGW WenKai", "Xingkai SC", serif';
const INK = '#1f1f1f';
const GRAY = '#8a8a8a';
const SOFT = '#555555';

export interface SkPath { d: string; stroke: string; width: number; fill?: string; dash?: string }
export interface SkText { x: number; y: number; s: string; size: number; anchor: 'start' | 'middle'; color: string; weight: number }
export interface SkItem {
  /** 元素 key（节点 id 或 `#行号`）；连线、批注、装饰用 `edge:` / `note:` / `deco:` 前缀 */
  key: string;
  /** 源码行号（0 起），-1 表示没有对应源码行 */
  line: number;
  kind: string;
  box: Rect;
  paths: SkPath[];
  texts: SkText[];
  /** 可拖动（生成 move 行） */
  drag: boolean;
  /** 可改字（改源码里这一行的文字） */
  edit: boolean;
  /** 当前文字（编辑框初值） */
  label: string;
  /** 自身与所有祖先容器的 key：拖动容器时子元素一起动 */
  chain: string[];
}

export interface SketchScene {
  mode: 'layout' | 'idea';
  width: number;
  height: number;
  items: SkItem[];
  issues: string[];
  /** 解析失败，无法出图 */
  fatal: boolean;
}

const gen = rough.generator();

function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (Math.abs(h) % 2147483646) + 1;
}

class Pen {
  paths: SkPath[] = [];
  texts: SkText[] = [];
  private n = 0;
  constructor(private seed: number) {}
  o(x: Options = {}): Options {
    return { roughness: 1.1, bowing: 1, stroke: INK, strokeWidth: 1.5, seed: this.seed + this.n++, fixedDecimalPlaceDigits: 1, ...x };
  }
  add(drawable: ReturnType<typeof gen.line>, dash?: boolean): void {
    for (const p of gen.toPaths(drawable)) {
      this.paths.push({ d: p.d, stroke: p.stroke, width: p.strokeWidth, ...(p.fill && p.fill !== 'none' ? { fill: p.fill } : {}), ...(dash ? { dash: '7 6' } : {}) });
    }
  }
  line(x1: number, y1: number, x2: number, y2: number, x: Options = {}, dash = false) { this.add(gen.line(x1, y1, x2, y2, this.o(x)), dash); }
  rect(r: Rect, x: Options = {}, dash = false) { this.add(gen.rectangle(r.x, r.y, r.w, r.h, this.o(x)), dash); }
  ellipse(cx: number, cy: number, w: number, h: number, x: Options = {}, dash = false) { this.add(gen.ellipse(cx, cy, w, h, this.o(x)), dash); }
  poly(pts: [number, number][], x: Options = {}, dash = false) { this.add(gen.polygon(pts, this.o(x)), dash); }
  path(pts: [number, number][], x: Options = {}, dash = false) { this.add(gen.linearPath(pts, this.o(x)), dash); }
  curve(pts: [number, number][], x: Options = {}, dash = false) { this.add(gen.curve(pts, this.o(x)), dash); }
  svgPath(d: string, x: Options = {}, dash = false) { this.add(gen.path(d, this.o(x)), dash); }
  arc(cx: number, cy: number, w: number, h: number, a: number, b: number, x: Options = {}) { this.add(gen.arc(cx, cy, w, h, a, b, false, this.o(x))); }
  text(x: number, y: number, s: string, size: number, opt: Partial<Pick<SkText, 'anchor' | 'color' | 'weight'>> = {}) {
    this.texts.push({ x, y, s, size, anchor: opt.anchor ?? 'start', color: opt.color ?? INK, weight: opt.weight ?? 400 });
  }
  head(p: [number, number], q: [number, number], width: number) {
    const a = Math.atan2(q[1] - p[1], q[0] - p[0]);
    for (const s of [-1, 1]) this.line(q[0], q[1], q[0] - 13 * Math.cos(a + s * 0.45), q[1] - 13 * Math.sin(a + s * 0.45), { strokeWidth: width });
  }
}

/** 文字块居中画在 (cx, cy) */
function drawBlock(pen: Pen, n: SNode, cx: number, cy: number, bold: boolean): number {
  const tb = n.tb!;
  let y = cy - tb.h / 2;
  for (const r of tb.rows) {
    pen.text(cx, y + (r.size * LINE_HEIGHT) / 2, r.s, r.size, { anchor: 'middle', color: r.muted ? GRAY : INK, weight: bold && !r.muted ? 700 : 400 });
    y += r.size * LINE_HEIGHT;
  }
  return y;
}

function drawIcon(pen: Pen, kind: string, ix: number, iy: number, iw: number, ih: number, sw: number): void {
  const cx = ix + iw / 2;
  const o = { strokeWidth: sw };
  switch (kind) {
    case 'person': {
      const d = iw * 0.48;
      pen.ellipse(cx, iy + d / 2, d, d, o);
      const neck = iy + d, hip = iy + ih * 0.68;
      pen.line(cx, neck, cx, hip, o);
      pen.path([[ix, iy + ih * 0.58], [cx, neck + ih * 0.08], [ix + iw, iy + ih * 0.58]], o);
      pen.path([[ix + iw * 0.15, iy + ih], [cx, hip], [ix + iw * 0.85, iy + ih]], o);
      break;
    }
    case 'db': {
      const eh = ih * 0.28;
      pen.ellipse(cx, iy + eh / 2, iw, eh, o);
      pen.line(ix, iy + eh / 2, ix, iy + ih - eh / 2, o);
      pen.line(ix + iw, iy + eh / 2, ix + iw, iy + ih - eh / 2, o);
      pen.arc(cx, iy + ih / 2, iw, eh, 0, Math.PI, o);
      pen.arc(cx, iy + ih - eh / 2, iw, eh, 0, Math.PI, o);
      break;
    }
    case 'check':
      pen.path([[ix, iy + ih * 0.55], [ix + iw * 0.38, iy + ih * 0.92], [ix + iw, iy + ih * 0.08]], { strokeWidth: sw + 1.3 });
      break;
    case 'cross':
      pen.line(ix, iy, ix + iw, iy + ih, { strokeWidth: sw + 1.3 });
      pen.line(ix + iw, iy, ix, iy + ih, { strokeWidth: sw + 1.3 });
      break;
    case 'magnifier': {
      const d = iw * 0.66;
      pen.ellipse(ix + d / 2 + 1, iy + d / 2 + 1, d, d, o);
      pen.line(ix + d * 0.92, iy + d * 0.92, ix + iw, iy + ih, { strokeWidth: sw + 1.5 });
      break;
    }
    case 'spark': {
      const cy = iy + ih / 2;
      for (let i = 0; i < 8; i++) {
        const a = (i * Math.PI) / 4;
        const r1 = iw * 0.14, r2 = (i % 2 ? 0.32 : 0.5) * iw;
        pen.line(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1, cx + Math.cos(a) * r2, cy + Math.sin(a) * r2, o);
      }
      break;
    }
  }
}

function cloudPath(x: number, y: number, w: number, h: number): string {
  const cx = x + w / 2, cy = y + h / 2, n = 9;
  const pts: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const a = (i * 2 * Math.PI) / n - Math.PI / 2;
    pts.push([cx + Math.cos(a) * (w / 2 - 8), cy + Math.sin(a) * (h / 2 - 6)]);
  }
  let d = `M ${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
  for (let i = 1; i <= n; i++) {
    const p = pts[i % n], q = pts[i - 1];
    const r = Math.hypot(p[0] - q[0], p[1] - q[1]) * 0.58;
    d += ` A ${r.toFixed(1)} ${r.toFixed(1)} 0 0 1 ${p[0].toFixed(1)} ${p[1].toFixed(1)}`;
  }
  return d + ' Z';
}

function roundRectPath(x: number, y: number, w: number, h: number, r: number): string {
  return `M ${x + r} ${y} H ${x + w - r} Q ${x + w} ${y} ${x + w} ${y + r} V ${y + h - r} Q ${x + w} ${y + h} ${x + w - r} ${y + h} H ${x + r} Q ${x} ${y + h} ${x} ${y + h - r} V ${y + r} Q ${x} ${y} ${x + r} ${y} Z`;
}

function drawIdea(pen: Pen, n: SNode): void {
  const bold = n.flags.has('bold');
  const dash = n.flags.has('dash');
  const sw = bold ? 2.8 : 1.5;
  const o = { strokeWidth: sw, ...(dash ? { stroke: SOFT } : {}) };
  const cx = n.x + n.w / 2;
  let textBottom = n.y + n.h;
  if (n.render === 'text') {
    textBottom = drawBlock(pen, n, cx, n.y + n.h / 2, bold || n.flags.has('big'));
  } else if (n.render === 'icon') {
    const iw = n.iconW!, ih = n.iconH!;
    drawIcon(pen, n.kind, cx - iw / 2, n.y, iw, ih, sw);
    if (n.label) textBottom = drawBlock(pen, n, cx, n.y + ih + LABEL_GAP + n.tb!.h / 2, bold);
  } else if (n.render === 'slab') {
    const sk = 22;
    pen.poly([[n.x + sk, n.y], [n.x + n.w, n.y], [n.x + n.w - sk, n.y + n.h], [n.x, n.y + n.h]], o, dash);
    const icon = ICON_SHAPES[n.kind];
    let tx = cx;
    if (icon) {
      const ih = n.h - 18, iw = (icon[0] / icon[1]) * ih;
      drawIcon(pen, n.kind, n.x + sk + 16, n.y + 9, iw, ih, sw);
      tx += (iw + 16) / 2;
    }
    textBottom = drawBlock(pen, n, tx, n.y + n.h / 2, bold);
  } else {
    const bh = n.h - shapeExtra(n);
    const body: Rect = { x: n.x, y: n.y, w: n.w, h: bh };
    switch (n.kind) {
      case 'screen':
        pen.rect(body, o, dash);
        pen.line(cx, n.y + bh, cx, n.y + n.h - 3, o);
        pen.line(cx - 22, n.y + n.h - 2, cx + 22, n.y + n.h - 2, o);
        break;
      case 'phone':
        pen.svgPath(roundRectPath(n.x, n.y, n.w, n.h, 10), o, dash);
        pen.line(cx - 8, n.y + 9, cx + 8, n.y + 9, { strokeWidth: 1.2 });
        pen.ellipse(cx, n.y + n.h - 10, 8, 8, { strokeWidth: 1.2, roughness: 0.5 });
        break;
      case 'doc': {
        const f = 16;
        pen.poly([[n.x, n.y], [n.x + n.w - f, n.y], [n.x + n.w, n.y + f], [n.x + n.w, n.y + n.h], [n.x, n.y + n.h]], o, dash);
        pen.path([[n.x + n.w - f, n.y], [n.x + n.w - f, n.y + f], [n.x + n.w, n.y + f]], { strokeWidth: 1.2 });
        break;
      }
      case 'bubble':
        pen.svgPath(roundRectPath(n.x, n.y, n.w, bh, 12), o, dash);
        pen.path([[n.x + 18, n.y + bh - 1], [n.x + 12, n.y + n.h], [n.x + 34, n.y + bh - 1]], o);
        break;
      case 'think':
        pen.ellipse(cx, n.y + bh / 2, n.w, bh, o, dash);
        pen.ellipse(n.x + n.w * 0.22, n.y + bh + 6, 10, 9, { strokeWidth: 1.3, roughness: 0.6 });
        pen.ellipse(n.x + n.w * 0.14, n.y + n.h - 3, 6, 6, { strokeWidth: 1.3, roughness: 0.6 });
        break;
      case 'cloud':
        pen.svgPath(cloudPath(n.x, n.y, n.w, n.h), o, dash);
        break;
      default:
        pen.rect(body, o, dash);
    }
    textBottom = drawBlock(pen, n, cx, n.y + bh / 2, bold);
  }
  if (n.flags.has('ring')) pen.ellipse(cx, n.y + n.h / 2, n.w * 1.18 + 24, n.h * 1.12 + 22, { strokeWidth: 2.2, roughness: 1.6 });
  if (n.flags.has('underline')) {
    const w = Math.min(n.w, (n.tb?.w ?? n.w) + 10);
    pen.line(cx - w / 2, textBottom + 3, cx + w / 2, textBottom + 3, { strokeWidth: 2.6, roughness: 1.4 });
  }
}

function drawLayout(pen: Pen, n: SNode): void {
  const bold = n.flags.has('bold');
  const dash = n.flags.has('dash');
  const st = { strokeWidth: bold ? 2.8 : 1.5, ...(dash ? { stroke: SOFT } : {}) };
  const cx = n.x + n.w / 2, cy = n.y + n.h / 2;
  if (n.kind === 'text') {
    n.rows!.forEach((r, i) => pen.text(n.x, n.y + n.size! * (0.7 + i * 1.4), r, n.size!, { weight: n.flags.has('big') || bold ? 700 : 400 }));
  } else if (n.kind === 'lines') {
    for (let i = 0; i < (n.count ?? 3); i++) {
      const y = n.y + 9 + i * 18;
      pen.line(n.x + 4, y, n.x + 4 + (n.w - 8) * (i % 3 === 2 ? 0.6 : 1), y, { stroke: '#b0b0b0', strokeWidth: 3, roughness: 1.5 });
    }
  } else if (n.kind === 'diamond') {
    pen.poly([[cx, n.y], [n.x + n.w, cy], [cx, n.y + n.h], [n.x, cy]], st, dash);
    drawBlock(pen, n, cx, cy, bold);
  } else if (n.kind === 'box') {
    pen.rect(n, st, dash);
    if (isLayoutContainer(n)) { if (n.label) pen.text(n.x + PAD, n.y + PAD + 8, n.label, 15, { weight: 700 }); }
    else drawBlock(pen, n, cx, cy, bold);
  } else if (n.kind === 'win') {
    pen.rect(n, { strokeWidth: 1.8 });
    pen.line(n.x, n.y + BAR, n.x + n.w, n.y + BAR);
    [0, 1, 2].forEach((i) => pen.ellipse(n.x + 16 + i * 14, n.y + BAR / 2, 8, 8, { roughness: 0.5 }));
    pen.text(n.x + 64, n.y + BAR / 2 + 1, n.label, 16, { weight: 700 });
  }
}

function ancestors(n: SNode): string[] {
  const out: string[] = [];
  for (let p: SNode | undefined = n; p && p.line >= 0; p = p.parent) out.push(p.key);
  return out;
}

export function sceneFromBuilt(b: Built): SketchScene {
  const { doc } = b;
  const items: SkItem[] = [];
  if (b.fatal) return { mode: doc.mode, width: 0, height: 0, items, issues: b.issues, fatal: true };
  const push = (key: string, line: number, kind: string, box: Rect, pen: Pen, extra: Partial<SkItem> = {}) =>
    items.push({ key, line, kind, box: { x: box.x, y: box.y, w: box.w, h: box.h }, paths: pen.paths, texts: pen.texts, drag: false, edit: false, label: '', chain: [key], ...extra });

  // 装饰
  doc.decos.forEach((d, i) => {
    const pen = new Pen(hashSeed(`deco${i}`));
    if (d.t === 'line') pen.line(d.a[0], d.a[1], d.b[0], d.b[1], { strokeWidth: d.width ?? 1.4, ...(d.gray ? { stroke: GRAY } : {}) }, !!d.dash);
    else if (d.t === 'circle') pen.ellipse(d.cx, d.cy, d.d, d.d, { strokeWidth: d.d < 60 ? 2.2 : 1.6, ...(d.gray ? { stroke: GRAY } : {}) }, !!d.dash);
    else pen.text(d.x, d.y, d.s, d.size, { anchor: d.anchor, weight: d.weight });
    const r = d.t === 'text' ? { x: d.x - (d.anchor === 'middle' ? 60 : 0), y: d.y - d.size, w: 120, h: d.size * 2 } : { x: 0, y: 0, w: 0, h: 0 };
    push(d.t === 'text' ? `deco:${d.key}` : `deco:${i}`, d.t === 'text' ? d.line : -1, `deco-${d.t}`, r, pen, d.t === 'text' ? { edit: true, label: d.s } : {});
  });

  // 元素：容器先画，叶子后画
  const order: SNode[] = doc.mode === 'layout' ? [...b.containers, ...b.leaves] : b.leaves;
  for (const n of order) {
    const pen = new Pen(hashSeed(n.key));
    if (doc.mode === 'layout') drawLayout(pen, n); else drawIdea(pen, n);
    const editable = !['lines', '_', 'row', 'col', 'grid'].includes(n.kind);
    push(n.key, n.line, n.kind, n, pen, { drag: true, edit: editable, label: n.label, chain: ancestors(n) });
  }

  // 连线
  doc.edges.forEach((e, i) => {
    const pts = e.pts ?? [];
    if (pts.length < 2) return;
    const pen = new Pen(hashSeed(`edge:${e.a}>${e.b}`));
    const sw = e.bold ? 2.8 : 1.5;
    for (let k = 0; k < pts.length - 1; k++) pen.line(pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1], { strokeWidth: sw, ...(e.dash ? { stroke: SOFT } : {}) }, e.dash);
    pen.head(pts[pts.length - 2], pts[pts.length - 1], sw);
    if (e.label && e.labelPos) pen.text(e.labelPos.x, e.labelPos.y, e.label, EDGE_LABEL_SIZE, { anchor: e.labelPos.anchor, color: SOFT });
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const box = e.labelBox ?? { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
    push(`edge:${i}`, e.line, 'edge', box, pen, { edit: !e.auto && !!e.label, label: e.label });
  });

  // 批注
  doc.notes.forEach((nt, i) => {
    const pen = new Pen(hashSeed(`note:${nt.target}:${i}`));
    const r = nt.box!;
    pen.rect(r, { strokeWidth: 1.3 }, true);
    pen.text(r.x + 12, r.y + r.h / 2 + 1, nt.label, NOTE_SIZE);
    if (nt.arrow) {
      const { from: s, to: e } = nt.arrow;
      const mid: [number, number] = [(s[0] + e[0]) / 2 + (e[1] - s[1]) * 0.12, (s[1] + e[1]) / 2 - (e[0] - s[0]) * 0.12];
      pen.curve([s, mid, e], { strokeWidth: 1.4 });
      pen.head(mid, e, 1.4);
    }
    push(`note:${i}`, nt.line, 'note', r, pen, { edit: true, label: nt.label });
  });

  return { mode: doc.mode, width: b.width, height: b.height, items, issues: b.issues, fatal: false };
}

export function sketchScene(src: string): SketchScene {
  return sceneFromBuilt(buildSketch(src));
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function sceneToSvg(scene: SketchScene): string {
  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${scene.width}" height="${scene.height}" viewBox="0 0 ${scene.width} ${scene.height}">`);
  parts.push(`<rect width="100%" height="100%" fill="#ffffff"/>`);
  for (const it of scene.items) {
    parts.push(`<g data-key="${esc(it.key)}">`);
    for (const p of it.paths) {
      parts.push(`<path d="${p.d}" stroke="${p.stroke}" stroke-width="${p.width}" fill="${p.fill ?? 'none'}" stroke-linecap="round" stroke-linejoin="round"${p.dash ? ` stroke-dasharray="${p.dash}"` : ''}/>`);
    }
    for (const t of it.texts) {
      parts.push(`<text x="${t.x.toFixed(1)}" y="${t.y.toFixed(1)}" font-size="${t.size}" font-family='${SKETCH_FONT}' text-anchor="${t.anchor}" dominant-baseline="middle" font-weight="${t.weight}" fill="${t.color}">${esc(t.s)}</text>`);
    }
    parts.push('</g>');
  }
  parts.push('</svg>');
  return parts.join('');
}
