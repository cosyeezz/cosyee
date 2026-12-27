import { expect, it } from 'vitest';
import { IDLE_COMPACT_DEFAULT } from '@cosyee/shared';
import { shouldPrepareIdle, shouldRemindExpired } from './idlePrep.js';

const endedAt = 123456789;
const minute = 60_000;
const now = endedAt + 50 * minute;
const ready: Parameters<typeof shouldPrepareIdle>[1] = {
  settings: IDLE_COMPACT_DEFAULT, contextTokens: 50_000, confirmedOneHour: true,
  lastTurn: { id: 'turn', endedAt }, attemptedTurnId: null,
  queued: false, waitingUser: false, runningDelegates: false, runningCommands: false,
  pendingDelivery: false, occupied: false, environment: 'local', accountDisabled: false,
  loginRequired: false, quotaUsedPercent: 74.99,
};

it.each([[50 * minute - 1, false], [50 * minute, true], [60 * minute - 1, true], [60 * minute, false], [61 * minute, false]] as const)(
  '重启后按回合结束落库时间算，空闲 %i 毫秒 → %s', (elapsed, expected) => {
    expect(shouldPrepareIdle(endedAt + elapsed, JSON.parse(JSON.stringify(ready)))).toBe(expected);
  });

it.each(['queued', 'waitingUser', 'runningDelegates', 'runningCommands', 'pendingDelivery', 'occupied',
  'accountDisabled', 'loginRequired'] as const)('%s 单独阻止整理', key => {
  expect(shouldPrepareIdle(now, { ...ready, [key]: true })).toBe(false);
});

it.each([
  { settings: { enabled: false, minTokens: 50_000 } }, { settings: { enabled: true, minTokens: 50_001 } },
  { contextTokens: 49_999 }, { contextTokens: null }, { contextTokens: Infinity }, { confirmedOneHour: false }, { lastTurn: null },
  { environment: 'vm-stopped' }, { quotaUsedPercent: 75 }, { quotaUsedPercent: 100 },
  { quotaUsedPercent: null }, { quotaUsedPercent: NaN },
] as const)('缺少条件 %j 不整理', patch => {
  expect(shouldPrepareIdle(now, { ...ready, ...patch })).toBe(false);
});

it('运行中的虚拟机可以整理；尝试即记回合号，失败重启不补，下一回合重新计时', () => {
  const vm = { ...ready, environment: 'vm-running' } as const;
  expect(shouldPrepareIdle(now, vm)).toBe(true);
  const attempted = { ...vm, attemptedTurnId: 'turn' };
  expect(shouldPrepareIdle(now + 1, JSON.parse(JSON.stringify(attempted)))).toBe(false);
  const next = { ...attempted, lastTurn: { id: 'next', endedAt: now } };
  expect(shouldPrepareIdle(now, next)).toBe(false);
  expect(shouldPrepareIdle(now + 50 * minute, next)).toBe(true);
});

const reminder = { by: 'user', lastCacheWriteAt: now, lastTurnId: 'turn', preparedTurnId: 'turn' } as const;
const expiry = now + 60 * minute;
it('从最后一次缓存写入起满一小时才提醒，不按空闲起点', () => {
  expect(shouldRemindExpired(expiry - 1, reminder)).toBe(false);
  expect(shouldRemindExpired(expiry, reminder)).toBe(true);
  expect(shouldRemindExpired(expiry + 1, reminder)).toBe(true);
  expect(shouldRemindExpired(expiry, { ...reminder, lastCacheWriteAt: null })).toBe(false);
});

it('没有有效说明或已有新回合直接发送', () => {
  expect(shouldRemindExpired(expiry, { ...reminder, preparedTurnId: null })).toBe(false);
  expect(shouldRemindExpired(expiry, { ...reminder, lastTurnId: 'next' })).toBe(false);
  expect(shouldRemindExpired(expiry, { ...reminder, lastTurnId: null, preparedTurnId: null })).toBe(false);
});

it.each(['schedule', 'peer', 'tool', 'system'] as const)('%s 不弹过期提醒', by => {
  expect(shouldRemindExpired(expiry, { ...reminder, by })).toBe(false);
});
