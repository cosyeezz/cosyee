// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, socket, VaultLockedError } from '../../../core/api';
import { setVaultUnlockToken, vaultUnlockToken } from '../../../core/vault/unlockToken';
import { useVaultGate, type VaultGate } from './useVaultGate';
import { VaultHub } from './VaultHub';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let gate: VaultGate;
let receive: Parameters<typeof socket.on>[0];
let status: { masterSet: boolean; unlocked: boolean; expiresAt?: number; unavailable?: boolean };

function Probe() {
  gate = useVaultGate();
  return null;
}

beforeEach(() => {
  root = createRoot(document.createElement('div'));
  status = { masterSet: true, unlocked: true, expiresAt: Date.now() + 60000 };
  vi.spyOn(socket, 'on').mockImplementation(fn => {
    receive = fn;
    return () => {};
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/api/browser/keep-login')) return Response.json({ items: [] });
    if (url.endsWith('/status')) return Response.json(status);
    if (url.endsWith('/unlock')) return Response.json({ token: 'fresh', expiresAt: Date.now() + 60000 });
    return Response.json({ code: 'vault_locked' }, { status: 403 });
  }));
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
  setVaultUnlockToken('');
});

it('独立窗口只兑换一次并在锁定广播后清除令牌', async () => {
  const redeem = vi.fn();
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (url.endsWith('/redeem')) {
      redeem(JSON.parse(String(options.body)));
      return Response.json({ token: 'child', expiresAt: status.expiresAt });
    }
    return Response.json({ ...status, unlocked: vaultUnlockToken() === 'child' });
  });
  function Child() {
    gate = useVaultGate('once');
    return null;
  }
  await act(async () => root.render(<Child />));
  await act(async () => root.render(<Child />));
  expect(redeem).toHaveBeenCalledTimes(1);
  expect(redeem).toHaveBeenCalledWith({ code: 'once' });
  expect(vaultUnlockToken()).toBe('child');
  expect(gate.locked).toBe(false);
  act(() => receive({ t: 'vault.lock', state: 'locked' }));
  expect(vaultUnlockToken()).toBe('');
  expect(gate.locked).toBe(true);
});

it('fails closed when master state is unavailable', async () => {
  status = { masterSet: false, unlocked: false, unavailable: true };
  await act(async () => root.render(<Probe />));
  expect(gate.unavailable && gate.locked).toBe(true);
});

it('expires even without a socket event', async () => {
  vi.useFakeTimers();
  status.expiresAt = Date.now() + 500;
  await act(async () => root.render(<Probe />));
  expect(gate.locked).toBe(false);
  act(() => { vi.advanceTimersByTime(500); });
  expect(gate.locked).toBe(true);
});

it('clears on socket lock and discards late results', async () => {
  setVaultUnlockToken('old');
  await act(async () => root.render(<Probe />));
  const late = gate.withUnlock(async () => 'sensitive');
  act(() => receive({ t: 'vault.lock', state: 'locked' }));
  expect(gate.generation).toBe(1);
  expect(gate.locked).toBe(true);
  expect(vaultUnlockToken()).toBe('');
  await expect(late).rejects.toMatchObject({ name: 'AbortError' });
});

it('locks on a protected mail response', async () => {
  setVaultUnlockToken('old');
  await act(async () => root.render(<Probe />));
  await act(async () => { await expect(api.mailList()).rejects.toBeInstanceOf(VaultLockedError); });
  expect(gate.locked).toBe(true);
  expect(vaultUnlockToken()).toBe('');
});

it('shares one unlock across concurrent retries', async () => {
  await act(async () => root.render(<Probe />));
  const run = vi.fn().mockRejectedValueOnce(new VaultLockedError()).mockRejectedValueOnce(new VaultLockedError())
    .mockResolvedValue('ok');
  let results!: Promise<unknown[]>;
  await act(async () => { results = Promise.all([gate.withUnlock(run), gate.withUnlock(run)]); });
  expect(gate.locked).toBe(true);
  await act(async () => gate.unlock('pw'));
  await expect(results).resolves.toEqual(['ok', 'ok']);
  expect(run).toHaveBeenCalledTimes(4);
});

it('keeps content unmounted while locked', async () => {
  status.unlocked = false;
  const render = vi.fn(() => null);
  await act(async () => root.render(<VaultHub open mode="dock" onClose={vi.fn()} renderTab={render} />));
  expect(document.querySelector('input[type=password]')).toBeTruthy();
  expect(render).not.toHaveBeenCalled();
});

it('keeps the collapsed dock list in the grid but inert', async () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1080, 720));
  await act(async () => root.render(
    <VaultHub open mode="dock" onClose={vi.fn()} renderTab={(_, ctx) => ctx.panes('list', 'detail')} />,
  ));
  act(() => document.querySelector<HTMLButtonElement>('[aria-label="收起列表"]')!.click());
  const list = document.querySelector<HTMLElement>('.vh-list')!;
  expect(list.inert).toBe(true);
  expect(list.hidden).toBe(false);
});

it('scrolls the selected tab into view on initial mail open and tab change', async () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 700, 720));
  const scroll = vi.fn();
  HTMLElement.prototype.scrollIntoView = scroll;
  try {
    await act(async () => root.render(
      <VaultHub open mode="dock" onClose={vi.fn()} target={{ tab: 'mail', seq: 1 }}
        renderTab={(_, ctx) => ctx.panes('list', 'detail')} />,
    ));
    expect(document.querySelector<HTMLElement>('.vh-list')!.hidden).toBe(true);
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
    const selected = document.querySelector('.vh-tabs [data-state=on]');
    expect(selected?.textContent).toBe('邮件');
    expect(scroll.mock.contexts.at(-1)).toBe(selected);
    const note = Array.from(document.querySelectorAll('.vh-tabs button')).find(b => b.textContent === '备忘') as HTMLButtonElement;
    act(() => note.click());
    expect(scroll.mock.contexts.at(-1)).toBe(note);
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  }
});

it('navigates between list and detail pages on mobile widths and supports deep-link target', async () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));
  const onClose = vi.fn();
  await act(async () => root.render(
    <VaultHub
      open
      mode="dock"
      onClose={onClose}
      renderTab={(_, ctx) => ctx.panes(
        <button type="button" data-pick onClick={ctx.closeDrawer}>打开条目</button>,
        <div data-detail>详情内容</div>,
      )}
    />,
  ));
  const list = () => document.querySelector<HTMLElement>('.vh-list')!;
  const detail = () => document.querySelector<HTMLElement>('.vh-detail')!;
  expect(list().hidden).toBe(false);
  expect(detail().hidden).toBe(true);
  expect(document.querySelector('.vh-tabs')).toBeTruthy();

  act(() => document.querySelector<HTMLButtonElement>('[data-pick]')!.click());
  expect(list().hidden).toBe(true);
  expect(detail().hidden).toBe(false);
  expect(document.querySelector('.vh-tabs')).toBeNull();

  act(() => document.querySelector<HTMLButtonElement>('[aria-label="返回列表"]')!.click());
  expect(list().hidden).toBe(false);
  expect(detail().hidden).toBe(true);
  expect(onClose).not.toHaveBeenCalled();

  await act(async () => root.render(
    <VaultHub
      open
      mode="dock"
      onClose={onClose}
      target={{ tab: 'otp', itemId: 'otp-1', seq: 2 }}
      renderTab={(_, ctx) => ctx.panes('list', 'detail')}
    />,
  ));
  expect(list().hidden).toBe(true);
  expect(detail().hidden).toBe(false);
});

it('switches tabs and only follows new target sequences', async () => {
  const show = (seq: number) => act(async () => root.render(
    <VaultHub open mode="dock" onClose={vi.fn()} target={{ tab: 'mail', messageId: 'm', seq }}
      renderTab={(tab, ctx) => <output>{tab}-{ctx.target?.seq}</output>} />,
  ));
  await show(1);
  const output = () => document.querySelector('output')?.textContent;
  expect(output()).toBe('mail-1');
  const note = Array.from(document.querySelectorAll('button')).find(b => b.textContent === '备忘')!;
  act(() => note.click());
  await show(1);
  expect(output()).toBe('note-');
  await show(2);
  expect(output()).toBe('mail-2');
});

it('allows access without a master password and refreshes on focus', async () => {
  status = { masterSet: false, unlocked: false };
  await act(async () => root.render(<Probe />));
  expect(gate.locked).toBe(false);
  status = { masterSet: true, unlocked: false };
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(gate.locked).toBe(true);
});

it('cancels a pending retry when the gate closes', async () => {
  status.unlocked = false;
  await act(async () => root.render(<Probe />));
  const run = vi.fn(async () => 'sensitive');
  const result = gate.withUnlock(run);
  act(() => root.render(null));
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(run).not.toHaveBeenCalled();
});

it('keeps a refreshed token when a previous request returns locked', async () => {
  setVaultUnlockToken('old');
  await act(async () => root.render(<Probe />));
  const result = gate.withUnlock(() => api.mailList());
  setVaultUnlockToken('new');
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(vaultUnlockToken()).toBe('new');
  expect(gate.locked).toBe(false);
});

it('内置浏览器可以切换到身份管理，登录态深链返回登录态', async () => {
  const profile = { id: 'default', name: '默认身份', running: false, display: 'closed',
    owner: 'ai', url: null, title: null, viewers: 0 } as const;
  const create = vi.spyOn(api, 'browserCreateProfile').mockImplementation(async name => ({ ...profile, id: 'new-id', name }));
  const rename = vi.spyOn(api, 'browserRenameProfile').mockImplementation(async (id, name) => ({ ...profile, id, name }));
  vi.spyOn(api, 'browserStatus').mockResolvedValue({ profiles: [profile] } as Awaited<ReturnType<typeof api.browserStatus>>);
  const show = (seq: number) => act(async () => root.render(
    <VaultHub open mode="dock" onClose={vi.fn()} target={{ tab: 'sessions', seq, loginId: 'site' }}
      renderTab={() => <div>登录态详情</div>} />));
  await show(1);
  expect(document.querySelector('.vh-tabs [data-state=on]')?.textContent).toBe('内置浏览器');
  await act(async () => document.querySelector<HTMLButtonElement>('.vh-browser-nav button:last-child')!.click());
  expect(document.querySelector('.vh-profiles')?.textContent).toContain('默认身份');
  const submitName = async (button: string, name: string) => {
    await act(async () => document.querySelector<HTMLButtonElement>(button)!.click());
    const input = document.querySelector<HTMLInputElement>('.vh-profiles form input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, name);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => document.querySelector<HTMLButtonElement>('.vh-profiles [type=submit]')!.click());
  };
  await submitName('.vh-profiles button', '工作');
  expect(create).toHaveBeenCalledWith('工作');
  const remove = vi.spyOn(api, 'browserDeleteProfile').mockResolvedValue({ ok: true });
  expect(document.querySelector('[aria-label="删除默认身份"]')).toBeNull();
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="删除工作"]')!.click());
  expect(remove).not.toHaveBeenCalled();
  await act(async () => document.querySelector<HTMLButtonElement>('.vh-delete-profile button')!.click());
  expect(remove).not.toHaveBeenCalled();
  vi.mocked(api.browserStatus).mockResolvedValueOnce({
    profiles: [profile, { ...profile, id: 'new-id', name: '工作二' }],
  } as Awaited<ReturnType<typeof api.browserStatus>>);
  await submitName('[aria-label="重命名工作"]', '工作二');
  expect(rename).toHaveBeenCalledWith('new-id', '工作二');
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="删除工作二"]')!.click());
  expect(document.querySelector('.vh-delete-profile')?.textContent).toContain('浏览器数据和本机映射，其他设备的绑定不变');
  await act(async () => document.querySelector<HTMLButtonElement>('.vh-delete-profile button:last-child')!.click());
  expect(remove).toHaveBeenCalledWith('new-id');
  vi.mocked(api.browserStatus).mockResolvedValue({ profiles: [{ ...profile, running: true }] } as Awaited<ReturnType<typeof api.browserStatus>>);
  const start = vi.spyOn(api, 'browserTabNew').mockResolvedValue({ targetId: 'test' });
  await act(async () => Array.from(document.querySelectorAll<HTMLButtonElement>('.vh-profiles button')).find(b => b.textContent === '启动')!.click());
  expect(start).toHaveBeenCalledWith('default');
  const stop = vi.spyOn(api, 'browserStopProfile').mockResolvedValue({ ok: true });
  await act(async () => Array.from(document.querySelectorAll<HTMLButtonElement>('.vh-profiles button')).find(b => b.textContent === '停止')!.click());
  expect(stop).toHaveBeenCalledWith('default');
  const search = document.querySelector<HTMLInputElement>('.vh-profiles input[type=search]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, '不存在');
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(document.querySelector('.vh-profiles')?.textContent).toContain('没有匹配的身份');
  await show(2);
  expect(document.querySelector('.vh-profiles')).toBeNull();
  expect(document.body.textContent).toContain('登录态详情');
});

it('在独立身份页按账号行直接定位，返回身份列表后可重复定位', async () => {
  const profile = { id: 'default', name: '默认身份', running: false, display: 'closed',
    owner: 'ai', url: null, title: null, viewers: 0 } as const;
  vi.spyOn(api, 'browserStatus').mockResolvedValue({ profiles: [profile] } as Awaited<ReturnType<typeof api.browserStatus>>);
  vi.spyOn(api, 'keepLoginList').mockResolvedValue({ items: [
    { id: 'exact-row', account: 'demo', profile: 'default', siteId: 'example.org', status: 'out' } as import('@cosyee/shared').KeepLoginItem,
  ] });
  await act(async () => root.render(<VaultHub open mode="dock" target={{ tab: 'sessions', seq: 9 }}
    onClose={vi.fn()} renderTab={(_, ctx) => <div>{ctx.target?.tab === 'sessions' && ctx.target.loginId}</div>} />));
  for (let pass = 0; pass < 2; pass++) {
    await act(async () => document.querySelector<HTMLButtonElement>('.vh-browser-nav button:last-child')!.click());
    const row = Array.from(document.querySelectorAll<HTMLButtonElement>('.vh-profiles button')).find(b => b.textContent?.includes('demo'));
    await act(async () => row!.click());
    expect(document.body.textContent).toContain('exact-row');
    expect(document.querySelector('.vh-profiles')).toBeNull();
  }
});
