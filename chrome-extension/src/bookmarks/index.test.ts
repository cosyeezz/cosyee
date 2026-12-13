import { afterEach, expect, it, vi } from 'vitest';
import { backup, confirm, preview, selfMove, status, undo, userMoved } from './index';
import { flatten, type Node } from './plan';

afterEach(() => vi.unstubAllGlobals());
function setup(count: number) {
  const children: Node[] = Array.from({ length: count }, (_, i) => ({
    id: 'b' + i, title: 'b' + i, url: 'https://example.org/' + i, parentId: '1', index: i,
  }));
  const tree: Node[] = [{ id: '0', title: '', children: [
    { id: '1', title: 'bar', children }, { id: '2', title: 'other', children: [] },
  ] }];
  const store: Record<string, unknown> = {};
  const get = (id: string) => flatten(tree).find(n => n.id === id)!;
  function update(parentId: string) {
    get(parentId).children!.forEach((n, index) => Object.assign(n, { index, parentId }));
  }
  function detach(n: Node) {
    get(n.parentId!).children!.splice(n.index!, 1);
    update(n.parentId!);
  }
  let serial = 0;
  vi.stubGlobal('chrome', {
    history: { getVisits: async () => [] },
    action: { setBadgeText: vi.fn() },
    storage: { local: {
      get: async () => structuredClone(store),
      set: async (data: object) => Object.assign(store, structuredClone(data)),
    } },
    bookmarks: {
      getTree: async () => structuredClone(tree),
      get: async (id: string) => get(id) ? [structuredClone(get(id))] : [],
      getChildren: async (id: string) => get(id).children,
      create: async ({ parentId, title }: Node) => {
        const node: Node = { id: 'folder' + serial++, title, children: [] };
        get(parentId!).children!.push(node);
        update(parentId!);
        return structuredClone(node);
      },
      move: async (id: string, { parentId, index }: Required<Node>) => {
        const n = get(id);
        detach(n);
        const dest = get(parentId).children!;
        dest.splice(index ?? dest.length, 0, n);
        update(parentId);
        expect(selfMove(id, parentId)).toBe(true);
      },
      remove: async (id: string) => {
        const node = get(id);
        expect(node.url).toBeUndefined();
        expect(node.children).toEqual([]);
        detach(node);
      },
    },
  });
  return { tree, children };
}

it('首次备份预览不移动，确认后仍有 30 个书签，撤销恢复顺序及目录', async () => {
  const { tree, children } = setup(30);
  const before = structuredClone(tree);
  expect((await preview())?.pause).toBe(true);
  expect(await backup()).toEqual(before);
  expect(tree).toEqual(before);
  await confirm();
  expect(children.at(-1)?.title).toBe('整理');
  expect(children).toHaveLength(11);
  expect(flatten(tree).filter(n => n.url)).toHaveLength(30);
  expect((await status()).last?.moves).toHaveLength(20);
  await undo();
  expect(tree).toEqual(before);
  expect((await status()).canUndo).toBe(false);
});

it('预览失效不执行；用户手动固定不占十个名额', async () => {
  const { children } = setup(12);
  await preview();
  children[0].title = 'changed';
  await expect(confirm()).rejects.toThrow('重新生成预览');
  await userMoved('b11', '1');
  expect((await preview())?.moves.map(m => m.id)).toEqual(['b10']);
});

it('每日整理遇到大量降级时等待确认', async () => {
  const { children } = setup(10);
  await preview();
  await confirm();
  for (let i = 10; i < 30; i++) children.push({ id: 'b' + i, title: 'b', parentId: '1', url: 'https://example.org' });
  await preview(undefined, true);
  expect((await status()).preview?.pause).toBe(true);
  expect(children).toHaveLength(31);
});