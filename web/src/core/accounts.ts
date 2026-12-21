import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import type { AccountDisplayGroupRequest, AccountKey, AccountMutationResult, AccountSnapshot } from '@cosyee/shared';
import { isAccountDeltaChain } from '@cosyee/shared';
import { advanceAuthEpoch, api, setAccountReplyHandler, socket } from './api';
import { createAccountStore } from './accountStore';

const store = createAccountStore(() => api.accountSnapshot());

function bindReplies() {
  const receive = (result: AccountMutationResult | null) => {
    // 旧回执没有版本。reconnect 跳过未启用的缓存并合并在途补读。
    if (!result || !Number.isSafeInteger(result.revision) || result.revision < 0) return store.reconnect();
    const current = store.getSnapshot()?.revision;
    if (current !== undefined && current >= result.revision) return;
    const { delta, deltas, revision } = result;
    if (deltas === undefined) {
      if (delta?.revision === revision) store.apply(delta);
      else store.reconnect();
      return;
    }
    // 先校验整条版本链，不接受乱序、截断或只覆盖末尾的序列。WS 可能已经交付前缀。
    if (delta !== null || !isAccountDeltaChain(deltas, revision)) return store.reconnect();
    const start = current === undefined ? -1 : deltas.findIndex(frame => frame.baseRevision === current);
    if (start < 0) return store.reconnect();
    for (let i = start; i < deltas.length && receive === activeReply; i++) {
      store.apply(deltas[i]);
      // store 对集合键无效的帧已触发补读，不继续提交尾帧。
      if ((store.getSnapshot()?.revision ?? -1) < deltas[i].revision) break;
    }
  };
  setAccountReplyHandler(receive);
  return receive;
}

let activeReply = bindReplies();
export const accountStore = {
  ...store,
  clear() {
    activeReply = bindReplies();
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

async function applyReply(request: Promise<AccountMutationResult>, refresh = false): Promise<void> {
  const handler = activeReply;
  const result = await request;
  if (handler !== activeReply) throw new Error('账号缓存已清空');
  handler(result);
  if (handler !== activeReply) throw new Error('账号缓存已清空');
  if (refresh && result.refreshed === false) throw new Error('本次未能刷新，请稍后重试');
}

export const refreshAccount = ({ family, id }: AccountKey): Promise<void> => applyReply(api.refreshAccount({ family, id }), true);
export const changeDisplayGroup = (body: AccountDisplayGroupRequest): Promise<void> => applyReply(api.changeDisplayGroup(body));
export const purgeAccount = ({ family, id }: AccountKey): Promise<void> => applyReply(api.purgeAccount({ family, id, confirm: 'purge' }));
