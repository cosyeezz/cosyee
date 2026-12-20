// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, setAuthRejectedHandler } from './api';
import { accountStore } from './accounts';
import type { Bootstrap } from '@cosyee/shared';

const bootstrapBody: Bootstrap = {
  version: 'test', platform: 'test', homeDir: '/tmp', supportsMixedPick: false,
  defaults: { model: 'sonnet', effort: 'medium' }, remote: false, promptCountdown: {} as never,
};
function deferred() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => {
  setAuthRejectedHandler(undefined);
  accountStore.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('仅当前代的 bootstrap/snapshot 403 触发授权失败；延迟旧 403 与其它业务 403 不触发', async () => {
  const handler = vi.fn();
  setAuthRejectedHandler(handler);
  const fetcher = vi.mocked(fetch);

  // 旧 bootstrap 延迟 403：新 bootstrap 已成功后不再触发授权失败。
  const stale = deferred();
  fetcher.mockReturnValueOnce(stale.promise);
  const old = api.bootstrap().catch(e => e);
  fetcher.mockResolvedValueOnce(Response.json(bootstrapBody));
  await expect(api.bootstrap()).resolves.toEqual(bootstrapBody);
  stale.resolve(new Response(null, { status: 403 }));
  expect(await old).toMatchObject({ status: 403 });
  expect(handler).not.toHaveBeenCalled();

  // 当前代 snapshot 403 与 bootstrap 403 触发固定提示。
  fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(api.accountSnapshot()).rejects.toThrow('授权已失效，请重新授权');
  expect(handler).toHaveBeenCalledTimes(1);
  fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(api.bootstrap()).rejects.toThrow('授权已失效，请重新授权');
  expect(handler).toHaveBeenCalledTimes(2);

  // 授权失败后账号功能不再发请求（侧栏菜单的显式重试也需被挡住）。
  const beforeBlocked = fetcher.mock.calls.length;
  await expect(api.accountSnapshot()).rejects.toThrow('授权已失效，请重新授权');
  expect(fetcher.mock.calls.length).toBe(beforeBlocked);

  // 新的成功 bootstrap 开启下一周期后，其它单项业务 403 仍不得清缓存/退出登录。
  fetcher.mockResolvedValueOnce(Response.json(bootstrapBody));
  await expect(api.bootstrap()).resolves.toEqual(bootstrapBody);
  // 其它单项业务 403 不得清缓存/退出登录。
  fetcher.mockResolvedValueOnce(Response.json({ error: '业务拒绝' }, { status: 403 }));
  await expect(api.engines()).rejects.toMatchObject({ status: 403 });
  expect(handler).toHaveBeenCalledTimes(2);
});

it('bootstrap 成功推进一代，旧 snapshot 403 不会命中新的一代', async () => {
  const handler = vi.fn();
  setAuthRejectedHandler(handler);
  const fetcher = vi.mocked(fetch);
  const staleSnapshot = deferred();
  fetcher.mockReturnValueOnce(staleSnapshot.promise);
  const old = api.accountSnapshot().catch(e => e);
  fetcher.mockResolvedValueOnce(Response.json(bootstrapBody));
  await expect(api.bootstrap()).resolves.toEqual(bootstrapBody);
  staleSnapshot.resolve(new Response(null, { status: 403 }));
  expect(await old).toMatchObject({ status: 403 });
  expect(handler).not.toHaveBeenCalled();
});

it('真实清空账号缓存后，旧的 bootstrap 403 不再命中当前代', async () => {
  const handler = vi.fn();
  setAuthRejectedHandler(handler);
  const fetcher = vi.mocked(fetch);
  const stale = deferred();
  fetcher.mockReturnValueOnce(stale.promise);
  const old = api.bootstrap().catch(e => e);
  accountStore.clear();
  stale.resolve(new Response(null, { status: 403 }));
  expect(await old).toMatchObject({ status: 403 });
  expect(handler).not.toHaveBeenCalled();
});
