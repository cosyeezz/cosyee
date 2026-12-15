// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VaultMemoClient } from '../../../core/vault/memoClient';
import type { VaultItemPatch, VaultItemView } from '../../../core/vault/memoTypes';

const mocks = vi.hoisted(() => ({
  copyText: vi.fn<(text: string) => Promise<boolean>>(),
}));

vi.mock('../../../core/browser', () => ({
  copyText: mocks.copyText,
}));

import {
  LEGACY_PRIMARY_ACCOUNT_ID,
  buildAccountGroupPatch,
  parseAccountGroup,
  useAccountGroup,
  type AccountRow,
} from './useAccountGroup';

function makeItem(overrides: Partial<VaultItemView> = {}): VaultItemView {
  return {
    id: 'login-1',
    rev: 3,
    title: 'GitHub',
    note: '原有正文',
    types: ['login'],
    tags: ['开发'],
    params: {
      'login.url': 'https://github.com',
      'login.username': 'alice',
      'login.password': { has: true },
      'login.profile': 'work',
    },
    custom: {},
    ui: {
      'pins.legacy': { label: '恢复码说明', text: '旧固定项原文', at: 10 },
    },
    uses: 2,
    local: {},
    del: null,
    mergedInto: null,
    createdHlc: '0001700000000-0000-dev',
    updatedHlc: '0001700000001-0000-dev',
    ...overrides,
  };
}

describe('parseAccountGroup & buildAccountGroupPatch', () => {
  it('将旧单账号条目映射为默认主行，不回显密码或动态码', () => {
    const item = makeItem();
    const parsed = parseAccountGroup(item);
    expect(parsed).toEqual({
      url: 'https://github.com',
      hasStoredAccounts: false,
      rows: [
        {
          id: LEGACY_PRIMARY_ACCOUNT_ID,
          alias: '',
          account: 'alice',
          password: '',
          otp: '',
          url: '',
          profile: 'work',
          fields: [],
          hasPassword: true,
          hasOtp: false,
        },
      ],
    });
  });

  it('按 order 排序解析多条目，且忽略历史残留的敏感字段名', () => {
    const item = makeItem({
      ui: {
        'pins.legacy': { label: '说明', text: '保留', at: 1 },
        'accounts.r2': {
          alias: '小号',
          account: 'bob',
          url: 'https://github.com/login',
          profile: 'personal',
          fields: [{ key: '邮箱', value: 'bob@example.com' }],
          order: 1,
          hasPassword: true,
          hasOtp: true,
          otpPeriod: 30,
        },
        'accounts.r1': {
          alias: '主号',
          account: 'alice',
          url: '',
          profile: 'work',
          fields: [],
          order: 0,
          hasPassword: true,
          hasOtp: false,
        },
      },
    });
    const parsed = parseAccountGroup(item);
    expect(parsed.hasStoredAccounts).toBe(true);
    expect(parsed.rows.map((r) => r.id)).toEqual(['r1', 'r2']);
    expect(parsed.rows[0]?.password).toBe('');
    expect(parsed.rows[0]?.hasPassword).toBe(true);
    expect(parsed.rows[0]?.hasOtp).toBe(false);
    expect(parsed.rows[1]?.otp).toBe('');
    expect(parsed.rows[1]?.hasPassword).toBe(true);
    expect(parsed.rows[1]?.hasOtp).toBe(true);
    expect(parsed.rows[1]?.fields).toEqual([{ key: '邮箱', value: 'bob@example.com' }]);
  });

  it('构建 patch 时保留旧 pins 原文、继承旧密码、生成删除墓碑并同步 login.*', () => {
    const legacy = makeItem({
      params: {
        'login.url': ['https://github.com', 'https://gist.github.com'],
        'login.username': 'alice',
        'login.password': { has: true },
        'login.profile': 'work',
      },
    });

    const patch = buildAccountGroupPatch(
      legacy,
      [
        {
          id: LEGACY_PRIMARY_ACCOUNT_ID,
          alias: '主号',
          account: 'alice',
          password: '',
          otp: '',
          url: '',
          profile: 'work',
          fields: [{ key: '角色', value: 'Owner' }],
        },
        {
          id: 'r2',
          alias: '小号',
          account: 'bob',
          password: 'pw2',
          otp: 'JBSWY3DPEHPK3PXP',
          url: '',
          profile: 'personal',
          fields: [],
        },
      ],
      'https://github.com',
    );

    expect(patch.expectedRev).toBe(3);
    expect(patch.u).not.toHaveProperty('pins.legacy');
    expect(patch.u?.['accounts.primary']).toMatchObject({
      alias: '主号',
      account: 'alice',
      order: 0,
      inheritLegacyPassword: true,
    });
    expect(patch.u?.['accounts.primary']).not.toHaveProperty('password');
    expect(patch.u?.['accounts.r2']).toMatchObject({
      alias: '小号',
      account: 'bob',
      order: 1,
      password: 'pw2',
      otp: 'JBSWY3DPEHPK3PXP',
    });
    // 未改首个 URL 时保留多 URL 数组
    expect(patch.params).toEqual({
      'login.username': 'alice',
      'login.profile': 'work',
    });

    // 删除已有条目时写入 null 墓碑
    const stored = makeItem({
      ui: {
        'pins.legacy': { label: '说明', text: '旧原文', at: 1 },
        'accounts.primary': { alias: '主号', account: 'alice', url: '', profile: 'work', fields: [], order: 0 },
        'accounts.r2': { alias: '小号', account: 'bob', url: '', profile: 'personal', fields: [], order: 1 },
      },
    });
    const delPatch = buildAccountGroupPatch(
      stored,
      [
        {
          id: 'primary',
          alias: '主号',
          account: 'alice',
          password: '',
          otp: '',
          url: '',
          profile: 'work',
          fields: [],
        },
      ],
      'https://github.com/new',
    );
    expect(delPatch.u?.['accounts.r2']).toBeNull();
    expect(delPatch.u).not.toHaveProperty('pins.legacy');
    expect(delPatch.params).toEqual({
      'login.username': 'alice',
      'login.profile': 'work',
      'login.url': 'https://github.com/new',
    });
  });
});

describe('useAccountGroup', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.clearAllMocks();
  });

  it('单参调用即可读取旧数据，save 同步更新 rows/url/busy/error，copyOtp 复用服务端算码并复制', async () => {
    const initial = makeItem();
    const updated = makeItem({
      rev: 4,
      params: {
        'login.url': 'https://github.com',
        'login.username': 'alice',
        'login.password': { has: true },
        'login.profile': 'work',
      },
      ui: {
        'pins.legacy': { label: '恢复码说明', text: '旧固定项原文', at: 10 },
        'accounts.primary': {
          alias: '主号',
          account: 'alice',
          url: '',
          profile: 'work',
          fields: [],
          order: 0,
          hasPassword: true,
          hasOtp: false,
        },
        'accounts.r2': {
          alias: '小号',
          account: 'bob',
          url: '',
          profile: 'personal',
          fields: [{ key: '备注', value: 'CI' }],
          order: 1,
          hasPassword: true,
          hasOtp: true,
          otpPeriod: 30,
        },
      },
    });

    const updateItem = vi.fn<(id: string, patch: VaultItemPatch) => Promise<VaultItemView>>().mockResolvedValue(updated);
    const accountOtpCode = vi.fn<(itemId: string, rowId: string) => Promise<{ code: string; period: number }>>()
      .mockResolvedValueOnce({ code: '246810', period: 30 })
      .mockRejectedValueOnce(new Error('未找到账号动态码'));
    const revealAccountPassword = vi.fn<(itemId: string, rowId: string) => Promise<string | null>>()
      .mockResolvedValueOnce('real-bob-pw')
      .mockResolvedValueOnce('real-alice-pw')
      .mockResolvedValueOnce(null);
    const client = { updateItem, accountOtpCode, revealAccountPassword } as unknown as VaultMemoClient;
    mocks.copyText.mockResolvedValue(true);

    let latest!: ReturnType<typeof useAccountGroup>;
    let singleArg!: ReturnType<typeof useAccountGroup>;

    function Harness({ item }: { item: VaultItemView }) {
      singleArg = useAccountGroup(item);
      latest = useAccountGroup(item, { client });
      return null;
    }

    await act(async () => {
      root.render(<Harness item={initial} />);
    });

    expect(singleArg.url).toBe('https://github.com');
    expect(singleArg.rows).toHaveLength(1);
    expect(latest.rows[0]?.account).toBe('alice');
    expect(latest.busy).toBe(false);
    expect(latest.error).toBe('');

    const nextRows: AccountRow[] = [
      { ...latest.rows[0]!, alias: '主号' },
      {
        id: 'r2',
        alias: '小号',
        account: 'bob',
        password: 'pw2',
        otp: 'JBSWY3DPEHPK3PXP',
        url: '',
        profile: 'personal',
        fields: [{ key: '备注', value: 'CI' }],
      },
    ];

    await act(async () => {
      await latest.save(nextRows, 'https://github.com');
    });

    expect(updateItem).toHaveBeenCalledOnce();
    expect(latest.busy).toBe(false);
    expect(latest.error).toBe('');
    expect(latest.rows.map((r) => r.id)).toEqual(['primary', 'r2']);
    expect(latest.rows[1]?.password).toBe('');
    expect(latest.rows[1]?.otp).toBe('');

    // copyOtp 成功
    let ok = false;
    await act(async () => {
      ok = await latest.copyOtp(latest.rows[1]!);
    });
    expect(ok).toBe(true);
    expect(accountOtpCode).toHaveBeenCalledWith('login-1', 'r2');
    expect(mocks.copyText).toHaveBeenCalledWith('246810');
    expect(latest.error).toBe('');

    // copyOtp 失败返回 false 并记录错误
    let ok2 = true;
    await act(async () => {
      ok2 = await latest.copyOtp(latest.rows[0]!);
    });
    expect(ok2).toBe(false);
    expect(latest.error).toBe('未找到账号动态码');

    // copyPassword：通过服务端解封复制真实密码，绝不复制占位符
    let pwOk = false;
    await act(async () => {
      pwOk = await latest.copyPassword(latest.rows[1]!);
    });
    expect(pwOk).toBe(true);
    expect(revealAccountPassword).toHaveBeenCalledWith('login-1', 'r2');
    expect(mocks.copyText).toHaveBeenLastCalledWith('real-bob-pw');

    // 即使调用方误传掩码占位符，也必须走服务端解封真实密码而非复制占位符
    let maskOk = false;
    await act(async () => {
      maskOk = await latest.copyPassword({ ...latest.rows[0]!, password: '••••••••' });
    });
    expect(maskOk).toBe(true);
    expect(revealAccountPassword).toHaveBeenCalledWith('login-1', 'primary');
    expect(mocks.copyText).toHaveBeenLastCalledWith('real-alice-pw');

    // 无密码时返回 false 并设置错误
    let emptyOk = true;
    await act(async () => {
      emptyOk = await latest.copyPassword(latest.rows[0]!);
    });
    expect(emptyOk).toBe(false);
    expect(latest.error).toBe('未保存密码');
  });

  it('save 失败时记录 error 并向上抛出', async () => {
    const initial = makeItem();
    const updateItem = vi.fn().mockRejectedValue(new Error('动态码密钥无效'));
    const client = { updateItem } as unknown as VaultMemoClient;

    let latest!: ReturnType<typeof useAccountGroup>;
    function Harness({ item }: { item: VaultItemView }) {
      latest = useAccountGroup(item, { client });
      return null;
    }

    await act(async () => {
      root.render(<Harness item={initial} />);
    });

    await act(async () => {
      await expect(latest.save(latest.rows, latest.url)).rejects.toThrow('动态码密钥无效');
    });
    expect(latest.busy).toBe(false);
    expect(latest.error).toBe('动态码密钥无效');
  });
});
