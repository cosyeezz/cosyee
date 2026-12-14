import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeepLoginItem } from '@cosyee/shared';
import type { HubTabContext } from '../vault/hub/VaultHub';
import { errText, type LoginClient } from './loginClient';
import { sortItems } from './loginFormat';

type Context = Pick<HubTabContext, 'target' | 'consumeTarget'> & {
  gate: Pick<HubTabContext['gate'], 'locked' | 'generation'>;
};

export function useLoginData(client: LoginClient, { gate: { locked, generation }, target, consumeTarget }: Context) {
  const [items, setItems] = useState<KeepLoginItem[] | null>(null);
  const [err, setErr] = useState('');
  const [stamp, setStamp] = useState(0);
  const [profile, setProfile] = useState('default');
  const [selId, setSelId] = useState<string>();
  const [revision, resetFilters] = useState(0);
  const [now, setNow] = useState(Date.now);
  const active = useRef(false);
  const request = useRef(0);
  const handled = useRef<number>();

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
    setProfile('default');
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
    setProfile(item.profile);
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

  const profiles = useMemo(() => [...new Set(items?.map(i => i.profile))].sort((a, b) =>
    a === 'default' ? -1 : b === 'default' ? 1 : a.localeCompare(b)), [items]);
  const curProfile = profiles.includes(profile) ? profile : profiles[0] ?? 'default';
  const accounts = useMemo(() => sortItems((items ?? []).filter(i => i.profile === curProfile), Date.now()), [items, curProfile]);
  const selected = items?.find(i => i.profile === curProfile && i.id === selId) ?? accounts[0];

  return { items, err, load, stamp, profiles, curProfile, setProfile, accounts, selected, setSelId, locate, revision, now };
}
