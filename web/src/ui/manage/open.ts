import { ACCOUNT_KINDS, ACCOUNT_KIND_ENGINE, isAccountKind } from '@cosyee/shared';
import { useEffect, useState } from 'react';
import { socket } from '../../core/api';
import { clearPendingProfiles, recoverProfileBindings, finishProfileBinding, ACCOUNT_AUTH_EVENT, normalizeAccountAuthKind, type AccountAuthDetail } from '../sidebar/authProfile';
import type { ManageDialogProps } from './ManageDialog';

export const MANAGE_OPEN_EVENT = 'cosyee:manage-open';
export type ManageTarget = Pick<ManageDialogProps, 'initialTab' | 'initialKind' | 'initialAccount' | 'install' | 'initialLogin'>;

export function useManageRequest(identity?: string) {
  useEffect(() => {
    let alive = true;
    const off = socket.on(message => {
      if (message.t === 'accounts.login') finishProfileBinding(message.event);
    });
    const reconnect = socket.onReconnect(() => {
      let client: Promise<import('./client').ManageClient> | undefined;
      void recoverProfileBindings(async id => {
        client ??= import('../../core/manageClient').then(m => m.createManageClient());
        const api = await client;
        return alive ? api.getLogin(id) : null;
      });
    });
    return () => { alive = false; off(); reconnect(); clearPendingProfiles(); };
  }, [identity]);
  const [request, setRequest] = useState<{ target: ManageTarget; seq: number } | null>(null);
  useEffect(() => {
    const open = (e: Event) => {
      const target = (e as CustomEvent<ManageTarget>).detail;
      setRequest(prev => ({ target, seq: (prev?.seq ?? 0) + 1 }));
    };
    const authorize = (e: Event) => {
      const detail = (e as CustomEvent<Partial<AccountAuthDetail>>).detail;
      if (e.defaultPrevented || typeof detail?.profile !== 'string' || !detail.profile.trim()) return;
      e.preventDefault();
      const kind = normalizeAccountAuthKind(detail.kind);
      openManage({ initialKind: kind === 'login' ? 'claude' : kind, initialLogin: { profile: detail.profile.trim() } });
    };
    window.addEventListener(MANAGE_OPEN_EVENT, open);
    window.addEventListener(ACCOUNT_AUTH_EVENT, authorize);
    const url = new URL(window.location.href);
    if (url.searchParams.get('add') === 'kiro') {
      url.searchParams.delete('add');
      window.history.replaceState(window.history.state, '', url);
      openManage({ initialKind: 'kiro', initialLogin: {} });
    }
    return () => {
      window.removeEventListener(MANAGE_OPEN_EVENT, open);
      window.removeEventListener(ACCOUNT_AUTH_EVENT, authorize);
    };
  }, []);
  return [request, () => setRequest(null)] as const;
}

export function openManage(target: ManageTarget = { initialTab: 'accounts' }) {
  window.dispatchEvent(new CustomEvent<ManageTarget>(MANAGE_OPEN_EVENT, { detail: target }));
}

export function accountTarget({ type, accountId, install }: { type: string; accountId?: string; install?: boolean }): ManageTarget {
  return {
    initialTab: 'accounts', initialKind: isAccountKind(type) ? type : ACCOUNT_KINDS.find(kind => ACCOUNT_KIND_ENGINE[kind] === type),
    initialAccount: accountId, ...(install && { install }),
  };
}
