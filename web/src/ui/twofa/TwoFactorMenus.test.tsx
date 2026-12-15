// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { vaultUnlockClient, VaultLockedError } from '../../core/vault/memoClient';
import { type TwoFaClient } from '../../core/twofa/store';
import type { TwoFaData } from '../../core/twofa/types';
import { VaultHub } from '../vault/hub/VaultHub';
import { TwoFactorTab } from './TwoFactorTab';
import { buildScenarioData } from '../../dev/twofa';
import { clearVaultUnlock } from '../../core/vault/unlockToken';
import * as browser from '../../core/browser';
import * as pinOtp from '../vault/memo/usePinOtp';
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
    recordUsage: vi.fn(async () => ({ usage: { count: 1, lastUsedAt: null } })),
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

beforeEach(() => {
  vi.spyOn(vaultUnlockClient, 'status').mockResolvedValue({
    masterSet: true, unlocked: true, autoLock: { value: 15, unit: 'minute' },
  });
  vi.spyOn(vaultUnlockClient, 'unlock').mockResolvedValue({ token: 'ok', expiresAt: Date.now() + 60000 });
});

afterEach(() => { vi.restoreAllMocks(); });

function hub(client: TwoFaClient, itemId?: string, seq = 1, onClose = vi.fn()) {
  return <VaultHub open mode="dock" target={{ tab: 'otp', seq, itemId }} onClose={onClose}
    renderTab={(_, ctx) => <TwoFactorTab ctx={ctx} client={client} subscribeSocket={false} fixedNowMs={1700000000000} />} />;
}

async function unlock() {
  const input = document.querySelector<HTMLInputElement>('input[type="password"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'secret');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { input.form!.requestSubmit(); });
  expect(vaultUnlockClient.unlock).toHaveBeenCalledWith('secret', { value: 15, unit: 'minute' });
}

function populated() {
  const client = makeClient();
  vi.mocked(client.getData).mockResolvedValue(buildScenarioData('warn').data);
  return client;
}

describe('动态码标签', () => {
  it('只有备忘验证码时支持按来源搜索和复制', async () => {
    vi.spyOn(pinOtp, 'useSyncedPinOtps').mockReturnValue({
      pins: [{ itemId: 'note', id: 'demo', title: '测试备忘', label: '邮箱', period: 30 }], error: '',
    });
    vi.spyOn(pinOtp, 'usePinOtp').mockReturnValue({ code: '123456', error: '' });
    const copy = vi.spyOn(pinOtp, 'copyPinOtp').mockResolvedValue(true);
    mount(hub(makeClient()));
    await flush();
    expect(document.body.textContent).not.toContain('还没有动态验证码');
    const input = document.querySelector<HTMLInputElement>('input[placeholder="搜索名称、账号、标签"]')!;
    const search = (q: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, q);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    search('无匹配');
    expect(document.querySelector('.cz-2fa-memo')).toBeNull();
    search('测试备忘');
    const row = document.querySelector<HTMLButtonElement>('.cz-2fa-memo')!;
    expect(row.textContent).toContain('123 456');
    await act(async () => row.click());
    expect(copy).toHaveBeenCalledWith(expect.anything(), 'note', 'demo');
  });

  it('上锁后旧请求返回不能覆盖重新解锁后的数据', async () => {
    const client = makeClient();
    let finish!: (data: TwoFaData) => void;
    vi.mocked(client.getData).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    mount(hub(client));
    await flush();
    expect(client.getData).toHaveBeenCalledOnce();
    act(() => clearVaultUnlock());
    await unlock();
    await act(async () => finish(buildScenarioData('warn').data));
    expect(document.querySelector('.cz-2fa-code, .vh-otphero__code')).toBeNull();
    expect(document.body.textContent).toContain('还没有动态验证码');
  });

  it('多标签取交集，Escape 先清筛选，再退出分组', async () => {
    const onClose = vi.fn();
    mount(hub(populated(), 'e-gh', 1, onClose));
    await flush();
    const tags = [...document.querySelectorAll<HTMLButtonElement>('.cz-2fa-chip')];
    for (const name of ['开发', 'SSH']) act(() => tags.find(b => b.textContent === name)!.click());
    expect(document.querySelectorAll('.cz-2fa-chip.is-on')).toHaveLength(2);
    expect(document.querySelectorAll('[data-entry-id]')).toHaveLength(1);
    expect(document.querySelector('[data-entry-id=e-gh]')).toBeTruthy();
    fireEsc();
    expect(document.querySelectorAll('.cz-2fa-chip.is-on')).toHaveLength(0);
    expect(document.querySelector('.cz-2fa-crumb.is-cur')?.textContent).toBe('工作账号');
    fireEsc();
    expect(document.querySelector('.cz-2fa-crumb.is-cur')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('取消解锁关闭保险箱后可重新打开并加载', async () => {
    const client = makeClient();
    const onClose = vi.fn();
    vi.mocked(client.getData).mockRejectedValueOnce(new VaultLockedError());
    mount(hub(client, undefined, 1, onClose));
    await flush();
    expect(document.body.textContent).toContain('隐私已上锁');
    fireEsc();
    expect(onClose).toHaveBeenCalledOnce();
    act(() => root!.render(null));
    vi.mocked(vaultUnlockClient.status).mockResolvedValue({ masterSet: true, unlocked: false, autoLock: { value: 15, unit: 'minute' } });
    await act(async () => root!.render(hub(client)));
    await unlock();
    expect(document.body.textContent).not.toContain('隐私已上锁');
    expect(vi.mocked(client.getData).mock.calls.length).toBeGreaterThan(1);
  });

  it('解锁成功后重试原删除操作', async () => {
    const client = populated();
    vi.mocked(client.deleteEntry).mockRejectedValueOnce(new VaultLockedError()).mockResolvedValue({ ok: true });
    mount(hub(client, 'e-gh'));
    await flush();
    const remove = () => [...document.querySelectorAll('button')].filter(b => b.textContent === '删除').at(-1)!.click();
    act(remove);
    await act(async () => remove());
    expect(document.body.textContent).toContain('隐私已上锁');
    await unlock();
    const [first, second] = vi.mocked(client.deleteEntry).mock.calls;
    expect(first[0]).toBe('e-gh');
    expect(second).toEqual(first);
  });

  it('点击行复制，箭头只选择，上锁移除密钥和码', async () => {
    const copy = vi.spyOn(browser, 'copyText').mockResolvedValue(true);
    mount(hub(populated()));
    await flush();
    const arrow = document.querySelector<HTMLButtonElement>('[data-entry-id=e-google]')!;
    await act(async () => arrow.closest<HTMLElement>('.cz-2fa-row')!.click());
    expect(copy).toHaveBeenCalledWith(expect.stringMatching(/^\d{6}$/));
    expect(document.querySelector('.cz-2fa-row.is-copied')).toBeTruthy();
    act(() => arrow.click());
    expect(copy).toHaveBeenCalledOnce();
    expect(document.querySelector('.vh-dhead')?.textContent).toContain('Google');
    act(() => document.querySelector<HTMLButtonElement>('.cz-2fa-detail__actions button')!.click());
    expect(document.querySelector<HTMLInputElement>('.cz-2fa-input.is-mono')?.value).toBeTruthy();
    act(() => clearVaultUnlock());
    expect(document.querySelector('.cz-2fa-form, .cz-2fa-code, .vh-otphero__code')).toBeNull();
    expect(document.body.textContent).toContain('隐私已上锁');
  });

  it('加载后按 seq 定位嵌套分组与详情', async () => {
    const client = populated();
    mount(hub(client, 'e-aws'));
    await flush();
    expect(document.querySelector('.cz-2fa-crumb.is-cur')?.textContent).toContain('生产集群');
    expect(document.querySelector('.vh-dhead')?.textContent).toContain('Amazon');
    act(() => root!.render(hub(client, 'e-gh', 2)));
    expect(document.querySelector('.cz-2fa-crumb.is-cur')?.textContent).toBe('工作账号');
    expect(document.querySelector('.vh-dhead')?.textContent).toContain('GitHub');
  });
});

describe('TwoFactorMenus / TwoFactorPanel 子弹窗 Esc', () => {
  it('2FA 子弹窗打开时按 Esc 只关子弹窗，不关面板；再按 Esc 才关面板', async () => {
    const onClose = vi.fn();
    mount(hub(makeClient(), undefined, 1, onClose));
    await flush();

    // 打开管理菜单 → 管理标签（子弹窗）
    const manageBtn = document.body.querySelector<HTMLButtonElement>('[aria-label="设置"]')!;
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
