// CodeBuddy 额度快照：委派过程里 _meta.usage.quota 每次报出按模型的已用百分比时写入账本。
// CodeBuddy 的额度按模型独立计，各账号 / 模型的重置时刻固定但不在零点（实测 07:04、11:01、16:03、23:35 等，跨度约 22–30 小时），
// 以 reset_at 为准；这里用 scoped + group = 计费模型名 + 24 小时窗口表达。
import type { CodeBuddyQuota } from '../../engine/adapters/codebuddy/requestUsage.js';
import { ledger } from '../sink.js';
import { clampPercent } from './common.js';

export const CODEBUDDY_QUOTA_WINDOW_MS = 24 * 60 * 60 * 1000;

/** 将 CodeBuddy 报出的按模型额度写入账本快照 */
export function recordCodeBuddyQuotaSnapshot(
  accountId: string,
  quota: CodeBuddyQuota | null | undefined,
  at: number = Date.now(),
): void {
  try {
    if (!quota || !accountId) return;
    ledger.snapshot({
      backend: 'codebuddy',
      account: accountId,
      accountKind: 'subscription',
      kind: 'scoped',
      group: quota.model || null,
      at,
      percent: clampPercent(quota.percent),
      resetsAt: quota.resetAt,
      windowMs: CODEBUDDY_QUOTA_WINDOW_MS,
      source: 'event',
    });
  } catch { /* 绝不影响正常请求 */ }
}
