// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { HandoffProgress } from '@cosyee/shared';
import { HandoffNotice } from './HandoffNotice';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
function mount(info: HandoffProgress) {
  const host = document.createElement('div');
  root = createRoot(host);
  const onCancel = vi.fn(async () => ({ cancelled: true }));
  const onOpen = vi.fn();
  const render = (next: HandoffProgress) => act(() => {
    root.render(<HandoffNotice key={next.state} info={next} onCancel={onCancel} onOpen={onOpen} />);
  });
  render(info);
  return { host, onCancel, onOpen, render };
}

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

it('收尾进度更新为只等主轮，倒计时停在零，等服务端推送超时原因', () => {
  vi.useFakeTimers();
  const info = { state: 'wrapping', total: 3, remaining: 2, deadlineAt: Date.now() + 2000 } as const;
  const { host, render } = mount(info);
  expect(host.textContent).toContain('还剩 2 个子代理待收尾 · 2 秒');
  act(() => vi.advanceTimersByTime(1000));
  render({ ...info, remaining: 0 });
  expect(host.textContent).toContain('正在等待主会话结束本轮 · 1 秒');
  expect(host.textContent).not.toContain('0 个子代理');
  act(() => vi.advanceTimersByTime(3000));
  expect(host.textContent).toContain('· 0 秒');
  expect(vi.getTimerCount()).toBe(0);
  render({ state: 'failed', error: '超过 2 分钟，主会话仍在执行' });
  expect(host.textContent).toContain('交接失败 · 超过 2 分钟，主会话仍在执行');
  act(() => host.querySelector('button')!.click());
  expect(host.textContent).toBe('');
});

it('双击仅取消一次，取消失败可重试，成功后等待推送且不重复提交', async () => {
  const { host, onCancel, render } = mount({ state: 'wrapping', remaining: 1 });
  onCancel.mockRejectedValueOnce(new Error('网络中断')).mockResolvedValueOnce({ cancelled: false });
  const button = host.querySelector('button')!;
  await act(async () => { button.click(); button.click(); });
  expect(onCancel).toHaveBeenCalledOnce();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('网络中断');
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  expect(host.textContent).toContain('已不在收尾阶段');
  await act(async () => button.click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(button.disabled).toBe(true);
  expect(host.textContent).not.toContain('已取消交接');
  expect(onCancel).toHaveBeenCalledTimes(3);
  vi.useFakeTimers();
  render({ state: 'cancelled' });
  expect(host.textContent).toContain('已取消交接，已发出的收尾消息无法撤回');
  act(() => vi.advanceTimersByTime(3000));
  expect(host.textContent).toBe('');
});

it('整理阶段停止倒计时且不能取消，完成后由用户打开新会话或关闭提示', () => {
  vi.useFakeTimers();
  const { host, render, onOpen } = mount({ state: 'wrapping', deadlineAt: Date.now() + 120_000 });
  expect(vi.getTimerCount()).toBe(1);
  render({ state: 'preparing' });
  expect(vi.getTimerCount()).toBe(0);
  expect(host.textContent).toBe('正在整理交接说明…');
  expect(host.querySelector('button')).toBeNull();
  render({ state: 'done', newSessionId: 'next' });
  expect(onOpen).not.toHaveBeenCalled();
  const [open, close] = host.querySelectorAll('button');
  act(() => open.click());
  expect(onOpen).toHaveBeenCalledWith('next');
  act(() => close.click());
  expect(host.textContent).toBe('');
});
