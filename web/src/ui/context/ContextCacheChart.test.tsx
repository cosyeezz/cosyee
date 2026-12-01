// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CachePoint, CompactMark } from '@cosyee/shared';
import { cacheChartSummary, ContextCacheChart, type ContextCacheChartHandle } from './ContextCacheChart';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

function mount(node: JSX.Element) {
  if (!host) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  }
  act(() => root!.render(node));
  return host;
}

describe('ContextCacheChart', () => {
  const pts: CachePoint[] = [
    { id: 'p0', turn: 0, input: 500, create: 10_000, read: 0, rate: 0, output: 200, model: 'claude-sonnet-4-5' },
    { id: 'p1', turn: 0, input: 100, create: 1000, read: 10_500, rate: 90.5, output: 300, model: 'claude-sonnet-4-5', estimated: true },
    { id: 'p2', turn: 1, input: 0, create: 0, read: 0, rate: 0, contextTokens: 14_000, credits: 0.4, model: 'auto' },
  ];
  const compactions: CompactMark[] = [
    { id: 'c0', turn: 0, trigger: 'manual', pre: 30_000, post: 12_000, durationMs: 1000, after: null, at: 10 },
    { id: 'c1', turn: 1, trigger: 'auto', pre: 25_000, post: 11_000, durationMs: 1200, after: 'p0', at: 20 },
  ];

  it('渲染上下分区（上折线下柱）、压缩虚线（含 after=null 最左侧）、Kiro 估算柱样式，以及图例高亮交互', () => {
    const el = mount(<ContextCacheChart points={pts} compactions={compactions} />);
    const svg = el.querySelector('svg.cz-ctx__cc-svg')!;
    // 普通模式（含命中率）：上区折线 36 + 间距 20 + 下区柱高 72 + 上下边距 18 = 146
    expect(svg.getAttribute('viewBox')).toBe('0 0 280 146');

    // 上区折线在 y=10..46，分割线在 y=56，下区柱底线在 y=138；无右侧百分比刻度文字
    const bases = [...svg.querySelectorAll('line.cz-ctx__cache-base')].map((l) => Number(l.getAttribute('y1')));
    expect(bases).toEqual([138]);
    expect(svg.querySelector('line.cz-ctx__cc-divider')!.getAttribute('y1')).toBe('56');
    const grids = [...svg.querySelectorAll('line.cz-ctx__cc-grid')].map((l) => Number(l.getAttribute('y1')));
    expect(grids).toEqual([28]);
    expect(svg.querySelectorAll('text.cz-ctx__cc-tick')).toHaveLength(0);

    // 压缩虚线与悬停竖线贯穿上下两区（到 y=138）
    const compactEls = el.querySelectorAll('[data-testid="cc-compact"]');
    expect(compactEls).toHaveLength(2);
    expect(compactEls[0]!.querySelector('line')!.getAttribute('x1')).toBe('0');
    expect(compactEls[0]!.querySelector('line')!.getAttribute('y2')).toBe('138');
    expect(svg.querySelector('line.cz-ctx__cc-cross')!.getAttribute('y2')).toBe('138');

    // 第三根柱为纯 contextTokens 估算样式
    const cols = el.querySelectorAll('.cz-ctx__cc-col');
    expect(cols).toHaveLength(3);
    expect(cols[2]!.classList.contains('is-est')).toBe(true);
    expect(el.querySelector('.cz-ctx__cc-legend')).toBeNull();
  });

  it('compact 模式下上下两区按比例缩小、隐藏最大增长按钮且点击不展开明细', () => {
    const el = mount(<ContextCacheChart points={pts} compact />);
    expect(el.querySelector('.cz-ctx__grow-top')).toBeNull();
    const svg = el.querySelector('svg.cz-ctx__cc-svg') as SVGSVGElement;
    // compact 模式（含命中率）：上区 28 + 间距 14 + 下区 54 + 上下边距 18 = 114
    expect(svg.getAttribute('viewBox')).toBe('0 0 280 114');
    const bases = [...svg.querySelectorAll('line.cz-ctx__cache-base')].map((l) => Number(l.getAttribute('y1')));
    expect(bases).toEqual([106]);
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 280, height: 114, right: 280, bottom: 114, x: 0, y: 0, toJSON: () => ({}) });
    act(() => { svg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 120 })); });
    expect(el.querySelector('[data-testid="ctx-growth"]')).toBeNull();
  });

  it('creditsOnly 时只画柱区，不留折线区空白', () => {
    const kiroPts: CachePoint[] = [
      { id: 'k0', turn: 0, input: 0, create: 0, read: 0, rate: 0, contextTokens: 10_000, credits: 0.3, model: 'auto' },
      { id: 'k1', turn: 1, input: 0, create: 0, read: 0, rate: 0, contextTokens: 14_000, credits: 0.4, model: 'auto' },
    ];
    const el = mount(<ContextCacheChart points={kiroPts} creditsOnly />);
    const svg = el.querySelector('svg.cz-ctx__cc-svg')!;
    // 只有柱区：PAD_TOP(10) + BAR_H_FULL(72) + PAD_BOTTOM(8) = 90
    expect(svg.getAttribute('viewBox')).toBe('0 0 280 90');
    expect(svg.querySelector('.cz-ctx__cc-axis')).toBeNull();
    expect(svg.querySelector('.cz-ctx__cc-rate-layer')).toBeNull();
    expect(svg.querySelector('line.cz-ctx__cc-cross')!.getAttribute('y2')).toBe('82');
  });

  it('header={false} 时隐藏自带标题数值行，可通过 ref.highlight 高亮柱子，cacheChartSummary 算出一致摘要', () => {
    const ref = createRef<ContextCacheChartHandle>();
    const el = mount(<ContextCacheChart ref={ref} points={pts} header={false} />);
    expect(el.querySelector('.cz-ctx__cc-head')).toBeNull();
    expect(el.querySelector('[data-testid="ctx-now"]')).toBeNull();

    const summary = cacheChartSummary(pts);
    expect(summary.lastSize).toBe(14_000);
    expect(summary.lastRate).toBe(90.5);
    expect(summary.topIndex).toBe(2);
    expect(summary.topDelta).toBe(2400);

    act(() => { ref.current!.highlight(summary.topIndex); });
    expect(el.querySelectorAll('.cz-ctx__cc-col')[2]?.classList.contains('is-hover')).toBe(true);
    expect(el.querySelector('[data-testid="ctx-tip"]')?.textContent).toContain('第 3 次请求');
  });

  it('split 模式拆分为两个共享悬停的 SVG，绘出渐变面积、末点光晕与命中骤降警示点（排除压缩后首次请求）', () => {
    const dropPts: CachePoint[] = [
      { id: 'd0', turn: 0, input: 100, create: 1000, read: 9000, rate: 89, output: 100 },
      { id: 'd1', turn: 0, input: 100, create: 4000, read: 6000, rate: 59, output: 100 }, // 较前一点骤降 30pt → 警示点
      { id: 'd2', turn: 1, input: 100, create: 9000, read: 1000, rate: 10, output: 100 }, // 紧跟压缩 cAfterD1 → 排除
      { id: 'd3', turn: 1, input: 100, create: 1000, read: 12_000, rate: 92, output: 100 },
    ];
    const compactAfterD1: CompactMark[] = [
      { id: 'c-d1', turn: 1, trigger: 'auto', pre: 10_100, post: 5000, durationMs: 800, after: 'd1', at: 30 },
    ];
    const el = mount(
      <ContextCacheChart
        points={dropPts}
        compactions={compactAfterD1}
        header={false}
        split
        rateCaption={<div data-testid="cap-rate">缓存命中</div>}
        barCaption={<div data-testid="cap-bars">上下文</div>}
      />,
    );
    expect(el.querySelector('[data-testid="cap-rate"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="cap-bars"]')).not.toBeNull();
    const rateSvg = el.querySelector('svg.cz-ctx__cc-svg--rate') as SVGSVGElement;
    const barsSvg = el.querySelector('svg.cz-ctx__cc-svg--bars') as SVGSVGElement;
    expect(rateSvg).not.toBeNull();
    expect(barsSvg).not.toBeNull();
    expect(rateSvg.querySelector('path.cz-ctx__cc-area')).not.toBeNull();
    expect(rateSvg.querySelector('circle.cz-ctx__cc-dot-halo')).not.toBeNull();
    // 只有 d1 有警示点，d2 因在压缩后首次请求被排除
    expect(rateSvg.querySelectorAll('[data-testid="cache-drop"]')).toHaveLength(1);

    // 在折线 SVG 按键盘左键：联动高亮堆叠柱 SVG 对应列并点亮两区悬停竖线
    act(() => { rateSvg.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); });
    expect(barsSvg.querySelectorAll('.cz-ctx__cc-col')[2]?.classList.contains('is-hover')).toBe(true);
    expect(rateSvg.querySelector('.cz-ctx__cc-cross')?.classList.contains('is-on')).toBe(true);
    expect(barsSvg.querySelector('.cz-ctx__cc-cross')?.classList.contains('is-on')).toBe(true);
    expect(el.querySelector('[data-testid="ctx-tip"]')?.textContent).toContain('第 3 次请求');
  });
});
