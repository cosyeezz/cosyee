// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act, useRef } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { useFocusTrap } from './useFocusTrap';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

function Dlg() {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref);
  return (
    <>
      <div ref={ref}><button type="button" id="a">a</button><button type="button" id="b">b</button></div>
      <button type="button" id="outside">outside</button>
      <div className="cz-br"><input id="url" /></div>
    </>
  );
}

function tab() {
  const ev = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
  document.dispatchEvent(ev);
  return ev;
}

describe('useFocusTrap', () => {
  it('焦点在对话框外：Tab 拽回对话框；在内置浏览器面板里：放行', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<Dlg />));
    // jsdom 没有布局，getClientRects 为空会把按钮全滤掉；补一个非空实现
    for (const el of Array.from(host.querySelectorAll<HTMLElement>('button, input'))) {
      el.getClientRects = () => [{}] as unknown as DOMRectList;
    }
    document.getElementById('outside')!.focus();
    expect(tab().defaultPrevented).toBe(true);
    expect(document.activeElement?.id).toBe('a');

    document.getElementById('url')!.focus();
    expect(tab().defaultPrevented).toBe(false);
    expect(document.activeElement?.id).toBe('url');
  });

  it('叠了两层：只有上层处理 Tab，上层关掉后还给下层；同时挂载时内层算上层', () => {
    function Inner() {
      const ref = useRef<HTMLDivElement>(null);
      useFocusTrap(ref);
      return createPortal(
        <div ref={ref}><button type="button" id="x">x</button><button type="button" id="y">y</button></div>,
        document.body,
      );
    }
    function Outer({ inner }: { inner: boolean }) {
      const ref = useRef<HTMLDivElement>(null);
      useFocusTrap(ref);
      return (
        <>
          <div ref={ref}><button type="button" id="a">a</button><button type="button" id="b">b</button></div>
          {inner && <Inner />}
        </>
      );
    }
    const layout = () => {
      for (const el of Array.from(document.querySelectorAll<HTMLElement>('button'))) {
        el.getClientRects = () => [{}] as unknown as DOMRectList;
      }
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<Outer inner />));
    layout();
    document.getElementById('x')!.focus();
    expect(tab().defaultPrevented).toBe(false); // 弹窗中间的按钮：交给浏览器走到下一个
    expect(document.activeElement?.id).toBe('x');
    document.getElementById('y')!.focus();
    expect(tab().defaultPrevented).toBe(true);
    expect(document.activeElement?.id).toBe('x');

    act(() => root!.render(<Outer inner={false} />));
    expect(tab().defaultPrevented).toBe(true);
    expect(document.activeElement?.id).toBe('a');

    act(() => root!.render(<Outer inner />));
    layout();
    document.getElementById('x')!.focus();
    expect(tab().defaultPrevented).toBe(false);
  });
});
