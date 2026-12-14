// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi, onTestFinished } from 'vitest';
import { MemoPinList } from './MemoPins';

it('编辑固定项时允许清空名称，保留内容换行及原顺序，保存失败仍能重试', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
  const patch = vi.fn().mockRejectedValueOnce(new Error('保存失败')).mockResolvedValue(undefined);
  const pin = { id: 'demo', label: '旧名称', text: '旧内容', at: 10 };
  act(() => root.render(<MemoPinList pins={[pin]} onPatchUi={patch} onToast={vi.fn()} onUsed={vi.fn()} />));
  act(() => host.querySelector<HTMLButtonElement>('[title="编辑固定项"]')!.click());
  const fill = (el: HTMLInputElement | HTMLTextAreaElement, text: string) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, text);
    act(() => { el.dispatchEvent(new Event('input', { bubbles: true })); });
  };
  const save = host.querySelector<HTMLButtonElement>('button[type=submit]')!;
  fill(host.querySelector('input')!, '  ');
  fill(host.querySelector('textarea')!, ' ');
  expect(save.disabled).toBe(true);
  const text = '第一行\n  第二行';
  fill(host.querySelector('textarea')!, text);
  await act(async () => save.click());
  expect(host.querySelector('[role=alert]')?.textContent).toBe('保存失败');
  await act(async () => save.click());
  expect(patch).toHaveBeenLastCalledWith({ 'pins.demo': { label: '', text, at: 10 } });
  expect(host.querySelector('form')).toBeNull();
});
