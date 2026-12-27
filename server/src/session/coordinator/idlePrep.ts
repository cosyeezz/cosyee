import { quotaSeverity, type IdleCompactSettings } from '@cosyee/shared';
import type { Trigger } from '../types.js';

const minute = 60_000;
const hour = 60 * minute;

interface IdleFacts {
  settings: IdleCompactSettings;
  contextTokens: number | null;
  confirmedOneHour: boolean;
  // 最后一个用户可见回合的落库事实，内部整理轮不重置空闲计时。
  lastTurn: { id: string; endedAt: number } | null;
  // 开始尝试前即持久化，失败、被中断也不清除。
  attemptedTurnId: string | null;
  queued: boolean;
  waitingUser: boolean;
  runningDelegates: boolean;
  runningCommands: boolean;
  pendingDelivery: boolean;
  occupied: boolean;
  environment: 'local' | 'vm-running' | 'vm-stopped';
  accountDisabled: boolean;
  loginRequired: boolean;
  quotaUsedPercent: number | null;
}

export function shouldPrepareIdle(now: number, facts: IdleFacts): boolean {
  const { settings, contextTokens, lastTurn, quotaUsedPercent } = facts;
  if (!settings.enabled || contextTokens === null || !Number.isFinite(contextTokens) || contextTokens < settings.minTokens || !facts.confirmedOneHour) return false;
  if (!lastTurn || facts.attemptedTurnId === lastTurn.id) return false;
  const idle = now - lastTurn.endedAt;
  if (!(idle >= 50 * minute && idle < hour)) return false;
  if (facts.queued || facts.waitingUser || facts.runningDelegates || facts.runningCommands || facts.pendingDelivery || facts.occupied) return false;
  if (facts.environment === 'vm-stopped' || facts.accountDisabled || facts.loginRequired) return false;
  // 自动整理会消耗额度，未知时不能当作零用量。
  return quotaUsedPercent !== null && Number.isFinite(quotaUsedPercent) && quotaUsedPercent >= 0
    && quotaSeverity(quotaUsedPercent) === 'normal';
}

interface ReminderFacts {
  by: Trigger['by'];
  lastCacheWriteAt: number | null;
  lastTurnId: string | null;
  // 仅传入已完整保存、未作废的闲置说明所对应的回合。
  preparedTurnId: string | null;
}

export function shouldRemindExpired(now: number, facts: ReminderFacts): boolean {
  return facts.by === 'user' && facts.preparedTurnId !== null && facts.preparedTurnId === facts.lastTurnId
    && facts.lastCacheWriteAt !== null && now - facts.lastCacheWriteAt >= hour;
}
