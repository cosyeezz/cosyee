// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { isPageVisible, onVisible, startVisibleInterval, useVisibleInterval } from './visibility';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let hiddenValue = false;
function setHidden(v: boolean) {
  hiddenValue = v;
  document.dispatchEvent(new Event('visibilitychange'));
}

let root: Root | null = null;
let host: HTMLElement | null = null;
function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
}

beforeEach(() => {
  vi.useFakeTimers();
  hiddenValue = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hiddenValue });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  vi.useRealTimers();
});

describe('visibility 工具', () => {
  it('startVisibleInterval：隐藏时暂停，重新可见时立即补跑一次并恢复间隔', () => {
    const fn = vi.fn();
    const stop = startVisibleInterval(fn, 1000);

    expect(isPageVisible()).toBe(true);
    expect(fn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(2500);
    expect(fn).toHaveBeenCalledTimes(2);

    // 切到后台：不再触发
    setHidden(true);
    expect(isPageVisible()).toBe(false);
    vi.advanceTimersByTime(5000);
    expect(fn).toHaveBeenCalledTimes(2);

    // 切回前台：立即补跑一次，随后恢复 1000ms 间隔
    setHidden(false);
    expect(fn).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1000);
    expect(fn).toHaveBeenCalledTimes(4);

    // 重复收到可见事件（状态未变）不会误触发
    document.dispatchEvent(new Event('visibilitychange'));
    expect(fn).toHaveBeenCalledTimes(4);

    stop();
    setHidden(true);
    setHidden(false);
    vi.advanceTimersByTime(3000);
    expect(fn).toHaveBeenCalledTimes(4);
  });

  it('startVisibleInterval：初始隐藏时不触发（含 immediate），切回可见后立即补跑', () => {
    hiddenValue = true;
    const fn = vi.fn();
    const stop = startVisibleInterval(fn, 1000, { immediate: true });

    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3000);
    expect(fn).not.toHaveBeenCalled();

    setHidden(false);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(fn).toHaveBeenCalledTimes(2);
    stop();
  });

  it('startVisibleInterval：immediate=true 且初始可见时立刻执行一次', () => {
    const fn = vi.fn();
    const stop = startVisibleInterval(fn, 1000, { immediate: true });
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(fn).toHaveBeenCalledTimes(2);
    stop();
  });

  it('onVisible：仅在从隐藏切回可见时触发', () => {
    const fn = vi.fn();
    const off = onVisible(fn);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(fn).not.toHaveBeenCalled();

    setHidden(true);
    expect(fn).not.toHaveBeenCalled();
    setHidden(false);
    expect(fn).toHaveBeenCalledTimes(1);

    off();
    setHidden(true);
    setHidden(false);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('useVisibleInterval：支持 enabled 开关、始终调用最新回调且随可见性暂停恢复', () => {
    const seen: number[] = [];
    function Comp({ count, enabled }: { count: number; enabled: boolean }) {
      useVisibleInterval(() => seen.push(count), 1000, enabled);
      return null;
    }

    mount(<Comp count={1} enabled />);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(seen).toEqual([1]);

    // 更新闭包里的 count，不应重置定时器，下一次触发读到最新值
    act(() => root!.render(<Comp count={2} enabled />));
    act(() => { vi.advanceTimersByTime(1000); });
    expect(seen).toEqual([1, 2]);

    // 隐藏暂停，恢复立即补跑
    act(() => { setHidden(true); });
    act(() => { vi.advanceTimersByTime(5000); });
    expect(seen).toEqual([1, 2]);
    act(() => { setHidden(false); });
    expect(seen).toEqual([1, 2, 2]);

    // enabled=false 停止轮询
    act(() => root!.render(<Comp count={3} enabled={false} />));
    act(() => { vi.advanceTimersByTime(3000); });
    expect(seen).toEqual([1, 2, 2]);
  });
});
