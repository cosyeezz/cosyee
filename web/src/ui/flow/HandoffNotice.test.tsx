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

it('即使旧快照带剩余人数也只等主会话安全点，无倒计时或本地超时，失败原因由服务端推送', () => {
  vi.useFakeTimers();
  const info = { state: 'wrapping', total: 3, remaining: 2 } as const;
  const { host, render } = mount(info);
  expect(host.textContent).toContain('等待主会话到达安全点');
  expect(host.textContent).not.toContain('子代理');
  expect(host.querySelector('[role="timer"]')).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
  render({ ...info, remaining: 0 });
  act(() => vi.advanceTimersByTime(600_000));
  expect(host.textContent).toContain('等待主会话到达安全点');
  expect(host.textContent).not.toContain('0 个子代理');
  expect(host.querySelector('button')?.disabled).toBe(false);
  render({ state: 'failed', error: '整理账号不可用' });
  expect(host.textContent).toContain('交接失败 · 整理账号不可用');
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
  expect(host.textContent).toContain('已不在等待阶段');
  await act(async () => button.click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(button.disabled).toBe(true);
  expect(host.textContent).not.toContain('已取消交接');
  expect(onCancel).toHaveBeenCalledTimes(3);
  vi.useFakeTimers();
  render({ state: 'cancelled' });
  expect(host.textContent).toBe('已取消交接');
  act(() => vi.advanceTimersByTime(3000));
  expect(host.textContent).toBe('');
});

it('开始交接后不能取消，完成后由用户打开新会话或关闭提示', () => {
  vi.useFakeTimers();
  const { host, render, onOpen } = mount({ state: 'wrapping' });
  expect(host.textContent).toContain('等待主会话到达安全点');
  render({ state: 'preparing' });
  expect(vi.getTimerCount()).toBe(0);
  expect(host.textContent).toBe('正在交给新会话…');
  expect(host.querySelector('button')).toBeNull();
  render({ state: 'done', newSessionId: 'next' });
  expect(onOpen).not.toHaveBeenCalled();
  const [open, close] = host.querySelectorAll('button');
  act(() => open.click());
  expect(onOpen).toHaveBeenCalledWith('next');
  act(() => close.click());
  expect(host.textContent).toBe('');
});
