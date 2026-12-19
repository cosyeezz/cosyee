import { isDeepStrictEqual } from 'node:util';
import type { AccountRef, EngineQueueItem } from '@cosyee/shared';
import { EngineFault } from '../contract.js';
import { isSessionIdleForRetry } from '../consumers/idle.js';
import type { MainSession, MainSessions } from '../consumers/main.js';
import { matchesStoredStop } from '../consumers/stops.js';
import { Session } from '../runtime/session.js';
import type { MainRuntimeOptions } from './mainRuntime.js';

type Options = Pick<MainRuntimeOptions, 'registry' | 'canResume' | 'draining' | 'holding' | 'shuttingDown' | 'onError'> & {
  /** 仅在关闭时共享，限制宿主只读检查和错误上报的等待，不中断 Session 命令。 */
  shutdownGraceMs?: number;
};
type Delivery = { join(signal: AbortSignal): void; done: Promise<void> };
const abandoned = Symbol('abandoned');

// 即使上游始终保留未结算的 Promise，撤销后也不再通过回调持有队列、观察者和注册中心。
function listen<T>(work: T | Promise<T>, target: { pass(value: T): void; fail(error: unknown): void } | undefined) {
  void Promise.resolve(work).then(value => target?.pass(value), error => target?.fail(error));
  return () => { target = undefined; };
}

/** 在 MainRuntime.start 后、开放页面订阅前构造。只唤醒原队列，开轮和回执仍归 Session。 */
export class RecoveredQueue {
  private readonly interrupted = new Map<string, string>();
  private readonly delivering = new Map<MainSession, Delivery>();
  private readonly running = new Set<Promise<void>>();
  private readonly waiting = new Set<() => void>();
  private readonly origins = new WeakMap<EngineQueueItem, AccountRef>();
  private closing?: Promise<void>;
  private expired = false;

  constructor(private readonly mains: MainSessions, private readonly options: Options) {
    // waiting 等已消费旧标记。余下的回合归 Recovery 或待答流程，不在每次订阅时扫全表。
    for (const { sessionId, turnId } of options.registry.store.inflight()) this.interrupted.set(sessionId, turnId);
  }

  readonly onSubscribe = (main: MainSession, signal: AbortSignal) => {
    const { session } = main;
    if (this.closing || signal.aborted || !(session instanceof Session) || session.registry !== this.options.registry
      || !session.current.queue.length) return;
    const active = this.delivering.get(main);
    if (active) {
      active.join(signal);
      return active.done;
    }

    // 多个页面共用一次检查。发起者离开后，只要另有订阅者仍可接管。
    const listeners = new AbortController();
    let count = 0;
    function join(client: AbortSignal) {
      count++;
      client.addEventListener('abort', () => { count--; }, { once: true, signal: listeners.signal });
    }
    join(signal);
    // 可加入的检查与关停要等待的工作分开。旧尝试一旦决定不投，立即允许重新订阅。
    const retire = () => {
      if (this.delivering.get(main) !== delivery) return;
      this.delivering.delete(main);
      listeners.abort();
    };
    const done: Promise<void> = this.deliver(main, session, () => count > 0, retire)
      .catch(error => {
        if (error === abandoned) return;
        // remove 排在恢复命令前时，串行入口会先报旧句柄已释放。
        if (error instanceof EngineFault && error.code === 'SESSION_CLOSED' && !session.registry.isCurrent(session)) return;
        return this.report(main.id, error);
      })
      .finally(() => { this.running.delete(done); });
    const delivery = { join, done };
    this.delivering.set(main, delivery);
    this.running.add(done);
    return done;
  };

  /** 只包装宿主检查和上报。结算的同一微任务内决定是否继续，交接给下一步前先撤掉放弃入口。 */
  private after<T>(work: T | Promise<T>, next: (value: T) => void | Promise<void>, retire?: () => void) {
    return new Promise<void>((resolve, reject) => {
      const fail = (error: unknown) => {
        this.waiting.delete(cancel);
        retire?.();
        reject(error);
      };
      const detach = listen(work, {
        pass: value => {
          this.waiting.delete(cancel);
          try {
            const continuation = next(value);
            if (!continuation) retire?.();
            resolve(continuation);
          } catch (error) { fail(error); }
        },
        fail,
      });
      const cancel = () => { detach(); fail(abandoned); };
      this.waiting.add(cancel);
    });
  }

  private async deliver(main: MainSession, session: Session, subscribed: () => boolean, retire: () => void) {
    const { id, stop } = main;
    const { registry, canResume } = this.options;
    const { record } = session;
    const { model } = record;
    const { queue, lastTurn } = session.current;
    const current = () => {
      const o = this.options;
      if (this.closing || !subscribed() || this.mains.peek(id) !== main || main.stop !== stop
        || o.shuttingDown() || o.draining() || o.holding() || o.draining(id) || o.holding(id)) return;
      if (session.engine.closing || !registry.isCurrent(session) || session.record !== record
        || !isDeepStrictEqual(main.binding.info.account, record.account)
        || session.busy || session.current.lastTurn !== lastTurn || session.current.queue !== queue) return;
      if (session.current.status !== 'idle' && session.current.status !== 'exited') return;
      // 首条确认后运行时会自动推进。整队须可交付，热驱动只允许本次启动和同账号原条目的重试。
      for (const item of queue) {
        // 暂存原因保留到开轮确认，是否仍在压缩或重启由宿主复核。
        const { state, heldReason } = item;
        if (state !== undefined && state !== 'pending' && state !== 'held') return;
        if (heldReason !== undefined && heldReason !== 'compact' && heldReason !== 'restart') return;
        if (state === 'held' && heldReason === undefined) return;
        const origin = this.origins.get(item);
        if (origin ? origin !== record.account : session.live || lastTurn) return;
      }
      // 只在这次接管的副本里排除队列本身。轮询、手动重试仍看完整的空闲条件。
      const idle = main.retryIdle();
      if (!isSessionIdleForRetry(id, { ...idle, state: { ...session.current, queue: [] } })) return;
      if (!matchesStoredStop(registry.store, id, stop)) return;
      const saved = registry.store.get(id);
      if (saved && saved.kind === record.kind && !saved.requests?.length && saved.createdAt === record.createdAt
        && saved.cwd === record.cwd && saved.model === model && isDeepStrictEqual(saved.account, record.account)) return saved;
    };
    const resume = () => {
      if (!current()) return;
      for (const item of queue) this.origins.set(item, record.account);
      return session.resumeQueue(() => {
        // 否决或出口抛错时立即退出，不能等外层串行命令的 Promise 结算。
        try {
          if (!current()) { retire(); return false; }
          if (session.live) registry.placement.check(record.account);
          return true;
        } catch (error) {
          retire();
          throw error;
        }
      }).finally(retire);
    };
    // 在订阅时固定句柄和队列，登记在途项后才调用宿主。
    await Promise.resolve();
    try {
      if (this.closing || !queue.length || record.kind !== 'chat' || record.ephemeral || record.account.machine !== registry.machine
        || !record.account.accountId || !record.cwd?.trim()) return;
      // 认领原生会话时未知模型会存为空串，Session.start 会交给驱动选默认值。
      if (typeof model !== 'string' || (model !== '' && !model.trim())) return;
      if (stop?.error || stop?.quotaCompact || stop?.state === 'compacting' || stop?.state === 'retrying') return;
      if ((stop?.account && stop.account !== record.account.accountId) || (stop?.cwd && stop.cwd !== record.cwd)) return;
      const turnId = this.interrupted.get(id);
      if (turnId !== undefined) {
        if (registry.store.hasInflight(id, turnId)) return;
        this.interrupted.delete(id);
      }
      const saved = current();
      if (!saved) return;
      await this.after(canResume(saved), allowed => {
        if (allowed && current()) return this.after(session.engine.account(saved.account), resume, retire);
      }, retire);
    } finally { retire(); }
  }

  private async report(id: string, error: unknown) {
    try {
      if (!this.expired && this.options.onError) return await this.after(this.options.onError(id, error), () => {});
    } catch { /* 上报异常不能让后台投递留下未捕获的拒绝 */ }
    console.warn('[engine] 恢复排队消息失败', id, error);
  }

  dispose() {
    return this.closing ??= this.drain();
  }

  private async drain() {
    this.interrupted.clear();
    if (!this.running.size) return;
    const ms = this.options.shutdownGraceMs ?? 1_000;
    const timer = setTimeout(() => {
      this.expired = true;
      for (const cancel of this.waiting) cancel();
    }, ms);
    try { await Promise.allSettled(this.running); }
    finally { clearTimeout(timer); }
  }
}
