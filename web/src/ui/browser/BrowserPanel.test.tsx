// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BrowserStatus } from '@cosyee/shared';
import { api } from '../../core/api';
import { BrowserPanel, type BrowserPanelProps } from './BrowserPanel';
import type { StreamStatus } from './useBrowserStream';
import { BrowserWindowApp } from './BrowserWindowApp';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

const stream = vi.hoisted(() => ({
  views: [] as Array<'full' | 'state' | undefined>,
  state: 'open',
  status: null as StreamStatus | null,
}));

vi.mock('./useBrowserStream', () => ({
  useBrowserStream: (_canvasRef: unknown, _profile: string, _enabled: boolean, opts: { view?: 'full' | 'state' } = {}) => {
    stream.views.push(opts.view);
    return {
      state: stream.state,
      retryIn: null,
      error: null,
      page: null,
      tab: null,
      tabs: [],
      status: stream.status,
      overlays: [],
      dropOverlay: () => {},
      send: () => {},
      reconnect: () => {},
    };
  },
}));

vi.mock('./BrowserView', () => ({
  BrowserView: () => <div data-testid="browser-view" />,
}));

const status: BrowserStatus = {
  installed: true,
  headless: false,
  profiles: [
    { id: 'default', name: '默认', running: true, display: 'hidden', owner: 'ai', url: null, title: null, viewers: 0 },
    { id: 'work', name: '工作', running: true, display: 'hidden', owner: 'ai', url: null, title: null, viewers: 0 },
  ],
};

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

beforeEach(() => {
  stream.views.length = 0;
  stream.state = 'open';
  stream.status = null;
  vi.spyOn(api, 'browserStatus').mockResolvedValue(status);
  vi.spyOn(api, 'browserMarks').mockResolvedValue({ bookmarks: [], pins: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function mount(props: Partial<BrowserPanelProps> = {}) {
  const el = document.createElement('div');
  document.body.append(el);
  const root = createRoot(el);
  const render = async (p: Partial<BrowserPanelProps> = props) => {
    await act(async () => {
      root.render(<BrowserPanel onPick={() => true} {...p} />);
      await new Promise((r) => setTimeout(r, 0));
    });
  };
  await render();
  return {
    el,
    rerender: render,
    unmount: async () => {
      await act(async () => root.unmount());
      el.remove();
    },
  };
}

it('远程面板默认只连状态流，点「查看实时画面」才切到 full，可再收起', async () => {
  const m = await mount({ remote: true });
  expect(stream.views.at(-1)).toBe('state');
  expect(m.el.querySelector('[data-testid="browser-view"]')).toBeNull();
  const show = [...m.el.querySelectorAll('button')].find((b) => b.textContent?.includes('查看实时画面'));
  expect(show).toBeTruthy();
  await act(async () => show!.click());
  await flush();
  expect(stream.views.at(-1)).toBe('full');
  expect(m.el.querySelector('[data-testid="browser-view"]')).not.toBeNull();
  const collapse = m.el.querySelector<HTMLButtonElement>('button[aria-label="收起实时画面"]');
  expect(collapse).not.toBeNull();
  await act(async () => collapse!.click());
  await flush();
  expect(stream.views.at(-1)).toBe('state');
  expect(m.el.querySelector('[data-testid="browser-view"]')).toBeNull();
  await m.unmount();
});

it('本机无界面面板和独立窗口默认走 full，远程独立窗口仍默认 state', async () => {
  vi.mocked(api.browserStatus).mockResolvedValue({ ...status, headless: true });
  const headless = await mount();
  expect(stream.views.at(-1)).toBe('full');
  await headless.unmount();

  stream.views.length = 0;
  vi.mocked(api.browserStatus).mockResolvedValue(status);
  const localWindow = await mount({ mode: 'window' });
  expect(stream.views.at(-1)).toBe('full');
  await localWindow.unmount();

  stream.views.length = 0;
  const remoteWindow = await mount({ mode: 'window', remote: true });
  expect(stream.views.at(-1)).toBe('state');
  await remoteWindow.unmount();
});

it('切换身份后收起实时画面', async () => {
  const m = await mount({ remote: true });
  const show = [...m.el.querySelectorAll('button')].find((b) => b.textContent?.includes('查看实时画面'));
  await act(async () => show!.click());
  await flush();
  expect(stream.views.at(-1)).toBe('full');
  await m.rerender({ remote: true, focus: { profile: 'work', targetId: '', seq: 1 } });
  expect(stream.views.at(-1)).toBe('state');
  await m.unmount();
});

it('远程状态未确认前只连状态流，确认本机后才切 full', async () => {
  const m = await mount({ mode: 'window', remote: null });
  expect(stream.views.at(-1)).toBe('state');
  expect(m.el.querySelector('[data-testid="browser-view"]')).toBeNull();
  expect([...m.el.querySelectorAll('button')].some((b) => b.textContent?.includes('查看实时画面'))).toBe(false);
  await m.rerender({ mode: 'window', remote: false });
  expect(stream.views.at(-1)).toBe('full');
  expect(m.el.querySelector('[data-testid="browser-view"]')).not.toBeNull();
  await m.unmount();
});

it('独立窗口在 bootstrap 返回前不连 full，确认本机后切 full', async () => {
  let resolveBoot!: (value: { remote?: boolean }) => void;
  vi.spyOn(api, 'bootstrap').mockImplementation(() => new Promise((resolve) => { resolveBoot = resolve; }) as never);
  const el = document.createElement('div');
  document.body.append(el);
  const root = createRoot(el);
  await act(async () => {
    root.render(<BrowserWindowApp />);
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(stream.views.at(-1)).toBe('state');
  expect(el.querySelector('[data-testid="browser-view"]')).toBeNull();
  await act(async () => {
    resolveBoot({ remote: false });
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(stream.views.at(-1)).toBe('full');
  await act(async () => root.unmount());
  el.remove();
});

it('虚拟机浏览器准备期间显示进度，断线时改显示重连', async () => {
  vi.mocked(api.browserStatus).mockResolvedValue({ ...status, headless: true });
  stream.status = { display: 'closed', viewing: null, paused: false, tabOwner: null, ai: { active: false }, progress: '正在下载浏览器' };
  const m = await mount();
  expect(m.el.querySelector('.cz-br__overlay')?.textContent).toBe('正在下载浏览器');
  stream.state = 'reconnecting';
  await m.rerender();
  expect(m.el.querySelector('.cz-br__overlay')?.textContent).toContain('重新连接');
  expect(m.el.textContent).not.toContain('正在下载浏览器');
  await m.unmount();
});
