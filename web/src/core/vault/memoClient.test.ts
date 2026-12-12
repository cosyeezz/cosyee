import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultVaultMemoClient, VaultLockedError } from './memoClient';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('defaultVaultMemoClient', () => {
  afterEach(() => {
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
});
