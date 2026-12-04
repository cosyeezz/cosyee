// 批注放置：目标旁边放得下就直接写在那里（虚线框，不画箭头）；
// 放不下就放到附近空白处，画箭头连到目标最近的边（指定了 .top 等就连那条边）。
// 批注箭头允许穿过方框。
import { textWidth } from './measure.ts';
import { rectBorderToward } from './idea.ts';
import type { Rect, SEdge, SNode, SNote, Side } from './types.ts';

export const NOTE_SIZE = 16;
export const NOTE_H = 34;
const GAP = 8;

export const noteWidth = (label: string) => textWidth(label, NOTE_SIZE) + 24;

const hit = (a: Rect, b: Rect, m = 0) =>
  a.x - m < b.x + b.w && b.x - m < a.x + a.w && a.y - m < b.y + b.h && b.y - m < a.y + a.h;
const inside = (a: Rect, b: Rect) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;

/** 线段与矩形相交（含端点在内） */
export function segHitsRect(p: [number, number], q: [number, number], r: Rect, inset = 0): boolean {
  const x1 = r.x + inset, x2 = r.x + r.w - inset, y1 = r.y + inset, y2 = r.y + r.h - inset;
  const steps = Math.max(8, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / 4));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = p[0] + (q[0] - p[0]) * t, y = p[1] + (q[1] - p[1]) * t;
    if (x > x1 && x < x2 && y > y1 && y < y2) return true;
  }
  return false;
}

export interface NoteEnv {
  leaves: SNode[];
  containers: SNode[];
  reserved: Rect[];
  edges: SEdge[];
  bounds: Rect;
}

function sideAnchor(t: Rect, side: Side): [number, number] {
  switch (side) {
    case 'top': return [t.x + t.w / 2, t.y];
    case 'bottom': return [t.x + t.w / 2, t.y + t.h];
    case 'left': return [t.x, t.y + t.h / 2];
    case 'right': return [t.x + t.w, t.y + t.h / 2];
  }
}

function adjacent(t: Rect, side: Side, w: number, h: number): Rect[] {
  const out: Rect[] = [];
  if (side === 'top' || side === 'bottom') {
    const y = side === 'top' ? t.y - GAP - h : t.y + t.h + GAP;
    for (const x of [t.x + t.w / 2 - w / 2, t.x, t.x + t.w - w]) out.push({ x, y, w, h });
  } else {
    const x = side === 'left' ? t.x - GAP - w : t.x + t.w + GAP;
    for (const y of [t.y + t.h / 2 - h / 2, t.y, t.y + t.h - h]) out.push({ x, y, w, h });
  }
  return out;
}

export function placeNotes(notes: SNote[], byKey: Map<string, SNode>, env: NoteEnv): void {
  const placed: Rect[] = [];
  const segs: [[number, number], [number, number]][] = [];
  for (const e of env.edges) if (e.pts) for (let i = 0; i < e.pts.length - 1; i++) segs.push([e.pts[i], e.pts[i + 1]]);
  const labelBoxes = env.edges.map((e) => e.labelBox).filter((b): b is Rect => !!b);
  let fallbackY = env.bounds.y + env.bounds.h + 24;

  for (const nt of notes) {
    const t = byKey.get(nt.target)!;
    const w = noteWidth(nt.label), h = NOTE_H;
    const free = (r: Rect, needBounds: boolean): boolean => {
      if (needBounds && !inside(r, env.bounds)) return false;
      for (const l of env.leaves) if (hit(r, l, 2)) return false;
      for (const x of env.reserved) if (hit(r, x, 2)) return false;
      for (const x of labelBoxes) if (hit(r, x, 2)) return false;
      for (const x of placed) if (hit(r, x, 6)) return false;
      for (const c of env.containers) if (c !== t && hit(r, c, 2) && !inside(r, { x: c.x + 3, y: c.y + 3, w: c.w - 6, h: c.h - 6 })) return false;
      for (const [p, q] of segs) if (segHitsRect(p, q, r, -2)) return false;
      return true;
    };
    const sides: Side[] = nt.side ? [nt.side] : ['right', 'top', 'bottom', 'left'];
    let box: Rect | undefined;
    for (const s of sides) {
      box = adjacent(t, s, w, h).find((r) => free(r, true));
      if (box) break;
    }
    if (box) {
      nt.box = box;
      placed.push(box);
      continue;
    }
    // 附近空白处：在内容范围内按网格找离目标最近的空位
    const target = nt.side ? sideAnchor(t, nt.side) : [t.x + t.w / 2, t.y + t.h / 2] as [number, number];
    const b = env.bounds;
    let best: Rect | undefined;
    let bestD = Infinity;
    for (let y = b.y; y + h <= b.y + b.h; y += 8) {
      for (let x = b.x; x + w <= b.x + b.w; x += 8) {
        const r = { x, y, w, h };
        const d = Math.hypot(x + w / 2 - target[0], y + h / 2 - target[1]);
        if (d >= bestD) continue;
        if (free(r, false)) { best = r; bestD = d; }
      }
    }
    if (!best) {
      const x = Math.max(b.x, Math.min(b.x + b.w - w, target[0] - w / 2));
      best = { x, y: fallbackY, w, h };
      fallbackY += h + 14;
    }
    nt.box = best;
    placed.push(best);
    const nc: [number, number] = [best.x + best.w / 2, best.y + best.h / 2];
    const to = nt.side ? sideAnchor(t, nt.side) : rectBorderToward(t, nc[0], nc[1]);
    const from = rectBorderToward(best, to[0], to[1]);
    // 终点往外让 5px，箭头不压在边框上
    const len = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1;
    const k = 5 / len;
    nt.arrow = { from, to: [to[0] - (to[0] - from[0]) * k, to[1] - (to[1] - from[1]) * k] };
  }
}
