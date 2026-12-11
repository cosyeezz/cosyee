// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { VaultStatus } from '@cosyee/shared';
import { VaultDialog, type VaultDialogProps } from './VaultDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(props: VaultDialogProps) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<VaultDialog {...props} />));
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

const fireEsc = () => {
  act(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
};

const btn = (text: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)!;

const DISABLED: VaultStatus = { state: 'disabled', syncing: false, alert: false, files: [] };
const ENABLED: VaultStatus = { state: 'enabled', syncing: false, alert: false, files: [], repo: 'u/cosyee-vault' };

describe('VaultDialog', () => {
  it('恢复码页关闭前先询问，点继续保存留着，点放弃才关闭', () => {
    const onClose = vi.fn();
    mount({
      status: DISABLED,
      initialView: 'code',
      initialSetup: {
        recoveryCode: 'AAAA-BBBB-CCCC-DDDD',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
      onClose,
    });

    // 点外面不关（dismiss="form"）
    act(() => {
      document.querySelector<HTMLElement>('.ui-dialog__scrim')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    // Esc 触发询问
    fireEsc();
    expect(onClose).not.toHaveBeenCalled();
    const ask = document.querySelector<HTMLElement>('.ui-dialog__foot--ask')!;
    expect(ask).toBeTruthy();
    expect(ask.textContent).toContain('恢复码还没确认保存，关闭后要重新生成');

    // 点继续保存退出询问
    act(() => btn('继续保存').click());
    expect(document.querySelector('.ui-dialog__foot--ask')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 取消也走 guard，确认放弃才关
    act(() => btn('取消').click());
    expect(document.querySelector('.ui-dialog__foot--ask')).toBeTruthy();
    act(() => btn('放弃').click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('输入恢复码页：填了内容按 Esc 先询问，没填直接关', () => {
    const onClose = vi.fn();
    mount({ status: DISABLED, initialView: 'recovery', onClose });

    const input = document.querySelector<HTMLInputElement>('[aria-label="恢复码"]')!;
    act(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(input, 'AAAA-BBBB');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    fireEsc();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector('.ui-dialog__foot--ask')!.textContent).toContain('已填的内容还没保存');

    act(() => btn('放弃').click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('同步进行中仍可关闭', () => {
    const onClose = vi.fn();
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    try {
      mount({ status: ENABLED, onClose });
      act(() => btn('立即同步').click());
      expect(btn('同步中…').disabled).toBe(true);
      expect(btn('关闭').disabled).toBe(false);
      fireEsc();
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('概况页为只读，点外面可直接关闭', () => {
    const onClose = vi.fn();
    mount({ status: ENABLED, onClose });
    act(() => {
      document.querySelector<HTMLElement>('.ui-dialog__scrim')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
