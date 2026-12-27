import type { AccountSource, Row } from './types.js';
import type { DshQuota } from '@cosyee/shared';
import { dshQuotaToUnified } from '../quota.js';
import { amount, bool, check, list, nullable, record, text, time, unsafeSubagentText } from './validation.js';

function dshQuota(value: DshQuota): DshQuota {
  return {
    fetchedAt: time(value.fetchedAt), available: nullable(value.available, bool),
    wallets: list(value.wallets, w => ({
      currency: text(w.currency), total: amount(w.total),
      granted: nullable(w.granted, amount), toppedUp: nullable(w.toppedUp, amount),
    })),
  };
}
export const dsh: AccountSource<'dsh'> = {
  family: 'dsh',
  perPlace: true, authModes: ['account', 'apiKey'],
  wallet: { accepts: o => !o.origin },
  parseQuota(value) {
    record(value);
    check('wallets' in value);
    return dshQuota(value);
  },
  project({ common, observation: o }) {
    const family = dsh.family;
    const email = o.email ?? null;
    return {
      ...common, family, email, quota: o.quota as Row<'dsh'>['quota'], origin: o.origin ?? null,
      unifiedQuota: dshQuotaToUnified({ quota: (o.quota as Row<'dsh'>['quota']).value, baseUrl: o.origin }),
      authMode: o.authMode === 'chatgpt' ? null : o.authMode ?? null,
    };
  },
  ledgerName: row => row.email,
  delegate(row) {
    const { family, id, label } = row;
    const custom = label.trim() && !unsafeSubagentText.test(label) ? label : undefined;
    let name = custom || (row.email && !unsafeSubagentText.test(row.email) ? row.email : null);
    if (!name && row.authMode === 'apiKey') {
      const url = row.origin && URL.canParse(row.origin) ? new URL(row.origin) : null;
      name = url && /^https?:$/.test(url.protocol) && url.origin === row.origin ? `API Key · ${url.host}` : 'API Key';
    }
    return { backend: family, id, label: name || id, group: family, subscription: false };
  },
};
