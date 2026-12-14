// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { defaultToolboxLayout, type ToolboxLayout } from '../../core/toolbox/prefs';
import { ToolboxMenu } from './ToolboxMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
});

function render(layout: ToolboxLayout, extra: Partial<Parameters<typeof ToolboxMenu>[0]> = {}) {
  const onLayoutChange = vi.fn();
  const onSelectTool = vi.fn();
  act(() => {
    root.render(
      <ToolboxMenu open inline onClose={() => {}} layout={layout} onLayoutChange={onLayoutChange} onSelectTool={onSelectTool} {...extra} />,
    );
  });
  return { onLayoutChange, onSelectTool };
}

const slots = () => Array.from(document.querySelectorAll<HTMLElement>('[data-toolbox-slot]')).map((n) => n.dataset.toolboxSlot);
const cells = () => Array.from(document.querySelectorAll<HTMLElement>('[data-toolbox-cell]')).map((n) => n.dataset.toolboxCell);

describe('ToolboxMenu', () => {
  it('每个工具只出现一处：顶栏的在托盘，其余在格子', () => {
    render(defaultToolboxLayout(false));
    expect(slots()).toEqual(['twofa', 'browser', 'speech']);
    expect(cells()).toEqual(['vault', 'checkin', 'tailnet', 'files', 'design', 'collab', 'android', 'mail', 'address', 'tasks', 'login', 'chromeext']);
    expect(document.querySelectorAll('.cz-tbox-slot.is-empty').length).toBe(2);
  });

  it('格子按菜单顺序排列', () => {
    render({ topbar: [], menu: ['android', 'twofa', 'browser', 'checkin', 'tailnet', 'speech', 'files', 'design', 'collab'] });
    expect(cells()[0]).toBe('android');
  });

  it('点击格子和托盘图标都会打开工具', () => {
    const { onSelectTool } = render(defaultToolboxLayout(false));
    act(() => document.querySelector<HTMLElement>('[data-toolbox-cell="checkin"]')!.click());
    act(() => document.querySelector<HTMLElement>('[data-toolbox-slot="browser"]')!.click());
    expect(onSelectTool.mock.calls.map((c) => c[0])).toEqual(['checkin', 'browser']);
  });

  it('客户端标题栏模式下文件传输、跨机协同不进托盘', () => {
    render({ topbar: ['files', 'twofa'], menu: defaultToolboxLayout(false).menu }, { hasTitlebar: true });
    expect(slots()).toEqual(['twofa']);
    expect(cells()).toContain('files');
  });

  it('右键菜单可放进顶栏 / 移出顶栏', () => {
    const { onLayoutChange } = render(defaultToolboxLayout(false));
    const cell = document.querySelector<HTMLElement>('[data-toolbox-cell="android"]')!;
    act(() => {
      cell.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    const put = Array.from(document.querySelectorAll<HTMLElement>('.cz-menu__row')).find((n) => n.textContent?.includes('放进顶栏'))!;
    act(() => put.click());
    expect(onLayoutChange).toHaveBeenLastCalledWith(expect.objectContaining({ topbar: ['twofa', 'browser', 'speech', 'android'] }));
  });

  it('顶栏满 5 个时右键「放进顶栏」不可用', () => {
    const { onLayoutChange } = render({ topbar: ['twofa', 'browser', 'speech', 'checkin', 'tailnet'], menu: defaultToolboxLayout(false).menu });
    const cell = document.querySelector<HTMLElement>('[data-toolbox-cell="android"]')!;
    act(() => {
      cell.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    const put = Array.from(document.querySelectorAll<HTMLElement>('.cz-menu__row')).find((n) => n.textContent?.includes('放进顶栏'))!;
    act(() => put.click());
    expect(onLayoutChange).not.toHaveBeenCalled();
  });
});
