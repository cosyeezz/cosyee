import { setupIssueOf, type EngineError, type RunStatus, type StopInfo } from '@cosyee/shared';
import type { RunnerStopInfo } from '../../claude/runnerTypes.js';
import { MAX_AUTO_RETRIES, RATE_LIMIT_BUFFER_MS, RATE_LIMIT_FALLBACK_MS, transientRetryDelay } from '../../stops.js';

const CONCURRENCY_BACKOFF_MS = [5_000, 10_000, 20_000, 30_000];

// mainEngine.stop：只处理错误事件，正常 interrupted 结果不走这里。
export function classifyEngineStop(error: EngineError): RunnerStopInfo {
  const limited = error.code === 'QUOTA_EXCEEDED' || error.code === 'RATE_LIMITED';
  return {
    kind: error.code === 'CONCURRENCY_LIMITED' && error.retryable ? 'concurrency'
      : limited ? 'rate_limit' : error.code === 'CANCELLED' ? 'interrupted'
      : error.retryable && error.code !== 'TRANSPORT_LOST' ? 'transient' : 'fatal',
    reason: `[${error.code}] ${error.message}`,
    resetsAt: error.retryAt && Math.ceil(error.retryAt / 1000),
    setup: setupIssueOf(error),
  };
}

// 账号建议、目录和压缩占用由调用方处理。
export function scheduleStop(event: RunnerStopInfo, previous: StopInfo | null, now: number): StopInfo {
  const attempts = previous?.state === 'retrying' ? previous.attempts : 0;
  const { kind, reason, resetsAt, setup } = event;
  const base = { kind, reason, attempts, at: now, ...(setup && { setup }) };
  if (kind === 'fatal') return { ...base, state: 'stopped' };
  if (kind === 'concurrency') {
    const delay = CONCURRENCY_BACKOFF_MS[attempts];
    if (delay === undefined) return { ...base, state: 'gave_up' };
    // 服务端给出的最早重试时间也要错峰，不能走额度重置的无限重试分支。
    const earliest = resetsAt !== undefined && Number.isFinite(resetsAt) ? resetsAt * 1000 : 0;
    const retryAt = Math.max(now + delay, earliest) + Math.floor(Math.random() * 1_000);
    return { ...base, state: 'waiting', retryAt };
  }
  // 已过期的正数仍然有效，且不受三次上限限制。
  if (kind === 'rate_limit' && resetsAt !== undefined && Number.isFinite(resetsAt) && resetsAt > 0) {
    return { ...base, state: 'waiting', resetsAt, retryAt: resetsAt * 1000 + RATE_LIMIT_BUFFER_MS };
  }
  if (attempts >= MAX_AUTO_RETRIES) return { ...base, state: 'gave_up' };
  const delay = kind === 'rate_limit' ? RATE_LIMIT_FALLBACK_MS : transientRetryDelay(attempts);
  return { ...base, state: 'waiting', retryAt: now + delay };
}

export interface RetryFacts {
  /** 每次写入停止记录都换操作号；用户新发或取消时使原号失效。 */
  expectedOperation: StopInfo;
  currentOperation: StopInfo | null;
  stop: StopInfo | null;
  paused?: boolean; // 全局关闭、排空、暂扣或关闭代次已变
  newMessage?: boolean;
  handingOff?: boolean;
  retrying?: boolean;
  draining?: boolean;
  holding?: boolean;
  compacting?: boolean;
  switching?: boolean;
  engine?: RunStatus;
  pending?: boolean;
  prompt?: boolean;
  delegate?: boolean;
  background?: boolean;
  unavailable?: boolean;
  purging?: boolean;
  blockedDelivery?: boolean;
}

export function due(s: Readonly<StopInfo>, now: number) {
  return s.state === 'waiting' && typeof s.retryAt === 'number' && s.retryAt <= now && !(s.error && s.retryAt <= s.at);
}

export function idleForRetry(f: Partial<RetryFacts>) {
  return !(f.handingOff || f.draining || f.holding || f.compacting || f.switching || (f.engine && f.engine !== 'idle') ||
    f.pending || f.prompt || f.delegate || (f.background && f.stop?.kind !== 'concurrency'));
}

// 异步让出后用新事实重算。
export function dueRetry(f: RetryFacts, now: number) {
  const s = f.stop;
  if (f.paused || f.newMessage || f.expectedOperation !== f.currentOperation || !s || !due(s, now)) return 'skip';
  if (f.handingOff || f.retrying) return 'skip';
  const action = s.kind === 'rate_limit' ? s.onReset : undefined;
  // 交接只登记，不要求先等到普通重试空闲。
  if (action === 'handoff') return f.unavailable ? 'unavailable' : 'handoff';
  if (!idleForRetry(f)) return 'skip';
  if (f.unavailable) return 'unavailable';
  if (action === 'compact' || action === 'switch') return action;
  if (f.purging) return 'skip';
  return f.blockedDelivery ? 'settle-delivery' : 'retry';
}

// 仅在确认操作仍有效、实际执行时累计次数。
export function retryAttempt(stop: StopInfo, cwd: string | undefined, now: number): StopInfo {
  const { kind, reason, attempts, retryAt, resetsAt } = stop;
  if (!cwd) return { kind, reason, attempts, at: now, state: 'gave_up' };
  return {
    kind, reason, cwd, at: now, state: 'retrying', attempts: attempts + 1,
    ...(retryAt !== undefined && { retryAt }), ...(resetsAt !== undefined && { resetsAt }),
  };
}
