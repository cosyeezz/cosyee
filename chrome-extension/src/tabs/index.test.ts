import { afterEach, expect, it, vi } from 'vitest';
import { notification, scan } from './index';
import { batches } from '../lib/queue';
import { day } from './idle';

afterEach(() => vi.unstubAllGlobals());
const c = { profileId: 'p', port: 7878, token: 'token' };
const url = 'https://example.org/';
function setup(permission: boolean, check: boolean | 'error' | 'offline') {
  const store: Record<string, unknown> = {};
  const tab = { id: 1, url, title: 'tab', lastAccessed: Date.now() - 8 * day };
  const executeScript = vi.fn().mockResolvedValue([{ result: 'temporary' }]);
  const create = vi.fn().mockResolvedValue({});
  const remove = vi.fn().mockResolvedValue(undefined);
  const sent: Record<string, unknown> = {};
  vi.stubGlobal('chrome', {
    storage: {
      local: { get: async () => structuredClone(store),
        set: async (data: object) => Object.assign(store, structuredClone(data)) },
      session: { get: async () => ({}) },
    },
    history: { search: async () => [] },
    tabs: { get: async () => tab, query: async () => [tab], create, remove },
    permissions: { contains: async () => permission },
    scripting: { executeScript },
    notifications: { create: vi.fn(), clear: vi.fn() },
  });
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (check === 'offline') throw new Error('offline');
    const name = path.split('/').at(-1)!;
    if (init.body) sent[name] = JSON.parse(String(init.body));
    if (name === 'settings') return Response.json({ siteThresholds: {} });
    if (name === 'check') return check === 'error' ? new Response('', { status: 500 }) :
      Response.json({ allowed: { [url]: check } });
    return Response.json({ ids: ['a'] });
  });
  return { executeScript, create, remove, sent };
}
it.each([
  [false, true, false], [true, false, false], [true, 'error', false], [true, true, true],
] as const)('权限 %s、检查 %s 时抓取正文 %s', async (permission, check, capture) => {
  const { executeScript, sent, remove, create } = setup(permission, check);
  expect(await scan(c)).toBe(1);
  expect(remove).toHaveBeenCalledWith(1);
  expect(executeScript).toHaveBeenCalledTimes(capture ? 1 : 0);
  expect(JSON.stringify(sent.archive).includes('temporary')).toBe(capture);
  const queue = await batches();
  expect(JSON.stringify(queue)).not.toContain('temporary');
  await notification(Object.keys(queue)[0], true, c);
  expect(create).toHaveBeenCalledWith({ url, active: false });
  expect(sent['undo-archive']).toEqual({ ids: ['a'] });
});
it('离线归档仍可撤销，取消补交', async () => {
  const { executeScript, create } = setup(true, 'offline');
  expect(await scan(c)).toBe(1);
  expect(executeScript).not.toHaveBeenCalled();
  const key = Object.keys(await batches())[0];
  await notification(key, true, c);
  expect(create).toHaveBeenCalledOnce();
  expect(await batches()).toEqual({});
});