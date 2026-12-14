import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeepLoginItem } from '@cosyee/shared';
import { useBrowserProfiles } from '../browser/useBrowserProfiles';
import type { HubTabContext } from '../vault/hub/VaultHub';
import { errText, type LoginClient } from './loginClient';
import { mergeGroups } from './loginFormat';

type Context = Pick<HubTabContext, 'target' | 'consumeTarget'> & {
  gate: Pick<HubTabContext['gate'], 'locked' | 'generation'>;
};

export function useLoginData(client: LoginClient, { gate: { locked, generation }, target, consumeTarget }: Context) {
  const [items, setItems] = useState<KeepLoginItem[] | null>(null);
  const [err, setErr] = useState('');
  const [stamp, setStamp] = useState(0);
  const [profile, setProfile] = useState('*');
  const [selId, setSelId] = useState<string>();
  const [revision, resetFilters] = useState(0);
  const [now, setNow] = useState(Date.now);
  const active = useRef(false);
  const request = useRef(0);
  const handled = useRef<number>();

  const browser = useBrowserProfiles(!locked);

  const load = useCallback(() => {
    if (!active.current) return;
    const id = ++request.current;
    void client.list().then(result => {
      if (id !== request.current) return;
      setItems(result);
      setErr('');
      setStamp(s => s + 1);
    }).catch(e => { if (id === request.current) setErr(errText(e)); });
  }, [client]);

  useLayoutEffect(() => {
    setItems(null);
    setErr('');
    setProfile('*');
    setSelId(undefined);
    if (locked) return;
    active.current = true;
    load();
    const off = client.subscribe?.(load);
    return () => {
      active.current = false;
      request.current++;
      off?.();
    };
  }, [client, load, generation, locked]);

  useEffect(() => {
    if (locked) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [locked]);

  const locate = useCallback((item: KeepLoginItem) => {
    setProfile('*');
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

  const curProfile = profiles.includes(profile) ? profile : '*';
  const visible = useMemo(() => (items ?? []).filter(i => curProfile === '*' || i.profile === curProfile), [items, curProfile]);
  const groups = useMemo(() => mergeGroups(visible, now, browser.profileLabel), [visible, now, browser.profileLabel]);
  const selected = visible.find(i => i.id === selId) ?? groups.social[0]?.lead ?? groups.accounts[0]?.lead;

  return {
    items, visible, err, load, stamp, profiles, curProfile, setProfile, groups, selected, setSelId, locate, revision, now,
    renameProfile: browser.renameProfile, reloadProfiles: browser.reload,
    browserProfiles: browser.profiles, profileLabel: browser.profileLabel, createProfile,
  };
}
