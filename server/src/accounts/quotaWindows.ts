// 账号额度接口（GET /api/accounts/quota）把 Kiro / CodeBuddy 的额度换算成订阅账号同款的 UsageInfo，
// 前端换号弹框、账户菜单可以用同一套窗口渲染。纯函数，委托给 accounts/quota.ts。
import type { CodeBuddyAccountEntry, KiroBalance, UsageInfo } from '@cosyee/shared';
import { clampQuotaPercent, dropExpiredQuotaWindows, quotaSeverity } from '@cosyee/shared';
import { codebuddyQuotaToUnified, kiroQuotaToUnified, unifiedToUsageInfo } from './quota.js';

/** Kiro 月额度：一个「本月」窗口；没有总额度（limit ≤ 0）无从换算，返回 null */
export function kiroUsage(bal: KiroBalance | null | undefined, now: number): UsageInfo | null {
  return unifiedToUsageInfo(kiroQuotaToUnified(bal, now), now);
}

/**
 * CodeBuddy 主代理账号：积分窗口（与前端 creditBriefWindow 同口径：有今日切片取切片，否则取积分总量）
 * + 未过期的按模型观测额度。两者都没有返回 null。
 */
export function codebuddyUsage(entry: Pick<CodeBuddyAccountEntry, 'credits' | 'quota'> | null | undefined, now: number): UsageInfo | null {
  const snapshot = codebuddyQuotaToUnified(entry, now, { mode: 'brief' });
  // 到点的模型观测不进额度看板；到点的今日切片仍由调用方用 dropExpiredWindows 去掉
  const windows = snapshot.windows
    .filter((w) => w.kind !== 'scoped' || w.unavailableReason !== 'expired')
    .map((w) => {
      // 看板接口一直给整数百分比
      const usedPercent = clampQuotaPercent(w.usedPercent ?? 0);
      return { ...w, usedPercent, severity: quotaSeverity(usedPercent) };
    });
  return unifiedToUsageInfo({ ...snapshot, windows }, now);
}

/** 去掉重置时间已过（≤ now）的窗口：已重置的额度旧百分比不再可信 */
export function dropExpiredWindows(info: UsageInfo | null, now: number): UsageInfo | null {
  if (!info) return null;
  return { ...info, limits: dropExpiredQuotaWindows(info.limits ?? [], now) };
}
