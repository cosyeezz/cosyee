// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PiModelsDialog } from './PiModelsDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type Load = ComponentProps<typeof PiModelsDialog>['load'];
let host: HTMLElement;
let root: Root;
const close = vi.fn();
const load = vi.fn<Load>();
const original = { range: 'specified' as const, models: ['one', 'two'] };

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  close.mockClear();
  load.mockReset().mockResolvedValue(original);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const mount = async () => { await act(async () => root.render(<PiModelsDialog id="p1" title="测试" onClose={close} load={load} />)); };
const button = (name: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === name || b.getAttribute('aria-label') === name);
const check = () => document.querySelector<HTMLInputElement>('input[type=checkbox]')!;
const click = async (name: string) => { await act(async () => button(name)!.click()); };
const closed = async () => {
  expect(button('放弃修改')).toBeUndefined();
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
};

it.each(['取消', '关闭', 'Escape'])('范围或勾选变更后 %s 询问，可继续或放弃', async method => {
  await mount();
  if (method === '取消') await click('自动获取');
  else act(() => check().click());
  if (method === 'Escape') {
    act(() => { check().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
  } else await click(method);
  expect(close).not.toHaveBeenCalled();
  await click('继续编辑');
  if (method === '取消') expect(button('清空选择')).toBeUndefined();
  else expect(check().checked).toBe(false);
  await click('取消');
  await click('放弃修改');
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(load).toHaveBeenCalledOnce();
});

it('初始读取中取消不询问', async () => {
  load.mockImplementationOnce(() => new Promise(() => {}));
  await mount();
  await click('取消');
  await closed();
});

it('预览不改变基线，恢复原勾选和范围后直接关闭', async () => {
  load.mockResolvedValueOnce(original).mockResolvedValueOnce({ range: 'auto', models: ['three'] });
  await mount();
  await click('重新拉取');
  act(() => check().click());
  act(() => check().click());
  await click('自动获取');
  await click('指定模型');
  await click('关闭');
  await closed();
});

it('保存失败仍保护草稿，重试成功直接离开', async () => {
  load.mockResolvedValueOnce(original).mockRejectedValueOnce(new Error('断线'));
  await mount();
  act(() => check().click());
  await click('保存');
  await click('取消');
  await click('继续编辑');
  await click('保存');
  expect(load).toHaveBeenLastCalledWith({ id: 'p1', action: 'save', range: 'specified', models: ['two'] });
  await closed();
});
