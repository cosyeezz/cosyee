import { describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '@cosyee/shared';
import type { MenuEntry, MenuItem } from '../menus/Menu';
import { rowAccountText, sessionRowMenu, type RowAccountMenu } from './SessionRowMenu';

const S = (p: Partial<SessionSummary> = {}) => ({ id: 's1', title: 't', pinned: null, ...p }) as SessionSummary;

function acct(p: Partial<RowAccountMenu> = {}): RowAccountMenu {
  const names: Record<string, string> = { a: '个人 Max', b: '团队 Pro' };
  return {
    active: 'a',
    labelOf: (id) => names[id] ?? '已移除的账号',
    onSwitch: vi.fn(),
    ...p,
  };
}

const items = (es: MenuEntry[]) => es.filter((e): e is MenuItem => e.kind === undefined || e.kind === 'item');
const byKey = (es: MenuEntry[], key: string) => items(es).find((e) => e.key === key)!;
const base = { running: false, armDelete: false, onArmDelete: vi.fn(), onTogglePin: vi.fn(), onDelete: vi.fn() };

describe('rowAccountText', () => {
  it('常显会话所用账号的名称，不会露出账号 id', () => {
    expect(rowAccountText(S({ account: 'b' }), acct())).toBe('团队 Pro');
  });
  it('没有单独账号的会话显示当前账号', () => {
    expect(rowAccountText(S(), acct())).toBe('个人 Max');
  });
  it('切换中显示目标账号', () => {
    expect(rowAccountText(S({ account: 'a', accountSwitching: { to: 'b', since: 1 } } as Partial<SessionSummary>), acct())).toBe('切换中 → 团队 Pro');
  });
  it('只有一个账号（不传账号数据）时不显示', () => {
    expect(rowAccountText(S({ account: 'a' }), undefined)).toBeNull();
  });
  it('没有 onSwitch（只有交接入口）时不显示', () => {
    expect(rowAccountText(S({ account: 'a' }), acct({ onSwitch: undefined, onHandoff: vi.fn() }))).toBeNull();
  });
});

describe('sessionRowMenu', () => {
  it('依次是置顶、切换账号、复制标题、复制会话 ID、删除会话', () => {
    const es = sessionRowMenu({ ...base, s: S(), account: acct() });
    expect(items(es).map((e) => e.key)).toEqual(['pin', 'account', 'copy-title', 'copy-id', 'delete']);
    expect(byKey(es, 'pin').label).toBe('置顶');
    expect(byKey(sessionRowMenu({ ...base, s: S({ pinned: 'manual' }) }), 'pin').label).toBe('取消置顶');
  });

  it('计划互链：转出的会话有「定位执行会话」，执行会话有「定位计划来源」（带计划工具行 id）', () => {
    const onLocate = vi.fn();
    const handed = sessionRowMenu({ ...base, onLocate, s: S({ plan: { status: 'handoff', handoffTo: 'exec-1', at: 1 } }) });
    expect(items(handed).map((e) => e.key)).toEqual(['pin', 'plan:to', 'copy-title', 'copy-id', 'delete']);
    byKey(handed, 'plan:to').onSelect!();
    expect(onLocate).toHaveBeenLastCalledWith('exec-1');
    const exec = sessionRowMenu({ ...base, onLocate, s: S({ planFrom: { sessionId: 'src-1', toolUseId: 'toolu_x' } }) });
    expect(items(exec).map((e) => e.key)).toEqual(['pin', 'plan:from', 'copy-title', 'copy-id', 'delete']);
    byKey(exec, 'plan:from').onSelect!();
    expect(onLocate).toHaveBeenLastCalledWith('src-1', 'toolu_x');
    // 计划不是转交 / 没传 onLocate 时都不出现
    expect(items(sessionRowMenu({ ...base, onLocate, s: S({ plan: { status: 'approved', at: 1 } }) })).map((e) => e.key)).toEqual(['pin', 'copy-title', 'copy-id', 'delete']);
    expect(items(sessionRowMenu({ ...base, s: S({ planFrom: { sessionId: 'src-1' } }) })).map((e) => e.key)).toEqual(['pin', 'copy-title', 'copy-id', 'delete']);
  });

  it('没有多账号时不出现切换账号', () => {
    expect(items(sessionRowMenu({ ...base, s: S() })).map((e) => e.key)).toEqual(['pin', 'copy-title', 'copy-id', 'delete']);
  });

  it('点「切换账号」直接回调 onSwitch(会话)，没有子菜单', () => {
    const a = acct();
    const s = S({ account: 'a' });
    const it = byKey(sessionRowMenu({ ...base, s, account: a }), 'account');
    expect(it.label).toBe('切换账号');
    expect(it.submenu).toBeUndefined();
    it.onSelect!();
    expect(a.onSwitch).toHaveBeenCalledWith(s);
  });

  it('有 onHandoff 时在切换账号之后出现「交给新会话…」，点击回调 onHandoff(会话)', () => {
    const onHandoff = vi.fn();
    const s = S({ account: 'a' });
    const es = sessionRowMenu({ ...base, s, account: acct({ onHandoff }) });
    expect(items(es).map((e) => e.key)).toEqual(['pin', 'account', 'handoff', 'copy-title', 'copy-id', 'delete']);
    expect(byKey(es, 'handoff').label).toBe('交给新会话…');
    byKey(es, 'handoff').onSelect!();
    expect(onHandoff).toHaveBeenCalledWith(s);
  });

  it('没有 onHandoff 时不出现交接项；没有 onSwitch 时不出现切换账号项', () => {
    expect(items(sessionRowMenu({ ...base, s: S(), account: acct() })).map((e) => e.key)).not.toContain('handoff');
    const es = sessionRowMenu({ ...base, s: S(), account: acct({ onSwitch: undefined, onHandoff: vi.fn() }) });
    expect(items(es).map((e) => e.key)).toEqual(['pin', 'handoff', 'copy-title', 'copy-id', 'delete']);
  });

  it('切换中在菜单项上标出', () => {
    const s = S({ account: 'a', accountSwitching: { to: 'b', since: 1 } } as Partial<SessionSummary>);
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

describe('sessionRowMenu 复制标题', () => {
  it('复制会话标题（去掉首尾空白）', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const item = byKey(sessionRowMenu({ ...base, s: S({ title: ' 修复登录 ' }) }), 'copy-title');
    expect(item.label).toBe('复制标题');
    item.onSelect?.();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('修复登录'));
  });
  it('还没有标题的新会话不出现「复制标题」', () => {
    expect(items(sessionRowMenu({ ...base, s: S({ title: '' }) })).map((e) => e.key)).toEqual(['pin', 'copy-id', 'delete']);
  });
});

describe('sessionRowMenu 复制会话 ID', () => {
  it('复制当前会话的 sessionId', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const item = byKey(sessionRowMenu({ ...base, s: S({ id: 'abc-123' }) }), 'copy-id');
    expect(item.label).toBe('复制会话 ID');
    item.onSelect?.();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('abc-123'));
  });
});
