// Antigravity（agy）额度快照：AgyAccounts 每次拿到新额度（活委派进程的 language server 或后台探测）时写入账本。
import type { AgyQuota } from '@cosyee/shared';
import { classifyAgyWindow } from '@cosyee/shared';
import { ledger } from '../sink.js';
import { clampPercent } from './common.js';

/** 将 RetrieveUserQuotaSummary 解析出的 AgyQuota 写入账本快照 */
export function recordAgyQuotaSnapshot(
  accountId: string,
  quota: AgyQuota | null | undefined,
  source: 'event' | 'probe' = 'probe',
): void {
  try {
    if (!quota) return;
    const at = typeof quota.at === 'number' && Number.isFinite(quota.at) ? quota.at : Date.now();
    for (const g of quota.groups) {
      for (const b of g.buckets) {
        if (b.percent === null) continue;
        const cls = classifyAgyWindow(b.window);
        if (cls.kind === 'scoped' || cls.windowMs === null) continue;
        ledger.snapshot({
          backend: 'agy',
          account: accountId,
          accountKind: 'subscription',
          kind: cls.kind,
          group: g.name || null,
          at,
          percent: clampPercent(b.percent),
          resetsAt: b.resetsAt,
          windowMs: cls.windowMs,
          source,
        });
      }
    }
  } catch { /* 绝不影响正常请求 */ }
}
