import { describe, expect, it } from 'vitest';
import { countClicks, initialState, planBookmarks, type Node } from './plan';

const day = 86400000;
const now = 50 * day;
function folder(id: string, children: Node[], title = id): Node {
  return { id, title, children: children.map((n, index) => ({ ...n, index, parentId: id })) };
}
function link(id: string): Node {
  return { id, title: id, url: 'https://example.org/' + id, dateAdded: 0 };
}
export function fixture(count: number) {
  const links = Array.from({ length: count }, (_, i) => link('b' + i));
  const group = folder('g', [folder('u', [link('pending')], '未分类'), folder('c', [link('x')])]);
  const bar = folder('1', [...links, folder('custom', [link('hidden')]), group]);
  const tree = [folder('0', [bar, folder('2', [link('other')])])];
  const state = { ...initialState(), folderId: 'g' };
  const plan = (scores = {}) => planBookmarks(tree, scores, state, now);
  return { tree, state, plan };
}
describe('书签规划', () => {
  it('只统计近 30 天的书签访问', () => {
    const visits = ['auto_bookmark', 'link', 'auto_bookmark'].map((transition, i) =>
      ({ transition, visitTime: i === 2 ? 0 : now })) as chrome.history.VisitItem[];
    expect(countClicks(visits, now)).toBe(1);
  });
  it('保留十个，不碰自建目录，补分未分类，已分类不重分', () => {
    const { plan } = fixture(11);
    expect(plan().moves.map(m => m.id).sort()).toEqual(['b10', 'other', 'pending']);
    expect(plan().moves.every(m => m.to === 'category')).toBe(true);
  });
  it('固定不占名额，手动分类不再移动', () => {
    const { state, plan } = fixture(11);
    state.pinned.push('b10');
    state.manual.push('pending');
    expect(plan({ pending: 50 }).moves.map(m => m.id)).toEqual(['other']);
  });
  it('保护新书签与刚升上来的书签', () => {
    const { state, tree, plan } = fixture(12);
    tree[0].children![0].children![11].dateAdded = now - day;
    state.promotedAt.b10 = now - 6 * day;
    expect(plan().moves.slice(0, 2).map(m => m.id)).toEqual(['b8', 'b9']);
  });
  it('差两次且满七天才替换', () => {
    const { state, plan } = fixture(10);
    for (let i = 0; i < 10; i++) state.promotedAt['b' + i] = now;
    expect(plan({ x: 10 }).moves.some(m => m.to === 'bar')).toBe(false);
    state.promotedAt.b9 = now - 7 * day;
    expect(plan({ x: 1 }).moves.some(m => m.to === 'bar')).toBe(false);
    expect(plan({ x: 2 }).moves.filter(m => ['x','b9'].includes(m.id)).map(m => m.to))
      .toEqual(['bar', 'category']);
  });
  it('超过一半暂停，计划只有移动', () => {
    expect(fixture(20).plan().pause).toBe(false);
    const plan = fixture(30).plan();
    expect(plan.pause).toBe(true);
    expect(plan.demotions).toBe(20);
    expect(plan.moves.every(m => ['bar', 'category'].includes(m.to))).toBe(true);
  });
});
