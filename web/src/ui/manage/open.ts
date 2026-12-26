import { isAccountKind } from '@cosyee/shared';
import type { ManageDialogProps } from './ManageDialog';

export const MANAGE_OPEN_EVENT = 'cosyee:manage-open';
export type ManageTarget = Pick<ManageDialogProps, 'initialTab' | 'initialKind' | 'initialAccount' | 'install'>;

export function openManage(target: ManageTarget = { initialTab: 'accounts' }) {
  window.dispatchEvent(new CustomEvent<ManageTarget>(MANAGE_OPEN_EVENT, { detail: target }));
}

export function accountTarget({ type, accountId, install }: { type: string; accountId?: string; install?: boolean }): ManageTarget {
  return {
    initialTab: 'accounts', initialKind: type === 'kirocli' ? 'kiro' : isAccountKind(type) ? type : undefined,
    initialAccount: accountId, ...(install && { install }),
  };
}
