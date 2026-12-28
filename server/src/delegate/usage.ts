import { cosyeeUsageEvent, type CachePoint, type LedgerBackend, type LedgerAccountKind } from '@cosyee/shared';
import { isLedgerBackend, recordDelegateUsage } from '../ledger/collect/delegate.js';
import type { Json } from '../engine/shared/jsonLines.js';
import { contextTokensOf } from './format.js';
import { addUsage } from './job.js';
import type { Gen, Job } from './jobTypes.js';
import { delegateToolId } from './progress.js';
import type { RoutingOptions } from './routing.js';

export interface UsageHost {
  options: Pick<RoutingOptions, 'sessionId' | 'accountKind'>;
  job: Job;
  gen: Gen;
  toolUseId: string;
  progress: Job['progress'];
  now(): number;
  markRunning(): void;
  live(): boolean;
  emit(events: Json[]): void;
}

interface UsageSource {
  backendId: string;
  accountId: string;
  sessionId: string;
  effort: string | null;
}

export function resolveAccountKind(options: UsageHost['options'], backend: LedgerBackend, id: string): LedgerAccountKind {
  try {
    return options.accountKind?.(backend, id) ?? 'subscription';
  } catch {
    return 'subscription';
  }
}

/** 压缩只更新最近上下文；正常请求还统计峰值，再由调用方判断提醒和打断。 */
export function handleUsage(
  host: UsageHost, source: UsageSource, point: CachePoint, win: number | null,
  onRequest?: (tokens: number | undefined) => void, extra?: { reasoning?: number }, writable?: () => boolean,
): void {
  const { job, gen, options, toolUseId } = host;
  const { backendId, accountId, sessionId, effort } = source;
  const at = point.at ?? host.now();
  // 换代后迟到的点仍按原尝试入账。
  if (isLedgerBackend(backendId)) {
    try {
      recordDelegateUsage(point, {
        backend: backendId, account: accountId, accountKind: resolveAccountKind(options, backendId, accountId),
        session: options.sessionId ?? null, agent: job.agent.name, toolUseId: toolUseId || null,
        backendSessionId: sessionId || null, effort, ...(extra ? { reasoning: extra.reasoning } : {}), at,
      });
    } catch { /* 采集失败不影响输出 */ }
  }
  if (writable ? !writable() : job.gen !== gen) return;
  host.markRunning();
  addUsage(job, point);
  const tokens = contextTokensOf(point);
  if (tokens !== undefined) {
    job.lastContextTokens = tokens;
    if (onRequest && (gen.peakContextTokens === undefined || tokens > gen.peakContextTokens)) gen.peakContextTokens = tokens;
  }
  onRequest?.(tokens);
  if (!host.progress || !host.live()) return;
  const mapped: CachePoint = {
    ...point,
    ...(point.tools?.length ? { tools: point.tools.map((id) => delegateToolId(toolUseId, id)) } : {}),
    at,
  };
  host.emit([cosyeeUsageEvent(toolUseId, mapped, win ?? undefined)]);
}
