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
    expect(el.textContent).not.toMatch(/hidden-|a@example/);
    expect(el.textContent).toContain('b@example.org');
    const click = async (name: string, index = 0) => {
      const target = Array.from(el.querySelectorAll('button')).filter(b => b.textContent === name)[index];
      await act(async () => target!.click());
    };
    for (const name of ['主账号','密码','备用邮箱','动态码','网站']) await click(name);
    await click('网站',1);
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
