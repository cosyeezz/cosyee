/** 只取消当前等待者，不打断其他请求共用的准备工作。 */
export function waitForProbe<T>(work: Promise<T>, signal?: AbortSignal, onAbort?: () => void): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      reject(signal.reason);
      onAbort?.();
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** 无信号的后台任务会一直等待。最后一个请求断开才中止底层诊断，租约仍由诊断结束时释放。 */
export class SharedProbe<T> {
  private waiters = 0;
  constructor(readonly work: Promise<T>, private readonly controller?: AbortController) {}

  wait(signal?: AbortSignal): Promise<T> {
    this.waiters++;
    return waitForProbe(this.work, signal, () => {
      if (--this.waiters === 0) this.controller?.abort();
    });
  }
}
