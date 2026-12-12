// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { defaultVaultMemoClient, VaultLockedError } from '../../core/vault/memoClient';
import { useTwoFaStore, type TwoFaClient } from '../../core/twofa/store';
import type { TwoFaData } from '../../core/twofa/types';
import TwoFactorPanel from './TwoFactorPanel';
import { GroupNameModal } from './TwoFactorMenus';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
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

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

const EMPTY_DATA: TwoFaData = {
  entries: [],
  groups: [],
  tags: [],
  usage: {},
  sync: { configured: false, syncing: false },
};

function makeClient(): TwoFaClient {
  return {
    getData: vi.fn(async () => EMPTY_DATA),
    createEntry: vi.fn(),
    updateEntry: vi.fn(),
    deleteEntry: vi.fn(),
    recordUsage: vi.fn(),
    reorderEntries: vi.fn(),
    createGroup: vi.fn(),
    updateGroup: vi.fn(),
    deleteGroup: vi.fn(),
    reorderGroups: vi.fn(),
    createTag: vi.fn(),
    updateTag: vi.fn(),
    deleteTag: vi.fn(),
    syncNow: vi.fn(),
  } as unknown as TwoFaClient;
}

describe('2FA 保险箱解锁', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([true, false])('取消后可重新解锁并加载，embedded=%s', async (embedded) => {
    const client = makeClient();
    vi.mocked(client.getData).mockRejectedValueOnce(new VaultLockedError());
    vi.spyOn(defaultVaultMemoClient, 'unlock').mockResolvedValue({ token: 'ok', expiresAt: 123 });
    mount(<TwoFactorPanel open embedded={embedded} onClose={vi.fn()} client={client} />);
    await flush();
    const button = (text: string) => [...document.querySelectorAll('button')].find(b => b.textContent === text)!;
    expect(document.body.textContent).toContain('解锁保险箱');
    act(() => button('取消').click());
    await flush();
    expect(document.body.textContent).toContain('保险箱已锁定');
    act(() => button('解锁').click());
    const input = document.querySelector<HTMLInputElement>('input[type="password"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'secret');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { input.form!.requestSubmit(); });
    expect(defaultVaultMemoClient.unlock).toHaveBeenCalledWith('secret');
    expect(document.body.textContent).not.toContain('保险箱已锁定');
    expect(vi.mocked(client.getData).mock.calls.length).toBeGreaterThan(1);
  });

  it('解锁成功后重试原删除操作', async () => {
    const client = makeClient();
    vi.mocked(client.deleteEntry).mockRejectedValueOnce(new VaultLockedError()).mockResolvedValue({ ok: true });
    let store!: ReturnType<typeof useTwoFaStore>;
    function Probe() {
      store = useTwoFaStore({ open: true, client, subscribeSocket: false });
      return null;
    }
    mount(<Probe />);
    await flush();
    const result = store.deleteEntry('id', 3);
    await flush();
    expect(store.asking).toBe(true);
    await act(async () => {
      store.finishUnlock(true);
      await result;
    });
    expect(vi.mocked(client.deleteEntry).mock.calls).toEqual([['id', 3], ['id', 3]]);
  });
});

describe('TwoFactorMenus / TwoFactorPanel 子弹窗 Esc', () => {
  it('2FA 子弹窗打开时按 Esc 只关子弹窗，不关面板；再按 Esc 才关面板', async () => {
    const onClose = vi.fn();
    mount(<TwoFactorPanel open onClose={onClose} client={makeClient()} />);
    await flush();

    // 打开管理菜单 → 管理标签（子弹窗）
    const manageBtn = document.body.querySelector<HTMLButtonElement>('[title="管理与同步"]')!;
    act(() => manageBtn.click());
    const manageTagsItem = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((b) => b.textContent?.includes('管理标签'))!;
    act(() => manageTagsItem.click());

    expect(document.body.querySelector('[role="dialog"][aria-label="管理标签"]')).toBeTruthy();

    // 第一次 Esc：只关子弹窗，不关 2FA 面板
    fireEsc();
    expect(document.body.querySelector('[role="dialog"][aria-label="管理标签"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 第二次 Esc：关闭 2FA 面板
    fireEsc();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('表单子弹窗填了内容按 Esc 先询问，提交成功跳过询问直接关闭', async () => {
    const onClose = vi.fn();
    const onSubmit = vi.fn(async () => {});
    mount(
      <GroupNameModal
        open
        title="新建分组"
        initialName=""
        submitLabel="创建"
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    );

    const input = document.body.querySelector<HTMLInputElement>('input[placeholder="分组名称"]')!;
    act(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(input, '生产环境');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // 按 Esc 触发 guard
    fireEsc();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.querySelector('.ui-dialog__foot--ask')!.textContent).toContain('已填的内容还没保存');

    // 再按 Esc 回到继续编辑
    fireEsc();
    expect(document.body.querySelector('.ui-dialog__foot--ask')).toBeNull();

    // 提交成功 → 调 leave() 跳过 guard 直接关闭
    const submitBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.textContent?.trim() === '创建')!;
    await act(async () => { submitBtn.click(); });
    await flush();
    expect(onSubmit).toHaveBeenCalledWith('生产环境');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
