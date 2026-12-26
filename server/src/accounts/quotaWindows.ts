// 账号额度接口（GET /api/accounts/quota）把 Kiro / CodeBuddy 的额度换算成订阅账号同款的 UsageInfo，
// 前端换号弹框、账户菜单可以用同一套窗口渲染。纯函数，委托给 accounts/quota.ts。
import type { CodeBuddyAccountEntry, KiroBalance, UsageInfo } from '@cosyee/shared';
import { dropExpiredQuotaWindows } from '@cosyee/shared';
import { codebuddyQuotaToUnified, kiroQuotaToUnified, unifiedToUsageInfo } from './quota.js';

/** Kiro 月额度：一个「本月」窗口；没有总额度（limit ≤ 0）无从换算，返回 null */
export function kiroUsage(bal: KiroBalance | null | undefined, now: number): UsageInfo | null {
  // 保持原行为：kiroUsage 本身不过滤已过期重置时间，由调用方 dropExpiredWindows 统一处理
  const snap = kiroQuotaToUnified(bal, -Infinity, { sampledAt: now });
  return unifiedToUsageInfo(snap, now);
}

/**
 * CodeBuddy 主代理账号：积分窗口（与前端 creditBriefWindow 同口径：有今日切片取切片，否则取积分总量）
 * + 未过期的按模型观测额度。两者都没有返回 null。
 */
export function codebuddyUsage(entry: Pick<CodeBuddyAccountEntry, 'credits' | 'quota'> | null | undefined, now: number): UsageInfo | null {
  const snap = codebuddyQuotaToUnified(entry, now, { mode: 'brief' });
  return unifiedToUsageInfo(snap, now);
}

/** 去掉重置时间已过（≤ now）的窗口：已重置的额度旧百分比不再可信 */
export function dropExpiredWindows(info: UsageInfo | null, now: number): UsageInfo | null {
  if (!info) return null;
  return { ...info, limits: dropExpiredQuotaWindows(info.limits ?? [], now) };
}
