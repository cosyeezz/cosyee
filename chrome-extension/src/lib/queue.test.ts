import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { batches, flush, saveBatch } from './queue';
import { api, connection } from './api';

const c = { port: 7878, token: 'local', profileId: 'p' };
beforeEach(() => {
  const store: Record<string, unknown> = { connection: c };
  vi.stubGlobal('chrome', { storage: { local: {
    get: async () => structuredClone(store),
    set: async (data: object) => Object.assign(store, structuredClone(data)),
    remove: async (keys: string[]) => keys.forEach(k => delete store[k]),
  } } });
});
afterEach(() => { vi.unstubAllGlobals(); });

it('离线不存正文，失败保留，按 profile 补交一次，再撤销', async () => {
  const item = { url: 'https://example.org', title: 't', archivedAt: 1, lastActiveAt: 0, content: 'secret' };
  await saveBatch('a', { items: [item], profileId: 'p' });
  expect(JSON.stringify(await batches())).not.toContain('secret');
  const archive = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ ids: ['id'] });
  const client = { archive, undo: vi.fn() };
  await flush('other', client);
  expect(archive).not.toHaveBeenCalled();
  await expect(flush('p', client)).rejects.toThrow();
  await flush('p', client);
  await flush('p', client);
  expect(archive).toHaveBeenCalledTimes(2);
  expect(archive.mock.calls[1][0].items[0]).not.toHaveProperty('content');
  await saveBatch('a', { ...(await batches()).a, undo: true });
  await flush('p', client);
  expect(client.undo).toHaveBeenCalledWith({ ids: ['id'] });
  expect(await batches()).toEqual({});
});

it.each([401, 403, 409])('处理 HTTP %i', async status => {
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 'VAULT_DISABLED' }), { status }));
  vi.stubGlobal('fetch', fetch);
  await expect(api(c).settings()).rejects.toMatchObject({ code: status === 409 ? 'VAULT_DISABLED' : 'UNPAIRED' });
  expect(await connection()).toEqual(status === 409 ? c : undefined);
  expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:7878/api/tabs/ext/settings',
    expect.objectContaining({ headers: { 'x-cosyee-ext-token': 'local' } }));
});