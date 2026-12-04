// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DraftAccountPicker, type DraftAccountMenu } from './DraftAccountPicker';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const menu = (onOpen = vi.fn()): DraftAccountMenu => ({
  defaultLabel: '工作号',
  targets: [
    { id: 'a1', label: '工作号', quota: null },
    { id: 'a2', label: '个人号', quota: null },
  ],
  onOpen,
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
}

const click = (el: Element | null | undefined) => act(() => { (el as HTMLElement).click(); });
const byText = (sel: string, text: string) =>
  [...document.querySelectorAll(sel)].find((e) => e.textContent?.includes(text));

describe('DraftAccountPicker', () => {
  it('没选时显示默认账号；点开选择框选一个后回调账号', async () => {
    const onOpen = vi.fn();
    const onChange = vi.fn();
    mount(<DraftAccountPicker menu={menu(onOpen)} value={null} onChange={onChange} />);
    const btn = document.querySelector('.cz-draft-acct__btn')!;
    expect(btn.textContent).toContain('工作号');
    expect(btn.classList.contains('is-picked')).toBe(false);
    click(btn);
    expect(onOpen).toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('选择执行账号');
    click(byText('[role="radio"]', '个人号'));
    await act(async () => { (byText('button', '选择') as HTMLElement).click(); });
    expect(onChange).toHaveBeenCalledWith('a2');
  });

  it('选了账号后显示账号名，可清除改回默认', () => {
    const onChange = vi.fn();
    mount(<DraftAccountPicker menu={menu()} value="a2" onChange={onChange} />);
    const btn = document.querySelector('.cz-draft-acct__btn')!;
    expect(btn.textContent).toContain('个人号');
    expect(btn.classList.contains('is-picked')).toBe(true);
    click(document.querySelector('[aria-label="不固定账号"]'));
    expect(onChange).toHaveBeenCalledWith(null);
  });
});
