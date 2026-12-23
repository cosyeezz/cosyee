// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { pickSelect } from '../kit/selectTestUtils';
import HealthPanel from './HealthPanel';
import { Saving } from './HistoryView';
import type { History, Incident, Persistence, Slot } from './history';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function render(view: React.ReactNode) {
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(view));
}
const get = (label: string) => host.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
const alert = { id: 'a', rule: 'disk', at: 1000, level: 'attention', acknowledged: true, silentUntil: Date.now() + 3600000 };
const metrics = [{ id: 'a.b', metric: 'gap', service: '甲', unit: 'ms' }, { id: 'c.d', metric: 'd', name: '回合停止', service: '乙', unit: 'count' }];
const sizes = { hour: 60, day: 24, week: 168, quarter: 90, year: 365 };
type Query = { range: keyof typeof sizes; metric?: string };
function history({ range, metric }: Query): History {
  const widthMs = range === 'hour' ? 60000 : range === 'day' || range === 'week' ? 3600000 : 86400000;
  const gaps: Slot['state'][] = ['unrecorded', 'removed', 'stopped', 'empty'];
  return { metrics, widthMs, from: 0, to: sizes[range] * widthMs, alerts: [alert],
    stops: { clean: 8, unclean: 3, starts: 12 },
    runs: [{ startedAt: 0, seenAt: 1000, endedAt: 2000, clean: false, current: false }, { startedAt: 3000, seenAt: 4000, current: true }],
    persistence: { state: 'healthy', bytes: 1024, limitBytes: 2 ** 20, windowMs: 11000, lost: 3, lastWriteAt: 5000, recovered: true },
    slots: metric ? Array.from({ length: sizes[range] }, (_, i) => ({ start: i * widthMs, state: gaps[i] ?? 'data', n: 5,
      ...(metric === 'a.b' ? { p50: 1, p95: 2, p99: 3, max: 4, error: 0.25 } : {}) })) : undefined };
}
async function mount(reply: (q: Query) => History | number | Promise<History> = history, live: Incident[] = [], expanded: unknown[] | number = []) {
  const requests: Query[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith('history')) {
      requests.push(body);
      const data = await reply(body);
      return typeof data === 'number' ? new Response(null, { status: data }) : Response.json(data);
    }
    if (url.endsWith('overview')) return Response.json({ health: { status: 'healthy', rows: [] }, rows: [], stats: {} });
    if (body.action.op === 'expand') return typeof expanded === 'number' ? new Response(null, { status: expanded }) : Response.json(expanded);
    if (body.action.op === 'preview') return Response.json({ evidence: [], truncated: true });
    return Response.json({ rows: live });
  });
  vi.stubGlobal('fetch', fetch);
  await render(<HealthPanel />);
  return { requests, fetch };
}

it('先发现指标，再按 id 查询，切换范围和次数指标', async () => {
  const { requests } = await mount();
  expect(requests).toEqual([{ range: 'hour' }, { range: 'hour', metric: 'a.b' }]);
  expect(get('历史指标').textContent).toContain('甲 · 输出间隔');
  const plot = () => get('查看时段数据');
  expect(plot().children).toHaveLength(60);
  expect(plot().ariaValueText ?? plot().getAttribute('aria-valuetext')).toContain('1 / 2 / 3 / 4\u00a0ms · 错误率 0.25%');
  expect(host.textContent).toContain(new Date(3600000).toLocaleString());
  for (const [i, label] of ['尚无记录', '已按磁盘上限清理', '服务停止或监控未开启', '监控运行中，暂无数据', '有数据'].entries()) {
    act(() => plot().dispatchEvent(new KeyboardEvent('keydown', { key: i ? 'ArrowRight' : 'Home', bubbles: true })));
    expect(plot().getAttribute('aria-valuetext')).toContain(label);
  }
  for (const [range, size] of Object.entries(sizes).slice(1)) {
    await pickSelect(get('历史时段'), range);
    expect(requests.at(-1)).toEqual({ range, metric: 'a.b' });
    expect(plot().children).toHaveLength(size);
  }
  await pickSelect(get('历史指标'), 'c.d');
  expect(requests.at(-1)).toEqual({ range: 'year', metric: 'c.d' });
  expect(host.textContent).toContain('乙 · 回合停止');
  expect(host.textContent).toContain('5 次');
  expect(host.textContent).not.toMatch(/P95|错误率|最大值/);
});

it('启停用汇总而非运行条数，展示保存、重建与恢复的处置状态', async () => {
  await mount();
  for (const text of ['启动 12 次 · 正常关闭 8 次 · 意外中断 3 次', '本次运行', '意外中断 · 启动', '最后在线', '结束',
    '已保存到监控库', '1\u00a0KiB / 1\u00a0MiB', `最后保存 ${new Date(5000).toLocaleString()}`, '意外中断时，最近约 11 秒的记录可能尚未保存', '已丢弃 3 条', '已改名保留并新建空库', '已确认', '已静音']) {
    expect(host.textContent).toContain(text);
  }
  expect(get('确认告警 a').hasAttribute('disabled')).toBe(true);
  expect(get('静音一小时 a').hasAttribute('disabled')).toBe(true);
});

it.each([false, true])('空展开或截断空现场不误报，实时列表优先，展开有索引：%s', async hasIndex => {
  const { fetch } = await mount(history, [{ ...alert, acknowledged: false, silentUntil: 0 }], hasIndex ? [{}] : []);
  expect(host.querySelectorAll('[aria-label="确认告警 a"]')).toHaveLength(1);
  await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === '现场明细')!.click());
  expect(host.textContent).toContain('暂无现场明细');
  expect(host.textContent).not.toMatch(/无权|失败/);
  await act(async () => get('确认告警 a').click());
  await act(async () => get('静音一小时 a').click());
  const actions = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body ?? '{}')).action);
  expect(actions).toContainEqual({ op: 'ack', id: 'a' });
  expect(actions).toContainEqual({ op: 'mute', id: 'a', period: 'hour' });
  expect(actions.some(a => a?.op === 'preview')).toBe(hasIndex);
});

it.each([[400, '现场明细已过期或被清理'], [403, '无权查看现场明细'], [503, '现场明细暂不可用']] as const)('现场明细 %i 如实说明原因', async (status, message) => {
  await mount(history, [alert], status);
  await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === '现场明细')!.click());
  expect(host.textContent).toContain(message);
});

it('库损坏且无法新建时不说已新建', async () => {
  await render(<Saving value={{ state: 'degraded', reason: 'corrupt', recovered: true }} />);
  expect(host.textContent).toContain('未能新建');
  expect(host.textContent).not.toMatch(/已改名|最多丢失|可能尚未保存/);
});

it.each([['off', '监控库未启用'], ['open', '监控库打不开'], ['full', '磁盘空间不足'], ['io', '写入失败'],
  ['corrupt', '监控库损坏'], ['newer', '版本较新'], ['worker', '工作线程未响应']] as const)('保存状态 %s 仅作提示', async (reason, text) => {
  const value: Persistence = reason === 'off' ? { state: 'off' } : { state: 'degraded', reason };
  await render(<Saving value={value} />);
  expect(host.textContent).toContain(text);
  expect(host.textContent).not.toContain('最后保存');
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it.each([[404, ''], [200, ''], [400, '参数无效'], [403, '无权查看监控历史'], [503, '暂不可用']] as const)('历史 %i 不影响概览及告警', async (status, message) => {
  await mount(() => status === 200 ? {} : status, [alert]);
  expect(host.textContent).toContain('服务状态 · 正常');
  expect(host.textContent).toContain('已确认');
  if (message) expect(host.textContent).toContain(message);
  else expect(host.textContent).not.toMatch(/历史趋势|失败|无权/);
});

it('只有概览提供保存状态，历史 404 后不再反复探测', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith('history')) return new Response(null, { status: 404 });
    return Response.json({ health: { status: 'healthy', rows: [] }, rows: [], stats: {}, persistence: { state: 'off' } });
  });
  vi.stubGlobal('fetch', fetch);
  await render(<HealthPanel />);
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('history'))).toHaveLength(1);
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('overview'))).toHaveLength(2);
  expect(host.textContent).toContain('监控库未启用');
});

it('切换后忽略迟到结果，隐藏时停轮询，恢复后立即刷新', async () => {
  let resolve!: (value: History) => void;
  const { requests } = await mount(q => q.range === 'day' ? new Promise(r => { resolve = r; }) : history(q));
  await pickSelect(get('历史时段'), 'day');
  await pickSelect(get('历史时段'), 'week');
  await act(async () => resolve(history({ range: 'day', metric: 'a.b' })));
  expect(get('查看时段数据').children).toHaveLength(168);
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, 'hidden', 'get');
  try {
    const count = requests.length;
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(requests).toHaveLength(count);
    hidden.mockReturnValue(false);
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(requests).toHaveLength(count + 2);
  } finally { hidden.mockRestore(); }
});
