import { describe, expect, it } from 'vitest';
import type { KeepLoginItem } from '@cosyee/shared';
import { bucketRows, filterLogins, loginStatus, mergeGroups, moveSite, OTHER_GROUP } from './loginFormat';

const items = Array.from({ length: 6 }, (_, index): KeepLoginItem => ({
  id: String(index), vaultItemId: 'one', rowId: String(index), profile: index ? 'p' + index : 'default',
  logicalId: 'l' + index, siteId: 'google.com', name: 'Google', url: 'https://accounts.google.com',
  account: 'user' + index, paused: false, status: index ? 'out' : 'in', reason: 'reason',
  revision: '1', conflict: false, ruleSource: 'builtin', ruleVersion: '1',
}));

describe('按账号展示登录态', () => {
  it('同站六行独立计数，重排不改变归属', () => {
    const rows = mergeGroups([...items].reverse());
    expect(rows.accounts[0]?.items.map(i => i.id)).toEqual(['5','4','3','2','1','0']);
    expect(filterLogins([...items, ...items], 1, '', 'ok').matches).toEqual([items[0]]);
    expect(filterLogins(items, 1, '工作', 'bad', p => p === 'p3' ? '工作' : p).counts.all).toBe(1);
    expect(filterLogins(items, 1, 'user4', 'ok').matches).toEqual([]);
  });
  it('掉线不受其他身份和冷却影响，暂停不重复计数', () => {
    const rows = [items[0]!, { ...items[1]!, paused: true, cooldownUntil: 3 }, { ...items[2]!, profile: '', logicalId: '' },
      { ...items[3]!, status: 'error' as const }, { ...items[4]!, conflict: true }];
    expect(loginStatus(rows[1]!, 1).label).toBe('未登录');
    expect(filterLogins(rows, 1, '', 'all').counts).toEqual({ all: 5, ok: 1, pending: 1, bad: 2, unbound: 1, cooling: 1, paused: 1 });
    expect(filterLogins(rows, 4, '', 'cooling').matches).toEqual([]);
  });
  it('移动站点保留所有账号', () => {
    const groups = moveSite([{ id: 'g', name: '日常', sites: [] }], 'google.com', 'g');
    expect(bucketRows(mergeGroups(items), groups)[0]?.rows[0]?.items).toHaveLength(6);
    expect(moveSite(groups, 'google.com', OTHER_GROUP)[0]?.sites).toEqual([]);
  });
});
