// 带重试的懒加载：分块加载失败（网络抖动、发版后旧分块已删）时先等一下重试一次；
// 仍失败就整页刷新一次拿新的分块清单，用 sessionStorage 标记防止刷新循环；
// 刷新过还失败就抛出原错误，交给错误边界显示可重试的提示。
import { lazy, type ComponentType, type LazyExoticComponent } from 'react';

const RETRY_DELAY_MS = 300;
const MARK_PREFIX = 'cz-chunk-reload:';

function readMark(key: string): boolean {
  try {
    return window.sessionStorage.getItem(MARK_PREFIX + key) !== null;
  } catch {
    return false;
  }
}

function writeMark(key: string, on: boolean): void {
  try {
    if (on) window.sessionStorage.setItem(MARK_PREFIX + key, String(Date.now()));
    else window.sessionStorage.removeItem(MARK_PREFIX + key);
  } catch {
    /* 存储不可用时不做防循环标记 */
  }
}

/** 页面刷新入口，单测里替换 */
export const lazyRetryPage = { reload: () => window.location.reload() };

export async function loadWithRetry<T>(load: () => Promise<T>, key: string): Promise<T> {
  let mod: T;
  try {
    mod = await load();
  } catch {
    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    try {
      mod = await load();
    } catch (err) {
      if (readMark(key)) throw err;
      writeMark(key, true);
      lazyRetryPage.reload();
      return new Promise<T>(() => {});
    }
  }
  writeMark(key, false);
  return mod;
}

/** React.lazy 加载失败后会一直保持失败状态，要重新加载需要重新调用本函数拿一个新组件 */
export function lazyRetry<T extends ComponentType<any>>(
  load: () => Promise<{ default: T }>,
  key: string,
): LazyExoticComponent<T> {
  return lazy(() => loadWithRetry(load, key));
}
