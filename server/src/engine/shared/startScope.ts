import { AsyncLocalStorage } from 'node:async_hooks';
import type { DriverProcess } from '../contract.js';

export interface Scope {
  signal?: AbortSignal;
  children?: Set<DriverProcess>;
  holdFailedStops?: boolean;
  clean?: (fn: () => Promise<void>, child?: DriverProcess) => void;
}

export const starts = new AsyncLocalStorage<Scope | undefined>();

/** 事件回调和由池独立管理的共享进程不归触发它们的那次启动所有。 */
export function withoutStartAttempt<T>(fn: () => T): T {
  return starts.run(undefined, fn);
}

/** 仅供本地代理取信号，不能把它放进 DriverStart。 */
export function currentStartSignal() {
  return starts.getStore()?.signal;
}
