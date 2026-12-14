import { createElement } from 'react';
import { MailTab } from '../ui/mail/MailTab';
import type { renderVaultTab } from '../ui/vault/hub/tabs';
import { makeClient } from './mail';

export function mailPreview(next: typeof renderVaultTab): typeof renderVaultTab {
  const mock = makeClient('ready');
  const client = {
    ...mock,
    accounts: async () => (await mock.accounts()).map(a => a.id === 'a4' ? { ...a, needsReauth: true } : a),
  };
  return (tab, ctx) => tab === 'mail' ? createElement(MailTab, { ctx, client }) : next(tab, ctx);
}
