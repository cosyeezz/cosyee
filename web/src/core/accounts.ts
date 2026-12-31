import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import type { AccountKey, AccountMutationResult, AccountSnapshot } from '@cosyee/shared';
import { isAccountDeltaChain } from '@cosyee/shared';
import { advanceAuthEpoch, api, socket } from './api';
import { createAccountStore } from './accountStore';

const store = createAccountStore(() => api.accountSnapshot());

export const accountStore = {
  ...store,
  clear() {
    store.clear();
    advanceAuthEpoch();
  },
};

const empty = () => null;
const inactive = () => () => {};

export function useAccountSnapshot(enabled = true): AccountSnapshot | null {
  const snapshot = useSyncExternalStore(enabled ? store.subscribe : inactive, enabled ? store.getSnapshot : empty, empty);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const retry = () => {
      void store.ensure().then(() => window.removeEventListener('focus', retry), () => {
        if (alive) window.addEventListener('focus', retry);
      });
    };
    retry();
    return () => { alive = false; window.removeEventListener('focus', retry); };
  }, [enabled]);
  return snapshot;
}

/** 只由主界面在 bootstrap 成功后绑定；Socket.onReconnect 已排除首次连接。 */
export function subscribeAccountUpdates() {
  const off = socket.on(m => {
    if (m.t === 'accounts.delta') store.apply(m.delta);
    else if (m.t === 'proxy.state' && typeof m.accountRevision === 'number' && Number.isSafeInteger(m.accountRevision) && m.accountRevision >= 0) {
      store.hintRevision(m.accountRevision);
    }
  });
  const offReconnect = socket.onReconnect(store.reconnect);
  return () => {
    off();
    offReconnect();
    accountStore.clear();
  };
}

/** bootstrap 成功才开启。在新身份渲染时先屏蔽旧快照，再由布局效应清理旧订阅和在途请求。 */
export function useAppAccountSnapshot(home: string | undefined, authCycle = 0) {
  const [accountKey, setAccountKey] = useState<string>();
  const key = home === undefined ? undefined : `${authCycle}\u0000${home}`;
  useLayoutEffect(() => {
    setAccountKey(key);
    if (key !== undefined) return subscribeAccountUpdates();
  }, [key]);
  return useAccountSnapshot(key !== undefined && key === accountKey);
}

// 管理写入和额度刷新共用一份增量校验。WS 可能已交付前缀，订阅通知也可能清掉当前身份。
export function mergeAccountReceipt(result: AccountMutationResult, generation: number, cache = accountStore) {
  const revision = cache.getSnapshot()?.revision;
  if (revision === undefined) return;
  if (!Number.isSafeInteger(result.revision) || result.revision < 0) return cache.reconnect();
  if (revision >= result.revision) return;
  const { delta, deltas } = result;
  if (deltas === undefined) {
    if (delta?.revision === result.revision) cache.apply(delta);
    else cache.reconnect();
  } else {
    if (delta !== null || !isAccountDeltaChain(deltas, result.revision)) return cache.reconnect();
    const start = deltas.findIndex(frame => frame.baseRevision === revision);
    if (start < 0) return cache.reconnect();
    for (let i = start; i < deltas.length; i++) {
      cache.apply(deltas[i]);
      if (generation !== cache.getGeneration() || (cache.getSnapshot()?.revision ?? -1) < deltas[i].revision) break;
    }
  }
  if (generation !== cache.getGeneration()) throw new Error('账号缓存已清空');
}

export async function refreshAccount({ family, id }: AccountKey): Promise<void> {
  const generation = accountStore.getGeneration();
  const result = await api.refreshAccount({ family, id });
  if (generation !== accountStore.getGeneration()) throw new Error('账号缓存已清空');
  mergeAccountReceipt(result, generation);
  if (result.refreshed === false) throw new Error(result.refreshError === 'vm_not_running' ? '虚拟机未运行' : '本次未能刷新，请稍后重试');
}
