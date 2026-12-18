import { isDeepStrictEqual } from 'node:util';
import type { EngineSessionInfo, StopInfo } from '@cosyee/shared';
import type { Scheduler } from '../../scheduler/index.js';
import type { StopChangeListener } from '../../stops.js';
import type { ClaudeIdleOptions } from '../adapters/claude/session.js';
import { fault, type EngineSession } from '../contract.js';
import type { RetryIdleInput } from '../consumers/idle.js';
import { MainSessions, type MainOptions } from '../consumers/main.js';
import { Recovery, type RecoveryOptions } from '../consumers/recovery.js';
import { RetryPoller, type RetryPollerOptions } from '../consumers/retryPoller.js';
import { StopStore } from '../consumers/stops.js';
import type { RuntimeRegistry } from '../runtime/index.js';
import { Session } from '../runtime/session.js';

export interface MainRuntimeOptions extends
  Pick<RecoveryOptions, 'canResume' | 'markUnread' | 'schedule' | 'staggerMs'>,
  Pick<RetryPollerOptions, 'now' | 'retryPollMs' | 'draining' | 'holding' | 'shuttingDown' | 'cwdOf' | 'findCwd' | 'onError'> {
  /** 已完成本机会话和停止记录迁移。dispose 最后关闭这个注册中心。 */
  registry: RuntimeRegistry;
  scheduler: Pick<Scheduler, 'register' | 'unregister' | 'upsertKeyed'>;
  optionsFor?(info: EngineSessionInfo): MainOptions;
  onChange?: StopChangeListener;
  /** 立即关掉入口，返回的 Promise 可用于等待宿主已接受的投递。 */
  stopDelivery(): void | Promise<void>;
  /** 状态点聚合，含委派后台标记。 */
  hasBackground(id: string): boolean;
  hasRunningDelegateJobs(id: string): boolean;
  isQuotaCompactActive(id: string): boolean;
  isHostCompacting(id: string): boolean;
  /** 退出中的实例返回 alive: false，完全释放后省略。 */
  driverOf?(id: string): RetryIdleInput['driver'];
  /** d2 在轮询登记前恢复借号压缩。未接入的到点动作保留原排期。 */
  recoverQuotaCompacts?(stops: StopStore, mains: MainSessions): void | Promise<void>;
  onReset?: RetryPollerOptions['onReset'];
}

/** 注册本机 Claude 适配器时传给 createClaudeAdapter 的 idle。 */
export function mainClaudeIdle(
  host: Pick<MainRuntimeOptions, 'scheduler' | 'hasBackground' | 'hasRunningDelegateJobs'>,
  timings?: Pick<ClaudeIdleOptions, 'idleMs' | 'probeIdleMs'>,
): ClaudeIdleOptions {
  return {
    ...timings, scheduler: host.scheduler,
    hasBackground: id => host.hasBackground(id) || host.hasRunningDelegateJobs(id),
  };
}

/** 每个本机库一个实例。宿主等 start 完成后再开放外部投递。 */
export class MainRuntime {
  readonly stops: StopStore;
  readonly mains: MainSessions;
  private readonly recovery: Recovery;
  private readonly unwatch: () => void;
  private readonly running = new Set<Promise<unknown>>();
  private poller?: RetryPoller;
  private started?: Promise<void>;
  private closing = false;
  private disposed?: Promise<void>;

  constructor(private readonly options: MainRuntimeOptions) {
    const { registry, now, onChange, canResume, markUnread, schedule, staggerMs } = options;
    this.stops = new StopStore(registry.store, { now, onChange });
    this.mains = new MainSessions(registry, info => {
      const main = options.optionsFor?.(info) ?? {};
      if (info.account.machine !== registry.machine || info.kind !== 'chat') return main;
      return {
        ...main, now, canRetry: id => !this.paused(id), retryDelivery: this.retryDelivery,
        retryIdle: session => this.activity(session.sessionId, session),
      };
    }, this.stops);
    this.unwatch = registry.watch(change => {
      if (change.kind === 'session.removed') void this.mains.release(change.sessionId, change.machine);
    });
    this.recovery = new Recovery({
      store: registry.store, stops: this.stops, now, canResume, markUnread, schedule, staggerMs,
      resume: async id => {
        const main = await this.mains.resume(id, { machine: registry.machine }, ({ session }) => {
          if (!(session instanceof Session) || !this.localRecord(id)) return false;
          session.check();
          return true;
        });
        const session = main?.session;
        if (!(session instanceof Session)) throw fault('SESSION_NOT_FOUND', '本机会话不存在');
        return {
          resumeInterrupted: (turnId, text, allowed) =>
            session.resumeInterrupted(turnId, text, () => !this.paused(id) && allowed()),
        };
      },
    });
  }

  private localRecord(id: string) {
    const { registry } = this.options;
    const record = registry.store.get(id);
    if (record?.kind === 'chat' && record.account.machine === registry.machine) return record;
  }

  private paused(id: string) {
    const o = this.options;
    return this.closing || o.shuttingDown() || o.draining() || o.holding() || o.draining(id) || o.holding(id);
  }

  private activity(id: string, session?: EngineSession) {
    const o = this.options;
    // prompt 已被接收但尚未收到 turn.start 时，快照还没有 turn。
    const driver = session instanceof Session && session.busy ? { alive: true, idle: false } : o.driverOf?.(id);
    return {
      ...(driver && { driver }),
      hasBackground: (sid: string) => o.hasBackground(sid),
      hasRunningDelegateJobs: (sid: string) => o.hasRunningDelegateJobs(sid),
      isCompacting: (sid: string) => o.isQuotaCompactActive(sid) || o.isHostCompacting(sid),
    };
  }

  private idle(id: string): RetryIdleInput {
    const main = this.mains.peek(id);
    if (main) return main.retryIdle();
    const record = this.localRecord(id);
    return {
      ...this.activity(id),
      state: record && {
        turn: null, compaction: null, background: [], requests: record.requests ?? [],
        queue: this.options.registry.store.pending(id),
      },
    };
  }

  private capturePoll(id: string) {
    const { registry } = this.options;
    if (registry.peekLocal(id)) return { current: this.captureRetry(id) };
    // 冷记录没有进程或在途回合。只在本次查询期间监听删除，防止同 id 重建又释放后
    // 数据完全相同。若别处已取得句柄，下一轮从实际句柄重新检查。
    const record = this.localRecord(id);
    let removed = false;
    const release = registry.watch(change => {
      if (change.kind === 'session.removed' && change.machine === registry.machine && change.sessionId === id) removed = true;
    });
    return {
      current: () => !!record && !removed && !registry.peekLocal(id) && isDeepStrictEqual(this.localRecord(id), record),
      release,
    };
  }

  private captureRetry(id: string) {
    const record = this.localRecord(id);
    if (!record) return () => false;
    const { registry } = this.options;
    const session = registry.peekLocal(id);
    if (!session) return () => false;
    const binding = session.record;
    const previous = session.current.lastTurn;
    return () => {
      // 换走再换回也会替换本机绑定，不能复用上次的账号复核。
      return registry.isCurrent(session) && session.record === binding && session.record.cwd === record.cwd
        && isDeepStrictEqual(session.record.account, record.account)
        && session.current.lastTurn === previous && !session.busy;
    };
  }

  private async executeRetry(id: string, expected: StopInfo, cwd: string, initial?: () => boolean) {
    if (!initial) return;
    const { registry } = this.options;
    let session = registry.peekLocal(id);
    const record = session?.record ?? this.localRecord(id);
    if (!record || record.cwd !== cwd) return;
    let bound = initial;
    const current = () => bound() && !this.paused(id) && isDeepStrictEqual(this.stops.get(id), expected);
    const main = session
      ? await this.mains.resume(id, record.account, binding => binding.session === session && current())
      : await this.mains.resumeCold(record.account, () => {
          if (!current()) return;
          session = registry.localSession(id);
          if (!session) return;
          // 尚未让出执行，立即把冷记录检查交接给实际句柄。
          bound = this.captureRetry(id);
          return { session, info: session.describe() };
        });
    // 账号校验期间可能改期、取消、删会话，或已经开完另一轮。retry 同步复核全部空闲条件再写 retrying。
    if (!main || main.session !== session || !current()) return;
    return main.retry(true, bound);
  }

  // 轮询沿用查目录前的快照。用户主动重试则同步固定点击时的绑定，不受原 retryAt 限制。
  private readonly retryDelivery: NonNullable<MainOptions['retryDelivery']> = (main, bound = this.captureRetry(main.id)) => {
    const { session } = main;
    if (!(session instanceof Session) || !bound()) return;
    const sameSession = () => this.options.registry.isCurrent(session);
    if (!sameSession()) return;
    return {
      sameSession,
      send: async (message, ready) => {
        try { return !!await session.send(message, () => bound() && ready()); }
        catch (error) {
          if (!sameSession()) return false; // remove 排在 send 前面，旧句柄已被释放。
          throw error;
        } finally {
          // 冷会话可能直接经 session.configure 换号。回滚广播前同步观察者的实际绑定。
          if (sameSession() && !isDeepStrictEqual(main.binding.info.account, session.record.account)) {
            main.binding.info = session.describe();
          }
        }
      },
    };
  };

  private async track<T>(work: Promise<T>) {
    this.running.add(work);
    try { return await work; } finally { this.running.delete(work); }
  }

  start() {
    if (this.closing) return Promise.resolve();
    return this.started ??= this.initialize();
  }

  private async initialize() {
    const o = this.options;
    const { stops, mains } = this;
    await o.recoverQuotaCompacts?.(stops, mains);
    if (this.closing) return;
    const reset = (action: keyof RetryPollerOptions['onReset']) => async (id: string, expected: StopInfo) => {
      if (o.onReset) await this.track(o.onReset[action](id, expected));
    };
    this.poller = new RetryPoller({
      scheduler: o.scheduler, retryPollMs: o.retryPollMs, now: o.now, onError: o.onError,
      stops: {
        *list() {
          for (const { sessionId, info } of stops.list()) yield { sessionId, stop: info };
        },
        get: id => this.localRecord(id) ? stops.get(id) : null,
        set: (id, stop) => stops.set(id, stop),
      },
      shuttingDown: () => this.closing || o.shuttingDown(),
      draining: id => o.draining(id), holding: id => o.holding(id),
      idle: id => this.idle(id),
      cwdOf: id => o.cwdOf?.(id) ?? mains.peek(id)?.binding.info.cwd,
      findCwd: id => o.findCwd ? this.track(o.findCwd(id)) : Promise.resolve(this.localRecord(id)?.cwd),
      captureRetry: id => this.capturePoll(id),
      executeRetry: (id, expected, cwd, bound) => this.track(this.executeRetry(id, expected, cwd, bound)),
      onReset: { compact: reset('compact'), handoff: reset('handoff'), switch: reset('switch') },
    });
    try {
      this.recovery.start(); // 扫描并登记续接后清除孤立 stop。
    } catch (error) {
      this.poller.dispose();
      await this.recovery.dispose();
      throw error;
    }
  }

  dispose() {
    return this.disposed ??= this.close();
  }

  private async close() {
    this.closing = true;
    // 按序同步撤下三个入口。即使宿主某一步抛错，其余入口仍须注销，在途操作仍须排空。
    const stop = [() => this.options.stopDelivery(), () => this.poller?.dispose(), () => this.recovery.dispose()];
    const results = await Promise.allSettled(stop.map(async fn => fn()));
    await Promise.allSettled([this.started, ...this.running]);
    try { await this.mains.dispose(); }
    finally {
      this.unwatch();
      await this.options.registry.dispose();
    }
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
}
