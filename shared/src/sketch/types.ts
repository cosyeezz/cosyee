import type { TextBlock } from './measure.ts';

export type SketchMode = 'layout' | 'idea';
export type Side = 'top' | 'bottom' | 'left' | 'right';
export type NearDir = 'left' | 'right' | 'above' | 'below';

export interface Rect { x: number; y: number; w: number; h: number }

export interface SNode extends Rect {
  kind: string;
  /** 源码里显式写的 id */
  id?: string;
  /** 引用键：显式 id，或自动的 `#行号` */
  key: string;
  label: string;
  /** 源码行号（0 起）；根节点为 -1 */
  line: number;
  indent: number;
  flags: Set<string>;
  attrs: Record<string, number | string>;
  children: SNode[];
  parent?: SNode;
  near?: { target: string; dir: NearDir };
  at?: [number, number];
  count?: number;
  // ---- 排版中间量 ----
  natW?: number;
  mw?: number;
  mh?: number;
  tb?: TextBlock;
  rows?: string[];
  size?: number;
  cw?: number[];
  colW?: number[];
  rowH?: number[];
  /** 创意图：图形绘制模式 */
  render?: 'icon' | 'inside' | 'text' | 'slab';
  /** 创意图：图标区域高度（icon 模式） */
  iconH?: number;
  iconW?: number;
  /** 创意图 zoom 的整体放大系数 */
  scale?: number;
}

export interface SEdge {
  a: string; b: string; label: string; bold: boolean; dash: boolean; line: number;
  /** 构图自动生成（journey 的顺序箭头） */
  auto?: boolean;
  pts?: [number, number][];
  labelBox?: Rect;
  labelPos?: { x: number; y: number; anchor: 'start' | 'middle' };
}

export interface SNote {
  target: string; side?: Side; label: string; line: number;
  box?: Rect;
  /** 放不下时画箭头：起点、终点 */
  arrow?: { from: [number, number]; to: [number, number] };
}

export interface SMove { id: string; dx: number; dy: number; line: number }

/** 构图装饰：分隔线、地面线、放大圈、连接线、标题等 */
export type Deco =
  | { t: 'line'; a: [number, number]; b: [number, number]; dash?: boolean; gray?: boolean; width?: number }
  | { t: 'circle'; cx: number; cy: number; d: number; dash?: boolean; gray?: boolean }
  | { t: 'text'; x: number; y: number; s: string; size: number; anchor: 'start' | 'middle'; weight: number; line: number; key: string };

export interface SDoc {
  mode: SketchMode;
  maxWidth: number;
  root: SNode;
  edges: SEdge[];
  notes: SNote[];
  moves: SMove[];
  errors: string[];
  byKey: Map<string, SNode>;
  lines: string[];
  /** 创意图的构图名 */
  composition?: string;
  decos: Deco[];
  /** 排版阶段产生的问题（留白等） */
  layoutIssues: string[];
}

export interface Laid {
  doc: SDoc;
  width: number;
  height: number;
  /** 叶子元素（参与重叠检查、可拖动） */
  leaves: SNode[];
  /** 容器（批注不能跨它的边） */
  containers: SNode[];
  /** 不能被批注压住的区域：窗口标题栏、容器标题等 */
  reserved: Rect[];
}
