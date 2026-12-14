import { createElement } from 'react';
import type { renderVaultTab } from '../ui/vault/hub/tabs';
import { MemoTab } from '../ui/vault/memo/VaultPanel';
import { makeVaultMemoMock } from './vaultMemoMock';
import { makeTabsMock } from './tabsMock';

export function memoPreview(next: typeof renderVaultTab): typeof renderVaultTab {
  const mock = makeVaultMemoMock('ready');
  const tabsClient = makeTabsMock('ready');
  const client = {
    ...mock,
    listItems: async (...args: Parameters<typeof mock.listItems>) => {
      const items = await mock.listItems(...args);
      return items.map(it => it.id === 'login-1' ? {
        ...it, custom: { ...it.custom, code: { name: '动态码', sensitive: false, value: '482 916' } },
      } : it);
    },
  };
  return (tab, ctx) => tab === 'account' || tab === 'note'
    ? createElement(MemoTab, { ctx, client, tabsClient })
    : next(tab, ctx);
}

export const memoStatus = { state: 'enabled', lastSyncAt: new Date().toISOString(), syncing: false, alert: false, files: [] };
