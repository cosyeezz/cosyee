// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi, onTestFinished } from 'vitest';
import { MemoPinList } from './MemoPins';
import { defaultVaultMemoClient } from '../../../core/vault/memoClient';
import * as browser from '../../../core/browser';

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

it('文本转验证码默认不同步，独立切换同步不回传原密钥，复制取最新码', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const patch = vi.fn().mockResolvedValue(undefined);
  const copy = vi.spyOn(browser, 'copyText').mockResolvedValue(true);
  const pinCode = vi.fn().mockResolvedValue({ code: '123456', period: 30 });
  const props = { client: { ...defaultVaultMemoClient, pinCode }, itemId: 'note',
    onPatchUi: patch, onToast: vi.fn(), onUsed: vi.fn() };
  const pin = { id: 'demo', label: '', text: 'JBSWY3DPEHPK3PXP', at: 10 };
  const click = (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
  const edit = '[title="编辑固定项"]';
  const save = 'button[type=submit]';
  const toggle = '[role=switch]';
  act(() => root.render(<MemoPinList {...props} pins={[pin]} />));
  await click(edit);
  await click('.ui-seg__item:last-child');
  expect(host.querySelector<HTMLInputElement>('input[type=password]')?.value).toBe(pin.text);
  expect(host.querySelector(toggle)?.getAttribute('aria-checked')).toBe('false');
  await click(save);
  expect(patch).toHaveBeenCalledWith({ 'pins.demo': { label: '', text: '', at: 10,
    otp: { input: pin.text, sync: false } } });
  const otp = { ...pin, text: '', otp: { period: 30, sync: false } };
  await act(async () => root.render(<MemoPinList {...props} pins={[otp]} />));
  expect(host.innerHTML).not.toContain(pin.text);
  expect(host.querySelector('.cz-2fa-code')?.textContent?.replace(/\s/g, '')).toBe('123456');
  pinCode.mockResolvedValue({ code: '654321', period: 30 });
  await click('.cz-vault-pin__copy');
  expect(copy).toHaveBeenCalledWith('654321');
  pinCode.mockRejectedValueOnce(new Error('取码失败'));
  await click('.cz-vault-pin__copy');
  expect(copy).toHaveBeenCalledTimes(1);
  await click(edit);
  expect(host.querySelector<HTMLInputElement>('input[type=password]')?.value).toBe('');
  await click(toggle);
  await click(save);
  expect(patch).toHaveBeenLastCalledWith({ 'pins.demo': { label: '', text: '', at: 10, otp: { sync: true } } });
});
