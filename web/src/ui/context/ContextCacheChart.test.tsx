// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CachePoint, CompactMark } from '@cosyee/shared';
import { ContextCacheChart } from './ContextCacheChart';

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

  it('渲染压缩虚线（含 after=null 最左侧）、Kiro 估算柱样式，以及图例高亮交互', () => {
    const el = mount(<ContextCacheChart points={pts} compactions={compactions} />);
    const compactEls = el.querySelectorAll('[data-testid="cc-compact"]');
    expect(compactEls).toHaveLength(2);
    // after=null 画在 PAD_X = 6
    expect(compactEls[0]!.querySelector('line')!.getAttribute('x1')).toBe('6');
    // 第三根柱为纯 contextTokens 估算样式
    const cols = el.querySelectorAll('.cz-ctx__cc-col');
    expect(cols).toHaveLength(3);
    expect(cols[2]!.classList.contains('is-est')).toBe(true);

    // 点击图例按钮切换筛选高亮
    const readBtn = [...el.querySelectorAll<HTMLButtonElement>('.cz-ctx__cc-leg')].find((b) => b.textContent === '读缓存')!;
    act(() => { readBtn.click(); });
    expect(el.querySelector('svg.cz-ctx__cc-svg')!.getAttribute('data-hot')).toBe('read');
  });

  it('compact 模式下隐藏最大增长按钮且点击不展开明细', () => {
    const el = mount(<ContextCacheChart points={pts} compact />);
    expect(el.querySelector('.cz-ctx__grow-top')).toBeNull();
    const svg = el.querySelector('svg.cz-ctx__cc-svg') as SVGSVGElement;
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 280, height: 76, right: 280, bottom: 76, x: 0, y: 0, toJSON: () => ({}) });
    act(() => { svg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 120 })); });
    expect(el.querySelector('[data-testid="ctx-growth"]')).toBeNull();
  });
});
