// 草图 DSL → AST。首行必须是 `sketch layout|idea [宽]`。
import type { NearDir, SDoc, SNode, Side, SketchMode } from './types.ts';

export const LAYOUT_KINDS = ['text', 'row', 'col', 'grid', 'win', 'box', 'diamond', 'lines', '_'];
export const COMPOSITIONS = ['compare', 'hub', 'journey', 'scene', 'zoom', 'stack'];
export const SHAPES = ['person', 'screen', 'phone', 'doc', 'db', 'cloud', 'bubble', 'think', 'check', 'cross', 'magnifier', 'spark', 'box', 'text'];
export const FLAGS = new Set(['dash', 'bold', 'fill', 'big', 'grow', 'ring', 'underline']);
const SIDES = new Set<Side>(['top', 'bottom', 'left', 'right']);
const NEAR_DIRS = new Set<NearDir>(['left', 'right', 'above', 'below']);
const ID_RE = /^[a-z][\w-]*$/;
/** 不带 id / 文字的结构类型 */
const STRUCTURAL = new Set(['row', 'col', 'grid', 'lines', '_']);

export const HEADER_RE = /^sketch\s+(layout|idea)(?:\s+(\d+))?\s*$/;

export function newNode(kind: string, line: number, indent: number): SNode {
  return { kind, key: '', label: '', line, indent, flags: new Set(), attrs: {}, children: [], x: 0, y: 0, w: 0, h: 0 };
}

const isComment = (t: string) => t.startsWith('#') || t.startsWith('//');
const indentOf = (line: string) => {
  let n = 0;
  for (const ch of line) {
    if (ch === ' ') n += 1;
    else if (ch === '\t') n += 2;
    else break;
  }
  return n;
};

/** 节点行里拆出 id、文字、标记、属性、near、at */
export interface NodeLineParts {
  kind: string;
  id?: string;
  labelWords: string[];
  /** 文字之外的其余 token，按原顺序（改字时原样保留） */
  extras: string[];
}

export function splitNodeLine(tokens: string[]): NodeLineParts {
  const kind = tokens[0] ?? '';
  let rest = tokens.slice(1);
  let id: string | undefined;
  if (kind === 'lines') {
    return { kind, labelWords: [], extras: rest };
  }
  if (!STRUCTURAL.has(kind) && rest.length >= 2 && ID_RE.test(rest[0]) && !FLAGS.has(rest[0]) && rest[0] !== 'near' && rest[0] !== 'at') {
    id = rest[0];
    rest = rest.slice(1);
  }
  const labelWords: string[] = [];
  const extras: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const r = rest[i];
    if (FLAGS.has(r) || /^[a-z]+=/.test(r)) extras.push(r);
    else if (r === 'near' && i + 2 < rest.length && NEAR_DIRS.has(rest[i + 2] as NearDir)) { extras.push(r, rest[i + 1], rest[i + 2]); i += 2; }
    else if (r === 'at' && /^\d+(\.\d+)?,\d+(\.\d+)?$/.test(rest[i + 1] ?? '')) { extras.push(r, rest[i + 1]); i += 1; }
    else labelWords.push(r);
  }
  return { kind, id, labelWords, extras };
}

export function parseSketch(src: string): SDoc {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const root = newNode('col', -1, -1);
  root.key = '#root';
  root.attrs.gap = 22;
  const doc: SDoc = {
    mode: 'layout', maxWidth: 960, root, edges: [], notes: [], moves: [], errors: [],
    byKey: new Map(), lines, decos: [], layoutIssues: [],
  };
  const err = (i: number, msg: string) => doc.errors.push(`第 ${i + 1} 行：${msg}`);

  let headerSeen = false;
  const stack: SNode[] = [root];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();
    if (!t || isComment(t)) continue;
    if (!headerSeen) {
      const m = HEADER_RE.exec(t);
      if (!m) {
        err(i, '首行必须是 `sketch layout` 或 `sketch idea`（可加画布宽度，如 `sketch layout 960`）');
        return doc;
      }
      doc.mode = m[1] as SketchMode;
      doc.maxWidth = m[2] ? Math.max(240, +m[2]) : doc.mode === 'idea' ? 960 : 960;
      headerSeen = true;
      continue;
    }
    const tokens = t.split(/\s+/);
    const arrow = tokens.indexOf('->');
    if (arrow >= 0) {
      if (arrow !== 1 || tokens.length < 3) { err(i, '连线写成 `a -> b 标签`'); continue; }
      const rest = tokens.slice(3);
      doc.edges.push({
        a: tokens[0], b: tokens[2], line: i,
        label: rest.filter((x) => !FLAGS.has(x)).join(' '),
        bold: rest.includes('bold'), dash: rest.includes('dash'),
      });
      continue;
    }
    if (tokens[0] === 'note') {
      if (tokens.length < 3) { err(i, '批注写成 `note 目标 文字`'); continue; }
      let target = tokens[1];
      let side: Side | undefined;
      const dot = target.lastIndexOf('.');
      if (dot > 0 && SIDES.has(target.slice(dot + 1) as Side)) {
        side = target.slice(dot + 1) as Side;
        target = target.slice(0, dot);
      }
      doc.notes.push({ target, side, label: tokens.slice(2).join(' '), line: i });
      continue;
    }
    if (tokens[0] === 'move') {
      const m = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(tokens[2] ?? '');
      if (!tokens[1] || !m) { err(i, '拖动记录写成 `move id dx,dy`'); continue; }
      doc.moves.push({ id: tokens[1], dx: +m[1], dy: +m[2], line: i });
      continue;
    }

    const indent = indentOf(raw);
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack[stack.length - 1];
    const parts = splitNodeLine(tokens);
    const kind = parts.kind;

    if (doc.mode === 'layout') {
      if (!LAYOUT_KINDS.includes(kind)) { err(i, `未知类型 ${kind}（布局图可用：${LAYOUT_KINDS.join(' ')}）`); continue; }
    } else {
      const inComposition = parent !== root;
      if (!inComposition) {
        if (COMPOSITIONS.includes(kind)) {
          if (doc.composition) { err(i, '一张创意图只能有一个构图'); continue; }
          doc.composition = kind;
        } else if (kind !== 'text') {
          err(i, `创意图第二行写一种构图（${COMPOSITIONS.join(' ')}），元素缩进写在构图下面`);
          continue;
        }
      } else if (kind === 'side') {
        if (parent.kind !== 'compare') { err(i, '`side` 只用在 compare 构图里'); continue; }
      } else if (!SHAPES.includes(kind)) {
        err(i, `未知图形 ${kind}（可用：${SHAPES.join(' ')}）`);
        continue;
      } else if (parent.kind === 'compare') {
        err(i, 'compare 里先写 `side 标题`，元素缩进放在 side 下面');
        continue;
      }
    }

    const n = newNode(kind, i, indent);
    n.parent = parent;
    if (kind === 'lines') {
      n.count = Math.max(1, Math.min(30, +(parts.extras[0] ?? 3) || 3));
    }
    n.id = parts.id;
    n.label = parts.labelWords.join(' ');
    const ex = parts.extras;
    for (let k = 0; k < ex.length; k++) {
      const r = ex[k];
      if (FLAGS.has(r)) n.flags.add(r);
      else if (r === 'near') { n.near = { target: ex[k + 1], dir: ex[k + 2] as NearDir }; k += 2; }
      else if (r === 'at') { const [c, rr] = ex[k + 1].split(',').map(Number); n.at = [c, rr]; k += 1; }
      else if (r.includes('=')) {
        const [key, v] = r.split('=');
        n.attrs[key] = v !== '' && !Number.isNaN(+v) ? +v : v;
      }
    }
    n.key = n.id ?? `#${i + 1}`;
    if (n.id) {
      if (doc.byKey.has(n.id)) err(i, `id ${n.id} 重复`);
    }
    doc.byKey.set(n.key, n);
    parent.children.push(n);
    stack.push(n);
  }

  if (!headerSeen) {
    doc.errors.push('第 1 行：首行必须是 `sketch layout` 或 `sketch idea`');
    return doc;
  }
  if (doc.mode === 'idea' && !doc.composition) doc.errors.push('创意图缺少构图：第二行写 compare / hub / journey / scene / zoom / stack 之一');

  for (const e of doc.edges) {
    for (const k of [e.a, e.b]) if (!doc.byKey.has(k)) err(e.line, `连线引用了不存在的 id ${k}（给目标元素写上 id）`);
  }
  doc.edges = doc.edges.filter((e) => doc.byKey.has(e.a) && doc.byKey.has(e.b) && e.a !== e.b);
  for (const nt of doc.notes) if (!doc.byKey.has(nt.target)) err(nt.line, `批注引用了不存在的 id ${nt.target}（给目标元素写上 id）`);
  doc.notes = doc.notes.filter((nt) => doc.byKey.has(nt.target));
  for (const mv of doc.moves) if (!doc.byKey.has(mv.id)) err(mv.line, `move 引用了不存在的 id ${mv.id}`);
  doc.moves = doc.moves.filter((mv) => doc.byKey.has(mv.id));
  for (const n of doc.byKey.values()) {
    if (n.near && !doc.byKey.has(n.near.target)) { err(n.line, `near 引用了不存在的 id ${n.near.target}`); n.near = undefined; }
  }
  return doc;
}
