// @vitest-environment jsdom
// AccountRow 移除账号居中确认卡：占用逐条列出、两种按钮文案、嵌套在面板里 Esc 只关卡不关面板。
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AccountEdit } from '../manage/AccountEdit';
import { AccountRow, type RemoveUsageState, type RowModel } from './AccountManagerRow';
import { useDismiss } from './useDismiss';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;

function makeModel(onConfirm: () => void): RowModel {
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

import { managerRows, menuItem, openRowMenu } from './managerTestUtils';

const actions = { onClose: vi.fn(), onRenameCodex: vi.fn(async (_key: { id: string }, _value: string) => true) };
function RowHost() {
  const [editing, setEditing] = useState<string>();
  const panel = useRef<HTMLDivElement>(null);
  useDismiss(true, panel, actions.onClose);
  return <div ref={panel} role="dialog" className="cz-am">
    <button role="tab" aria-controls="cz-am-panel-codex" onClick={e => e.currentTarget.focus()}>Codex</button>
    <section className="mc-accounts" aria-label="Codex">
      {['id0', 'id1'].map(id => <AccountRow key={id} removing={false} onCancelRemove={vi.fn()}
        model={{ ...makeModel(vi.fn()), key: id, title: id, onRename: () => setEditing(id), menu: [
          { key: 'note', label: '备注', icon: 'note', editor: close => <AccountEdit field="备注" initial={id} close={close} save={async () => {}} /> },
        ], editing: editing === id ? <AccountEdit initial={id} close={() => setEditing(undefined)} save={async v => {
          if (!await actions.onRenameCodex({ id }, v)) throw new Error('保存失败');
        }} /> : null }} />)}
    </section>
  </div>;
}
const draw = () => act(() => root.render(<RowHost />));
const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('未模拟的请求'); }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

// 等 Radix FocusScope 卸载的下一轮任务，不能只等 React 提交。
const afterMenuClose = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

it('底部操作面板等点击完成才展开，避免抬手误触刚出现的操作', async () => {
  draw();
  const more = managerRows('Codex')[0].querySelector<HTMLButtonElement>('.cz-am-more')!;
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  await act(async () => { more.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })); });
  expect(document.querySelector('[role="menu"]')).toBeNull();
  await act(async () => { more.click(); });
  expect(more.getAttribute('aria-expanded')).toBe('true');
  expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1);
});

it('键盘打开行菜单和子菜单，Esc 逐层返回焦点，不关闭管理面板', async () => {
  draw();
  const row = managerRows('Codex')[0];
  const panel = row.closest('[role="dialog"]');
  const more = row.querySelector<HTMLButtonElement>('.cz-am-more')!;
  const key = async (key: string) => {
    const down = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    await act(async () => { document.activeElement!.dispatchEvent(down); });
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    return down;
  };
  await openRowMenu(row);
  await key('Escape');
  expect(document.activeElement).toBe(more);
  expect(more.tabIndex).toBe(0);
  expect(more.getAttribute('aria-haspopup')).toBe('menu');
  await key('Enter');
  expect(more.getAttribute('aria-expanded')).toBe('true');
  const sub = menuItem('备注')!;
  act(() => sub.focus());
  await key('ArrowRight');
  expect(sub.getAttribute('aria-expanded')).toBe('true');
  expect(document.querySelectorAll('[role="menu"]')).toHaveLength(2);
  expect((await key('Tab')).defaultPrevented).toBe(true);
  expect((await key('Escape')).defaultPrevented).toBe(true);
  expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1);
  expect(sub.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(sub);
  expect(more.getAttribute('aria-expanded')).toBe('true');
  expect(actions.onClose).not.toHaveBeenCalled();
  await key('Escape');
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(more.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(more);
  expect(panel?.isConnected).toBe(true);
  expect(document.body.style.pointerEvents).not.toBe('none');
  expect(actions.onClose).not.toHaveBeenCalled();

  const name = row.querySelector<HTMLButtonElement>('.cz-am-name')!;
  expect(name.textContent).toBe('id0');
  act(() => name.focus());
  await key('Enter');
  const input = row.querySelector('input')!;
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
  await key('Escape');
  expect(row.querySelector('input')).toBeNull();
  expect(panel?.isConnected).toBe(true);
  expect(actions.onClose).not.toHaveBeenCalled();
  expect(actions.onRenameCodex).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(document.activeElement).toBe(row.querySelector('.cz-am-name')));
  act(() => more.focus());
  await key(' ');
  expect(more.getAttribute('aria-expanded')).toBe('true');
  await key('Escape');
  expect(document.activeElement).toBe(more);
  await openRowMenu(row);
  await key('Escape');
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(more);
  expect(actions.onClose).not.toHaveBeenCalled();
  await key('Escape');
  expect(actions.onClose).toHaveBeenCalledTimes(1);
  expect(fetch).not.toHaveBeenCalled();
});

const tabFor = (kind: string) => document.querySelector<HTMLButtonElement>(`[role="tab"][aria-controls="cz-am-panel-${kind}"]`)!;

const editKey = (target: Element, key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
};
const openRename = async (row: HTMLElement) => {
  const name = row.querySelector<HTMLButtonElement>('.cz-am-name')!;
  expect(name.textContent).toBe(row.dataset.row);
  act(() => name.focus());
  editKey(name, 'F2');
  await afterMenuClose();
  const input = row.querySelector('input')!;
  expect(document.activeElement).toBe(input);
  return input;
};
const change = (input: HTMLInputElement) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '新名称');
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
const frame = () => act(async () => { await new Promise(requestAnimationFrame); });

it('行内编辑：组合输入 Escape 不传到面板也不阻止输入法，普通 Escape 只取消并还焦', async () => {
  draw();
  const row = managerRows('Codex')[1];
  const input = await openRename(row);
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
    expect(editKey(input, 'Escape', ime).defaultPrevented).toBe(false);
    expect(row.querySelector('input')).toBe(input);
    expect(document.activeElement).toBe(input);
  }
  expect(editKey(input, 'Escape').defaultPrevented).toBe(true);
  await afterMenuClose();
  expect(row.querySelector('input')).toBeNull();
  await frame();
  expect(document.activeElement).toBe(row.querySelector('.cz-am-name'));
  expect(actions.onClose).not.toHaveBeenCalled();
  expect(actions.onRenameCodex).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([{ isComposing: true }, { keyCode: 229 }])('行内编辑：输入法 Enter %j 不提交，确认后普通 Enter 只保存当前行一次', async ime => {
  draw();
  const row = managerRows('Codex')[1];
  const input = await openRename(row);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '输入法草稿');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const composing = editKey(input, 'Enter', ime);
  await afterMenuClose();
  expect(actions.onRenameCodex).not.toHaveBeenCalled();
  expect(composing.defaultPrevented).toBe(false);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('输入法草稿');
  expect(input.disabled).toBe(false);
  expect(editKey(input, 'Enter').defaultPrevented).toBe(true);
  await afterMenuClose();
  expect(actions.onRenameCodex.mock.calls).toEqual([[expect.objectContaining({ id: 'id1' }), '输入法草稿']]);
  expect(row.querySelector('input')).toBeNull();
  await frame();
  expect(document.activeElement).toBe(row.querySelector('.cz-am-name'));
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['Tab', 'Escape'])('行内编辑：%s 只退出编辑，Tab 不抢焦，Escape 还焦', async key => {
  draw();
  const row = managerRows('Codex')[1];
  const input = await openRename(row);
  expect(editKey(input, key).defaultPrevented).toBe(key === 'Escape');
  const next = row.querySelector<HTMLButtonElement>('.cz-am-more')!;
  if (key === 'Tab') act(() => next.focus());
  await frame();
  expect(document.activeElement).toBe(key === 'Tab' ? next : row.querySelector('.cz-am-name'));
  expect(row.querySelector('input')).toBeNull();
  expect(actions.onRenameCodex).not.toHaveBeenCalled();
  expect(actions.onClose).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('行内编辑：外点退出不还焦，触发器不可用时不尝试归焦', async () => {
  draw();
  const [other, row] = managerRows('Codex');
  await openRename(row);
  const outside = other.querySelector<HTMLButtonElement>('.cz-am-name')!;
  act(() => outside.focus());
  await frame();
  expect(row.querySelector('input')).toBeNull();
  expect(document.activeElement).toBe(outside);
  for (const attr of ['inert', 'disabled']) {
    const input = await openRename(row);
    editKey(input, 'Escape');
    const name = row.querySelector<HTMLButtonElement>('.cz-am-name')!;
    const target = attr === 'disabled' ? name : row;
    target.setAttribute(attr, '');
    const focus = vi.spyOn(name, 'focus');
    await frame();
    target.removeAttribute(attr);
    expect(focus).not.toHaveBeenCalled();
    expect(row.querySelector('input')).toBeNull();
  }
  expect(actions.onClose).not.toHaveBeenCalled();
  expect(actions.onRenameCodex).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([true, false])('行内编辑：busy 可继续编辑，保存结果 %s 只恢复本行焦点', async ok => {
  draw();
  const row = managerRows('Codex')[1];
  const input = await openRename(row);
  change(input);
  let complete!: (ok: boolean) => void;
  actions.onRenameCodex.mockImplementationOnce(() => new Promise(resolve => {
    complete = resolve;
  }));
  editKey(input, 'Enter');
  expect(input.disabled).toBe(false);
  expect(document.activeElement).toBe(input);
  editKey(input, 'Enter');
  expect(actions.onRenameCodex).toHaveBeenCalledTimes(1);
  await act(async () => complete(ok));
  await frame();
  expect(document.activeElement).toBe(ok ? row.querySelector('.cz-am-name') : input);
  expect(row.querySelector('input')).toBe(ok ? null : input);
  if (!ok) {
    expect(input.disabled).toBe(false);
    expect(input.value).toBe('新名称');
    expect(row.querySelector('[role="alert"]')?.textContent).toContain('保存失败');
  }
  expect(actions.onRenameCodex).toHaveBeenCalledTimes(1);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([true, false])('行内编辑：提交前或等待时主动转焦，保存结果 %s 不抢回焦点', async ok => {
  draw();
  const row = managerRows('Codex')[1];
  const origin = tabFor('codex');
  for (const before of [false, true]) {
    let complete!: (ok: boolean) => void;
    actions.onRenameCodex.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const input = await openRename(row);
    change(input);
    if (before) click(origin);
    editKey(input, 'Enter');
    expect(input.disabled).toBe(false);
    expect(actions.onRenameCodex).toHaveBeenCalledTimes(before ? 2 : 1);
    if (!before) click(origin);
    expect(document.activeElement).toBe(origin);
    await act(async () => complete(ok));
    await afterMenuClose();
    expect(document.activeElement).toBe(origin);
    expect(row.querySelector('input')).toBe(ok ? null : input);
    if (!ok) {
      expect(input.disabled).toBe(false);
      editKey(input, 'Escape');
      expect(document.activeElement).toBe(origin);
    }
  }
  expect(actions.onRenameCodex).toHaveBeenCalledTimes(2);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([0, 1])('行内编辑：外点后重开第 %i 行，旧保存成功不能关掉或抢走新编辑器', async target => {
  draw();
  const rows = managerRows('Codex');
  let complete!: (ok: boolean) => void;
  actions.onRenameCodex.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const input = await openRename(rows[0]);
  change(input);
  editKey(input, 'Enter');
  expect(input.disabled).toBe(false);
  expect(actions.onRenameCodex).toHaveBeenCalledTimes(1);
  editKey(input, 'Escape');
  expect(input.isConnected).toBe(false);
  const current = await openRename(rows[target]);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(current, '新草稿');
    current.dispatchEvent(new Event('input', { bubbles: true }));
    current.setSelectionRange(1, 1);
  });
  await act(async () => complete(true));
  await afterMenuClose();
  expect(rows[target].querySelector('input')).toBe(current);
  expect(document.activeElement).toBe(current);
  expect(current.value).toBe('新草稿');
  expect([current.selectionStart, current.selectionEnd]).toEqual([1, 1]);
  expect(actions.onClose).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('无运行中任务时按钮为「移除账号」，默认焦点在「取消」，确认不传强制参数', () => {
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
  expect(onConfirm.mock.calls).toEqual([[]]);
  expect(onCancel).toHaveBeenCalledTimes(1);
});

it('有运行中任务时禁止移除，不自动停止；Esc 只关卡不关外层面板', () => {
  const onConfirm = vi.fn();
  const usage: RemoveUsageState = {
    loading: false,
    lines: ['2 个会话或委派正在执行', '它是新会话默认账号，移除后改用「个人」'],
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
  expect([...dlg()!.querySelectorAll('li')].map(li => li.textContent)).toEqual(usage.lines);
  expect(btn('停止并移除')).toBeUndefined();
  expect(btn('移除账号')!.disabled).toBe(true);
  expect(dlg()!.textContent).toContain('请先手动停止任务');
  expect(document.activeElement).toBe(btn('取消'));

  // Esc 只关移除卡，不关外层面板
  act(() => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(dlg()).toBeNull();
  expect(host.querySelector('.panel')).not.toBeNull();
  expect(onConfirm).not.toHaveBeenCalled();

  // 重新挂载、检查中、检查失败、登录进行中都不能绕过保护。
  for (const check of [usage, { ...usage, loading: true, hasRunning: false }, null, { ...usage, hasRunning: false, blocked: '登录中' }]) {
    act(() => root.render(<AccountRow model={makeModel(onConfirm)} removing removeUsage={check} onCancelRemove={() => {}} />));
    expect(btn('移除账号')!.disabled).toBe(true);
    act(() => btn('移除账号')!.click());
    expect(onConfirm).not.toHaveBeenCalled();
  }
});
