import type { ServerResponse } from 'node:http';
import { isAccountDeltaChain, isAccountDeltaEnvelope, type AccountMutationResult } from '@cosyee/shared';
import type { AccountSnapshots } from './accountSnapshotRoute.js';
import { snapshotRead } from './accounts/manageMutations.js';
import { HttpError } from './workspaces.js';

export function writeJson(res: ServerResponse, status: number, s: string): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(s),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(s);
}

function completeDeltas({ revision, delta, deltas }: AccountMutationResult, since: number): AccountMutationResult {
  // 单帧可跨版本，历史链必须从 since 起逐版连续，不能混用两种回执。
  if (delta === null && isAccountDeltaChain(deltas, revision, since)) return { revision, delta, deltas };
  if (deltas === undefined && isAccountDeltaEnvelope(delta) &&
      delta.baseRevision === since && delta.revision === revision) return { revision, delta };
  return { revision, delta: null };
}

// 业务成功后才生成回执。投影服务此时可能已停止，不能让客户端重试已提交的写入。
export function beginAccountMutation(service: Pick<AccountSnapshots, 'revision' | 'result'>, dbRevision: () => number) {
  const since = snapshotRead(() => service.revision());
  if (!Number.isSafeInteger(since) || since < 0) throw new HttpError(503, '账号快照暂不可用');
  function receipt(): AccountMutationResult {
    let committed: number | undefined;
    try {
      const { revision, delta, deltas } = service.result(since);
      if (Number.isSafeInteger(revision) && revision >= since) {
        committed = revision;
        if (service.revision() === revision) return completeDeltas({ revision, delta, deltas }, since);
        committed = undefined;
      }
    } catch { /* 下方从已提交的库读取版本 */ }
    try {
      return { revision: dbRevision(), delta: null };
    } catch {
      if (committed !== undefined) return { revision: committed, delta: null };
      throw new HttpError(503, '账号快照暂不可用');
    }
  }
  return (res: ServerResponse, extra: { value: unknown } | { refreshed?: false; refreshError?: 'vm_not_running' }) => {
    const result = receipt();
    let body: string;
    try {
      body = JSON.stringify({ ...extra, ...result });
    } catch {
      // 帧外层合法也可能含无法序列化的嵌套值。写响应头前整批丢弃，保留业务结果。
      body = JSON.stringify({ ...extra, revision: result.revision, delta: null });
    }
    writeJson(res, 200, body);
  };
}
