import { isDeepStrictEqual } from 'node:util';
import type { AccountRef, EngineQueueItem } from '@cosyee/shared';
import { EngineFault } from '../contract.js';
import { isSessionIdleForRetry } from '../consumers/idle.js';
import type { MainSession, MainSessions } from '../consumers/main.js';
import { Session } from '../runtime/session.js';
import type { MainRuntimeOptions } from './mainRuntime.js';

type Options = Pick<MainRuntimeOptions, 'registry' | 'canResume' | 'draining' | 'holding' | 'shuttingDown' | 'onError'>;
type Delivery = { join(signal: AbortSignal): void; done: Promise<void> };

/** 在 MainRuntime.start 后、开放页面订阅前构造。只唤醒原队列，开轮和回执仍归 Session。 */
export class RecoveredQueue {
  private readonly interrupted = new Map<string, string>();
  private readonly delivering = new Map<MainSession, Delivery>();
  private readonly origins = new WeakMap<EngineQueueItem, AccountRef>();
  private closed = false;

  constructor(private readonly mains: MainSessions, private readonly options: Options) {
    // waiting 等已消费旧标记。余下的回合归 Recovery 或待答流程，不在每次订阅时扫全表。
    for (const { sessionId, turnId } of options.registry.store.inflight()) this.interrupted.set(sessionId, turnId);
  }

  readonly onSubscribe = (main: MainSession, signal: AbortSignal) => {
    const { session } = main;
    if (this.closed || signal.aborted || !(session instanceof Session) || session.registry !== this.options.registry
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
    const done = this.deliver(main, session, () => count > 0)
      .catch(error => {
        // remove 排在恢复命令前时，串行入口会先报旧句柄已释放。
        if (error instanceof EngineFault && error.code === 'SESSION_CLOSED' && !session.registry.isCurrent(session)) return;
        return this.report(main.id, error);
      })
      .finally(() => {
        listeners.abort();
        this.delivering.delete(main);
      });
    this.delivering.set(main, { join, done });
    return done;
  };

  private async deliver(main: MainSession, session: Session, subscribed: () => boolean) {
    const { id, stop } = main;
    const { registry, canResume } = this.options;
    const { record } = session;
    const { model } = record;
    const { queue, lastTurn } = session.current;
    // 在订阅时固定句柄和队列，登记在途项后才调用宿主。
    await Promise.resolve();
    if (!queue.length || record.kind !== 'chat' || record.ephemeral || record.account.machine !== registry.machine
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

    const current = () => {
      const o = this.options;
      if (this.closed || !subscribed() || this.mains.peek(id) !== main || main.stop !== stop
        || o.shuttingDown() || o.draining() || o.holding() || o.draining(id) || o.holding(id)) return;
      if (session.engine.closing || !registry.isCurrent(session) || session.record !== record
        || !isDeepStrictEqual(main.binding.info.account, record.account)
        || session.busy || session.current.lastTurn !== lastTurn || session.current.queue !== queue) return;
      if (session.current.status !== 'idle' && session.current.status !== 'exited') return;
      // 首条确认后运行时会自动推进。整队须可交付，热驱动只允许本次启动和同账号原条目的重试。
      for (const item of queue) {
        if (item.heldReason !== undefined || (item.state !== undefined && item.state !== 'pending')) return;
        const origin = this.origins.get(item);
        if (origin ? origin !== record.account : session.live || lastTurn) return;
      }
      // 只在这次接管的副本里排除队列本身。轮询、手动重试仍看完整的空闲条件。
      const idle = main.retryIdle();
      if (!isSessionIdleForRetry(id, { ...idle, state: { ...session.current, queue: [] } })) return;
      if (!isDeepStrictEqual(registry.store.readStop(id) ?? null, stop)) return;
      const saved = registry.store.get(id);
      if (saved && saved.kind === record.kind && !saved.requests?.length && saved.createdAt === record.createdAt
        && saved.cwd === record.cwd && saved.model === model && isDeepStrictEqual(saved.account, record.account)) return saved;
    };
    const saved = current();
    if (!saved || !await canResume(saved) || !current()) return;
    await session.engine.account(saved.account);
    if (!current()) return;
    // 串行等待期间可能先换号，驱动启动期间最后一个订阅也可能离开。两处都必须复核。
    for (const item of queue) this.origins.set(item, record.account);
    await session.resumeQueue(() => {
      if (!current()) return false;
      if (session.live) registry.placement.check(record.account);
      return true;
    });
  }

  private async report(id: string, error: unknown) {
    try {
      if (this.options.onError) return await this.options.onError(id, error);
    } catch { /* 上报异常不能让后台投递留下未捕获的拒绝 */ }
    console.warn('[engine] 恢复排队消息失败', id, error);
  }

  async dispose() {
    this.closed = true;
    await Promise.allSettled(Array.from(this.delivering.values(), delivery => delivery.done));
    this.interrupted.clear();
  }
}
