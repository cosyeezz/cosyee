import { AsyncLocalStorage } from 'node:async_hooks';

// 仅 LocalEngine.open 第一行同步读取后立即退出上下文，避免内部懒建长生命周期资源继承取消信号。
const opening = new AsyncLocalStorage<AbortSignal>();
export function withOpenSignal<T>(signal: AbortSignal, fn: () => T) {
  return opening.run(signal, fn);
}
export function withoutOpenSignal<T>(fn: () => T) {
  return opening.exit(fn);
}
export function currentOpenSignal() { return opening.getStore(); }
