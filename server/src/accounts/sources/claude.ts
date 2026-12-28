import type { AccountSource, Row } from './types.js';
import fs from 'node:fs';
import path from 'node:path';
import { ACCOUNT_KIND_ENGINE, type AccountRow, type DelegateAccountGroup, type SubagentAccountOption, type UsageLimit } from '@cosyee/shared';
import { kirocliHomeRoot, subagentAccountDir } from '../../paths.js';
import type { AccountRecord } from '../database.js';
import { quotaStatus } from './types.js';
import { subscriptionQuota } from '../quota.js';
import { origin, tagOf } from './public-fields.js';
import { codebuddy } from './codebuddy.js';
import { amount, check, choice, invalid, list, nullable, percent, record, severity, text, time } from './validation.js';

function usage(item: UsageLimit): UsageLimit {
  const result: UsageLimit = {
    kind: choice(item.kind, ['session', 'weekly', 'scoped']),
    ...(item.rejected === true && { rejected: true }),
    severity: severity(item.severity), percent: nullable(item.percent, percent), resetsAt: nullable(item.resetsAt, time),
  };
  if (item.model !== undefined) result.model = text(item.model);
  if (item.allowance !== undefined) result.allowance = nullable(item.allowance, percent);
  if (item.shares !== undefined) {
    result.shares = list(item.shares, s => ({ model: text(s.model), percent: percent(s.percent) }), 0);
  }
  return result;
}

export function linkedAccount(row: AccountRecord) {
  if (row.api?.kind === codebuddy.family) return { family: codebuddy.family, id: row.api.codebuddyAccountId };
}

// Claude 网关与源账号的清除要求不同。异常跨族绑定不能按普通目录处理。
export function cleanupRequirement(row: AccountRecord) {
  if (row.api?.kind === 'kiro') return row.family === claude.family ? 'owned' : 'reject';
  if (row.family === codebuddy.family) return row.api ? 'reject' : 'localOnly';
  if (row.api?.kind === codebuddy.family) {
    return row.family === claude.family && row.api.codebuddyAccountId ? 'localOnly' : 'reject';
  }
  return 'ordinary';
}

export function credentialAlias(a: AccountRecord) {
  return a.api?.codebuddyAccountId ?? a.api?.kiroEmail?.toLowerCase() ?? a.identityHash;
}

export function kiroCandidate(row: AccountRow): SubagentAccountOption | undefined {
  if ('kiro' in row && row.kiro) return { backend: 'kirocli', id: row.id, label: row.label || row.id, group: 'kirocli' };
}

export function delegatePoolFor(group: DelegateAccountGroup) {
  return group === ACCOUNT_KIND_ENGINE.kiro ? 'kiro' : group;
}

export const claude: AccountSource<'claude'> = {
  family: 'claude',
  localDefault: { hideable: true }, unlogged: 'exclude', delegateRequiresLogin: true, resetProbe: true,
  parseQuota(value) {
    record(value);
    check('kind' in value);
    record(value.info);
    if (value.kind === claude.family) {
      return { kind: 'claude', info: { at: time(value.info.at), limits: list(value.info.limits, usage) } };
    }
    if (value.kind === 'kiro') {
      const info = value.info;
      return { kind: 'kiro', info: {
        subscription: nullable(info.subscription, text), used: amount(info.used), limit: amount(info.limit),
        resetsAt: nullable(info.resetsAt, time),
      } };
    }
    throw invalid;
  },
  externalUnknown(row) {
    return (!row.api && process.platform === 'darwin') || !!fs.lstatSync(subagentAccountDir(row.id), { throwIfNoEntry: false })
      || !!fs.lstatSync(path.join(kirocliHomeRoot(), row.id), { throwIfNoEntry: false });
  },
  project({ common, observation: o, now, account: { api }, models: modelsByTag, linkedLogin, kiro: getKiro, kiroDefault }) {
    const family = claude.family;
    const probe = o.resetProbe ? { resetProbe: o.resetProbe } : {};
    const { label } = common;
    const row: Omit<Row<'claude'>, 'unifiedQuota'> = {
      ...common, family, name: o.name ?? null, quota: quotaStatus(o.quota),
    };
    if (!api) return { ...row, ...probe, unifiedQuota: subscriptionQuota(row, o.quota.value, now) };
    const tag = tagOf(api);
    if (tag) row.apiTag = tag;
    const custom = !!(api.modelsCustom && api.models);
    const group = !custom && tag ? modelsByTag.get(tag) : undefined;
    const models = group ?? api.models;
    const follows = group ? { followsGroup: true } : {};
    if (api.kind !== 'api') {
      row.modelMap = { custom, source: api.kind, autoUpdates: api.kind === 'kiro', ...follows };
    }
    if (api.kind === 'kiro') {
      const email = api.kiroEmail ?? o.email ?? null;
      row.name = label || email || 'Kiro';
      row.plan = 'Kiro';
      const kiro = getKiro();
      row.kiro = {
        method: api.kiroMethod ?? 'builderId', email, ...kiro.fields,
        ...(models && { models }), ...(custom && { modelsCustom: true }),
        ...(kiroDefault && { kirocliDelegateDefault: true }),
      };
    } else {
      row.api = {
        authType: api.authType ?? 'apiKey', origin: origin(api.origin), ...follows, ...(models && { models }),
      };
      row.name = label || o.name || row.api.origin;
      if (api.kind === codebuddy.family) {
        const buddy = linkedLogin();
        const accountId = api.codebuddyAccountId;
        row.name = label || 'CodeBuddy · ' + (buddy?.nickname || accountId || '');
        row.plan = 'CodeBuddy';
        row.login = buddy?.login ?? { status: 'unknown', checkedAt: null, lastLoginAt: null, expiresAt: null };
        if (accountId) row.codebuddy = { accountId, loggedIn: row.login.status === 'loggedIn' };
      }
    }
    return { ...row, unifiedQuota: subscriptionQuota(row, o.quota.value, now) };
  },
  ledgerName: row => row.name,
  delegate(row, fallback) {
    const { family, id, label } = row;
    return {
      backend: family, id, label: label || row.name || fallback,
      group: row.kiro ? 'kiro' : row.api ? 'api' : 'claude',
    };
  },
};
