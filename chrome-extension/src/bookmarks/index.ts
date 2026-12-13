import { BOOKMARK_CATEGORY_LIMIT } from '@cosyee/shared';
import type { Client } from '../lib/api';
import { countClicks, initialState, layout, planBookmarks, type Node, type Plan, type State } from './plan';

interface Log {
  before: State;
  created: string[];
  moves: { id: string; fromParentId: string; fromIndex: number; parentId: string }[];
}
interface Data {
  state: State;
  started?: boolean;
  preview?: Plan;
  snapshot?: string;
  last?: Plan;
  log?: Log;
}
const local = () => chrome.storage.local;
async function read(): Promise<Data> {
  return (await local().get('organizer')).organizer ?? { state: initialState() };
}
const write = (organizer: Data) => local().set({ organizer });
const signature = (tree: Node[]) => JSON.stringify(tree, ['id', 'parentId', 'index', 'title', 'url', 'children']);
const moving = new Set<string>();
const expected = new Map<string, string>();

export function selfMove(id: string, parentId: string) {
  if (!moving.has(id) || expected.get(id) !== parentId) return false;
  expected.delete(id);
  return moving.delete(id);
}

export async function userMoved(id: string, parentId: string) {
  const data = await read();
  const { bar, categories, all, other, folder } = layout(await chrome.bookmarks.getTree(), data.state);
  if (!all.find(n => n.id === id)?.url) return;
  const s = data.state;
  s.pinned = s.pinned.filter(x => x !== id);
  s.manual = s.manual.filter(x => x !== id);
  delete s.promotedAt[id];
  if (parentId === bar.id) s.pinned.push(id);
  else if (![other.id, folder?.id].includes(parentId)) {
    s.manual.push(id);
    const category = categories.find(c => c.id === parentId);
    if (category) s.categories[id] = category.title;
  }
  if (data.log) data.log.moves = data.log.moves.filter(m => m.id !== id);
  await write(data);
}

export async function backup(): Promise<Node[]> {
  const { backup } = await local().get('backup');
  if (!backup) throw new Error('请先生成预览');
  return backup;
}

export async function status() {
  const data = await read();
  const { all } = layout(await chrome.bookmarks.getTree(), data.state);
  const urls = new Map<string, string[]>();
  for (const n of all) if (n.url) {
    const ids = urls.get(n.url) ?? [];
    ids.push(n.id);
    urls.set(n.url, ids);
  }
  return {
    started: !!data.started, preview: data.preview, last: data.last, canUndo: !!data.log,
    duplicates: [...urls].filter(([, ids]) => ids.length > 1).map(([url, ids]) => ({ url, ids })),
  };
}

export async function preview(client?: Client, daily = false) {
  const data = await read();
  if (daily && (!data.started || data.preview)) return;
  const tree = await chrome.bookmarks.getTree();
  if (!data.started && !(await local().get('backup')).backup) await local().set({ backup: tree });
  const { candidates, categories, all, bar: layoutBar } = layout(tree, data.state);
  const now = Date.now();
  const clicks: Record<string, number> = {};
  for (const n of candidates) {
    clicks[n.id] = countClicks(await chrome.history.getVisits({ url: n.url! }), now);
    const parent = categories.find(c => c.id === n.parentId);
    if (parent && parent.title !== '未分类') data.state.categories[n.id] = parent.title;
  }
  const plan = planBookmarks(tree, clicks, data.state, now);
  const items = plan.moves.filter(m => m.to === 'category' && !m.category)
    .map(({ id, title, url }) => ({ id, title, url }));
  const names = new Set(categories.map(n => n.title));
  const choices = new Set([...names, ...all.filter(n => !n.url && n.parentId && n.parentId !== '0')
    .map(n => n.title)]);
  const labels = client && items.length ? await client.classify({ items, categories: [...choices] })
    .then(r => r.categoryById).catch(() => ({} as Record<string, string>)) : {};
  // 若有分类失败，先给待补分目录留一个名额。
  if (items.some(item => !labels[item.id]?.trim()) && names.size < BOOKMARK_CATEGORY_LIMIT)
    names.add('未分类');
  plan.moves = plan.moves.filter(m => {
    if (m.to === 'bar') return true;
    let name = m.category || labels[m.id]?.trim() || '未分类';
    if (!names.has(name) && names.size >= BOOKMARK_CATEGORY_LIMIT) {
      // 分类已满且没有待补分目录，保留原位置，避免创建第 13 个目录。
      if (!names.has('未分类')) {
        if (m.fromParentId === layoutBar.id) plan.demotions--;
        return false;
      }
      name = '未分类';
    }
    names.add(name);
    m.category = name;
    return !categories.some(c => c.id === m.fromParentId && c.title === name);
  });
  plan.pause = plan.demotions > (layoutBar.children ?? []).filter(n => n.url).length / 2;
  data.preview = plan;
  data.snapshot = signature(tree);
  await write(data);
  if (daily && !plan.pause) await confirm();
  else if (plan.pause) await chrome.action.setBadgeText({ text: '!' });
  return plan;
}

async function move(id: string, parentId: string, index?: number) {
  moving.add(id);
  expected.set(id, parentId);
  try {
    await chrome.bookmarks.move(id, { parentId, index });
  } catch (error) {
    moving.delete(id);
    expected.delete(id);
    throw error;
  }
}

export async function confirm() {
  const data = await read();
  const tree = await chrome.bookmarks.getTree();
  const plan = data.preview;
  if (!plan || signature(tree) !== data.snapshot) throw new Error('请重新生成预览');
  const { bar, folder, categories } = layout(tree, data.state);
  const log: Log = { before: structuredClone(data.state), created: [], moves: [] };
  delete data.preview;
  delete data.snapshot;
  if (plan.moves.length || !folder || bar.children?.at(-1)?.id !== folder.id) data.log = log;
  data.last = { ...plan, moves: [] };
  async function create(parentId: string, title: string) {
    const node = await chrome.bookmarks.create({ parentId, title });
    log.created.push(node.id);
    return node;
  }
  async function relocate(id: string, parentId: string, index?: number) {
    const [from] = await chrome.bookmarks.get(id);
    await move(id, parentId, index);
    log.moves.push({ id, fromParentId: from.parentId!, fromIndex: from.index!, parentId });
  }
  const root = folder ?? await create(bar.id, '整理');
  data.state.folderId = root.id;
  if (folder && (folder.parentId !== bar.id || bar.children?.at(-1)?.id !== folder.id))
    await relocate(root.id, bar.id);
  await write(data);
  for (const m of plan.moves) {
    const [node] = await chrome.bookmarks.get(m.id);
    if (node.parentId !== m.fromParentId || node.url !== m.url) throw new Error('书签已变化，请重新预览');
    if (m.to === 'bar') {
      const [anchor] = await chrome.bookmarks.get(root.id);
      await relocate(m.id, bar.id, anchor.index);
      data.state.promotedAt[m.id] = Date.now();
    } else {
      const title = m.category!;
      let dest = categories.find(n => n.title === title);
      if (!dest) {
        dest = await create(root.id, title);
        categories.push(dest);
        await write(data);
      }
      await relocate(m.id, dest.id);
      delete data.state.promotedAt[m.id];
      if (title !== '未分类') data.state.categories[m.id] = title;
    }
    data.last.moves.push(m);
    await write(data);
  }
  data.started = true;
  await write(data);
  await chrome.action.setBadgeText({ text: String(plan.moves.length) });
  return plan;
}

export async function undo() {
  const data = await read();
  const log = data.log;
  if (!log) throw new Error('没有可撤销的整理');
  for (const m of [...log.moves].reverse()) {
    const [n] = await chrome.bookmarks.get(m.id).catch(() => []);
    if (n?.parentId === m.parentId) await move(m.id, m.fromParentId, m.fromIndex);
  }
  for (const id of [...log.created].reverse()) {
    const [node] = await chrome.bookmarks.get(id).catch(() => []);
    if (node && !node.url && !(await chrome.bookmarks.getChildren(id)).length)
      await chrome.bookmarks.remove(id);
  }
  const state = { ...log.before, pinned: data.state.pinned, manual: data.state.manual };
  if (!state.folderId && data.state.folderId &&
      (await chrome.bookmarks.get(data.state.folderId).catch(() => [])).length)
    state.folderId = data.state.folderId;
  await write({ state, started: data.started });
  await chrome.action.setBadgeText({ text: '' });
}
