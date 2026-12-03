import { describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '@cosyee/shared';
import type { MenuEntry, MenuItem } from '../menus/Menu';
import { rowAccountText, sessionRowMenu, type RowAccountMenu } from './SessionRowMenu';

const S = (p: Partial<SessionSummary> = {}) => ({ id: 's1', title: 't', pinned: null, ...p }) as SessionSummary;

function acct(p: Partial<RowAccountMenu> = {}): RowAccountMenu {
  const names: Record<string, string> = { a: '个人 Max', b: '团队 Pro' };
  return {
    parallel: false,
    active: 'a',
    options: [
      { id: 'a', label: '个人 Max', remainPct: 40 },
      { id: 'b', label: '团队 Pro', remainPct: 80 },
      { id: 'c', label: '备用', disabled: true, note: '未登录' },
    ],
    labelOf: (id) => names[id] ?? '已移除的账号',
    onPick: vi.fn(),
    onUnpin: vi.fn(),
    ...p,
  };
}

const items = (es: MenuEntry[]) => es.filter((e): e is MenuItem => e.kind === undefined || e.kind === 'item');
const byKey = (es: MenuEntry[], key: string) => items(es).find((e) => e.key === key)!;
const base = { running: false, armDelete: false, onArmDelete: vi.fn(), onTogglePin: vi.fn(), onDelete: vi.fn() };

describe('rowAccountText', () => {
  it('切换模式下跟随全局的会话不显示账号，不会露出账号 id', () => {
    expect(rowAccountText(S({ account: 'a' }), acct())).toBeNull();
  });
  it('单独指定了账号：显示名称与固定 / 单次', () => {
    expect(rowAccountText(S({ account: 'b', accountPin: 'pin' }), acct())).toBe('团队 Pro · 固定');
    expect(rowAccountText(S({ account: 'b', accountPin: 'once' }), acct())).toBe('团队 Pro · 单次');
  });
  it('并行模式常显账号名，不带固定 / 单次', () => {
    expect(rowAccountText(S({ account: 'b', accountPin: 'pin' }), acct({ parallel: true }))).toBe('团队 Pro');
  });
  it('切换中显示目标账号', () => {
    expect(rowAccountText(S({ account: 'a', accountSwitching: { to: 'b', mode: 'once', since: 1 } }), acct())).toBe('切换中 → 团队 Pro');
  });
  it('只有一个账号（不传账号数据）时不显示', () => {
    expect(rowAccountText(S({ account: 'a', accountPin: 'pin' }), undefined)).toBeNull();
  });
});

describe('sessionRowMenu', () => {
  it('依次是置顶、切换账号、删除会话', () => {
    const es = sessionRowMenu({ ...base, s: S(), account: acct() });
    expect(items(es).map((e) => e.key)).toEqual(['pin', 'account', 'delete']);
    expect(byKey(es, 'pin').label).toBe('置顶');
    expect(byKey(sessionRowMenu({ ...base, s: S({ pinned: 'manual' }) }), 'pin').label).toBe('取消置顶');
  });

  it('没有多账号时不出现切换账号', () => {
    expect(items(sessionRowMenu({ ...base, s: S() })).map((e) => e.key)).toEqual(['pin', 'delete']);
  });

  it('切换账号子菜单：勾选当前账号，选别的账号回调 onPick，选当前账号不回调', () => {
    const a = acct();
    const s = S({ account: 'a' });
    const sub = items(byKey(sessionRowMenu({ ...base, s, account: a }), 'account').submenu!);
    expect(sub.map((e) => e.checked ?? false)).toEqual([true, false, false]);
    expect(sub[2]!.disabled).toBe(true);
    expect(sub[2]!.note).toBe('未登录');
    sub[0]!.onSelect!();
    expect(a.onPick).not.toHaveBeenCalled();
    sub[1]!.onSelect!();
    expect(a.onPick).toHaveBeenCalledWith(s, 'b');
  });

  it('单独指定了账号时可以改回跟随全局；并行模式没有这一项', () => {
    const a = acct();
    const s = S({ account: 'b', accountPin: 'pin' });
    const sub = items(byKey(sessionRowMenu({ ...base, s, account: a }), 'account').submenu!);
    const unpin = sub.find((e) => e.key === 'acct:unpin')!;
    expect(unpin.label).toBe('改回跟随全局');
    unpin.onSelect!();
    expect(a.onUnpin).toHaveBeenCalledWith(s);
    const par = items(byKey(sessionRowMenu({ ...base, s, account: acct({ parallel: true }) }), 'account').submenu!);
    expect(par.some((e) => e.key === 'acct:unpin')).toBe(false);
  });

  it('切换中在菜单项上标出', () => {
    const s = S({ account: 'a', accountSwitching: { to: 'b', mode: 'pin', since: 1 } });
    expect(byKey(sessionRowMenu({ ...base, s, account: acct() }), 'account').badge).toBe('切换中');
  });

  it('删除要点两次：第一次保持菜单打开变成「确认删除」，第二次才删除', () => {
    const onArmDelete = vi.fn();
    const onDelete = vi.fn();
    const first = byKey(sessionRowMenu({ ...base, s: S(), onArmDelete, onDelete }), 'delete');
    expect(first.label).toBe('删除会话');
    expect(first.keepOpen).toBe(true);
    expect(first.danger).toBe(true);
    first.onSelect!();
    expect(onArmDelete).toHaveBeenCalledTimes(1);
    expect(onDelete).not.toHaveBeenCalled();
    const second = byKey(sessionRowMenu({ ...base, s: S(), armDelete: true, onArmDelete, onDelete }), 'delete');
    expect(second.label).toBe('确认删除');
    second.onSelect!();
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('执行中不能删除', () => {
    const del = byKey(sessionRowMenu({ ...base, s: S(), running: true }), 'delete');
    expect(del.disabled).toBe(true);
    expect(del.note).toBe('正在执行，不能删除');
  });
});
