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
      return { ...main, now, canRetry: id => !this.paused(id), retryIdle: session => this.activity(session.sessionId, session) };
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

  private async executeRetry(id: string, expected: StopInfo, cwd: string) {
    const record = this.localRecord(id);
    if (!record || record.cwd !== cwd) return;
    const session = await this.options.registry.session(id);
    const previous = session.current.lastTurn?.turnId;
    const current = () => {
      if (this.paused(id) || session.busy || session.current.lastTurn?.turnId !== previous
        || !isDeepStrictEqual(session.record.account, record.account)
        || !isDeepStrictEqual(this.stops.get(id), expected)) return false;
      session.check(); // 删除后马上复用同一 id、同一份排期，也不能重新挂接旧句柄。
      return true;
    };
    if (!current()) return;
    const main = await this.mains.resume(id, record.account, binding => binding.session === session && current());
    // 账号校验期间可能改期、取消、删会话，或已经开完另一轮。retry 同步复核全部空闲条件再写 retrying。
    if (!main || main.session !== session || !current()) return;
    return main.retry(true);
  }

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
      executeRetry: (id, expected, cwd) => this.track(this.executeRetry(id, expected, cwd)),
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
