// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { BrowserProfileStatus } from '@cosyee/shared';
import type { VaultItemView, VaultTypeView } from '../../../core/vault/memoTypes';
import { MemoEditForm, type MemoFormValues } from './MemoEditForm';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TYPES: VaultTypeView[] = [
  {
    key: 'login',
    label: '网站账号',
    builtin: true,
    rev: 1,
    updated: '1',
    params: [
      { key: 'url', label: '网址', kind: 'url', sensitive: false },
      { key: 'username', label: '用户名', kind: 'text', sensitive: false },
      { key: 'password', label: '密码', kind: 'secret', sensitive: true },
      { key: 'profile', label: '浏览器身份', kind: 'text', sensitive: false },
    ],
  },
];

const PROFILES: BrowserProfileStatus[] = [
  { id: 'default', name: '默认身份', running: true, display: 'hidden', owner: 'ai', url: null, title: null, viewers: 0 },
  { id: 'p_work', name: '工作身份', running: false, display: 'closed', owner: 'ai', url: null, title: null, viewers: 0 },
];

function makeExistingLogin(overrides: Partial<VaultItemView> = {}): VaultItemView {
  return {
    id: 'item_main',
    rev: 1,
    title: 'B站大号',
    note: '',
    types: ['login'],
    tags: [],
    params: {
      'login.url': 'https://www.bilibili.com/',
      'login.username': 'alice',
      'login.profile': 'default',
    },
    custom: {},
    ui: {},
    uses: 0,
    local: {},
    del: null,
    mergedInto: null,
    createdHlc: '1',
    updatedHlc: '1',
    ...overrides,
  };
}

let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('MemoEditForm 同站多账号身份隔离', () => {
  it('同域名已有账号占用所选浏览器身份时提示冲突，支持一键新建专属身份并提交新身份 ID', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    const submitted: { value?: MemoFormValues } = {};
    const onCreateProfile = vi.fn(async (name: string): Promise<BrowserProfileStatus> => ({
      id: 'p_alt01',
      name,
      running: false,
      display: 'closed',
      owner: 'ai',
      url: null,
      title: null,
      viewers: 0,
    }));

    await act(async () => {
      root!.render(
        <MemoEditForm
          mode="edit"
          editingId="item_sub"
          initial={{
            title: 'B站小号',
            tags: [],
            types: ['login'],
            note: '',
            params: {
              'login.url': 'https://bilibili.com/account',
              'login.username': 'bob',
              'login.profile': 'default',
            },
          }}
          types={TYPES}
          existingItems={[makeExistingLogin()]}
          keepLoginItems={[{ vaultItemId: 'item_main', account: 'alice', profile: 'default', siteId: 'bilibili.com' } as import('@cosyee/shared').KeepLoginItem]}
          browserProfiles={PROFILES}
          onCreateProfile={onCreateProfile}
          submitLabel="保存"
          storageKey="test-memo-edit"
          onSubmit={(v) => { submitted.value = v; }}
          onCancel={() => undefined}
        />,
      );
    });

    const warn = document.querySelector('.cz-vault-form__warn');
    expect(warn?.textContent).toContain('B站大号');
    expect(warn?.textContent).toContain('一键新建专属身份');

    const createBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('一键新建专属身份'));
    expect(createBtn).toBeTruthy();

    await act(async () => {
      createBtn!.click();
    });

    expect(onCreateProfile).toHaveBeenCalledWith('bilibili-bob');
    expect(document.querySelector('.cz-vault-form__warn')).toBeNull();

    const submitBtn = [...document.querySelectorAll('button')].find((b) => b.getAttribute('type') === 'submit');
    await act(async () => {
      submitBtn!.click();
    });

    if (!submitted.value) throw new Error('未提交备忘表单');
    expect(submitted.value.params['login.profile']).toBe('p_alt01');
  });
});
