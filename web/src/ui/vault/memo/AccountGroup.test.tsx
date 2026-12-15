// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { VaultItemView } from '../../../core/vault/memoTypes';
import { AccountGroup } from './AccountGroup';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const m = vi.hoisted(() => ({
  copy: vi.fn(async () => true), open: vi.fn(() => true),
  password: vi.fn(async () => true),
  otp: vi.fn(async () => true),
  rows: [
    { id: 'a', alias: '主账号', account: 'a@example.org', password: '', otp: '', hasPassword: true, hasOtp: true,
      profile: 'p1', url: '', fields: [{ key: '备用邮箱', value: 'hidden-c' }] },
    { id: 'b', alias: '', account: 'b@example.org', profile: 'p2', url: 'https://other.example.org', fields: [] },
  ],
}));
vi.mock('./useAccountGroup', () => ({ useAccountGroup: () => ({
  url: 'https://example.org', rows: m.rows, copyOtp: m.otp, copyPassword: m.password,
}) }));
vi.mock('../../../core/vault/memoStore', () => ({ copySecretWithClear: m.copy }));
vi.mock('../../browser/links', () => ({ openInPanel: m.open }));
vi.mock('../../browser/useBrowserProfiles', () => ({
  useBrowserProfiles: () => ({ profiles: [{ id: 'p1' }, { id: 'p2' }], profileLabel: String }),
  BrowserProfilePicker: () => null,
}));
vi.mock('../../sidebar/authProfile', () => ({ startAccountAuth: vi.fn() }));

it('按别名显示、复制真实内容，并按条目选择网址与身份', async () => {
  const el = document.createElement('div');
  document.body.append(el);
  const root = createRoot(el);
  try {
    await act(async () => root.render(<AccountGroup item={{} as VaultItemView} toast={vi.fn()} used={vi.fn()} />));
    expect(el.textContent).toContain('a@example.org');
    expect(el.textContent).toContain('b@example.org');
    const click = async (name: string, index = 0) => {
      const target = Array.from(el.querySelectorAll('button')).filter(b => b.textContent === name)[index];
      await act(async () => target!.click());
    };
    await click('账号');
    expect(el.textContent).not.toContain('备用邮箱');
    await click('主账号');
    expect(el.textContent).toContain('https://example.org');
    expect(el.textContent).toContain('p1');
    expect(el.textContent).not.toContain('hidden-c');
    for (const name of ['密码','备用邮箱','动态码','访问页面']) await click(name);
    await click('主账号');
    expect(el.textContent).not.toContain('备用邮箱');
    await click('访问页面',1);
    expect(m.copy.mock.calls).toEqual([['a@example.org'], ['hidden-c']]);
    expect(m.password).toHaveBeenCalledWith(m.rows[0]);
    expect(m.otp).toHaveBeenCalledWith(m.rows[0]);
    expect(m.open.mock.calls).toEqual([['https://example.org/', 'p1'], ['https://other.example.org/', 'p2']]);
    await click('＋ 新增条目');
    const toggle = async (label: string) => {
      await act(async () => el.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());
    };
    const types = () => Array.from(el.querySelectorAll<HTMLInputElement>('fieldset input')).slice(2, 4).map(input => input.type);
    expect(types()).toEqual(['password', 'password']);
    await toggle('显示密码');
    expect(types()).toEqual(['text', 'password']);
    await toggle('显示动态码密钥');
    await toggle('隐藏密码');
    expect(types()).toEqual(['password', 'text']);
    await click('取消');
    await click('＋ 新增条目');
    expect(types()).toEqual(['password', 'password']);
  } finally {
    await act(async () => root.unmount());
    el.remove();
  }
});

it('按条目网址、账号、身份区分登录态，不借用分组下其他身份的结果', async () => {
  const el = document.createElement('div');
  const root = createRoot(el);
  const base = { enabled: true, expectHost: 'example.org', vaultItemId: 'group', lastResult: 'logged_out' };
  const render = (items: unknown[]) => act(async () => root.render(
    <AccountGroup item={{ id: 'group' } as VaultItemView} toast={vi.fn()} used={vi.fn()}
      keepLoginItems={items as import('@cosyee/shared').KeepLoginItem[]} />));
  const labels = () => Array.from(el.querySelectorAll('.cz-group-status'), node => node.textContent);
  try {
    const a = { ...base, profile: 'p1', account: 'A@example.org' };
    const b = { ...base, profile: 'p2', expectHost: 'other.example.org', lastResult: 'ok' };
    await render([b, a]);
    expect(labels()).toEqual(['需登录 · a@example.org', '正常 · b@example.org']);
    await render([a, a, { ...b, account: 'someone' }]);
    expect(labels()).toEqual(['未确认 · a@example.org', '未确认 · b@example.org']);
    await render([{ ...a, lastResult: 'ok', expiryKind: 'cookie', cookieExpiresAt: Date.now() - 5000 }]);
    expect(labels()[0]).toContain('已过期');
    const row = m.rows[0];
    const old = { ...row };
    try {
      row.profile = '';
      const open = async () => act(async () => Array.from(el.querySelectorAll('button')).find(b => b.textContent === '访问页面')!.click());
      await open();
      expect(el.querySelectorAll('[role=alert]')).toHaveLength(1);
      expect(el.querySelector('[role=alert]')?.textContent).toBe('请选择浏览器身份');
      await act(async () => Array.from(el.querySelectorAll('button')).find(b => b.textContent === '取消')!.click());
      row.url = 'https://';
      await open();
      expect(el.querySelectorAll('[role=alert]')).toHaveLength(2);
    } finally { Object.assign(row, old); }
  } finally { await act(async () => root.unmount()); }
});
