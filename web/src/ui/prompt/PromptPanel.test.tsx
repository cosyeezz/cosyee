// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { PendingPrompt } from '@cosyee/shared';
import { PromptBar, wantPromptAutoHold, type InlinePrompt } from './PromptBar';
import { PromptPanel, type PlanAccountMenu } from './PromptPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

function mountPanel(items: PendingPrompt[]) {
  const onReply = vi.fn();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<PromptPanel items={items} onReply={onReply} />));
  const btn = (text: string) => [...host!.querySelectorAll('button')].find((b) => b.textContent?.includes(text))!;
  const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
  const type = (el: HTMLInputElement | HTMLTextAreaElement, v: string) =>
    act(() => {
      const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  return { onReply, btn, click, type, host: host! };
}

interface BarExtra {
  more?: number;
  onPauseToggle?: (id: string, paused: boolean) => void;
  onLocate?: (p: InlinePrompt) => void;
  onHandoff?: (id: string, account?: string) => Promise<void>;
  accountMenu?: PlanAccountMenu;
  onSwitchApprove?: (id: string, account: string) => Promise<void>;
  onCardHold?: (hold: boolean) => void;
}

function mountBar(prompt: InlinePrompt, extra: BarExtra = {}) {
  const onReply = vi.fn();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <PromptBar
        prompt={prompt}
        more={extra.more}
        onReply={onReply}
        onPauseToggle={extra.onPauseToggle}
        onLocate={extra.onLocate}
        onHandoff={extra.onHandoff}
        accountMenu={extra.accountMenu}
        onSwitchApprove={extra.onSwitchApprove}
        onCardHold={extra.onCardHold}
      />,
    ),
  );
  const btn = (text: string) => [...host!.querySelectorAll('button')].find((b) => b.textContent?.includes(text))!;
  const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
  return { onReply, btn, click, host: host! };
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

const single: PendingPrompt = {
  kind: 'question', id: 'p1', at: 1,
  questions: [{ question: '选哪个？', options: [{ label: '甲', description: 'a' }, { label: '乙' }] }],
};

describe('PromptPanel 提问与压缩', () => {
  it('单问单选：点选项直接提交', () => {
    const m = mountPanel([single]);
    m.click(m.btn('乙'));
    expect(m.onReply).toHaveBeenCalledWith('p1', { kind: 'answer', answers: { '选哪个？': '乙' } });
  });

  it('多选 + 其他：用 ", " 连接', () => {
    const m = mountPanel([{ kind: 'question', id: 'p2', at: 1, questions: [{ question: '要啥？', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }] }]);
    const submit = m.btn('提交') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    m.click(m.btn('A'));
    m.click(m.btn('B'));
    m.type(m.host.querySelector('input')!, '自定义');
    expect(submit.disabled).toBe(false);
    m.click(submit);
    expect(m.onReply).toHaveBeenCalledWith('p2', { kind: 'answer', answers: { '要啥？': 'A, B, 自定义' } });
  });

  it('单选里输入其他会替换选项；多个问题需全部作答', () => {
    const m = mountPanel([{ kind: 'question', id: 'p3', at: 1, questions: [
      { question: 'Q1', options: [{ label: 'x' }] }, { question: 'Q2', options: [{ label: 'y' }] }] }]);
    m.click(m.btn('x'));
    const submit = m.btn('提交') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    m.type(m.host.querySelectorAll('input')[1]!, '我的');
    m.click(submit);
    expect(m.onReply).toHaveBeenCalledWith('p3', { kind: 'answer', answers: { Q1: 'x', Q2: '我的' } });
  });

  it('数字键选择第一个问题的选项', () => {
    const m = mountPanel([single]);
    act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true })); });
    expect(m.onReply).toHaveBeenCalledWith('p1', { kind: 'answer', answers: { '选哪个？': '甲' } });
  });

  it('跳过 + 还有 n 个待处理', () => {
    const m = mountPanel([single, { ...single, id: 'p9' }]);
    expect(m.host.textContent).toContain('还有 1 个待处理');
    m.click(m.btn('跳过'));
    expect(m.onReply).toHaveBeenCalledWith('p1', { kind: 'skip' });
  });

  it('stale 问答卡显示「重启前未确认」标签且仍可正常作答', () => {
    const m = mountPanel([{ ...single, stale: true }]);
    expect(m.host.querySelector('.cz-prompt__stale')?.textContent).toBe('重启前未确认');
    m.click(m.btn('甲'));
    expect(m.onReply).toHaveBeenCalledWith('p1', { kind: 'answer', answers: { '选哪个？': '甲' } });
  });

  it('忽略 intent 与 plan（改由 PromptBlock + PromptBar 渲染）', () => {
    const m = mountPanel([
      { kind: 'intent', id: 'i1', understanding: '理解', at: 1, seconds: 60, deadline: Date.now() + 60_000, held: false },
      { kind: 'plan', id: 'pl', plan: '# 计划', at: 1 },
    ]);
    expect(m.host.querySelector('.cz-prompt')).toBeNull();
  });

  it('发送前压缩卡：订阅百分比、订阅兜底按 API 折算、API 美元与无 handoff 时隐藏「新会话执行」', () => {
    const sub = mountPanel([
      {
        kind: 'compact',
        id: 'c1',
        at: 1,
        seconds: 45,
        deadline: Date.now() + 30_000,
        held: false,
        usedTokens: 142_000,
        billing: 'subscription',
        options: {
          check: { usd: 0.92, percent: 6.4, window: 'session' },
          direct: { usd: 0.78, percent: 5.4, window: 'session' },
          handoff: { usd: 0.72, percent: 5.0, window: 'session' },
        },
      },
    ]);
    expect(sub.host.querySelector('[aria-label="发送前压缩选择"]')).toBeTruthy();
    expect(sub.host.textContent).toContain('缓存已过期，压缩前选一下');
    expect(sub.host.textContent).toContain('上下文约 14.2 万，压缩需要重读一遍');
    expect(sub.host.textContent).toContain('约 6.4%');
    expect(sub.host.textContent).toContain('约 5.4%');
    expect(sub.host.textContent).toContain('约 5%');
    expect(sub.host.textContent).not.toContain('按 API 价折算');
    sub.click(sub.btn('先整理再压缩'));
    expect(sub.onReply).toHaveBeenCalledWith('c1', { kind: 'compactChoice', choice: 'check' });
    sub.click(sub.btn('直接压缩'));
    expect(sub.onReply).toHaveBeenCalledWith('c1', { kind: 'compactChoice', choice: 'direct' });
    sub.click(sub.btn('新会话执行'));
    expect(sub.onReply).toHaveBeenCalledWith('c1', { kind: 'compactChoice', choice: 'handoff' });

    act(() => root?.unmount());
    host?.remove();

    const fallback = mountPanel([
      {
        kind: 'compact',
        id: 'c2',
        at: 1,
        seconds: 0,
        deadline: null,
        held: false,
        usedTokens: 100_000,
        billing: 'subscription',
        options: {
          check: { usd: 0.85, percent: null },
          direct: { usd: 0.71, percent: null },
        },
      },
    ]);
    expect(fallback.host.textContent).toContain('按 API 价折算');
    expect(fallback.host.textContent).toContain('约 $0.85');
    expect(fallback.host.textContent).not.toContain('新会话执行');

    act(() => root?.unmount());
    host?.remove();

    const kiro = mountPanel([
      {
        kind: 'compact',
        id: 'c3',
        at: 1,
        seconds: 0,
        deadline: null,
        held: false,
        usedTokens: 80_000,
        billing: 'other',
        options: {
          check: { usd: null, percent: null },
          direct: { usd: null, percent: null },
        },
      },
    ]);
    expect(kiro.host.textContent).toContain('—');
    expect(kiro.host.textContent).not.toContain('按 API 价折算');
  });
});

describe('PromptBar 意图确认与计划审批操作条', () => {
  const intent = (over: Partial<Extract<PendingPrompt, { kind: 'intent' }>> = {}): InlinePrompt => ({
    kind: 'intent',
    id: 'i1',
    toolUseId: 'tu_i1',
    understanding: '要做的是：**把列表改成卡片**',
    at: 1,
    seconds: 60,
    deadline: Date.now() + 42_000,
    held: false,
    ...over,
  });

  const plan = (over: Partial<Extract<PendingPrompt, { kind: 'plan' }>> = {}): InlinePrompt => ({
    kind: 'plan',
    id: 'pl',
    toolUseId: 'tu_pl',
    plan: '# 计划\n\n- 步骤一',
    planFilePath: 'C:/x/plan.md',
    at: 1,
    seconds: 180,
    deadline: Date.now() + 125_000,
    held: false,
    ...over,
  });

  it('意图确认：显示倒计时与进度线，点「对，继续」回传 intentConfirm，点标签定位', () => {
    const onPauseToggle = vi.fn();
    const onLocate = vi.fn();
    const p = intent();
    const m = mountBar(p, { onPauseToggle, onLocate, more: 2 });
    expect(m.host.querySelector('.cz-prompt-bar__kind')?.textContent).toBe('意图确认');
    expect(m.host.querySelector('[aria-label="意图确认操作"]')).toBeTruthy();
    expect(m.host.querySelector('.cz-prompt-bar__track')).toBeTruthy();
    expect(m.host.querySelector('.cz-prompt-bar__time')?.textContent).toMatch(/4[12] 秒后自动确认/);
    expect(m.host.querySelector('.cz-prompt-bar__more')?.textContent).toContain('还有 2 个');
    m.click(m.host.querySelector('.cz-prompt-bar__label')!);
    expect(onLocate).toHaveBeenCalledWith(p);
    m.click(m.btn('暂停'));
    expect(onPauseToggle).toHaveBeenCalledWith('i1', true);
    m.click(m.btn('对，继续'));
    expect(m.onReply).toHaveBeenCalledWith('i1', { kind: 'intentConfirm' });
  });

  it('手动暂停态显示「已暂停 · 剩 …」和「继续」按钮，点击触发恢复', () => {
    const onPauseToggle = vi.fn();
    const m = mountBar(intent({ held: true, paused: true, deadline: null, remainingMs: 48_000 }), { onPauseToggle });
    expect(m.host.querySelector('.cz-prompt-bar')?.classList.contains('is-paused')).toBe(true);
    expect(m.host.querySelector('.cz-prompt-bar__time')?.textContent).toBe('已暂停 · 剩 0:48');
    const resumeBtn = m.btn('继续');
    expect(resumeBtn.getAttribute('aria-pressed')).toBe('true');
    m.click(resumeBtn);
    expect(onPauseToggle).toHaveBeenCalledWith('i1', false);
  });

  it('stale 计划无倒计时：不显示进度线和暂停按钮，仍可批准并执行', () => {
    const onPauseToggle = vi.fn();
    const m = mountBar(plan({ stale: true, seconds: undefined, deadline: undefined, held: undefined }), { onPauseToggle });
    expect(m.host.querySelector('.cz-prompt-bar__track')).toBeNull();
    expect([...m.host.querySelectorAll('button')].some((b) => b.textContent?.includes('暂停'))).toBe(false);
    expect(m.host.querySelector('.cz-prompt-bar__time')?.textContent).toBe('重启前未确认，不会自动批准');
    m.click(m.btn('批准并执行'));
    expect(m.onReply).toHaveBeenCalledWith('pl', { kind: 'approve' });
  });

  it('计划带倒计时：超过一分钟按 分:秒 显示「后自动批准」', () => {
    const m = mountBar(plan());
    expect(m.host.querySelector('.cz-prompt-bar__time')?.textContent).toMatch(/2:0[45]后自动批准/);
  });

  it('计划新会话执行：进行中禁用按钮并触发 onCardHold，失败后恢复并显示原因', async () => {
    let fail!: (e: Error) => void;
    const onHandoff = vi.fn(() => new Promise<void>((_ok, f) => { fail = f; }));
    const onCardHold = vi.fn();
    const m = mountBar(plan(), { onHandoff, onCardHold });
    const btn = m.btn('新会话执行') as HTMLButtonElement;
    m.click(btn);
    expect(onHandoff).toHaveBeenCalledWith('pl');
    expect(onCardHold).toHaveBeenLastCalledWith(true);
    for (const name of ['新会话执行', '批准并执行']) expect((m.btn(name) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { fail(new Error('计划请求已失效')); });
    expect((m.btn('新会话执行') as HTMLButtonElement).disabled).toBe(false);
    expect(onCardHold).toHaveBeenLastCalledWith(false);
    expect(m.host.querySelector('[role="alert"]')?.textContent).toContain('计划请求已失效');
    expect(m.onReply).not.toHaveBeenCalled();
  });

  const accountMenu = (): PlanAccountMenu => ({
    from: { id: 'acc1', label: '账号一' },
    targets: [
      { id: 'acc2', label: '账号二', quota: null, disabled: false },
      { id: 'acc3', label: '账号三', quota: undefined, disabled: true, note: '登录已过期' },
    ],
    onOpen: vi.fn(),
  });
  const dialogBtn = (text: string) =>
    [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;
  const dialogRadio = (text: string) =>
    [...document.querySelectorAll('[role="dialog"] [role="radio"]')].find((r) => r.textContent?.includes(text)) as HTMLButtonElement | undefined;
  const pick = (m: ReturnType<typeof mountBar>, text: string) => {
    m.click(m.btn('选择账号'));
    m.click(dialogRadio(text)!);
    m.click(dialogBtn('选择')!);
  };

  it('计划选择账号：选完后不立即切换，点「批准并执行」调 onSwitchApprove，点「新会话执行」带账号', async () => {
    let ok!: () => void;
    const onSwitchApprove = vi.fn(() => new Promise<void>((r) => { ok = r; }));
    const onHandoff = vi.fn(async () => {});
    const onCardHold = vi.fn();
    const menu = accountMenu();
    const m = mountBar(plan(), { onHandoff, onSwitchApprove, accountMenu: menu, onCardHold });
    pick(m, '账号二');
    expect(menu.onOpen).toHaveBeenCalledTimes(1);
    expect(m.btn('账号：账号二')).toBeDefined();
    expect(onSwitchApprove).not.toHaveBeenCalled();

    m.click(m.btn('批准并执行'));
    expect(onSwitchApprove).toHaveBeenCalledWith('pl', 'acc2');
    expect(m.onReply).not.toHaveBeenCalled();
    expect((m.btn('批准并执行') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { ok(); });
    expect((m.btn('批准并执行') as HTMLButtonElement).disabled).toBe(false);

    m.click(m.btn('新会话执行'));
    expect(onHandoff).toHaveBeenCalledWith('pl', 'acc2');
  });

  it('打字不再触发 intent/plan 的自动 hold，compact 仍随打字暂停', () => {
    for (const kind of ['intent', 'plan'] as const) {
      expect(wantPromptAutoHold(kind, true, true, false)).toBe(true);
      expect(wantPromptAutoHold(kind, true, false, true)).toBe(true);
      expect(wantPromptAutoHold(kind, true, false, false, true)).toBe(true);
      expect(wantPromptAutoHold(kind, true, false, false, false)).toBe(false);
    }
    expect(wantPromptAutoHold('intent', false, false)).toBe(false);
    expect(wantPromptAutoHold('plan', false, false)).toBe(false);
    expect(wantPromptAutoHold('compact', false, false)).toBe(true);
    expect(wantPromptAutoHold('plan', true, true)).toBe(true);
    expect(wantPromptAutoHold('compact', true, false)).toBe(false);
  });
});
