// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { BUILTIN_PRICES, type CachePoint, type SubagentCost, type Turn } from '@cosyee/shared';
import { UsageSection, type UsageSectionProps } from './UsageSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
function render(props: Partial<UsageSectionProps>) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<UsageSection table={BUILTIN_PRICES} {...props} />));
  return host;
}
function rerender(props: Partial<UsageSectionProps>) {
  act(() => root!.render(<UsageSection table={BUILTIN_PRICES} {...props} />));
}
function unmount() {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
}
afterEach(() => {
  unmount();
  localStorage.clear();
});

const click = (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  act(() => { (el as HTMLElement).click(); });
};
const rowByLabel = (el: HTMLElement, selector: string, label: string) =>
  [...el.querySelectorAll<HTMLElement>(selector)].find((r) => r.querySelector('.cz-ctx__usage-label')?.textContent === label)!;

const S45 = 'claude-sonnet-4-5-20250929';
const points: CachePoint[] = [
  { id: 'm1', turn: 0, input: 100_000, create: 0, read: 0, rate: 0, output: 0, model: S45 }, // $0.30
];
const inner = {} as Turn;
const e1Cache: CachePoint[] = [
  { id: 's1', turn: 0, input: 2_000, create: 3_000, read: 15_000, rate: 75, output: 500, model: S45 },
];
const LONG_TITLE = '排查后端接口超时与缓存命中率骤降的根本原因并整理完整修复方案';
const subagentAccounts = [{ backend: 'agy', group: 'agy', id: 'a', label: 'A', subscription: true }] as const;
const turns: Turn[] = [
  {
    id: 't0',
    userText: '帮我查代码',
    attachments: [],
    status: 'done',
    statusText: '',
    steps: [],
    answer: '',
    startedAt: 0,
    subagents: [
      { toolUseId: 'tu_e1', title: LONG_TITLE, subagentType: 'Explore', status: 'done', model: S45, cache: e1Cache, turn: inner },
      { toolUseId: 'tu_e2', title: '查测试配置', subagentType: 'Explore', status: 'done', turn: inner },
      { toolUseId: 'tu_p1', title: '排计划', subagentType: 'Plan', status: 'done', turn: inner },
      { toolUseId: 'tu_agy', title: '前端调研', subagentType: 'Plan', delegate: true, route: { backend: 'agy', accountId: 'a' }, status: 'done', turn: inner },
    ],
  },
];
const rec = (agentId: string, toolUseId: string, agentType: string, source: SubagentCost['source'], input: number, output: number, extra?: Partial<SubagentCost>): SubagentCost => ({
  agentId, toolUseId, agentType, source, requests: 1,
  cost: { input, write: 0, read: 0, output }, uncached: input + output, unpriced: 0,
  models: [source === 'agy' ? 'gemini-4-neon' : S45],
  ...extra,
});
const subs: SubagentCost[] = [
  rec('a1', 'tu_e1', 'Explore', 'native', 0.1, 0.1),
  rec('a2', 'tu_e2', 'Explore', 'native', 0.05, 0.05),
  rec('a4', 'tu_p1', 'Plan', 'native', 0.02, 0.03),
  rec('a3', 'tu_agy', 'Plan', 'agy', 0.12, 0.03),
];

describe('UsageSection', () => {
  it('顶部展示标题与 ⓘ 价格来源、主数字花费与处理量；根层级展示面包屑、堆叠条与主会话/子代理行，主会话触发聚焦回调', () => {
    const onFocusMainTrend = vi.fn();
    const el = render({ points, turns, subs, billing: 'api', onFocusMainTrend });

    expect(el.querySelector('.cz-ctx__sub')?.textContent).toBe('用量与花费');
    expect(el.querySelectorAll('[role="tab"]')).toHaveLength(0);
    expect(el.querySelector('.cz-ctx__cost-src')).toBeNull();
    expect(el.querySelector('[role="tree"]')).toBeNull();

    const tip = el.querySelector('.cz-ctx__info-tip');
    expect(tip?.getAttribute('title')).toContain('价格来自内置价格表（暂时取不到官方最新价）');
    expect(tip?.getAttribute('aria-label')).toContain('价格来自内置价格表（暂时取不到官方最新价）');
    expect(tip?.getAttribute('tabindex')).toBe('0');

    expect(el.querySelector('[data-testid="cost-total"]')?.textContent).toMatch(/^\$/);
    expect(el.querySelector('[data-testid="usage-processed"]')?.textContent).toBe('120.5k');
    expect(el.querySelector('[data-testid="usage-processed"]')?.parentElement?.getAttribute('title')).toContain('处理量 = 读缓存 + 写缓存 + 未命中 + 输出');

    // 面包屑：nav 且根层级只显示当前「全部」
    const nav = el.querySelector('nav.cz-ctx__usage-crumb')!;
    expect(nav).not.toBeNull();
    expect(nav.querySelectorAll('button')).toHaveLength(0);
    expect(nav.querySelector('.cz-ctx__usage-crumb-cur')?.textContent).toBe('全部');

    // 堆叠占比条：主会话 + 子代理两段按钮
    const segs = [...el.querySelectorAll<HTMLButtonElement>('.cz-ctx__usage-seg')];
    expect(segs).toHaveLength(2);
    expect(segs[0]?.getAttribute('aria-label')).toContain('主会话');
    expect(segs[0]?.getAttribute('aria-label')).toContain('$0.30');
    expect(segs[0]?.getAttribute('aria-label')).toContain('%');
    expect(segs[1]?.getAttribute('aria-label')).toContain('子代理');

    // 主会话行：无箭头，点击回调 onFocusMainTrend
    const mainItem = el.querySelector<HTMLLIElement>('[data-testid="usage-main"]')!;
    const mainRow = mainItem.querySelector<HTMLButtonElement>('.cz-ctx__usage-row')!;
    expect(mainRow.querySelector('.cz-ctx__usage-label')?.textContent).toBe('主会话');
    expect(mainRow.querySelector('.cz-ctx__usage-cost')?.textContent).toBe('$0.30');
    expect(mainRow.querySelector('.cz-ctx__usage-share')?.textContent).toMatch(/%$/);
    expect(mainRow.querySelector('.cz-ctx__usage-tok')?.textContent).toBe('100k');
    expect(mainRow.querySelector('.cz-ctx__usage-arrow')).toBeNull();
    click(mainRow);
    expect(onFocusMainTrend).toHaveBeenCalledTimes(1);

    // 点击主会话占比条段同样触发回调
    click(segs[0]);
    expect(onFocusMainTrend).toHaveBeenCalledTimes(2);

    // 子代理行：带下钻箭头，未下钻时不显示来源行
    const subsRow = el.querySelector<HTMLButtonElement>('[data-testid="usage-subs"] > .cz-ctx__usage-row')!;
    expect(subsRow.querySelector('.cz-ctx__usage-arrow')).not.toBeNull();
    expect(el.querySelector('.cz-ctx__usage-row.is-source')).toBeNull();

    // 悬停占比条段高亮对应图例行，反之亦然
    act(() => {
      segs[1]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(el.querySelector('[data-testid="usage-subs"]')?.classList.contains('is-hot')).toBe(true);
    expect(segs[1]!.classList.contains('is-hot')).toBe(true);
    act(() => {
      segs[1]!.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    expect(el.querySelector('[data-testid="usage-subs"]')?.classList.contains('is-hot')).toBe(false);
  });

  it('无子代理时不显示子代理行；空态文案与官方价格表更新时间在 ⓘ 里', () => {
    const at = new Date(2026, 10, 3, 9, 5).getTime();
    const el = render({
      points,
      table: { source: 'official', fetchedAt: at, models: BUILTIN_PRICES.models },
    });
    expect(el.querySelector('[data-testid="usage-subs"]')).toBeNull();
    expect(el.querySelectorAll('.cz-ctx__usage-seg')).toHaveLength(1);
    expect(el.querySelector('.cz-ctx__info-tip')?.getAttribute('title')).toContain('价格来自 Anthropic 官方价格页，11月3日 09:05 更新');

    unmount();
    const emptyEl = render({});
    expect(emptyEl.textContent).toContain('发送消息后，这里显示这个会话花了多少钱');
    expect(emptyEl.querySelector('[data-testid="usage-drill"]')).toBeNull();
  });

  it('历史委派没有实际账号时，即使有订阅账号可选也不标等价', () => {
    const el = render({ points, subs, subagentAccounts, billing: 'api' });
    click(el.querySelector('[data-testid="usage-subs"] > .cz-ctx__usage-row'));
    expect(rowByLabel(el, '.cz-ctx__usage-row.is-source', 'Antigravity').querySelector('.cz-ctx__usage-name')?.textContent).toBe('Antigravity');
  });

  it('下钻到单次调用、面包屑返回、叶子展开 ContextTrend、长标题完整渲染无截断、无点调用不可展开、#n 与打开按钮生效', () => {
    const onOpenSubagent = vi.fn();
    const onJumpTurn = vi.fn();
    const el = render({ points, turns, subs, subagentAccounts, billing: 'api', onOpenSubagent, onJumpTurn });

    // 下钻：全部 → 子代理
    click(el.querySelector('[data-testid="usage-subs"] > .cz-ctx__usage-row'));
    const crumbs1 = el.querySelector('nav.cz-ctx__usage-crumb')!;
    expect([...crumbs1.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['全部']);
    expect(crumbs1.querySelector('.cz-ctx__usage-crumb-cur')?.textContent).toBe('子代理');

    const sources = [...el.querySelectorAll('.cz-ctx__usage-row.is-source')];
    expect(sources.map((r) => r.querySelector('.cz-ctx__usage-name')?.textContent)).toEqual(['子代理', 'Antigravity等价']);

    // 下钻：子代理 → 子代理 → Explore
    click(rowByLabel(el, '.cz-ctx__usage-row.is-source', '子代理'));
    expect([...el.querySelectorAll('nav.cz-ctx__usage-crumb button')].map((b) => b.textContent)).toEqual(['全部', '子代理']);
    expect(el.querySelector('.cz-ctx__usage-crumb-cur')?.textContent).toBe('子代理');

    click(rowByLabel(el, '.cz-ctx__usage-row.is-type', 'Explore'));
    expect([...el.querySelectorAll('nav.cz-ctx__usage-crumb button')].map((b) => b.textContent)).toEqual(['全部', '子代理', '子代理']);
    expect(el.querySelector('.cz-ctx__usage-crumb-cur')?.textContent).toBe('Explore');

    // tu_e1 有 cache 点：完整渲染长标题、可展开按钮 + Chevron
    const e1Row = rowByLabel(el, '.cz-ctx__usage-row.is-run', LONG_TITLE);
    expect(e1Row.tagName).toBe('BUTTON');
    expect(e1Row.querySelector('.cz-ctx__usage-label')?.textContent).toBe(LONG_TITLE);
    expect(e1Row.getAttribute('aria-expanded')).toBe('false');
    expect(e1Row.querySelector('.cz-ctx__chev')).not.toBeNull();

    // tu_e2 没有 cache/points：不可展开 div，无 Chevron
    const e2Row = rowByLabel(el, '.cz-ctx__usage-row.is-run', '查测试配置');
    expect(e2Row.tagName).toBe('DIV');
    expect(e2Row.getAttribute('aria-expanded')).toBeNull();
    expect(e2Row.querySelector('.cz-ctx__chev')).toBeNull();

    // 点击 tu_e1 展开内联 ContextTrend
    click(e1Row);
    expect(e1Row.getAttribute('aria-expanded')).toBe('true');
    const e1Item = e1Row.closest('.cz-ctx__usage-item')!;
    const trend = e1Item.querySelector('.cz-ctx__usage-trend')!;
    expect(trend).not.toBeNull();
    expect(trend.querySelector('[data-testid="ctx-now"]')?.textContent).toBe('20k');
    expect(trend.querySelector('[data-testid="cache-now"]')?.textContent).toBe('75%');

    // 第二行的打开子代理与 #1 按钮
    const openBtn = e1Item.querySelector<HTMLButtonElement>('button[aria-label="打开子代理"]')!;
    click(openBtn);
    expect(onOpenSubagent).toHaveBeenCalledWith('t0', 'tu_e1');

    const jumpBtn = e1Item.querySelector<HTMLButtonElement>('.cz-ctx__usage-jump')!;
    expect(jumpBtn.textContent).toBe('#1');
    click(jumpBtn);
    expect(onJumpTurn).toHaveBeenCalledWith(0);

    // 面包屑跳回「子代理」
    const backSubs = [...el.querySelectorAll<HTMLButtonElement>('nav.cz-ctx__usage-crumb button')].find((b) => b.textContent === '子代理')!;
    click(backSubs);
    expect(el.querySelector('.cz-ctx__usage-crumb-cur')?.textContent).toBe('子代理');
    expect(el.querySelectorAll('.cz-ctx__usage-row.is-source')).toHaveLength(2);

    // Antigravity 只有单个类型（Plan），下钻直接跳过类型层进入单次调用
    click(rowByLabel(el, '.cz-ctx__usage-row.is-source', 'Antigravity'));
    expect(el.querySelector('.cz-ctx__usage-crumb-cur')?.textContent).toBe('Antigravity');
    expect(rowByLabel(el, '.cz-ctx__usage-row.is-run', '前端调研')).toBeTruthy();

    // 面包屑跳回「全部」
    click(el.querySelector('nav.cz-ctx__usage-crumb button'));
    expect(el.querySelector('.cz-ctx__usage-crumb-cur')?.textContent).toBe('全部');
    expect(el.querySelector('[data-testid="usage-main"]')).not.toBeNull();
  });

  it('节点消失（如切换会话）时下钻状态自动重置回根层级', () => {
    const el = render({ points, turns, subs, billing: 'api' });
    click(el.querySelector('[data-testid="usage-subs"] > .cz-ctx__usage-row'));
    click(rowByLabel(el, '.cz-ctx__usage-row.is-source', '子代理'));
    expect(el.querySelector('.cz-ctx__usage-crumb-cur')?.textContent).toBe('子代理');

    // 切换到没有子代理的新会话
    rerender({ points, turns: [], subs: [], billing: 'api' });
    expect(el.querySelector('.cz-ctx__usage-crumb-cur')?.textContent).toBe('全部');
    expect(el.querySelector('[data-testid="usage-main"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="usage-subs"]')).toBeNull();
  });

  it('子代理花费全为 0 时占比条回退按 token 比例分配，并保留估算 ≈ 标记与 SubagentCost.points 回退', () => {
    const tokPoints: CachePoint[] = [
      { id: 'm0', turn: 0, input: 1000, create: 4000, read: 5000, rate: 50, output: 500, model: S45 },
    ];
    const tokTurns: Turn[] = [
      {
        ...turns[0]!,
        subagents: [
          {
            toolUseId: 'tu-1', title: '查一下接口', subagentType: 'Explore', delegate: true,
            route: { backend: 'agy', accountId: 'a1', model: 'gemini-4-neon' },
            model: 'gemini-4-neon', status: 'done', turn: inner,
          },
        ],
      },
    ];
    const tokSubs: SubagentCost[] = [
      {
        agentId: 'ag-1', toolUseId: 'tu-1', agentType: 'Explore', source: 'agy', requests: 1,
        cost: { input: 0, write: 0, read: 0, output: 0 }, uncached: 0, unpriced: 0, models: ['gemini-4-neon'],
        points: [{ id: 's0', turn: 0, input: 2000, create: 0, read: 3000, rate: 60, output: 400, model: 'gemini-4-neon', estimated: true }],
      },
    ];
    const el = render({ points: tokPoints, turns: tokTurns, subs: tokSubs });
    expect(el.querySelector('[data-testid="usage-processed"]')?.textContent).toBe('≈15.9k');
    expect(el.querySelector('[data-testid="usage-processed"]')?.parentElement?.getAttribute('title')).toContain('带 ≈ 的数值包含按本轮合计估算的请求');

    click(el.querySelector('[data-testid="usage-subs"] > .cz-ctx__usage-row'));
    // 子代理层 cost 全为 0，应回退按 tokens 渲染占比条（100%）
    const segs = el.querySelectorAll('.cz-ctx__usage-seg');
    expect(segs).toHaveLength(1);
    expect(segs[0]?.getAttribute('aria-label')).toContain('100%');

    click(el.querySelector('.cz-ctx__usage-row.is-source'));
    const runRow = rowByLabel(el, '.cz-ctx__usage-row.is-run', '查一下接口');
    expect(runRow.tagName).toBe('BUTTON');
    click(runRow);
    const trend = el.querySelector('.cz-ctx__usage-trend')!;
    expect(trend.querySelector('[data-testid="ctx-now"]')?.textContent).toBe('5k');
    expect(trend.querySelector('[data-testid="cache-now"]')?.textContent).toBe('60%');
  });

  it('无 toolUseId 的匿名子代理调用不可展开，也不显示打开子代理按钮', () => {
    const anonSubs: SubagentCost[] = [
      {
        agentId: 'anon-1', toolUseId: null, agentType: 'Explore', source: 'native', requests: 1,
        cost: { input: 0.05, write: 0, read: 0, output: 0.05 }, uncached: 0.1, unpriced: 0, models: [S45],
      },
    ];
    const el = render({ points, subs: anonSubs, onOpenSubagent: vi.fn() });
    click(el.querySelector('[data-testid="usage-subs"] > .cz-ctx__usage-row'));
    click(el.querySelector('.cz-ctx__usage-row.is-source'));
    const runRow = el.querySelector<HTMLElement>('.cz-ctx__usage-row.is-run')!;
    expect(runRow.tagName).toBe('DIV');
    expect(runRow.querySelector('.cz-ctx__chev')).toBeNull();
    expect(runRow.closest('.cz-ctx__usage-item')!.querySelector('button[aria-label="打开子代理"]')).toBeNull();
  });
});
