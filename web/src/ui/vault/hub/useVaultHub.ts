import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { TABS, type HubTab, type HubTarget } from './types';

const key = 'cz-vault-hub-tab';

function remembered(): HubTab {
  try {
    const value = localStorage.getItem(key);
    return TABS.find(t => t.value === value)?.value ?? 'account';
  } catch {
    return 'account';
  }
}

export interface HeaderActions {
  primary?: () => void;
  settings?: () => void;
  settingsOpen?: boolean;
  unread?: number;
  /** 手机二级页点返回 / Esc 时先询问子标签；返回 true 表示已在子标签内退回上一层，留在二级页 */
  onBack?: () => boolean | void;
}

export function useVaultHub(target?: HubTarget) {
  const [tab, select] = useState(() => target?.tab ?? remembered());
  const [pending, setPending] = useState(target);
  const [collapsed, setCollapsed] = useState(false);
  const [actions, setActions] = useState<HeaderActions>({});
  const primaryRef = useRef<HTMLButtonElement>(null);
  const settingsRef = useRef<HTMLButtonElement>(null);
  const last = useRef(target?.seq);

  useLayoutEffect(() => {
    if (!target || last.current === target.seq) return;
    last.current = target.seq;
    select(target.tab);
    setPending(target);
  }, [target]);

  useEffect(() => {
    try { localStorage.setItem(key, tab); } catch { /* storage disabled */ }
  }, [tab]);

  const setTab = useCallback((next: HubTab) => {
    select(next);
    setPending(undefined);
  }, []);
  const localSequence = useRef(0);
  const openLogin = useCallback((loginId: string) => {
    select('sessions');
    setPending({ tab: 'sessions', seq: --localSequence.current, loginId });
  }, []);
  const consumeTarget = useCallback((seq: number) => {
    setPending(p => p?.seq === seq ? undefined : p);
  }, []);
  const registerActions = useCallback((handlers: HeaderActions) => {
    setActions(handlers);
    return () => setActions(prev => prev === handlers ? {} : prev);
  }, []);

  return { tab, setTab, openLogin, target: pending, consumeTarget, collapsed, setCollapsed,
    actions, registerActions, primaryRef, settingsRef };
}
