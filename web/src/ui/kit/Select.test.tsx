// @vitest-environment jsdom
// kit Select 的弹层是 modal 的（开着时 body 为 pointer-events:none）：它自己登记成 useDismiss 的 modal 层，
// 所以外层用 useDismiss 关闭的对话框 / 面板不会把「点选项」当成点在外面而一起关掉。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useDismiss } from '../sidebar/useDismiss';
import { Select } from './Select';
import { openSelect, selectValue } from './selectTestUtils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OPTS = [
  { value: 'gmail', label: 'Gmail' },
  { value: 'qq', label: 'QQ 邮箱' },
  { value: '163', label: '163 邮箱' },
];

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  document.body.style.pointerEvents = '';
});

/** 外层对话框：只有点在自己外面才关 */
function Panel({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [value, setValue] = useState('gmail');
  useDismiss(true, ref, onClose);
  return (
    <div ref={ref}>
      <Select value={value} onValueChange={setValue} options={OPTS} aria-label="邮箱服务" />
    </div>
  );
}

function mount(onClose: () => void): HTMLElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<Panel onClose={onClose} />));
  return host;
}

const trigger = () => document.querySelector<HTMLElement>('.ui-select-btn')!;
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
const optionOf = (value: string) => options().find((o) => o.dataset.value === value)!;

/** 真实浏览器按下鼠标：pointerdown 先到，mousedown 后到（jsdom 没有 PointerEvent，用同名 MouseEvent 代替） */
const press = async (el: Element) => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  });
};

describe('kit/Select 在对话框里', () => {
  it('点下拉选项只选中，不关外层对话框', async () => {
    const onClose = vi.fn();
    mount(onClose);
    await openSelect(trigger());
    expect(options()).toHaveLength(3);

    await press(optionOf('qq'));
    expect(onClose).not.toHaveBeenCalled();
    expect(options()).toHaveLength(3);

    await act(async () => {
      optionOf('qq').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(selectValue(trigger())).toBe('qq');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('点下拉外面先只收下拉，再点才关对话框', async () => {
    const onClose = vi.fn();
    mount(onClose);
    await openSelect(trigger());

    await press(document.documentElement);
    expect(options()).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();

    await press(document.documentElement);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Esc 先收下拉，不关对话框', async () => {
    const onClose = vi.fn();
    mount(onClose);
    await openSelect(trigger());

    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(options()).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('选项 title 挂在整行，禁用项仍禁用但带 has-tooltip，点击不选中', async () => {
    const onPick = vi.fn();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(
      <Select
        value="high"
        onValueChange={onPick}
        aria-label="档位"
        options={[
          { value: 'high', label: '高', title: '高强度' },
          {
            value: 'ultra', label: '极致（暂不可用）',
            title: '当前 pi 不支持该档位\nMaximum reasoning with automatic task delegation',
            disabled: true,
          },
        ]}
      />,
    ));
    await openSelect(trigger());
    expect(optionOf('high').getAttribute('title')).toBe('高强度');
    const disabled = optionOf('ultra');
    expect(disabled.getAttribute('aria-disabled')).toBe('true');
    expect(disabled.textContent).not.toContain('Maximum');
    expect(disabled.getAttribute('title')).toBe(
      '当前 pi 不支持该档位\nMaximum reasoning with automatic task delegation',
    );
    expect(disabled.classList.contains('has-tooltip')).toBe(true);
    expect(disabled.classList.contains('is-disabled')).toBe(false);
    await press(disabled);
    await act(async () => {
      disabled.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0 }));
      disabled.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(onPick).not.toHaveBeenCalled();
    expect(selectValue(trigger())).toBe('high');
  });
});
