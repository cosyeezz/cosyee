// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMockManageClient } from '../../dev/manage/mock';
import { githubMock } from '../../dev/manage/githubMock';
import { githubApi } from './githubApi';
import { UserPage } from './UserPage';

let host: HTMLElement;
let root: Root;
const client = createMockManageClient('default');
const render = () => act(async () => root.render(<UserPage client={client} />));
const click = (label: string) => act(async () => {
  [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!.click();
});
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  const current = githubApi.resume();
  if (current) githubApi.finish(current);
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function mock(state: string) {
  const reply = githubMock(state);
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => reply(path, init));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

it.each([['signed-out', '登录 GitHub'], ['signed-in', '@sky'], ['env', '令牌来自环境变量'], ['missing-cli', 'winget install']])('%s 展示账号状态', async (state, label) => {
  mock(state);
  await render();
  expect(host.textContent).toContain(label);
  expect([...host.querySelectorAll('button')].some(b => b.textContent === '退出')).toBe(state === 'signed-in');
});

it('显示设备码，离开不轮询，返回继续，取消沿用同一个客户端', async () => {
  const fetcher = mock('pending');
  await render();
  await click('登录 GitHub');
  expect(host.textContent).toContain('ABCD-EFGH');
  await act(async () => root.render(null));
  const count = fetcher.mock.calls.length;
  await vi.advanceTimersByTimeAsync(8000);
  expect(fetcher.mock.calls.length).toBe(count);
  await render();
  await click('取消');
  expect(host.textContent).toContain('登录 GitHub');
  const writes = fetcher.mock.calls.filter(([url, init]) => url.startsWith('/api/github/') && init?.method !== 'GET').map(([, init]) => init!);
  expect(writes.map(i => [i.method, i.body])).toEqual([['POST', '{}'], ['DELETE', '{}']]);
  const ids = writes.map(i => new Headers(i.headers).get('x-cosyee-ui-client'));
  expect(ids[0]).toMatch(/^[a-f0-9]{32}$/);
  expect(ids[1]).toBe(ids[0]);
});

it.each([['expired', '已过期'], ['failed', '登录失败'], ['done', '@sky']])('登录终态 %s 停止轮询', async (scene, text) => {
  const fetcher = mock(scene);
  await render();
  await click('登录 GitHub');
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(host.textContent).toContain(text);
  const count = fetcher.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(fetcher.mock.calls.length).toBe(count);
});
