import type { EngineRegistry, EngineSession } from '../contract.js';

// 迟到的绑定可能还没有会话号。按注册中心收集，避免多个运行时互等。
const cleanups = new WeakMap<EngineRegistry, Map<Promise<unknown>, EngineSession | undefined>>();
export function trackCleanup(registry: EngineRegistry, work: Promise<unknown>, releaseOnDispose?: EngineSession) {
  let pending = cleanups.get(registry);
  if (!pending) cleanups.set(registry, pending = new Map());
  pending.set(work, releaseOnDispose);
  const done = () => pending.delete(work);
  void work.then(done, done);
}

export async function drainCleanup(registry: EngineRegistry, timeoutMs: number, release?: (session: EngineSession) => Promise<void>) {
  const pending = cleanups.get(registry);
  if (!pending?.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); });
  try {
    while (pending.size) {
      if (release) for (const [work, session] of pending) {
        if (!session) continue;
        pending.set(work, undefined);
        trackCleanup(registry, release(session));
      }
      if (!await Promise.race([deadline, Promise.allSettled([...pending.keys()])])) break;
    }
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
