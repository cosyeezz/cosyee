// @vitest-environment jsdom
// AccountRow 移除账号居中确认卡：占用逐条列出、两种按钮文案、嵌套在面板里 Esc 只关卡不关面板。
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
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

import type { AccountSnapshot, AccountRow as SourceRow } from '@cosyee/shared';
import { api } from '../../core/api';
import { accountLists } from '../../core/accountView';
import { AccountManager } from './AccountManager';
import { formatAbsoluteTime } from './formatTime';
import { managerRowOf, managerRows, managerSection, menuItem, openRowMenu, rowAct } from './managerTestUtils';
import { snapshotDisplay } from './quotaBoardData';

// 账号页只用它决定虚拟机模式显示什么，单独模拟，不混进请求核对
vi.mock('../../core/features', () => ({ useVmMode: () => false }));

const time = Date.UTC(2026, 1, 10, 15);
const sampleAt = time - 3600_000;
const codex = (i: number): Extract<SourceRow, { family: 'codex' }> => ({
  family: 'codex', id: `id${i}`, label: `测试${i}`, authMode: 'chatgpt', plan: 'Plus', running: 0,
  unifiedQuota: { family: 'codex', windows: [], sampledAt: null, unavailableReason: 'no_data' },
  active: false, isDefault: false, disabled: false, showInQuota: true, delegateDefault: false, maxRuns: 12,
  displayGroupId: null, login: { status: 'loggedIn', lastLoginAt: null, checkedAt: time, expiresAt: null },
  quota: { status: 'failed', checkedAt: time, fetchedAt: sampleAt, value: { fetchedAt: sampleAt, groups: [{
    limitId: 'codex', primary: { windowMins: 300, resetsAt: time - 1, usedPercent: 34 },
    secondary: { windowMins: 10080, resetsAt: time + 3600_000, usedPercent: 13 },
  }] } },
});
function fixture(count: number): AccountSnapshot {
  const state = { installed: true, duplicates: 0, login: null };
  return {
    revision: 1, delegateDefaults: {}, apiGroups: {}, removed: [], displayGroups: [],
    families: { claude: state, agy: state, dsh: state, codex: state, pi: state,
      codebuddy: { ...state, localImport: { available: false, nickname: null, added: false } } },
    rows: Array.from({ length: count }, (_, i) => codex(i)),
  };
}
const actions = {
  onAdd: vi.fn(), onRelogin: vi.fn(), onEditApi: vi.fn(), onRename: vi.fn(async () => true), onRemove: vi.fn(),
  onDedupe: vi.fn(async () => ({ removed: 0, skipped: 0 })), onSwitchAgy: vi.fn(), onReloginAgy: vi.fn(),
  onRenameAgy: vi.fn(async () => true), onRemoveAgy: vi.fn(), onDedupeAgy: vi.fn(async () => ({ removed: 0, skipped: 0 })),
  onLeaveSection: vi.fn(), onToggleQuota: vi.fn(),
  onRemoveCodex: vi.fn(), onRenameCodex: vi.fn(async () => true), onRefresh: vi.fn(async () => {}), onClose: vi.fn(),
  loadAccountUsage: vi.fn(async () => ({ running: 0, boundSessions: 3, isDefault: true, nextDefault: 'id1', delegateDefault: ['codex' as const] })),
};
const draw = (snapshot: AccountSnapshot) => {
  const lists = accountLists(snapshot, { forDisplay: true });
  act(() => root.render(<AccountManager {...actions} {...snapshotDisplay(snapshot.rows)} snapshot={snapshot} pending={new Set()}
    now={time} data={lists.claude} agyData={lists.agy} codexData={lists.codex} covered={false} agySwitching={null} error={null} />));
};
const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const button = (text: string) => [...document.querySelectorAll('button')].find(b => b.textContent === text)!;
const esc = async () => act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('未模拟的请求'); }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

// 等 Radix FocusScope 卸载的下一轮任务，不能只等 React 提交。
const afterMenuClose = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

it('键盘打开行菜单和子菜单，Esc 逐层返回焦点，不关闭管理面板', async () => {
  const snap = fixture(2);
  snap.displayGroups = [{ family: 'codex', groupId: 'g', name: '测试分组' }];
  draw(snap);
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
  const sub = menuItem('展示分组')!;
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

  await key('Enter');
  const rename = menuItem('改名')!;
  const count = document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]').length;
  for (let i = 0; i < count && document.activeElement !== rename; i++) await key('ArrowDown');
  expect(document.activeElement).toBe(rename);
  await key('Enter');
  const input = row.querySelector('input')!;
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
  await key('Escape');
  expect(row.querySelector('input')).toBeNull();
  expect(panel?.isConnected).toBe(true);
  expect(actions.onClose).not.toHaveBeenCalled();
  expect(actions.onRenameCodex).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(more);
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
  await rowAct(row, '改名');
  await afterMenuClose();
  const input = row.querySelector('input')!;
  expect(document.activeElement).toBe(input);
  return input;
};

it('行内编辑：组合输入 Escape 不传到面板也不阻止输入法，普通 Escape 只取消并还焦', async () => {
  draw(fixture(2));
  const row = managerRows('Codex')[1];
  const more = row.querySelector('.cz-am-more');
  const input = await openRename(row);
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
    expect(editKey(input, 'Escape', ime).defaultPrevented).toBe(false);
    expect(row.querySelector('input')).toBe(input);
    expect(document.activeElement).toBe(input);
  }
  expect(editKey(input, 'Escape').defaultPrevented).toBe(true);
  await afterMenuClose();
  expect(row.querySelector('input')).toBeNull();
  expect(document.activeElement).toBe(more);
  expect(actions.onClose).not.toHaveBeenCalled();
  expect(actions.onRenameCodex).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([{ isComposing: true }, { keyCode: 229 }])('行内编辑：输入法 Enter %j 不提交，确认后普通 Enter 只保存当前行一次', async ime => {
  draw(fixture(2));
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
  expect(document.activeElement).toBe(row.querySelector('.cz-am-more'));
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['保存备注名', '取消修改'])('行内编辑：Tab 放行，在「%s」上 Escape 仍只退出编辑并还焦', async label => {
  draw(fixture(2));
  const row = managerRows('Codex')[1];
  const more = row.querySelector('.cz-am-more');
  const input = await openRename(row);
  // jsdom 不做原生 Tab 导航：检查放行和实际按钮上的事件路径，不手工补焦。
  expect(editKey(input, 'Tab').defaultPrevented).toBe(false);
  if (label === '取消修改') expect(editKey(row.querySelector('[aria-label="保存备注名"]')!, 'Tab').defaultPrevented).toBe(false);
  const button = row.querySelector(`[aria-label="${label}"]`)!;
  expect(editKey(button, 'Escape').defaultPrevented).toBe(true);
  await afterMenuClose();
  expect(document.activeElement).toBe(more);
  expect(row.querySelector('input')).toBeNull();
  expect(actions.onRenameCodex).not.toHaveBeenCalled();
  expect(actions.onClose).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('行内编辑：点击取消还焦，外点退出不还焦，触发器不可用时不尝试归焦', async () => {
  draw(fixture(2));
  const [other, row] = managerRows('Codex');
  const more = row.querySelector<HTMLButtonElement>('.cz-am-more')!;
  await openRename(row);
  click(row.querySelector('[aria-label="取消修改"]')!);
  await afterMenuClose();
  expect(document.activeElement).toBe(more);
  expect(row.querySelector('input')).toBeNull();
  await openRename(row);
  const focus = vi.spyOn(more, 'focus');
  act(() => { other.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
  expect(row.querySelector('input')).toBeNull();
  expect(focus).not.toHaveBeenCalled();
  for (const attr of ['inert', 'disabled']) {
    const input = await openRename(row);
    const target = attr === 'disabled' ? more : row;
    target.setAttribute(attr, '');
    focus.mockClear();
    editKey(input, 'Escape');
    target.removeAttribute(attr);
    expect(focus).not.toHaveBeenCalled();
    expect(row.querySelector('input')).toBeNull();
  }
  expect(actions.onClose).not.toHaveBeenCalled();
  expect(actions.onRenameCodex).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([true, false])('行内编辑：busy 禁用后失焦，保存结果 %s 只恢复本行焦点', async ok => {
  draw(fixture(2));
  const row = managerRows('Codex')[1];
  const more = row.querySelector('.cz-am-more');
  const input = await openRename(row);
  let complete!: (ok: boolean) => void;
  actions.onRenameCodex.mockImplementationOnce(() => new Promise(resolve => {
    // jsdom 禁用后连 blur 也不生效；在提交 disabled 前模拟浏览器失焦，不补焦。
    input.blur();
    complete = resolve;
  }));
  editKey(input, 'Enter');
  expect(input.disabled).toBe(true);
  expect(document.activeElement).toBe(document.body);
  await act(async () => complete(ok));
  await afterMenuClose();
  expect(document.activeElement).toBe(ok ? more : input);
  expect(row.querySelector('input')).toBe(ok ? null : input);
  if (!ok) expect(input.disabled).toBe(false);
  expect(actions.onRenameCodex).toHaveBeenCalledTimes(1);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([true, false])('行内编辑：提交前或等待时主动转焦，保存结果 %s 不抢回焦点', async ok => {
  draw(fixture(2));
  const row = managerRows('Codex')[1];
  const origin = tabFor('codex');
  for (const before of [false, true]) {
    let complete!: (ok: boolean) => void;
    actions.onRenameCodex.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const input = await openRename(row);
    if (before) click(origin);
    click(row.querySelector('[aria-label="保存备注名"]')!);
    expect(input.disabled).toBe(true);
    if (!before) click(origin);
    expect(document.activeElement).toBe(origin);
    await act(async () => complete(ok));
    await afterMenuClose();
    expect(document.activeElement).toBe(origin);
    expect(row.querySelector('input')).toBe(ok ? null : input);
    if (!ok) {
      expect(input.disabled).toBe(false);
      click(row.querySelector('[aria-label="取消修改"]')!);
      expect(document.activeElement).toBe(origin);
    }
  }
  expect(actions.onRenameCodex).toHaveBeenCalledTimes(2);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([0, 1])('行内编辑：外点后重开第 %i 行，旧保存成功不能关掉或抢走新编辑器', async target => {
  draw(fixture(2));
  const rows = managerRows('Codex');
  let complete!: (ok: boolean) => void;
  actions.onRenameCodex.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const input = await openRename(rows[0]);
  editKey(input, 'Enter');
  expect(input.disabled).toBe(true);
  expect(actions.onRenameCodex).toHaveBeenCalledTimes(1);
  act(() => { rows[1].dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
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

it('切分类先标记目标，旧面板保留且不能操作，Tab 循环不进入旧面板，最后选择完整提交', () => {
  draw(fixture(100));
  const original = managerSection('Claude 订阅')!;
  const claude = tabFor('claude');
  const codexTab = tabFor('codex');
  const first = document.querySelector<HTMLButtonElement>('.cz-acct-mgr__head button')!;
  const last = tabFor('pi');
  const tab = (shiftKey: boolean) => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Tab', shiftKey, bubbles: true, cancelable: true,
  }));
  act(() => {
    // 只提交紧急更新，观察真实 useTransition 的两次提交之间的 DOM。
    flushSync(() => tabFor('kiro').click());
    expect(tabFor('kiro').classList.contains('is-pending')).toBe(true);
    flushSync(() => codexTab.click());
    expect(document.querySelector('.is-pending')).toBe(codexTab);
    expect(document.activeElement).toBe(codexTab);
    expect(document.querySelector('[role="tabpanel"]')).toBe(original);
    expect(original.textContent).toContain('Claude 订阅');
    expect(original.hasAttribute('inert')).toBe(true);
    expect(original.getAttribute('aria-busy')).toBe('true');
    expect(claude.getAttribute('aria-selected')).toBe('true');
    expect(claude.getAttribute('aria-controls')).toBe(original.id);
    expect(codexTab.getAttribute('aria-selected')).toBe('false');
    original.querySelector<HTMLButtonElement>('.cz-am-head-acts button:last-child')!.click();
    expect(actions.onAdd).not.toHaveBeenCalled();
    last.focus();
    expect(tab(false)).toBe(false);
    expect(document.activeElement).toBe(first);
    expect(tab(true)).toBe(false);
    expect(document.activeElement).toBe(last);
    codexTab.focus();
  });
  const current = document.querySelector('[role="tabpanel"]')!;
  expect(current.id).toBe(codexTab.getAttribute('aria-controls'));
  expect(current.querySelectorAll('.cz-am-row.is-open')).toHaveLength(100);
  expect(current.querySelectorAll('.cz-am-more')).toHaveLength(100);
  expect(codexTab.getAttribute('aria-selected')).toBe('true');
  expect(document.activeElement).toBe(codexTab);
  expect(document.querySelector('.is-pending, .cz-am-main[aria-busy], .cz-am-main[inert]')).toBeNull();
  expect(actions.onLeaveSection).toHaveBeenCalledTimes(2);
  expect(fetch).not.toHaveBeenCalled();
});

it('切分类点回原标签取消：旧行不可触发操作，保留原节点、滚动、收起和编辑草稿', async () => {
  draw(fixture(3));
  const [one, two] = managerRows('Codex');
  const head = one.querySelector<HTMLElement>('.cz-am-row__head')!;
  click(head);
  await rowAct(two, '改名');
  await afterMenuClose();
  const input = two.querySelector('input')!;
  expect(document.activeElement).toBe(input);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '保留草稿');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const list = one.closest<HTMLElement>('.cz-am-list')!;
  list.scrollTop = 45;
  const origin = tabFor('codex');
  const pressTab = (tab: HTMLButtonElement) => {
    flushSync(() => {
      tab.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
      tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    flushSync(() => tab.click());
  };
  act(() => {
    pressTab(tabFor('kiro'));
    expect(one.closest('[aria-busy="true"][inert]')).not.toBeNull();
    one.querySelector<HTMLButtonElement>('.cz-am-eye')!.click();
    one.querySelector('.cz-am-more')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    head.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    pressTab(origin);
    expect(one.closest('[inert]')).toBeNull();
  });
  expect(document.querySelector('[role="tabpanel"]')?.id).toBe('cz-am-panel-codex');
  expect(document.querySelector('.is-pending, [role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(origin);
  expect(list.isConnected).toBe(true);
  expect(list.scrollTop).toBe(45);
  expect(head.getAttribute('aria-expanded')).toBe('false');
  expect(two.querySelector('input')).toBe(input);
  expect(input.value).toBe('保留草稿');
  act(() => pressTab(tabFor('kiro')));
  expect(document.activeElement).toBe(tabFor('kiro'));
  act(() => pressTab(origin));
  expect(document.activeElement).toBe(origin);
  expect(managerRows('Codex')[1].querySelector('input')).toBeNull();
  expect(actions.onRenameCodex).not.toHaveBeenCalled();
  expect(actions.onToggleQuota).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('行菜单打开时不从 portal 下切走；退出菜单后可切分类，pending 期间 Esc 只关闭一次', async () => {
  draw(fixture(2));
  const row = managerRows('Codex')[0];
  const target = tabFor('kiro');
  await openRowMenu(row);
  click(target);
  expect(document.querySelector('[role="menu"]')).not.toBeNull();
  expect(row.isConnected).toBe(true);
  expect(document.querySelector('.is-pending')).toBeNull();
  await esc();
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(actions.onClose).not.toHaveBeenCalled();
  act(() => {
    flushSync(() => target.click());
    expect(document.activeElement).toBe(target);
    expect(row.closest('[inert]')).not.toBeNull();
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
  expect(actions.onClose).toHaveBeenCalledTimes(1);
  expect(row.isConnected).toBe(true);
  expect(document.querySelector('.is-pending, [inert]')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it('移除确认时不能切分类；增量移走目标行后不再锁住导航，迟到占用不能重开确认', async () => {
  const snap = fixture(2);
  draw(snap);
  let finish!: () => void;
  actions.loadAccountUsage.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ running: 0, boundSessions: 0, isDefault: false, nextDefault: '', delegateDefault: [] });
  }));
  await rowAct(managerRows('Codex')[0], '移除');
  click(tabFor('kiro'));
  expect(dlg()?.textContent).toContain('正在检查占用');
  expect(tabFor('codex').getAttribute('aria-selected')).toBe('true');
  draw({ ...snap, revision: 2, rows: snap.rows.slice(1) });
  expect(dlg()).toBeNull();
  click(tabFor('kiro'));
  expect(tabFor('kiro').getAttribute('aria-selected')).toBe('true');
  await act(async () => finish());
  expect(dlg()).toBeNull();
  expect(actions.onRemoveCodex).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([4, 99, 100])('%i 个 Codex：切换、展开和增量不取数；仅刷新指定行，保留其他行的焦点、草稿与展开状态', async count => {
  const snap = fixture(count);
  draw(snap);
  expect(document.querySelectorAll('[role="tab"]')).toHaveLength(8);
  expect(managerRows('Codex')).toHaveLength(count);
  expect(managerSection('Codex')!.querySelectorAll('.cz-am-more[aria-haspopup="menu"]')).toHaveLength(count);
  const head = () => managerRows('Codex')[0].querySelector('.cz-am-row__head')!;
  click(head());
  managerSection('Kiro');
  expect(head().getAttribute('aria-expanded')).toBe('false');
  click(head());
  const row = managerRows('Codex')[0];
  for (const text of ['刷新失败', `上次有效值 ${formatAbsoluteTime(sampleAt)}`, '66%', '87%', '重置待确认']) expect(row.textContent).toContain(text);
  expect(row.textContent).not.toContain('即将重置');
  expect([...row.querySelectorAll('.cz-acctq__reset')].map(s => s.textContent?.trim())).toEqual(['· 重置待确认', '· 1小时后重置']);
  expect(fetch).not.toHaveBeenCalled();
  expect(actions.onRefresh).not.toHaveBeenCalled();
  await rowAct(row, '刷新账号');
  await afterMenuClose();
  expect(document.activeElement).toBe(row.querySelector('.cz-am-more'));
  expect(actions.onRefresh.mock.calls).toEqual([[{ family: 'codex', id: 'id0' }]]);
  const next = managerRows('Codex')[1];
  await rowAct(next, '改名');
  await afterMenuClose();
  const input = next.querySelector('input')!;
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('测试1');
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '草稿');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.setSelectionRange(1, 1);
  });
  const update = { ...snap, revision: 2, rows: [{ ...codex(0), label: '更新' }, ...snap.rows.slice(1)] };
  expect(accountLists(update, { forDisplay: true }).codex.list[1]).toBe(accountLists(snap, { forDisplay: true }).codex.list[1]);
  draw(update);
  expect(managerRowOf('Codex', '更新')).toBe(row);
  expect(next.querySelector('input')).toBe(input);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('草稿');
  expect([input.selectionStart, input.selectionEnd]).toEqual([1, 1]);
  expect(next.querySelector('.cz-am-row__head')?.getAttribute('aria-expanded')).toBe('true');
  const more = next.querySelector('.cz-am-more');
  editKey(input, 'Escape');
  await afterMenuClose();
  expect(next.querySelector('input')).toBeNull();
  expect(document.activeElement).toBe(more);
  expect(next.querySelector('.cz-am-detail')).not.toBeNull();
  expect(next.querySelector('.cz-am-row__head')?.getAttribute('aria-expanded')).toBe('true');
  expect(managerRows('Codex')).toHaveLength(count);
  expect(actions.onClose).not.toHaveBeenCalled();
  expect(actions.onRenameCodex).not.toHaveBeenCalled();
  expect(head().getAttribute('aria-expanded')).toBe('true');
  expect(fetch).not.toHaveBeenCalled();
});

it('阻止本机默认、登录和运行中的移除；正常移除查目标占用并二次确认，保留绑定、回落与委派提示', async () => {
  const snap = fixture(4);
  snap.rows[1].isDefault = true;
  snap.rows[2].running = 1;
  snap.families.codex = { ...snap.families.codex, login: { status: 'waiting', accountId: 'id3' } };
  draw(snap);
  for (const row of managerRows('Codex').slice(1)) {
    await openRowMenu(row);
    expect(menuItem('移除')?.getAttribute('aria-disabled')).toBe('true');
    await esc();
  }
  expect(actions.loadAccountUsage).not.toHaveBeenCalled();
  await rowAct(managerRows('Codex')[0], '移除');
  expect(actions.loadAccountUsage.mock.calls).toEqual([['codex', 'id0']]);
  for (const text of ['保留目录、凭据和历史记录', '3 个会话绑定了它', '改用「测试1」', 'Codex 的委派默认']) expect(dlg()!.textContent).toContain(text);
  expect(actions.onRemoveCodex).not.toHaveBeenCalled();
  click(btn('移除账号')!);
  expect(actions.onRemoveCodex).toHaveBeenCalledTimes(1);
  expect(actions.onRemoveCodex.mock.calls[0][0].id).toBe('id0');
  expect(actions.onRemoveCodex.mock.calls[0]).toHaveLength(1);
  expect(fetch).not.toHaveBeenCalled();
});

it('仅缓存运行时可显式复核目标；空闲后仍需二次确认，重复点击只提交一次', async () => {
  const snap = fixture(3);
  for (const row of snap.rows) row.running = 1;
  snap.rows[1].isDefault = true;
  snap.families.codex = { ...snap.families.codex, login: { status: 'waiting', accountId: 'id2' } };
  draw(snap);
  const [target, local, login] = managerRows('Codex');
  for (const row of [local, login, target]) {
    await openRowMenu(row);
    expect(menuItem('移除')?.getAttribute('aria-disabled')).toBe('true');
    expect(!!menuItem('重新检查占用')).toBe(row === target);
    await esc();
  }
  expect(actions.loadAccountUsage).not.toHaveBeenCalled();
  const idle = { running: 0, boundSessions: 0, isDefault: false, nextDefault: '', delegateDefault: [] };
  let finish!: () => void;
  actions.loadAccountUsage.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(idle); }));
  await rowAct(target, '重新检查占用');
  expect(actions.loadAccountUsage.mock.calls).toEqual([['codex', 'id0']]);
  expect(dlg()!.textContent).toContain('正在检查占用');
  expect(btn('移除账号')!.disabled).toBe(true);
  expect(btn('停止并移除')).toBeUndefined();
  await act(async () => finish());
  expect(document.activeElement).toBe(btn('取消'));
  expect(actions.onRemoveCodex).not.toHaveBeenCalled();
  const confirm = btn('移除账号')!;
  expect(confirm.disabled).toBe(false);
  act(() => { confirm.click(); confirm.click(); });
  expect(actions.onRemoveCodex.mock.calls).toEqual([[expect.objectContaining({ id: 'id0' })]]);
  expect(actions.loadAccountUsage).toHaveBeenCalledTimes(1);
  expect(fetch).not.toHaveBeenCalled();
});

it('旧空闲和旧运行都服从当前占用，复核失败、取消后的迟到结果和新增登录保护不能放行', async () => {
  const snap = fixture(2);
  snap.rows[1].running = 1;
  draw(snap);
  const [idle, running] = managerRows('Codex');
  const busy = { running: 1, boundSessions: 0, isDefault: false, nextDefault: '', delegateDefault: [] };
  for (const row of [idle, running]) {
    actions.loadAccountUsage.mockResolvedValueOnce(busy);
    await rowAct(row, row === idle ? '移除' : '重新检查占用');
    expect(dlg()!.textContent).toContain('手动停止');
    expect(btn('停止并移除')).toBeUndefined();
    expect(btn('移除账号')!.disabled).toBe(true);
    click(btn('移除账号')!);
    await esc();
  }
  let late!: () => void;
  actions.loadAccountUsage.mockImplementationOnce(() => new Promise(resolve => { late = () => resolve({ ...busy, running: 0 }); }));
  await rowAct(running, '重新检查占用');
  await esc();
  actions.loadAccountUsage.mockRejectedValueOnce(new Error('模拟占用请求失败'));
  await rowAct(running, '重新检查占用');
  await act(async () => late());
  expect(dlg()!.textContent).toContain('无法确认占用，请取消后重试');
  expect(btn('移除账号')!.disabled).toBe(true);
  await esc();
  await rowAct(running, '重新检查占用');
  expect(btn('移除账号')!.disabled).toBe(false);
  const changed = { ...snap, revision: 2, rows: [snap.rows[0], { ...snap.rows[1], running: 2 }] };
  draw(changed);
  expect(btn('移除账号')!.disabled).toBe(true);
  expect(dlg()!.textContent).toContain('手动停止');
  await esc();
  await rowAct(running, '重新检查占用');
  expect(btn('移除账号')!.disabled).toBe(false);
  const codex = { ...snap.families.codex, login: { status: 'starting' as const, accountId: null } };
  draw({ ...changed, revision: 3, families: { ...snap.families, codex } });
  expect(dlg()!.textContent).toContain('请先结束登录');
  expect(btn('移除账号')!.disabled).toBe(true);
  await esc();
  await openRowMenu(running);
  expect(menuItem('重新检查占用')).toBeUndefined();
  expect(menuItem('移除')?.getAttribute('aria-disabled')).toBe('true');
  await esc();
  expect(actions.loadAccountUsage.mock.calls).toEqual([['codex', 'id0'], ...Array(5).fill(['codex', 'id1'])]);
  expect(actions.onRemoveCodex).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('登录状态未知、占用缺字段或确认时账号开始运行，都不能移除', async () => {
  const snap = fixture(2);
  snap.rows[1].login.status = 'unknown';
  draw(snap);
  const [target, unknown] = managerRows('Codex');
  await openRowMenu(unknown);
  expect(menuItem('移除')?.getAttribute('aria-disabled')).toBe('true');
  await esc();
  actions.loadAccountUsage.mockResolvedValueOnce({} as never);
  await rowAct(target, '移除');
  expect(dlg()!.textContent).toContain('无法确认占用');
  expect(btn('移除账号')!.disabled).toBe(true);
  await esc();
  await rowAct(target, '移除');
  expect(btn('移除账号')!.disabled).toBe(false);
  draw({ ...snap, revision: 2, rows: [{ ...snap.rows[0], running: 1 }, snap.rows[1]] });
  expect(btn('移除账号')!.disabled).toBe(true);
  expect(dlg()!.textContent).toContain('手动停止');
  expect(actions.onRemoveCodex).not.toHaveBeenCalled();
});

it('分组按族隔离，移除记录不进入账号行；彻底清理需独立确认，拒绝过时的确认', async () => {
  const snap = fixture(1);
  snap.displayGroups = [{ family: 'codex', groupId: 'same', name: '本族' }, { family: 'agy', groupId: 'same', name: '他族' }];
  snap.rows[0].displayGroupId = 'same';
  snap.removed = [{ family: 'agy', id: 'id0', label: '旧账号', removedAt: time }];
  const purge = vi.spyOn(api, 'purgeAccount').mockResolvedValue({ revision: 0, delta: null });
  draw(snap);
  expect(managerRows('Codex')[0].textContent).toContain('本族');
  expect(managerRows('Antigravity')).toHaveLength(0);
  managerSection('Codex');
  click(button('展示分组'));
  expect(document.body.textContent).not.toContain('他族');
  await esc();
  click(button('已移除'));
  click(button('彻底清理'));
  expect(purge).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(btn('取消'));
  draw({ ...snap, removed: [{ ...snap.removed[0], removedAt: time + 1 }] });
  expect(btn('确认彻底清理')!.disabled).toBe(true);
  click(btn('取消')!);
  expect(purge).not.toHaveBeenCalled();
  click(button('彻底清理'));
  await act(async () => btn('确认彻底清理')!.click());
  expect(purge.mock.calls).toEqual([[{ family: 'agy', id: 'id0', confirm: 'purge' }]]);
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
    act(() => root.render(<AccountRow model={makeModel(onConfirm)} open={false} onToggle={() => {}} removing removeUsage={check} onCancelRemove={() => {}} />));
    expect(btn('移除账号')!.disabled).toBe(true);
    act(() => btn('移除账号')!.click());
    expect(onConfirm).not.toHaveBeenCalled();
  }
});
