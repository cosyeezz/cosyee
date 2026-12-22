// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ToolResultsBlock } from './ToolResultsBlock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.unstubAllGlobals());

async function render(body: unknown, status = 200) {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(body, { status })));
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => root.render(<ToolResultsBlock />));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const text = host.textContent;
  act(() => root.unmount());
  return text;
}
const group = { name: '全部', results: 8, tokens: 1_600_000, shown: 9_600, recalled: 2, recalls: 4, returned: 2_500, limited: 1, empty: 3 };

it('显示份数、前后大小、回查比例和次数，按引擎分行', async () => {
  const text = await render({ days: 30, total: group, engines: [{ ...group, name: 'codex' }, { ...group, name: 'new-one' }] });
  expect(text).toContain('大结果截短 · 近 30 天');
  expect(text).toContain('8 份 · 1.6M → 9.6k Token · 被回查 25% · 每份平均回查 0.5 次');
  expect(text).toContain('回查取回 2.5k Token · 触到上限 1 次 · 没有查到 3 次');
  expect(text).toContain('Codex8 份');
  expect(text).toContain('new-one8 份');
});

it('没有数据时说明，不出现除以零', async () => {
  expect(await render({ days: 30, total: { ...group, results: 0 }, engines: [] })).toBe('大结果截短 · 近 30 天还没有截短过结果');
});

it('没有接口或返回格式不对时不显示', async () => {
  expect(await render({}, 404)).toBe('');
  expect(await render({ rows: [] })).toBe('');
});
