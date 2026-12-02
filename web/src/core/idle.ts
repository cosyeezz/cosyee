// 推迟非首屏关键路径的后台任务：浏览器空闲时再执行（不支持 requestIdleCallback 时用短延时兜底）。
export interface IdleOptions {
  /** 先等一小段时间再进入空闲调度（让首屏渲染和关键请求先跑完） */
  delayMs?: number;
  /** requestIdleCallback 的最长等待时间（兜底定时器也会受此上限约束） */
  timeoutMs?: number;
}

export function scheduleIdle(fn: () => void, opts?: IdleOptions): () => void {
  const delayMs = opts?.delayMs ?? 0;
  const timeoutMs = opts?.timeoutMs ?? 2000;
  let cancelled = false;
  let idleId: number | null = null;
  let timerId: number | null = null;

  const runIdle = () => {
    if (cancelled) return;
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      idleId = window.requestIdleCallback(() => {
        idleId = null;
        if (!cancelled) fn();
      }, { timeout: timeoutMs });
    } else {
      timerId = window.setTimeout(() => {
        timerId = null;
        if (!cancelled) fn();
      }, Math.min(timeoutMs, 300));
    }
  };

  if (delayMs > 0) {
    timerId = window.setTimeout(() => {
      timerId = null;
      runIdle();
    }, delayMs);
  } else {
    runIdle();
  }

  return () => {
    cancelled = true;
    if (timerId !== null) window.clearTimeout(timerId);
    if (idleId !== null && typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
      window.cancelIdleCallback(idleId);
    }
  };
}
