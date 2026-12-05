// 账号额度接口（GET /api/accounts/quota）把 Kiro / CodeBuddy 的额度换算成订阅账号同款的 UsageInfo，
// 前端换号弹框、账户菜单可以用同一套窗口渲染。纯函数，调用方负责取数据。
import type { CodeBuddyAccountEntry, KiroBalance, UsageInfo, UsageLimit, UsageSeverity } from '@cosyee/shared';

const severityOf = (percent: number): UsageSeverity => (percent >= 90 ? 'critical' : percent >= 75 ? 'warning' : 'normal');

const clampPercent = (n: number): number => Math.max(0, Math.min(100, Math.round(n)));

/** Kiro 月额度：一个「本月」窗口；没有总额度（limit ≤ 0）无从换算，返回 null */
export function kiroUsage(bal: KiroBalance | null | undefined, now: number): UsageInfo | null {
  if (!bal || !(bal.limit > 0)) return null;
  const percent = clampPercent((bal.used / bal.limit) * 100);
  return {
    limits: [{ kind: 'scoped', model: '本月', percent, severity: severityOf(percent), resetsAt: bal.resetsAt ?? null }],
    at: now,
  };
}

/**
 * CodeBuddy 主代理账号：积分窗口（与前端 creditBriefWindow 同口径：有今日切片取切片，否则取积分总量）
 * + 未过期的按模型观测额度。两者都没有返回 null。
 */
export function codebuddyUsage(entry: Pick<CodeBuddyAccountEntry, 'credits' | 'quota'> | null | undefined, now: number): UsageInfo | null {
  if (!entry) return null;
  const limits: UsageLimit[] = [];
  const c = entry.credits;
  const slice = (c?.groups ?? []).find((g) => g.kind.startsWith('slice') && g.total > 0);
  if (slice) {
    const percent = clampPercent((slice.used / slice.total) * 100);
    limits.push({ kind: 'scoped', model: '今日', percent, severity: severityOf(percent), resetsAt: slice.resetsAt ?? null });
  } else if (c && c.total && c.total > 0) {
    const percent = clampPercent(((c.used ?? 0) / c.total) * 100);
    limits.push({ kind: 'scoped', model: '积分', percent, severity: severityOf(percent), resetsAt: null });
  }
  for (const q of entry.quota ?? []) {
    if (q.resetAt !== null && q.resetAt <= now) continue;
    const percent = clampPercent(q.percent);
    limits.push({ kind: 'scoped', model: q.model, percent, severity: severityOf(percent), resetsAt: q.resetAt });
  }
  return limits.length ? { limits, at: now } : null;
}

/** 去掉重置时间已过（≤ now）的窗口：已重置的额度旧百分比不再可信 */
export function dropExpiredWindows(info: UsageInfo | null, now: number): UsageInfo | null {
  if (!info) return null;
  return { ...info, limits: (info.limits ?? []).filter((l) => l.resetsAt === null || l.resetsAt === undefined || l.resetsAt > now) };
}
