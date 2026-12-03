// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AccountTrail, type AccountSegment } from './AccountTrail';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

const NAMES: Record<string, string> = { a: '个人 Max', b: '团队 Pro' };
const labelOf = (id: string) => NAMES[id] ?? id;
const NOW = new Date(2026, 11, 3, 15, 0).getTime();

function mount(segments: AccountSegment[]) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<AccountTrail segments={segments} labelOf={labelOf} now={NOW} />));
}

describe('AccountTrail', () => {
  it('只有一段且没有切换：不显示', () => {
    mount([{ account: 'a', from: NOW - 3600_000, to: null, tokens: 1000, cost: 0.1 }]);
    expect(host!.textContent).toBe('');
  });

  it('多段：按顺序列出账号显示名、时段与切换方式，最后一段标为当前', () => {
    mount([
      { account: 'a', from: new Date(2026, 11, 3, 13, 5).getTime(), to: new Date(2026, 11, 3, 14, 10).getTime(), tokens: 120_000, cost: 1.2 },
      { account: 'b', from: new Date(2026, 11, 3, 14, 10).getTime(), to: null, tokens: 30_000, cost: 0.3, switch: { mode: 'once', forced: true } },
    ]);
    // 默认收起：标题右侧显示摘要，点开才列出各段
    const head = host!.querySelector<HTMLButtonElement>('.cz-ctx__fold')!;
    expect(head.getAttribute('aria-expanded')).toBe('false');
    expect(head.textContent).toContain('账号轨迹');
    expect(head.textContent).toContain('切换 1 次');
    act(() => head.click());
    expect(head.getAttribute('aria-expanded')).toBe('true');
    const segs = [...host!.querySelectorAll('.cz-atrail__seg')];
    expect(segs).toHaveLength(2);
    expect(segs[0]!.querySelector('.cz-atrail__name')!.textContent).toBe('个人 Max');
    expect(segs[0]!.textContent).toContain('13:05 – 14:10');
    expect(segs[1]!.textContent).toContain('强制停止后切换 · 单次');
    expect(segs[1]!.textContent).toContain('14:10 – 现在');
    expect(segs[1]!.classList.contains('is-current')).toBe(true);
  });
});
