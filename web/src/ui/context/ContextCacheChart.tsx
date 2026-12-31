// 上下文与缓存上下分区走势：
// 上区：命中率细折线（creditsOnly / 无命中率时隐藏不留白）；
// 下区：每次 API 请求一根三段堆叠柱（底：读缓存、中：写缓存、顶：未命中），柱高 = 上下文大小，左上角叠放竖排图例；
// 两区共用横向格子中心 PAD_X + slot * (i + 0.5)，悬停竖线与压缩竖虚线贯穿两区；
// 悬停或键盘左右键切换时在提示框内一并展示增长来源（最多前 3 条），「最大增长」按钮直接高亮对应柱子并显示提示。
import { forwardRef, memo, useEffect, useId, useImperativeHandle, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import type { CachePoint, CompactMark, Turn } from '@cosyee/shared';
import { prettyModel } from '../flow/format';
import { CountUp } from '../motion/CountUp';
import { ChartTip } from './ChartTip';
import { growthOf, inputOf } from './contextGrowth';
import { formatTokens } from './formatTokens';

const W = 280;
const PAD_X = 0;
const PAD_RIGHT_PLAIN = 0;
const PAD_TOP = 10;
const PAD_BOTTOM = 8;
/** 独立分区时的上下内边距（折线 / 堆叠柱拆成两个 SVG 时使用） */
const SPLIT_RATE_PAD_TOP = 6;
const SPLIT_RATE_PAD_BOTTOM = 2;
const SPLIT_BAR_PAD_TOP = 6;
const SPLIT_BAR_PAD_BOTTOM = 1;
/** 堆叠柱绘图区高度（普通 / 紧凑） */
const BAR_H_FULL = 72;
const BAR_H_COMPACT = 54;
/** 柱区与折线区之间的间距（中线画分割线） */
const BAND_GAP_FULL = 20;
const BAND_GAP_COMPACT = 14;
/** 命中率折线区高度（普通 / 紧凑） */
const RATE_H_FULL = 36;
const RATE_H_COMPACT = 28;
const DOT_R = 3;
const DOT_HALO_R = 5.5;
const DROP_DOT_R = 2.2;

/** 比上一次多出这么多 token 就算「打大了」，柱子标警示标记 */
export const JUMP_TOKENS = 5000;


const signed = (n: number) => `${n >= 0 ? '+' : '−'}${formatTokens(Math.abs(n))}`;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const pctInt = (n: number) => `${Math.round(n)}%`;

/** 纯估算上下文点（如 Kiro CLI 只报 contextTokens、没有 token 明细） */
function isContextOnly(p: CachePoint): boolean {
  return inputOf(p) === 0 && typeof p.contextTokens === 'number' && p.contextTokens > 0;
}

/** 一次请求在柱状图上的高度对应 token 数 */
function sizeOf(p: CachePoint): number {
  const n = inputOf(p);
  return n > 0 ? n : (typeof p.contextTokens === 'number' && p.contextTokens > 0 ? p.contextTokens : 0);
}

interface CompactGroup {
  key: string;
  x: number;
  marks: CompactMark[];
}

export interface CacheChartSummary {
  /** 最新请求的上下文大小（无数据时为 null） */
  lastSize: number | null;
  /** 是否有有效命中率数据 */
  hasRate: boolean;
  /** 最新有效命中率（0–100，无数据时为 null） */
  lastRate: number | null;
  /** 最大正增长的请求下标（无正增长时为 -1） */
  topIndex: number;
  /** 最大正增长的 token 增量（无正增长时为 0） */
  topDelta: number;
}

/** 从缓存走势点计算最新上下文大小、最新命中率与最大单次正增长（供面板顶部数值行与图表共用） */
export function cacheChartSummary(points: readonly CachePoint[] | undefined, creditsOnly = false): CacheChartSummary {
  const list = points ?? [];
  if (list.length === 0) {
    return { lastSize: null, hasRate: false, lastRate: null, topIndex: -1, topDelta: 0 };
  }
  const vals = list.map(sizeOf);
  const hasRate = !creditsOnly && list.some((p) => inputOf(p) > 0);
  let lastRate: number | null = null;
  if (hasRate) {
    for (let i = list.length - 1; i >= 0; i--) {
      if (inputOf(list[i]!) > 0) {
        lastRate = list[i]!.rate;
        break;
      }
    }
  }
  let topIndex = -1;
  let topDelta = 0;
  for (let i = 1; i < list.length; i++) {
    const d = vals[i]! - vals[i - 1]!;
    if (d > 0 && (topIndex < 0 || d > topDelta)) {
      topIndex = i;
      topDelta = d;
    }
  }
  return { lastSize: vals[list.length - 1]!, hasRate, lastRate, topIndex, topDelta };
}

export interface ContextCacheChartHandle {
  /** 高亮指定下标的柱子并聚焦图表（供外部「最大增长」按钮调用） */
  highlight: (index: number) => void;
}

export interface ContextCacheChartProps {
  points: CachePoint[] | undefined;
  turns?: Turn[];
  compactions?: readonly CompactMark[];
  intro?: boolean;
  /** 单轮模式（子代理）：悬停提示省略「第 1 轮」 */
  singleTurn?: boolean;
  /** 紧凑模式（收起 rail / dock）：较低高度，不展开增长明细，不显示「最大增长」按钮 */
  compact?: boolean;
  /** 全部只有 credits（Kiro CLI）：不画命中率折线和命中率数字 */
  creditsOnly?: boolean;
  /** 是否显示图表自带的标题数值行（主面板已合并到顶部数值行时传 false，其余调用方默认 true） */
  header?: boolean;
  /** 拆成两个独立块（上：命中率折线，下：上下文堆叠柱），共享横轴几何、悬停竖线与气泡提示 */
  split?: boolean;
  /** split 模式下命中率块上方的小标题行 */
  rateCaption?: ReactNode;
  /** split 模式下堆叠柱块上方的小标题行 */
  barCaption?: ReactNode;
}

export const ContextCacheChart = memo(forwardRef<ContextCacheChartHandle, ContextCacheChartProps>(function ContextCacheChart({
  points,
  turns,
  compactions,
  intro = false,
  singleTurn = false,
  compact = false,
  creditsOnly = false,
  header = true,
  split = false,
  rateCaption,
  barCaption,
}, ref) {
  const list = points ?? [];
  const [hover, setHover] = useState<number | null>(null);
  const [hoverCompact, setHoverCompact] = useState<string | null>(null);
  const [hoverBand, setHoverBand] = useState<'rate' | 'bars'>('bars');
  const rateSvgRef = useRef<SVGSVGElement | null>(null);
  const barsSvgRef = useRef<SVGSVGElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastCrossXRef = useRef<number>(PAD_X);
  const idBase = useId();
  const hatchId = `${idBase}-hatch`;
  const areaGradId = `${idBase}-area`;
  const clipPrefix = `${idBase}-bar`;

  // 记录已出现过的点 id，运行中新进来的请求单独播 260ms 生长动画，整图不重播
  const seenIdsRef = useRef<Set<string> | null>(null);
  const newIds = useMemo(() => {
    const out = new Set<string>();
    if (seenIdsRef.current !== null && !intro) {
      for (const p of list) {
        if (!seenIdsRef.current.has(p.id)) out.add(p.id);
      }
    }
    return out;
  }, [list, intro]);
  useEffect(() => {
    seenIdsRef.current = new Set(list.map((p) => p.id));
  }, [list]);

  // 卸载时清理 rAF
  useEffect(() => () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  useImperativeHandle(ref, () => ({
    highlight(index: number) {
      setHoverCompact(null);
      setHoverBand('bars');
      setHover(index);
      barsSvgRef.current?.focus({ preventScroll: true });
    },
  }), []);

  const hasRate = !creditsOnly && list.some((p) => inputOf(p) > 0);
  const barH = compact ? BAR_H_COMPACT : BAR_H_FULL;
  const bandGap = compact ? BAND_GAP_COMPACT : BAND_GAP_FULL;
  const rateH = compact ? RATE_H_COMPACT : RATE_H_FULL;
  const rateTop = split ? SPLIT_RATE_PAD_TOP : PAD_TOP;
  const rateBase = rateTop + rateH;
  const rateSvgH = rateBase + SPLIT_RATE_PAD_BOTTOM;
  const barTop = split ? SPLIT_BAR_PAD_TOP : (hasRate ? rateBase + bandGap : PAD_TOP);
  const barBase = barTop + barH;
  const barSvgH = barBase + SPLIT_BAR_PAD_BOTTOM;
  const plotBottom = barBase;
  const H = plotBottom + PAD_BOTTOM;
  const padR = PAD_RIGHT_PLAIN;
  const plotW = W - PAD_X - padR;

  const postCompactIndices = useMemo(() => {
    const set = new Set<number>();
    if (!compactions?.length || list.length === 0) return set;
    const idToIdx = new Map<string, number>();
    list.forEach((p, i) => idToIdx.set(p.id, i));
    for (const m of compactions) {
      if (m.after === null) {
        set.add(0);
      } else {
        const idx = idToIdx.get(m.after);
        if (idx !== undefined && idx + 1 < list.length) set.add(idx + 1);
      }
    }
    return set;
  }, [compactions, list]);

  const geo = useMemo(() => {
    const n = list.length;
    const vals = list.map(sizeOf);
    const max = Math.max(1, ...vals);
    const slot = plotW / Math.max(n, 1);
    const bw = Math.max(2, Math.min(14, slot >= 4 ? slot - 2 : slot * 0.8));
    const cx = list.map((_, i) => PAD_X + slot * (i + 0.5));
    const hs = vals.map((v) => (v > 0 ? Math.max(1.5, (barH * v) / max) : 0));
    const deltas = vals.map((v, i) => (i === 0 ? 0 : v - vals[i - 1]!));

    const segs = list.map((p, i) => {
      const h = hs[i]!;
      const estOnly = creditsOnly || isContextOnly(p);
      if (estOnly || h <= 0) return { read: 0, create: 0, input: 0, estOnly };
      const tot = Math.max(1, inputOf(p));
      const hRead = (h * p.read) / tot;
      const hCreate = (h * p.create) / tot;
      const hInput = Math.max(0, h - hRead - hCreate);
      return { read: hRead, create: hCreate, input: hInput, estOnly: false };
    });

    const ys = list.map((p) => {
      if (!hasRate || inputOf(p) <= 0) return null;
      const clamped = Math.min(100, Math.max(0, p.rate));
      return rateTop + rateH * (1 - clamped / 100);
    });
    const pathParts: string[] = [];
    const areaParts: string[] = [];
    const dropSet = new Set<number>();
    let runStart = -1;
    let runPoints: string[] = [];
    let rateCount = 0;
    let lastRateIdx = -1;
    let prevRate: number | null = null;
    const flushArea = (endIdx: number) => {
      if (runPoints.length > 1 && runStart >= 0) {
        areaParts.push(
          `M${cx[runStart]!.toFixed(1)} ${rateBase.toFixed(1)} ` +
          runPoints.map((pt) => `L${pt}`).join(' ') +
          ` L${cx[endIdx]!.toFixed(1)} ${rateBase.toFixed(1)} Z`,
        );
      }
      runStart = -1;
      runPoints = [];
    };
    for (let i = 0; i < n; i++) {
      const y = ys[i];
      if (y === null) {
        if (runPoints.length > 0) flushArea(lastRateIdx);
        continue;
      }
      const rate = list[i]!.rate;
      if (!postCompactIndices.has(i) && (rate < 50 || (prevRate !== null && prevRate - rate > 20))) {
        dropSet.add(i);
      }
      prevRate = rate;
      const pt = `${cx[i]!.toFixed(1)} ${y.toFixed(1)}`;
      pathParts.push(`${runPoints.length > 0 ? 'L' : 'M'}${pt}`);
      if (runStart < 0) runStart = i;
      runPoints.push(pt);
      rateCount++;
      lastRateIdx = i;
    }
    if (runPoints.length > 0) flushArea(lastRateIdx);

    return {
      vals, cx, hs, bw, slot, deltas, segs, ys,
      lineD: rateCount > 1 ? pathParts.join(' ') : '',
      areaD: areaParts.join(' '),
      dropSet,
      lastRateIdx,
      barTop,
      barBase,
      rateTop,
      rateMid: rateTop + rateH / 2,
      rateBase,
      plotBottom,
    };
  }, [list, barH, barTop, barBase, rateTop, rateH, rateBase, plotBottom, plotW, creditsOnly, hasRate, postCompactIndices]);

  const compactGroups = useMemo<CompactGroup[]>(() => {
    if (!compactions?.length || list.length === 0) return [];
    const idToIdx = new Map<string, number>();
    list.forEach((p, i) => idToIdx.set(p.id, i));
    const grouped = new Map<string, CompactGroup>();
    for (const m of compactions) {
      let x: number;
      let key: string;
      if (m.after === null) {
        x = PAD_X;
        key = 'start';
      } else {
        const idx = idToIdx.get(m.after);
        if (idx === undefined) continue;
        x = PAD_X + geo.slot * (idx + 1);
        key = `after:${idx}`;
      }
      const g = grouped.get(key);
      if (g) g.marks.push(m);
      else grouped.set(key, { key, x, marks: [m] });
    }
    return [...grouped.values()];
  }, [compactions, list, geo.slot]);

  if (list.length === 0) {
    return <div className="cz-ctx__cache-empty">发送消息后，这里显示每次请求的上下文大小与缓存命中率</div>;
  }

  const last = list.length - 1;
  let top = -1;
  for (let i = 1; i < list.length; i++) {
    if (geo.deltas[i]! > 0 && (top < 0 || geo.deltas[i]! > geo.deltas[top]!)) top = i;
  }

  const svgXOf = (clientX: number, target: SVGSVGElement | null): number | null => {
    const box = target?.getBoundingClientRect();
    if (!box || box.width <= 0) return null;
    return ((clientX - box.left) / box.width) * W;
  };

  const applyPointerX = (clientX: number, target: SVGSVGElement | null, band: 'rate' | 'bars') => {
    const x = svgXOf(clientX, target);
    if (x === null) return;
    setHoverBand(band);
    let nearCompact: CompactGroup | null = null;
    let bestDist = 4.5;
    for (const g of compactGroups) {
      const dist = Math.abs(g.x - x);
      if (dist < bestDist) {
        bestDist = dist;
        nearCompact = g;
      }
    }
    if (nearCompact) {
      setHoverCompact(nearCompact.key);
      setHover(null);
      return;
    }
    setHoverCompact(null);
    setHover(Math.min(last, Math.max(0, Math.floor(((x - PAD_X) / Math.max(1, plotW)) * list.length))));
  };

  const makePick = (band: 'rate' | 'bars') => (e: PointerEvent<SVGSVGElement>) => {
    const clientX = e.clientX;
    const target = e.currentTarget;
    if (typeof requestAnimationFrame !== 'function') {
      applyPointerX(clientX, target, band);
      return;
    }
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      applyPointerX(clientX, target, band);
    });
  };

  const clearHover = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    setHover(null);
    setHoverCompact(null);
  };

  const makeOnKey = (band: 'rate' | 'bars') => (e: KeyboardEvent<SVGSVGElement>) => {
    const at = hover ?? last;
    if (e.key === 'ArrowLeft') { setHoverCompact(null); setHoverBand(band); setHover(Math.max(0, at - 1)); }
    else if (e.key === 'ArrowRight') { setHoverCompact(null); setHoverBand(band); setHover(Math.min(last, at + 1)); }
    else if (e.key === 'Home') { setHoverCompact(null); setHoverBand(band); setHover(0); }
    else if (e.key === 'End') { setHoverCompact(null); setHoverBand(band); setHover(last); }
    else if (e.key === 'Escape') { setHover(null); setHoverCompact(null); }
    else return;
    e.preventDefault();
  };

  const lastRate = geo.lastRateIdx >= 0 ? list[geo.lastRateIdx]!.rate : null;
  const rateVals = list.filter((p) => inputOf(p) > 0).map((p) => p.rate);
  const minRate = rateVals.length > 0 ? Math.min(...rateVals) : null;
  const maxRate = rateVals.length > 0 ? Math.max(...rateVals) : null;

  const label =
    `上下文与缓存走势，共 ${list.length} 次请求，最新上下文 ${formatTokens(geo.vals[last]!)}` +
    (hasRate && lastRate !== null ? `，最新命中率 ${pctInt(lastRate)}` : '') +
    (hasRate && rateVals.length > 1 && minRate !== null && maxRate !== null ? `（最低 ${pctInt(minRate)}，最高 ${pctInt(maxRate)}）` : '') +
    (top > 0 ? `，最大增长 ${signed(geo.deltas[top]!)}（第 ${top + 1} 次请求）` : '') +
    (compactGroups.length > 0 ? `，压缩 ${compactGroups.reduce((s, g) => s + g.marks.length, 0)} 次` : '') +
    '。左右键查看每次请求';

  const rateLabel =
    `缓存命中率走势，共 ${list.length} 次请求` +
    (lastRate !== null ? `，最新命中率 ${pctInt(lastRate)}` : '') +
    (rateVals.length > 1 && minRate !== null && maxRate !== null ? `（最低 ${pctInt(minRate)}，最高 ${pctInt(maxRate)}）` : '') +
    '。左右键查看每次请求';

  const barsLabel =
    `上下文走势，共 ${list.length} 次请求，最新上下文 ${formatTokens(geo.vals[last]!)}` +
    (top > 0 ? `，最大增长 ${signed(geo.deltas[top]!)}（第 ${top + 1} 次请求）` : '') +
    (compactGroups.length > 0 ? `，压缩 ${compactGroups.reduce((s, g) => s + g.marks.length, 0)} 次` : '') +
    '。左右键查看每次请求';

  const activeCompact = hoverCompact ? compactGroups.find((g) => g.key === hoverCompact) ?? null : null;
  const cur = hover !== null ? list[hover]! : null;
  const curModel = cur?.model ? prettyModel(cur.model) : '';
  const curGrowth = !activeCompact && hover !== null ? growthOf(list, hover, turns ?? []) : null;
  const tipAt = activeCompact ? activeCompact.x / W : hover !== null ? geo.cx[hover]! / W : 0;

  if (hover !== null && geo.cx[hover] !== undefined) {
    lastCrossXRef.current = geo.cx[hover]!;
  }

  const renderAreaGradientDef = () => (
    <linearGradient id={areaGradId} x1="0" y1={geo.rateTop} x2="0" y2={geo.rateBase} gradientUnits="userSpaceOnUse">
      <stop offset="0%" className="cz-ctx__cc-area-stop-top" />
      <stop offset="100%" className="cz-ctx__cc-area-stop-bot" />
    </linearGradient>
  );

  const renderBarDefs = () => (
    <>
      <pattern id={hatchId} width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <rect width="4" height="4" className="cz-ctx__cc-est-bg" />
        <line x1="0" y1="0" x2="0" y2="4" className="cz-ctx__cc-est-stripe" />
      </pattern>
      {list.map((p, i) => {
        const h = geo.hs[i]!;
        if (h <= 0) return null;
        const x = geo.cx[i]! - geo.bw / 2;
        const rx = Math.min(1.5, geo.bw / 2, h / 2);
        return (
          <clipPath key={p.id} id={`${clipPrefix}-${i}`}>
            <rect x={x} y={geo.barBase - h} width={geo.bw} height={h + rx} rx={rx} ry={rx} />
          </clipPath>
        );
      })}
    </>
  );

  const renderRateLayer = () => (
    <g className="cz-ctx__cc-rate-layer">
      {geo.areaD && <path className="cz-ctx__cc-area" d={geo.areaD} fill={`url(#${areaGradId})`} />}
      {geo.lineD && <path className="cz-ctx__cache-line cz-ctx__cc-line" d={geo.lineD} pathLength={1} />}
      {[...geo.dropSet].map((i) =>
        i === geo.lastRateIdx || i === hover || geo.ys[i] === null ? null : (
          <circle
            key={`drop-${list[i]!.id}`}
            className="cz-ctx__cc-drop-dot"
            data-testid="cache-drop"
            cx={geo.cx[i]!}
            cy={geo.ys[i]!}
            r={DROP_DOT_R}
          />
        ),
      )}
      {geo.lastRateIdx >= 0 && geo.ys[geo.lastRateIdx] !== null && (
        <g
          className={`cz-ctx__cc-dot-pos${geo.dropSet.has(geo.lastRateIdx) ? ' is-warn' : ''}`}
          style={{ transform: `translate(${geo.cx[geo.lastRateIdx]!}px, ${geo.ys[geo.lastRateIdx]!}px)` }}
        >
          <circle className="cz-ctx__cc-dot-halo" cx={0} cy={0} r={DOT_HALO_R} />
          <circle className="cz-ctx__cache-dot cz-ctx__cc-dot" data-testid="cache-last" cx={0} cy={0} r={DOT_R} />
        </g>
      )}
      {hover !== null && hover !== geo.lastRateIdx && geo.ys[hover] !== null && (
        <g
          className={`cz-ctx__cc-dot-pos${geo.dropSet.has(hover) ? ' is-warn' : ''}`}
          style={{ transform: `translate(${geo.cx[hover]!}px, ${geo.ys[hover]!}px)` }}
        >
          <circle className="cz-ctx__cache-dot cz-ctx__cc-dot is-hover" cx={0} cy={0} r={DOT_R} />
        </g>
      )}
    </g>
  );

  const renderBars = () =>
    list.map((p, i) => {
      const h = geo.hs[i]!;
      if (h <= 0) return null;
      const x = geo.cx[i]! - geo.bw / 2;
      const seg = geo.segs[i]!;
      const isJump = geo.deltas[i]! >= JUMP_TOKENS;
      const isHover = i === hover;
      const isNew = newIds.has(p.id);
      const colCls =
        'cz-ctx__cc-col' +
        (isJump ? ' is-jump' : '') +
        (isHover ? ' is-hover' : '') +
        (hover !== null && !isHover ? ' is-dim' : '') +
        (seg.estOnly ? ' is-est' : '') +
        (isNew ? ' is-new' : '');
      const style = intro ? ({ '--k': i / Math.max(1, last) } as CSSProperties) : undefined;
      const clipUrl = `url(#${clipPrefix}-${i})`;

      if (seg.estOnly) {
        return (
          <g key={p.id} className={colCls} style={style}>
            <g clipPath={clipUrl}>
              <rect
                className="cz-ctx__cc-seg is-est-only"
                x={x}
                y={geo.barBase - h}
                width={geo.bw}
                height={h}
                fill={`url(#${hatchId})`}
              />
            </g>
          </g>
        );
      }

      const yRead = geo.barBase - seg.read;
      const yCreate = yRead - seg.create;
      const yInput = yCreate - seg.input;

      return (
        <g key={p.id} className={colCls} style={style}>
          <g clipPath={clipUrl}>
            {seg.read > 0 && (
              <rect className="cz-ctx__cc-seg is-read" x={x} y={yRead} width={geo.bw} height={seg.read} />
            )}
            {seg.create > 0 && (
              <rect className="cz-ctx__cc-seg is-create" x={x} y={yCreate} width={geo.bw} height={seg.create} />
            )}
            {seg.input > 0 && (
              <rect className="cz-ctx__cc-seg is-input" x={x} y={yInput} width={geo.bw} height={seg.input} />
            )}
          </g>
          {isJump && (
            <rect
              className="cz-ctx__cc-jump-cap"
              x={x}
              y={Math.max(geo.barTop - 2, geo.barBase - h - 2)}
              width={geo.bw}
              height={2}
              rx={1}
            />
          )}
        </g>
      );
    });

  const renderCompacts = (yTop: number, yBottom: number, withDot: boolean, withTestId: boolean) =>
    compactGroups.map((g) => (
      <g
        key={g.key}
        className={`cz-ctx__cc-compact-g${hoverCompact === g.key ? ' is-hover' : ''}`}
        data-testid={withTestId ? 'cc-compact' : undefined}
      >
        <line className="cz-ctx__cc-compact" x1={g.x} x2={g.x} y1={yTop} y2={yBottom} />
        {withDot && <circle className="cz-ctx__cc-compact-dot" cx={g.x} cy={yTop} r={2.2} />}
      </g>
    ));

  const renderCrosshair = (yTop: number, yBottom: number) => (
    <line
      className={`cz-ctx__cache-cross cz-ctx__cc-cross${hover !== null ? ' is-on' : ''}`}
      x1={0}
      x2={0}
      y1={yTop}
      y2={yBottom}
      style={{ transform: `translateX(${lastCrossXRef.current}px)` }}
    />
  );

  const renderTip = () => (
    <>
      {activeCompact && (
        <ChartTip at={tipAt} testId="cc-compact-tip">
          <div className="cz-ctx__cache-tip-title">会话压缩</div>
          {activeCompact.marks.map((m) => (
            <div key={m.id} className="cz-ctx__cache-tip-row">
              压缩 {m.pre !== null ? formatTokens(m.pre) : '未知'} → {m.post !== null ? formatTokens(m.post) : '未知'}
              {m.trigger === 'manual' ? '（手动）' : ''}
            </div>
          ))}
        </ChartTip>
      )}

      {!activeCompact && cur && hover !== null && (
        <ChartTip at={tipAt} testId="ctx-tip">
          <div className="cz-ctx__cache-tip-title">
            {singleTurn ? `第 ${hover + 1} 次请求` : `第 ${cur.turn + 1} 轮 · 第 ${hover + 1} 次请求`}
          </div>
          <div className="cz-ctx__cache-tip-row">
            上下文 {formatTokens(geo.vals[hover]!)}
            {hover > 0 && `（${signed(geo.deltas[hover]!)}）`}
          </div>
          {creditsOnly || isContextOnly(cur) ? (
            <div className="cz-ctx__cache-tip-row is-total">按上下文占比估算</div>
          ) : (
            <>
              <div className="cz-ctx__cache-tip-row">读缓存 {formatTokens(cur.read)} · 命中 {cur.rate.toFixed(1)}%</div>
              <div className="cz-ctx__cache-tip-row">写缓存 {formatTokens(cur.create)} · 未命中 {formatTokens(cur.input)}</div>
            </>
          )}
          {(cur.output ?? 0) > 0 && (
            <div className="cz-ctx__cache-tip-row">输出 {formatTokens(cur.output!)}</div>
          )}
          {curModel && <div className="cz-ctx__cache-tip-row is-part">模型 {curModel}</div>}
          {cur.estimated && <div className="cz-ctx__cache-tip-row is-total">按本轮合计估算</div>}
          {curGrowth && (curGrowth.userText !== undefined || curGrowth.items.length > 0) && (
            <div className="cz-ctx__cc-tip-src">
              {curGrowth.userText !== undefined && (
                <div className="cz-ctx__cache-tip-row is-quote">
                  新消息：「{clip(curGrowth.userText.trim() || '（空）', 24)}」
                </div>
              )}
              {curGrowth.items.slice(0, 3).map((t) => (
                <div key={t.id} className="cz-ctx__cc-tip-item">
                  <span className="cz-ctx__cc-tip-label">{clip(t.label, 28)}</span>
                  <span className="cz-ctx__cc-tip-tok">约 {formatTokens(t.tokens)}</span>
                </div>
              ))}
              {curGrowth.items.length > 3 && (
                <div className="cz-ctx__cache-tip-row is-total">另有 {curGrowth.items.length - 3} 个调用</div>
              )}
            </div>
          )}
        </ChartTip>
      )}
    </>
  );

  if (split) {
    return (
      <div className={`cz-ctx__cache cz-ctx__cc is-split${compact ? ' is-compact' : ''}`}>
        {hasRate && (
          <div className="cz-ctx__cc-band is-rate">
            {rateCaption}
            <div className="cz-ctx__cache-plot">
              <svg
                ref={rateSvgRef}
                className="cz-ctx__cc-svg cz-ctx__cc-svg--rate"
                viewBox={`0 0 ${W} ${rateSvgH}`}
                role="img"
                aria-label={rateLabel}
                tabIndex={0}
                onPointerMove={makePick('rate')}
                onPointerLeave={clearHover}
                onBlur={clearHover}
                onKeyDown={makeOnKey('rate')}
              >
                <defs>{renderAreaGradientDef()}</defs>
                <g className="cz-ctx__cc-axis" aria-hidden="true">
                  <line className="cz-ctx__cc-grid" x1={PAD_X} x2={W - padR} y1={geo.rateMid} y2={geo.rateMid} />
                </g>
                {renderCompacts(geo.rateTop - 2, geo.rateBase, false, false)}
                {renderCrosshair(geo.rateTop, geo.rateBase)}
                {renderRateLayer()}
              </svg>
              {hoverBand === 'rate' && renderTip()}
            </div>
          </div>
        )}

        <div className="cz-ctx__cc-band is-bars">
          {barCaption}
          <div className="cz-ctx__cache-plot">
            <svg
              ref={barsSvgRef}
              className="cz-ctx__cc-svg cz-ctx__cc-svg--bars"
              viewBox={`0 0 ${W} ${barSvgH}`}
              role="img"
              aria-label={barsLabel}
              tabIndex={0}
              onPointerMove={makePick('bars')}
              onPointerLeave={clearHover}
              onBlur={clearHover}
              onKeyDown={makeOnKey('bars')}
            >
              <defs>{renderBarDefs()}</defs>
              <line className="cz-ctx__cc-bar-grid" x1={PAD_X} x2={W - padR} y1={geo.barTop + barH / 2} y2={geo.barTop + barH / 2} />
              <line className="cz-ctx__cache-base" x1={PAD_X} x2={W - padR} y1={geo.barBase} y2={geo.barBase} />
              {renderBars()}
              {renderCompacts(geo.barTop - 2, geo.barBase, true, true)}
              {renderCrosshair(geo.barTop, geo.barBase)}
            </svg>
            {(hoverBand === 'bars' || !hasRate) && renderTip()}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={`cz-ctx__cache cz-ctx__cc${compact ? ' is-compact' : ''}`}>
      {header && (
        <div className="cz-ctx__cache-head cz-ctx__cc-head">
          <span className="cz-ctx__cc-metrics">
            <CountUp className="cz-ctx__cache-now" testId="ctx-now" value={geo.vals[last]!} format={formatTokens} play={intro} duration={1000} delay={120} />
            {hasRate && lastRate !== null && (
              <>
                <span className="cz-ctx__cc-sep" aria-hidden="true">·</span>
                <span className="cz-ctx__cc-rate">
                  <CountUp className="cz-ctx__cc-rate-val" testId="cache-now" value={lastRate} format={pctInt} play={intro} duration={1000} delay={180} />
                  <span className="cz-ctx__cache-sub">命中</span>
                </span>
              </>
            )}
          </span>
          {!compact && top > 0 && (
            <button
              type="button"
              className="cz-ctx__link cz-ctx__grow-top"
              onClick={() => {
                setHoverCompact(null);
                setHoverBand('bars');
                setHover(top);
                barsSvgRef.current?.focus({ preventScroll: true });
              }}
            >
              最大增长 {signed(geo.deltas[top]!)}
            </button>
          )}
        </div>
      )}

      <div className="cz-ctx__cache-plot">
        <svg
          ref={barsSvgRef}
          className="cz-ctx__cc-svg"
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={label}
          tabIndex={0}
          onPointerMove={makePick('bars')}
          onPointerLeave={clearHover}
          onBlur={clearHover}
          onKeyDown={makeOnKey('bars')}
        >
          <defs>
            {hasRate && renderAreaGradientDef()}
            {renderBarDefs()}
          </defs>

          {/* 上区：命中率 50% 淡参考线；与下区之间一条分割线 */}
          {hasRate && (
            <g className="cz-ctx__cc-axis" aria-hidden="true">
              <line className="cz-ctx__cc-grid" x1={PAD_X} x2={W - padR} y1={geo.rateMid} y2={geo.rateMid} />
              <line className="cz-ctx__cc-divider" x1={PAD_X} x2={W - padR} y1={geo.rateBase + bandGap / 2} y2={geo.rateBase + bandGap / 2} />
            </g>
          )}

          {/* 下区：堆叠柱参考线与底线 */}
          <line className="cz-ctx__cc-bar-grid" x1={PAD_X} x2={W - padR} y1={geo.barTop + barH / 2} y2={geo.barTop + barH / 2} />
          <line className="cz-ctx__cache-base" x1={PAD_X} x2={W - padR} y1={geo.barBase} y2={geo.barBase} />

          {/* 堆叠柱：每根柱三段包在同一 <g> 内整体长出 */}
          {renderBars()}

          {/* 压缩虚线标注：贯穿折线区与柱区 */}
          {renderCompacts(PAD_TOP - 4, geo.plotBottom, true, true)}

          {/* 悬停竖向指示线：贯穿两区，translateX 平滑跟随 */}
          {renderCrosshair(PAD_TOP, geo.plotBottom)}

          {/* 命中率细折线 + 柔和渐变填充 + 骤降警示点 + 末点光晕圆点 */}
          {hasRate && renderRateLayer()}
        </svg>

        {renderTip()}
      </div>
    </div>
  );
}));
