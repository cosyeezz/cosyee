// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { BUILTIN_PRICES, type CachePoint, type ContextUsage, type Turn } from '@cosyee/shared';
import { ContextPanel, parseCompactWindow, parseIdleCompactTokens } from './ContextPanel';
import { mockContextUsage } from '../../mock/shell';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
function render(el: ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
  return host;
}
function mount(loading: boolean) {
  return render(<ContextPanel usage={null} loading={loading} onRefresh={() => undefined} onCompact={() => undefined} />);
}
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

const click = (el: Element | null | undefined) => {
  if (!el) throw new Error('元素不存在');
  act(() => (el as HTMLElement).click());
};
/** 按标题找到折叠按钮并展开 */
function openFold(el: HTMLElement, title: string) {
  const btn = [...el.querySelectorAll('.cz-ctx__fold')].find((b) => b.querySelector('.cz-ctx__fold-title')?.textContent === title);
  click(btn);
}

describe('ContextPanel 空态', () => {
  it('还没有用量数据时面板照常显示：读取中显示加载提示', () => {
    const el = mount(true);
    expect(el.querySelector('.cz-ctx__title')).toBeNull();
    expect(el.textContent).toContain('正在读取上下文…');
  });

  it('没有数据且不在读取时显示空态与刷新按钮', () => {
    const el = mount(false);
    expect(el.textContent).toContain('暂无上下文数据');
    expect(el.querySelector('button')?.disabled).toBe(false);
  });
});

describe('ContextPanel Skills', () => {
  const mount2 = (extra: Partial<React.ComponentProps<typeof ContextPanel>> = {}) =>
    render(<ContextPanel usage={mockContextUsage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} {...extra} />);
  const rowOf = (el: HTMLElement, name: string) =>
    [...el.querySelectorAll('.cz-ctx__skill')].find((r) => r.querySelector('.cz-ctx__row-label')?.textContent === name)!;

  it.each([
    ['on', null, '上下文占用未知'],
    ['on', 0, '占 0 token'],
    ['off', null, '上下文占用未知'],
    ['user-invocable-only', null, '上下文占用未知'],
  ] as const)('技能 %s 的 token 为 %s 时显示 %s', (mode, tokens, expected) => {
    vi.useFakeTimers();
    try {
      const skills = [{ ...mockContextUsage.skills[0]!, mode, tokens }];
      const el = mount2({ usage: { ...mockContextUsage, skills }, onJumpSkill: vi.fn() });
      openFold(el, 'Skills');
      act(() => el.querySelector<HTMLButtonElement>('.cz-ctx__skill')!.focus());
      act(() => { vi.advanceTimersByTime(400); });
      expect(document.querySelector('.cz-ctx__tip-tok')?.textContent).toBe(expected);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Skills 按本范围策略展示四态，原生开关与已观测 Token 分开统计', () => {
    vi.useFakeTimers();
    try {
      const skills: ContextUsage['skills'] = [
        { name: 'keep', mode: 'on', skillPolicy: { global: 'on', mode: 'resident' }, tokens: null, source: null },
        { name: 'cosyee:offices', mode: 'user-invocable-only', skillPolicy: { global: 'on', mode: 'deferred' }, tokens: null, source: null },
        { name: 'ask', mode: 'user-invocable-only', skillPolicy: { global: 'on', mode: 'manual' }, tokens: 7, source: null },
        { name: 'stop', mode: 'on', skillPolicy: { global: 'off', mode: 'disabled', override: 'resident' }, tokens: 13, source: null },
        { name: 'native', mode: 'on', tokens: null, source: null },
      ];
      const el = mount2({ usage: { ...mockContextUsage, skills }, onJumpSkill: vi.fn() });
      expect(el.textContent).toContain('1 常驻 · 1 按需 · 1 仅手动 · 1 禁用 · 1 开');
      openFold(el, 'Skills');
      const hero = el.querySelector('.cz-ctx__shero')!;
      expect(hero.textContent).toContain('5个 Skill · 1 个常驻');
      expect(hero.textContent).toContain('已观测 20');
      expect(hero.textContent).toContain('3 项未知');
      expect(hero.outerHTML).not.toMatch(/模型可见|模型能看到|每次请求/);
      expect(hero.querySelector('.cz-ctx__smeter')?.getAttribute('aria-label')).toBe('常驻 1 个，按需 1 个，仅手动 1 个，禁用 1 个，开 1 个');
      for (const [name, label, evidence] of [
        ['keep', '常驻', '上下文占用未知'], ['offices', '按需', '上下文占用未知'],
        ['ask', '仅手动', '已观测 7 token'], ['stop', '禁用', '已观测 13 token'], ['native', '开', '上下文占用未知'],
      ] as const) {
        const chip = rowOf(el, name) as HTMLButtonElement;
        expect(chip.getAttribute('aria-label')).toContain(`当前「${label}」`);
        if (name === 'offices') expect(chip.classList.contains('is-manual')).toBe(false);
        if (name === 'stop') expect(chip.classList.contains('is-off')).toBe(true);
        act(() => chip.focus());
        act(() => { vi.advanceTimersByTime(400); });
        expect(document.querySelector('.cz-ctx__tip-mode')?.textContent).toBe(label);
        expect(document.querySelector('.cz-ctx__tip-tok')?.textContent).toBe(evidence);
        expect(document.querySelector('.cz-ctx__tip-why')?.textContent ?? '').not.toContain('不占上下文');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('Skills 在 MCP 上方；按来源分组（组内 开→手动→关）；点芯片与标题栏魔棒回调 onJumpSkill', () => {
    const onJumpSkill = vi.fn();
    const el = mount2({ onJumpSkill });
    const titles = [...el.querySelectorAll('.cz-ctx__fold-title')].map((t) => t.textContent);
    expect(titles.indexOf('Skills')).toBeLessThan(titles.indexOf('MCP'));
    expect(el.textContent).toContain('4 开 · 2 手动');
    expect(el.textContent).not.toContain('1 关');

    // Fold 标题栏右侧魔棒按钮：点击跳到自我优化 Skills 页（不带具体名字）
    const jumpBtn = el.querySelector<HTMLButtonElement>('button[aria-label="在自我优化中管理 Skills"]')!;
    expect(jumpBtn).not.toBeNull();
    click(jumpBtn);
    expect(onJumpSkill).toHaveBeenLastCalledWith();

    openFold(el, 'Skills');
    expect(el.querySelectorAll('.cz-ctx__skill').length).toBe(7);
    expect(el.querySelector('.cz-ctx__batch-btn')).toBeNull();
    const xlsx = rowOf(el, 'xlsx') as HTMLButtonElement;
    expect(xlsx.classList.contains('is-off')).toBe(true);
    expect(xlsx.closest('[data-skill-group]')?.getAttribute('data-skill-group')).toBe('plugin:anthropic-skills');
    // 头部大数字 + 三态占比条；展开后折叠头不再重复摘要
    expect(el.querySelector('.cz-ctx__shero .cz-ctx__thero-num')?.textContent).toBe('7');
    expect(el.querySelectorAll('.cz-ctx__smeter .cz-ctx__tmeter-seg').length).toBe(3);
    expect(el.textContent).not.toContain('4 开 · 2 手动');

    // 点芯片回调 onJumpSkill(完整名)
    click(xlsx);
    expect(onJumpSkill).toHaveBeenLastCalledWith('anthropic-skills:xlsx');
  });

  it('不传 onJumpSkill / onOpenSkill 时芯片禁用且不显示魔棒按钮', () => {
    const el = mount2();
    expect(el.querySelector('button[aria-label="在自我优化中管理 Skills"]')).toBeNull();
    openFold(el, 'Skills');
    const chips = el.querySelectorAll<HTMLButtonElement>('.cz-ctx__skill');
    expect(chips.length).toBe(7);
    for (const b of chips) expect(b.disabled).toBe(true);
  });

  it('悬浮显示中文用途与建议', () => {
    vi.useFakeTimers();
    try {
      const el = mount2({ onJumpSkill: () => undefined });
      openFold(el, 'Skills');
      const row = rowOf(el, 'pdf');
      act(() => { row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
      act(() => { (row as HTMLElement).dispatchEvent(new FocusEvent('focusin', { bubbles: true })); });
      act(() => { vi.advanceTimersByTime(400); });
      const tip = document.querySelector('.cz-ctx__tip')!;
      expect(tip.textContent).toContain('PDF');
      expect(tip.textContent).toContain('建议');
      expect(tip.textContent).toContain('手动');
    } finally {
      vi.useRealTimers();
    }
  });

  it('芯片只显示去掉前缀的短名，撞名的由分组组名区分', () => {
    const usage: ContextUsage = {
      ...mockContextUsage,
      skills: [
        { name: 'anthropic-skills:skill-creator', mode: 'on', tokens: 80, source: 'plugin' },
        { name: 'skill-creator:skill-creator', mode: 'on', tokens: 90, source: 'plugin' },
        { name: 'anthropic-skills:pdf', mode: 'on', tokens: 50, source: 'plugin' },
      ],
    };
    const el = mount2({ usage });
    openFold(el, 'Skills');
    const names = [...el.querySelectorAll('.cz-ctx__skill .cz-ctx__row-label')].map((n) => n.textContent);
    expect(names).toEqual(['pdf', 'skill-creator', 'skill-creator']);
    expect([...el.querySelectorAll('[data-skill-group]')].map((g) => g.getAttribute('data-skill-group'))).toEqual(['plugin:anthropic-skills', 'plugin:skill-creator']);
  });

  it('新出现的 skill 在名字后标「新」，其它不标', () => {
    const usage: ContextUsage = {
      ...mockContextUsage,
      skills: [
        { name: 'fresh', mode: 'user-invocable-only', tokens: null, source: 'bundled', isNew: true },
        { name: 'old', mode: 'on', tokens: 10, source: 'bundled' },
      ],
    };
    const el = mount2({ usage });
    openFold(el, 'Skills');
    const badge = (n: string) => el.querySelector(`[data-skill="${n}"] .cz-ctx__schip-new`);
    expect(badge('fresh')?.textContent).toBe('新');
    expect(badge('old')).toBeNull();
    expect(el.querySelector('[data-skill="fresh"] .cz-ctx__row-label')?.textContent).toBe('fresh');
  });

  it('按来源分组（内置 / 自装），组内按 开→手动→关 排序，切换 mode 后组内立即重排', () => {
    const initial: ContextUsage = {
      ...mockContextUsage,
      skills: [
        { name: 'zeta', mode: 'off', tokens: null, source: 'userSettings' },
        { name: 'alpha', mode: 'on', tokens: 50, source: 'userSettings' },
        { name: 'cosyee:2fa', mode: 'off', tokens: null, source: 'plugin' },
        { name: 'beta', mode: 'user-invocable-only', tokens: null, source: 'userSettings' },
        { name: 'cosyee:browser', mode: 'on', tokens: 120, source: 'plugin' },
      ],
    };
    const rowNames = (el: HTMLElement) => [...el.querySelectorAll('.cz-ctx__skill .cz-ctx__row-label')].map((n) => n.textContent);

    const el = mount2({ usage: initial, onJumpSkill: () => undefined });
    openFold(el, 'Skills');
    expect([...el.querySelectorAll('[data-skill-group]')].map((g) => g.getAttribute('data-skill-group'))).toEqual(['builtin', 'own']);
    expect(rowNames(el)).toEqual(['browser', '2fa', 'alpha', 'beta', 'zeta']);

    // 把 alpha 改成 off：仍在 own 组内，排到 beta 后、zeta 前
    const updated: ContextUsage = {
      ...initial,
      skills: initial.skills.map((s) => (s.name === 'alpha' ? { ...s, mode: 'off', tokens: null } : s)),
    };
    act(() => {
      root!.render(<ContextPanel usage={updated} loading={false} onRefresh={() => undefined} onCompact={() => undefined} onJumpSkill={() => undefined} />);
    });
    expect(rowNames(el)).toEqual(['browser', '2fa', 'beta', 'alpha', 'zeta']);
  });

  it('右键芯片回调 onOpenSkill(完整名, 触发元素)', () => {
    const onOpenSkill = vi.fn();
    const onJumpSkill = vi.fn();
    const el = render(
      <ContextPanel
        usage={mockContextUsage}
        loading={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        onJumpSkill={onJumpSkill}
        onOpenSkill={onOpenSkill}
      />,
    );
    openFold(el, 'Skills');
    const chip = el.querySelector<HTMLButtonElement>('.cz-ctx__skill')!;
    const name = chip.getAttribute('data-skill')!;

    act(() => { chip.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    expect(onOpenSkill).toHaveBeenCalledTimes(1);
    expect(onOpenSkill).toHaveBeenLastCalledWith(name, chip);
    expect(onJumpSkill).not.toHaveBeenCalled();
  });
});

describe('ContextPanel MCP', () => {
  it('按服务器显示开关与状态；点开关回调 onMcpToggle(名字, 目标状态)', () => {
    const onMcpToggle = vi.fn();
    const el = render(
      <ContextPanel usage={mockContextUsage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} onMcpToggle={onMcpToggle} />,
    );
    expect(el.textContent).toContain('2 已连接');
    openFold(el, 'MCP');
    const switches = el.querySelectorAll<HTMLButtonElement>('[role="switch"]:not(.cz-ctx__foot *)');
    expect(switches.length).toBe(4);
    expect([...switches].map((s) => s.getAttribute('aria-checked'))).toEqual(['true', 'true', 'false', 'true']);
    expect(el.textContent).toContain('已停用');
    expect(el.textContent).toContain('需登录');

    click(switches[0]);
    expect(onMcpToggle).toHaveBeenLastCalledWith('claude.ai Claude Docs', false);
    click(switches[2]);
    expect(onMcpToggle).toHaveBeenLastCalledWith('github', true);
  });

  it('点服务器名展开工具列表', () => {
    const el = render(<ContextPanel usage={mockContextUsage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} />);
    openFold(el, 'MCP');
    expect(el.querySelector('.cz-ctx__mcp-tools')).toBeNull();
    click(el.querySelector('.cz-ctx__mcp-name'));
    const tools = [...el.querySelectorAll('.cz-ctx__mcp-tools .cz-ctx__item-name')].map((t) => t.textContent);
    expect(tools).toEqual(['batch', 'guide', 'update']);
  });

  it('切换中所有开关禁用并显示「切换中」；状态未知时开关禁用', () => {
    const usage: ContextUsage = {
      ...mockContextUsage,
      mcpServers: [...mockContextUsage.mcpServers, { name: 'mystery', status: 'unknown', tokens: 0, tools: [] }],
    };
    const props = { usage, loading: false, onRefresh: () => undefined, onCompact: () => undefined, onMcpToggle: vi.fn() };
    const el = render(<ContextPanel {...props} mcpBusy="playwright" />);
    openFold(el, 'MCP');
    for (const s of el.querySelectorAll<HTMLButtonElement>('[role="switch"]:not(.cz-ctx__foot *)')) expect(s.disabled).toBe(true);
    expect(el.textContent).toContain('切换中');

    act(() => root!.render(<ContextPanel {...props} mcpBusy={null} />));
    const switches = [...el.querySelectorAll<HTMLButtonElement>('[role="switch"]:not(.cz-ctx__foot *)')];
    expect(switches.map((s) => s.disabled)).toEqual([false, false, false, false, true]);
  });

  it('仅有 cosyee 一台 MCP 服务器时，MCP 小节等同没有 MCP', () => {
    const usage: ContextUsage = {
      ...mockContextUsage,
      mcpServers: [{ name: 'cosyee', status: 'connected', tokens: 900, tools: [{ name: 'delegate', tokens: 900 }] }],
    };
    const el = render(<ContextPanel usage={usage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} />);
    const fold = [...el.querySelectorAll<HTMLButtonElement>('.cz-ctx__fold')].find((b) => b.querySelector('.cz-ctx__fold-title')?.textContent === 'MCP')!;
    expect(fold.disabled).toBe(true);
    // 空时不显示数量，状态胶囊换成虚线的「未配置」
    expect(fold.querySelector('.cz-ctx__fold-count')).toBeNull();
    expect(fold.querySelector('.cz-ctx__fold-extra.is-off')?.textContent).toBe('未配置');
  });
});

describe('ContextPanel 收起与压缩', () => {
  it('传 onCollapse 时空态和有数据时都显示收起按钮，点击回调', () => {
    const onCollapse = vi.fn();
    const el = render(<ContextPanel usage={null} loading={false} onRefresh={() => undefined} onCompact={() => undefined} onCollapse={onCollapse} />);
    click(el.querySelector('[aria-label="收起上下文栏"]'));
    act(() => root!.render(<ContextPanel usage={mockContextUsage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} onCollapse={onCollapse} />));
    click(el.querySelector('[aria-label="收起上下文栏"]'));
    expect(onCollapse).toHaveBeenCalledTimes(2);
    act(() => root!.render(<ContextPanel usage={mockContextUsage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} />));
    expect(el.querySelector('[aria-label="收起上下文栏"]')).toBeNull();
  });

  it('compactDisabled 时压缩按钮禁用', () => {
    const onCompact = vi.fn();
    const el = render(<ContextPanel usage={mockContextUsage} loading={false} onRefresh={() => undefined} onCompact={onCompact} compactDisabled />);
    const btn = el.querySelector('.cz-ctx__btn--block') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    click(btn);
    expect(onCompact).not.toHaveBeenCalled();
  });
});

describe('ContextPanel 自动压缩窗口', () => {
  const typeIn = (input: HTMLInputElement, value: string) => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const key = (el: Element, k: string) => act(() => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })); });
  const mountCw = (usage: ContextUsage, onCompactWindow?: (w: number | null) => void) =>
    render(<ContextPanel usage={usage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} onCompactWindow={onCompactWindow} />);

  it('parseCompactWindow：k / m 单位、空 = 默认、越界或乱写不合法', () => {
    expect(parseCompactWindow('150')).toBe(150_000);
    expect(parseCompactWindow(' 150k ')).toBe(150_000);
    expect(parseCompactWindow('1m')).toBe(1_000_000);
    expect(parseCompactWindow('')).toBeNull();
    expect(parseCompactWindow('49')).toBeUndefined();
    expect(parseCompactWindow('1001')).toBeUndefined();
    expect(parseCompactWindow('abc')).toBeUndefined();
  });

  it('显示当前窗口；点开输入新值回车保存', () => {
    const on = vi.fn();
    const el = mountCw({ ...mockContextUsage, compactWindow: 150_000 }, on);
    const chip = el.querySelector('.cz-ctx__cw-chip') as HTMLButtonElement;
    expect(chip.textContent).toBe('窗口 150k');
    click(chip);
    const input = el.querySelector('.cz-ctx__cw-input') as HTMLInputElement;
    expect(input.value).toBe('150');
    typeIn(input, '200');
    key(input, 'Enter');
    expect(on).toHaveBeenCalledWith(200_000);
    expect(el.querySelector('.cz-ctx__cw-input')).toBeNull();
  });

  it('不合法时提示且不回调；「默认」回调 null；Esc 取消', () => {
    const on = vi.fn();
    const el = mountCw({ ...mockContextUsage, compactWindow: 150_000 }, on);
    click(el.querySelector('.cz-ctx__cw-chip'));
    const input = el.querySelector('.cz-ctx__cw-input') as HTMLInputElement;
    typeIn(input, '10');
    key(input, 'Enter');
    expect(on).not.toHaveBeenCalled();
    expect(input.classList.contains('is-invalid')).toBe(true);
    key(input, 'Escape');
    expect(el.querySelector('.cz-ctx__cw-input')).toBeNull();
    click(el.querySelector('.cz-ctx__cw-chip'));
    const def = [...el.querySelectorAll('.cz-ctx__cw-line button')].find((b) => b.textContent?.trim() === '默认');
    click(def);
    expect(on).toHaveBeenCalledWith(null);
  });

  it('未覆盖时显示「默认」；不传回调时不可点', () => {
    const el = mountCw({ ...mockContextUsage, compactWindow: null });
    const chip = el.querySelector('.cz-ctx__cw-chip') as HTMLButtonElement;
    expect(chip.textContent).toBe('窗口 默认');
    expect(chip.disabled).toBe(true);
  });
});

describe('ContextPanel 闲置预压缩', () => {
  const typeIn = (input: HTMLInputElement, value: string) => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const key = (el: Element, k: string) => act(() => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })); });
  const mountIc = (usage: ContextUsage, on?: (c: { enabled?: boolean; minTokens?: number }) => void) =>
    render(<ContextPanel usage={usage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} onIdleCompact={on} />);
  const sw = (el: HTMLElement) => el.querySelector('.cz-ctx__foot [role="switch"][aria-label="闲置预压缩"]') as HTMLButtonElement;

  it('parseIdleCompactTokens：k / m 单位，10–1000k 之外不合法', () => {
    expect(parseIdleCompactTokens('50')).toBe(50_000);
    expect(parseIdleCompactTokens(' 80k ')).toBe(80_000);
    expect(parseIdleCompactTokens('1m')).toBe(1_000_000);
    expect(parseIdleCompactTokens('9')).toBeUndefined();
    expect(parseIdleCompactTokens('1001')).toBeUndefined();
    expect(parseIdleCompactTokens('')).toBeUndefined();
  });

  it('缺省按默认值显示 ≥ 50k 且开关开启', () => {
    const el = mountIc({ ...mockContextUsage, idleCompact: undefined }, vi.fn());
    expect((el.querySelector('.cz-ctx__idle-chip') as HTMLElement).textContent).toBe('≥ 50k');
    expect(sw(el).getAttribute('aria-checked')).toBe('true');
    expect(el.textContent).toContain('闲置预压缩');
  });

  it('点开编辑阈值，回车保存；越界红字提示且不回调；Esc 取消', () => {
    const on = vi.fn();
    const el = mountIc({ ...mockContextUsage, idleCompact: { enabled: true, minTokens: 50_000 } }, on);
    click(el.querySelector('.cz-ctx__idle-chip'));
    const input = el.querySelector('.cz-ctx__idle input') as HTMLInputElement;
    expect(input.value).toBe('50');
    typeIn(input, '5');
    key(input, 'Enter');
    expect(on).not.toHaveBeenCalled();
    expect(input.classList.contains('is-invalid')).toBe(true);
    expect(el.querySelector('.cz-ctx__idle .is-error')?.textContent).toBe('需在 10–1000k 之间');
    typeIn(input, '120');
    key(input, 'Enter');
    expect(on).toHaveBeenCalledWith({ minTokens: 120_000 });
    expect(el.querySelector('.cz-ctx__idle input')).toBeNull();
    click(el.querySelector('.cz-ctx__idle-chip'));
    key(el.querySelector('.cz-ctx__idle input')!, 'Escape');
    expect(el.querySelector('.cz-ctx__idle input')).toBeNull();
    expect(on).toHaveBeenCalledTimes(1);
  });

  it('开关回调 enabled；关闭时阈值芯片禁用；不传回调时全部禁用', () => {
    const on = vi.fn();
    const el = mountIc({ ...mockContextUsage, idleCompact: { enabled: true, minTokens: 50_000 } }, on);
    click(sw(el));
    expect(on).toHaveBeenCalledWith({ enabled: false });
    act(() => root?.unmount());
    host?.remove();
    const off = mountIc({ ...mockContextUsage, idleCompact: { enabled: false, minTokens: 50_000 } }, on);
    expect((off.querySelector('.cz-ctx__idle-chip') as HTMLButtonElement).disabled).toBe(true);
    expect(sw(off).getAttribute('aria-checked')).toBe('false');
    act(() => root?.unmount());
    host?.remove();
    const ro = mountIc({ ...mockContextUsage });
    expect(sw(ro).disabled).toBe(true);
    expect((ro.querySelector('.cz-ctx__idle-chip') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('ContextPanel 上下文与缓存合并图', () => {
  const pt = (i: number, read: number, create: number, input: number, turn = Math.floor(i / 2), tools?: string[]): CachePoint => ({
    id: 'm' + i, turn, read, create, input, output: 300, model: 'claude-sonnet-4-5-20250929',
    rate: (read / (read + create + input)) * 100, ...(tools ? { tools } : {}),
  });
  const turns: Turn[] = [
    {
      id: 't0', userText: '看看代码', attachments: [], status: 'done', statusText: '', answer: '', subagents: [], startedAt: 0,
      steps: [
        { kind: 'tool', id: 'a', name: 'Read', input: { file_path: 'big.ts' }, summary: 'Read: big.ts', result: { content: 'x'.repeat(40_000), isError: false } },
        { kind: 'tool', id: 'b', name: 'Glob', input: { pattern: '*' }, summary: 'Glob: *', result: { content: 'a.ts', isError: false } },
      ],
    },
    { id: 't1', userText: '第二个问题', attachments: [], status: 'done', statusText: '', answer: '', subagents: [], startedAt: 0, steps: [] },
  ];
  // m1 调用 a、b → m2 涨 10k（is-jump）；m3 新一轮
  const series = [
    pt(0, 0, 19_900, 100, 0),
    pt(1, 20_000, 900, 100, 0, ['b', 'a']),
    pt(2, 21_000, 9_900, 100, 0),
    pt(3, 30_900, 500, 100, 1),
  ];
  const mountCombined = (cache?: CachePoint[]) =>
    render(<ContextPanel usage={mockContextUsage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} cache={cache} turns={turns} />);
  const svgOf = (el: HTMLElement) => {
    const svg = el.querySelector('svg.cz-ctx__cc-svg') as SVGSVGElement;
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 280, height: 92, right: 280, bottom: 92, x: 0, y: 0, toJSON: () => ({}) });
    return svg;
  };

  it('在用量与花费、Skills 上方显示；同时给出最新上下文、命中率、堆叠柱与折线', () => {
    const el = mountCombined(series);
    const subs = [...el.querySelectorAll('.cz-ctx__sub, .cz-ctx__fold-title')].map((n) => n.textContent);
    expect(subs.indexOf('上下文与缓存')).toBeGreaterThanOrEqual(0);
    expect(subs.indexOf('上下文与缓存')).toBeLessThan(subs.indexOf('用量与花费'));
    expect(subs.indexOf('上下文与缓存')).toBeLessThan(subs.indexOf('Skills'));
    // 上下文大小统一取自 usage.usedTokens（不再显示图表末点的输入 token）
    expect(el.querySelector('[data-testid="ctx-now"]')?.textContent).toBe('45.2k');
    expect(el.querySelector('[data-testid="cache-now"]')?.textContent).toBe('98%');
    const rateSvg = el.querySelector('svg.cz-ctx__cc-svg--rate')!;
    const barsSvg = el.querySelector('svg.cz-ctx__cc-svg--bars')!;
    expect(rateSvg.getAttribute('role')).toBe('img');
    expect(rateSvg.getAttribute('aria-label')).toContain('共 4 次请求');
    expect(rateSvg.getAttribute('aria-label')).toContain('最新命中率 98%');
    expect(rateSvg.querySelector('path.cz-ctx__cc-line')).not.toBeNull();
    expect(rateSvg.querySelector('[data-testid="cache-last"]')).not.toBeNull();
    expect(barsSvg.getAttribute('role')).toBe('img');
    expect(barsSvg.getAttribute('aria-label')).toContain('共 4 次请求');
    const cols = barsSvg.querySelectorAll('.cz-ctx__cc-col');
    expect(cols).toHaveLength(4);
    expect([...cols].map((c) => c.classList.contains('is-jump'))).toEqual([false, false, true, false]);
    expect(el.querySelector('[data-testid="ctx-tip"]')).toBeNull();
  });

  it('键盘左右键切换请求并显示完整明细，Esc 取消', () => {
    const el = mountCombined(series);
    const svg = svgOf(el);
    const key = (k: string) => act(() => { svg.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })); });
    key('ArrowLeft');
    const tip = el.querySelector('[data-testid="ctx-tip"]')!;
    expect(tip.textContent).toContain('第 3 次请求');
    expect(tip.textContent).toContain('+10k');
    expect(tip.textContent).toContain('读缓存 21k');
    expect(tip.textContent).toContain('写缓存 9.9k');
    expect(tip.textContent).toContain('未命中 100');
    expect(tip.textContent).toContain('输出 300');
    key('Home');
    expect(el.querySelector('[data-testid="ctx-tip"]')?.textContent).toContain('第 1 次请求');
    key('Escape');
    expect(el.querySelector('[data-testid="ctx-tip"]')).toBeNull();
  });

  it('悬停/键盘在提示框内列出增长来源（按大小排序，最多 3 条）；点击柱子不展开面板；「最大增长」高亮对应柱并显示提示', () => {
    const el = mountCombined(series);
    const svg = svgOf(el);
    // 点击柱子不再展开下方增长面板
    act(() => { svg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 158 })); });
    expect(el.querySelector('[data-testid="ctx-growth"]')).toBeNull();

    // 键盘切到第 3 次请求：提示框内显示增长来源（按大小排序）
    const key = (k: string) => act(() => { svg.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })); });
    key('ArrowLeft');
    const tip3 = el.querySelector('[data-testid="ctx-tip"]')!;
    expect(tip3.textContent).toContain('第 3 次请求');
    const names = [...tip3.querySelectorAll('.cz-ctx__cc-tip-label')].map((n) => n.textContent);
    expect(names).toEqual(['Read: big.ts', 'Glob: *']);
    expect(tip3.querySelector('.cz-ctx__cc-tip-tok')?.textContent).toMatch(/约 10k/);

    // 第 4 次请求为新一轮：提示框内显示新消息
    key('ArrowRight');
    expect(el.querySelector('[data-testid="ctx-tip"]')?.textContent).toContain('第二个问题');
    key('Escape');
    expect(el.querySelector('[data-testid="ctx-tip"]')).toBeNull();

    // 点「最大增长」直接高亮第 3 根柱并弹出提示框
    const btn = el.querySelector('.cz-ctx__grow-top')!;
    expect(btn.textContent).toContain('+10k');
    click(btn);
    expect(el.querySelector('[data-testid="ctx-growth"]')).toBeNull();
    expect(el.querySelectorAll('.cz-ctx__cc-col')[2]?.classList.contains('is-hover')).toBe(true);
    expect(el.querySelector('[data-testid="ctx-tip"]')?.textContent).toContain('第 3 次请求');
    expect(el.querySelector('[data-testid="ctx-tip"]')?.textContent).toContain('Read: big.ts');
  });

  it('折叠小节同一时间最多展开一个：展开另一个时前一个自动收起，再点自己收起', () => {
    const el = render(
      <ContextPanel usage={mockContextUsage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} />,
    );
    const fold = (title: string) =>
      [...el.querySelectorAll<HTMLButtonElement>('.cz-ctx__fold')].find((b) => b.querySelector('.cz-ctx__fold-title')?.textContent === title)!;
    const expanded = () =>
      [...el.querySelectorAll<HTMLButtonElement>('.cz-ctx__fold')]
        .filter((b) => b.getAttribute('aria-expanded') === 'true')
        .map((b) => b.querySelector('.cz-ctx__fold-title')?.textContent);
    expect(expanded()).toEqual([]);
    act(() => fold('Skills').click());
    expect(expanded()).toEqual(['Skills']);
    act(() => fold('MCP').click());
    expect(expanded()).toEqual(['MCP']);
    act(() => fold('语音').click());
    expect(expanded()).toEqual(['语音']);
    act(() => fold('语音').click());
    expect(expanded()).toEqual([]);
  });

  it('延迟加载项并入上方分类列表（紧跟对应分类，未匹配项在 Autocompact buffer / Free space 之前），无独立节且不进占比条', () => {
    const el = render(
      <ContextPanel
        usage={{
          ...mockContextUsage,
          deferred: [
            ...mockContextUsage.deferred,
            { name: 'Custom tools (deferred)', tokens: 1_200 },
          ],
        }}
        loading={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
      />,
    );
    expect([...el.querySelectorAll('.cz-ctx__sub')].map((n) => n.textContent)).not.toContain('延迟加载（deferred）');
    // 构成列表默认收起，点占比条展开
    const toggle = el.querySelector<HTMLButtonElement>('.cz-ctx__bar-toggle')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(el.querySelector('.cz-ctx__list--cats')).toBeNull();
    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const rows = [...el.querySelectorAll('.cz-ctx__list--cats > .cz-ctx__item')];
    const names = rows.map((r) => r.querySelector('.cz-ctx__item-name')!.textContent);
    expect(names.indexOf('System tools (deferred)')).toBe(names.indexOf('System tools') + 1);
    expect(names.indexOf('MCP tools (deferred)')).toBe(names.indexOf('MCP tools') + 1);
    expect(names.indexOf('Custom tools (deferred)')).toBeLessThan(names.indexOf('Autocompact buffer'));
    expect(names.indexOf('Custom tools (deferred)')).toBeGreaterThan(names.indexOf('Messages'));

    const defRow = rows[names.indexOf('System tools (deferred)')]!;
    expect(defRow.classList.contains('is-deferred')).toBe(true);
    expect(defRow.querySelector('.cz-ctx__item-pct')?.textContent).toBe('');
    // 占比条不包含 deferred 项
    const segTitles = [...el.querySelectorAll('.cz-ctx__bar .cz-ctx__seg')].map((s) => s.getAttribute('title') ?? '');
    expect(segTitles.some((t) => t.includes('deferred'))).toBe(false);
  });

  it('只有一个点时不画折线只标圆点；没有数据时显示空态', () => {
    const el = mountCombined([series[1]!]);
    expect(el.querySelector('path.cz-ctx__cc-line')).toBeNull();
    expect(el.querySelector('[data-testid="cache-last"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="cache-now"]')?.textContent).toBe('95%');
    act(() => root!.render(<ContextPanel usage={mockContextUsage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} />));
    expect(el.querySelector('svg.cz-ctx__cc-svg')).toBeNull();
    expect(el.textContent).toContain('发送消息后，这里显示每次请求的上下文大小与缓存命中率');
  });
});

describe('ContextPanel 用量与花费', () => {
  afterEach(() => localStorage.clear());
  const S45 = 'claude-sonnet-4-5';
  const pt = (id: string, turn: number, over: Partial<CachePoint> = {}): CachePoint => ({
    id, turn, input: 0, create: 0, read: 0, rate: 0, output: 0, model: S45, ...over,
  });
  const turn = (id: string, userText: string): Turn => ({
    id, userText, attachments: [], status: 'done', statusText: '', answer: '', subagents: [], startedAt: 0, steps: [],
  });
  const turns = [turn('t0', '第一个问题'), turn('t1', '第二个问题')];
  // 第 1 轮 $0.318，第 2 轮 $0.0375
  const series = [pt('a', 0, { input: 1000, read: 1_000_000, output: 1000 }), pt('b', 1, { create: 10_000 })];
  const panel = (extra: Partial<Parameters<typeof ContextPanel>[0]> = {}) => (
    <ContextPanel usage={mockContextUsage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} cache={series} turns={turns} {...extra} />
  );
  const section = (el: HTMLElement) => el.querySelector('.cz-ctx__cost') as HTMLElement;
  const svgOf = (el: HTMLElement) => {
    const svg = el.querySelector('svg.cz-ctx__cost-svg') as SVGSVGElement;
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 280, height: 76, right: 280, bottom: 76, x: 0, y: 0, toJSON: () => ({}) });
    return svg;
  };

  it('排在缓存命中率之后；显示总花费、总处理量与每轮柱状图，价格来源收进 ⓘ', () => {
    const el = render(panel());
    const subs = [...el.querySelectorAll('.cz-ctx__sub')].map((n) => n.textContent);
    expect(subs.indexOf('用量与花费')).toBeGreaterThan(subs.indexOf('上下文与缓存'));
    expect(el.querySelector('[data-testid="cost-total"]')?.textContent).toBe('$0.36');
    expect(el.querySelector('[data-testid="usage-processed"]')?.textContent).toBe('1m');
    expect(section(el).querySelectorAll('.cz-ctx__cost-col')).toHaveLength(2);
    expect(section(el).querySelector('.cz-ctx__info-tip')?.getAttribute('title')).toContain('价格来自内置价格表');
  });

  it('节标题一律为「用量与花费」，价格来源在标题旁 ⓘ 提示，下方依次为主数字与每轮花费图', () => {
    const el = render(panel({ billing: 'subscription' }));
    expect(section(el).querySelector('.cz-ctx__sub')?.textContent).toBe('用量与花费');
    expect(section(el).querySelector('.cz-ctx__cost-src')).toBeNull();
    const head = section(el).querySelector('.cz-ctx__usage-head');
    expect(head?.querySelector('.cz-ctx__info-tip')?.getAttribute('title')).toBe('价格来自内置价格表（暂时取不到官方最新价）');
    const hero = head?.nextElementSibling;
    expect(hero?.classList.contains('cz-ctx__usage-hero')).toBe(true);
    expect(hero?.nextElementSibling?.querySelector('.cz-ctx__cost-svg')).not.toBeNull();
    act(() => root!.render(panel({ billing: 'thirdParty' })));
    expect(section(el).querySelector('.cz-ctx__sub')?.textContent).toBe('用量与花费');
    expect(section(el).querySelector('.cz-ctx__info-tip')?.getAttribute('title')).toBe('价格来自内置价格表（暂时取不到官方最新价）');
    act(() => root!.render(panel({ billing: 'api' })));
    expect(section(el).querySelector('.cz-ctx__info-tip')?.getAttribute('title')).toBe('价格来自内置价格表（暂时取不到官方最新价）');
  });

  it('官方价格表在 ⓘ 提示更新时间', () => {
    const at = new Date(2026, 10, 3, 9, 5).getTime();
    const el = render(panel({ pricing: { source: 'official', fetchedAt: at, models: BUILTIN_PRICES.models } }));
    expect(section(el).querySelector('.cz-ctx__info-tip')?.getAttribute('title')).toContain('价格来自 Anthropic 官方价格页，11月3日 09:05 更新');
  });

  it('不认识的模型提示没有计入；CLI 花费对不上时提示价格表可能过期', () => {
    const el = render(panel({ cache: [...series, pt('c', 1, { input: 10, model: 'glm-4.6' })] }));
    const warn = [...section(el).querySelectorAll('.cz-ctx__note.is-warn')].map((n) => n.textContent);
    expect(warn).toEqual(['1 次请求的模型不在价格表里（glm-4.6），没有计入']);
    act(() =>
      root!.render(panel({ cliCost: [{ model: S45, input: 1_000_000, output: 0, read: 0, create5m: 0, create1h: 0, costUSD: 6 }] })),
    );
    expect(section(el).querySelector('.cz-ctx__note.is-warn')?.textContent).toContain('价格表可能过期：claude-sonnet-4-5 按价格表算 $3.00，CLI 报告 $6.00');
    act(() =>
      root!.render(panel({ cliCost: [{ model: S45, input: 1_000_000, output: 0, read: 0, create5m: 0, create1h: 0, costUSD: 3 }] })),
    );
    expect(section(el).querySelector('.cz-ctx__note.is-warn')).toBeNull();
  });

  it('不显示下一次请求预估', () => {
    const el = render(panel());
    expect(el.querySelector('[data-testid="cost-next"]')).toBeNull();
  });

  it('悬停显示这一轮的用户消息与明细；点击 / 回车跳到这一轮', () => {
    const onJumpTurn = vi.fn();
    const el = render(panel({ onJumpTurn }));
    const svg = svgOf(el);
    // 2 个槽位：x=50 在第 1 轮
    act(() => { svg.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 50 })); });
    const tip = el.querySelector('[data-testid="cost-tip"]')!.textContent!;
    expect(tip).toContain('第 1 轮 · $0.32');
    expect(tip).toContain('「第一个问题」');
    expect(tip).toContain('主线程 $0.32（1 次请求）');
    expect(tip).toContain('读缓存 $0.30');
    act(() => { svg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 250 })); });
    expect(onJumpTurn).toHaveBeenLastCalledWith(1);
    act(() => { svg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })); });
    act(() => { svg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(onJumpTurn).toHaveBeenLastCalledWith(0);
  });

  it('压缩过的轮画虚线标记，悬停提示压缩', () => {
    const el = render(panel({ compactions: [{ id: 'c', turn: 1, trigger: 'manual', pre: 1e6, post: 2000, durationMs: 1, after: 'a', at: 0 }] }));
    expect(el.querySelectorAll('[data-testid="cost-compact"]')).toHaveLength(1);
    const svg = svgOf(el);
    act(() => { svg.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 250 })); });
    expect(el.querySelector('[data-testid="cost-tip"]')?.textContent).toContain('本轮压缩了会话（手动）');
  });

  it('子代理花费按轮叠加；还没取到时在 ⓘ 提示', () => {
    const withSub = [turns[0]!, { ...turns[1]!, subagents: [{ toolUseId: 'tu1', title: '查资料', status: 'done' as const, turn: turn('s', '') }] }];
    const el = render(panel({ turns: withSub }));
    expect(section(el).textContent).not.toContain('子代理的花费还在读取');
    expect(section(el).querySelector('.cz-ctx__info-tip')?.getAttribute('title')).toContain('子代理的花费还在读取');
    act(() =>
      root!.render(
        panel({
          turns: withSub,
          subCosts: [{ agentId: 'ag', toolUseId: 'tu1', requests: 2, cost: { input: 0, write: 0, read: 0, output: 1 }, uncached: 1, unpriced: 0, models: [S45] }],
        }),
      ),
    );
    expect(section(el).querySelector('.cz-ctx__info-tip')?.getAttribute('title')).not.toContain('子代理的花费还在读取');
    click(section(el).querySelector('[data-testid="usage-subs"] > .cz-ctx__usage-row')!);
    expect(section(el).textContent).toContain('子代理');
    expect(section(el).textContent).toContain('$1.00');
    expect(section(el).querySelector('rect.cz-ctx__cost-bar.is-sub')).not.toBeNull();
  });

  it('没有请求时显示空态', () => {
    const el = render(panel({ cache: undefined }));
    expect(section(el).textContent).toContain('发送消息后，这里显示这个会话花了多少钱');
    expect(el.querySelector('svg.cz-ctx__cost-svg')).toBeNull();
  });
});

describe('ContextPanel 工具', () => {
  it('保留全局开关，明确旧会话仍允许或已经停用的差异', () => {
    const id = 'mcp__cosyee__record_decision';
    const usage: ContextUsage = {
      ...mockContextUsage, tools: ['LSP', 'CronCreate', id], toolTokensKnown: false,
      disabledTools: ['CronCreate', id], bootTools: ['CronCreate', id], runningTools: [id], profileStale: true,
      deferred: [], toolTokens: [], mcpTools: [], mcpServers: [], toolLoad: {},
      toolCatalog: {
        LSP: { sessionDisabled: true },
        CronCreate: { sessionDisabled: false },
        [id]: { sessionDisabled: false, runtime: { mode: 'resident', registered: null, enabled: true, visible: null } },
      },
    };
    const toggle = vi.fn();
    const el = render(<ContextPanel usage={usage} loading={false} showClaudeControls={false}
      onRefresh={() => undefined} onCompact={() => undefined} onToolToggle={toggle} />);
    openFold(el, '工具');
    const chip = (name: string) => el.querySelector<HTMLButtonElement>('[data-tool="' + name + '"]')!;
    expect(chip(id).getAttribute('aria-label')).toContain('全局已停用，本会话仍允许，调用执行中');
    expect(chip(id).getAttribute('aria-pressed')).toBe('false');
    expect(chip('CronCreate').getAttribute('aria-label')).toContain('全局已停用，本会话配置仍启用');
    expect(chip('LSP').getAttribute('aria-label')).toContain('全局已启用，本会话已停用');
    expect(chip('LSP').getAttribute('aria-pressed')).toBe('true');
    click(chip(id));
    expect(toggle).toHaveBeenCalledWith(id, true);
  });
  it('上下文里有其他工具的用量时，仍显示本会话新增和受限的宿主工具', () => {
    const id = 'mcp__cosyee__vault_save';
    const usage: ContextUsage = {
      ...mockContextUsage, tools: ['Read', id], toolTokensKnown: true,
      toolTokens: [{ name: 'Read', tokens: 10 }], deferred: [], mcpTools: [], mcpServers: [], disabledTools: [],
      toolCatalog: { [id]: { runtime: { mode: 'disabled', enabled: false, registered: null, visible: null, blockedByPlan: true } } },
    };
    const el = render(<ContextPanel usage={usage} tools={['Read']} loading={false}
      onRefresh={() => undefined} onCompact={() => undefined} />);
    openFold(el, '工具');
    expect(el.querySelector('[data-tool="' + id + '"]')?.getAttribute('aria-label')).toContain('计划模式禁止写入');
  });
  it('分别呈现当前会话许可、驱动可见性和配置开关，缺回执不误报已加载', () => {
    const prefix = 'mcp__cosyee__';
    const a = prefix + 'session_send', b = prefix + 'vault_get', c = prefix + 'vault_search';
    const d = prefix + 'record_decision', e = prefix + 'confirm_intent';
    const usage: ContextUsage = {
      ...mockContextUsage, tools: [a, b, c, d, e], disabledTools: [d], bootTools: [a, b, d], liveDisabled: [d],
      toolTokensKnown: false, toolTokens: [], deferred: [], mcpTools: [], mcpServers: [],
      toolLoad: { [b]: { load: 'deferred' } },
      toolCatalog: {
        [a]: { runtime: { mode: 'disabled', enabled: false, registered: true, visible: false, blockedByPlan: true } },
        [b]: { runtime: { mode: 'deferred', enabled: true, registered: true, visible: false } },
        [c]: { runtime: { mode: 'disabled', enabled: false, registered: false, visible: false, withheld: true } },
        [d]: { runtime: { mode: 'disabled', enabled: false, registered: true, visible: false } },
        [e]: { runtime: { mode: 'resident', enabled: true, registered: null, visible: null } },
      },
    };
    const toggle = vi.fn();
    const el = render(<ContextPanel usage={usage} loading={false} showClaudeControls={false}
      onRefresh={() => undefined} onCompact={() => undefined} onToolToggle={toggle} />);
    openFold(el, '工具');
    const chip = (n: string) => el.querySelector<HTMLButtonElement>(`[data-tool="${n}"]`)!;
    expect(chip(a).getAttribute('aria-label')).toContain('计划模式禁止写入');
    expect(chip(a).getAttribute('aria-pressed')).toBe('true');
    expect(chip(b).getAttribute('aria-label')).toContain('已注册，按需激活');
    expect(chip(c).getAttribute('aria-label')).toContain('未注册，缺少按需加载能力');
    expect(chip(d).getAttribute('aria-label')).toContain('已停用');
    expect(chip(d).getAttribute('aria-label')).not.toContain('释放');
    expect(chip(e).getAttribute('aria-label')).toContain('可见性未知');
    click(chip(a));
    expect(toggle).toHaveBeenCalledWith(a, false);
  });
  const INIT = ['Bash', 'Glob', 'WebFetch', 'mcp__github__search', 'Read'];
  const mountTools = (extra: Partial<React.ComponentProps<typeof ContextPanel>> = {}) =>
    render(
      <ContextPanel usage={{ ...mockContextUsage, disabledTools: ['WebFetch', 'Notebook'] }} loading={false} onRefresh={() => undefined} onCompact={() => undefined} tools={INIT} {...extra} />,
    );
  const toggles = (el: HTMLElement) => [...el.querySelectorAll<HTMLButtonElement>('.cz-ctx__tchip')];
  const statGroups = (el: HTMLElement) => [...el.querySelectorAll('.cz-ctx__tool-stats > .cz-ctx__tool-stats-grp')].map((g) => g.textContent);
  const rowLabels = (el: HTMLElement) => [...el.querySelectorAll('.cz-ctx__tchip .cz-ctx__tchip-name')].map((n) => n.textContent);

  it('只读工具可以聚焦查看说明，不提供开关', () => {
    vi.useFakeTimers();
    try {
      const el = mountTools({ tools: ['read'], usage: { ...mockContextUsage, tools: ['Read'], toolsManaged: false } });
      openFold(el, '工具');
      const chip = el.querySelector<HTMLElement>('.cz-ctx__section--tools .cz-ctx__tchip')!;
      expect(chip.hasAttribute('aria-pressed')).toBe(false);
      act(() => chip.focus());
      act(() => { vi.advanceTimersByTime(400); });
      expect(document.querySelector('.cz-ctx__tip-purpose')?.textContent).toContain('读取文件');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([[], ['Read']].map(tools => ({ tools })))('不支持工具管理时只读展示 $tools', ({ tools }) => {
    const el = mountTools({ tools, usage: { ...mockContextUsage, tools, toolsManaged: false, disabledTools: ['Read', 'Bash'] } });
    openFold(el, '工具');
    const card = el.querySelector('.cz-ctx__section--tools')!;
    expect(card.textContent).not.toContain('已停用');
    expect(card.querySelector('[aria-pressed]')).toBeNull();
    expect(card.textContent).toContain(tools.length ? '1个工具' : '该引擎不支持工具管理');
    expect(toggles(el).map(t => t.textContent)).toEqual(tools);
  });

  it('在 Skills 下方、MCP 上方；按常驻 / 懒加载 / 无标签分组，已停用工具留在各自组里', () => {
    const el = mountTools();
    const titles = [...el.querySelectorAll('.cz-ctx__fold-title')].map((t) => t.textContent);
    expect(titles.indexOf('工具')).toBeGreaterThan(titles.indexOf('Skills'));
    expect(titles.indexOf('工具')).toBeLessThan(titles.indexOf('MCP'));
    expect(el.textContent).toContain('2 已停用');
    openFold(el, '工具');
    const groupTitles = [...el.querySelectorAll('.cz-ctx__tgrp-title')].map((n) => n.textContent);
    expect(groupTitles).toEqual(['常驻', '懒加载']);
    expect(rowLabels(el)).toEqual(['Bash', 'Glob', 'Read', 'WebFetch', 'mcp__github__search', 'Notebook']);
    expect(toggles(el).map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'true', 'true', 'false', 'true', 'false']);
    expect(toggles(el).map((b) => b.getAttribute('aria-label'))).toEqual([
      'Bash，启用，已锁定',
      'Glob，启用，已锁定',
      'Read，启用，已锁定',
      'WebFetch，已停用',
      'mcp__github__search，启用',
      'Notebook，已停用',
    ]);
    expect(el.querySelector('.cz-ctx__tchip.is-off .cz-ctx__tchip-name')?.textContent).toBe('WebFetch');
    // 启用芯片带状态点，停用的没有
    expect(toggles(el).map((b) => !!b.querySelector('.cz-ctx__tchip-dot'))).toEqual([true, true, true, false, true, false]);
    expect([...el.querySelectorAll('.cz-ctx__note')].some((n) => n.textContent?.includes('立即拦截'))).toBe(false);
  });

  it('头部大数字写总数与停用数，占比条下一行写定义占用与调用次数；芯片不显示次数与 token', () => {
    const step = (name: string) => ({ kind: 'tool' as const, id: `${name}-${Math.random()}`, name, input: {}, summary: name });
    const base = { id: 't', userText: '', attachments: [], status: 'done' as const, statusText: '', answer: '', startedAt: 0 };
    const turns: Turn[] = [
      { ...base, steps: [step('Bash'), step('Bash'), step('Read')], subagents: [] },
      { ...base, steps: [], subagents: [{ toolUseId: 'a', title: 'd', status: 'done', turn: { ...base, steps: [step('Read')], subagents: [] } }] },
    ];
    const el = mountTools({ turns });
    const fold = [...el.querySelectorAll('.cz-ctx__fold')].find((b) => b.querySelector('.cz-ctx__fold-title')?.textContent === '工具')!;
    expect(fold.querySelector('.cz-ctx__fold-extra')?.textContent).toBe('2 已停用');
    openFold(el, '工具');
    // 展开后停用数只写在大数字那一行，折叠头不再重复
    expect(fold.querySelector('.cz-ctx__fold-extra')).toBeNull();
    // 区块带 --tools 修饰类：展开时由样式隐藏折叠头的总数徽标
    expect(fold.closest('.cz-ctx__section')?.classList.contains('cz-ctx__section--tools')).toBe(true);
    expect(el.querySelector('.cz-ctx__thero-num')?.textContent).toBe('6');
    expect(el.querySelector('.cz-ctx__thero-sub')?.textContent).toBe('个工具 · 2 已停用');
    expect(el.querySelectorAll('.cz-ctx__tmeter-seg')).toHaveLength(2);
    expect(el.querySelector('.cz-ctx__tmeter-seg.is-lazy')).not.toBeNull();
    const stats = el.querySelector('.cz-ctx__tool-stats')!.textContent!;
    // 两组：定义占用 / 调用次数；组间不放分隔点，换行时不会挂着孤立的「·」
    expect(statGroups(el)).toEqual(['常驻 9.8k·懒加载 5.7k', '本会话 4 次']);
    expect(stats).not.toContain('分摊估算');
    // 芯片里不显示次数 / 累计 / token
    expect(el.querySelector('.cz-ctx__cols')).toBeNull();
    expect(el.querySelector('.cz-ctx__tchip .cz-ctx__tool-calls')).toBeNull();
    expect(el.querySelector('.cz-ctx__tchip .cz-ctx__item-tokens')).toBeNull();
  });

  it('拿到所有会话的统计时，顶部汇总显示本会话与累计调用；Agent / Task 的累计合在一起', () => {
    const step = (name: string) => ({ kind: 'tool' as const, id: `${name}-${Math.random()}`, name, input: {}, summary: name });
    const base = { id: 't', userText: '', attachments: [], status: 'done' as const, statusText: '', answer: '', startedAt: 0 };
    const turns: Turn[] = [{ ...base, steps: [step('Bash')], subagents: [] }];
    const toolStats = { counts: { Bash: 12_345, Read: 7, Task: 3, Agent: 2, mcp__x__y: 9 }, sessions: 40, at: 0 };
    const el = render(
      <ContextPanel
        usage={mockContextUsage}
        loading={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        tools={['Bash', 'Read', 'Glob', 'Agent']}
        turns={turns}
        toolStats={toolStats}
      />,
    );
    openFold(el, '工具');
    const stats = el.querySelector('.cz-ctx__tool-stats')!.textContent!;
    // 只合计列表里的内置工具：12345 + 7 + 0 + (3 + 2)
    expect(stats).toContain('累计 12.4k 次');
    expect(statGroups(el)).toEqual(['常驻 9.8k·懒加载 5.7k', '本会话 1 次·累计 12.4k 次']);
    // 没有停用的工具时，摘要不写停用数
    expect(el.querySelector('.cz-ctx__thero-sub')?.textContent).toBe('个工具');
  });

  it('分组标签写合计与已加载数并可折叠，芯片右键回调 onOpenTool；每个芯片均有悬浮提示', () => {
    const onOpenTool = vi.fn();
    const el = render(
      <ContextPanel
        usage={{ ...mockContextUsage, disabledTools: ['WebSearch'] }}
        loading={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        onOpenTool={onOpenTool}
        tools={[
          'Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep',
          'mcp__cosyee__delegate', 'mcp__cosyee__delegate_send', 'mcp__cosyee__delegate_stop', 'mcp__cosyee__delegate_result', 'mcp__cosyee__delegate_agents',
          'WebFetch', 'Monitor', 'SendMessage', 'CustomProbe',
        ]}
      />,
    );
    openFold(el, '工具');

    // 三组均出现且默认展开；分组计数保持行数，分组 token 合计按辅助工具各自加载方式并入并与 CLI 合计严格对平
    const heads = [...el.querySelectorAll<HTMLButtonElement>('.cz-ctx__tgrp-head')];
    expect(heads.map((h) => h.querySelector('.cz-ctx__tgrp-title')?.textContent)).toEqual(['常驻', '懒加载']);
    expect(heads.map((h) => h.getAttribute('aria-expanded'))).toEqual(['true', 'true']);
    expect(heads.map((h) => h.textContent)).toEqual(['常驻·~9.8k', '懒加载·~5.7k·已加载 2']);
    expect(heads[0]!.querySelector('.cz-ctx__tgrp-tok')?.textContent).toBe('~9.8k');
    expect(heads[1]!.querySelector('.cz-ctx__tgrp-loaded')?.textContent).toBe('已加载 2');
    expect(heads[1]!.querySelector('.cz-ctx__tgrp-tok')?.textContent).toBe('~5.7k');
    expect(el.textContent).not.toContain('未确定');
    // 每组 7 / 4 / 1 个芯片（delegate 整套算一个）
    expect([...el.querySelectorAll('.cz-ctx__tgrp')].map((g) => g.querySelectorAll('.cz-ctx__tchip').length)).toEqual([7, 4, 1]);

    // 芯片精简：不显示 token 与已加载标签；懒加载里已加载的芯片带呼吸点
    const rowOf = (label: string) =>
      [...el.querySelectorAll<HTMLButtonElement>('.cz-ctx__tchip')].find((r) => r.querySelector('.cz-ctx__tchip-name')?.textContent === label)!;
    expect(rowOf('Bash').querySelector('.cz-ctx__item-tokens')).toBeNull();
    expect(rowOf('WebFetch').querySelector('.cz-ctx__tool-tag')).toBeNull();
    expect(rowOf('WebFetch').classList.contains('is-loaded')).toBe(true);
    expect(rowOf('WebFetch').getAttribute('aria-label')).toBe('WebFetch，启用，本会话已加载，已锁定');
    expect(rowOf('Bash').classList.contains('is-loaded')).toBe(false);

    // 每行（含分组头）派发 mouseover(relatedTarget: document.body) 都能显示 .cz-ctx__tip
    vi.useFakeTimers();
    try {
      const hoverEl = (node: Element) => {
        act(() => { node.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })); });
        act(() => { vi.advanceTimersByTime(400); });
        const tip = document.querySelector('.cz-ctx__tip');
        const text = tip?.textContent ?? '';
        act(() => { node.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); });
        return text;
      };
      const resTip = hoverEl(heads[0]!);
      expect(resTip).toContain('每次请求都随提示词发送完整定义');
      expect(resTip).toContain('含委派辅助工具 3 个（在 delegate 详情页里）');
      const defTip = hoverEl(heads[1]!);
      expect(defTip).toContain('ToolSearch');
      expect(defTip).toContain('含委派辅助工具 1 个（在 delegate 详情页里）');
      expect(hoverEl(rowOf('Bash'))).toContain('约 2,600 token（按定义长度从 CLI 合计中分摊的估算）');
      expect(hoverEl(rowOf('WebFetch'))).toContain('懒加载，定义约 590 token（未加载时只占名字）');
      const delTip = hoverEl(rowOf('delegate'));
      expect(delTip).toContain('代表整套 5 个委派工具');
      for (const row of el.querySelectorAll('.cz-ctx__tchip')) {
        expect(hoverEl(row).length).toBeGreaterThan(0);
      }
    } finally {
      vi.useRealTimers();
    }

    // 右键芯片回调 onOpenTool(完整名, 芯片)，不在行内展开 PromptDetail / DelegateAuxList
    const delBtn = rowOf('delegate');
    act(() => { delBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    expect(onOpenTool).toHaveBeenCalledTimes(1);
    expect(onOpenTool).toHaveBeenLastCalledWith('mcp__cosyee__delegate', delBtn);
    expect(el.querySelector('.cz-ctx__aux')).toBeNull();
    expect(el.querySelector('.cz-ctx__prompt')).toBeNull();

    // delegate 停用时：分组 token 合计不再计入委派整套 token
    act(() =>
      root!.render(
        <ContextPanel
          usage={{ ...mockContextUsage, disabledTools: ['WebSearch', 'mcp__cosyee__delegate'] }}
          loading={false}
          onRefresh={() => undefined}
          onCompact={() => undefined}
          onOpenTool={onOpenTool}
          tools={[
            'Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep',
            'WebFetch', 'Monitor', 'SendMessage', 'CustomProbe',
          ]}
        />,
      ),
    );
    const headsOff = [...el.querySelectorAll<HTMLButtonElement>('.cz-ctx__tgrp-head')];
    expect(headsOff[0]!.querySelector('.cz-ctx__tgrp-tok')?.textContent).toBe('~7.4k');
    expect(headsOff[1]!.querySelector('.cz-ctx__tgrp-tok')?.textContent).toBe('~5.5k');

    // 点分组头收起
    click(headsOff[0]);
    expect(headsOff[0]!.getAttribute('aria-expanded')).toBe('false');
  });

  it('无分组模式下所有芯片放在一个不带标签的芯片流里，右键回调 onOpenTool；常驻占用仍在头部摘要', () => {
    const onOpenTool = vi.fn();
    const el = render(
      <ContextPanel
        usage={{ ...mockContextUsage, toolLoad: undefined, toolTokens: [{ name: 'Bash', tokens: 1_200 }] }}
        loading={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        onOpenTool={onOpenTool}
        tools={['Bash', 'Read']}
      />,
    );
    openFold(el, '工具');
    const rows = [...el.querySelectorAll<HTMLButtonElement>('.cz-ctx__tchip')];
    expect(el.querySelector('.cz-ctx__tgrp')).toBeNull();
    expect(el.querySelectorAll('.cz-ctx__tchips')).toHaveLength(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelector('.cz-ctx__item-tokens')).toBeNull();
    expect(el.querySelector('.cz-ctx__cols')).toBeNull();
    const bashBtn = rows[0]!;
    act(() => { bashBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    expect(onOpenTool).toHaveBeenCalledWith('Bash', bashBtn);
    expect(el.querySelector('.cz-ctx__tool-stats')!.textContent).not.toContain('分摊估算');
    // 没有分组头时，定义占用附在统计行里
    expect(el.querySelector('.cz-ctx__tool-stats')!.textContent).toContain('常驻 9.8k');
  });

  it('触屏长按芯片 500ms 打开详情且不切换启用；移动超过 8px 取消；鼠标按住不触发长按', () => {
    vi.useFakeTimers();
    try {
      const onOpenTool = vi.fn();
      const onToolToggle = vi.fn();
      const el = mountTools({ onOpenTool, onToolToggle, tools: [...INIT, 'NotebookEdit'] });
      openFold(el, '工具');
      const chip = toggles(el).find((b) => b.dataset.tool === 'NotebookEdit')!;
      // jsdom 没有原生 PointerEvent：用 MouseEvent 补 pointerType / isPrimary
      const ptr = (type: string, x: number, y: number, pointerType = 'touch') => {
        const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
        Object.defineProperty(ev, 'pointerType', { value: pointerType });
        Object.defineProperty(ev, 'isPrimary', { value: true });
        act(() => { chip.dispatchEvent(ev); });
      };
      const tap = () => act(() => { chip.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

      // 按住不到 500ms 松手：不打开，随后的 click 照常切换
      ptr('pointerdown', 10, 10);
      act(() => { vi.advanceTimersByTime(400); });
      ptr('pointerup', 10, 10);
      tap();
      expect(onOpenTool).not.toHaveBeenCalled();
      expect(onToolToggle).toHaveBeenCalledTimes(1);

      // 按住 500ms：打开详情；松手后的 click 不切换
      ptr('pointerdown', 10, 10);
      act(() => { vi.advanceTimersByTime(500); });
      expect(onOpenTool).toHaveBeenCalledTimes(1);
      expect(onOpenTool).toHaveBeenLastCalledWith('NotebookEdit', chip);
      // 系统长按带出的 contextmenu 不重复打开
      act(() => { chip.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
      ptr('pointerup', 10, 10);
      tap();
      expect(onOpenTool).toHaveBeenCalledTimes(1);
      expect(onToolToggle).toHaveBeenCalledTimes(1);

      // 手指移动超过 8px：取消长按
      ptr('pointerdown', 10, 10);
      ptr('pointermove', 20, 10);
      act(() => { vi.advanceTimersByTime(800); });
      ptr('pointerup', 20, 10);
      expect(onOpenTool).toHaveBeenCalledTimes(1);
      // 移动不超过 8px：仍触发
      ptr('pointerdown', 10, 10);
      ptr('pointermove', 15, 14);
      act(() => { vi.advanceTimersByTime(500); });
      expect(onOpenTool).toHaveBeenCalledTimes(2);
      ptr('pointerup', 15, 14);
      tap();
      expect(onToolToggle).toHaveBeenCalledTimes(1);

      // 鼠标按住不走长按；右键仍直接打开
      ptr('pointerdown', 10, 10, 'mouse');
      act(() => { vi.advanceTimersByTime(800); });
      expect(onOpenTool).toHaveBeenCalledTimes(2);
      ptr('pointerup', 10, 10, 'mouse');
      act(() => { chip.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
      expect(onOpenTool).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('点芯片回调 onToolToggle(名字, 目标状态)；不传回调时芯片 aria-disabled 且点击无效', () => {
    const onToolToggle = vi.fn();
    const el = mountTools({ onToolToggle, tools: [...INIT, 'NotebookEdit'] });
    openFold(el, '工具');
    const chipOf = (name: string) => toggles(el).find((b) => b.dataset.tool === name)!;
    click(chipOf('NotebookEdit'));
    expect(onToolToggle).toHaveBeenLastCalledWith('NotebookEdit', false);
    click(chipOf('WebFetch'));
    expect(onToolToggle).toHaveBeenLastCalledWith('WebFetch', true);
    expect(onToolToggle).toHaveBeenCalledTimes(2);
    act(() => root!.render(<ContextPanel usage={mockContextUsage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} tools={[...INIT, 'NotebookEdit']} />));
    for (const b of toggles(el)) expect(b.getAttribute('aria-disabled')).toBe('true');
    click(chipOf('NotebookEdit'));
    expect(onToolToggle).toHaveBeenCalledTimes(2);
  });

  it('锁定工具芯片带 is-locked 与 aria-disabled 且点击不切换；停用状态的锁定工具点击仍可重新启用', () => {
    const onToolToggle = vi.fn();
    const el = mountTools({ onToolToggle, tools: ['Bash', 'NotebookEdit'] });
    openFold(el, '工具');
    const chipOf = (name: string) => toggles(el).find((b) => b.dataset.tool === name)!;

    const bash = chipOf('Bash');
    expect(bash.classList.contains('is-locked')).toBe(true);
    expect(bash.getAttribute('aria-disabled')).toBe('true');
    expect(bash.querySelector('.cz-ctx__tchip-lock')).not.toBeNull();
    click(bash);
    expect(onToolToggle).not.toHaveBeenCalled();

    const nb = chipOf('NotebookEdit');
    expect(nb.classList.contains('is-locked')).toBe(false);
    expect(nb.getAttribute('aria-disabled')).toBeNull();
    click(nb);
    expect(onToolToggle).toHaveBeenLastCalledWith('NotebookEdit', false);

    const wf = chipOf('WebFetch');
    expect(wf.classList.contains('is-off')).toBe(true);
    expect(wf.classList.contains('is-locked')).toBe(false);
    expect(wf.getAttribute('aria-disabled')).toBeNull();
    click(wf);
    expect(onToolToggle).toHaveBeenLastCalledWith('WebFetch', true);
    expect(onToolToggle).toHaveBeenCalledTimes(2);
  });

  it('没有工具信息且没有停用项时，折叠标题禁用', () => {
    const el = render(<ContextPanel usage={mockContextUsage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} />);
    const fold = [...el.querySelectorAll<HTMLButtonElement>('.cz-ctx__fold')].find((b) => b.textContent?.startsWith('工具'))!;
    expect(fold.disabled).toBe(true);
  });

  it('本会话没收到 init（tools 为空）时，用服务端随上下文下发的 usage.tools', () => {
    const usage = { ...mockContextUsage, tools: ['Bash', 'Read'], disabledTools: ['WebFetch'] };
    const el = render(<ContextPanel usage={usage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} tools={[]} />);
    openFold(el, '工具');
    expect(rowLabels(el)).toEqual(['Bash', 'Read', 'WebFetch']);
    // 悬浮：中文用途；核心工具提示不建议停用；未收录的给兜底说明
    vi.useFakeTimers();
    try {
      const hover = (name: string) => {
        const row = [...el.querySelectorAll('.cz-ctx__tchip')].find((r) => r.querySelector('.cz-ctx__tchip-name')?.textContent === name)!;
        act(() => { row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })); });
        act(() => { vi.advanceTimersByTime(400); });
        const text = document.querySelector('.cz-ctx__tip')?.textContent ?? '';
        act(() => { row.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); });
        return text;
      };
      expect(hover('Bash')).toContain('shell 命令');
      expect(hover('Bash')).toContain('已锁定');
      expect(hover('Bash')).toContain('不能停用');
      expect(hover('WebFetch')).toContain('已停用');
    } finally {
      vi.useRealTimers();
    }
    // 本会话的 init 优先
    act(() => root!.render(<ContextPanel usage={usage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} tools={['Glob']} />));
    expect(rowLabels(el)).toEqual(['Glob', 'WebFetch']);
  });

  it('Cosyee 工具的悬浮提示不带 mcp__cosyee__ 原名，未收录工具也不显示为 MCP', () => {
    const usage: ContextUsage = {
      ...mockContextUsage,
      mcpServers: [
        { name: 'cosyee', status: 'connected', tokens: 900, tools: [{ name: 'delegate', tokens: 900 }, { name: 'custom_tool', tokens: 100 }] },
      ],
    };
    const el = render(
      <ContextPanel
        usage={usage}
        loading={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        tools={['mcp__cosyee__delegate', 'mcp__cosyee__custom_tool']}
      />,
    );
    openFold(el, '工具');
    vi.useFakeTimers();
    try {
      const hover = (name: string) => {
        const row = [...el.querySelectorAll('.cz-ctx__tchip')].find((r) => r.querySelector('.cz-ctx__tchip-name')?.textContent === name)!;
        act(() => { row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })); });
        act(() => { vi.advanceTimersByTime(400); });
        const tip = document.querySelector('.cz-ctx__tip')!;
        const text = tip.textContent ?? '';
        const hasFull = tip.querySelector('.cz-ctx__tip-full') !== null;
        act(() => { row.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); });
        return { text, hasFull };
      };
      const d = hover('delegate');
      expect(d.hasFull).toBe(false);
      expect(d.text).not.toContain('mcp__cosyee__');
      const c = hover('custom_tool');
      expect(c.hasFull).toBe(false);
      expect(c.text).toContain('Cosyee 自带的工具 custom_tool。');
      expect(c.text).not.toContain('MCP');
      expect(c.text).not.toContain('mcp__cosyee__');
    } finally {
      vi.useRealTimers();
    }
  });

  it('不再渲染独立的「智能体」折叠模块', () => {
    const el = render(<ContextPanel usage={mockContextUsage} loading={false} onRefresh={() => undefined} onCompact={() => undefined} />);
    const titles = [...el.querySelectorAll('.cz-ctx__fold-title')].map((t) => t.textContent);
    expect(titles).not.toContain('智能体');
    expect(titles).toEqual(['Skills', '工具', 'MCP', '语音', '自我优化']);
  });
});

describe('ContextPanel 自我优化节', () => {
  it('开启且有对象达阈值时节标题亮圆点，展开显示问题概况，支持切换开关与打开面板', () => {
    const onOpen = vi.fn();
    const onToggle = vi.fn();
    const el = render(
      <ContextPanel
        usage={mockContextUsage}
        loading={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        evolve={{
          summary: {
            enabled: true,
            threshold: 5,
            due: ['skill:cosyee:browser'],
            sourceMode: true,
            targets: [
              { target: 'skill:cosyee:browser', label: '技能: browser', count: 6, severe: false, due: true },
              { target: 'agent:research', label: '子代理: research', count: 2, severe: false, due: false },
            ],
          },
          onOpen,
          onToggle,
        }}
      />,
    );

    const foldBtn = [...el.querySelectorAll<HTMLButtonElement>('.cz-ctx__fold')].find(
      (b) => b.querySelector('.cz-ctx__fold-title')?.textContent === '自我优化',
    )!;
    expect(foldBtn).toBeDefined();
    expect(foldBtn.querySelector('.cz-ctx__fold-dot')).not.toBeNull();
    expect(foldBtn.textContent).toContain('1 项待优化');

    openFold(el, '自我优化');
    const body = el.querySelector('.cz-eset')!;
    expect(body.textContent).toContain('1 个对象达到优化阈值');
    expect(body.textContent).toContain('共 8 次未处理问题');

    const sw = body.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(sw.getAttribute('aria-checked')).toBe('true');
    act(() => sw.click());
    expect(onToggle).toHaveBeenCalledWith(false);

    const openBtn = body.querySelector<HTMLButtonElement>('.cz-eset__open')!;
    expect(openBtn.textContent).toContain('打开面板');
    act(() => openBtn.click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('关闭时标题不亮圆点、隐藏问题概况，仍可点击开关重新开启并打开面板查看已有记录', () => {
    const onOpen = vi.fn();
    const onToggle = vi.fn();
    const el = render(
      <ContextPanel
        usage={mockContextUsage}
        loading={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        evolve={{
          summary: {
            enabled: false,
            threshold: 5,
            due: ['skill:cosyee:browser'],
            sourceMode: false,
            targets: [{ target: 'skill:cosyee:browser', label: '技能: browser', count: 6, severe: false, due: true }],
          },
          onOpen,
          onToggle,
        }}
      />,
    );

    const foldBtn = [...el.querySelectorAll<HTMLButtonElement>('.cz-ctx__fold')].find(
      (b) => b.querySelector('.cz-ctx__fold-title')?.textContent === '自我优化',
    )!;
    expect(foldBtn.querySelector('.cz-ctx__fold-dot')).toBeNull();
    expect(foldBtn.textContent).toContain('已关闭');

    openFold(el, '自我优化');
    const body = el.querySelector('.cz-eset')!;
    expect(body.querySelector('.cz-eset__stat')).toBeNull();
    expect(body.textContent).toContain('已暂停监控');

    const sw = body.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(sw.getAttribute('aria-checked')).toBe('false');
    act(() => sw.click());
    expect(onToggle).toHaveBeenCalledWith(true);

    const openBtn = body.querySelector<HTMLButtonElement>('.cz-eset__open')!;
    expect(openBtn.disabled).toBe(false);
    act(() => openBtn.click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

describe('ContextPanel 工具/子代理生效方式（Part A）', () => {
  it('dirty 时滚动区底部浮起待生效卡片（仅新会话 / 所有会话立即生效 / 放弃修改），标题写改动项数，hasEnable 时补充重建提示', () => {
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    const el = render(
      <ContextPanel
        usage={mockContextUsage}
        loading={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        toolDraft={{ dirty: true, hasEnable: true, count: 3, onCommit, onCancel }}
      />,
    );
    const bar = el.querySelector('.cz-ctx__body > .cz-ctx__draft')!;
    expect(bar).not.toBeNull();
    expect(bar.querySelector('.cz-ctx__draft-title')!.textContent).toBe('3 项修改未生效');
    expect(bar.textContent).toContain('仅新会话：已开的会话不变');
    expect(bar.textContent).toContain('要等会话下次压缩重建后才生效');

    const btn = (label: string) => [...bar.querySelectorAll('button')].find((b) => b.textContent === label)!;
    act(() => btn('仅新会话').click());
    expect(onCommit).toHaveBeenLastCalledWith('new');
    act(() => btn('所有会话立即生效').click());
    expect(onCommit).toHaveBeenLastCalledWith('live');
    act(() => btn('放弃修改').click());
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('改过的工具：工具折叠头显示「N 项未生效」，对应芯片加 is-pending', () => {
    const el = render(
      <ContextPanel
        usage={mockContextUsage}
        loading={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        tools={['Bash', 'Read']}
        toolDraft={{ dirty: true, count: 1, changedTools: ['Read'], onCommit: vi.fn(), onCancel: vi.fn() }}
      />,
    );
    const fold = [...el.querySelectorAll('.cz-ctx__fold')].find((b) => b.querySelector('.cz-ctx__fold-title')?.textContent === '工具')!;
    expect(fold.querySelector('.cz-ctx__fold-extra.is-warn')!.textContent).toBe('1 项未生效');
    if (fold.getAttribute('aria-expanded') === 'false') act(() => (fold as HTMLButtonElement).click());
    expect(el.querySelector('[data-tool="Read"]')!.classList.contains('is-pending')).toBe(true);
    expect(el.querySelector('[data-tool="Bash"]')!.classList.contains('is-pending')).toBe(false);
  });

  it('profileStale 时显示「本会话仍使用修改前的设置」横幅与「应用到本会话」按钮', () => {
    const onApplySession = vi.fn();
    const el = render(
      <ContextPanel
        usage={{ ...mockContextUsage, profileStale: true }}
        loading={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        toolDraft={{ dirty: false, onCommit: vi.fn(), onCancel: vi.fn(), onApplySession }}
      />,
    );
    const banner = el.querySelector('.cz-ctx__stale-banner')!;
    expect(banner).not.toBeNull();
    expect(banner.textContent).toContain('本会话仍使用修改前的设置');
    const applyBtn = banner.querySelector<HTMLButtonElement>('button')!;
    expect(applyBtn.textContent).toBe('应用到本会话');
    act(() => applyBtn.click());
    expect(onApplySession).toHaveBeenCalledTimes(1);
  });

  it('inactive 工具在悬浮提示里显示「已停用，压缩后释放」与仍占用的 token，行内不再显示；resetPending 时工具区显示重建提示', () => {
    const usage: ContextUsage = {
      ...mockContextUsage,
      disabledTools: ['WebSearch'],
      resetPending: true,
      toolTokens: [
        { name: 'Bash', tokens: 1200 },
        { name: 'WebSearch', tokens: 850, inactive: true },
      ],
    };
    const el = render(
      <ContextPanel
        usage={usage}
        loading={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        tools={['Bash', 'WebSearch']}
      />,
    );
    openFold(el, '工具');
    expect(el.querySelector('.cz-ctx__note--pending')?.textContent).toContain('部分修改将在下次压缩后重建会话时生效');
    const wsRow = [...el.querySelectorAll('.cz-ctx__tchip')].find((r) => r.querySelector('.cz-ctx__tchip-name')?.textContent === 'WebSearch')!;
    expect(wsRow.querySelector('.cz-ctx__tool-tag')).toBeNull();
    // 停用但压缩后才释放：虚线停用样式 + 琥珀色状态点，aria-label 写明状态
    expect(wsRow.classList.contains('is-off')).toBe(true);
    expect(wsRow.classList.contains('is-inactive')).toBe(true);
    expect(wsRow.querySelector('.cz-ctx__tchip-dot')).not.toBeNull();
    expect(wsRow.getAttribute('aria-label')).toBe('WebSearch，已停用，压缩后释放');
    expect(wsRow.querySelector('.cz-ctx__item-tokens')).toBeNull();
    vi.useFakeTimers();
    try {
      act(() => { wsRow.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })); });
      act(() => { vi.advanceTimersByTime(400); });
      const tipText = document.querySelector('.cz-ctx__tip')?.textContent ?? '';
      expect(tipText).toContain('已停用，压缩后释放');
      expect(tipText).toContain('850');
    } finally {
      vi.useRealTimers();
    }
  });

  it('非 Claude 会话（showClaudeControls=false, toolTokensKnown=false）渲染可管理工具芯片并显示「定义占用未知」，锁定与固定内置不可停用，可选工具可点击切换', () => {
    const onToolToggle = vi.fn();
    const usage: ContextUsage = {
      ...mockContextUsage,
      categories: [],
      deferred: [],
      mcpTools: [],
      toolTokensKnown: false,
      toolTokens: [],
      tools: ['read_file', 'ask_question', 'EnterPlanMode'],
      disabledTools: [],
      toolCatalog: {
        read_file: { source: 'builtin', lockedReason: 'essential', active: true },
        ask_question: { source: 'builtin', lockedReason: 'fixed_builtin', active: true },
        EnterPlanMode: { source: 'cosyee', active: true },
      },
    };
    const el = render(
      <ContextPanel
        usage={usage}
        loading={false}
        showClaudeControls={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        onToolToggle={onToolToggle}
      />,
    );
    openFold(el, '工具');
    const statsText = el.querySelector('.cz-ctx__tool-stats')?.textContent ?? '';
    expect(statsText).toContain('定义占用未知');
    expect(statsText).not.toMatch(/定义占用\s*0\b/);

    const chip = (name: string) => el.querySelector<HTMLButtonElement>(`[data-tool="${name}"]`)!;
    // 核心必需工具与 CLI 固定内置工具锁定不可停用
    expect(chip('read_file').getAttribute('aria-disabled')).toBe('true');
    expect(chip('ask_question').getAttribute('aria-disabled')).toBe('true');
    act(() => chip('read_file').click());
    act(() => chip('ask_question').click());
    expect(onToolToggle).not.toHaveBeenCalled();

    // 可选工具可点击切换
    expect(chip('EnterPlanMode').getAttribute('aria-disabled')).toBeNull();
    act(() => chip('EnterPlanMode').click());
    expect(onToolToggle).toHaveBeenCalledWith('EnterPlanMode', false);
  });

  it('liveDisabled / bootTools / runningTools / toolGateAlert 正确呈现实时状态与 role="alert" 网关提示', () => {
    const usage: ContextUsage = {
      ...mockContextUsage,
      toolTokensKnown: false,
      tools: ['read_file', 'EnterPlanMode', 'mcp__cosyee__confirm_intent'],
      disabledTools: ['EnterPlanMode'],
      liveDisabled: ['EnterPlanMode'],
      bootTools: ['read_file', 'EnterPlanMode'],
      runningTools: ['read_file'],
      toolGateAlert: '主会话 Hook 网关失联，已按 fail-closed 拦截',
      toolCatalog: {
        read_file: { source: 'builtin', lockedReason: 'essential', active: true },
        EnterPlanMode: { source: 'cosyee', active: false },
        mcp__cosyee__confirm_intent: { source: 'cosyee', active: true },
      },
    };
    const el = render(
      <ContextPanel
        usage={usage}
        loading={false}
        showClaudeControls={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        onToolToggle={vi.fn()}
      />,
    );
    openFold(el, '工具');
    const alert = el.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('主会话 Hook 网关失联');

    const chip = (name: string) => el.querySelector<HTMLButtonElement>(`[data-tool="${name}"]`)!;
    expect(chip('EnterPlanMode').getAttribute('aria-label')).toContain('已停用，压缩后释放');
    expect(chip('mcp__cosyee__confirm_intent').getAttribute('aria-label')).toContain('待启用，压缩重建后加载');
    expect(chip('read_file').getAttribute('aria-label')).toContain('调用执行中');
  });

  it('草稿浮动栏在有 sessionId 时同时提供四个操作按钮，点击「仅本会话」调用 onCommit("session")', () => {
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    const el = render(
      <ContextPanel
        sessionId="sess-123"
        usage={mockContextUsage}
        loading={false}
        onRefresh={() => undefined}
        onCompact={() => undefined}
        toolDraft={{ dirty: true, count: 2, onCommit, onCancel }}
      />,
    );
    const bar = el.querySelector('.cz-ctx__body > .cz-ctx__draft')!;
    const labels = [...bar.querySelectorAll('button')].map((b) => b.textContent);
    expect(labels).toEqual(['仅新会话', '仅本会话', '所有会话立即生效', '放弃修改']);

    const sessionBtn = [...bar.querySelectorAll('button')].find((b) => b.textContent === '仅本会话')!;
    act(() => sessionBtn.click());
    expect(onCommit).toHaveBeenCalledWith('session');
  });
});

describe('ContextPanel 新引擎与新功能', () => {
  const props = { loading: false, onRefresh: () => undefined, onCompact: () => undefined };
  const titles = (el: HTMLElement) => [...el.querySelectorAll('.cz-ctx__fold-title')].map((t) => t.textContent);

  it('没有上下文数据时也能看到新功能开关与虚拟机与网络', () => {
    const el = render(<ContextPanel {...props} usage={null} featureSection={<i>开关</i>} networkSection={<i>网络</i>} />);
    const global = el.querySelector('[aria-label="全局设置"]')!;
    expect(global.textContent).toContain('开关');
    expect(el.querySelector('.cz-ctx__prefs')?.lastElementChild?.textContent).toBe('网络');
    act(() => root!.unmount());
    el.remove();
    const alone = render(<ContextPanel {...props} usage={null} networkSection={<i>仅网络</i>} />);
    expect(alone.querySelector('[aria-label="全局设置"]')?.textContent).toContain('仅网络');
  });

  it('引擎内容放在本会话，开关与虚拟机与网络放在全局设置末尾', () => {
    const el = render(<ContextPanel {...props} usage={mockContextUsage} featureSection={<i>开关</i>} networkSection={<i>网络</i>} enginePanel={<i>出口</i>} />);
    expect(el.querySelector('[aria-label="本会话"]')?.textContent).toContain('出口');
    const prefs = el.querySelector('.cz-ctx__prefs')!;
    const children = [...prefs.children].map((c) => c.textContent);
    expect(children.slice(-2)).toEqual(['开关', '网络']);
  });

  it('仅在引擎不支持旧工具管理时替换只读列表，没有工具也能展开', () => {
    const resourcePanel = <i>策略</i>;
    const managed = render(<ContextPanel {...props} usage={mockContextUsage} resourcePanel={resourcePanel} />);
    openFold(managed, '工具');
    expect(managed.textContent).not.toContain('策略');
    act(() => root!.unmount());
    managed.remove();
    const usage: ContextUsage = { ...mockContextUsage, toolsManaged: false, tools: [], disabledTools: [] };
    const el = render(<ContextPanel {...props} usage={usage} tools={[]} resourcePanel={resourcePanel} />);
    expect(titles(el)).toContain('工具与 Skill');
    expect(el.textContent).not.toContain('策略');
    openFold(el, '工具与 Skill');
    expect(el.textContent).toContain('策略');
  });
});
