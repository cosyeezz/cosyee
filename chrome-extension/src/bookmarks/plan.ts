import { BOOKMARK_BAR_KEEP, BOOKMARK_PROTECTION_DAYS, BOOKMARK_PROMOTION_CLICK_GAP,
  TABS_HISTORY_DAYS } from '@cosyee/shared';

export type Node = chrome.bookmarks.BookmarkTreeNode;
export interface State {
  folderId?: string;
  pinned: string[];
  manual: string[];
  promotedAt: Record<string, number>;
  categories: Record<string, string>;
}
export function initialState(): State {
  return { pinned: [], manual: [], promotedAt: {}, categories: {} };
}
export interface Move {
  id: string;
  title: string;
  url: string;
  fromParentId: string;
  to: 'bar' | 'category';
  category?: string;
}
export interface Plan {
  moves: Move[];
  pause: boolean;
  demotions: number;
}

const day = 86400000;
export function countClicks(visits: chrome.history.VisitItem[], now: number) {
  return visits.filter(v => v.transition === 'auto_bookmark' && v.visitTime != null &&
    v.visitTime >= now - TABS_HISTORY_DAYS * day && v.visitTime <= now).length;
}
export function flatten(tree: Node[]): Node[] {
  return tree.flatMap(n => [n, ...flatten(n.children ?? [])]);
}
export function layout(tree: Node[], state: State) {
  const all = flatten(tree);
  const roots = tree[0].children ?? [];
  const root = (type: string, id: string) => roots.find(n =>
    (n as Node & { folderType?: string }).folderType === type) ?? roots.find(n => n.id === id);
  const bar = root('bookmarks-bar', '1');
  const other = root('other', '2');
  if (!bar || !other) throw new Error('找不到书签栏或其他书签');
  const folder = all.find(n => n.id === state.folderId && !n.url);
  const categories = (folder?.children ?? []).filter(n => !n.url);
  const loose = (n?: Node) => (n?.children ?? []).filter(b => b.url && !b.unmodifiable);
  const candidates = [...loose(bar), ...loose(other), ...loose(folder), ...categories.flatMap(loose)]
    .filter(b => !state.manual.includes(b.id) && !state.pinned.includes(b.id));
  return { all, bar, other, folder, categories, candidates };
}

export function planBookmarks(tree: Node[], clicks: Record<string, number>, state: State, now: number): Plan {
  const { bar, other, folder, categories, candidates } = layout(tree, state);
  const score = (n: Node) => clicks[n.id] ?? 0;
  const ranked = candidates.sort((a, b) => score(b) - score(a));
  const onBar = (n: Node) => n.parentId === bar.id;
  const recent = (time?: number) => time != null && now - time < BOOKMARK_PROTECTION_DAYS * day;
  const protectedBar = (n: Node) => recent(n.dateAdded) || recent(state.promotedAt[n.id]);
  const current = ranked.filter(onBar);
  const keep = new Set(current.filter(protectedBar));
  for (const n of current) if (keep.size < BOOKMARK_BAR_KEEP) keep.add(n);
  for (const n of ranked.filter(n => !onBar(n))) {
    if (keep.size < BOOKMARK_BAR_KEEP) keep.add(n);
    else if (keep.size === BOOKMARK_BAR_KEEP) {
      const last = current.filter(b => keep.has(b) && !protectedBar(b)).at(-1);
      if (!last || score(n) < score(last) + BOOKMARK_PROMOTION_CLICK_GAP) break;
      keep.delete(last);
      keep.add(n);
    }
  }

  const moves: Move[] = [];
  let demotions = 0;
  for (const n of ranked) {
    const item = { id: n.id, title: n.title, url: n.url!, fromParentId: n.parentId! };
    if (keep.has(n)) {
      if (!onBar(n)) moves.push({ ...item, to: 'bar' });
    } else if (onBar(n) || n.parentId === other.id || n.parentId === folder?.id ||
      categories.some(c => c.id === n.parentId && c.title === '未分类')) {
      if (onBar(n)) demotions++;
      moves.push({ ...item, to: 'category', category: state.categories[n.id] });
    }
  }
  const total = bar.children?.filter(n => n.url).length ?? 0;
  return { moves, demotions, pause: demotions > total / 2 };
}