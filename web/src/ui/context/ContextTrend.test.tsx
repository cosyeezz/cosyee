// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CachePoint } from '@cosyee/shared';
import { ContextTrend } from './ContextTrend';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

function mount(node: ReactElement) {
  if (!host) {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  }
  act(() => root!.render(node));
  return host;
}

describe('ContextTrend', () => {
  const pts: CachePoint[] = [
    { id: 'p0', turn: 0, input: 100, create: 9_900, read: 0, rate: 0, output: 100 },
    { id: 'p1', turn: 0, input: 100, create: 14_000, read: 10_000, rate: 41.5, output: 200 },
  ];

  it('渲染顶部大数字、占比条插槽与两区标题行（命中率 < 50% 用 warn 色），点「最大增长」高亮柱子', () => {
    const el = mount(
      <ContextTrend
        used={24_100}
        window={200_000}
        percent={12.1}
        points={pts}
        bar={<div data-testid="bar-slot" />}
      />,
    );

    expect(el.querySelector('[data-testid="ctx-now"]')?.textContent).toBe('24.1k');
    expect(el.querySelector('.cz-ctx__used-total')?.textContent).toBe('/ 200k');
    expect(el.querySelector('.cz-ctx__percent-sub')?.textContent).toBe('12.1%');
    expect(el.querySelector('[data-testid="bar-slot"]')).not.toBeNull();

    const caps = [...el.querySelectorAll('.cz-ctx__trend-cap-label')].map((n) => n.textContent);
    expect(caps).toEqual(['缓存命中', '上下文']);

    const cacheNow = el.querySelector('[data-testid="cache-now"]')!;
    expect(cacheNow.textContent).toBe('42%');
    expect(cacheNow.classList.contains('is-warn')).toBe(true);

    const growBtn = el.querySelector<HTMLButtonElement>('.cz-ctx__grow-top')!;
    expect(growBtn.textContent).toContain('+14.1k');
    act(() => growBtn.click());
    expect(el.querySelectorAll('.cz-ctx__cc-col')[1]?.classList.contains('is-hover')).toBe(true);
    expect(el.querySelector('[data-testid="ctx-tip"]')?.textContent).toContain('第 2 次请求');
  });

  it('creditsOnly（Kiro）时隐藏缓存命中块，只保留上下文柱区', () => {
    const kiroPts: CachePoint[] = [
      { id: 'k0', turn: 0, input: 0, create: 0, read: 0, rate: 0, contextTokens: 10_000, credits: 0.3 },
      { id: 'k1', turn: 1, input: 0, create: 0, read: 0, rate: 0, contextTokens: 15_000, credits: 0.4 },
    ];
    const el = mount(
      <ContextTrend
        used={15_000}
        window={null}
        points={kiroPts}
        creditsOnly
      />,
    );

    expect(el.querySelector('[data-testid="ctx-now"]')?.textContent).toBe('15k');
    expect(el.querySelector('.cz-ctx__used-total')?.textContent).toBe('窗口未知');
    expect(el.querySelector('[data-testid="cache-now"]')).toBeNull();
    expect(el.querySelector('svg.cz-ctx__cc-svg--rate')).toBeNull();
    expect(el.querySelector('svg.cz-ctx__cc-svg--bars')).not.toBeNull();
    expect([...el.querySelectorAll('.cz-ctx__trend-cap-label')].map((n) => n.textContent)).toEqual(['上下文']);
  });
});
