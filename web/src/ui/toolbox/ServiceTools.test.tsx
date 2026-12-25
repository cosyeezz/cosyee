import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '../../core/api';
import { TOOLBOX_LAYOUT_KEY, TOOLBOX_TOOL_IDS, useToolboxLayout } from '../../core/toolbox/prefs';
import { mockLedgerSummary } from '../../dev/ledger-summary-mock';
import { synthetic, demoSession } from '../../usageService/synthetic';
import { UsageOverview } from '../ledger/UsageOverview';
import HealthPanel from '../observability/HealthPanel';
import { OpenUsage, ServiceDialog, useServiceTools } from './ServiceTools';
import { ToolboxMenu } from './ToolboxMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  vi.spyOn(api, 'ledgerSummary').mockResolvedValue(mockLedgerSummary('7d', Date.now()));
  vi.spyOn(api, 'ledgerWindows').mockResolvedValue({ enabled: true, windows: [] });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.removeItem(TOOLBOX_LAYOUT_KEY);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function Surface({ account }: { account?: string }) {
  const tools = useServiceTools(true);
  const { layout, setLayout } = useToolboxLayout(tools.usage, tools.health);
  return <OpenUsage.Provider value={tools.openUsage}>
    <UsageOverview inline onClose={() => {}} initial={{ backend: 'claude', account: 'selected' }} />
    <ToolboxMenu inline open onClose={() => {}} layout={layout} onLayoutChange={setLayout}
      onSelectTool={id => { if (id === 'usage' || id === 'health') tools.toggle(id); }} />
    {tools.panel && <ServiceDialog id={tools.panel.id} account={tools.panel.account || account} session={tools.panel.account ? undefined : 'S1'} close={tools.close} />}
  </OpenUsage.Provider>;
}
const cells = () => [...document.querySelectorAll<HTMLElement>('[data-toolbox-cell]')].map(el => el.dataset.toolboxCell);
const click = async (text: string) => {
  const scope = document.querySelector('.cz-service-scrim') ?? document;
  const el = [...scope.querySelectorAll<HTMLElement>('button, summary, [role="menuitem"]')].find(b => b.textContent === text);
  expect(el, text).toBeDefined();
  await act(async () => el!.click());
  await act(async () => { await vi.dynamicImportSettled(); });
};

it.each([false, 'offline'])('开关 %s 时无新按钮或工具占位', async enabled => {
  const fetch = vi.fn(async () => {
    if (enabled === 'offline') throw Error('offline');
    return Response.json({ enabled });
  });
  vi.stubGlobal('fetch', fetch);
  localStorage.setItem(TOOLBOX_LAYOUT_KEY, JSON.stringify({ topbar: ['usage'], menu: ['health'] }));
  await act(async () => root.render(<Surface />));
  expect(document.body.textContent).not.toContain('用量明细');
  expect(cells()).toEqual(TOOLBOX_TOOL_IDS);
  expect(document.querySelector('[data-toolbox-slot="usage"]')).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each(['用量明细', '用量'])('%s 入口按账号打开，筛选、翻页、详情、下载和 Esc', async entry => {
  localStorage.setItem(TOOLBOX_LAYOUT_KEY, JSON.stringify({ topbar: [], menu: ['tasks', 'files'] }));
  const demo = synthetic();
  const signal = new AbortController().signal;
  const q = { filter: { ...demoSession, days: 7 as const }, page: 1 };
  const page = await demo.query(q, signal);
  const detail = await demo.detail(q, page.rows[0].id, signal);
  const requests: typeof q[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/status')) return Response.json({ enabled: true });
    if (url.endsWith('/detail')) return Response.json(detail);
    if (url.endsWith('/export')) return new Response('{}');
    requests.push(JSON.parse(String(init.body)).query);
    return Response.json(page);
  }));
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = () => 'blob:test';
    static revokeObjectURL = vi.fn();
  });
  await act(async () => root.render(<Surface account="current" />));
  expect(cells().slice(0, 2)).toEqual(['tasks', 'files']);
  expect(cells().slice(-2)).toEqual(['usage', 'health']);
  await click(entry);
  // 从总用量选中的账号不沿用当前会话，否则别的账号会被会话条件筛空。
  expect(requests[0]?.filter.account).toBe(entry === '用量' ? 'current' : 'selected');
  expect(requests[0]?.filter.session).toBe(entry === '用量' ? 'S1' : undefined);
  await click('筛选范围');
  await click('30 天');
  await click('应用筛选');
  expect(requests.at(-1)?.filter.days).toBe(30);
  await click('请求明细');
  await click('下一页');
  expect(requests.at(-1)).toMatchObject({ page: 2, snapshot: page.snapshot });
  await click('详情');
  await click('返回列表');
  vi.useFakeTimers();
  const exportButton = [...document.querySelectorAll('button')].find(b => b.textContent === '导出本页脱敏 JSON');
  await act(async () => exportButton!.click());
  await vi.advanceTimersByTimeAsync(1000);
  vi.useRealTimers();
  expect(download).toHaveBeenCalledTimes(1);
  act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
  expect(document.querySelector('.cz-service-scrim')).toBeNull();
});

it('旧用量导入失败可重试，导完后刷新总用量，提示消失', async () => {
  vi.useFakeTimers();
  let adoption: object = { running: false, error: '服务端原因' };
  const posts: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return Response.json({ enabled: true, adoption });
    posts.push(url);
    if (posts.length === 1) return new Response(null, { status: 503 });
    adoption = { running: true };
    return Response.json({}, { status: 202 });
  }));
  await act(async () => root.render(<Surface />));
  await act(async () => {});
  expect(document.body.textContent).toContain('旧用量没有全部导入');
  expect(document.body.textContent).not.toContain('服务端原因');
  await click('重新导入');
  expect(document.body.textContent).toContain('重试失败');
  await click('重新导入');
  expect(document.body.textContent).toContain('正在导入旧用量');
  expect(posts).toEqual(['/api/usage-v2/migrate', '/api/usage-v2/migrate']);
  expect(api.ledgerSummary).toHaveBeenCalledTimes(1);
  adoption = { running: false, imported: { failed: 0 } };
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(document.body.textContent).not.toContain('旧用量');
  expect(api.ledgerSummary).toHaveBeenCalledTimes(2);
});

it('用量服务运行中出错时仍可查数据，不泄漏诊断', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ enabled: true, failure: 'private/path' })));
  await act(async () => root.render(<Surface />));
  await click('用量');
  expect(document.body.textContent).toContain('数据可能不完整');
  expect(document.body.textContent).toContain('没有可用账号');
  expect(document.body.textContent).not.toContain('初始化失败');
  expect(document.body.textContent).not.toContain('private/path');
});

it('用量账本打不开时保留入口并说明原因，不去查导入状态', async () => {
  const fetch = vi.fn(async () => Response.json({ enabled: true, failure: '初始化失败' }));
  vi.stubGlobal('fetch', fetch);
  await act(async () => root.render(<Surface account="current" />));
  await click('用量');
  expect(document.body.textContent).toContain('用量账本不可用，不影响对话');
  expect(document.body.textContent).not.toContain('旧用量');
});

it.each([0, 503, 404, 403])('开关失败 %i 仅网络错误与服务端错误三十秒后重试，离线清理', async status => {
  vi.useFakeTimers();
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
    if (!status) throw Error('offline');
    return new Response(null, { status });
  });
  vi.stubGlobal('fetch', fetch);
  function Probe({ ready }: { ready: boolean }) { useServiceTools(ready); return null; }
  await act(async () => root.render(<Probe ready />));
  await vi.advanceTimersByTimeAsync(29999);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  const count = status === 0 || status >= 500 ? 4 : 2;
  expect(fetch).toHaveBeenCalledTimes(count);
  await act(async () => root.render(<Probe ready={false} />));
  expect(fetch.mock.calls.every(([, init]) => init.signal?.aborted)).toBe(true);
  await vi.advanceTimersByTimeAsync(30000);
  expect(fetch).toHaveBeenCalledTimes(count);
});

it('仅开启用量且无账号时不发查询', async () => {
  const fetch = vi.fn(async (url: string) => Response.json({ enabled: url.includes('usage-v2') }));
  vi.stubGlobal('fetch', fetch);
  await act(async () => root.render(<Surface />));
  expect(cells()).not.toContain('health');
  await click('用量');
  expect(document.body.textContent).toContain('没有可用账号');
  expect(fetch.mock.calls.every(([url]) => url.endsWith('/status'))).toBe(true);
});

it('健康请求十秒超时后重试，告警级别中文化，刷新清除操作错误', async () => {
  vi.useFakeTimers();
  let hang = true;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (hang) return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(Error())));
    if (url.endsWith('/overview')) return Response.json({ health: { status: 'healthy', rows: [] }, rows: [], stats: {} });
    if (url.endsWith('/history')) return new Response(null, { status: 404 });
    if (JSON.parse(String(init.body)).action.op !== 'list') return new Response(null, { status: 503 });
    return Response.json({ rows: ['attention', 'warning', 'severe', 'urgent', 'future'].map(level => ({ id: level, at: 1, rule: 'disk', level })) });
  });
  await act(async () => root.render(<HealthPanel />));
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(host.textContent).toContain('健康数据加载失败');
  expect(host.textContent).toContain('告警加载失败');
  hang = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  for (const label of ['关注', '警告', '严重', '紧急', 'future']) expect(host.textContent).toContain(`磁盘空间 · ${label}`);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="确认告警 attention"]')!.click());
  expect(host.textContent).toContain('操作失败');
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(host.textContent).not.toContain('操作失败');
});

it('健康概览失败后轮询恢复，可确认和静音，隐藏、卸载停止', async () => {
  vi.useFakeTimers();
  let hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  const actions: object[] = [];
  let polls = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/overview')) {
      if (++polls === 1) return new Response(null, { status: 503 });
      return Response.json({ health: { status: 'healthy', rows: [] }, rows: [], stats: { dropped: 3 } });
    }
    if (url.endsWith('/history')) return Response.json({});
    const { action } = JSON.parse(String(init.body));
    actions.push(action);
    return Response.json({ rows: [{ id: 'D1', at: 1, rule: 'disk', level: 'warning' }] });
  }));
  await act(async () => root.render(<HealthPanel />));
  expect(host.textContent).toContain('健康数据加载失败');
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(host.textContent).toContain('服务状态 · 正常');
  expect(host.textContent).toContain('暂无指标样本');
  expect(host.textContent).toContain('丢弃 3');
  for (const label of ['确认告警 D1', '静音一小时 D1']) {
    await act(async () => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
  }
  expect(actions).toContainEqual({ op: 'list' });
  expect(actions).toContainEqual({ op: 'ack', id: 'D1' });
  expect(actions).toContainEqual({ op: 'mute', id: 'D1', period: 'hour' });
  const count = polls;
  hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(10000);
  expect(polls).toBe(count);
  hidden = false;
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(polls).toBe(count + 1);
  act(() => root.render(null));
  await vi.advanceTimersByTimeAsync(10000);
  expect(polls).toBe(count + 1);
});
