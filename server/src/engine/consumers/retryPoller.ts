import { isDeepStrictEqual } from 'node:util';
import type { StopInfo, StopResetAction } from '@cosyee/shared';
import type { Scheduler } from '../../scheduler/index.js';
import { isSessionIdleForRetry, type RetryIdleInput } from './idle.js';

const JOB_ID = 'engine.retryPoll';
type Reset = Exclude<StopResetAction, 'retry'>;
type RetryCapture = {
  current(): boolean;
  release?(): void;
  /** 目录未就绪或引擎未知时，由宿主接管这次到期处理，不能因缺 cwd 改写排期。 */
  unavailable?(expected: StopInfo): Promise<void> | undefined;
};

export interface RetryPollerOptions {
  scheduler: Pick<Scheduler, 'register' | 'unregister'>;
  retryPollMs?: number;
  now?: () => number;
  stops: {
    list(): Iterable<{ sessionId: string; stop: StopInfo }>;
    get(sessionId: string): StopInfo | null | undefined;
    set(sessionId: string, stop: StopInfo): void;
  };
  shuttingDown(): boolean;
  /** 不传 id 时查询宿主全局状态。 */
  draining(sessionId?: string): boolean;
  holding(sessionId?: string): boolean;
  idle(sessionId: string): RetryIdleInput;
  cwdOf?(sessionId: string): string | undefined;
  findCwd?(sessionId: string): Promise<string | null | undefined>;
  /** 普通重试在首个异步查询之前固定本机绑定。 */
  captureRetry?(sessionId: string): RetryCapture;
  /** 由发送方一次性写 retrying、累加 attempts，且负责发送失败后的状态。 */
  executeRetry(sessionId: string, expected: StopInfo, cwd: string, current?: () => boolean): Promise<unknown>;
  onReset: Record<Reset, (sessionId: string, expected: StopInfo) => Promise<unknown>>;
  onError?(sessionId: string, error: unknown): void | Promise<void>;
  /** 宿主关停等整次分派退出，包括解除冷会话监听。 */
  track?(work: Promise<void>): Promise<void>;
}

function due(stop: StopInfo, now: number) {
  if (stop.state !== 'waiting' || typeof stop.retryAt !== 'number'
    || !Number.isFinite(stop.retryAt) || stop.retryAt > now) return false;
  // 已到期的动作失败后等待用户重新选择，失败时尚未到期的原排期仍有效。
  if (stop.error && stop.retryAt <= stop.at) return false;
  return true;
}

export class RetryPoller {
  private readonly retrying = new Set<string>();
  private readonly now: () => number;
  private readonly registered: boolean;
  private disposed = false;
  private polling = false;

  constructor(private readonly options: RetryPollerOptions) {
    this.now = options.now ?? Date.now;
    const everyMs = options.retryPollMs ?? 60_000;
    this.registered = everyMs > 0;
    if (this.registered) options.scheduler.register({
      id: JOB_ID, owner: 'engine', title: '限流/额度到期自动重试',
      group: 'session', lane: 'memory', cost: 'low',
      schedule: { kind: 'interval', everyMs },
      run: () => this.tick(),
    });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.registered) this.options.scheduler.unregister(JOB_ID);
  }

  private paused() {
    const o = this.options;
    return this.disposed || o.shuttingDown() || o.draining() || o.holding();
  }

  private idle(id: string) {
    const o = this.options;
    return !o.draining(id) && !o.holding(id) && isSessionIdleForRetry(id, o.idle(id));
  }

  async tick() {
    if (this.polling || this.paused()) return;
    this.polling = true;
    try {
      const now = this.now();
      const seen = new Set<string>();
      for (const { sessionId: id, stop } of this.options.stops.list()) {
        if (this.paused()) return;
        if (!due(stop, now) || seen.has(id) || this.retrying.has(id)) continue;
        seen.add(id);
        const action = stop.kind === 'rate_limit' ? stop.onReset : undefined;
        const dispatched = this.dispatch(id, structuredClone(stop), action);
        const work = this.options.track?.(dispatched) ?? dispatched;
        // 借号压缩可能跨越多轮轮询，单独保留该会话的占用。
        if (action !== 'compact') await work;
      }
    } finally {
      this.polling = false;
    }
  }

  private async dispatch(id: string, expected: StopInfo, action?: StopResetAction) {
    const o = this.options;
    let capture: RetryCapture | undefined;
    this.retrying.add(id);
    try {
      if (!this.idle(id) || !isDeepStrictEqual(o.stops.get(id), expected)) return;
      if (action && action !== 'retry') {
        await o.onReset[action](id, expected);
        return;
      }

      capture = o.captureRetry?.(id);
      const current = capture?.current;
      const blocked = capture?.unavailable?.(expected);
      if (blocked) return await blocked;
      let cwd = o.cwdOf?.(id) ?? expected.cwd;
      if (!cwd && o.findCwd) {
        try { cwd = await o.findCwd(id) ?? undefined; } catch { /* 与旧管理器一样按缺失处理 */ }
      }
      if (!cwd && capture?.unavailable) {
        // 查目录期间注册快照也可能变化。同步读取之后仍要复核排期和绑定。
        if (this.paused()) return;
        const unavailable = capture.unavailable(expected);
        if (unavailable) return await unavailable;
      }
      // 查目录期间可能已经取消、重新排期或启动了新回合，包括同为 waiting 的新记录。
      if (this.paused() || !this.idle(id) || !isDeepStrictEqual(o.stops.get(id), expected)
        || current?.() === false) return;
      if (!cwd) {
        const { kind, reason, attempts } = expected;
        o.stops.set(id, { kind, reason, attempts, state: 'gave_up', at: this.now() });
        return;
      }
      if (current) await o.executeRetry(id, expected, cwd, current);
      else await o.executeRetry(id, expected, cwd);
    } catch (error) {
      try {
        if (o.onError) return await o.onError(id, error);
      } catch { /* 上报失败也不能让后台压缩留下未捕获的拒绝 */ }
      console.warn('[engine] 到期重试失败', id, error);
    } finally {
      this.retrying.delete(id);
      capture?.release?.();
    }
  }
}
