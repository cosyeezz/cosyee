// 测试用：在 jsdom 里操作 kit Select（Radix Select 用键盘打开，点选项选中）。
import { act } from 'react';

/** jsdom 缺的 DOM 接口（Radix Select 打开 / 滚动时会调用） */
export function stubSelectDom(): void {
  const proto = Element.prototype as unknown as Record<string, unknown>;
  proto.scrollIntoView ??= () => {};
  proto.hasPointerCapture ??= () => false;
  proto.releasePointerCapture ??= () => {};
}

/** 下拉按钮当前的值（Select 在按钮上写 data-value） */
export const selectValue = (trigger: HTMLElement): string => trigger.dataset.value ?? '';

/** 打开下拉并选中 value 对应的选项 */
export async function pickSelect(trigger: HTMLElement, value: string): Promise<void> {
  stubSelectDom();
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  const opt = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.dataset.value === value);
  if (!opt) throw new Error(`下拉里没有选项 ${value}`);
  await act(async () => {
    opt.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
}

/** 打开下拉，返回各选项的文字 */
export async function openSelect(trigger: HTMLElement): Promise<string[]> {
  stubSelectDom();
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  return [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((o) => o.textContent ?? '');
}
