// 应用里的 http(s) 链接默认在内置浏览器面板里打开：点击时发 cosyee:browser-open 事件，MainApp 收下后打开面板并跳过去。
// 按住 Shift / ⌘ / Ctrl / Alt 点击、中键点击，或者没有面板收下（事件没被 preventDefault）时，统一通过 openExternal 用系统浏览器打开（桌面端走原生桥接，网页端回退 window.open）。
import type { MouseEvent } from 'react';

export const BROWSER_OPEN_EVENT = 'cosyee:browser-open';

/** cosyee:browser-open 事件的 detail */
export interface BrowserOpenDetail {
  profile?: string;
  url: string;
}

/** 交给面板打开的链接：seq 每次点击加一，同一个地址再点一次也会重新打开 */
export interface BrowserLink extends BrowserOpenDetail {
  seq: number;
}

const WEB_HREF = /^https?:\/\//i;

/** 用系统默认浏览器（或新标签页）打开外部 http(s) 链接：Electron / Tauri 走原生桥接，失败或无桥接时回退 window.open */
export async function openExternal(url: string): Promise<boolean> {
  if (!url || !WEB_HREF.test(url)) return false;
  try {
    if (typeof window.cosyeeDesktop?.openExternal === 'function') {
      await window.cosyeeDesktop.openExternal(url);
      return true;
    }
    if (typeof window.__cosyeeOpenExternal === 'function') {
      await window.__cosyeeOpenExternal(url);
      return true;
    }
  } catch {
    // 桥接调用失败时回退 window.open
  }
  if (typeof window.open !== 'function') return false;
  try {
    window.open(url, '_blank', 'noopener,noreferrer');
    return true;
  } catch {
    return false;
  }
}

/** 程序化在内置浏览器面板打开 http(s) 链接；返回是否有接收方处理（事件被 preventDefault） */
export function openInPanel(url: string, profile?: string): boolean {
  if (!url || !WEB_HREF.test(url)) return false;
  const ev = new CustomEvent<BrowserOpenDetail>(BROWSER_OPEN_EVENT, { detail: { url, profile }, cancelable: true });
  return !window.dispatchEvent(ev);
}

/**
 * 链接的 onClick / onAuxClick：
 * - 普通左键点 http(s) 链接：交给内置浏览器面板，无接收方时回退 openExternal；
 * - 修饰键左键或中键（button === 1）：直接走 openExternal；
 * - 其它按键（如右键 button === 2）和非 http(s) 链接保持默认行为。
 */
export function openInBrowserPanel(e: MouseEvent<HTMLElement>, href: string | undefined, profile?: string): void {
  if (!href || !WEB_HREF.test(href) || e.defaultPrevented) return;
  if (e.button === 1) {
    e.preventDefault();
    void openExternal(href);
    return;
  }
  if (e.button !== 0) return;
  e.preventDefault();
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
    void openExternal(href);
    return;
  }
  if (!openInPanel(href, profile)) void openExternal(href);
}
