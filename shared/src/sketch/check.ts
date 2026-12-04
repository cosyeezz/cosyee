// 自检：每条问题都带修改建议。批注箭头穿框不算问题。
import { segHitsRect } from './notes.ts';
import { isEmphasis } from './idea.ts';
import { textWidth } from './measure.ts';
import type { Built } from './engine.ts';
import type { Rect, SNode } from './types.ts';

const nameOf = (n: SNode) => n.id || n.label.split('|')[0] || n.kind;
const hit = (a: Rect, b: Rect, m: number) =>
  a.x + m < b.x + b.w && b.x + m < a.x + a.w && a.y + m < b.y + b.h && b.y + m < a.y + a.h;

export function runChecks(b: Built): string[] {
  const { doc, leaves } = b;
  const issues: string[] = [...doc.layoutIssues];
  const solid = leaves.filter((l) => l.w > 0 && l.h > 0);

  // 重叠
  const boxes: { r: Rect; name: string }[] = [
    ...solid.map((l) => ({ r: l as Rect, name: nameOf(l) })),
    ...doc.notes.map((nt) => ({ r: nt.box!, name: `批注「${nt.label}」` })),
  ];
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      if (hit(boxes[i].r, boxes[j].r, 2)) issues.push(`重叠：${boxes[i].name} / ${boxes[j].name}（拉开间距：调大 gap，或放进不同的 row / col）`);
    }
  }

  // 流程连线穿框、标签压框
  for (const e of doc.edges) {
    const a = doc.byKey.get(e.a), z = doc.byKey.get(e.b);
    const pts = e.pts ?? [];
    const crossed = new Set<SNode>();
    for (let i = 0; i < pts.length - 1; i++) {
      for (const l of solid) if (l !== a && l !== z && l.kind !== 'lines' && segHitsRect(pts[i], pts[i + 1], l, 3)) crossed.add(l);
    }
    for (const l of crossed) issues.push(`连线穿框：${e.a}->${e.b} 穿过 ${nameOf(l)}（调整位置让两端同行或同列，或把 ${nameOf(l)} 移开）`);
    if (e.labelBox) {
      for (const l of solid) if (hit(e.labelBox, l, 1)) issues.push(`连线标签压框：「${e.label}」压到 ${nameOf(l)}（缩短标签，或调大两端之间的 gap）`);
    }
  }

  // 出界与挤压换行
  if (doc.mode === 'layout') {
    const right = b.content.x + b.content.w + 1;
    for (const l of solid) {
      if (l.kind === 'text' && l.rows && l.size && Math.max(...l.rows.map((r) => textWidth(r, l.size!))) > l.w + 1) {
        issues.push(`出界：${nameOf(l)}（缩短文字，或调大画布宽度）`);
      } else if (l.x + l.w > right) issues.push(`出界：${nameOf(l)}（缩短文字，或调大画布宽度）`);
      if (l.kind === 'text' && (l.rows?.length ?? 0) > 1) issues.push(`挤压换行：${nameOf(l)} 折成 ${l.rows!.length} 行（可用宽 ${Math.round(l.w)}px；缩短文字或调大画布宽度）`);
    }
  } else if (b.width > doc.maxWidth) {
    issues.push(`出界：画布宽 ${b.width}px 超过 ${doc.maxWidth}px（减少并排元素或缩短文字）`);
  }
  for (const l of solid) {
    if (l.tb && l.render !== 'slab' && l.tb.rows.length > l.tb.lines) {
      issues.push(`挤压换行：${nameOf(l)}（可用宽 ${Math.round(l.w)}px；缩短到 12 字以内，或去掉 w= 限制、调大所在列占比）`);
    }
  }

  // 创意图：元素数与重点数
  if (doc.mode === 'idea') {
    const els = leaves.filter((l) => l.parent?.kind !== undefined && l.parent !== doc.root);
    if (els.length > 7) issues.push(`元素过多：${els.length} 个，最多 7 个（合并或删掉次要元素）`);
    const em = els.filter(isEmphasis).length;
    if (em !== 1) issues.push(`重点数：现在 ${em} 个，需要恰好 1 个（给最关键的元素加 bold / ring / underline${em > 1 ? '，其余去掉' : ''}）`);
  }
  return [...new Set(issues)];
}
