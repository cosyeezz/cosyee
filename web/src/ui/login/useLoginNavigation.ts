import { useLayoutEffect, useRef, useState } from 'react';
import type { BrowserProfileStatus, KeepLoginItem } from '@cosyee/shared';
import type { HubTabContext } from '../vault/hub/VaultHub';
import { OTHER_GROUP, type Filter } from './loginFormat';
import type { useLoginData } from './useLoginData';

export type LoginData = ReturnType<typeof useLoginData>;
export type LoginNavigation = ReturnType<typeof useLoginNavigation>;
type View = 'sites' | 'profiles';
export const profileGroups = ['工作', '个人', '其他'] as const;
type Group = typeof profileGroups[number];
const key = 'cz-login-profile-categories';

function readGroups(): Map<string, Group> {
  try {
    const entries = JSON.parse(localStorage.getItem(key) ?? '[]');
    return new Map(entries.filter(([id, group]: [string, Group]) => typeof id === 'string' && profileGroups.includes(group)));
  } catch { return new Map(); }
}

function defaultGroup(name: string): Group {
  if (/工作|办公|团队|公司|work|office/i.test(name)) return '工作';
  if (/个人|私人|家庭|学习|personal|home|study/i.test(name)) return '个人';
  return '其他';
}

interface Page {
  view: View;
  profileId?: string;
  profileQuery: string;
  groupFilter: string;
  closed: string[];
  expanded: string[];
  highlight?: string;
}

interface Frame {
  page: Page;
  query: string;
  filter: Filter;
  selected?: string;
  listTop: number;
  detailTop: number;
  label: string;
}

const initial: Page = { view: 'sites', profileQuery: '', groupFilter: '', closed: [], expanded: [] };
const toggle = (list: string[], id: string) => list.includes(id) ? list.filter(k => k !== id) : [...list, id];

export function useLoginNavigation(data: LoginData, ctx: HubTabContext) {
  const [page, setPage] = useState<Page>(initial);
  const [stack, setStack] = useState<Frame[]>([]);
  const [groups, setGroups] = useState(readGroups);
  const list = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  const scroll = useRef({ sites: 0, profiles: 0 });
  const restore = useRef<{ listTop?: number; detailTop?: number; reveal?: boolean }>({});
  const profiles = page.view === 'profiles';
  const groupOf = (p: BrowserProfileStatus) => groups.get(p.id) ?? defaultGroup(p.name);
  const assigned = new Map<string, KeepLoginItem[]>();
  for (const item of data.items ?? []) {
    if (!item.profile) continue;
    const accounts = assigned.get(item.profile) ?? [];
    accounts.push(item);
    assigned.set(item.profile, accounts);
  }
  const query = page.profileQuery.trim().toLowerCase();
  const visible = (data.profilesLoaded ? data.browserProfiles : []).filter(p =>
    (!page.groupFilter || groupOf(p) === page.groupFilter) &&
    (!query || p.name.toLowerCase().includes(query) || assigned.get(p.id)?.some(i =>
      [i.siteId, i.name, i.account].some(v => v?.toLowerCase().includes(query)))));
  const profile = visible.find(p => p.id === page.profileId) ??
    profileGroups.map(group => visible.find(p => groupOf(p) === group)).find(Boolean);
  const accounts = profile ? assigned.get(profile.id) ?? [] : [];

  const clearSource = (next: Partial<Page>) => {
    setStack([]);
    setPage(prev => ({ ...prev, highlight: undefined, ...next }));
  };
  const selectProfile = (p: BrowserProfileStatus, created = false) => {
    const group = groupOf(p);
    clearSource({ profileId: p.id, ...(created ? { profileQuery: '', groupFilter: '' } : {}),
      closed: page.closed.filter(k => k !== 'profile:' + group) });
    restore.current = { reveal: true, detailTop: 0 };
    ctx.closeDrawer();
  };
  const selectSite = (id: string) => {
    data.setSelId(id);
    clearSource({ expanded: [] });
    restore.current = { detailTop: 0 };
    ctx.closeDrawer();
  };
  const switchView = (view: View) => {
    if (view === page.view) return;
    clearSource({ view, expanded: [] });
    restore.current = { listTop: scroll.current[view], detailTop: 0 };
  };
  const revealSite = (item: KeepLoginItem) => {
    const bucket = data.siteGroups.find(g => g.sites.includes(item.siteId))?.id ?? OTHER_GROUP;
    return page.closed.filter(k => k !== 'bucket:' + bucket && k !== 'site:' + item.siteId);
  };

  // 两端都按记录 id 互跳。快照只保存页面状态，返回时仍从最新列表解析记录。
  const jump = (item: KeepLoginItem) => {
    const owner = data.browserProfiles.find(p => p.id === item.profile);
    if (!profiles && !owner) return;
    setStack(s => [...s, {
      page: { ...page, profileId: profile?.id }, query: data.query, filter: data.filter, selected: data.selected?.id,
      listTop: scroll.current[page.view], detailTop: detail.current?.scrollTop ?? 0,
      label: profiles ? profile?.name ?? '浏览器身份' : item.account,
    }]);
    const next = { ...page, highlight: item.id, expanded: [] };
    if (profiles) {
      data.setQuery('');
      data.setFilter('all');
      data.setSelId(item.id);
      setPage({ ...next, view: 'sites', closed: revealSite(item) });
    } else if (owner) {
      setPage({ ...next, view: 'profiles', profileId: owner.id, profileQuery: '', groupFilter: '',
        closed: page.closed.filter(k => k !== 'profile:' + groupOf(owner)) });
    }
    restore.current = { reveal: true, detailTop: 0 };
    ctx.closeDrawer();
  };
  const back = () => {
    const last = stack.at(-1);
    if (!last) return false;
    data.setQuery(last.query);
    data.setFilter(last.filter);
    data.setSelId(last.selected);
    setPage(last.page);
    setStack(s => s.slice(0, -1));
    restore.current = { listTop: last.listTop, detailTop: last.detailTop };
    return true;
  };

  const revision = useRef(data.revision);
  useLayoutEffect(() => {
    if (revision.current === data.revision) return;
    revision.current = data.revision;
    if (!data.selected) return;
    // 外部深链与新增记录从头定位，不继承上一次的返回入口。
    clearSource({ view: 'sites', expanded: [], closed: revealSite(data.selected) });
    restore.current = { reveal: true, detailTop: 0 };
  }, [data.revision]);
  useLayoutEffect(() => {
    const pending = restore.current;
    if (pending.detailTop != null && detail.current) {
      detail.current.scrollTop = pending.detailTop;
      if (pending.reveal) detail.current.querySelector('[data-origin]')?.scrollIntoView?.({ block: 'nearest' });
      delete pending.detailTop;
    }
    if (ctx.listShown && list.current) {
      if (pending.reveal) list.current.querySelector('[aria-current=true]')?.scrollIntoView?.({ block: 'nearest' });
      else list.current.scrollTop = pending.listTop ?? scroll.current[page.view];
      scroll.current[page.view] = list.current.scrollTop;
      restore.current = {};
    }
  }, [page, data.selected?.id, profile?.id, ctx.listShown]);

  const moveProfile = (p: BrowserProfileStatus, group: Group) => {
    const next = new Map(groups).set(p.id, group);
    setGroups(next);
    // 本机显示偏好仅含身份 ID 和固定分类。没有用户名、站点或登录数据。
    try { localStorage.setItem(key, JSON.stringify([...next])); } catch { /* 本次窗口仍可用 */ }
    setPage(prev => ({ ...prev, profileId: p.id, groupFilter: '', closed: prev.closed.filter(k => k !== 'profile:' + group) }));
    restore.current = { reveal: true };
  };

  const source = page.highlight && (profiles ? accounts.some(i => i.id === page.highlight) : data.selected?.id === page.highlight)
    ? stack.at(-1)?.label : undefined;
  return {
    page, profiles, profile, visible, assigned, accounts, groupOf, moveProfile, source,
    list, detail, switchView, jump, back, clearSource, selectSite, selectProfile,
    onListScroll: () => { if (ctx.listShown && list.current) scroll.current[page.view] = list.current.scrollTop; },
    toggleGroup: (id: string) => setPage(prev => ({ ...prev, closed: toggle(prev.closed, id) })),
    toggleDetail: (id: string) => setPage(prev => ({ ...prev, expanded: toggle(prev.expanded, id) })),
  };
}
