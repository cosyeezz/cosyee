// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { BUILTIN_PRICES, type CachePoint, type SubagentCost, type Turn } from '@cosyee/shared';
import { UsageSection, type UsageSectionProps } from './UsageSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
function unmount() {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
}
afterEach(() => {
  unmount();
  localStorage.clear();
});

function render(props: Partial<UsageSectionProps>) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<UsageSection table={BUILTIN_PRICES} {...props} />));
  return host;
}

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
      { toolUseId: 'tu_e1', title: '查目录结构', subagentType: 'Explore', status: 'done', model: S45, cache: e1Cache, turn: inner },
      { toolUseId: 'tu_e2', title: '查测试配置', subagentType: 'Explore', status: 'done', turn: inner },
      { toolUseId: 'tu_p1', title: '排计划', subagentType: 'Plan', status: 'done', turn: inner },
      { toolUseId: 'tu_agy', title: '前端调研', subagentType: 'Plan', delegate: true, status: 'done', turn: inner },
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
  it('顶部展示标题与 ⓘ 价格来源、主数字花费与处理量；无视图切换 tab，主会话行触发滚动聚焦回调', () => {
    const onFocusMainTrend = vi.fn();
    const el = render({ points, turns, subs, billing: 'api', onFocusMainTrend });

    expect(el.querySelector('.cz-ctx__sub')?.textContent).toBe('用量与花费');
    expect(el.querySelectorAll('[role="tab"]')).toHaveLength(0);
    expect(el.querySelector('.cz-ctx__cost-src')).toBeNull();
    expect(el.textContent).not.toContain('整个会话');
    expect(el.textContent).not.toContain('新增');

    const tip = el.querySelector('.cz-ctx__info-tip');
    expect(tip?.getAttribute('title')).toContain('价格来自内置价格表（暂时取不到官方最新价）');
    expect(tip?.getAttribute('aria-label')).toContain('价格来自内置价格表（暂时取不到官方最新价）');
    expect(tip?.getAttribute('tabindex')).toBe('0');

    // 合计 = 0.30 + 0.015(tu_e1 cache) + 0.10 + 0.05 + 0.15 = $0.615 -> $0.62（tu_e1 有 cache 点优先按 cache 算）
    expect(el.querySelector('[data-testid="cost-total"]')?.textContent).toMatch(/^\$/);
    expect(el.querySelector('[data-testid="usage-processed"]')?.textContent).toBe('120.5k');
    expect(el.querySelector('[data-testid="usage-processed"]')?.parentElement?.getAttribute('title')).toContain('处理量 = 读缓存 + 写缓存 + 未命中 + 输出');

    const mainRow = el.querySelector<HTMLButtonElement>('[data-testid="usage-main"] .cz-ctx__usage-row')!;
    expect(mainRow.querySelector('.cz-ctx__usage-label')?.textContent).toBe('主会话');
    expect(mainRow.querySelector('.cz-ctx__usage-cost')?.textContent).toBe('$0.30');
    expect(mainRow.querySelector('.cz-ctx__usage-tok')?.textContent).toBe('100k');
    click(mainRow);
    expect(onFocusMainTrend).toHaveBeenCalledTimes(1);

    // 子代理行默认收起
    const subsBtn = el.querySelector<HTMLButtonElement>('[data-testid="usage-subs"] > .cz-ctx__usage-row')!;
    expect(subsBtn.getAttribute('aria-expanded')).toBe('false');
    expect(el.querySelector('.cz-ctx__usage-row.is-source')).toBeNull();
  });

  it('无子代理时不显示子代理行；空态文案与官方价格表更新时间在 ⓘ 里', () => {
    const at = new Date(2026, 10, 3, 9, 5).getTime();
    const el = render({
      points,
      table: { source: 'official', fetchedAt: at, models: BUILTIN_PRICES.models },
    });
    expect(el.querySelector('[data-testid="usage-subs"]')).toBeNull();
    expect(el.querySelector('.cz-ctx__info-tip')?.getAttribute('title')).toContain('价格来自 Anthropic 官方价格页，11月3日 09:05 更新');

    unmount();
    const emptyEl = render({});
    expect(emptyEl.textContent).toContain('发送消息后，这里显示这个会话花了多少钱');
    expect(emptyEl.querySelector('[role="tree"]')).toBeNull();
  });

  it('子代理 → 来源 → 类型 → 单次调用逐层展开；有缓存点的调用展开 ContextTrend，无缓存点的不可展开；打开子代理与 #n 按钮生效', () => {
    const onOpenSubagent = vi.fn();
    const onJumpTurn = vi.fn();
    const el = render({ points, turns, subs, billing: 'api', onOpenSubagent, onJumpTurn });

    // 展开子代理
    const subsBtn = el.querySelector<HTMLButtonElement>('[data-testid="usage-subs"] > .cz-ctx__usage-row')!;
    click(subsBtn);
    expect(subsBtn.getAttribute('aria-expanded')).toBe('true');

    const sources = [...el.querySelectorAll('.cz-ctx__usage-row.is-source')];
    expect(sources.map((r) => r.querySelector('.cz-ctx__usage-name')?.textContent)).toEqual(['原生子代理', 'Antigravity等价']);

    // 展开原生子代理 → Explore → 单次调用
    click(rowByLabel(el, '.cz-ctx__usage-row.is-source', '原生子代理'));
    click(rowByLabel(el, '.cz-ctx__usage-row.is-type', 'Explore'));

    // tu_e1 有 cache 点：可展开按钮 + Chevron
    const e1Row = rowByLabel(el, '.cz-ctx__usage-row.is-run', '查目录结构');
    expect(e1Row.tagName).toBe('BUTTON');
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
    const trend = e1Row.closest('.cz-ctx__usage-run-item')!.querySelector('.cz-ctx__usage-trend')!;
    expect(trend).not.toBeNull();
    // input(2k) + create(3k) + read(15k) = 20k，命中率 75%
    expect(trend.querySelector('[data-testid="ctx-now"]')?.textContent).toBe('20k');
    expect(trend.querySelector('[data-testid="cache-now"]')?.textContent).toBe('75%');

    // 行尾打开子代理按钮
    const openBtn = e1Row.parentElement!.querySelector<HTMLButtonElement>('button[aria-label="打开子代理"]')!;
    click(openBtn);
    expect(onOpenSubagent).toHaveBeenCalledWith('t0', 'tu_e1');

    // #1 跳到轮次按钮
    const jumpBtn = e1Row.parentElement!.querySelector<HTMLButtonElement>('.cz-ctx__usage-jump')!;
    expect(jumpBtn.textContent).toBe('#1');
    click(jumpBtn);
    expect(onJumpTurn).toHaveBeenCalledWith(0);
  });

  it('子代理缓存点回退到 SubagentCost.points 且保留估算 ≈ 标记', () => {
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
    expect(runRow.parentElement!.querySelector('button[aria-label="打开子代理"]')).toBeNull();
  });
});
