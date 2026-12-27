// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { createManageClient } from './manageClient';

const fetcher = vi.fn<typeof fetch>();
const headerOf = (i: number) => new Headers(fetcher.mock.calls[i]![1]?.headers).get('x-cosyee-ui-client');
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', fetcher.mockImplementation(async () => new Response('[]')));
});
afterEach(() => { vi.unstubAllGlobals(); fetcher.mockReset(); });

it('在内置浏览器里打开登录页时，带上发起登录的那个界面编号', async () => {
  await createManageClient().listLogins();
  await api.browserOpen('login-agy-g1', `${location.origin}/api/manage/logins/f1/open`);
  expect(fetcher.mock.calls[1]![0]).toBe('/api/browser/open');
  expect(headerOf(0)).toMatch(/^[a-f0-9]{32}$/);
  expect(headerOf(1)).toBe(headerOf(0));
});
it.each(['https://example.test/', 'https://example.test?next=/api/manage/logins/f1/open', 'https://example.test/?next=/api/manage/logins/f1/open', `${location.origin}/api/manage/accounts`])('打开普通网址 %s 不带界面编号', async url => {
  await api.browserOpen('default', url);
  expect(headerOf(0)).toBeNull();
  expect(localStorage.length).toBe(0);
});
