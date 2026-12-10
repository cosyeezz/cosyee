// 上下文与缓存走势卡片主体（主面板顶节与子代理浮层底部统计区共用）：
// 1. 顶部大数字（已用 / 窗口 + 占比）与紧贴下方的占比条插槽；
// 2. 细分割线 + 「缓存命中」标题行与命中率折线（creditsOnly / 无命中率时隐藏）；
// 3. 细分割线 + 「上下文」标题行（「最大增长」按钮）与三段堆叠柱；
// 折线与堆叠柱由 ContextCacheChart split 模式渲染，共享横轴几何、悬停竖线与明细气泡。
import { memo, useMemo, useRef, type ReactNode } from 'react';
import type { CachePoint, CompactMark, Turn } from '@cosyee/shared';
import { CountUp } from '../motion/CountUp';
import { cacheChartSummary, ContextCacheChart, type ContextCacheChartHandle } from './ContextCacheChart';
import { formatPercent, formatTokens } from './formatTokens';

export interface ContextTrendProps {
  used: number;
  window: number | null;
  percent?: number | null;
  points: CachePoint[] | undefined;
  turns?: Turn[];
  compactions?: readonly CompactMark[];
  intro?: boolean;
  compact?: boolean;
  singleTurn?: boolean;
  creditsOnly?: boolean;
  /** 占比条插槽（主面板传可展开分类明细的 Breakdown；子代理传只读分段条 UsageBar） */
  bar?: ReactNode;
  /** 可选：百分比元素的 data-testid（子代理 dock 传 "dock-percent"） */
  percentTestId?: string;
}

const pctInt = (n: number) => `${Math.round(n)}%`;

export const ContextTrend = memo(function ContextTrend({
  used,
  window: windowTokens,
  percent = null,
  points,
  turns,
  compactions,
  intro = false,
  compact = false,
  singleTurn = false,
  creditsOnly = false,
  bar,
  percentTestId,
}: ContextTrendProps) {
  const chartRef = useRef<ContextCacheChartHandle>(null);
  const summary = useMemo(() => cacheChartSummary(points, creditsOnly), [points, creditsOnly]);

  const rateCaption = useMemo(() => (
    <div className="cz-ctx__trend-cap">
      <span className="cz-ctx__trend-cap-label">缓存命中</span>
      {summary.lastRate !== null && (
        <CountUp
          className={`cz-ctx__trend-cap-val${summary.lastRate < 50 ? ' is-warn' : ''}`}
          testId="cache-now"
          value={summary.lastRate}
          format={pctInt}
          play={intro}
          duration={1000}
          delay={180}
        />
      )}
    </div>
  ), [summary.lastRate, intro]);

  const barCaption = useMemo(() => (
    <div className="cz-ctx__trend-cap">
      <span className="cz-ctx__trend-cap-label">上下文</span>
      {summary.topIndex > 0 && (
        <button
          type="button"
          className="cz-ctx__link cz-ctx__grow-top"
          onClick={() => chartRef.current?.highlight(summary.topIndex)}
        >
          最大增长 +{formatTokens(summary.topDelta)}
        </button>
      )}
    </div>
  ), [summary.topIndex, summary.topDelta]);

  return (
    <div className={`cz-ctx__trend${compact ? ' is-compact' : ''}`}>
      <div className="cz-ctx__trend-hero">
        <div className="cz-ctx__overview-main">
          <CountUp
            className="cz-ctx__used-big"
            testId="ctx-now"
            value={used}
            format={formatTokens}
            play={intro}
            duration={1000}
          />
          {windowTokens !== null ? (
            <span className="cz-ctx__used-total">/ {formatTokens(windowTokens)}</span>
          ) : (
            <span className="cz-ctx__used-total">窗口未知</span>
          )}
          {percent !== null && (
            <CountUp
              className="cz-ctx__percent-sub"
              testId={percentTestId}
              value={percent}
              format={formatPercent}
              play={intro}
              duration={1000}
            />
          )}
        </div>
        {bar}
      </div>

      <ContextCacheChart
        ref={chartRef}
        points={points}
        turns={turns}
        compactions={compactions}
        intro={intro}
        compact={compact}
        singleTurn={singleTurn}
        creditsOnly={creditsOnly}
        header={false}
        split
        rateCaption={rateCaption}
        barCaption={barCaption}
      />
    </div>
  );
});
