// 上下文与缓存上下分区走势：
// 上区：每次 API 请求一根三段堆叠柱（底：读缓存、中：写缓存、顶：未命中），柱高 = 上下文大小；
// 下区：命中率细折线（右侧 0–100% 刻度仅属于折线区；creditsOnly / 无命中率时隐藏不留白）；
// 两区共用横向格子中心 PAD_X + slot * (i + 0.5)，悬停竖线与压缩竖虚线贯穿两区；
// 保留点击展开增长来源（Reveal 过渡）、键盘导航、「最大增长」按钮、可交互图例与 is-jump 标记。
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import type { CachePoint, CompactMark, Turn } from '@cosyee/shared';
import { prettyModel } from '../flow/format';
import { CountUp } from '../motion/CountUp';
import { ChartTip } from './ChartTip';
import { growthOf, inputOf } from './contextGrowth';
import { Reveal } from './Fold';
import { formatTokens } from './formatTokens';

const W = 280;
const PAD_X = 6;
const PAD_RIGHT_AXIS = 30;
const PAD_RIGHT_PLAIN = 6;
const PAD_TOP = 10;
const PAD_BOTTOM = 8;
/** 堆叠柱绘图区高度（普通 / 紧凑） */
const BAR_H_FULL = 72;
const BAR_H_COMPACT = 54;
/** 柱区与折线区之间的间距 */
const BAND_GAP_FULL = 10;
const BAND_GAP_COMPACT = 8;
/** 命中率折线区高度（普通 / 紧凑） */
const RATE_H_FULL = 36;
const RATE_H_COMPACT = 28;
const DOT_R = 3.5;

/** 比上一次多出这么多 token 就算「打大了」，柱子标警示标记 */
export const JUMP_TOKENS = 5000;

type LegendKey = 'read' | 'create' | 'input' | 'rate';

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
}

export function ContextCacheChart({
  points,
  turns,
  compactions,
  intro = false,
  singleTurn = false,
  compact = false,
  creditsOnly = false,
}: ContextCacheChartProps) {
  const list = points ?? [];
  const [hover, setHover] = useState<number | null>(null);
  const [hoverCompact, setHoverCompact] = useState<string | null>(null);
  const [hotLegend, setHotLegend] = useState<LegendKey | null>(null);
  const [selId, setSelId] = useState<string | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastCrossXRef = useRef<number>(PAD_X);
  const hatchId = useId();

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

  const hasRate = !creditsOnly && list.some((p) => inputOf(p) > 0);
  const barH = compact ? BAR_H_COMPACT : BAR_H_FULL;
  const bandGap = compact ? BAND_GAP_COMPACT : BAND_GAP_FULL;
  const rateH = compact ? RATE_H_COMPACT : RATE_H_FULL;
  const barBase = PAD_TOP + barH;
  const rateTop = barBase + bandGap;
  const rateBase = rateTop + rateH;
  const plotBottom = hasRate ? rateBase : barBase;
  const H = plotBottom + PAD_BOTTOM;
  const padR = hasRate ? PAD_RIGHT_AXIS : PAD_RIGHT_PLAIN;
  const plotW = W - PAD_X - padR;

  const geo = useMemo(() => {
    const n = list.length;
    const vals = list.map(sizeOf);
    const max = Math.max(1, ...vals);
    const slot = plotW / Math.max(n, 1);
    const bw = Math.max(2, Math.min(14, slot > 3.5 ? slot - 1.5 : slot * 0.85));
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
    let penDown = false;
    let rateCount = 0;
    let lastRateIdx = -1;
    for (let i = 0; i < n; i++) {
      const y = ys[i];
      if (y === null) {
        penDown = false;
        continue;
      }
      rateCount++;
      lastRateIdx = i;
      pathParts.push(`${penDown ? 'L' : 'M'}${cx[i]!.toFixed(1)} ${y.toFixed(1)}`);
      penDown = true;
    }

    return {
      vals, cx, hs, bw, slot, deltas, segs, ys,
      lineD: rateCount > 1 ? pathParts.join(' ') : '',
      lastRateIdx,
      barBase,
      rateTop,
      rateMid: rateTop + rateH / 2,
      rateBase,
      plotBottom,
    };
  }, [list, barH, barBase, rateTop, rateH, rateBase, plotBottom, plotW, creditsOnly, hasRate]);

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

  // 记住最近一次展开的增长详情，让 Reveal 退场时内容平滑收起而不闪空
  const sel = !compact && selId ? list.findIndex((p) => p.id === selId) : -1;
  const growth = !compact && sel >= 0 ? growthOf(list, sel, turns ?? []) : null;
  const heldGrowthRef = useRef<{ sel: number; val: number; growth: NonNullable<typeof growth> } | null>(null);
  if (growth && sel >= 0) {
    heldGrowthRef.current = { sel, val: geo.vals[sel]!, growth };
  }
  const shownGrowth = growth && sel >= 0 ? { sel, val: geo.vals[sel]!, growth } : heldGrowthRef.current;

  if (list.length === 0) {
    return <div className="cz-ctx__cache-empty">发送消息后，这里显示每次请求的上下文大小与缓存命中率</div>;
  }

  const last = list.length - 1;
  let top = -1;
  for (let i = 1; i < list.length; i++) {
    if (geo.deltas[i]! > 0 && (top < 0 || geo.deltas[i]! > geo.deltas[top]!)) top = i;
  }

  const svgXOf = (clientX: number): number | null => {
    const box = svgRef.current?.getBoundingClientRect();
    if (!box || box.width <= 0) return null;
    return ((clientX - box.left) / box.width) * W;
  };

  const indexAt = (clientX: number): number | null => {
    const x = svgXOf(clientX);
    if (x === null) return null;
    return Math.min(last, Math.max(0, Math.floor(((x - PAD_X) / Math.max(1, plotW)) * list.length)));
  };

  const applyPointerX = (clientX: number) => {
    const x = svgXOf(clientX);
    if (x === null) return;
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

  const pick = (e: PointerEvent<SVGSVGElement>) => {
    const clientX = e.clientX;
    if (typeof requestAnimationFrame !== 'function') {
      applyPointerX(clientX);
      return;
    }
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      applyPointerX(clientX);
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

  const toggle = (i: number) => {
    if (compact) return;
    setSelId((cur) => (cur === list[i]!.id ? null : list[i]!.id));
  };

  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    const at = hover ?? (sel >= 0 ? sel : last);
    if (e.key === 'ArrowLeft') { setHoverCompact(null); setHover(Math.max(0, at - 1)); }
    else if (e.key === 'ArrowRight') { setHoverCompact(null); setHover(Math.min(last, at + 1)); }
    else if (e.key === 'Home') { setHoverCompact(null); setHover(0); }
    else if (e.key === 'End') { setHoverCompact(null); setHover(last); }
    else if ((e.key === 'Enter' || e.key === ' ') && !compact) toggle(at);
    else if (e.key === 'Escape') { setHover(null); setHoverCompact(null); setSelId(null); }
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
    (compact ? '' : '。左右键选择，回车查看这次增长来自哪些工具');

  const activeCompact = hoverCompact ? compactGroups.find((g) => g.key === hoverCompact) ?? null : null;
  const cur = hover !== null ? list[hover]! : null;
  const curModel = cur?.model ? prettyModel(cur.model) : '';
  const tipAt = activeCompact ? activeCompact.x / W : hover !== null ? geo.cx[hover]! / W : 0;

  if (hover !== null && geo.cx[hover] !== undefined) {
    lastCrossXRef.current = geo.cx[hover]!;
  }

  const legendItems: { key: LegendKey; label: string; kind: 'box' | 'line' }[] = [
    { key: 'read', label: '读缓存', kind: 'box' },
    { key: 'create', label: '写缓存', kind: 'box' },
    { key: 'input', label: '未命中', kind: 'box' },
    ...(hasRate ? [{ key: 'rate' as const, label: '命中率', kind: 'line' as const }] : []),
  ];

  return (
    <div className={`cz-ctx__cache cz-ctx__cc${compact ? ' is-compact' : ''}`}>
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
          <button type="button" className="cz-ctx__link cz-ctx__grow-top" onClick={() => setSelId(list[top]!.id)}>
            最大增长 {signed(geo.deltas[top]!)}
          </button>
        )}
      </div>

      <div className="cz-ctx__cc-legend" role="group" aria-label="图例筛选高亮">
        {legendItems.map((it) => (
          <button
            key={it.key}
            type="button"
            className={`cz-ctx__cc-leg${hotLegend === it.key ? ' is-hot' : ''}${hotLegend && hotLegend !== it.key ? ' is-dim' : ''}`}
            onMouseEnter={() => setHotLegend(it.key)}
            onMouseLeave={() => setHotLegend((curKey) => (curKey === it.key ? null : curKey))}
            onFocus={() => setHotLegend(it.key)}
            onBlur={() => setHotLegend((curKey) => (curKey === it.key ? null : curKey))}
            onClick={() => setHotLegend((curKey) => (curKey === it.key ? null : it.key))}
            aria-pressed={hotLegend === it.key}
          >
            {it.kind === 'line' ? (
              <i className="cz-ctx__cc-sw-line" aria-hidden="true" />
            ) : (
              <i className={`cz-ctx__cc-sw is-${it.key}`} aria-hidden="true" />
            )}
            <span>{it.label}</span>
          </button>
        ))}
      </div>

      <div className="cz-ctx__cache-plot">
        <svg
          ref={svgRef}
          className={`cz-ctx__cc-svg${compact ? ' is-static' : ''}`}
          data-hot={hotLegend ?? undefined}
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={label}
          tabIndex={0}
          onPointerMove={pick}
          onPointerLeave={clearHover}
          onBlur={clearHover}
          onKeyDown={onKey}
          onClick={(e) => {
            if (compact || activeCompact) return;
            const i = indexAt(e.clientX) ?? hover;
            if (i !== null) toggle(i);
          }}
        >
          <defs>
            <pattern id={hatchId} width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width="4" height="4" className="cz-ctx__cc-est-bg" />
              <line x1="0" y1="0" x2="0" y2="4" className="cz-ctx__cc-est-stripe" />
            </pattern>
          </defs>

          {/* 堆叠柱区底线 */}
          <line className="cz-ctx__cache-base" x1={PAD_X} x2={W - padR} y1={geo.barBase} y2={geo.barBase} />

          {/* 堆叠柱：每根柱三段包在同一 <g> 内整体长出 */}
          {list.map((p, i) => {
            const h = geo.hs[i]!;
            if (h <= 0) return null;
            const x = geo.cx[i]! - geo.bw / 2;
            const seg = geo.segs[i]!;
            const isJump = geo.deltas[i]! >= JUMP_TOKENS;
            const isSel = i === sel;
            const isHover = i === hover;
            const isNew = newIds.has(p.id);
            const colCls =
              'cz-ctx__cc-col' +
              (isJump ? ' is-jump' : '') +
              (isSel ? ' is-sel' : '') +
              (isHover ? ' is-hover' : '') +
              (hover !== null && !isHover ? ' is-dim' : '') +
              (seg.estOnly ? ' is-est' : '') +
              (isNew ? ' is-new' : '');
            const style = intro ? ({ '--k': i / Math.max(1, last) } as CSSProperties) : undefined;
            const rx = Math.min(1.5, geo.bw / 2);

            if (seg.estOnly) {
              return (
                <g key={p.id} className={colCls} style={style}>
                  <rect
                    className="cz-ctx__cc-seg is-est-only"
                    x={x}
                    y={geo.barBase - h}
                    width={geo.bw}
                    height={h}
                    rx={rx}
                    fill={`url(#${hatchId})`}
                  />
                </g>
              );
            }

            const yRead = geo.barBase - seg.read;
            const yCreate = yRead - seg.create;
            const yInput = yCreate - seg.input;

            return (
              <g key={p.id} className={colCls} style={style}>
                {seg.read > 0 && (
                  <rect className="cz-ctx__cc-seg is-read" x={x} y={yRead} width={geo.bw} height={seg.read} />
                )}
                {seg.create > 0 && (
                  <rect className="cz-ctx__cc-seg is-create" x={x} y={yCreate} width={geo.bw} height={seg.create} />
                )}
                {seg.input > 0 && (
                  <rect className="cz-ctx__cc-seg is-input" x={x} y={yInput} width={geo.bw} height={seg.input} rx={rx} />
                )}
                {isJump && (
                  <rect
                    className="cz-ctx__cc-jump-cap"
                    x={x}
                    y={Math.max(PAD_TOP - 2, geo.barBase - h - 2)}
                    width={geo.bw}
                    height={2}
                    rx={1}
                  />
                )}
                {isSel && (
                  <rect
                    className="cz-ctx__cc-sel-ring"
                    x={x - 1}
                    y={geo.barBase - h - 1}
                    width={geo.bw + 2}
                    height={h + 2}
                    rx={rx + 0.5}
                  />
                )}
              </g>
            );
          })}

          {/* 下区：命中率参考线、右侧 0–100% 刻度与底线 */}
          {hasRate && (
            <g className="cz-ctx__cc-axis" aria-hidden="true">
              <line className="cz-ctx__cc-grid" x1={PAD_X} x2={W - padR} y1={geo.rateTop} y2={geo.rateTop} />
              <line className="cz-ctx__cc-grid" x1={PAD_X} x2={W - padR} y1={geo.rateMid} y2={geo.rateMid} />
              <line className="cz-ctx__cache-base" x1={PAD_X} x2={W - padR} y1={geo.rateBase} y2={geo.rateBase} />
              <text className="cz-ctx__cc-tick" x={W - 1} y={geo.rateTop + 3} textAnchor="end">100%</text>
              <text className="cz-ctx__cc-tick" x={W - 1} y={geo.rateMid + 3} textAnchor="end">50%</text>
              <text className="cz-ctx__cc-tick" x={W - 1} y={geo.rateBase + 2} textAnchor="end">0%</text>
            </g>
          )}

          {/* 压缩虚线标注：贯穿柱区与折线区 */}
          {compactGroups.map((g) => (
            <g
              key={g.key}
              className={`cz-ctx__cc-compact-g${hoverCompact === g.key ? ' is-hover' : ''}`}
              data-testid="cc-compact"
            >
              <line className="cz-ctx__cc-compact" x1={g.x} x2={g.x} y1={PAD_TOP - 4} y2={geo.plotBottom} />
              <circle className="cz-ctx__cc-compact-dot" cx={g.x} cy={PAD_TOP - 4} r={2.2} />
            </g>
          ))}

          {/* 悬停竖向指示线：贯穿两区，translateX 平滑跟随 */}
          <line
            className={`cz-ctx__cache-cross cz-ctx__cc-cross${hover !== null ? ' is-on' : ''}`}
            x1={0}
            x2={0}
            y1={PAD_TOP}
            y2={geo.plotBottom}
            style={{ transform: `translateX(${lastCrossXRef.current}px)` }}
          />

          {/* 命中率细折线 + 圆点（末点平移过渡） */}
          {hasRate && (
            <g className="cz-ctx__cc-rate-layer">
              {geo.lineD && <path className="cz-ctx__cache-line cz-ctx__cc-line" d={geo.lineD} pathLength={1} />}
              {geo.lastRateIdx >= 0 && geo.ys[geo.lastRateIdx] !== null && (
                <g
                  className="cz-ctx__cc-dot-pos"
                  style={{ transform: `translate(${geo.cx[geo.lastRateIdx]!}px, ${geo.ys[geo.lastRateIdx]!}px)` }}
                >
                  <circle className="cz-ctx__cache-dot cz-ctx__cc-dot" data-testid="cache-last" cx={0} cy={0} r={DOT_R} />
                </g>
              )}
              {hover !== null && hover !== geo.lastRateIdx && geo.ys[hover] !== null && (
                <g
                  className="cz-ctx__cc-dot-pos"
                  style={{ transform: `translate(${geo.cx[hover]!}px, ${geo.ys[hover]!}px)` }}
                >
                  <circle className="cz-ctx__cache-dot cz-ctx__cc-dot is-hover" cx={0} cy={0} r={DOT_R} />
                </g>
              )}
            </g>
          )}
        </svg>

        {activeCompact && (
          <ChartTip at={tipAt} testId="cc-compact-tip">
            <div className="cz-ctx__cache-tip-title">会话压缩</div>
            {activeCompact.marks.map((m) => (
              <div key={m.id} className="cz-ctx__cache-tip-row">
                压缩 {formatTokens(m.pre)} → {m.post !== null ? formatTokens(m.post) : '未知'}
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
            {!compact && <div className="cz-ctx__cache-tip-row is-total">点击查看来自哪些工具</div>}
          </ChartTip>
        )}
      </div>

      {!compact && (
        <Reveal open={Boolean(growth && sel >= 0)}>
          {shownGrowth && (
            <div className="cz-ctx__grow" data-testid="ctx-growth">
              <div className="cz-ctx__grow-head">
                <span className="cz-ctx__grow-title">
                  第 {shownGrowth.sel + 1} 次请求 · {formatTokens(shownGrowth.val)}
                  {shownGrowth.growth.delta !== null && (
                    <span className={`cz-ctx__grow-delta${shownGrowth.growth.delta >= JUMP_TOKENS ? ' is-jump' : ''}`}>
                      {' '}{signed(shownGrowth.growth.delta)}
                    </span>
                  )}
                </span>
                <button type="button" className="cz-ctx__link" onClick={() => setSelId(null)} aria-label="关闭明细">
                  收起
                </button>
              </div>
              {shownGrowth.growth.delta === null ? (
                <div className="cz-ctx__grow-note">会话的第一次请求：系统提示、工具定义和你的第一条消息</div>
              ) : shownGrowth.growth.delta < 0 ? (
                <div className="cz-ctx__grow-note">上下文变小了（通常是压缩了会话）</div>
              ) : (
                <>
                  {shownGrowth.growth.userText !== undefined && (
                    <div className="cz-ctx__grow-note">
                      新的一轮，你的消息：「{clip(shownGrowth.growth.userText.trim() || '（空）', 60)}」
                    </div>
                  )}
                  {shownGrowth.growth.items.length > 0 ? (
                    <>
                      <div className="cz-ctx__grow-note">上一次请求调用的工具（参数和结果都进了这次的上下文，大小为估算）：</div>
                      <ul className="cz-ctx__list cz-ctx__list--plain">
                        {shownGrowth.growth.items.map((t) => (
                          <li key={t.id} className="cz-ctx__item">
                            <span className="cz-ctx__item-name" title={t.label}>
                              {t.label}
                            </span>
                            <span className="cz-ctx__item-tokens">约 {formatTokens(t.tokens)}</span>
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : (
                    shownGrowth.growth.userText === undefined && (
                      <div className="cz-ctx__grow-note">上一次请求没有调用工具，增长来自模型的回复（文字 / 思考）</div>
                    )
                  )}
                </>
              )}
            </div>
          )}
        </Reveal>
      )}
    </div>
  );
}
