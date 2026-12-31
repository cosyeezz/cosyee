// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AccountSwitchNotice, type AccountSwitchNoticeProps } from './AccountSwitchNotice';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

function mount(props: AccountSwitchNoticeProps) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<AccountSwitchNotice {...props} />));
}
const buttons = () => [...host!.querySelectorAll<HTMLButtonElement>('button')];
const click = (el: Element) => act(() => void el.dispatchEvent(new MouseEvent('click', { bubbles: true })));

describe('AccountSwitchNotice', () => {
  it('等待安全点：按阶段说明在等什么，可取消', () => {
    const onCancel = vi.fn();
    mount({ state: 'waiting', to: '团队 Pro', phase: 'tool-running', onCancel, onForce: vi.fn() });
    expect(host!.textContent).toContain('等这次工具调用结束，然后切到 团队 Pro…');
    expect(buttons().map((b) => b.textContent)).toEqual(['取消', '强制停止并切换']);
    click(buttons()[0]!);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('强制停止：回调一次后改为「正在停止」，按钮收起', () => {
    const onForce = vi.fn();
    mount({ state: 'waiting', to: '团队 Pro', onCancel: vi.fn(), onForce });
    expect(host!.textContent).toContain('等待安全点，然后切到 团队 Pro…');
    click(buttons()[1]!);
    expect(onForce).toHaveBeenCalledTimes(1);
    expect(host!.textContent).toContain('正在停止，切到 团队 Pro…');
    expect(buttons()).toHaveLength(0);
  });

  it.each([0, 1])('操作 %i 失败恢复按钮，可重试', async index => {
    const action = vi.fn().mockRejectedValueOnce(new Error('连接断开')).mockResolvedValueOnce(undefined);
    mount({ state: 'waiting', to: 'B', onCancel: action, onForce: action });
    await act(async () => buttons()[index]!.click());
    expect(host!.querySelector('[role=alert]')?.textContent).toContain('连接断开');
    expect(buttons()).toHaveLength(2);
    await act(async () => buttons()[index]!.click());
    expect(action).toHaveBeenCalledTimes(2);
    expect(host!.querySelector('[role=alert]')).toBeNull();
  });

  it('失败：显示原因，可关闭', () => {
    const onDismiss = vi.fn();
    mount({ state: 'failed', to: '团队 Pro', error: '登录已过期\n请重新登录', onDismiss });
    expect(host!.querySelector('.is-switch-failed')).not.toBeNull();
    expect(host!.textContent).toContain('切换到 团队 Pro 失败 · 登录已过期 请重新登录');
    click(buttons()[0]!);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('等待中显示等安全点文案', () => {
    mount({ state: 'waiting', to: 'wb-2' });
    expect(host!.textContent).toContain('等待安全点，然后切到 wb-2…');
  });
});
