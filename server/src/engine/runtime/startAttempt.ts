import { AsyncLocalStorage } from 'node:async_hooks';
import { EngineFault, fault, type DriverContext, type DriverEvent, type DriverProcess, type DriverSession } from '../contract.js';

// 一次启动可能串行执行安装检查、握手、恢复和工具发现。单个恢复 RPC 就允许 180 秒。
export const START_TIMEOUT_MS = 15 * 60_000;

type Emit = (event: DriverEvent) => void;
type Spawn = DriverContext['spawn'];
interface Scope {
  signal?: AbortSignal;
  children?: Set<DriverProcess>;
  clean?: (fn: () => Promise<void>) => void;
}

const starts = new AsyncLocalStorage<Scope | undefined>();

/** 事件回调和由池独立管理的共享进程不归触发它们的那次启动所有。 */
export function withoutStartAttempt<T>(fn: () => T): T {
  return starts.run(undefined, fn);
}

/** 仅供本地代理取信号，不能把它放进 DriverStart。 */
export function currentStartSignal() {
  return starts.getStore()?.signal;
}

/** 每个 DriverContext 包一次。成功后同一异步链上的正常重启直接走原 spawn。 */
export function trackStartSpawn(spawn: Spawn): Spawn {
  return (command, args, options) => {
    const scope = starts.getStore();
    if (!scope?.signal) return spawn(command, args, options);
    const signal = options?.signal ? AbortSignal.any([options.signal, scope.signal]) : scope.signal;
    if (signal.aborted) throw fault('CANCELLED', '已取消启动');
    const clean = scope.clean!;
    const child = spawn(command, args, { ...options, signal });
    const children = scope.children ??= new Set();
    children.add(child);
    const remove = () => children.delete(child);
    void child.exited.then(remove, remove);
    if (signal.aborted) {
      // 底层 spawn 也可能同步触发取消，此时上面的进程尚未登记。
      remove();
      clean(() => child.stop());
      throw fault('CANCELLED', '已取消启动');
    }
    return child;
  };
}

interface StartOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  isCurrent?: () => boolean;
  /** 同步交接句柄，避免 await 返回后再检查代次留下空窗。 */
  commit?: (session: DriverSession) => void;
  onCleanupError?: (error: unknown) => void;
}

/** 一次启动一个实例。取消立即结束等待，迟到的结果由本实例收尾。 */
export class StartAttempt {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private started = false;
  private committed = false;
  private fail?: (error: unknown) => void;
  private cleaning?: Promise<void>;

  /** 仅观察已发起的清理，不等待 driver.start 返回。 */
  get cleanup() { return this.cleaning ?? Promise.resolve(); }

  cancel(reason = fault('CANCELLED', '引擎启动已取消')) {
    if (this.committed || this.signal.aborted) return;
    if (this.fail) this.fail(reason);
    else this.controller.abort(reason);
  }

  run(start: (emit: Emit) => Promise<DriverSession>, emit: Emit, options: StartOptions = {}): Promise<DriverSession> {
    if (this.started) return Promise.reject(fault('CONFLICT', '启动保护已使用'));
    this.started = true;
    const { signal, timeoutMs = START_TIMEOUT_MS, isCurrent, commit, onCleanupError } = options;
    const scope: Scope = { signal: this.signal };
    const clean = (fn: () => Promise<void>) => {
      const task = (async () => {
        try { await starts.run(scope, fn); }
        catch (e) {
          try { await onCleanupError?.(e); } catch { /* 清理错误不能覆盖启动错误 */ }
        }
      })();
      this.cleaning = this.cleaning ? Promise.all([this.cleaning, task]).then(() => {}) : task;
    };
    scope.clean = clean;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const abort = () => this.cancel(signal?.reason instanceof EngineFault ? signal.reason : undefined);
      const detach = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        scope.clean = undefined;
        this.fail = undefined;
      };
      const fail = (error: unknown) => {
        if (!this.fail) return;
        detach();
        this.controller.abort(error);
        for (const child of scope.children ?? []) clean(() => child.stop());
        scope.children?.clear();
        reject(error);
      };
      this.fail = fail;
      const accept = (session: DriverSession) => {
        try {
          if (this.fail && isCurrent?.() === false) this.cancel();
          if (this.fail) commit?.(session);
          if (this.fail) {
            this.committed = true;
            detach();
            scope.signal = undefined;
            scope.children?.clear();
            resolve(session);
            return;
          }
        } catch (e) { fail(e); }
        clean(() => session.close());
      };
      try {
        if (this.signal.aborted) return fail(this.signal.reason);
        if (isCurrent?.() === false) return this.cancel();
        if (signal?.aborted) return abort();
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
          return fail(fault('INVALID_ARGUMENT', '启动超时参数无效'));
        }
        signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => this.cancel(fault('TIMEOUT', '引擎启动超时')), timeoutMs);
        timer.unref?.();
        const forward: Emit = event => {
          if (this.signal.aborted || isCurrent?.() === false) return;
          if (currentStartSignal()) withoutStartAttempt(() => emit(event));
          else emit(event);
        };
        void starts.run(scope, start, forward).then(accept, fail);
      } catch (e) { fail(e); }
    });
  }
}
