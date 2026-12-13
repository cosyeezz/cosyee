import type { TabsArchiveInput } from '@cosyee/shared';
import type { Client } from './api';

// 由后台串行调用。通知 ID 同时标识离线批次，补交后仍可撤销。
export interface Batch {
  profileId: string;
  items: TabsArchiveInput[];
  ids?: string[];
  undo?: boolean;
  dismissed?: boolean;
}
export async function batches(): Promise<Record<string, Batch>> {
  return (await chrome.storage.local.get('batches')).batches ?? {};
}
export async function saveBatch(key: string, batch?: Batch) {
  const all = await batches();
  if (!batch || (batch.dismissed && batch.ids && !batch.undo)) delete all[key];
  else all[key] = { ...batch, items: batch.items.map(({ url, title, archivedAt, lastActiveAt }) =>
    ({ url, title, archivedAt, lastActiveAt })) };
  await chrome.storage.local.set({ batches: all });
}
export async function flush(profileId: string, client: Pick<Client, 'archive' | 'undo'>) {
  for (const [key, batch] of Object.entries(await batches())) {
    if (batch.profileId !== profileId) continue;
    if (batch.undo) {
      if (batch.ids) await client.undo({ ids: batch.ids });
      await saveBatch(key);
    } else if (!batch.ids) {
      const { ids } = await client.archive({ items: batch.items });
      await saveBatch(key, { ...batch, ids });
    }
  }
}