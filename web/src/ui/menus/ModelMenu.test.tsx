// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ModelMenu, type ModelMenuProps } from './ModelMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('ModelMenu', () => {
  it.each(['agy', 'pi', 'codex'] as const)('%s：每次真正展开只通知一次；关闭、重渲染及显式刷新不重复通知', async (engine) => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const props: ModelMenuProps = {
      config: { engine, model: 'm1', effort: 'medium' }, onChange: vi.fn(),
      onOpenModels: vi.fn(), onRefreshModels: vi.fn(async () => {}),
    };
    const render = (extra: Partial<ModelMenuProps>) => act(() => {
      root.render(<StrictMode><ModelMenu {...props} {...extra} /></StrictMode>);
    });
    render({ disabled: true });
    const trigger = host.querySelector('button')!;
    act(() => trigger.click());
    render({});
    expect(props.onOpenModels).not.toHaveBeenCalled();
    // 原生按钮键盘激活走 detail=0 的 click，与指针共用同一个展开入口。
    act(() => {
      trigger.focus();
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(props.onOpenModels).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('正在加载模型…');
    expect(document.body.textContent).not.toContain('该账号暂无可用模型');
    render({ modelList: [] });
    expect(document.body.textContent).toContain('该账号暂无可用模型');
    render({ modelListError: true });
    expect(document.body.textContent).toContain('模型列表读取失败');
    expect(document.body.textContent).not.toContain('正在加载模型…');
    expect(document.body.textContent).not.toContain('该账号暂无可用模型');
    const modelList = [{ value: 'm1', displayName: 'M1' }];
    render({ modelList });
    expect(document.body.textContent).not.toContain('模型列表读取失败');
    const option = document.querySelector('[role="menuitem"]');
    expect(option?.textContent).toContain('M1');
    render({ modelList, modelListError: true });
    expect(document.body.textContent).toContain('模型列表读取失败');
    expect(document.querySelector('[role="menuitem"]')).toBe(option);
    expect(props.onRefreshModels).not.toHaveBeenCalled();
    const refresh = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((e) => e.textContent?.includes('刷新模型列表'))!;
    await act(async () => refresh.click());
    expect(props.onRefreshModels).toHaveBeenCalledTimes(1);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    act(() => trigger.click());
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(props.onOpenModels).toHaveBeenCalledTimes(1);
    act(() => trigger.click());
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(props.onOpenModels).toHaveBeenCalledTimes(2);
    expect(props.onRefreshModels).toHaveBeenCalledTimes(1);
  });
});
