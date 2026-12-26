// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ExternalLink, LINK_TITLE, linkHost } from './LinkMenu';
import { LoginLinkActions } from '../sidebar/LoginLinkActions';
import { BROWSER_OPEN_EVENT } from './links';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  delete window.cosyeeDesktop;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function render(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

const rows = () => Array.from(document.querySelectorAll<HTMLElement>('.cz-menu__row'));
const contextMenu = (el: Element, x = 100, y = 120) =>
  act(() => {
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  });

describe('linkHost', () => {
  it('去掉 www. 并截断过长域名', () => {
    expect(linkHost('https://www.example.com/a?b')).toBe('example.com');
    expect(linkHost(`https://${'a'.repeat(60)}.com/`).length).toBe(36);
  });
});

describe('ExternalLink 右键菜单', () => {
  it('http(s) 链接带提示；右键弹出域名 + 三项菜单，Esc 关闭', () => {
    render(<ExternalLink href="https://docs.example.com/x">文档</ExternalLink>);
    const a = host!.querySelector('a')!;
    expect(a.title).toBe(LINK_TITLE);
    contextMenu(a);
    expect(document.querySelector('.cz-menu__text')?.textContent).toBe('docs.example.com');
    expect(rows().map((r) => r.textContent)).toEqual(['在内置浏览器打开', '用系统浏览器打开', '复制链接']);
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('.cz-menu')).toBeNull();
  });

  it('「在内置浏览器打开」发面板事件；「用系统浏览器打开」走桥接', async () => {
    const opened: string[] = [];
    const onOpen = (e: Event) => {
      e.preventDefault();
      opened.push((e as CustomEvent<{ url: string }>).detail.url);
    };
    window.addEventListener(BROWSER_OPEN_EVENT, onOpen);
    const ext = vi.fn(async () => undefined);
    window.cosyeeDesktop = { openExternal: ext } as unknown as typeof window.cosyeeDesktop;
    render(<ExternalLink href="https://a.example.com/">a</ExternalLink>);
    const a = host!.querySelector('a')!;
    contextMenu(a);
    act(() => rows()[0].click());
    expect(opened).toEqual(['https://a.example.com/']);
    expect(document.querySelector('.cz-menu')).toBeNull();
    contextMenu(a);
    await act(async () => rows()[1].click());
    expect(ext).toHaveBeenCalledWith('https://a.example.com/');
    window.removeEventListener(BROWSER_OPEN_EVENT, onOpen);
  });

  it('复制后项文字变「已复制」，随后自动关闭', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<ExternalLink href="https://a.example.com/p">a</ExternalLink>);
    contextMenu(host!.querySelector('a')!);
    await act(async () => rows()[2].click());
    expect(writeText).toHaveBeenCalledWith('https://a.example.com/p');
    expect(rows()[2].textContent).toBe('已复制');
    await act(async () => { await new Promise((r) => setTimeout(r, 1000)); });
    expect(document.querySelector('.cz-menu')).toBeNull();
  });

  it('非 http(s) 链接不弹菜单、不加提示', () => {
    render(<ExternalLink href="mailto:a@b.c">mail</ExternalLink>);
    const a = host!.querySelector('a')!;
    expect(a.title).toBe('');
    contextMenu(a);
    expect(document.querySelector('.cz-menu')).toBeNull();
  });
});

describe('LoginLinkActions', () => {
  it('虚拟机登录只给一个按钮，用登录身份在内置浏览器里打开', async () => {
    const url = 'http://127.0.0.1:17878/mock/authorize?profile=login-agy-g1';
    const opened = vi.fn((e: Event) => e.preventDefault());
    window.addEventListener(BROWSER_OPEN_EVENT, opened);
    try {
      render(<LoginLinkActions url={url} profile="login-agy-g1" />);
      const buttons = Array.from(host!.querySelectorAll('button'));
      expect(buttons.map((b) => b.textContent)).toEqual(['在虚拟机浏览器里打开']);
      expect(host!.textContent).not.toContain(url);
      await act(async () => buttons[0]!.click());
      expect((opened.mock.calls[0]![0] as CustomEvent).detail).toMatchObject({ url, profile: 'login-agy-g1' });
    } finally { window.removeEventListener(BROWSER_OPEN_EVENT, opened); }
  });

  it('虚拟机登录没有内置浏览器时提示重试', async () => {
    render(<LoginLinkActions profile="login-kiro-k1" url="http://127.0.0.1/mock/authorize?profile=login-kiro-k1" />);
    await act(async () => host!.querySelector('button')!.click());
    expect(host!.querySelector('[role=alert]')?.textContent).toContain('内置浏览器暂不可用');
  });

  it('一键授权无接收方时提示重试，只有显式点击外部链接才打开系统浏览器', async () => {
    const ext = vi.fn(async () => undefined);
    window.cosyeeDesktop = { openExternal: ext } as unknown as typeof window.cosyeeDesktop;
    render(<LoginLinkActions url="https://auth.example.com/login?x=1" />);
    expect(host!.querySelector('.cz-adlg-link__url')?.textContent).toBe('https://auth.example.com/login?x=1');
    const panelBtn = Array.from(host!.querySelectorAll('button')).find((b) => b.textContent === '一键授权')!;
    await act(async () => panelBtn.click());
    expect(ext).not.toHaveBeenCalled();
    expect(host!.querySelector('[role=alert]')?.textContent).toContain('内置浏览器暂不可用');
    await act(async () => host!.querySelector<HTMLAnchorElement>('a')!.click());
    expect(ext).toHaveBeenCalledTimes(1);
  });
});
