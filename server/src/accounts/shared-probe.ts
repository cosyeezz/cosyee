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
  private constructor(readonly work: Promise<T>, private readonly controller?: AbortController) {}

  /** 登记一次新诊断，并作为第一位等待者等结果。 */
  static start<T>(slots: Map<string, SharedProbe<T>>, id: string, work: Promise<T>, controller?: AbortController, signal?: AbortSignal): Promise<T> {
    const probe = new SharedProbe(work, controller);
    slots.set(id, probe);
    return probe.wait(signal);
  }

  private wait(signal?: AbortSignal): Promise<T> {
    this.waiters++;
    return waitForProbe(this.work, signal, () => {
      if (--this.waiters === 0) this.controller?.abort();
    });
  }

  /** 后来者只能走这里。已取消的诊断不再接新请求：等它收尾、归还租约后重新发起，不把上一位的取消结果交给新请求。 */
  join(signal: AbortSignal | undefined, restart: () => Promise<T>): Promise<T> {
    if (!this.controller?.signal.aborted) return this.wait(signal);
    const settled = this.work.then(() => {}, () => {});
    return waitForProbe(settled, signal).then(restart);
  }
}
