import { AsyncLocalStorage } from 'node:async_hooks';
import type { DriverStart } from './contract.js';
import { buildSessionSpec } from './spec.js';

// 池中进程可能比请求活得久，只保留标识，不持有整个请求。
const source = new AsyncLocalStorage<{ sessionId: string; parentSessionId: string }>();

export function withDelegateSource<T>({ sessionId, parentSessionId }: { sessionId?: string; parentSessionId?: string }, run: () => T): T {
  return sessionId && parentSessionId ? source.run({ sessionId, parentSessionId }, run) : run();
}

/** 分支续接只改变本次启动的来源，不改委派的持久归属和任务号。 */
export function launchParent(start: Pick<DriverStart, 'kind' | 'sessionId' | 'parent' | 'spec'>) {
  const spec = start.spec ?? buildSessionSpec({
    engine: 'claude',
    mode: start.kind,
    sessionId: start.sessionId,
    cwd: '',
    account: { type: 'claude', machine: 'local', accountId: '' },
    parent: start.parent,
  });
  const request = spec.launch.pool === 'task' ? source.getStore() : undefined;
  return request?.sessionId === start.sessionId && request.parentSessionId !== start.parent?.sessionId
    ? { ...start.parent, sessionId: request.parentSessionId } : start.parent;
}
