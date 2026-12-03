import { describe, expect, it } from 'vitest';
import type { SessionSummary, Workspace } from '@cosyee/shared';
import { COLLAB_GROUP_KEY, displayTitle, excludePinned, filterByTitle, collabGroup, groupByWorkspace, samePath, workspaceName } from './sidebarUtil';

const mk = (id: string, title: string): SessionSummary => ({ id, cwd: 'F:\\a', title, lastActiveAt: 0, dot: null, pinned: null });

describe('sidebarUtil', () => {
  it('samePath 不区分大小写，忽略末尾分隔符，空值为 false', () => {
    expect(samePath('F:\\Cosyee', 'f:\\cosyee\\')).toBe(true);
    expect(samePath('F:\\a', 'F:\\b')).toBe(false);
    expect(samePath(null, 'F:\\a')).toBe(false);
  });

  it('workspaceName 优先取列表里的名字，没有就取路径最后一段', () => {
    const ws: Workspace[] = [{ path: 'F:\\Cosyee', name: '可可' }];
    expect(workspaceName('f:\\cosyee', ws)).toBe('可可');
    expect(workspaceName('D:\\work\\axiom', ws)).toBe('axiom');
  });

  it('displayTitle：空标题显示「新会话」', () => {
    expect(displayTitle('')).toBe('新会话');
    expect(displayTitle('abc')).toBe('abc');
  });

  it('filterByTitle 不区分大小写；空查询原样返回', () => {
    const list = [mk('1', 'Fix WebSocket'), mk('2', '重构侧栏'), mk('3', '')];
    expect(filterByTitle(list, 'websocket').map((s) => s.id)).toEqual(['1']);
    expect(filterByTitle(list, '侧栏').map((s) => s.id)).toEqual(['2']);
    expect(filterByTitle(list, '新会话').map((s) => s.id)).toEqual(['3']);
    expect(filterByTitle(list, '  ')).toBe(list);
    expect(filterByTitle(list, 'zzz')).toEqual([]);
  });

  it('excludePinned 去掉已置顶的会话', () => {
    const list = [mk('1', 'a'), mk('2', 'b')];
    expect(excludePinned(list, [mk('2', 'b')]).map((s) => s.id)).toEqual(['1']);
    expect(excludePinned(list, [])).toBe(list);
  });

  it('groupByWorkspace：按工作空间列表顺序分组，空工作空间保留，列表外的目录另起一组', () => {
    const ws: Workspace[] = [{ path: 'F:\\a', name: 'a' }, { path: 'D:\\b', name: 'b' }];
    const x = { ...mk('x', 'X'), cwd: 'f:\\a\\' };
    const y = { ...mk('y', 'Y'), cwd: 'E:\\gone' };
    const z = { ...mk('z', 'Z'), cwd: 'F:\\a' };
    const groups = groupByWorkspace([x, y, z], ws);
    expect(groups.map((g) => [g.name, g.sessions.map((s) => s.id)])).toEqual([['a', ['x', 'z']], ['b', []], ['gone', ['y']]]);
  });

  it('collabGroup：所有带 peer 的会话归入一组（顺序不变），没有跨机会话返回 null', () => {
    const p1: SessionSummary = { ...mk('1', '任务一'), peer: { machine: 'macbook', sessionId: 's-1', title: '重构路由' } };
    const p2: SessionSummary = { ...mk('2', '任务二'), peer: { machine: 'linux-box', sessionId: 's-9', title: '' } };
    const local = mk('3', '本地会话');
    expect(collabGroup([p1, local, p2], 'C:\\collab')).toEqual({
      path: COLLAB_GROUP_KEY,
      name: '跨机协作',
      sessions: [p1, p2],
      virtual: true,
      title: 'C:\\collab',
    });
    expect(collabGroup([local], 'C:\\collab')).toBeNull();
  });
});
