import type { KeepLoginGroup, KeepLoginItem } from '@cosyee/shared';
import type { StatusDotTone } from '../kit';
import { serviceTitle } from '../icons/serviceNames';

export const filters = { all: '全部', ok: '已登录', bad: '需处理', pending: '待确认', unbound: '未绑定', paused: '暂停', cooling: '冷却' };
export type Filter = keyof typeof filters;
export const labels = { in: '已登录', out: '未登录', mismatch: '账号不符', unknown: '未确认', error: '检查失败' };

export function loginStatus(item: KeepLoginItem, now: number) {
  const key = item.status;
  const tone: StatusDotTone = key === 'in' ? 'ok' : key === 'unknown' ? 'muted' : key === 'error' ? 'warn' : 'danger';
  return { key, tone, label: (labels[key] ?? '未确认') + (key === 'in' && item.manual ? ' · 手动确认' : '') };
}

export function filterLogins(items: KeepLoginItem[], now: number, query: string, filter: Filter, label = (id: string) => id) {
  const counts = { all: 0, bad: 0, pending: 0, ok: 0, unbound: 0, paused: 0, cooling: 0 };
  const q = query.trim().toLowerCase();
  const matches = [...new Map(items.map(i => [i.id, i])).values()].filter(i => {
    if (q && ![i.siteId, i.name, serviceTitle(i.siteId), i.account, i.profile, i.profile && label(i.profile)].some(v => v?.toLowerCase().includes(q))) return false;
    const group = i.conflict ? 'bad' : !i.logicalId ? 'unbound' : !i.profile ? 'bad' :
      i.status === 'in' ? 'ok' : i.status === 'out' || i.status === 'mismatch' ? 'bad' : 'pending';
    const cooling = (i.cooldownUntil ?? 0) > now;
    counts.all++;
    counts[group]++;
    if (i.paused) counts.paused++;
    if (cooling) counts.cooling++;
    return filter === 'all' || group === filter || (filter === 'paused' && i.paused) || (filter === 'cooling' && cooling);
  });
  return { counts, matches };
}

export const siteKey = (item: KeepLoginItem) => item.siteId;
export const groupKey = siteKey;
export interface Group { key: string; lead: KeepLoginItem; items: KeepLoginItem[] }
export function mergeGroups(items: KeepLoginItem[]) {
  const bySite = new Map<string, Group>();
  for (const item of items) {
    const key = siteKey(item);
    const group = bySite.get(key);
    if (group) group.items.push(item);
    else bySite.set(key, { key, lead: item, items: [item] });
  }
  return { accounts: [...bySite.values()] };
}

export const OTHER_GROUP = '__other__';

export function bucketRows(rows: { accounts: Group[] }, groups: KeepLoginGroup[]) {
  const buckets: Array<{ id: string; name: string; rows: Group[]; virtual?: true }> =
    groups.map(({ id, name }) => ({ id, name, rows: [] }));
  const targets = new Map<string, Group[]>();
  groups.forEach(({ sites }, index) => {
    for (const key of sites) if (!targets.has(key)) targets.set(key, buckets[index]!.rows);
  });
  const other: Group[] = [];
  for (const row of rows.accounts) {
    (targets.get(siteKey(row.lead)) ?? other).push(row);
  }
  if (other.length) buckets.push({ id: OTHER_GROUP, name: '其他', rows: other, virtual: true });
  return buckets;
}

export function moveSite(groups: KeepLoginGroup[], key: string, groupId: string): KeepLoginGroup[] {
  return groups.map(group => {
    const sites = group.sites.filter(site => site !== key);
    if (groupId !== OTHER_GROUP && group.id === groupId) sites.push(key);
    return { ...group, sites };
  });
}
