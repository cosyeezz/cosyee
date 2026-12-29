// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { PendingPrompt } from '@cosyee/shared';
import { PromptBar, wantPromptAutoHold, type InlinePrompt } from './PromptBar';
import { PromptPanel } from './PromptPanel';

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

describe('PromptBar 仅处理意图确认', () => {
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

  it.each([true, false])('旧计划不挂操作条、定时器或账号菜单，stale=%s', stale => {
    const timer = vi.spyOn(window, 'setInterval');
    try {
      const m = mountBar(plan({ stale }), { onPauseToggle: vi.fn() });
      expect(m.host.childElementCount).toBe(0);
      expect(timer).not.toHaveBeenCalled();
      expect(m.onReply).not.toHaveBeenCalled();
    } finally {
      timer.mockRestore();
    }
  });

  it('计划永不自动 hold；意图随引用、划词暂停，compact 仍随打字暂停', () => {
    expect(wantPromptAutoHold('plan', false, true, true)).toBe(false);
    expect(wantPromptAutoHold('intent', false)).toBe(false);
    expect(wantPromptAutoHold('intent', true, true)).toBe(true);
    expect(wantPromptAutoHold('intent', true, false, true)).toBe(true);
    expect(wantPromptAutoHold('compact', false)).toBe(true);
    expect(wantPromptAutoHold('compact', true)).toBe(false);
  });
});
