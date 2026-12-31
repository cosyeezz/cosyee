// 管理账号面板（居中对话框 + 左侧服务商导航 + 每个账号一行 + ⋯ 菜单）的测试辅助：jsdom 里点导航、找行、开 ⋯ 菜单。
import { act } from 'react';
import { expect } from 'vitest';
import { pickSelect } from '../kit/selectTestUtils';

const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const flush = async () => {
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
};

export const managerDialog = () => document.querySelector<HTMLElement>('[role="dialog"].cz-am');

/** 右侧一次只渲染选中的服务商：取某个服务商的面板，没选中就先点它的导航标签 */
export function managerSection(title: string): HTMLElement | null {
  const mgr = managerDialog();
  if (!mgr) return null;
  const find = () => mgr.querySelector<HTMLElement>(`section.mc-accounts[aria-label="${title}"]`);
  if (!find()) {
    const tab = [...mgr.querySelectorAll<HTMLButtonElement>('nav[aria-label="账号类型"] button')]
      .find((t) => t.querySelector(':scope > span')?.textContent === title);
    if (tab) click(tab);
  }
  return find();
}

export async function continueLogin(place = 'host', line = 'direct') {
  await pickSelect(document.querySelector('[role="combobox"][aria-label="位置"]')!, place);
  await pickSelect(document.querySelector('[role="combobox"][aria-label="线路"]')!, line);
  const next = [...document.querySelectorAll<HTMLButtonElement>('.cz-mg-login button')].find(el => el.textContent === '继续')!;
  expect(next.disabled).toBe(false);
  await act(async () => { next.click(); });
  await flush();
}

/** 服务商面板里的账号行 */
export const managerRows = (title: string) => [...(managerSection(title)?.querySelectorAll<HTMLElement>('.cz-am-row') ?? [])];
export const managerRowOf = (title: string, name: string) =>
  managerRows(title).find((r) => r.querySelector('.cz-am-name')?.textContent === name);

/** 打开行尾「⋯」菜单（Radix 触发器认 pointerdown，不认 click） */
export async function openRowMenu(row: Element) {
  const more = row.querySelector<HTMLElement>('.cz-am-more')!;
  act(() => { more.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, ctrlKey: false })); });
  await flush();
}
export const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
export const menuItem = (text: string) => menuItems().find((i) => i.querySelector('.ui-menu__label')?.textContent === text);

/** 某行「⋯」菜单里所有项的文字（看完用 Esc 关掉菜单） */
export async function menuLabelsOf(row: Element) {
  await openRowMenu(row);
  const labels = menuItems().map((i) => i.querySelector('.ui-menu__label')?.textContent);
  act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  await flush();
  return labels;
}

/** 点某行「⋯」菜单里的一项 */
export async function rowAct(row: Element, text: string) {
  await openRowMenu(row);
  const it = menuItem(text);
  expect(it, `菜单里没有「${text}」：${menuItems().map((i) => i.textContent).join(' / ')}`).toBeDefined();
  click(it!);
  await flush();
}
