import type { AccountSource } from './types.js';
import { piQuotaToUnified } from '../quota.js';
import { check, text } from '../account-migration.js';

export const pi: AccountSource<'pi'> = {
  family: 'pi',
  perPlace: true, unlogged: 'preferLogged', delegateRequiresLogin: true,
  patchAuthType(value) {
    check(value === 'oauth' || value === 'apiKey' || value === 'custom');
    return value;
  },
  patchOrigin(value) {
    if (value === null) return null;
    check(typeof value === 'string' && value.length <= 500 && /^https?:\/\/[^\s\\/@?#%]+\/?$/i.test(value));
    const url = new URL(value);
    return `${url.protocol}//${text(url.host, 255)}`;
  },
  project({ common, observation: o, account: a }) {
    const family = pi.family;
    const email = o.email ?? null;
    return {
      ...common, family, email, quota: { status: 'unavailable', checkedAt: null, fetchedAt: null }, unifiedQuota: piQuotaToUnified(), provider: a.provider!,
      providerName: o.name ?? a.provider!, authType: a.authType!,
    };
  },
  ledgerName: row => row.email,
  delegate(row) {
    const { family, id, label } = row;
    return {
      backend: family, id, label: label || row.email || row.providerName || id, group: family,
      subscription: row.authType === 'oauth',
    };
  },
};
