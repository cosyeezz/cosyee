// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ErrorBoundary } from './index';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  vi.restoreAllMocks();
});

const mount = (el: React.ReactElement) => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
};

let shouldThrow = true;
function Boom() {
  if (shouldThrow) throw new Error('炸了');
  return <span>正常</span>;
}

describe('ErrorBoundary', () => {
  it('子组件抛错时显示 fallback，reset 后重新渲染子树', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    shouldThrow = true;
    let doReset: () => void = () => {};
    mount(
      <ErrorBoundary
        fallback={(reset, error) => {
          doReset = reset;
          return <span>出错：{(error as Error).message}</span>;
        }}
      >
        <Boom />
      </ErrorBoundary>,
    );
    expect(host!.textContent).toBe('出错：炸了');
    shouldThrow = false;
    act(() => doReset());
    expect(host!.textContent).toBe('正常');
  });

  it('resetKey 变化时清掉错误', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    shouldThrow = true;
    const tree = (k: number) => (
      <ErrorBoundary resetKey={k} fallback={() => <span>出错</span>}>
        <Boom />
      </ErrorBoundary>
    );
    mount(tree(1));
    expect(host!.textContent).toBe('出错');
    shouldThrow = false;
    act(() => root!.render(tree(2)));
    expect(host!.textContent).toBe('正常');
  });
});
