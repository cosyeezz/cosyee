import { quotaStatus, type AccountSource } from './types.js';
import { isDeepStrictEqual } from 'node:util';
import type { CodeBuddyCredits, CodeBuddyQuotaObserved } from '@cosyee/shared';
import { buddyQuota } from '../quota.js';
import { check as validatePatch } from '../account-migration.js';
import { amount, check, list, nullable, percent, record, text, time } from './validation.js';

function credits(value: CodeBuddyCredits): CodeBuddyCredits {
  record(value);
  const result: CodeBuddyCredits = {
    at: time(value.at), credits: amount(value.credits),
    groups: list(value.groups, g => {
      const group: CodeBuddyCredits['groups'][number] = {
        kind: g.kind.startsWith('slice:') ? `slice:${text(g.kind.slice(6))}` : text(g.kind),
        name: text(g.name), total: amount(g.total), used: amount(g.used), remain: amount(g.remain),
      };
      if (g.resetsAt !== undefined) group.resetsAt = time(g.resetsAt);
      if (g.expiresAt !== undefined) group.expiresAt = time(g.expiresAt);
      if (g.expiringCredits !== undefined) group.expiringCredits = amount(g.expiringCredits);
      return group;
    }, 0),
  };
  if (value.planName !== undefined) result.planName = text(value.planName);
  for (const key of ['total', 'used', 'today', 'yesterday'] as const) {
    if (value[key] !== undefined) result[key] = amount(value[key]);
  }
  return result;
}

// 被动上报可能只带一个计费模型。各模型按自己的 at 更新，不能借另一个模型的时间回滚。
function observedModels(old: CodeBuddyQuotaObserved[], items: CodeBuddyQuotaObserved[]): CodeBuddyQuotaObserved[] {
  const models = new Map(old.map(item => [item.model, item]));
  let changed = false;
  for (const item of items) {
    if (item.at <= (models.get(item.model)?.at ?? -1)) continue;
    models.set(item.model, item);
    changed = true;
  }
  check(models.size <= 128);
  return changed ? Array.from(models.values()) : old;
}

export const codebuddy: AccountSource<'codebuddy'> = {
  family: 'codebuddy',
  perPlace: true, parseCredits: credits,
  parseQuota(value, old) {
    check(Array.isArray(value));
    const items = list(value, item => ({
      model: text(item.model), percent: percent(item.percent), resetAt: nullable(item.resetAt, time), at: time(item.at),
    }));
    return observedModels(Array.isArray(old) ? old : [], items);
  },
  patchSource(value) {
    validatePatch(value === 'browser' || value === 'importLocal');
    return value;
  },
  linkedChanged(old, next) {
    return !old || !next || old.place !== next.place || old.removedAt !== next.removedAt ||
      !isDeepStrictEqual(old.observation?.login, next.observation?.login) || old.observation?.nickname !== next.observation?.nickname;
  },
  localCopy: row => (row.source === 'browser' || row.source === 'importLocal') && !row.api,
  checkReference(record, other) {
    // 墓碑也保留来源；缺少绑定编号时不能排除引用。
    if (other.api?.kind === codebuddy.family && (!other.api.codebuddyAccountId || other.api.codebuddyAccountId === record.id)) {
      throw new Error('无法排除主账号对该 CodeBuddy 账号的引用');
    }
  },
  project({ common, observation: o, now, account: a }) {
    const family = codebuddy.family;
    const quota = o.quota.value as CodeBuddyQuotaObserved[] | null;
    return {
      ...common, family, nickname: o.nickname ?? null, source: a.source ?? null,
      quota: quotaStatus(o.quota), credits: quotaStatus(o.credits!),
      unifiedQuota: buddyQuota({ quota: quota ?? undefined, credits: o.credits?.value ?? undefined }, now),
    };
  },
  ledgerName: row => row.nickname,
  delegate(row) {
    const { family, id, label } = row;
    return { backend: family, id, label: label || row.nickname || id, group: family, subscription: true };
  },
};
