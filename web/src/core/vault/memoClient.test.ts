import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../api';
import { defaultVaultMemoClient, isVaultLockedError, VaultLockedError } from './memoClient';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('defaultVaultMemoClient', () => {
  it('recognizes only vault lock errors', () => {
    expect(isVaultLockedError(new VaultLockedError())).toBe(true);
    expect(isVaultLockedError(new ApiError('', 403, { code: 'vault_locked' }))).toBe(true);
    expect(isVaultLockedError(new ApiError('', 403, {}))).toBe(false);
    expect(isVaultLockedError(new ApiError('', 401, { code: 'vault_locked' }))).toBe(false);
  });

  it('shares the unlock token only with scoped API requests', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse({ token: 'shared' }));
    vi.stubGlobal('fetch', fetchMock);
    await defaultVaultMemoClient.unlock('secret');
    await api.twoFaData();
    await api.vaultStatus();
    await api.mailRemoveAccount('test');
    await api.mailAccounts();
    await api.mailList();
    await api.keepLoginList('x');
    await api.workspaces();
    await defaultVaultMemoClient.lock();
    await api.twoFaData();
    const tokens = fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get('x-cosyee-vault-unlock'));
    expect(tokens.slice(1, 8)).toEqual([...Array(6).fill('shared'), null]);
    expect(tokens[9]).toBeNull();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends x-cosyee-vault-unlock header after unlock and clears it on lock', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ token: 'tok-abc', expiresAt: 12345 }))
      .mockResolvedValueOnce(jsonResponse({ items: [] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ items: [] }));
    vi.stubGlobal('fetch', fetchMock);

    await defaultVaultMemoClient.unlock('secret-master');
    await defaultVaultMemoClient.listItems();

    const secondInit = fetchMock.mock.calls[1]?.[1];
    expect(secondInit?.headers).toMatchObject({
      'x-cosyee-vault-unlock': 'tok-abc',
    });

    await defaultVaultMemoClient.lock();
    await defaultVaultMemoClient.listItems();

    const fourthInit = fetchMock.mock.calls[3]?.[1];
    expect(fourthInit?.headers).toMatchObject({
      'x-cosyee-vault-unlock': '',
    });
  });

  it('throws VaultLockedError and clears token on 403 vault_locked', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ token: 'tok-expire', expiresAt: 999 }))
      .mockResolvedValueOnce(jsonResponse({ code: 'vault_locked', error: 'locked' }, 403))
      .mockResolvedValueOnce(jsonResponse({ items: [] }));
    vi.stubGlobal('fetch', fetchMock);

    await defaultVaultMemoClient.unlock('secret-master');
    await expect(defaultVaultMemoClient.reveal('item-1', 'login.password')).rejects.toBeInstanceOf(VaultLockedError);

    await defaultVaultMemoClient.listItems();
    const afterLockInit = fetchMock.mock.calls[2]?.[1];
    expect(afterLockInit?.headers).toMatchObject({
      'x-cosyee-vault-unlock': '',
    });
  });

  it('serializes listItems query parameters correctly', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ items: [] }))
      .mockResolvedValueOnce(jsonResponse({ items: [] }));
    vi.stubGlobal('fetch', fetchMock);

    await defaultVaultMemoClient.listItems({
      type: 'login',
      tag: '工作',
      source: 'session',
      pending: true,
      q: 'vpn',
    });

    const url = String(fetchMock.mock.calls[0]?.[0]);
    expect(url.startsWith('/api/vault/items?')).toBe(true);
    const params = new URL(url, 'http://localhost').searchParams;
    expect(params.get('type')).toBe('login');
    expect(params.get('tag')).toBe('工作');
    expect(params.get('source')).toBe('session');
    expect(params.get('pending')).toBe('1');
    expect(params.get('q')).toBe('vpn');

    await defaultVaultMemoClient.listItems({ pending: false, q: undefined });
    const url2 = String(fetchMock.mock.calls[1]?.[0]);
    const params2 = new URL(url2, 'http://localhost').searchParams;
    expect(params2.get('pending')).toBe('0');
    expect(params2.has('q')).toBe(false);
  });

  it('验证码配置走独立路径，旧服务拒绝后不向普通固定项接口重试', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({ error: '未找到' }, 404));
    vi.stubGlobal('fetch', fetchMock);
    await expect(defaultVaultMemoClient.updateItem('memo', { u: {
      'pins.demo': { label: '', text: '', at: 1, otp: { sync: false, input: 'JBSWY3DPEHPK3PXP' } },
    } })).rejects.toThrow('未找到');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/vault/items/memo/pin-otp');
  });

  it('requests pinCode and listPinOtps with encoded paths and unlock header', async () => {
    const synced = [
      { itemId: 'item-1', id: 'pin-1', label: '登录码', period: 30, title: 'GitHub' },
    ];
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ token: 'tok-otp', expiresAt: 9999 }))
      .mockResolvedValueOnce(jsonResponse({ code: '123456', period: 30 }))
      .mockResolvedValueOnce(jsonResponse({ pins: synced }))
      .mockResolvedValueOnce(jsonResponse({ code: 'vault_locked', error: 'locked' }, 403));
    vi.stubGlobal('fetch', fetchMock);

    await defaultVaultMemoClient.unlock('secret-master');
    const codeRes = await defaultVaultMemoClient.pinCode!('item/1', 'pin#1');
    expect(codeRes).toEqual({ code: '123456', period: 30 });
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/vault/items/item%2F1/pins/pin%231/code');
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: 'GET',
      headers: { 'x-cosyee-vault-unlock': 'tok-otp' },
    });

    const pins = await defaultVaultMemoClient.listPinOtps!();
    expect(pins).toEqual(synced);
    expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/vault/pin-otps');
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({
      method: 'GET',
      headers: { 'x-cosyee-vault-unlock': 'tok-otp' },
    });

    await expect(defaultVaultMemoClient.listPinOtps!()).rejects.toBeInstanceOf(VaultLockedError);
  });

  it('账号分组写入走独立路径且 accountOtpCode/revealAccountPassword 带解锁头', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ token: 'tok-acct', expiresAt: 9999 }))
      .mockResolvedValueOnce(jsonResponse({ error: '未找到' }, 404))
      .mockResolvedValueOnce(jsonResponse({ code: '654321', period: 30 }))
      .mockResolvedValueOnce(jsonResponse({ value: 'row-secret' }));
    vi.stubGlobal('fetch', fetchMock);

    await defaultVaultMemoClient.unlock('secret-master');
    await expect(
      defaultVaultMemoClient.updateItem('acct-1', {
        u: { 'accounts.r1': { alias: '主号', account: 'alice', url: '', profile: '', fields: [], order: 0, password: 'pw' } },
      }),
    ).rejects.toThrow('未找到');
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/vault/items/acct-1/account-group');

    const codeRes = await defaultVaultMemoClient.accountOtpCode!('acct/1', 'row#1');
    expect(codeRes).toEqual({ code: '654321', period: 30 });
    expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/vault/items/acct%2F1/accounts/row%231/code');
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({
      method: 'GET',
      headers: { 'x-cosyee-vault-unlock': 'tok-acct' },
    });

    const pw = await defaultVaultMemoClient.revealAccountPassword!('acct/1', 'row#1');
    expect(pw).toBe('row-secret');
    expect(fetchMock.mock.calls[3]?.[0]).toBe('/api/vault/items/acct%2F1/accounts/row%231/reveal');
    expect(fetchMock.mock.calls[3]?.[1]).toMatchObject({
      method: 'POST',
      headers: { 'x-cosyee-vault-unlock': 'tok-acct' },
    });
  });
});
