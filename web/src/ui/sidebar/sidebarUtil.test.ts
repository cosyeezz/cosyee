import { describe, expect, it } from 'vitest';
import type { SessionSummary, Workspace } from '@cosyee/shared';
import { COLLAB_GROUP_KEY, EVOLVE_GROUP_KEY, evolveGroup, displayTitle, excludePinned, filterByTitle, collabGroup, groupByWorkspace, isCollabSession, nestAcross, nestOrigins, samePath, workspaceName, type SubGroup } from './sidebarUtil';

const mk = (id: string, title: string): SessionSummary => ({ phase: 'idle', id, cwd: 'F:\\a', title, lastActiveAt: 0, dot: null, pinned: null });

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

  it('collabGroup / isCollabSession：收纳带 peer 或 cwd 在协作目录的会话（顺序不变），没有也返回空组', () => {
    const p1: SessionSummary = { ...mk('1', '任务一'), peer: { machine: 'macbook', sessionId: 's-1', title: '重构路由' } };
    const p2: SessionSummary = { ...mk('2', '任务二'), peer: { machine: 'linux-box', sessionId: 's-9', title: '' } };
    const inCollab: SessionSummary = { ...mk('4', '协作目录会话'), cwd: 'c:\\collab\\', createdBy: 'macbook' };
    const local = mk('3', '本地会话');
    expect(isCollabSession(p1, 'C:\\collab')).toBe(true);
    expect(isCollabSession(inCollab, 'C:\\collab')).toBe(true);
    expect(isCollabSession(local, 'C:\\collab')).toBe(false);
    expect(collabGroup([p1, local, inCollab, p2], 'C:\\collab')).toEqual({
      path: COLLAB_GROUP_KEY,
      name: '跨机协作',
      sessions: [p1, inCollab, p2],
      virtual: true,
      title: 'C:\\collab',
    });
    expect(collabGroup([local], 'C:\\collab').sessions).toEqual([]);
  });

  it('evolveGroup：阶段会话逐层分组（大类 > skill 名 > 阶段），每层按最近活动排，没有阶段会话时返回不带子组的空组', () => {
    const st = (id: string, title: string, target: string, stage: 'struct' | 'effect', at: number): SessionSummary => ({
      ...mk(id, title), hidden: true, lastActiveAt: at, skillOpt: { target, stage },
    });
    const a1 = st('a1', '/cosyee:evolve skill x', 'skill:cosyee:browser', 'struct', 10);
    const b1 = st('b1', '用例讨论', 'skill:user:foo', 'effect', 30);
    const a2 = st('a2', '', 'skill:cosyee:browser', 'effect', 20);
    const a3 = st('a3', '再跑一次', 'skill:cosyee:browser', 'struct', 40);
    const g = evolveGroup([a1, mk('x', '普通'), b1, a2, a3]);
    expect(g.path).toBe(EVOLVE_GROUP_KEY);
    expect(g.virtual).toBe(true);
    const shape = (subs: SubGroup[] | undefined): unknown =>
      subs?.map((x) => [x.name, x.subs ? shape(x.subs) : x.sessions.map((y) => y.id)]);
    expect(shape(g.subs)).toEqual([
      ['Skill', [
        ['browser', [['结构检查', ['a3', 'a1']], ['效果评估', ['a2']]]],
        ['foo', [['效果评估', ['b1']]]],
      ]],
    ]);
    expect(g.subs![0].sessions.map((x) => x.id)).toEqual(['a3', 'a1', 'a2', 'b1']);
    expect(g.sessions.map((x) => x.id)).toEqual(['a3', 'a1', 'a2', 'b1']);
    // 斜杠命令标题换成阶段名，其余标题不动
    expect(g.sessions.map((x) => x.title)).toEqual(['再跑一次', '结构检查', '效果评估', '用例讨论']);
    expect(evolveGroup([a1, b1], '结构').sessions.map((x) => x.id)).toEqual(['a1']);
    const empty = evolveGroup([mk('x', '普通')]);
    expect(empty.sessions).toEqual([]);
    expect(empty.subs).toEqual([]);
  });

  describe('nestOrigins', () => {
    const from = (s: SessionSummary, o: string, kind: NonNullable<SessionSummary['origin']>['kind'] = 'handoff'): SessionSummary => ({ ...s, origin: { sessionId: o, kind } });
    const shape = (list: SessionSummary[]) => nestOrigins(list).map((n) => [n.session.id, n.origins.map((o) => o.id)]);

    it('原会话收到接续会话下面，沿来源一路往前收，顺序沿用传入顺序', () => {
      const c = from(mk('c', '执行'), 'b', 'plan');
      const b = from(mk('b', '交接后'), 'a');
      expect(shape([mk('x', '无关'), c, mk('a', '最早'), b])).toEqual([['x', []], ['c', ['b', 'a']]]);
    });

    it('原会话比接续会话排得靠前（后来又活跃过）也一样收起', () => {
      expect(shape([mk('a', '原'), from(mk('b', '新'), 'a')])).toEqual([['b', ['a']]]);
    });

    it('只认 planFrom 的旧数据也能归并', () => {
      const b: SessionSummary = { ...mk('b', '执行'), planFrom: { sessionId: 'a' } };
      expect(shape([b, mk('a', '计划')])).toEqual([['b', ['a']]]);
    });

    it('原会话不在列表里（置顶 / 删除 / 别的组）时照常单独显示', () => {
      expect(shape([from(mk('b', '新'), 'gone'), mk('x', 'x')])).toEqual([['b', []], ['x', []]]);
    });

    it('同一个原会话挂到每个接续会话下，各自继续往前收', () => {
      const list = [from(mk('b1', '一'), 'a', 'send'), from(mk('b2', '二'), 'a', 'plan'),
        from(mk('a', '原'), 'earliest'), mk('earliest', '最早')];
      expect(shape(list)).toEqual([['b1', ['a', 'earliest']], ['b2', ['a', 'earliest']]]);
    });

    it('橙点会话执行中时截断 send 来源链，空闲后恢复，plan 和 handoff 照收', () => {
      const a = { ...mk('a', '原'), dot: 'attention' as const, running: true };
      const b = from(mk('b', '新'), 'a', 'send');
      expect(shape([b, a])).toEqual([['b', []], ['a', []]]);
      expect(shape([b, { ...a, running: false }])).toEqual([['b', ['a']]]);
      for (const kind of ['plan', 'handoff'] as const) {
        expect(shape([from(b, 'a', kind), a])).toEqual([['b', ['a']]]);
      }
    });

    it('来源成环时照常单独显示，不丢会话', () => {
      const list = [from(mk('a', 'A'), 'b'), from(mk('b', 'B'), 'a')];
      expect(shape(list)).toEqual([['a', []], ['b', []]]);
      expect(shape([...list, from(mk('c', 'C'), 'a'), from(mk('d', 'D'), 'c')]))
        .toEqual([['a', []], ['b', []], ['d', ['c']]]);
    });
  });
});

describe('nestAcross', () => {
  const ss = (id: string, origin?: string): SessionSummary =>
    ({ id, cwd: 'F:\\x', title: id, lastActiveAt: 0, dot: null, pinned: null, ...(origin ? { origin: { sessionId: origin, kind: 'handoff' as const } } : {}) }) as SessionSummary;
  it('原会话在别的列表里也收到接续会话下面，链沿来源跨列表往前收', () => {
    const [pinned, g1, g2] = nestAcross([[ss('c', 'b')], [ss('b', 'a'), ss('x')], [ss('a')]]);
    expect(pinned.map((n) => [n.session.id, n.origins.map((o) => o.id)])).toEqual([['c', ['b', 'a']]]);
    expect(g1.map((n) => n.session.id)).toEqual(['x']);
    expect(g2).toEqual([]);
  });
  it('没有来源时原样返回', () => {
    const r = nestAcross([[ss('a')], [ss('b')]]);
    expect(r.map((l) => l.map((n) => n.session.id))).toEqual([['a'], ['b']]);
  });
});
