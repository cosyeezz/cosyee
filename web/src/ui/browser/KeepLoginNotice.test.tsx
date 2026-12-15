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
  siteId: 'mail.google.com', rowId: 'one', vaultItemId: 'a', account: 'demo', logicalId: 'local',
  status: 'out', reason: '需要登录', conflict: false, paused: false, revision: '1',
  ruleSource: 'generic', ruleVersion: '1',
};

describe('KeepLoginNotice', () => {
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    root = host = null;
  });

  it('锁定清除提醒并忽略迟到的消息，解锁后只接受新提醒', () => {
    let emit!: (m: ServerMsg) => void;
    mount(<KeepLoginNotice client={{ subscribe: fn => { emit = fn; return () => {}; } }} />);
    act(() => emit({ t: 'browser.login', item: ITEM }));
    expect(document.body.textContent).toContain('demo');
    act(() => {
      emit({ t: 'vault.lock', state: 'locked' });
      emit({ t: 'browser.login', item: ITEM });
      emit({ t: 'vault.lock', state: 'unlocked' });
    });
    expect(document.body.textContent).not.toContain('demo');
    act(() => emit({ t: 'browser.login', item: ITEM }));
    expect(document.body.textContent).toContain('demo');
  });

  it('收到 browser.login 显示失效提示，查看登录态定位条目，账号不符可忽略', () => {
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
    expect(document.body.textContent).not.toContain('未登录');

    act(() => {
      emit?.({ t: 'browser.login', item: ITEM });
    });
    expect(document.body.textContent).toContain('Gmail 个人 · demo · 未登录');

    const goBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === '查看登录态',
    )!;
    act(() => goBtn.click());
    expect(onLogin).toHaveBeenCalledWith(expect.objectContaining({ detail: { id: ITEM.id } }));
    expect(document.body.textContent).not.toContain('Gmail 个人 · demo · 未登录');

    act(() => {
      emit?.({ t: 'browser.login', item: { ...ITEM, status: 'mismatch', reason: '账号不符' } });
    });
    expect(document.body.textContent).toContain('Gmail 个人 · demo · 账号不符');
    expect(document.body.textContent).not.toContain('未登录');

    const ignoreBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === '忽略',
    )!;
    act(() => {
      ignoreBtn.click();
    });
    expect(document.body.textContent).not.toContain('账号不符');
  });
});
