// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SecretField } from './SecretField';

vi.mock('../../core/browser', () => ({
  copyText: vi.fn(async () => true),
}));

import { copyText } from '../../core/browser';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

describe('SecretField', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(copyText).mockClear();
  });

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    root = host = null;
    vi.useRealTimers();
  });

  it('默认掩码显示且不预取明文', () => {
    const onReveal = vi.fn(async () => 'super-secret');
    mount(<SecretField onReveal={onReveal} what="网页密码" />);
    expect(host!.textContent).toContain('••••••••');
    expect(onReveal).not.toHaveBeenCalled();
  });

  it('点击眼睛按需获取明文，30 秒后自动收起', async () => {
    const onReveal = vi.fn(async () => 'my-web-pass');
    mount(<SecretField onReveal={onReveal} what="网页密码" />);

    const showBtn = host!.querySelector<HTMLButtonElement>('button[aria-label="显示网页密码"]')!;
    await act(async () => {
      showBtn.click();
      await Promise.resolve();
    });

    expect(onReveal).toHaveBeenCalledTimes(1);
    expect(host!.textContent).toContain('my-web-pass');

    act(() => {
      vi.advanceTimersByTime(29_999);
    });
    expect(host!.textContent).toContain('my-web-pass');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(host!.textContent).not.toContain('my-web-pass');
    expect(host!.textContent).toContain('••••••••');
  });

  it('未展开时点复制直接按需取明文并复制，保持掩码不展开', async () => {
    const onReveal = vi.fn(async () => 'copy-only-secret');
    mount(<SecretField onReveal={onReveal} what="网页密码" />);

    const copyBtn = host!.querySelector<HTMLButtonElement>('button[aria-label="复制网页密码"]')!;
    await act(async () => {
      copyBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onReveal).toHaveBeenCalledTimes(1);
    expect(copyText).toHaveBeenCalledWith('copy-only-secret');
    expect(host!.textContent).toContain('••••••••');
  });
});
