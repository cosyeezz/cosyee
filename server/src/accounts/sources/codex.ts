import { quotaStatus, type AccountSource } from './types.js';
import type { CodexQuota, CodexQuotaWindow } from '@cosyee/shared';
import { codexQuotaToUnified } from '../quota.js';
import { unavailableQuota } from './types.js';
import { check, list, nullable, percent, record, text, time } from './validation.js';

function codexWindow(value: CodexQuotaWindow): CodexQuotaWindow {
  record(value);
  return {
    ...(value.rejected === true && { rejected: true }),
    usedPercent: value.usedPercent === null && value.rejected === true ? null : percent(value.usedPercent!), windowMins: nullable(value.windowMins, time),
    resetsAt: nullable(value.resetsAt, time),
  };
}
function codexQuota(value: CodexQuota): CodexQuota {
  const groups = list(value.groups, g => {
    const primary = nullable(g.primary, codexWindow);
    const secondary = nullable(g.secondary, codexWindow);
    check(primary || secondary);
    const group: CodexQuota['groups'][number] = { limitId: text(g.limitId), primary, secondary };
    if (g.limitName !== undefined) group.limitName = nullable(g.limitName, text);
    return group;
  });
  const result: CodexQuota = { groups, fetchedAt: time(value.fetchedAt) };
  if (value.planType !== undefined) result.planType = nullable(value.planType, text);
  return result;
}
export const codex: AccountSource<'codex'> = {
  family: 'codex',
  localDefault: { hideable: true }, unlogged: 'exclude', perPlace: true, resetProbe: true,
  authModes: ['chatgpt', 'apiKey'],
  maskQuota: o => o.authMode === 'apiKey' || o.login.status === 'loggedOut',
  parseQuota(value) {
    record(value);
    check('groups' in value && 'fetchedAt' in value);
    return codexQuota(value);
  },
  project({ common, observation: o, now }) {
    const family = codex.family;
    const probe = o.resetProbe ? { resetProbe: o.resetProbe } : {};
    const email = o.email ?? null;
    const quota = codex.maskQuota!(o) ? unavailableQuota : o.quota;
    return {
      ...common, family, email, quota: quotaStatus(quota), planType: o.planType ?? null,
      unifiedQuota: o.authMode === 'apiKey' ? { family, windows: [], sampledAt: null, unavailableReason: 'unsupported' }
        : codexQuotaToUnified(quota.value as CodexQuota | null, now),
      authMode: o.authMode === 'account' ? null : o.authMode ?? null, ...probe,
    };
  },
  ledgerName: row => row.email,
  delegate(row, fallback) {
    const { family, id, label } = row;
    return { backend: family, id, label: label || row.email || fallback, group: family,
      ...(row.authMode ? { subscription: row.authMode === 'chatgpt' } : {}) };
  },
};
