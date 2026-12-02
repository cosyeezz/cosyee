// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act, useRef } from 'react';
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
});
