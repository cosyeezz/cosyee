// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { KeepLoginItem, ServerMsg } from '@cosyee/shared';
import { KeepLoginNotice, type KeepLoginNoticeClient } from './KeepLoginNotice';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

const ITEM: KeepLoginItem = {
  id: 'kl-1',
  profile: 'default',
  name: 'Gmail 个人',
  url: 'https://mail.google.com/',
  expectHost: 'mail.google.com',
  logoutHosts: [],
  intervalHours: 24,
  enabled: true,
  source: 'mail',
  mailAccountId: 'a1',
  lastResult: 'logged_out',
};

describe('KeepLoginNotice', () => {
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    root = host = null;
  });

  it('收到 browser.login 显示失效提示，查看登录态定位条目，续期未生效可忽略', () => {
    let emit: ((m: ServerMsg) => void) | null = null;
    const onLogin = vi.fn();
    window.addEventListener('cosyee:login', onLogin, { once: true });
    const client: KeepLoginNoticeClient = {
      subscribe: (l) => {
        emit = l;
        return () => { emit = null; };
      },
    };

    mount(<KeepLoginNotice client={client} />);
    expect(document.body.textContent).not.toContain('登录已失效');

    act(() => {
      emit?.({ t: 'browser.login', item: ITEM });
    });
    expect(document.body.textContent).toContain('Gmail 个人 登录已失效');

    const goBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === '查看登录态',
    )!;
    act(() => goBtn.click());
    expect(onLogin).toHaveBeenCalledWith(expect.objectContaining({ detail: { id: ITEM.id } }));
    expect(document.body.textContent).not.toContain('Gmail 个人 登录已失效');

    act(() => {
      emit?.({ t: 'browser.login', item: { ...ITEM, lastResult: 'ok', renewState: 'unchanged', error: '续期未生效' } });
    });
    expect(document.body.textContent).toContain('Gmail 个人 续期未生效，到期前可能掉线');
    expect(document.body.textContent).not.toContain('登录已失效');

    const ignoreBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === '忽略',
    )!;
    act(() => {
      ignoreBtn.click();
    });
    expect(document.body.textContent).not.toContain('续期未生效');
  });
});
