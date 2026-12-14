import { createElement } from 'react';
import { buildScenarioData, createMockClient } from './twofa';
import { TwoFactorTab } from '../ui/twofa/TwoFactorTab';
import { renderVaultTab } from '../ui/vault/hub/tabs';

export function otpPreview(): typeof renderVaultTab {
  const { data, fixedNowMs } = buildScenarioData('warn');
  data.entries.push({ ...data.entries[0]!, id: 'e-long', issuer: 'International Operations Dashboard',
    account: 'operations@example.com', digits: 8, pinned: false, groupId: null, tags: data.tags.slice(0, 2).map(t => t.id) });
  const client = createMockClient(data);
  return (tab, ctx) => tab === 'otp'
    ? createElement(TwoFactorTab, { ctx, client, fixedNowMs, subscribeSocket: false })
    : renderVaultTab(tab, ctx);
}
