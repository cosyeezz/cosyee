// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SortableList, type SortableListItem } from './SortableList';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (typeof globalThis.CSS === 'undefined' || typeof globalThis.CSS.escape !== 'function') {
  (globalThis as { CSS?: { escape: (s: string) => string } }).CSS = { escape: (s: string) => s };
}

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});

function mount(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
  return host;
}

const makeItems = (ids: readonly string[]): SortableListItem[] =>
  ids.map((id) => ({
    id,
    summary: <span>项 {id}</span>,
    content: <div data-body={id}>内容 {id}</div>,
    removeLabel: `删除 ${id}`,
  }));

describe('ui/kit/SortableList', () => {
  it('点击摘要切换展开与收起，同步更新 aria-expanded、is-open、inert 与 aria-hidden', () => {
    const el = mount(
      <SortableList
        label="优先级"
        items={[
          { id: 'a', summary: '第一项', content: <p>正文 A</p> },
          { id: 'b', summary: '纯摘要项' },
        ]}
        onReorder={vi.fn()}
      />,
    );

    const listItems = el.querySelectorAll<HTMLLIElement>('.ui-sortable__item');
    expect(listItems).toHaveLength(2);

    const summaryA = listItems[0]!.querySelector<HTMLButtonElement>('button.ui-sortable__summary')!;
    const panelA = listItems[0]!.querySelector<HTMLDivElement>('.ui-sortable__panel')!;
    expect(summaryA.getAttribute('aria-expanded')).toBe('false');
    expect(listItems[0]!.classList.contains('is-open')).toBe(false);
    expect(panelA.hasAttribute('inert')).toBe(true);
    expect(panelA.getAttribute('aria-hidden')).toBe('true');

    // 点击展开
    act(() => summaryA.click());
    expect(summaryA.getAttribute('aria-expanded')).toBe('true');
    expect(listItems[0]!.classList.contains('is-open')).toBe(true);
    expect(panelA.hasAttribute('inert')).toBe(false);
    expect(panelA.getAttribute('aria-hidden')).toBeNull();

    // 再点收起
    act(() => summaryA.click());
    expect(summaryA.getAttribute('aria-expanded')).toBe('false');
    expect(listItems[0]!.classList.contains('is-open')).toBe(false);
    expect(panelA.hasAttribute('inert')).toBe(true);
    expect(panelA.getAttribute('aria-hidden')).toBe('true');

    // 无 content 的项渲染为 div，不可展开也没有 panel
    expect(listItems[1]!.querySelector('button.ui-sortable__summary')).toBeNull();
    expect(listItems[1]!.querySelector('div.ui-sortable__summary')?.textContent).toBe('纯摘要项');
    expect(listItems[1]!.querySelector('.ui-sortable__panel')).toBeNull();
  });

  it('键盘 ↑ / ↓ 重排调用 onReorder 传出新顺序，边界不动，单项时把手禁用', () => {
    const onReorder = vi.fn();
    function Demo() {
      const [ids, setIds] = useState(['a', 'b', 'c']);
      return (
        <SortableList
          label="路线"
          items={makeItems(ids)}
          onReorder={(next) => {
            onReorder(next);
            setIds(next);
          }}
        />
      );
    }

    const el = mount(<Demo />);
    const handle = (id: string) => el.querySelector<HTMLButtonElement>(`[data-sortable-handle="${id}"]`)!;

    // 边界：首项按 ArrowUp、末项按 ArrowDown 不触发 onReorder
    act(() => {
      handle('a').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      handle('c').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(onReorder).not.toHaveBeenCalled();

    // 第二项按 ArrowUp → 移到首位
    act(() => {
      handle('b').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(onReorder).toHaveBeenLastCalledWith(['b', 'a', 'c']);

    // 首项 b 再按 ArrowDown → 回到第二位
    act(() => {
      handle('b').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(onReorder).toHaveBeenLastCalledWith(['a', 'b', 'c']);

    // 单项时把手 disabled
    const singleReorder = vi.fn();
    act(() => root!.render(
      <SortableList label="路线" items={makeItems(['only'])} onReorder={singleReorder} />,
    ));
    const onlyHandle = el.querySelector<HTMLButtonElement>('[data-sortable-handle="only"]')!;
    expect(onlyHandle.disabled).toBe(true);
    act(() => {
      onlyHandle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(singleReorder).not.toHaveBeenCalled();
  });

  it('删除按钮遵循 removable / onRemove / removeLabel 并在点击时回调 onRemove(id)', () => {
    const onRemove = vi.fn();
    const el = mount(
      <SortableList
        label="路线"
        items={[
          { id: 'a', summary: 'A', content: <div>A</div>, removeLabel: '删掉 A' },
          { id: 'b', summary: 'B', content: <div>B</div> },
          { id: 'c', summary: 'C', content: <div>C</div>, removable: false },
        ]}
        onReorder={vi.fn()}
        onRemove={onRemove}
      />,
    );

    const removes = el.querySelectorAll<HTMLButtonElement>('.ui-sortable__remove');
    expect(removes).toHaveLength(2);
    expect(removes[0]!.getAttribute('aria-label')).toBe('删掉 A');
    expect(removes[1]!.getAttribute('aria-label')).toBe('删除路线第 2 项');

    act(() => removes[0]!.click());
    expect(onRemove).toHaveBeenLastCalledWith('a');
    act(() => removes[1]!.click());
    expect(onRemove).toHaveBeenLastCalledWith('b');

    // 未传 onRemove 时不渲染任何删除按钮
    act(() => root!.render(
      <SortableList label="路线" items={makeItems(['a', 'b'])} onReorder={vi.fn()} />,
    ));
    expect(el.querySelectorAll('.ui-sortable__remove')).toHaveLength(0);
  });

  it('defaultOpenIds 初始展开指定项，新增项在 defaultOpenIds 内时自动展开，并渲染 footer', () => {
    const el = mount(
      <SortableList
        label="路线"
        items={makeItems(['a', 'b'])}
        defaultOpenIds={['a']}
        onReorder={vi.fn()}
        footer={<button type="button" className="test-footer">+ 添加</button>}
      />,
    );

    const isOpen = (index: number) =>
      el.querySelectorAll<HTMLLIElement>('.ui-sortable__item')[index]!.classList.contains('is-open');

    expect(isOpen(0)).toBe(true);
    expect(isOpen(1)).toBe(false);
    expect(el.querySelector('.ui-sortable__list')?.nextElementSibling?.className).toBe('test-footer');

    // 新增 c（在 defaultOpenIds 内）与 d（不在内）：c 自动展开，d 保持收起
    act(() => root!.render(
      <SortableList
        label="路线"
        items={makeItems(['a', 'b', 'c', 'd'])}
        defaultOpenIds={['a', 'c']}
        onReorder={vi.fn()}
        footer={<button type="button" className="test-footer">+ 添加</button>}
      />,
    ));
    expect(isOpen(0)).toBe(true);
    expect(isOpen(1)).toBe(false);
    expect(isOpen(2)).toBe(true);
    expect(isOpen(3)).toBe(false);
  });
});
