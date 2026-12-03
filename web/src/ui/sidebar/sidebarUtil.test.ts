import { describe, expect, it } from 'vitest';
import type { SessionSummary, Workspace } from '@cosyee/shared';
import { displayTitle, excludePinned, filterByTitle, groupByPeer, groupByWorkspace, samePath, workspaceName } from './sidebarUtil';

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

  it('groupByPeer：按 machine + sessionId 聚合为虚拟组，标题取最近更新会话的 peer.title，空标题只显示机器名', () => {
    const p1Old: SessionSummary = {
      ...mk('1', '任务一'),
      lastActiveAt: 100,
      peer: { machine: 'macbook', sessionId: 's-1', title: '旧标题' },
    };
    const p1New: SessionSummary = {
      ...mk('2', '任务二'),
      lastActiveAt: 300,
      peer: { machine: 'macbook', sessionId: 's-1', title: '重构路由' },
    };
    const p2NoTitle: SessionSummary = {
      ...mk('3', '任务三'),
      lastActiveAt: 200,
      peer: { machine: 'macbook', sessionId: 's-2', title: '' },
    };
    const p3OtherMachine: SessionSummary = {
      ...mk('4', '任务四'),
      lastActiveAt: 250,
      peer: { machine: 'linux-box', sessionId: 's-1', title: '跑回归' },
    };
    const local = mk('5', '本地会话');

    const groups = groupByPeer([local, p1Old, p2NoTitle, p1New, p3OtherMachine]);
    expect(groups).toEqual([
      {
        path: 'peer:macbook|s-1',
        name: '⇄ macbook · 重构路由',
        sessions: [p1Old, p1New],
        virtual: true,
      },
      {
        path: 'peer:macbook|s-2',
        name: '⇄ macbook',
        sessions: [p2NoTitle],
        virtual: true,
      },
      {
        path: 'peer:linux-box|s-1',
        name: '⇄ linux-box · 跑回归',
        sessions: [p3OtherMachine],
        virtual: true,
      },
    ]);
  });
});
