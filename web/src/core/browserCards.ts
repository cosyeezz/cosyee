import { useSyncExternalStore } from 'react';
import type { BrowserCard, Turn } from '@cosyee/shared';

const snapshots = new Map<string, BrowserCard[]>();
const empty: BrowserCard[] = [];
const listeners = new Set<() => void>();

export function setBrowserCards(sessionId: string, cards: BrowserCard[]) {
  if (cards.length) snapshots.set(sessionId, cards);
  else snapshots.delete(sessionId);
  listeners.forEach((fn) => fn());
}

export function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function useBrowserCards(sessionId?: string) {
  const snapshot = () => (sessionId && snapshots.get(sessionId)) || empty;
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

// 插话和压缩续接按原轮匹配，再归到合并后的显示轮。
export function groupBrowserCards<C extends { turnUserId?: string; at: number }>(cards: C[], groups: readonly {
  turn: Pick<Turn, 'id'>;
  parts: Pick<Turn, 'userId' | 'startedAt'>[];
}[]) {
  const result = new Map<string, C[]>();
  for (const card of cards) {
    let owner: string | undefined;
    outer: for (const { turn, parts } of groups) {
      for (const part of parts) {
        if (card.turnUserId && card.turnUserId === part.userId) {
          owner = turn.id;
          break outer;
        }
        if (part.startedAt <= card.at) owner = turn.id;
      }
    }
    if (owner) {
      const list = result.get(owner) ?? [];
      list.push(card);
      result.set(owner, list);
    }
  }
  return result;
}
