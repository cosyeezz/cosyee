// 连线路由：两框在竖直或水平方向有重叠时走直线，否则拐一个弯。
import { textWidth } from './measure.ts';
import type { SEdge, SNode } from './types.ts';

const cx = (n: SNode) => n.x + n.w / 2;
const cy = (n: SNode) => n.y + n.h / 2;

function edgeY(n: SNode, x: number, dir: number): number {
  if (n.kind !== 'diamond') return dir > 0 ? n.y + n.h : n.y;
  const k = 1 - Math.abs(x - cx(n)) / (n.w / 2);
  return cy(n) + dir * (n.h / 2) * Math.max(0, k);
}
function edgeX(n: SNode, y: number, dir: number): number {
  if (n.kind !== 'diamond') return dir > 0 ? n.x + n.w : n.x;
  const k = 1 - Math.abs(y - cy(n)) / (n.h / 2);
  return cx(n) + dir * (n.w / 2) * Math.max(0, k);
}

export function route(a: SNode, b: SNode): [number, number][] {
  const ox = [Math.max(a.x, b.x), Math.min(a.x + a.w, b.x + b.w)];
  const oy = [Math.max(a.y, b.y), Math.min(a.y + a.h, b.y + b.h)];
  if (ox[1] - ox[0] > 20) {
    const x = Math.abs(cx(a) - cx(b)) < 1 ? cx(a) : (ox[0] + ox[1]) / 2;
    const d = cy(b) > cy(a) ? 1 : -1;
    return [[x, edgeY(a, x, d)], [x, edgeY(b, x, -d)]];
  }
  if (oy[1] - oy[0] > 20) {
    const y = Math.abs(cy(a) - cy(b)) < 1 ? cy(a) : (oy[0] + oy[1]) / 2;
    const d = cx(b) > cx(a) ? 1 : -1;
    return [[edgeX(a, y, d), y], [edgeX(b, y, -d), y]];
  }
  const d = cx(b) > cx(a) ? 1 : -1;
  const dy = cy(b) > cy(a) ? 1 : -1;
  return [[edgeX(a, cy(a), d), cy(a)], [cx(b), cy(a)], [cx(b), edgeY(b, cx(b), -dy)]];
}

export const EDGE_LABEL_SIZE = 16;

/** 路由并算出标签位置与外框 */
export function routeEdges(edges: SEdge[], byKey: Map<string, SNode>): void {
  for (const e of edges) {
    const a = byKey.get(e.a)!, b = byKey.get(e.b)!;
    e.pts = route(a, b);
    if (!e.label) continue;
    const [p, q] = e.pts.length === 2 ? e.pts : [e.pts[0], e.pts[1]];
    const mx = (p[0] + q[0]) / 2, my = (p[1] + q[1]) / 2;
    const vert = Math.abs(q[0] - p[0]) < 1;
    const w = textWidth(e.label, EDGE_LABEL_SIZE), h = EDGE_LABEL_SIZE * 1.3;
    e.labelPos = vert ? { x: mx + 10, y: my, anchor: 'start' } : { x: mx, y: my - 13, anchor: 'middle' };
    e.labelBox = vert ? { x: mx + 10, y: my - h / 2, w, h } : { x: mx - w / 2, y: my - 13 - h / 2, w, h };
  }
}
