import { ACCOUNT_KINDS, ACCOUNT_KIND_ENGINE, isAccountKind } from '@cosyee/shared';
import type { ManageDialogProps } from './ManageDialog';

export const MANAGE_OPEN_EVENT = 'cosyee:manage-open';
export type ManageTarget = Pick<ManageDialogProps, 'initialTab' | 'initialKind' | 'initialAccount' | 'install'>;

export function openManage(target: ManageTarget = { initialTab: 'accounts' }) {
  window.dispatchEvent(new CustomEvent<ManageTarget>(MANAGE_OPEN_EVENT, { detail: target }));
}

export function accountTarget({ type, accountId, install }: { type: string; accountId?: string; install?: boolean }): ManageTarget {
  return {
    initialTab: 'accounts', initialKind: isAccountKind(type) ? type : ACCOUNT_KINDS.find(kind => ACCOUNT_KIND_ENGINE[kind] === type),
    initialAccount: accountId, ...(install && { install }),
  };
}
