import type { EngineRegistry } from '../contract.js';

// 迟到的绑定可能还没有会话号。按注册中心收集，避免多个运行时互等。
const cleanups = new WeakMap<EngineRegistry, Set<Promise<unknown>>>();
export function trackCleanup(registry: EngineRegistry, work: Promise<unknown>) {
  let pending = cleanups.get(registry);
  if (!pending) cleanups.set(registry, pending = new Set());
  pending.add(work);
  const done = () => pending.delete(work);
  void work.then(done, done);
}

export async function drainCleanup(registry: EngineRegistry, timeoutMs: number) {
  const pending = cleanups.get(registry);
  if (!pending?.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); });
  try {
    while (pending.size && await Promise.race([deadline, Promise.allSettled([...pending])])) { /* 收尾可能再登记关闭 */ }
  } finally { clearTimeout(timer); }
}

export function raceAbort<T>(work: Promise<T>, signal: AbortSignal, reason: () => unknown, cancelled?: () => void) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      reject(reason());
      cancelled?.();
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    void work.then(value => {
      signal.removeEventListener('abort', abort);
      resolve(value);
    }, error => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}
