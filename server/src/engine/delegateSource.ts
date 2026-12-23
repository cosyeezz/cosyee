import { AsyncLocalStorage } from 'node:async_hooks';
import type { DriverStart } from './contract.js';

// 池中进程可能比请求活得久，只保留标识，不持有整个请求。
const source = new AsyncLocalStorage<{ sessionId: string; parentSessionId: string }>();

export function withDelegateSource<T>({ sessionId, parentSessionId }: { sessionId?: string; parentSessionId?: string }, run: () => T): T {
  return sessionId && parentSessionId ? source.run({ sessionId, parentSessionId }, run) : run();
}

/** 分支续接只改变本次启动的来源，不改委派的持久归属和任务号。 */
export function launchParent({ kind, sessionId, parent }: Pick<DriverStart, 'kind' | 'sessionId' | 'parent'>) {
  const request = kind === 'delegate' ? source.getStore() : undefined;
  return request?.sessionId === sessionId && request.parentSessionId !== parent?.sessionId
    ? { ...parent, sessionId: request.parentSessionId } : parent;
}
