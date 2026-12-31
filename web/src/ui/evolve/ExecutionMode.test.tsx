// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isRemoteHost, reqRemote } from '../../core/api';
import { ExecutionMode } from './ExecutionMode';

vi.mock('../../core/api', () => ({ isRemoteHost: vi.fn(), reqRemote: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const request = vi.mocked(reqRemote);
const onSaved = vi.fn();
const standard = { global: 'standard', override: null, effective: 'standard' };
const ultra = { global: 'ultra', override: null, effective: 'ultra' };
let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.resetAllMocks();
});
const show = async (sessionId?: string) => act(async () => { root.render(<ExecutionMode sessionId={sessionId} onSaved={onSaved} />); });
const click = async (text: string, scope = '') => act(async () => {
  const selector = scope ? `[aria-label="${scope}执行模式"] button` : 'button';
  Array.from(host.querySelectorAll<HTMLButtonElement>(selector)).find((b) => b.textContent === text)!.click();
});

it('全局保存不覆盖当前会话；继承后按全局生效', async () => {
  request.mockResolvedValueOnce({ ...standard, override: 'standard' }).mockResolvedValue(ultra);
  await show('s1');
  expect(request).toHaveBeenCalledWith('GET', '/api/execution-mode?sessionId=s1', undefined);
  await click('Ultra', '全局');
  expect(request).toHaveBeenLastCalledWith('POST', '/api/execution-mode', { mode: 'ultra' });
  expect(host.querySelector('[role=status]')?.textContent).toContain('生效：Standard');
  await click('继承', '当前会话');
  expect(request).toHaveBeenLastCalledWith('POST', '/api/execution-mode?sessionId=s1', { mode: 'inherit' });
  expect(host.querySelector('[role=status]')?.textContent).toContain('已保存。保存不会打断当前轮，下次重建时生效：Ultra');
  expect(onSaved).toHaveBeenCalledTimes(2);
});

it('无会话只显示全局，读取失败可重试，保存失败保留原值', async () => {
  request.mockRejectedValueOnce(new Error('断开')).mockResolvedValueOnce(standard).mockRejectedValueOnce(new Error('拒绝'));
  await show();
  expect(host.textContent).toContain('读取失败：断开');
  await click('重试');
  expect(host.textContent).not.toContain('继承');
  await click('Ultra', '全局');
  expect(host.textContent).toContain('保存失败：拒绝');
  expect(host.querySelector('[data-state=on]')?.textContent).toBe('Standard');
  expect(onSaved).not.toHaveBeenCalled();
});

it('切换会话后忽略旧会话的迟到响应', async () => {
  let finish!: (value: unknown) => void;
  request.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; })).mockResolvedValue(ultra);
  await show('s1');
  await show('s2');
  await act(async () => { finish(standard); });
  expect(host.querySelector('[role=status]')?.textContent).toContain('生效：Ultra');
});

it('远端页面不显示也不请求', async () => {
  vi.mocked(isRemoteHost).mockReturnValue(true);
  await show('s1');
  expect(host.childElementCount).toBe(0);
  expect(request).not.toHaveBeenCalled();
});
