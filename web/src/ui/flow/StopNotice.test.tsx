// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { StopInfo } from '@cosyee/shared';
import { StopNotice, type StopNoticeProps } from './StopNotice';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  vi.useRealTimers();
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

async function mount(props: StopNoticeProps) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(<StopNotice {...props} />));
}

const click = async (el: Element) => act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
const buttons = () => [...host!.querySelectorAll<HTMLButtonElement>('button')];

describe('StopNotice', () => {
  it('waiting（rate_limit）：显示倒计时与两个按钮，点击触发对应回调', async () => {
    const now = new Date(2026, 10, 24, 14, 0, 0).getTime();
    const retryAt = now + 2 * 60_000 + 30_000;
    const onRetryNow = vi.fn();
    const onRetryCancel = vi.fn();
    const stop: StopInfo = {
      kind: 'rate_limit',
      reason: "You've hit your 5-hour limit · resets 9pm",
      retryAt,
      attempts: 0,
      state: 'waiting',
      at: now,
    };

    await mount({ stop, onRetryNow, onRetryCancel, now });
    expect(host!.textContent).toContain('已达额度上限 · 2 分 30 秒后自动重试');
    expect(host!.querySelector('.cz-flow__stop-text')?.getAttribute('title')).toBe(stop.reason);

    const btns = buttons();
    expect(btns.map((b) => b.textContent)).toEqual(['立即重试', '取消']);
    await click(btns[0]);
    await click(btns[1]);
    expect(onRetryNow).toHaveBeenCalledTimes(1);
    expect(onRetryCancel).toHaveBeenCalledTimes(1);
  });

  it('waiting（transient）：秒级与分秒倒计时，每秒自动刷新直至即将自动重试', async () => {
    vi.useFakeTimers();
    const base = new Date(2026, 10, 24, 14, 0, 0).getTime();
    vi.setSystemTime(base);
    const stop: StopInfo = {
      kind: 'transient',
      reason: 'API Error: 529 overloaded',
      retryAt: base + 61_000,
      attempts: 1,
      state: 'waiting',
      at: base,
    };

    await mount({ stop, onRetryNow: vi.fn(), onRetryCancel: vi.fn() });
    expect(host!.textContent).toContain('请求异常中断 · 1 分 1 秒后自动重试（第 2 次）');

    await act(async () => { vi.advanceTimersByTime(2_000); });
    expect(host!.textContent).toContain('请求异常中断 · 59 秒后自动重试（第 2 次）');

    await act(async () => { vi.advanceTimersByTime(59_000); });
    expect(host!.textContent).toContain('请求异常中断 · 即将自动重试（第 2 次）');
  });

  it('stopped：显示原因（title 为全文）与「重试」按钮', async () => {
    const onRetryNow = vi.fn();
    const stop: StopInfo = {
      kind: 'fatal',
      reason: 'Prompt is too long\n请压缩上下文后重试',
      attempts: 0,
      state: 'stopped',
      at: Date.now(),
    };

    await mount({ stop, onRetryNow, onRetryCancel: vi.fn() });
    const textEl = host!.querySelector('.cz-flow__stop-text')!;
    expect(textEl.textContent).toBe('Prompt is too long 请压缩上下文后重试');
    expect(textEl.getAttribute('title')).toBe(stop.reason);
    const btns = buttons();
    expect(btns.map((b) => b.textContent)).toEqual(['重试']);
    await click(btns[0]);
    expect(onRetryNow).toHaveBeenCalledTimes(1);
  });

  it('gave_up：显示多次自动重试失败 + 原因 + 重试按钮', async () => {
    const stop: StopInfo = {
      kind: 'transient',
      reason: '503 Service Unavailable',
      attempts: 3,
      state: 'gave_up',
      at: Date.now(),
    };

    await mount({ stop, onRetryNow: vi.fn() });
    expect(host!.textContent).toContain('多次自动重试失败 · 503 Service Unavailable');
    expect(buttons().map((b) => b.textContent)).toEqual(['重试']);
  });

  it('retrying：显示「正在自动重试」进行态，不渲染操作按钮', async () => {
    const stop: StopInfo = {
      kind: 'rate_limit',
      reason: 'limit',
      attempts: 1,
      state: 'retrying',
      at: Date.now(),
    };

    await mount({ stop, onRetryNow: vi.fn(), onRetryCancel: vi.fn() });
    const el = host!.querySelector('.cz-flow__stop.is-retrying');
    expect(el).not.toBeNull();
    expect(el?.getAttribute('aria-busy')).toBe('true');
    expect(host!.textContent).toContain('正在自动重试');
    expect(buttons()).toHaveLength(0);
  });

  it('retrying（transient）：显示「正在自动重试」与重试次数', async () => {
    const stop: StopInfo = {
      kind: 'transient',
      reason: '529',
      attempts: 2,
      state: 'retrying',
      at: Date.now(),
    };

    await mount({ stop, onRetryNow: vi.fn(), onRetryCancel: vi.fn() });
    expect(host!.textContent).toContain('正在自动重试（第 2 次）');
    expect(buttons()).toHaveLength(0);
  });

  it('stopped（interrupted）：显示重启中断文案与「重试」按钮，点击触发 onRetryNow', async () => {
    const onRetryNow = vi.fn();
    const stop: StopInfo = {
      kind: 'interrupted',
      reason: '服务重启，这一轮没有执行完',
      attempts: 0,
      state: 'stopped',
      at: Date.now(),
    };

    await mount({ stop, onRetryNow, onRetryCancel: vi.fn() });
    expect(host!.querySelector('.cz-flow__stop.is-stopped.is-interrupted')).not.toBeNull();
    expect(host!.querySelector('.cz-flow__stop-text')?.textContent).toBe('服务重启，这一轮没有执行完');
    const btns = buttons();
    expect(btns.map((b) => b.textContent)).toEqual(['重试']);
    await click(btns[0]);
    expect(onRetryNow).toHaveBeenCalledTimes(1);
  });

  it('stopped（interrupted 无 reason）：兜底显示默认重启中断文案', async () => {
    const stop: StopInfo = {
      kind: 'interrupted',
      reason: '   ',
      attempts: 0,
      state: 'stopped',
      at: Date.now(),
    };

    await mount({ stop, onRetryNow: vi.fn() });
    expect(host!.querySelector('.cz-flow__stop-text')?.textContent).toBe('服务重启，这一轮没有执行完');
  });

  it('waiting（interrupted）：沿用 transient 的异常中断倒计时文案', async () => {
    const now = new Date(2026, 10, 24, 14, 0, 0).getTime();
    const retryAt = now + 5 * 60_000;
    const stop: StopInfo = {
      kind: 'interrupted',
      reason: '服务重启',
      retryAt,
      attempts: 0,
      state: 'waiting',
      at: now,
    };

    await mount({ stop, onRetryNow: vi.fn(), onRetryCancel: vi.fn(), now });
    expect(host!.textContent).toContain('请求异常中断 · 5 分 0 秒后自动重试（第 1 次）');
  });
});

describe('StopNotice 交给新会话与到点后动作', () => {
  const now = new Date(2026, 10, 24, 14, 0, 0).getTime();
  const waiting: StopInfo = { kind: 'rate_limit', reason: 'limit', retryAt: now + 90_000, attempts: 0, state: 'waiting', at: now };
  const select = () => host!.querySelector<HTMLSelectElement>('select');
  const change = async (el: HTMLSelectElement, value: string) =>
    act(async () => {
      el.value = value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });

  it('额度倒计时：一行显示重置倒计时、到点后下拉与四个按钮', async () => {
    await mount({ stop: waiting, onRetryNow: vi.fn(), onRetryCancel: vi.fn(), onHandoff: vi.fn(), onResetAction: vi.fn(), now });
    expect(host!.querySelector('.cz-flow__stop-text')?.textContent).toBe('已达额度上限 · 1 分 30 秒后重置');
    expect(host!.textContent).toContain('到点后');
    expect(select()?.value).toBe('retry');
    expect([...select()!.options].map((o) => o.textContent)).toEqual(['自动重试', '原账号开新会话继续']);
    expect(buttons().map((b) => b.textContent)).toEqual(['立即重试', '交给新会话…', '取消']);
    expect(host!.querySelector('.cz-flow__stop-sub')).toBeNull();
  });

  it('下拉切到「原账号开新会话继续」：调用 onResetAction 并显示说明小字', async () => {
    const onResetAction = vi.fn();
    await mount({ stop: waiting, onRetryNow: vi.fn(), onRetryCancel: vi.fn(), onResetAction, handoffSummary: '整理 工作·Opus → 新会话 工作·Sonnet', now });
    await change(select()!, 'handoff');
    expect(onResetAction).toHaveBeenCalledWith('handoff');
    expect(host!.querySelector('.cz-flow__stop-sub')?.textContent).toBe('整理 工作·Opus → 新会话 工作·Sonnet');
    await change(select()!, 'retry');
    expect(onResetAction).toHaveBeenLastCalledWith('retry');
    expect(host!.querySelector('.cz-flow__stop-sub')).toBeNull();
  });

  it('当前值取 stop.onReset；设置失败时下拉退回原值', async () => {
    const onResetAction = vi.fn(() => Promise.reject(new Error('400')));
    await mount({ stop: { ...waiting, onReset: 'handoff' }, onResetAction, handoffSummary: '整理 A·X → 新会话 A·Y', now });
    expect(select()?.value).toBe('handoff');
    expect(host!.querySelector('.cz-flow__stop-sub')).not.toBeNull();
    await change(select()!, 'retry');
    expect(select()?.value).toBe('handoff');
  });

  it('stopped / gave_up：只有重试与交给新会话', async () => {
    const onHandoff = vi.fn();
    await mount({ stop: { ...waiting, state: 'stopped', retryAt: undefined }, onRetryNow: vi.fn(), onRetryCancel: vi.fn(), onHandoff, onResetAction: vi.fn(), now });
    expect(buttons().map((b) => b.textContent)).toEqual(['重试', '交给新会话…']);
    expect(select()).toBeNull();
    await click(buttons()[1]);
    expect(onHandoff).toHaveBeenCalledTimes(1);
    act(() => root?.unmount());
    host?.remove();
    await mount({ stop: { kind: 'transient', reason: '503', attempts: 3, state: 'gave_up', at: now }, onRetryNow: vi.fn(), onHandoff });
    expect(buttons().map((b) => b.textContent)).toEqual(['重试', '交给新会话…']);
  });

  it('非额度的等待（请求异常重试）：文案不变，只多一个交给新会话', async () => {
    const stop: StopInfo = { kind: 'transient', reason: '529', retryAt: now + 5_000, attempts: 0, state: 'waiting', at: now };
    await mount({ stop, onRetryNow: vi.fn(), onRetryCancel: vi.fn(), onHandoff: vi.fn(), onResetAction: vi.fn(), now });
    expect(host!.textContent).toContain('请求异常中断 · 5 秒后自动重试（第 1 次）');
    expect(select()).toBeNull();
    expect(buttons().map((b) => b.textContent)).toEqual(['立即重试', '交给新会话…', '取消']);
  });

  it('没有 onResetAction：额度倒计时沿用「后自动重试」文案，不显示下拉', async () => {
    await mount({ stop: waiting, onRetryNow: vi.fn(), now });
    expect(host!.textContent).toContain('已达额度上限 · 1 分 30 秒后自动重试');
    expect(select()).toBeNull();
  });
});
