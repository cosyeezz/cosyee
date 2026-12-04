// 排版流水线：解析 → 排版 → 拖动偏移 → 连线 → 批注 → 平移到边距 → 自检。
import { parseSketch } from './parse.ts';
import { BAR, HEAD, PAD, MARGIN, isLayoutContainer, layoutDoc } from './layout.ts';
import { bboxOf, decoRects, layoutIdea } from './idea.ts';
import { routeEdges } from './route.ts';
import { placeNotes } from './notes.ts';
import { runChecks } from './check.ts';
import type { Rect, SDoc, SNode } from './types.ts';

export interface Built {
  doc: SDoc;
  width: number;
  height: number;
  leaves: SNode[];
  containers: SNode[];
  /** 内容区（排版宽度的边界，用于出界检查） */
  content: Rect;
  issues: string[];
  /** 解析失败（无法排版） */
  fatal: boolean;
}

function walk(n: SNode, f: (n: SNode) => void): void {
  f(n);
  for (const k of n.children) walk(k, f);
}

function shiftNode(n: SNode, dx: number, dy: number): void {
  walk(n, (k) => { k.x += dx; k.y += dy; });
}

export function buildSketch(src: string): Built {
  const doc = parseSketch(src);
  const empty: Built = { doc, width: 0, height: 0, leaves: [], containers: [], content: { x: 0, y: 0, w: 0, h: 0 }, issues: [...doc.errors], fatal: true };
  if (!doc.lines.some((l) => l.trim()) || doc.errors.some((e) => e.includes('首行'))) return empty;

  let leaves: SNode[] = [];
  const containers: SNode[] = [];
  const reserved: Rect[] = [];
  let content: Rect;
  if (doc.mode === 'layout') {
    layoutDoc(doc);
    content = { x: doc.root.x, y: doc.root.y, w: doc.root.w, h: doc.root.h };
    walk(doc.root, (n) => {
      if (n === doc.root) return;
      if (isLayoutContainer(n)) {
        if (n.kind === 'win' || n.kind === 'box') containers.push(n);
      } else if (n.kind !== '_') leaves.push(n);
    });
  } else {
    leaves = layoutIdea(doc);
    content = bboxOf([...leaves, ...decoRects(doc)]);
  }

  for (const mv of doc.moves) {
    const n = doc.byKey.get(mv.id);
    if (n) shiftNode(n, mv.dx, mv.dy);
  }
  // 预留区：窗口标题栏、容器标题（在拖动之后计算）
  for (const c of containers) {
    if (c.kind === 'win') reserved.push({ x: c.x, y: c.y, w: c.w, h: BAR });
    else if (c.label) reserved.push({ x: c.x, y: c.y, w: c.w, h: PAD + HEAD });
  }
  for (const d of doc.decos) if (d.t === 'text') reserved.push(decoRects({ ...doc, decos: [d] })[0]);
  const circleBoxes = doc.decos.flatMap((d) => (d.t === 'circle' && d.d > 60 ? [{ x: d.cx - d.d / 2, y: d.cy - d.d / 2, w: d.d, h: d.d }] : []));

  routeEdges(doc.edges, doc.byKey);

  const all = (): Rect[] => [
    ...leaves, ...containers, ...decoRects(doc),
    ...doc.edges.flatMap((e) => [...(e.pts ?? []).map(([x, y]) => ({ x, y, w: 0, h: 0 })), ...(e.labelBox ? [e.labelBox] : [])]),
  ];
  const bounds = bboxOf(all());
  placeNotes(doc.notes, doc.byKey, {
    leaves, reserved, edges: doc.edges, bounds,
    containers: [...containers, ...circleBoxes.map((r) => ({ ...r }) as SNode)],
  });

  // 平移：内容外接框 + 16px 边距
  const rects = [...all(), ...doc.notes.flatMap((nt) => [nt.box!, ...(nt.arrow ? [{ x: nt.arrow.from[0], y: nt.arrow.from[1], w: 0, h: 0 }] : [])])];
  const bb = bboxOf(rects);
  const dx = MARGIN - bb.x, dy = MARGIN - bb.y;
  shiftNode(doc.root, dx, dy);
  for (const d of doc.decos) {
    if (d.t === 'line') { d.a = [d.a[0] + dx, d.a[1] + dy]; d.b = [d.b[0] + dx, d.b[1] + dy]; }
    else if (d.t === 'circle') { d.cx += dx; d.cy += dy; }
    else { d.x += dx; d.y += dy; }
  }
  for (const e of doc.edges) {
    e.pts = e.pts?.map(([x, y]) => [x + dx, y + dy]);
    if (e.labelBox) e.labelBox = { ...e.labelBox, x: e.labelBox.x + dx, y: e.labelBox.y + dy };
    if (e.labelPos) e.labelPos = { ...e.labelPos, x: e.labelPos.x + dx, y: e.labelPos.y + dy };
  }
  for (const nt of doc.notes) {
    nt.box = { ...nt.box!, x: nt.box!.x + dx, y: nt.box!.y + dy };
    if (nt.arrow) nt.arrow = { from: [nt.arrow.from[0] + dx, nt.arrow.from[1] + dy], to: [nt.arrow.to[0] + dx, nt.arrow.to[1] + dy] };
  }
  content = { ...content, x: content.x + dx, y: content.y + dy };

  const width = Math.ceil(bb.w + MARGIN * 2);
  const height = Math.ceil(bb.h + MARGIN * 2);
  const built: Built = { doc, width, height, leaves, containers, content, issues: [], fatal: false };
  built.issues = [...doc.errors, ...runChecks(built)];
  return built;
}
