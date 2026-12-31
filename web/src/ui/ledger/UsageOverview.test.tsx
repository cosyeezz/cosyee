// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { LedgerSummary } from '@cosyee/shared';
import { api } from '../../core/api';
import { mockLedgerSummary } from '../../dev/ledger-summary-mock';
import { ALL_KEY, accountKey, backendKey, cacheHitRate, creditSplit, modelKey, resolveNode } from './overviewModel';
import { UsageOverview } from './UsageOverview';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = new Date(2026, 10, 27, 15, 0, 0).getTime();
let root: Root | null = null;
let host: HTMLElement | null = null;
function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
}
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
});
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const text = () => document.body.textContent ?? '';

describe('overviewModel', () => {
  const s = mockLedgerSummary('7d', NOW);

  it('全部节点按后端构成，合计与树一致', () => {
    const n = resolveNode(s, ALL_KEY, 'requests')!;
    expect(n.level).toBe('all');
    expect(n.parts.map((p) => p.key)).toEqual(s.tree.map((b) => b.backend));
    expect(n.parts.reduce((a, p) => a + p.value, 0)).toBe(s.totals.requests);
  });

  it('后端 / 账号 / 模型节点逐级解析，按天取 byNode', () => {
    const b = resolveNode(s, backendKey('codebuddy'), 'tokens')!;
    expect(b.parts.map((p) => p.nodeKey)).toContain(accountKey('codebuddy', 'cb-sky'));
    const a = resolveNode(s, accountKey('codebuddy', 'cb-sky'), 'requests')!;
    expect(a.title).toBe('Sky');
    expect(a.path).toBe('CodeBuddy');
    const daySum = s.daily.reduce((acc, d) => acc + a.dayTotals(d).reduce((x, t) => x + t.totals.requests, 0), 0);
    expect(daySum).toBe(a.totals.requests);
    const m = resolveNode(s, modelKey('codebuddy', 'cb-sky', 'deepseek-v4.1-flash'), 'requests')!;
    expect(m.level).toBe('model');
    expect(m.parts.every((p) => p.nodeKey === null)).toBe(true);
  });

  it('积分按口径拆开：CodeBuddy 积分与 Kiro credits 不相加', () => {
    const s2 = structuredClone(s);
    s2.tree.find((b) => b.backend === 'codebuddy')!.credits = 12.5;
    const kiro = s2.tree.find((b) => b.backend === 'kirocli')?.credits ?? 0;
    expect(creditSplit(s2, resolveNode(s2, ALL_KEY, 'requests')!)).toEqual({ codebuddy: 12.5, other: Math.round(kiro * 100) / 100 });
    expect(creditSplit(s2, resolveNode(s2, backendKey('codebuddy'), 'requests')!)).toEqual({ codebuddy: 12.5, other: 0 });
  });

  it('不存在的节点返回 null；缓存命中率口径', () => {
    expect(resolveNode(s, accountKey('codex', 'nope'), 'requests')).toBeNull();
    expect(cacheHitRate({ input: 10, create5m: 5, create1h: 5, read: 80, output: 1, reasoning: 0 })).toBe(0.8);
    expect(cacheHitRate({ input: 0, create5m: 0, create1h: 0, read: 0, output: 3, reasoning: 0 })).toBeNull();
  });
});

describe('UsageOverview', () => {
  it('渲染全部合计、树和范围切换', async () => {
    const spy = vi.spyOn(api, 'ledgerSummary').mockImplementation((r) => Promise.resolve(mockLedgerSummary(r, NOW)));
    mount(<UsageOverview inline onClose={() => {}} now={NOW} />);
    await flush();
    expect(spy).toHaveBeenCalledWith('7d');
    const s7 = mockLedgerSummary('7d', NOW);
    expect(document.querySelector('.cz-uov__title')?.textContent).toBe('全部');
    expect(text()).toContain(s7.totals.requests.toLocaleString('en-US'));
    expect(document.querySelectorAll('[role="treeitem"]').length).toBe(1 + s7.tree.length);

    const btn30 = [...document.querySelectorAll('.ui-seg__item')].find((b) => b.textContent === '30 天')!;
    click(btn30);
    await flush();
    expect(spy).toHaveBeenLastCalledWith('30d');
    expect(document.querySelectorAll('.cz-uov__col').length).toBe(30);
  });

  it('点后端展开账号，点构成行下钻到账号', async () => {
    vi.spyOn(api, 'ledgerSummary').mockImplementation((r) => Promise.resolve(mockLedgerSummary(r, NOW)));
    vi.spyOn(api, 'ledgerWindows').mockResolvedValue({ enabled: true, windows: [] });
    mount(<UsageOverview inline onClose={() => {}} now={NOW} />);
    await flush();
    const cb = [...document.querySelectorAll('[role="treeitem"]')].find((b) => b.textContent?.includes('CodeBuddy'))!;
    click(cb);
    expect(cb.getAttribute('aria-expanded')).toBe('true');
    expect(text()).toContain('Sky');
    const part = [...document.querySelectorAll('button.cz-uov__part')].find((b) => b.textContent?.includes('Sky'))!;
    click(part);
    await flush();
    expect(document.querySelector('.cz-uov__title')?.textContent).toBe('Sky');
    expect(api.ledgerWindows).toHaveBeenCalledWith({ backend: 'codebuddy', account: 'cb-sky' });
  });

  const range = (label: string) => click([...document.querySelectorAll('.ui-seg__item')].find((b) => b.textContent === label)!);
  const row = (label: string) => document.querySelector(`[role="treeitem"][title="${label}"]`)!;
  function expectSelection(title: string, count: string) {
    const selected = document.querySelectorAll('[role="treeitem"][aria-selected="true"]');
    expect(selected).toHaveLength(1);
    expect(selected[0]?.getAttribute('title')).toBe(title);
    expect(document.querySelector('.cz-uov__title')?.textContent).toBe(title);
    expect(document.querySelector('.cz-uov__stat-v')?.textContent).toBe(count);
  }

  it.each(['刷新', '重试'])('%s 的旧响应不能覆盖新账期', async (action) => {
    const week = mockLedgerSummary('7d', NOW);
    const today = mockLedgerSummary('1d', NOW);
    let finish!: () => void;
    const pending = new Promise<LedgerSummary>((resolve, reject) => {
      finish = () => action === '刷新' ? resolve(week) : reject(new Error('late error'));
    });
    const spy = vi.spyOn(api, 'ledgerSummary');
    if (action === '刷新') spy.mockResolvedValueOnce(week);
    else spy.mockRejectedValueOnce(new Error('failed'));
    spy.mockReturnValueOnce(pending).mockResolvedValue(today);
    mount(<UsageOverview inline onClose={() => {}} now={NOW} />);
    await flush();
    click(document.querySelector(action === '刷新' ? '[aria-label="刷新"]' : '[role="alert"] button')!);
    range('今天');
    await flush();
    expect(spy.mock.calls).toEqual([['7d'], ['7d'], ['1d']]);
    expectSelection('全部', today.totals.requests.toLocaleString('en-US'));
    finish();
    await flush();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expectSelection('全部', today.totals.requests.toLocaleString('en-US'));
    expect(document.querySelectorAll('.cz-uov__col')).toHaveLength(0);
  });

  it.each(['账号', '模型'])('手选%s：同级仍有请求或全空时保留零值，切回恢复', async (level) => {
    const week = mockLedgerSummary('7d', NOW);
    const today = mockLedgerSummary('1d', NOW);
    const accounts = today.tree.find((b) => b.backend === 'codebuddy')!.accounts;
    const i = accounts.findIndex((a) => a.account === 'cb-sky');
    if (level === '账号') accounts.splice(i, 1);
    else accounts[i]!.models.shift();
    vi.spyOn(api, 'ledgerSummary').mockImplementation(async (r) =>
      r === '7d' ? week : r === '1d' ? today : mockLedgerSummary(r, NOW, true));
    const windows = vi.spyOn(api, 'ledgerWindows').mockResolvedValue({ enabled: true, windows: [] });
    mount(<UsageOverview inline onClose={() => {}} now={NOW} />);
    await flush();
    click(row('CodeBuddy'));
    click(row('Sky'));
    await flush();
    if (level === '模型') click(document.querySelector('button.cz-uov__part')!);
    const title = document.querySelector('.cz-uov__title')!.textContent!;
    const requests = document.querySelector('.cz-uov__stat-v')!.textContent!;
    expect(requests).not.toBe('0');
    if (level === '模型') expect(title).not.toBe('Sky');
    for (const label of ['今天', '30 天']) {
      windows.mockClear();
      range(label);
      await flush();
      expectSelection(title, '0');
      expect(text()).toContain('这段时间没有请求');
      if (level === '账号') expect(windows).toHaveBeenCalledWith({ backend: 'codebuddy', account: 'cb-sky' });
      else expect(windows).not.toHaveBeenCalled();
    }
    range('7 天');
    await flush();
    expectSelection(title, requests);
  });

  it('预选账号：直接选中并展开', async () => {
    vi.spyOn(api, 'ledgerSummary').mockImplementation((r) => Promise.resolve(mockLedgerSummary(r, NOW)));
    vi.spyOn(api, 'ledgerWindows').mockResolvedValue({ enabled: true, windows: [] });
    mount(<UsageOverview inline onClose={() => {}} now={NOW} initial={{ backend: 'agy', account: 'c7383f', accountName: 'alex' }} />);
    await flush();
    const sel = document.querySelector('[role="treeitem"][aria-selected="true"]');
    expect(sel?.textContent).toContain('alex.chen@example.com');
    expect(text()).toContain('gemini');
  });

  it('空数据、停用与失败状态', async () => {
    const spy = vi.spyOn(api, 'ledgerSummary').mockResolvedValue(mockLedgerSummary('7d', NOW, true));
    mount(<UsageOverview inline onClose={() => {}} now={NOW} />);
    await flush();
    expect(text()).toContain('这段时间没有请求');
    act(() => root?.unmount());

    const disabled: LedgerSummary = { ...mockLedgerSummary('7d', NOW, true), enabled: false };
    spy.mockResolvedValue(disabled);
    mount(<UsageOverview inline onClose={() => {}} now={NOW} />);
    await flush();
    expect(text()).toContain('账本统计已停用');
    act(() => root?.unmount());

    spy.mockRejectedValue(new Error('HTTP 503'));
    mount(<UsageOverview inline onClose={() => {}} now={NOW} />);
    await flush();
    expect(text()).toContain('读取总用量失败');
    expect(text()).toContain('HTTP 503');
  });
});
