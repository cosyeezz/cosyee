import { useEffect, useMemo, useRef } from 'react';
import type { VaultMemoClient } from '../../../core/vault/memoClient';
import type { VaultItemView } from '../../../core/vault/memoTypes';

export type MemoSortMode = 'frequent' | 'recent';

function timestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

export function itemPinnedAt(item: VaultItemView): number | null {
  return timestamp(item.ui.pinnedAt);
}

export function itemUses(item: VaultItemView): number {
  return item.uses ?? 0;
}

function byPin(a: VaultItemView, b: VaultItemView) {
  return (itemPinnedAt(b) ?? 0) - (itemPinnedAt(a) ?? 0);
}

export function sortItems(items: VaultItemView[], mode: MemoSortMode): VaultItemView[] {
  return [...items].sort((a, b) => {
    const pin = byPin(a, b);
    if (pin) return pin;
    if (mode === 'frequent') {
      const usage = itemUses(b) - itemUses(a)
        || (timestamp(b.ui.lastUsedAt) ?? 0) - (timestamp(a.ui.lastUsedAt) ?? 0);
      if (usage) return usage;
    }
    return b.updatedHlc.localeCompare(a.updatedHlc);
  });
}

export function useFrozenOrder(items: VaultItemView[], mode: MemoSortMode, freezeKey: string, ranked = false) {
  const snapshot = useRef<{ key: string; rank: Map<string, number> } | null>(null);
  const pins = items.filter(itemPinnedAt).map(it => [it.id, itemPinnedAt(it)] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  const key = JSON.stringify([freezeKey, mode, ranked, pins]);
  const previous = snapshot.current;
  let ordered: VaultItemView[];
  if (ranked) {
    ordered = [...items].sort(byPin);
  } else if (previous?.key !== key) {
    ordered = sortItems(items, mode);
  } else {
    // 只冻结位置，始终展示最新内容。新条目插在置顶区后。
    const rank = (it: VaultItemView) => previous.rank.get(it.id) ?? -1;
    ordered = [...items].sort((a, b) => byPin(a, b) || rank(a) - rank(b));
  }
  useEffect(() => {
    snapshot.current = { key, rank: new Map(ordered.map((it, i) => [it.id, i])) };
  }, [key, ordered]);
  return ordered;
}

export function useUsageRecorder(client: Pick<VaultMemoClient, 'recordUse'>, open = true) {
  const recorder = useMemo(() => {
    const pending = new Map<string, { n: number; timer: ReturnType<typeof setTimeout> }>();
    function send(id: string) {
      const batch = pending.get(id);
      if (!batch) return;
      clearTimeout(batch.timer);
      pending.delete(id);
      void client.recordUse(id, batch.n).catch(() => {});
    }
    return {
      record(id: string) {
        const batch = pending.get(id);
        if (batch) clearTimeout(batch.timer);
        const n = (batch?.n ?? 0) + 1;
        pending.set(id, { n, timer: setTimeout(() => send(id), 1500) });
        if (n === 50) send(id);
      },
      flush() {
        pending.forEach((_, id) => send(id));
      },
    };
  }, [client]);
  useEffect(() => recorder.flush, [recorder, open]);
  return recorder.record;
}
