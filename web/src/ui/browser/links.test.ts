// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { BROWSER_OPEN_EVENT, openExternal, openInBrowserPanel, openInPanel, type BrowserOpenDetail } from './links';

function makeEvent(init: Partial<ReactMouseEvent<HTMLElement>> = {}) {
  let defaultPrevented = init.defaultPrevented ?? false;
  const ev = {
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...init,
    get defaultPrevented() {
      return defaultPrevented;
    },
    preventDefault: vi.fn(() => {
      defaultPrevented = true;
    }),
  } as unknown as ReactMouseEvent<HTMLElement> & { preventDefault: ReturnType<typeof vi.fn> };
  return ev;
}

afterEach(() => {
  delete window.cosyeeDesktop;
  delete window.__cosyeeOpenExternal;
  vi.restoreAllMocks();
});

describe('openExternal', () => {
  it('拒绝非 http/https 协议', async () => {
    const desktop = vi.fn().mockResolvedValue(undefined);
    const tauri = vi.fn().mockResolvedValue(undefined);
    const winOpen = vi.spyOn(window, 'open').mockImplementation(() => null);
    window.cosyeeDesktop = { platform: 'win32', openSettings: () => {}, pick: async () => [], openExternal: desktop };
    window.__cosyeeOpenExternal = tauri;

    for (const bad of ['', 'mailto:a@b.c', 'javascript:alert(1)', 'file:///C:/a.txt', 'http:no-slashes']) {
      expect(await openExternal(bad)).toBe(false);
    }
    expect(desktop).not.toHaveBeenCalled();
    expect(tauri).not.toHaveBeenCalled();
    expect(winOpen).not.toHaveBeenCalled();
  });

  it('桥接优先级：cosyeeDesktop.openExternal > __cosyeeOpenExternal > window.open', async () => {
    const desktop = vi.fn().mockResolvedValue(undefined);
    const tauri = vi.fn().mockResolvedValue(undefined);
    const winOpen = vi.spyOn(window, 'open').mockImplementation(() => null);

    // 1. 两者都有时优先 Electron cosyeeDesktop.openExternal
    window.cosyeeDesktop = { platform: 'win32', openSettings: () => {}, pick: async () => [], openExternal: desktop };
    window.__cosyeeOpenExternal = tauri;
    expect(await openExternal('https://example.com/1')).toBe(true);
    expect(desktop).toHaveBeenCalledWith('https://example.com/1');
    expect(tauri).not.toHaveBeenCalled();
    expect(winOpen).not.toHaveBeenCalled();

    // 2. 没有 cosyeeDesktop.openExternal 时用 Tauri __cosyeeOpenExternal
    delete window.cosyeeDesktop;
    expect(await openExternal('https://example.com/2')).toBe(true);
    expect(tauri).toHaveBeenCalledWith('https://example.com/2');
    expect(winOpen).not.toHaveBeenCalled();

    // 3. 都没有时走 window.open
    delete window.__cosyeeOpenExternal;
    expect(await openExternal('http://example.com/3')).toBe(true);
    expect(winOpen).toHaveBeenCalledWith('http://example.com/3', '_blank', 'noopener,noreferrer');
  });

  it('桥接调用失败时回退 window.open；window.open 也抛错则返回 false', async () => {
    const desktop = vi.fn().mockRejectedValue(new Error('ipc failed'));
    const tauri = vi.fn().mockRejectedValue(new Error('tauri failed'));
    const winOpen = vi.spyOn(window, 'open').mockImplementation(() => null);

    window.cosyeeDesktop = { platform: 'win32', openSettings: () => {}, pick: async () => [], openExternal: desktop };
    expect(await openExternal('https://example.com/a')).toBe(true);
    expect(desktop).toHaveBeenCalledWith('https://example.com/a');
    expect(winOpen).toHaveBeenCalledWith('https://example.com/a', '_blank', 'noopener,noreferrer');

    delete window.cosyeeDesktop;
    window.__cosyeeOpenExternal = tauri;
    expect(await openExternal('https://example.com/b')).toBe(true);
    expect(tauri).toHaveBeenCalledWith('https://example.com/b');
    expect(winOpen).toHaveBeenCalledWith('https://example.com/b', '_blank', 'noopener,noreferrer');

    winOpen.mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(await openExternal('https://example.com/c')).toBe(false);
  });
});

describe('openInPanel 与 openInBrowserPanel', () => {
  it('openInPanel 派发 cosyee:browser-open 并返回是否被接收', () => {
    expect(openInPanel('mailto:a@b.c')).toBe(false);
    expect(openInPanel('https://example.com/no-listener')).toBe(false);

    const urls: string[] = [];
    const on = (e: Event) => {
      urls.push((e as CustomEvent<BrowserOpenDetail>).detail.url);
      e.preventDefault();
    };
    window.addEventListener(BROWSER_OPEN_EVENT, on);
    try {
      expect(openInPanel('https://example.com/ok')).toBe(true);
      expect(urls).toEqual(['https://example.com/ok']);
    } finally {
      window.removeEventListener(BROWSER_OPEN_EVENT, on);
    }
  });

  it('修饰键左键与中键走 openExternal 且 preventDefault；右键与 mailto 不拦截', () => {
    const tauri = vi.fn().mockResolvedValue(undefined);
    window.__cosyeeOpenExternal = tauri;
    const panelUrls: string[] = [];
    const on = (e: Event) => {
      panelUrls.push((e as CustomEvent<BrowserOpenDetail>).detail.url);
      e.preventDefault();
    };
    window.addEventListener(BROWSER_OPEN_EVENT, on);
    try {
      for (const mod of ['shiftKey', 'metaKey', 'ctrlKey', 'altKey'] as const) {
        const ev = makeEvent({ button: 0, [mod]: true });
        openInBrowserPanel(ev, 'https://example.com/mod');
        expect(ev.preventDefault).toHaveBeenCalledTimes(1);
      }
      const mid = makeEvent({ button: 1 });
      openInBrowserPanel(mid, 'https://example.com/mid');
      expect(mid.preventDefault).toHaveBeenCalledTimes(1);

      expect(panelUrls).toEqual([]);
      expect(tauri).toHaveBeenCalledTimes(5);
      expect(tauri).toHaveBeenLastCalledWith('https://example.com/mid');

      // 右键不拦截
      const right = makeEvent({ button: 2 });
      openInBrowserPanel(right, 'https://example.com/right');
      expect(right.preventDefault).not.toHaveBeenCalled();

      // mailto 不拦截
      const mail = makeEvent({ button: 0 });
      openInBrowserPanel(mail, 'mailto:a@b.c');
      expect(mail.preventDefault).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(BROWSER_OPEN_EVENT, on);
    }
  });

  it('普通左键无面板接收方时兜底走 openExternal', () => {
    const tauri = vi.fn().mockResolvedValue(undefined);
    window.__cosyeeOpenExternal = tauri;
    const ev = makeEvent({ button: 0 });
    openInBrowserPanel(ev, 'https://example.com/fallback');
    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
    expect(tauri).toHaveBeenCalledWith('https://example.com/fallback');
  });
});
