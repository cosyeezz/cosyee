// 会话流里的保险箱卡片快照（WS `vault_cards` 推完整列表），按会话保存。
import { useSyncExternalStore } from 'react';
import type { VaultCard } from '@cosyee/shared';

const snapshots = new Map<string, VaultCard[]>();
const empty: VaultCard[] = [];
const listeners = new Set<() => void>();

export function setVaultCards(sessionId: string, cards: VaultCard[]) {
  if (cards.length) snapshots.set(sessionId, cards);
  else snapshots.delete(sessionId);
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function useVaultCards(sessionId?: string) {
  const snapshot = () => (sessionId && snapshots.get(sessionId)) || empty;
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
