import { vaultUnlockClient } from '../../../core/vault/memoClient';
import { vaultUnlockToken } from '../../../core/vault/unlockToken';
import { TABS, type HubTarget } from './types';

export function hubQuery(target: HubTarget) {
  const query: Record<string, string> = { tab: target.tab };
  if (target.tab === 'mail') {
    if (target.digestId) query.digest = target.digestId;
    else if (target.messageId) query.message = target.messageId;
  } else if (target.tab === 'sessions') {
    if (target.loginId) query.login = target.loginId;
  } else if (target.itemId) query.item = target.itemId;
  return query;
}

export function windowTarget(query: URLSearchParams, seq: number): HubTarget {
  const tab = TABS.find(t => t.value === query.get('tab'))?.value ?? 'account';
  if (tab === 'mail') return { tab, seq, messageId: query.get('message') ?? undefined, digestId: query.get('digest') ?? undefined };
  if (tab === 'sessions') return { tab, seq, loginId: query.get('login') ?? undefined };
  return { tab, seq, itemId: query.get('item') ?? undefined };
}

export async function hubWindowPayload(target: HubTarget) {
  const query = hubQuery(target);
  if (!vaultUnlockToken()) return { query };
  try {
    const { code } = await vaultUnlockClient.handoff();
    return { query, code };
  } catch {
    return { query };
  }
}
