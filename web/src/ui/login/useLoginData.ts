import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeepLoginGroup, KeepLoginItem } from '@cosyee/shared';
import { useBrowserProfiles } from '../browser/useBrowserProfiles';
import type { HubTabContext } from '../vault/hub/VaultHub';
import { errText, type LoginClient } from './loginClient';
import { filterLogins, groupKey, mergeGroups, type Filter } from './loginFormat';

type Context = Pick<HubTabContext, 'target' | 'consumeTarget'> & {
  gate: Pick<HubTabContext['gate'], 'locked' | 'generation'>;
};
type RefreshWrite = { pending?: boolean; error?: string };

export function useLoginData(client: LoginClient, { gate: { locked, generation }, target, consumeTarget }: Context) {
  const [items, setItems] = useState<KeepLoginItem[] | null>(null);
  const [err, setErr] = useState('');
  const [stamp, setStamp] = useState(0);
  const [siteGroups, setSiteGroups] = useState<KeepLoginGroup[]>([]);
  const groupWrite = useRef({ pending: false });
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [selId, setSelId] = useState<string>();
  const [revision, resetFilters] = useState(0);
  const [now, setNow] = useState(Date.now);
  const active = useRef(false);
  const request = useRef(0);
  const writing = useRef(new Set<string>());
  const [refreshWrites, setRefreshWrites] = useState(new Map<string, RefreshWrite>());
  const handled = useRef<number>();

  const browser = useBrowserProfiles(!locked);

  const load = useCallback(() => {
    if (!active.current) return;
    const id = ++request.current;
    const write = groupWrite.current;
    void Promise.all([client.list(), client.groups()]).then(([result, groups]) => {
      if (id !== request.current) return;
      if (write === groupWrite.current && !write.pending) setSiteGroups(groups);
      setItems(result);
      setErr('');
      setStamp(s => s + 1);
    }).catch(e => { if (id === request.current) {
      setItems(null);
      setSiteGroups([]);
      setErr(errText(e));
    } });
  }, [client]);

  useLayoutEffect(() => {
    setItems(null);
    setErr('');
    setSiteGroups([]);
    setRefreshWrites(new Map());
    setSelId(undefined);
    setQuery('');
    setFilter('all');
    if (locked) return;
    active.current = true;
    load();
    const off = client.subscribe?.(load);
    return () => {
      active.current = false;
      writing.current = new Set();
      groupWrite.current = { pending: false };
      request.current++;
      off?.();
    };
  }, [client, load, generation, locked]);

  useEffect(() => {
    if (locked) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, [locked]);

  const locate = useCallback((item: KeepLoginItem) => {
    setItems(prev => prev && !prev.some(i => i.id === item.id) ? [...prev, item] : prev);
    setQuery('');
    setFilter('all');
    setSelId(item.id);
    resetFilters(n => n + 1);
  }, []);

  useLayoutEffect(() => {
    if (locked || !items || target?.tab !== 'sessions' || handled.current === target.seq) return;
    handled.current = target.seq;
    // 先从全部身份定位，避免当前身份的默认首项覆盖深链。
    const match = items.find(i => i.id === target.loginId);
    if (match) locate(match);
    consumeTarget(target.seq);
  }, [locked, items, target, consumeTarget, locate]);

  const createProfile = useCallback(async (name: string) => {
    const created = await browser.createProfile(name);
    load();
    return created;
  }, [browser, load]);

  const profiles = useMemo(() => {
    if (locked) return [];
    const set = new Set<string>(items?.map(i => i.profile) ?? []);
    if (browser.loaded) {
      for (const p of browser.profiles) if (p.id.trim()) set.add(p.id.trim());
    }
    return [...set].sort((a, b) => (a === 'default' ? -1 : b === 'default' ? 1 : a.localeCompare(b)));
  }, [locked, browser.loaded, browser.profiles, items]);
  useEffect(() => {
    if (locked) return;
    window.addEventListener('focus', browser.reload);
    return () => window.removeEventListener('focus', browser.reload);
  }, [locked, browser.reload]);

  const saveGroups = useCallback(async (next: KeepLoginGroup[]) => {
    // 保存期间的广播可能先于 PUT 返回，避免旧快照覆盖乐观更新。
    const write = { pending: true };
    groupWrite.current = write;
    setSiteGroups(next);
    try {
      const saved = await client.saveGroups(next);
      if (write === groupWrite.current) setSiteGroups(saved);
    } catch (e) {
      if (write === groupWrite.current) setSiteGroups(siteGroups);
      throw e;
    } finally {
      if (write === groupWrite.current) groupWrite.current = { pending: false };
    }
  }, [client, siteGroups]);

  const updateItem = useCallback((saved: KeepLoginItem) => {
    if (!active.current) return;
    setItems(prev => prev?.map(i => i.id === saved.id ? saved : i) ?? null);
  }, []);

  // 切换视角会卸载开关。按记录保留待写入的值和失败提示，重新解锁后丢弃旧请求。
  const setRefresh = async (id: string, enabled: boolean) => {
    const requests = writing.current;
    if (!active.current || requests.has(id)) return;
    requests.add(id);
    setRefreshWrites(prev => new Map(prev).set(id, { pending: enabled }));
    let error = '';
    try {
      const saved = await client.upsert({ id, paused: !enabled });
      if (requests === writing.current) updateItem(saved);
    } catch (e) { error = errText(e); }
    finally {
      requests.delete(id);
      if (requests === writing.current) {
        setRefreshWrites(prev => {
          const next = new Map(prev);
          if (error) next.set(id, { error });
          else next.delete(id);
          return next;
        });
        load();
      }
    }
  };
  const { matches: visible, counts } = useMemo(() => filterLogins(items ?? [], now, query, filter, browser.profileLabel), [items, now, query, filter, browser.profileLabel]);
  const rows = useMemo(() => mergeGroups(visible), [visible]);
  const rowOf = useCallback((item: KeepLoginItem): KeepLoginItem[] => {
    const key = groupKey(item);
    return rows.accounts.find(row => row.key === key)?.items ?? [];
  }, [rows]);
  const selected = visible.find(i => i.id === selId) ?? rows.accounts[0]?.lead;

  return {
    client, query, setQuery, filter, setFilter, counts, items, visible, err, load, stamp, profiles, rows, siteGroups, saveGroups, rowOf, selected, setSelId, locate, revision, now,
    updateItem, setRefresh, refreshWrites, reloadProfiles: browser.reload, renameProfile: browser.renameProfile, profilesLoaded: browser.loaded,
    browserProfiles: browser.profiles, profileLabel: browser.profileLabel, createProfile,
  };
}
