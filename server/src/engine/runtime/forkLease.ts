import { freezeForkSource, type ContextForkHost, type ContextForkPort, type ContextForkSource } from './contextFork.js';

type Lease = NonNullable<ReturnType<ContextForkPort['acquire']>>;

/** 只接已证实隔离的独立句柄。cleanup 必须绑定本次资源，不能按当前会话查找。 */
export interface ForkHandle {
  readonly source: ContextForkSource;
  readonly mode: Lease['mode'];
  send: Lease['send'];
  cleanup(): void | Promise<void>;
}

/** 每个适配器槽位共享一个管理器；跨进程互斥仍由持久登记负责。 */
export class ForkLeaseManager {
  private readonly active = new Set<string>();

  constructor(private readonly open: (source: ContextForkSource) => ForkHandle | null) {}

  readonly acquire = (value: ContextForkSource): Lease | null => {
    const source = freezeForkSource(value);
    if (!source || this.active.has(source.sessionId)) return null;
    this.active.add(source.sessionId); // open 也可能同步重入。
    const detach = () => { this.active.delete(source.sessionId); };
    let handle: ForkHandle | null;
    try {
      handle = this.open(source);
    } catch (error) {
      detach();
      throw error;
    }
    if (handle) return createForkLease(source, handle, detach);
    detach();
    return null;
  };
}

/** 已有外部互斥时可直接包装单次句柄；失败也接管回收。 */
export function createForkLease(value: ContextForkSource, handle: ForkHandle, detach = () => {}): Lease | null {
  const controller = new AbortController();
  let parent: AbortSignal | undefined;
  let released = false;
  function release() {
    if (released) return;
    released = true;
    parent?.removeEventListener('abort', release);
    parent = undefined;
    void Promise.resolve().then(() => handle.cleanup()).catch(() => {
      console.warn('contextFork: isolated handle cleanup failed');
    });
    try { detach(); } finally { controller.abort(); }
  }
  try {
    const source = freezeForkSource(value);
    const pinned = freezeForkSource(handle.source);
    if (!source || !pinned || (Object.keys(source) as (keyof ContextForkSource)[]).some(k => source[k] !== pinned[k])
      || handle.mode !== 'same-point-isolated-text' || typeof handle.send !== 'function' || typeof handle.cleanup !== 'function') {
      release();
      return null;
    }
    const send = handle.send.bind(handle);
    return Object.freeze<Lease>({
      source, mode: 'same-point-isolated-text', release,
      async send(tail, host) {
        if (released || parent) throw new Error('Fork lease unavailable');
        parent = host.signal;
        parent.addEventListener('abort', release, { once: true });
        if (parent.aborted) {
          release();
          throw new Error('Fork cancelled');
        }
        // 原宿主已捕获冻结来源并核对模型请求键；不随脱离或下一次 acquire 改绑。
        const bridge = Object.freeze<ContextForkHost>({
          signal: controller.signal,
          event(frame) { if (!released) host.event(frame); },
          allow(action) { return released ? false : host.allow(action); },
          usage: host.usage.bind(host),
        });
        return send(tail, bridge);
      },
    });
  } catch (error) {
    release();
    throw error;
  }
}
