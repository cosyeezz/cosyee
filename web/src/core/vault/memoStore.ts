import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { socket } from '../api';
import { copyText } from '../browser';
import { defaultVaultMemoClient, type VaultMemoClient } from './memoClient';
import type { VaultItemPatch, VaultItemView } from './memoTypes';

let clearTimer: ReturnType<typeof setTimeout> | undefined;

export async function copySecretWithClear(text: string, ms = 30000) {
  if (!await copyText(text)) return false;
  clearTimeout(clearTimer);
  clearTimer = setTimeout(async () => {
    try {
      await navigator.clipboard.writeText('');
    } catch { /* 非安全上下文或权限已撤回 */ }
  }, ms);
  return true;
}

export function useVaultMemoStore({ client = defaultVaultMemoClient, type, enabled = true, generation = 0 }: {
  client?: VaultMemoClient;
  type?: string;
  enabled?: boolean;
  generation?: number;
}) {
  const [items, setItems] = useState<VaultItemView[]>([]);
  // 只在对应结果返回时切换排序快照，避免把旧搜索结果冻结到新查询。
  const [resultKey, setResultKey] = useState('');
  const [query, setQuery] = useState('');
  const [aiSearch, setAiSearch] = useState(false);
  const [fallback, setFallback] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const seq = useRef(0);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const current = ++seq.current;
    const q = query.trim();
    setLoading(true);
    setError(null);
    try {
      const [list, ranking] = await Promise.all([
        client.listItems({ type, q: aiSearch || !q ? undefined : q }),
        aiSearch && q ? client.aiSearch({ q, type }) : null,
      ]);
      if (current !== seq.current) return;
      const byId = new Map(list.map(item => [item.id, item]));
      const next = ranking ? ranking.ids.flatMap(id => byId.get(id) ?? []) : list;
      setItems(next);
      setResultKey(JSON.stringify([type, q, aiSearch]));
      setFallback(ranking?.fallback ?? false);
      setSelectedId(id => next.some(item => item.id === id) ? id : null);
    } catch (e) {
      if (current !== seq.current) return;
      setError(e instanceof Error ? e : new Error(String(e)));
      setItems([]);
      setFallback(false);
      setSelectedId(null);
    } finally {
      if (current === seq.current) setLoading(false);
    }
  }, [client, type, query, aiSearch, enabled, generation]);

  useLayoutEffect(() => {
    setItems([]);
    setResultKey('');
    setSelectedId(null);
    setQuery('');
    setAiSearch(false);
    setError(null);
    setFallback(false);
    return () => { seq.current++; };
  }, [enabled, generation]);

  // 写请求返回时可能已切换查询，按最新条件刷新。
  const latest = useRef(refresh);
  useEffect(() => {
    latest.current = refresh;
    if (!enabled) return;
    void refresh();
    const off = socket.on(message => {
      if (message.t === 'vault.changed') void refresh();
    });
    const reconnect = socket.onReconnect(() => void refresh());
    return () => {
      latest.current = async () => {};
      seq.current++;
      off();
      reconnect();
    };
  }, [refresh]);

  async function createItem(patch: VaultItemPatch) {
    const item = await client.createItem(patch);
    await latest.current();
    return item;
  }

  async function updateItem(id: string, patch: VaultItemPatch) {
    const item = await client.updateItem(id, patch);
    await latest.current();
    return item;
  }

  async function deleteItem(id: string) {
    await client.deleteItem(id);
    await latest.current();
  }

  return {
    items, resultKey, loading, error, refresh, query, setQuery, aiSearch, setAiSearch, fallback,
    selectedId, setSelectedId, selected: items.find(item => item.id === selectedId) ?? null,
    createItem, updateItem, deleteItem,
  };
}
