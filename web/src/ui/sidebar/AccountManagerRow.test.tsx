// @vitest-environment jsdom
// AccountRow 移除账号居中确认卡：占用逐条列出、两种按钮文案、嵌套在面板里 Esc 只关卡不关面板。
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AccountRow, type RemoveUsageState, type RowModel } from './AccountManagerRow';
import { useDismiss } from './useDismiss';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;

function makeModel(onConfirm: (force?: boolean) => void): RowModel {
  return {
    key: 'a1',
    title: '工作',
    active: false,
    disabled: false,
    badges: [],
    summary: { kind: 'none' },
    hasQuota: false,
    shown: true,
    detail: null,
    menu: [],
    remove: {
      confirmText: '移除账号「工作」？',
      note: '会删除本机保存的登录信息，再用需要重新登录。',
      onConfirm,
    },
  };
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const dlg = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const btn = (text: string) =>
  [...(dlg()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => b.textContent?.trim() === text);

it('无运行中任务时按钮为「移除账号」，默认焦点在「取消」，点确认传 force=false', () => {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  const usage: RemoveUsageState = {
    loading: false,
    lines: ['3 个会话绑定了它，打开这些会话时会让你重新选账号'],
    hasRunning: false,
  };
  act(() => {
    root.render(
      <AccountRow
        model={makeModel(onConfirm)}
        open={false}
        onToggle={() => {}}
        removing
        removeUsage={usage}
        onCancelRemove={onCancel}
      />,
    );
  });

  expect(dlg()).not.toBeNull();
  expect(dlg()!.textContent).toContain('移除账号「工作」？');
  expect([...dlg()!.querySelectorAll('li')].map((li) => li.textContent)).toEqual(usage.lines);
  expect(document.activeElement).toBe(btn('取消'));

  const go = btn('移除账号')!;
  expect(go).toBeDefined();
  expect(go.className).toContain('ui-btn--danger');
  expect(go.className).toContain('is-solid');

  act(() => go.click());
  expect(onConfirm).toHaveBeenCalledWith(false);
  expect(onCancel).toHaveBeenCalledTimes(1);
});

it('有运行中任务时按钮为「停止并移除」，点确认传 force=true；Esc 只关卡不关外层面板', () => {
  const onConfirm = vi.fn();
  const usage: RemoveUsageState = {
    loading: false,
    lines: ['2 个会话或委派正在执行，移除会中断它们', '它是新会话默认账号，移除后改用「个人」'],
    hasRunning: true,
  };

  function Host() {
    const [panelOpen, setPanelOpen] = useState(true);
    const [removing, setRemoving] = useState(false);
    const panelRef = useRef<HTMLDivElement>(null);
    useDismiss(panelOpen, panelRef, () => setPanelOpen(false));
    return (
      <div ref={panelRef}>
        {panelOpen && (
          <div className="panel">
            <button type="button" onClick={() => setRemoving(true)}>打开移除</button>
            <AccountRow
              model={makeModel(onConfirm)}
              open={false}
              onToggle={() => {}}
              removing={removing}
              removeUsage={usage}
              onCancelRemove={() => setRemoving(false)}
            />
          </div>
        )}
      </div>
    );
  }

  act(() => root.render(<Host />));
  // 模拟真实顺序：先打开管理账号面板，再点出移除确认卡
  act(() => {
    [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '打开移除')!.click();
  });
  expect([...dlg()!.querySelectorAll('li')]).toHaveLength(2);
  expect(btn('停止并移除')).toBeDefined();
  expect(btn('移除账号')).toBeUndefined();

  // Esc 只关移除卡，不关外层面板
  act(() => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(dlg()).toBeNull();
  expect(host.querySelector('.panel')).not.toBeNull();
  expect(onConfirm).not.toHaveBeenCalled();

  // 重新挂载后点「停止并移除」传 force=true
  act(() => root.render(<AccountRow model={makeModel(onConfirm)} open={false} onToggle={() => {}} removing removeUsage={usage} onCancelRemove={() => {}} />));
  act(() => btn('停止并移除')!.click());
  expect(onConfirm).toHaveBeenCalledWith(true);
});
