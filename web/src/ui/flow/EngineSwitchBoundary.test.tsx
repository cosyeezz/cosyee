// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { EngineSwitchBoundary, type EngineSwitchBoundaryProps } from './EngineSwitchBoundary';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
afterEach(() => act(() => root.unmount()));
function mount(props: EngineSwitchBoundaryProps) {
  root = createRoot(host);
  act(() => root.render(<EngineSwitchBoundary {...props} />));
}
const record = { kind: 'switch', from: '甲', to: '乙', summary: '保留的说明', expanded: false, onExpandedChange: vi.fn() } as const;

it('说明只在分隔记录内展开，可再收起', () => {
  mount(record);
  const button = host.querySelector('button')!;
  expect(host.textContent).toContain('已从甲换到乙');
  expect(host.textContent).not.toContain(record.summary);
  act(() => button.click());
  expect(record.onExpandedChange).toHaveBeenCalledWith(true);
  act(() => root.render(<EngineSwitchBoundary {...record} expanded />));
  expect(host.querySelector('[role="note"]')?.textContent).toContain(record.summary);
  expect(button.getAttribute('aria-expanded')).toBe('true');
  act(() => button.click());
  expect(record.onExpandedChange).toHaveBeenLastCalledWith(false);
  act(() => root.render(<EngineSwitchBoundary {...record} />));
  expect(host.textContent).not.toContain(record.summary);
});

it('缺少文件保留引擎和原因', () => {
  mount({ kind: 'missing', engine: '甲', reason: '找不到文件' });
  expect(host.textContent).toBe('这一段（甲）打不开：找不到文件');
  expect(host.querySelector('button')).toBeNull();
});

it('空白说明不显示完成记录', () => {
  mount({ ...record, summary: '  \n' });
  expect(host.textContent).not.toContain('已从');
  expect(host.querySelector('button')).toBeNull();
});
