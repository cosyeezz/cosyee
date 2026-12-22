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

const sampleProfile = { id: 'default', name: '默认身份', running: false, display: 'closed',
  owner: 'ai', url: null, title: null, viewers: 0 } as const;
const record = {
  id: 'exact-row', account: 'demo', profile: 'default', siteId: 'example.org', status: 'out',
  name: 'Example', url: 'https://example.org', logicalId: 'default', rowId: 'row', vaultItemId: 'v',
  paused: true, revision: '1', ruleVersion: '3', ruleSource: 'builtin', reason: '未登录', conflict: false,
} as const;

function browserFixtures() {
  vi.spyOn(api, 'browserStatus').mockResolvedValue({ profiles: [sampleProfile] } as Awaited<ReturnType<typeof api.browserStatus>>);
  vi.spyOn(api, 'keepLoginList').mockResolvedValue({ items: [record] });
  vi.spyOn(api, 'keepLoginGroups').mockResolvedValue({ groups: [] });
  vi.spyOn(api, 'keepLoginMigration').mockResolvedValue({ report: null });
}
const showBrowser = (seq: number, loginId?: string) => act(async () => root.render(
  <VaultHub open mode="dock" onClose={vi.fn()} target={{ tab: 'sessions', seq, loginId }} />));

const click = (selector: string) => act(async () => {
  const button = document.querySelector<HTMLButtonElement>(selector);
  expect(button, selector).toBeTruthy();
  button!.click();
});
const type = (selector: string, value: string) => act(() => {
  const input = document.querySelector<HTMLInputElement>(selector)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});

async function manage(name: string) {
  await act(async () => {
    document.querySelector('.vh-profiles [aria-haspopup=menu]')!.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
  });
  const item = Array.from(document.querySelectorAll<HTMLElement>('[role=menuitem]')).find(n => n.textContent === name);
  expect(item, name).toBeTruthy();
  await act(async () => item!.click());
}

it('在同一个浏览器页管理身份，保护默认身份和删除确认，支持重新定位', async () => {
  browserFixtures();
  const create = vi.spyOn(api, 'browserCreateProfile').mockImplementation(async name => ({ ...sampleProfile, id: 'new-id', name }));
  const rename = vi.spyOn(api, 'browserRenameProfile').mockImplementation(async (id, name) => ({ ...sampleProfile, id, name }));
  await showBrowser(1, 'exact-row');
  expect(document.querySelector('.vh-tabs [data-state=on]')?.textContent).toBe('内置浏览器');
  await click('.vh-browser-nav button:last-child');
  expect(document.querySelector('.vh-profiles')?.textContent).toContain('默认身份');
  const start = vi.spyOn(api, 'browserTabNew').mockResolvedValue({ targetId: 'test' });
  vi.mocked(api.browserStatus).mockResolvedValue({ profiles: [{ ...sampleProfile, running: true }] } as Awaited<ReturnType<typeof api.browserStatus>>);
  await manage('启动');
  expect(start).toHaveBeenCalledWith('default');
  const stop = vi.spyOn(api, 'browserStopProfile').mockResolvedValue({ ok: true });
  await manage('停止');
  expect(stop).toHaveBeenCalledWith('default');
  const submitName = async (name: string) => {
    type('[aria-label="身份名称"]', name);
    await click('[form=cz-profile-form]');
  };
  await click('[aria-label="新建身份"]');
  await submitName('工作');
  expect(create).toHaveBeenCalledWith('工作');
  expect(document.querySelector('.vh-profiles h2')?.textContent).toBe('工作');
  const remove = vi.spyOn(api, 'browserDeleteProfile').mockResolvedValue({ ok: true });
  await manage('删除身份');
  expect(remove).not.toHaveBeenCalled();
  await click('.cz-login-dialog-scrim .ui-btn--ghost');
  expect(remove).not.toHaveBeenCalled();
  vi.mocked(api.browserStatus).mockResolvedValueOnce({
    profiles: [sampleProfile, { ...sampleProfile, id: 'new-id', name: '工作二' }],
  } as Awaited<ReturnType<typeof api.browserStatus>>);
  await manage('重命名');
  await submitName('工作二');
  expect(rename).toHaveBeenCalledWith('new-id', '工作二');
  await manage('删除身份');
  expect(document.querySelector('#cz-profile-form')?.textContent).toContain('浏览器数据和本机映射，其他设备的绑定不变');
  await click('[form=cz-profile-form]');
  expect(remove).toHaveBeenCalledWith('new-id');
  await click('[aria-label="搜索身份、网站或账号"]');
  type('.cz-login-list input', '不存在');
  expect(document.querySelector('.cz-login-list')?.textContent).toContain('没有匹配的身份');
  await showBrowser(2, 'exact-row');
  expect(document.querySelector('.vh-profiles')).toBeNull();
  expect(document.querySelector('.cz-login-account')?.getAttribute('aria-label')).toBe('demo');
});

it('在身份页按账号行定位，逐级返回时保留选中和来源', async () => {
  browserFixtures();
  await showBrowser(9);
  for (let pass = 0; pass < 2; pass++) {
    await click('.vh-browser-nav button:last-child');
    await click('.cz-profile-link');
    expect(document.querySelector('.vh-login-row[aria-current]')?.getAttribute('data-login-id')).toBe('exact-row');
    expect(document.querySelector('.vh-profiles')).toBeNull();
    expect(document.querySelector('.cz-login-back')?.textContent).toContain('默认身份');
    await click('.cz-login-jump');
    expect(document.querySelector('[data-origin]')?.getAttribute('data-login-id')).toBe('exact-row');
    await click('.cz-login-back');
    await click('.cz-login-back');
    expect(document.querySelector('.vh-profiles h2')?.textContent).toBe('默认身份');
    expect(document.querySelector('.cz-login-back')).toBeNull();
    await click('.vh-browser-nav button:first-child');
  }
});

it('单条开关同步到身份视角，写入失败保持原值，不主动访问网站', async () => {
  browserFixtures();
  let items: import('@cosyee/shared').KeepLoginItem[] = [
    record, { ...record, id: 'other', siteId: 'other.example', url: 'https://other.example' },
  ];
  vi.mocked(api.keepLoginList).mockImplementation(async () => ({ items }));
  const check = vi.spyOn(api, 'keepLoginCheck');
  const save = vi.spyOn(api, 'keepLoginUpsert').mockImplementation(async change => {
    const next = { ...items.find(i => i.id === change.id)!, paused: !!change.paused };
    items = items.map(i => i.id === change.id ? next : i);
    return next;
  });
  await showBrowser(1);
  await click('.cz-login-account [role=switch]');
  expect(save).toHaveBeenCalledWith({ id: 'exact-row', paused: false });
  await click('.cz-login-jump');
  const states = () => Array.from(document.querySelectorAll('.cz-profile-site [role=switch]'), s => s.getAttribute('aria-checked'));
  expect(states()).toEqual(['true', 'false']);
  save.mockRejectedValueOnce(new Error('保存失败'));
  await click('.cz-profile-site [role=switch]');
  expect(states()).toEqual(['true', 'false']);
  expect(document.querySelector('.cz-refresh [role=alert]')?.textContent).toBe('保存失败');
  await click('.cz-profile-site [role=switch]');
  expect(states()).toEqual(['false', 'false']);
  await click('.cz-login-back');
  expect(document.querySelector('.cz-login-account [role=switch]')?.getAttribute('aria-checked')).toBe('false');
  expect(check).not.toHaveBeenCalled();
});

it('自动刷新提交中跨视角保持忙碌，失败时在当前视角恢复原值', async () => {
  browserFixtures();
  let reject!: (error: Error) => void;
  const save = vi.spyOn(api, 'keepLoginUpsert').mockImplementationOnce(() =>
    new Promise((_, fail) => { reject = fail; }));
  await showBrowser(1);
  await click('.cz-login-account [role=switch]');
  await click('.cz-login-jump');
  const control = () => document.querySelector<HTMLButtonElement>('.cz-profile-site [role=switch]')!;
  expect(control().getAttribute('aria-checked')).toBe('true');
  expect(control().disabled).toBe(true);
  await click('.cz-profile-site [role=switch]');
  expect(save).toHaveBeenCalledTimes(1);
  await act(async () => reject(new Error('未能保存')));
  expect(control().getAttribute('aria-checked')).toBe('false');
  expect(control().disabled).toBe(false);
  expect(document.querySelector('.cz-refresh [role=alert]')?.textContent).toBe('未能保存');
});

it('从身份添加网站会拦截重复绑定，取消不写入', async () => {
  browserFixtures();
  const save = vi.spyOn(api, 'keepLoginUpsert');
  await showBrowser(1);
  await click('.vh-browser-nav button:last-child');
  await manage('添加网站');
  type('[inputmode="url"]', 'https://example.org/another');
  type('[placeholder="邮箱、手机号或用户名"]', 'another');
  expect(document.querySelector('.cz-login-form [role=alert]')?.textContent).toContain('已绑定');
  const submit = () => document.querySelector<HTMLButtonElement>('.ui-dialog .ui-btn--primary')!;
  expect(submit().disabled).toBe(true);
  type('[inputmode="url"]', 'https://git-scm.com/');
  expect(submit().disabled).toBe(false);
  await click('.ui-dialog__foot .ui-btn--ghost');
  expect(save).not.toHaveBeenCalled();
});

it('筛选及折叠时显露目标，回退恢复输入和展开项，空身份不保留返回来源', async () => {
  browserFixtures();
  vi.mocked(api.browserStatus).mockResolvedValue({
    profiles: [sampleProfile, { ...sampleProfile, name: '备用 E', id: 'spare' }],
  } as Awaited<ReturnType<typeof api.browserStatus>>);
  await showBrowser(2);
  await click('.vh-browser-nav button:last-child');
  await click('[aria-label="搜索身份、网站或账号"]');
  type('.cz-login-list input', '备用');
  await click('.cz-lgroup__toggle');
  await click('.vh-browser-nav button:first-child');
  await click('.cz-login-fold');
  await click('.cz-login-jump');
  expect(document.querySelector('.vh-profile-row[aria-current]')?.getAttribute('data-profile-id')).toBe('default');
  await click('.cz-login-back');
  expect(document.querySelector('.cz-login-fold')?.getAttribute('aria-expanded')).toBe('true');
  await click('.vh-browser-nav button:last-child');
  expect(document.querySelector<HTMLInputElement>('.cz-login-list input')?.value).toBe('备用');
  expect(document.querySelector('.cz-lgroup__toggle')?.getAttribute('aria-expanded')).toBe('false');
  await click('[aria-label="搜索身份、网站或账号"]');
  await click('.cz-lgroup__toggle');
  await click('.vh-browser-nav button:first-child');
  await click('.cz-login-jump');
  await click('[data-profile-id=spare]');
  expect(document.querySelector('.cz-login-empty')).toBeTruthy();
  expect(document.querySelector('.cz-login-back')).toBeNull();
});

it('网站分组用按钮编辑，取消和重复名均不写入，保存不改账号绑定', async () => {
  browserFixtures();
  const write = vi.spyOn(api, 'keepLoginSaveGroups').mockImplementation(async groups => ({ groups }));
  const bind = vi.spyOn(api, 'keepLoginUpsert');
  await showBrowser(1);
  await click('[aria-label="新建分组"]');
  type('[aria-label="新分组名称"]', '草稿');
  await click('[aria-label="取消编辑分组"]');
  await click('[aria-label="新建分组"]');
  type('[aria-label="新分组名称"]', '其他');
  await click('[aria-label="保存分组"]');
  expect(document.querySelector('.cz-lgroup__err')?.textContent).toContain('重复');
  expect(write).not.toHaveBeenCalled();
  type('[aria-label="新分组名称"]', '工具');
  await click('[aria-label="保存分组"]');
  expect(write).toHaveBeenCalledWith([{ id: expect.any(String), name: '工具', sites: [] }]);
  expect(document.querySelector('[aria-label="重命名分组 工具"]')).toBeTruthy();
  expect(bind).not.toHaveBeenCalled();
});

it('规则弹窗显示身份名称，不显示内部标识，打开时只读取历史', async () => {
  browserFixtures();
  const action = vi.spyOn(api, 'keepLoginAction').mockResolvedValue({ versions: [] });
  await showBrowser(1);
  await click('.cz-login-fold:not([aria-expanded])');
  expect(document.querySelector('.cz-login-form strong')?.textContent).toBe('example.org · 默认身份');
  expect(action).toHaveBeenCalledTimes(1);
  expect(action).toHaveBeenCalledWith('exact-row', 'ruleHistory', undefined);
});

it('默认身份不提供删除命令，取消手动登录不检查、不写入、不打开网站', async () => {
  browserFixtures();
  const save = vi.spyOn(api, 'keepLoginUpsert');
  const action = vi.spyOn(api, 'keepLoginAction');
  const check = vi.spyOn(api, 'keepLoginCheck');
  await showBrowser(1);
  await click('.cz-login-actions .ui-btn--primary');
  await click('.cz-login-dialog-scrim .ui-btn--ghost');
  expect(action).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  expect(check).not.toHaveBeenCalled();
  await click('.vh-browser-nav button:last-child');
  await act(async () => {
    document.querySelector('.vh-profiles [aria-haspopup=menu]')!.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
  });
  expect(document.querySelector('[role=menu]')?.textContent).toContain('重命名');
  expect(document.querySelector('[role=menu]')?.textContent).not.toContain('删除身份');
});
