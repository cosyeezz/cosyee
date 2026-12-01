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
const card = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('.cz-ctx__usage-sum')!;
const tab = (el: HTMLElement, text: string) => [...el.querySelectorAll('[role="tab"]')].find((t) => t.textContent === text);
const rowByLabel = (el: HTMLElement, selector: string, label: string) =>
  [...el.querySelectorAll<HTMLButtonElement>(selector)].find((r) => r.querySelector('.cz-ctx__usage-label')?.textContent === label)!;

const S45 = 'claude-sonnet-4-5-20250929';
const points: CachePoint[] = [
  { id: 'm1', turn: 0, input: 100_000, create: 0, read: 0, rate: 0, output: 0, model: S45 }, // $0.30
];
const inner = {} as Turn;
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
      { toolUseId: 'tu_e1', title: '查目录结构', subagentType: 'Explore', status: 'done', turn: inner },
      { toolUseId: 'tu_e2', title: '查测试配置', subagentType: 'Explore', status: 'done', turn: inner },
      { toolUseId: 'tu_p1', title: '排计划', subagentType: 'Plan', status: 'done', turn: inner },
      { toolUseId: 'tu_agy', title: '前端调研', subagentType: 'Plan', delegate: true, status: 'done', turn: inner },
    ],
  },
];
const rec = (agentId: string, toolUseId: string, agentType: string, source: SubagentCost['source'], input: number, output: number): SubagentCost => ({
  agentId, toolUseId, agentType, source, requests: 1,
  cost: { input, write: 0, read: 0, output }, uncached: input + output, unpriced: 0,
  models: [source === 'agy' ? 'gemini-4-neon' : S45],
});
const subs: SubagentCost[] = [
  rec('a1', 'tu_e1', 'Explore', 'native', 0.1, 0.1),
  rec('a2', 'tu_e2', 'Explore', 'native', 0.05, 0.05),
  rec('a4', 'tu_p1', 'Plan', 'native', 0.02, 0.03),
  rec('a3', 'tu_agy', 'Plan', 'agy', 0.12, 0.03),
];

describe('UsageSection', () => {
  it('默认收起；点整体卡片展开主会话 / 子代理与有花费的来源；混合计费标等价与提示', () => {
    const el = render({ points, turns, subs, billing: 'api' });
    // 合计 = 0.30 + 0.20 + 0.10 + 0.05 + 0.15 = $0.80
    expect(el.querySelector('[data-testid="cost-total"]')?.textContent).toBe('$0.80');
    expect(el.querySelector('.cz-ctx__cache-sub')?.textContent).toBe('整个会话');
    expect(el.querySelector('.cz-ctx__sub')?.textContent).toBe('用量与花费');
    expect(el.textContent).not.toContain('订阅账号部分按等价 API 价格计');
    expect(el.querySelector('.cz-ctx__info-tip')?.getAttribute('title')).toContain('订阅账号部分按等价 API 价格计');
    expect(card(el).getAttribute('aria-expanded')).toBe('false');
    expect(el.querySelector('[role="tree"]')).toBeNull();
    // 四项明细带金额（取代旧「按类别」）
    expect(card(el).querySelector('[data-part="input"]')?.textContent).toBe('未命中100k · $0.59');

    click(card(el));
    expect(card(el).getAttribute('aria-expanded')).toBe('true');
    expect(card(el).getAttribute('aria-controls')).toBeTruthy();
    expect(el.querySelector('[data-testid="usage-main"] .cz-ctx__usage-cost')?.textContent).toBe('$0.30');
    expect(el.querySelector('[data-testid="usage-subs"] .cz-ctx__usage-cost')?.textContent).toBe('$0.50');
    const sources = [...el.querySelectorAll('.cz-ctx__usage-row.is-source')];
    expect(sources.map((r) => r.querySelector('.cz-ctx__usage-name')?.textContent)).toEqual(['原生子代理×3', 'Antigravity等价×1']);
    expect(sources.map((r) => r.parentElement!.getAttribute('aria-level'))).toEqual(['2', '2']);
  });

  it('来源 → 类型 → 调用三层展开；点调用打开子代理，点 # 跳到轮次', () => {
    const onOpenSubagent = vi.fn();
    const onJumpTurn = vi.fn();
    const el = render({ points, turns, subs, onOpenSubagent, onJumpTurn });
    click(card(el));
    expect(el.querySelector('.cz-ctx__usage-row.is-type')).toBeNull();

    const native = rowByLabel(el, '.cz-ctx__usage-row.is-source', '原生子代理');
    click(native);
    expect(native.getAttribute('aria-expanded')).toBe('true');
    const explore = rowByLabel(el, '.cz-ctx__usage-row.is-type', 'Explore');
    expect(explore.textContent).toContain('×2');
    expect(explore.textContent).toContain('$0.30');
    expect(el.querySelector('.cz-ctx__usage-run')).toBeNull();

    click(explore);
    const runs = [...el.querySelectorAll<HTMLButtonElement>('.cz-ctx__usage-run')];
    expect(runs.map((r) => r.querySelector('.cz-ctx__usage-run-title')?.textContent)).toEqual(['查目录结构', '查测试配置']);
    expect(runs[0]!.closest('[role="treeitem"]')!.getAttribute('aria-level')).toBe('4');
    expect(runs[0]!.querySelector('.cz-ctx__usage-run-val')?.textContent).toBe('$0.20');
    click(runs[0]);
    expect(onOpenSubagent).toHaveBeenCalledWith('t0', 'tu_e1');
    const jump = el.querySelector('.cz-ctx__usage-jump')!;
    expect(jump.textContent).toBe('#1');
    click(jump);
    expect(onJumpTurn).toHaveBeenCalledWith(0);

    // 单类型来源直接列出调用，并带上类型名
    click(rowByLabel(el, '.cz-ctx__usage-row.is-source', 'Antigravity'));
    const agy = [...el.querySelectorAll('.cz-ctx__usage-run')].find((r) => r.textContent!.includes('前端调研'))!;
    expect(agy.querySelector('.cz-ctx__usage-run-sub')?.textContent).toContain('Plan');
    expect(agy.closest('[role="treeitem"]')!.getAttribute('aria-level')).toBe('3');
  });

  it('token 口径：主会话 / 子代理 / 合计带「≈」，模型视图列出各模型与金额', () => {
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
    const onOpenSubagent = vi.fn();
    const onJumpTurn = vi.fn();
    const el = render({ points: tokPoints, turns: tokTurns, subs: tokSubs, onOpenSubagent, onJumpTurn });
    expect(el.querySelector('[data-testid="usage-processed"]')?.textContent).toBe('≈15.9k');
    expect(el.textContent).not.toContain('带「≈」的数值包含按本轮合计估算的请求');
    expect(el.querySelector('[data-testid="usage-processed"]')?.parentElement?.getAttribute('title')).toContain('带 ≈ 的数值包含按本轮合计估算的请求');
    expect(el.querySelector('.cz-ctx__usage-sum-added')?.getAttribute('title')).toContain('带 ≈ 的数值包含按本轮合计估算的请求');
    click(card(el));
    expect(el.querySelector('[data-testid="usage-main"]')?.textContent).toContain('10.5k');
    expect(el.querySelector('[data-testid="usage-subs"]')?.textContent).toContain('≈5.4k');
    click(el.querySelector('.cz-ctx__usage-row.is-source'));
    click(el.querySelector('.cz-ctx__usage-run'));
    expect(onOpenSubagent).toHaveBeenCalledWith('t0', 'tu-1');
    click(el.querySelector('.cz-ctx__usage-jump'));
    expect(onJumpTurn).toHaveBeenCalledWith(0);

    const tabs = [...el.querySelectorAll('[role="tab"]')];
    expect(tabs.map((t) => t.textContent)).toEqual(['层级', '模型']);
    const before = card(el);
    click(tabs[1]);
    expect(el.querySelector('[role="tree"]')).toBeNull();
    expect(card(el)).toBe(before);
    const rows = el.querySelectorAll('[data-testid="tok-model-row"]');
    expect(rows).toHaveLength(2);
    expect(el.textContent).toContain('Sonnet 4.5');
    // 只有能定价的模型行显示金额
    const costs = [...rows].map((r) => r.querySelector('.cz-ctx__usage-model-cost')?.textContent);
    expect(costs.filter(Boolean).length).toBeGreaterThan(0);
    for (const c of costs) if (c !== undefined) expect(c).toMatch(/\$/);
  });

  it('价格表里没有的模型行不显示金额；模型视图里点整体卡片回到层级并展开', () => {
    const el = render({
      points: [...points, { id: 'x', turn: 0, input: 10, create: 0, read: 0, rate: 0, output: 0, model: 'glm-4.6' }],
    });
    click(tab(el, '模型'));
    const rows = [...el.querySelectorAll('[data-testid="tok-model-row"]')];
    expect(rows.map((r) => r.querySelector('.cz-ctx__usage-model-cost')?.textContent ?? null)).toEqual(['$0.30', null]);
    expect(card(el).getAttribute('aria-expanded')).toBe('false');
    click(card(el));
    expect(tab(el, '层级')!.getAttribute('aria-selected')).toBe('true');
    expect(el.querySelector('[role="tree"]')).not.toBeNull();
    // 没有子代理时不显示子代理行
    expect(el.querySelector('[data-testid="usage-subs"]')).toBeNull();
  });

  it('展开状态与视图存进 localStorage；来源节点的展开状态不保存', () => {
    let el = render({ points, turns, subs });
    click(card(el));
    click(el.querySelector('.cz-ctx__usage-row.is-source'));
    expect(JSON.parse(localStorage.getItem('cz-ctx-usage')!)).toEqual({ open: true, view: 'tree' });
    unmount();

    el = render({ points, turns, subs });
    expect(card(el).getAttribute('aria-expanded')).toBe('true');
    expect(el.querySelector('.cz-ctx__usage-row.is-source')!.getAttribute('aria-expanded')).toBe('false');
    click(tab(el, '模型'));
    unmount();

    el = render({ points, turns, subs });
    expect(tab(el, '模型')!.getAttribute('aria-selected')).toBe('true');
    expect(el.querySelector('[data-testid="tok-models"]')).not.toBeNull();
  });

  it('localStorage 内容损坏时按默认状态显示', () => {
    localStorage.setItem('cz-ctx-usage', '{oops');
    const el = render({ points });
    expect(card(el).getAttribute('aria-expanded')).toBe('false');
    expect(tab(el, '层级')!.getAttribute('aria-selected')).toBe('true');
  });
});
