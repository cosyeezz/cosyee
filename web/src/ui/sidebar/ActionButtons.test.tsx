// @vitest-environment jsdom
// 叠在菜单上的确认气泡：挂到 body、不被当成菜单外面、Esc 一次只关一层。
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CONFIRM_DELAY_MS, ConfirmActionButton } from './ActionButtons';
import { useDismiss } from './useDismiss';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
const onConfirm = vi.fn();

function Menu() {
  const [open, setOpen] = useState(true);
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(open, ref, () => setOpen(false));
  return <div ref={ref}>{open && <div className="menu"><ConfirmActionButton icon="trash" label="移除" confirmText="移除？" onConfirm={onConfirm} /></div>}</div>;
}

const pop = () => document.querySelector('.cz-sidebar__confirm');
const menu = () => document.querySelector('.menu');
const openPop = () => {
  act(() => { document.querySelector('.cz-sidebar__act')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  act(() => { vi.advanceTimersByTime(CONFIRM_DELAY_MS + 10); });
};
const esc = () => act(() => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });

beforeEach(() => {
  vi.useFakeTimers();
  onConfirm.mockClear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<Menu />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

it('气泡挂在 body 下；Esc 先关气泡（焦点还给按钮）再关菜单', () => {
  openPop();
  expect(pop()!.parentElement).toBe(document.body);
  esc();
  expect(pop()).toBeNull();
  expect(menu()).not.toBeNull();
  expect(document.activeElement?.className).toContain('cz-sidebar__act');
  esc();
  expect(menu()).toBeNull();
});

it('在气泡里按下鼠标不会关掉菜单，确认能触发', () => {
  openPop();
  const b = [...pop()!.querySelectorAll<HTMLButtonElement>('button')].find((x) => x.textContent === '删除')!;
  act(() => { b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
  expect(menu()).not.toBeNull();
  act(() => { b.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  expect(onConfirm).toHaveBeenCalledTimes(1);
});

it('点在两层外面：都关掉', () => {
  openPop();
  act(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
  expect(pop()).toBeNull();
  expect(menu()).toBeNull();
});

it('card 模式：打开居中 alertdialog、实底红按钮写数量、默认焦点在取消，支持取消/Esc/确认且不关底层菜单', () => {
  const onCardConfirm = vi.fn();
  function CardMenu() {
    const [open, setOpen] = useState(true);
    const ref = useRef<HTMLDivElement>(null);
    useDismiss(open, ref, () => setOpen(false));
    return (
      <div ref={ref}>
        {open && (
          <div className="menu">
            <ConfirmActionButton
              icon="trash"
              label="批量删除"
              confirmText="删除 3 个会话？"
              note="可在已删除里恢复"
              confirmLabel="删除 3 个会话"
              requireConfirm
              card
              onConfirm={onCardConfirm}
            />
          </div>
        )}
      </div>
    );
  }
  act(() => root.render(<CardMenu />));

  const trigger = () => document.querySelector<HTMLButtonElement>('[aria-label="批量删除"]')!;
  const dlg = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
  const btn = (text: string) => [...(dlg()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => b.textContent?.trim() === text);
  const openCard = () => {
    act(() => { trigger().dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    act(() => { vi.advanceTimersByTime(CONFIRM_DELAY_MS + 10); });
  };

  // 打开：居中 alertdialog，不是气泡，默认焦点在「取消」，确认键为实底红且写数量
  openCard();
  expect(pop()).toBeNull();
  expect(dlg()).not.toBeNull();
  expect(document.activeElement).toBe(btn('取消'));
  expect(btn('删除 3 个会话')?.className).toContain('ui-btn--danger');
  expect(btn('删除 3 个会话')?.className).toContain('is-solid');

  // Esc：只关卡、不关菜单，不触发 onConfirm
  esc();
  expect(dlg()).toBeNull();
  expect(menu()).not.toBeNull();
  expect(onCardConfirm).not.toHaveBeenCalled();

  // 取消按钮：关卡、不触发 onConfirm
  openCard();
  act(() => { btn('取消')!.click(); });
  expect(dlg()).toBeNull();
  expect(onCardConfirm).not.toHaveBeenCalled();

  // 确认按钮：触发 onConfirm 并关卡
  openCard();
  act(() => { btn('删除 3 个会话')!.click(); });
  expect(onCardConfirm).toHaveBeenCalledTimes(1);
  expect(dlg()).toBeNull();
});
