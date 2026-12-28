import { quotaStatus, type AccountSource } from './types.js';
import type { AgyQuota } from '@cosyee/shared';
import { agyQuotaToUnified } from '../quota.js';
import { check, list, nullable, percent, record, severity, text, time } from './validation.js';

function agyQuota(value: AgyQuota): AgyQuota {
  return {
    at: time(value.at),
    groups: list(value.groups, g => ({
      name: text(g.name),
      buckets: list(g.buckets, b => ({
        ...(b.rejected === true && { rejected: true }),
        window: text(b.window), percent: b.percent === null && b.rejected === true ? null : percent(b.percent!), severity: severity(b.severity),
        resetsAt: nullable(b.resetsAt, time),
      }), 1, 32),
    })),
  };
}
export const agy: AccountSource<'agy'> = {
  family: 'agy',
  resetProbe: true,
  parseQuota(value) {
    record(value);
    check('groups' in value && 'at' in value);
    return agyQuota(value);
  },
  project({ common, observation: o, now }) {
    const family = agy.family;
    const probe = o.resetProbe ? { resetProbe: o.resetProbe } : {};
    const email = o.email ?? null;
    const quota = quotaStatus(o.quota);
    return { ...common, family, email, quota, ...probe, unifiedQuota: agyQuotaToUnified(o.quota.value as AgyQuota | null, now) };
  },
  ledgerName: row => row.email,
  delegate(row, fallback) {
    const { family, id, label } = row;
    return { backend: family, id, label: label || row.email || fallback, group: family, subscription: true };
  },
};
