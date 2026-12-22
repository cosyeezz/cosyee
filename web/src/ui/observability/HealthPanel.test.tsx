// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import HealthPanel from './HealthPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.unstubAllGlobals());

it('指标优先用服务端名称，计数指标只显示次数', async () => {
  const row = { service: '甲', at: 0, status: 'ok', n: 7, p50: 12, p95: 34, p99: 56, error: 1 };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(url.endsWith('overview') ? {
    health: { status: 'healthy', rows: [] },
    rows: [
      { ...row, metric: 'turn.accepted', name: '回合受理', unit: 'count' },
      { ...row, metric: 'switch' },
      { ...row, metric: 'brand.new', unit: 'ms' },
    ],
    stats: { dropped: 0, lost: 0, sourceLoss: 0, deliveryLoss: 0 },
  } : { rows: [] })));
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => root.render(<HealthPanel />));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const [count, known, unknown] = [...host.querySelectorAll('.cz-health-row')].map((el) => el.textContent);
  expect(count).toBe('甲 · 回合受理ok7 次');
  expect(known).toContain('甲 · 会话切换');
  expect(known).toContain('错误率 1% · P50 / P95 / P99：12 / 34 / 56\u00a0ms');
  expect(unknown).toContain('甲 · brand.new');
  act(() => root.unmount());
});
