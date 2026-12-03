// /api/usage 快照包装器：主动查 Claude 订阅额度拿到 UsageInfo 时顺便写入一条账本快照（source='probe'）。
import type { LedgerAccountKind, UsageInfo } from '@cosyee/shared';
import { recordClaudeUsageSnapshot } from './claudeSnapshots.js';

/**
 * 包装 server.ts 的 `/api/usage` 获取函数：
 * 原样透传返回值与异常，但在成功拿到 UsageInfo 时顺便写入一条账本快照（source='probe'）。
 */
export function wrapClaudeUsageFetch(
  accountId: string,
  accountKind: LedgerAccountKind,
  promise: Promise<UsageInfo | null>,
): Promise<UsageInfo | null> {
  if (accountKind !== 'subscription') return promise;
  return promise.then((info) => {
    if (info) recordClaudeUsageSnapshot(info, accountId, accountKind, 'probe');
    return info;
  });
}
