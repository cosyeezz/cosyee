// @vitest-environment jsdom
// 菜单和弹出框挂在 body 上：在会「点外面就关」的面板里点它们，只能操作弹层，不能把面板关掉。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { hasOpenLayer, useDismiss } from '../sidebar/useDismiss';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSub, DropdownMenuSubContent,
  DropdownMenuSubTrigger, DropdownMenuTrigger,
} from './DropdownMenu';
import { Popover, PopoverContent, PopoverTrigger } from './Popover';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
const onClose = vi.fn();
const onPick = vi.fn();

function Panel({ kind }: { kind: 'menu' | 'popover' }) {
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(true, ref, onClose);
  return (
    <div ref={ref}>
      {kind === 'menu' ? (
        <DropdownMenu>
          <DropdownMenuTrigger>打开</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem className="pick" onSelect={onPick}>测速</DropdownMenuItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>更多</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuItem className="sub" onSelect={onPick}>子项</DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <Popover>
          <PopoverTrigger>打开</PopoverTrigger>
          <PopoverContent><button type="button" className="pick" onClick={onPick}>节点</button></PopoverContent>
        </Popover>
      )}
    </div>
  );
}

class NoopObserver { observe() {} unobserve() {} disconnect() {} }

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', NoopObserver);
  onClose.mockClear();
  onPick.mockClear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.style.pointerEvents = '';
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });
const content = () => document.querySelector('.ui-menu, .ui-popover');

async function open(kind: 'menu' | 'popover') {
  act(() => root.render(<Panel kind={kind} />));
  const trigger = host.querySelector('button')!;
  act(() => {
    if (kind === 'menu') trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    else trigger.click();
  });
  await settle();
  expect(content()).not.toBeNull();
}

/** 真实点击的顺序；每个事件单独一个 act，前一个事件关掉的弹层在后一个事件到来时已经卸载 */
async function realClick(el: Element) {
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    act(() => { el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 })); });
  }
  await settle();
}

describe.each(['menu', 'popover'] as const)('面板里的 %s', (kind) => {
  it('点里面的选项：操作生效，面板不关', async () => {
    await open(kind);
    await realClick(document.querySelector('.pick')!);
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('点外面先只收弹层，再点才关面板', async () => {
    await open(kind);
    await realClick(document.documentElement);
    expect(content()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await realClick(document.documentElement);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Esc 先只收弹层，再按才关面板', async () => {
    await open(kind);
    const esc = () => document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    act(() => { esc(); });
    await settle();
    expect(content()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    act(() => { esc(); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('弹层卸载后不留登记', async () => {
    await open(kind);
    act(() => root.render(null));
    expect(hasOpenLayer()).toBe(false);
  });
});

it('点子菜单里的选项：操作生效，面板不关', async () => {
  await open('menu');
  const more = document.querySelector<HTMLElement>('[aria-haspopup="menu"].ui-menu__item')!;
  act(() => {
    more.focus();
    more.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  });
  await settle();
  await realClick(document.querySelector('.sub')!);
  expect(onPick).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();
});

it('捕获阶段就关掉的上层：同一次 Esc 不接着关下面的面板', () => {
  function Two({ top }: { top: boolean }) {
    const ref = useRef<HTMLDivElement>(null);
    useDismiss(true, ref, onClose);
    return <div ref={ref}>{top && <Top />}</div>;
  }
  function Top() {
    useDismiss(true, useRef(null), () => {}, { modal: true });
    return null;
  }
  act(() => root.render(<Two top={false} />));
  act(() => root.render(<Two top />));
  const closeTop = () => act(() => root.render(<Two top={false} />));
  document.addEventListener('keydown', closeTop, { capture: true, once: true });
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(onClose).not.toHaveBeenCalled();
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(onClose).toHaveBeenCalledTimes(1);
});
