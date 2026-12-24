import { AsyncLocalStorage } from 'node:async_hooks';

// 仅 LocalEngine.open 返回前读取：账号闸门等待和模型探测。会话进程不读此信号。
const opening = new AsyncLocalStorage<AbortSignal>();
export function withOpenSignal<T>(signal: AbortSignal, fn: () => T) {
  return opening.run(signal, fn);
}
export function currentOpenSignal() { return opening.getStore(); }
