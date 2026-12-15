import { useCallback, useEffect, useMemo, useLayoutEffect, useRef, useState } from 'react';
import type { KeepLoginItem } from '@cosyee/shared';
import { api, socket } from '../../../core/api';
import type { VaultMemoClient } from '../../../core/vault/memoClient';
import { copySecretWithClear, useVaultMemoStore } from '../../../core/vault/memoStore';
import type { VaultItemView, VaultSettings, VaultTypeView } from '../../../core/vault/memoTypes';
import { useBrowserProfiles } from '../../browser/useBrowserProfiles';
import { itemPinnedAt, useFrozenOrder, useUsageRecorder, type MemoSortMode } from './memoSort';
import { pendingSecrets } from './memoFormat';
import type { MemoFormValues } from './MemoEditForm';
import type { VaultGate } from '../hub/useVaultGate';
import { memoTab, type HubTarget } from '../hub/types';

export type MainView = 'detail' | 'edit' | 'compose' | 'settings';

export const SORT_KEY = 'vault-memo.sort';
const ORDER_KEY = 'vault-account.order';
const MANUAL_KEY = 'vault-account.manual';
const SEARCH_DEBOUNCE_MS = 220;

export function useMemoTab({ active, type: memoType, client, target, gate, onToast: showToast, consumeTarget, initialView = 'detail' }: {
  active: boolean;
  type: 'login' | 'note';
  client: VaultMemoClient;
  target?: HubTarget;
  gate: Pick<VaultGate, 'locked' | 'generation' | 'withUnlock'>;
  onToast: (message: string) => void;
  consumeTarget?: (seq: number) => void;
  initialView?: MainView;
}) {
  const enabled = active && !gate.locked;
  const { generation } = gate;
  const epoch = useRef(0);
  const withUnlock = useCallback(async <T>(fn: () => Promise<T>) => {
    const stamp = epoch.current;
    const check = () => {
      if (!enabled || stamp !== epoch.current) throw new DOMException('操作已取消', 'AbortError');
    };
    check();
    const result = await gate.withUnlock(() => {
      check();
      return fn();
    });
    check();
    return result;
  }, [enabled, gate.withUnlock]);
  const record = useUsageRecorder(client, enabled);
  const [sort, setSort] = useState<MemoSortMode>(() => {
    try {
      return localStorage.getItem(SORT_KEY) === 'recent' ? 'recent' : 'frequent';
    } catch {
      return 'frequent';
    }
  });
  const [view, setView] = useState<MainView>(initialView);
  const [types, setTypes] = useState<VaultTypeView[]>([]);
  const [settings, setSettings] = useState<VaultSettings | null>(null);
  const [input, setInput] = useState('');
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<VaultItemView | null>(null);
  const [editing, setEditing] = useState<VaultItemView | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [keepLoginItems, setKeepLoginItems] = useState<KeepLoginItem[]>([]);
  const browser = useBrowserProfiles(enabled && memoType === 'login');

  const loginRequest = useRef(0);
  const refreshKeepLogin = useCallback(() => {
    if (!enabled || memoType !== 'login') return;
    const request = ++loginRequest.current;
    api.keepLoginList().then(
      (r) => { if (request === loginRequest.current) setKeepLoginItems(r.items ?? []); },
      () => { if (request === loginRequest.current) setKeepLoginItems([]); },
    );
  }, [enabled, memoType]);

  useEffect(() => {
    if (!enabled || memoType !== 'login') {
      setKeepLoginItems([]);
      return;
    }
    setKeepLoginItems([]);
    refreshKeepLogin();
    const unsubscribe = socket.on((m) => {
      if (m.t === 'browser.login.changed' || m.t === 'browser.login') refreshKeepLogin();
    });
    return () => { loginRequest.current++; unsubscribe(); };
  }, [enabled, memoType, generation, refreshKeepLogin]);

  const store = useVaultMemoStore({ client, type: memoType, enabled, generation });
  const { items, loading, query, setQuery, aiSearch, setAiSearch, setSelectedId } = store;
  const handled = useRef<number>();
  useLayoutEffect(() => {
    handled.current = undefined;
    setEditing(null);
    setTypes([]);
    setSettings(null);
    setInput('');
    setActiveTag(null);
    setConfirmDelete(null);
    setFormError(null);
    setSaving(false);
    setView(enabled ? initialView : 'detail');
    return () => { epoch.current++; };
  }, [enabled, generation, initialView]);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    client.listTypes().then((t) => alive && setTypes(t), () => undefined);
    client.getSettings().then((s) => alive && setSettings(s), () => undefined);
    return () => {
      alive = false;
    };
  }, [enabled, generation, client]);

  // 本地搜索防抖；AI 搜索回车才提交（每次提交都会调一次模型）
  useEffect(() => {
    if (aiSearch) return;
    const t = window.setTimeout(() => setQuery(input), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [input, aiSearch, setQuery]);

  // 只改 ui 桶（固定片段、置顶）：不带 expectedRev，避免与别处的正文修改冲突
  const patchItemUi = useCallback(
    async (id: string, u: Record<string, unknown>) => {
      await withUnlock(() => store.updateItem(id, { u }));
    },
    [store, withUnlock],
  );

  // 带验证码的条目（2FA 同时带 login + otp 类型）只在「动态码」页出现
  const base = useMemo(
    () =>
      items.filter((it) =>
        memoType === 'login' ? it.types.includes('login') && !it.types.includes('otp') : it.types.includes('note'),
      ),
    [items, memoType],
  );

  const allTags = useMemo(() => {
    const count = new Map<string, number>();
    for (const it of base) for (const t of it.tags) count.set(t, (count.get(t) ?? 0) + 1);
    return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
  }, [base]);

  const filtered = useMemo(
    () => (activeTag ? base.filter((it) => it.tags.includes(activeTag)) : base),
    [base, activeTag],
  );
  const automatic = useFrozenOrder(
    filtered, sort, JSON.stringify([enabled, memoType, activeTag, store.resultKey]), aiSearch && !!query.trim(),
  );

  const [order, setOrder] = useState<string[]>(() => {
    try {
      const ids = JSON.parse(localStorage.getItem(ORDER_KEY) ?? '[]');
      if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) return ids;
    } catch { /* 本机未保存顺序 */ }
    return [];
  });
  const [manual, setManual] = useState(() => {
    try { return localStorage.getItem(MANUAL_KEY) === '1'; } catch { return false; }
  });
  const manualSort = memoType === 'login' && manual;
  const shown = useMemo(() => {
    if (!manualSort || (aiSearch && query.trim())) return automatic;
    const ranks = new Map(order.map((id, i) => [id, i]));
    return [...automatic].sort((a, b) =>
      Number(!!itemPinnedAt(b)) - Number(!!itemPinnedAt(a)) ||
      (ranks.get(a.id) ?? -1) - (ranks.get(b.id) ?? -1));
  }, [automatic, manualSort, order, aiSearch, query]);
  const chooseSort = (mode: MemoSortMode | 'manual') => {
    if (memoType === 'login') setManual(mode === 'manual');
    if (mode !== 'manual') setSort(mode);
    try {
      if (memoType === 'login') localStorage.setItem(MANUAL_KEY, mode === 'manual' ? '1' : '0');
      if (mode !== 'manual') localStorage.setItem(SORT_KEY, mode);
    } catch { /* 保留本次选择 */ }
  };
  const reorderGroups = (ids: string[]) => {
    const pinned = new Set(shown.filter(itemPinnedAt).map(it => it.id));
    if (ids.some((id, i) => pinned.has(id) !== (i < pinned.size))) {
      showToast('置顶分组始终排在前面，请先取消置顶');
      return;
    }
    setOrder(ids);
    chooseSort('manual');
    try { localStorage.setItem(ORDER_KEY, JSON.stringify(ids)); }
    catch { showToast('顺序仅在本次打开时有效'); }
  };

  const togglePin = async (item: VaultItemView) => {
    const pinned = itemPinnedAt(item) !== null;
    try {
      await patchItemUi(item.id, { pinnedAt: pinned ? null : Date.now() });
      showToast(pinned ? '已取消置顶' : '已置顶');
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e));
    }
  };

  const selected = shown.find(it => it.id === store.selectedId) ?? shown[0] ?? null;
  useEffect(() => {
    if (selected && !store.selectedId) setSelectedId(selected.id);
  }, [selected, store.selectedId, setSelectedId]);

  useEffect(() => {
    if (!enabled || !target || target.tab !== memoTab(memoType) || handled.current === target.seq) return;
    if ('itemId' in target && target.itemId) {
      if (query || aiSearch || input) {
        setQuery('');
        setInput('');
        setAiSearch(false);
        return;
      }
      if (loading || store.resultKey !== JSON.stringify([memoType, '', false])) return;
      if (base.some(it => it.id === target.itemId)) {
        setActiveTag(null);
        setSelectedId(target.itemId);
        setView('detail');
      }
    }
    handled.current = target.seq;
    consumeTarget?.(target.seq);
  }, [enabled, target, memoType, query, aiSearch, input, loading, store.resultKey, base, setQuery, setAiSearch, setSelectedId, consumeTarget]);

  const openItem = (id: string) => {
    setSelectedId(id);
    setView('detail');
    setFormError(null);
    if (view === 'compose') {
      setActiveTag(null);
      setInput('');
      setQuery('');
    }
  };

  const editItem = (id: string) => {
    setEditing(shown.find(it => it.id === id) ?? null);
    setSelectedId(id);
    setFormError(null);
    setView('edit');
  };

  useEffect(() => {
    if (view !== 'edit') setEditing(null);
  }, [view]);

  const saveEdit = async (item: VaultItemView, v: MemoFormValues) => {
    setSaving(true);
    setFormError(null);
    try {
      const pending = pendingSecrets(item);
      const filled = Object.keys(v.secrets);
      const remaining = pending.filter((k) => !filled.includes(k));
      const run = () =>
        store.updateItem(item.id, {
          expectedRev: item.rev,
          title: v.title,
          tags: v.tags,
          types: v.types,
          note: v.note,
          params: v.params,
          ...(filled.length ? { secrets: v.secrets } : {}),
          ...(remaining.length !== pending.length ? { u: { pendingSecrets: remaining } } : {}),
        });
      await withUnlock(run);
      refreshKeepLogin();
      setView('detail');
      showToast('已保存');
    } catch (e) {
      setFormError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const doDelete = async (item: VaultItemView) => {
    setConfirmDelete(null);
    try {
      await withUnlock(() => store.deleteItem(item.id));
      setSelectedId(null);
      showToast('已删除');
    } catch (e) {
      showToast(`删除失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return { store, client, memoType, sort, setSort, manualSort, chooseSort, reorderGroups, view, setView, types, settings, setSettings, input, setInput,
    editing, activeTag, setActiveTag, confirmDelete, setConfirmDelete, saving, formError, withUnlock, showToast,
    patchItemUi, allTags, shown, base, selected, togglePin, openItem, editItem, saveEdit, doDelete, record,
    browserProfiles: browser.profiles, profileLabel: browser.profileLabel, createProfile: browser.createProfile,
    keepLoginItems, refreshKeepLogin };
}
export type MemoData = ReturnType<typeof useMemoTab>;

// 旧预览入口给动态码页注入模拟条目的密码操作。
export function useMemoPasswords(client: VaultMemoClient, withUnlock: VaultGate['withUnlock'], showToast: (message: string) => void) {
  const hasPassword = useCallback(
    async (id: string) => {
      const it = await withUnlock(() => client.getItem(id));
      const v = it.params['login.password'];
      return !!(v && typeof v === 'object' && (v as { has?: boolean }).has);
    },
    [client, withUnlock],
  );
  const copyPassword = useCallback(
    (id: string) => {
      void (async () => {
        try {
          const v = await withUnlock(async () => (await client.reveal(id, 'login.password')) ?? '');
          if (v && (await copySecretWithClear(v))) showToast('已复制密码，30 秒后清空剪贴板');
        } catch (e) {
          showToast(e instanceof Error ? e.message : String(e));
        }
      })();
    },
    [client, withUnlock, showToast],
  );
  return { hasPassword, onCopyPassword: copyPassword };
}
