// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_OPEN_EVENT, openInPanel, type BrowserOpenDetail } from '../browser/links';
import { ALIVE_MS } from './popout';

vi.mock('../../core/api', () => ({
  socket: { connect: vi.fn() },
}));

vi.mock('./registry', () => ({
  getPanelWindowEntry: (name: string) =>
    name === 'vault'
      ? { title: '隐私', width: 1080, height: 760, component: () => null }
      : null,
  panelWindowDefaultOpts: (_name: string, extra?: Record<string, unknown>) => extra ?? {},
}));

import { PanelWindowApp } from './PanelWindowApp';
import { usePanelWindowChannel } from './usePanelWindowChannel';

/** 同名互通、不回发给自己的假 BroadcastChannel */
class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>();
  readonly name: string;
  private listeners = new Set<(e: MessageEvent) => void>();
  closed = false;

  constructor(name: string) {
    this.name = name;
    let set = FakeBroadcastChannel.channels.get(name);
    if (!set) {
      set = new Set();
      FakeBroadcastChannel.channels.set(name, set);
    }
    set.add(this);
  }

  addEventListener(_type: string, fn: (e: MessageEvent) => void) {
    this.listeners.add(fn);
  }

  removeEventListener(_type: string, fn: (e: MessageEvent) => void) {
    this.listeners.delete(fn);
  }

  postMessage(data: unknown) {
    if (this.closed) return;
    const peers = FakeBroadcastChannel.channels.get(this.name);
    if (!peers) return;
    for (const peer of peers) {
      if (peer === this || peer.closed) continue;
      for (const fn of [...peer.listeners]) fn({ data } as MessageEvent);
    }
  }

  close() {
    this.closed = true;
    FakeBroadcastChannel.channels.get(this.name)?.delete(this);
  }

  static reset() {
    FakeBroadcastChannel.channels.clear();
  }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
  FakeBroadcastChannel.reset();
});

afterEach(() => {
  vi.useRealTimers();
  FakeBroadcastChannel.reset();
  delete window.__cosyeePanelWindow;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('PanelWindowApp 与 usePanelWindowChannel 的内置浏览器链接转发', () => {
  it('主窗口不在线时，openInPanel 返回 false 且不转发消息', async () => {
    const received: unknown[] = [];
    const spy = new FakeBroadcastChannel('cosyee-panel-vault');
    spy.addEventListener('message', (e) => received.push(e.data));

    const root = createRoot(document.createElement('div'));
    try {
      await act(async () => root.render(<PanelWindowApp name="vault" />));
      expect(openInPanel('https://example.com/offline', 'work')).toBe(false);
      expect(received.filter((m) => (m as { type?: string })?.type === 'open-browser')).toEqual([]);
    } finally {
      act(() => root.unmount());
      spy.close();
    }
  });

  it('主窗口在线（回复 pong）时，openInPanel 返回 true 并经 open-browser 转发', async () => {
    const forwarded: unknown[] = [];
    const main = new FakeBroadcastChannel('cosyee-panel-vault');
    main.addEventListener('message', (e) => {
      const m = e.data as { type?: string };
      if (m?.type === 'hello') main.postMessage({ type: 'pong' });
      else if (m?.type === 'open-browser') forwarded.push(m);
    });

    const root = createRoot(document.createElement('div'));
    try {
      await act(async () => root.render(<PanelWindowApp name="vault" />));
      expect(openInPanel('https://example.com/ok', 'work')).toBe(true);
      expect(openInPanel('https://example.com/default')).toBe(true);
      expect(forwarded).toEqual([
        { type: 'open-browser', url: 'https://example.com/ok', profile: 'work' },
        { type: 'open-browser', url: 'https://example.com/default' },
      ]);

      // 主窗口离开（host-bye）后不再拦截
      main.postMessage({ type: 'host-bye' });
      expect(openInPanel('https://example.com/after-bye')).toBe(false);
    } finally {
      act(() => root.unmount());
      main.close();
    }
  });

  it('主窗口心跳超过 ALIVE_MS 后不再拦截 openInPanel', async () => {
    vi.useFakeTimers();
    const main = new FakeBroadcastChannel('cosyee-panel-vault');
    let respond = true;
    main.addEventListener('message', (e) => {
      if (respond && (e.data as { type?: string })?.type === 'hello') main.postMessage({ type: 'pong' });
    });

    const root = createRoot(document.createElement('div'));
    try {
      await act(async () => root.render(<PanelWindowApp name="vault" />));
      expect(openInPanel('https://example.com/alive')).toBe(true);

      respond = false;
      vi.advanceTimersByTime(ALIVE_MS + 100);
      expect(openInPanel('https://example.com/stale')).toBe(false);
    } finally {
      act(() => root.unmount());
      main.close();
    }
  });

  it('usePanelWindowChannel 回复 pong，并在收到 open-browser 时派发 cosyee:browser-open', async () => {
    window.__cosyeePanelWindow = { open: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined) };

    function Host() {
      usePanelWindowChannel('vault', { onDock: () => {} });
      return null;
    }

    const opened: BrowserOpenDetail[] = [];
    const onBrowserOpen = (e: Event) => {
      opened.push((e as CustomEvent<BrowserOpenDetail>).detail);
      e.preventDefault();
    };
    window.addEventListener(BROWSER_OPEN_EVENT, onBrowserOpen);

    const popupMsgs: unknown[] = [];
    const popup = new FakeBroadcastChannel('cosyee-panel-vault');
    popup.addEventListener('message', (e) => popupMsgs.push(e.data));

    const root = createRoot(document.createElement('div'));
    try {
      await act(async () => root.render(<Host />));
      expect(popupMsgs).toContainEqual({ type: 'ping' });

      popupMsgs.length = 0;
      act(() => popup.postMessage({ type: 'hello' }));
      expect(popupMsgs).toContainEqual({ type: 'pong' });

      popup.postMessage({ type: 'open-browser', url: 'https://example.com/from-panel', profile: 'p1' });
      expect(opened).toEqual([{ url: 'https://example.com/from-panel', profile: 'p1' }]);

      popupMsgs.length = 0;
      act(() => root.unmount());
      expect(popupMsgs).toContainEqual({ type: 'host-bye' });
    } finally {
      window.removeEventListener(BROWSER_OPEN_EVENT, onBrowserOpen);
      popup.close();
    }
  });
});
