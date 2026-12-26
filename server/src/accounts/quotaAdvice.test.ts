import type { UnifiedQuotaWindow } from '@cosyee/shared';
import { expect, it } from 'vitest';
import { suggestAccountByQuota } from './quotaAdvice.js';

const now = 1000;
const weekly: UnifiedQuotaWindow = {
  key: 'weekly', kind: 'weekly', label: '本周', usedPercent: 42, resetsAt: null,
  sampledAt: 1, severity: 'normal', rejected: false, unavailableReason: null,
};
const candidate = (id: string, ...windows: UnifiedQuotaWindow[]) => ({ id, canRun: true, querySucceeded: true, windows });

it('排除自己、不可用和最近查询失败的账号，即使还有旧值', () => {
  expect(suggestAccountByQuota('a', [candidate('a', weekly), { ...candidate('b', weekly), canRun: false },
    { ...candidate('c', weekly), querySucceeded: false }], now)).toBeNull();
});

it('任一窗口明确拒绝，即使用量只有 42% 也不推荐', () => {
  expect(suggestAccountByQuota('a', [candidate('b', weekly, { ...weekly, rejected: true })], now)).toBeNull();
});

it.each([null, NaN, Infinity, -1, 101])('任一窗口百分比无效就不推荐：%s', usedPercent => {
  expect(suggestAccountByQuota('a', [candidate('b', weekly, { ...weekly, usedPercent })], now)).toBeNull();
});

it('忽略刚重置和不可用窗口，过滤后没有窗口就不推荐', () => {
  const expired = { ...weekly, resetsAt: now, rejected: true };
  const unavailable = { ...weekly, usedPercent: null, unavailableReason: 'invalid_limit' as const };
  expect(suggestAccountByQuota('a', [candidate('b', expired, unavailable)], now)).toBeNull();
  expect(suggestAccountByQuota('a', [candidate('b', expired, unavailable, { ...weekly, resetsAt: now + 1 })], now))
    .toEqual({ account: 'b', remainPct: 58 });
});

it('按最紧窗口的剩余量取整，选余量最多的，同分取先出现的', () => {
  expect(suggestAccountByQuota('a', [candidate('b', weekly, { ...weekly, usedPercent: 85 }),
    candidate('c', { ...weekly, usedPercent: 42.5 }), candidate('d', weekly)], now))
    .toEqual({ account: 'c', remainPct: 58 });
});

it('剩余取整为零就不推荐，已用为零时可推荐', () => {
  expect(suggestAccountByQuota('a', [candidate('b', { ...weekly, usedPercent: 99.6 })], now)).toBeNull();
  expect(suggestAccountByQuota('a', [candidate('b', { ...weekly, usedPercent: 0 })], now))
    .toEqual({ account: 'b', remainPct: 100 });
});
