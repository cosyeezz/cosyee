import type { EngineSessionState } from '@cosyee/shared';

export interface RetryIdleInput {
  /** 冷会话可以没有观察者或驱动，已有的队列和待答请求仍然有效。 */
  state?: Pick<EngineSessionState, 'turn' | 'queue' | 'requests' | 'compaction' | 'background'>;
  pendingCards?: number;
  driver?: { alive: boolean; idle: boolean };
  hasBackground(sessionId: string): boolean;
  hasRunningDelegateJobs(sessionId: string): boolean;
  /** 包括临时借号压缩和宿主正在推进的压缩流程。 */
  isCompacting(sessionId: string): boolean;
}

export function isSessionIdleForRetry(sessionId: string, input: RetryIdleInput): boolean {
  const { state, driver } = input;
  if (driver && (!driver.alive || !driver.idle)) return false;
  if (state?.turn || state?.queue.length || state?.requests.length || input.pendingCards) return false;
  if (state?.compaction?.phase === 'running' || input.isCompacting(sessionId)) return false;
  if (state?.background.some(task => task.state === 'running')) return false;
  return !input.hasRunningDelegateJobs(sessionId) && !input.hasBackground(sessionId);
}
