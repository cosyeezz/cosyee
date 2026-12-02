// 页面可见性工具：后台标签页 / 最小化窗口时暂停轮询，重新可见时立即补跑一次再恢复间隔。
import { useEffect, useRef } from 'react';

/** 页面当前是否可见（非浏览器环境视为可见） */
export function isPageVisible(): boolean {
  return typeof document === 'undefined' || !document.hidden;
}

/**
 * 页面从隐藏恢复可见时触发回调。返回取消订阅函数。
 */
export function onVisible(fn: () => void): () => void {
  if (typeof document === 'undefined') return () => {};
  let hidden = document.hidden;
  const handler = () => {
    if (document.hidden) {
      hidden = true;
    } else if (hidden) {
      hidden = false;
      fn();
    }
  };
  document.addEventListener('visibilitychange', handler);
  return () => document.removeEventListener('visibilitychange', handler);
}

export interface VisibleIntervalOptions {
  /** 启动时若页面可见是否立即执行一次（默认 false；从隐藏恢复可见时一律立即补跑一次） */
  immediate?: boolean;
}

/**
 * 仅在页面可见时运行的轮询定时器：
 * - 页面隐藏（document.hidden）时暂停；
 * - 重新可见时立即补跑一次，再恢复按 ms 间隔触发。
 */
export function startVisibleInterval(
  fn: () => void,
  ms: number,
  opts?: VisibleIntervalOptions,
): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;
  let hidden = !isPageVisible();

  const stop = () => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const start = () => {
    if (disposed || timer !== undefined) return;
    timer = setInterval(() => {
      if (!disposed && isPageVisible()) fn();
    }, ms);
  };

  if (!hidden) {
    if (opts?.immediate) fn();
    start();
  }

  const handler = () => {
    if (disposed) return;
    if (document.hidden) {
      hidden = true;
      stop();
    } else if (hidden) {
      hidden = false;
      fn();
      start();
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handler);
  }

  return () => {
    disposed = true;
    stop();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handler);
    }
  };
}

/**
 * React hook：enabled 为 true 时在页面可见期间按 ms 轮询。
 * 始终调用最新的 fn，调用方无需把 fn 放进依赖数组。
 */
export function useVisibleInterval(
  fn: () => void,
  ms: number,
  enabled = true,
  opts?: VisibleIntervalOptions,
): void {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const immediate = !!opts?.immediate;

  useEffect(() => {
    if (!enabled) return;
    return startVisibleInterval(() => fnRef.current(), ms, { immediate });
  }, [enabled, ms, immediate]);
}
