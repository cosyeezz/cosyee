// Kiro 账号余额快照采集：
// - Kiro 账号走 Claude 后端，accountKind='kiro'；
// - 只记录共享采集器已接纳的余额，不负责触发查询。
import type { KiroBalance } from '@cosyee/shared';
import { ledger } from '../sink.js';
import { clampPercent } from './common.js';


/** 将 KiroBalance 写入账本 monthly 快照（windowMs=null，由账本核心按 resetsAt 往前推一个自然月） */
export function recordKiroBalanceSnapshot(
  accountId: string,
  bal: KiroBalance | null | undefined,
  at: number = Date.now(),
  source: 'event' | 'probe' = 'probe',
): void {
  try {
    if (!bal) return;
    const used = typeof bal.used === 'number' && Number.isFinite(bal.used) && bal.used >= 0 ? bal.used : 0;
    const limit = typeof bal.limit === 'number' && Number.isFinite(bal.limit) && bal.limit >= 0 ? bal.limit : 0;
    const percent = limit > 0 ? clampPercent((used / limit) * 100) : 0;
    const resetsAt = typeof bal.resetsAt === 'number' && Number.isFinite(bal.resetsAt) && bal.resetsAt > 0
      ? Math.round(bal.resetsAt)
      : null;
    ledger.snapshot({
      backend: 'claude',
      account: accountId,
      accountKind: 'kiro',
      kind: 'monthly',
      group: null,
      at,
      percent,
      resetsAt,
      windowMs: null,
      source,
      used,
      limit,
    });
  } catch { /* 绝不影响正常请求 */ }
}
