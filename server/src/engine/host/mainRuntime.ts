import { isDeepStrictEqual } from 'node:util';
import type { EngineSessionInfo, StopInfo } from '@cosyee/shared';
import type { Scheduler } from '../../scheduler/index.js';
import type { StopChangeListener } from '../../stops.js';
import type { ClaudeIdleOptions } from '../adapters/claude/session.js';
import { fault, type EngineSession } from '../contract.js';
import { isSessionIdleForRetry, type RetryIdleInput } from '../consumers/idle.js';
import { MainSessions, type MainOptions } from '../consumers/main.js';
import { Recovery, RecoveryChecks, type RecoveryOptions } from '../consumers/recovery.js';
import { ResetActions } from '../consumers/resetActions.js';
import { RetryPoller, type RetryPollerOptions } from '../consumers/retryPoller.js';
import { sameScheduledStop, StopStore } from '../consumers/stops.js';
import type { RuntimeRegistry } from '../runtime/index.js';
import { Session } from '../runtime/session.js';
import { engineStatus, type MainRetryActions } from './engineAvailability.js';

export interface MainRuntimeOptions extends
  Pick<RecoveryOptions, 'canResume' | 'markUnread' | 'schedule' | 'staggerMs' | 'shutdownGraceMs'>,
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
  /** 接入权威目录和 d2 后，普通与特殊动作共用一个实例，不再另调 onReset。 */
  retryActions?: MainRetryActions;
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
  readonly actions?: ResetActions;
  private readonly recovery: Recovery;
  private readonly checks = new RecoveryChecks();
  /** 仅在本次冷重试期间，凭查目录前的原函数交接到实际句柄。 */
  private readonly cold = new WeakMap<() => boolean, (next: () => boolean) => void>();
  private readonly unwatch: () => void;
  private pollClosed?: Set<string>;
  private readonly running = new Set<Promise<unknown>>();
  private poller?: RetryPoller;
  private started?: Promise<void>;
  private closing = false;
  private disposed?: Promise<void>;

  constructor(private readonly options: MainRuntimeOptions) {
    const { registry, now, onChange, canResume, markUnread, schedule, staggerMs, retryActions } = options;
    this.stops = new StopStore(registry.store, { now, onChange });
    this.mains = new MainSessions(registry, info => {
      const main = options.optionsFor?.(info) ?? {};
      if (info.account.machine !== registry.machine || info.kind !== 'chat') return main;
      return {
        ...main, now, canRetry: id => !this.paused(id), retryDelivery: this.retryDelivery,
        retryIdle: session => this.activity(session.sessionId, session),
      };
    }, this.stops);
    const offChanges = registry.watch(change => {
      if (change.kind !== 'session.removed') return;
      void this.mains.release(change.sessionId, change.machine);
      if (change.machine === registry.machine) this.recovery.removed(change.sessionId);
    });
    const offClose = registry.watchSessionClose(id => this.pollClosed?.add(id));
    this.unwatch = () => { offChanges(); offClose(); this.pollClosed = undefined; };
    if (retryActions) this.actions = new ResetActions({
      ...retryActions, stops: this.stops, now, markUnread,
      switchSessionAccount: this.switchPort(retryActions),
      engineStatus: type => engineStatus(retryActions.directory(), type),
      paused: id => this.paused(id),
      idle: id => isSessionIdleForRetry(id, this.idle(id)),
      isQuotaCompactActive: id => options.isQuotaCompactActive(id),
      findCwd: id => this.findCwd(id),
      retryOriginal: (id, expected, cwd, beforeRetrying, initial) =>
        this.executeRetry(id, expected, cwd, initial, beforeRetrying),
    });
    this.recovery = new Recovery({
      store: registry.store, stops: this.stops, now, canResume, markUnread, schedule, staggerMs,
      isLocal: record => record.kind === 'chat' && record.account.machine === registry.machine,
      onError: options.onError, shutdownGraceMs: options.shutdownGraceMs,
      resume: async id => {
        const main = await this.mains.resume(id, { machine: registry.machine }, ({ session }) => {
          if (this.closing || !(session instanceof Session) || !this.localRecord(id)) return false;
          session.check();
          return true;
        });
        if (this.closing) return;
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
        queue: this.options.registry.mailbox.projection(id).queue,
      },
    };
  }

  private findCwd(id: string) {
    const o = this.options;
    return o.findCwd ? this.checks.after(o.findCwd(id)) : Promise.resolve(this.localRecord(id)?.cwd);
  }

  private capturePoll(id: string) {
    const { registry, retryActions } = this.options;
    const closed = this.pollClosed;
    const session = registry.peekLocal(id);
    // 冷记录没有进程或在途回合。只在本次查询期间监听删除，防止同 id 重建又释放后
    // 数据完全相同。若别处已取得句柄，下一轮从实际句柄重新检查。
    const record = session?.record ?? this.localRecord(id);
    let removed = false;
    const release = session ? undefined : registry.watch(change => {
      if (change.kind === 'session.removed' && change.machine === registry.machine && change.sessionId === id) removed = true;
    });
    let bound = session ? this.captureRetry(id)
      : () => !!record && !removed && !registry.peekLocal(id) && isDeepStrictEqual(this.localRecord(id), record);
    const { actions } = this;
    // 查目录期间即使重写成同一份 waiting，也是新的排期。retrying 之后由 MainSession 接管。
    let rescheduled = false;
    const current = () => !closed?.has(id) && !rescheduled && bound();
    if (!session) this.cold.set(current, next => { bound = next; });
    if (!retryActions || !actions || !record) return {
      current, release: () => { this.cold.delete(current); release?.(); },
    };
    const off = this.stops.onChange((_, stop) => { if (stop?.state === 'waiting') rescheduled = true; }, id);
    const { type } = record.account;
    return {
      current,
      release: () => { this.cold.delete(current); off(); release?.(); },
      unavailable: (stop: StopInfo) => {
        const status = engineStatus(retryActions.directory(), type);
        if (status === 'registered') return;
        if (rescheduled || status === 'unavailable') return Promise.resolve();
        // d2 在检查 cwd 之前复核 unknown。空目录保证不能越过 d1 的查找发消息。
        return actions.executeRetry(id, stop, '', current);
      },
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

  private async executeRetry(id: string, expected: StopInfo, cwd: string, initial?: () => boolean,
    beforeRetrying?: () => boolean, scheduled?: () => boolean) {
    if (!initial || this.closing || beforeRetrying?.() === false) return;
    const { registry, retryActions } = this.options;
    let session = registry.peekLocal(id);
    const record = session?.record ?? this.localRecord(id);
    if (!record || record.cwd !== cwd) return;
    let bound = initial;
    const registered = () => !retryActions || engineStatus(retryActions.directory(), record.account.type) === 'registered';
    // d2 的 watch 已包含同一个 initial 和完整停止记录。未接入时仍由 d1 直接复核。
    const current = () => !this.paused(id) && registered() && (beforeRetrying
      ? beforeRetrying() : bound() && scheduled?.() !== false && sameScheduledStop(this.stops.get(id), expected));
    const main = await this.checks.after(session
      ? this.mains.resume(id, record.account, binding => binding.session === session && current())
      : this.mains.resumeCold(record.account, () => {
          if (!current()) return;
          session = registry.localSession(id);
          if (!session) return;
          // 同步替换冷记录检查，保留原捕获的改期标记和 d2 的 waiting 守卫直到交付。
          const adopt = this.cold.get(initial);
          if (adopt) adopt(this.captureRetry(id));
          else bound = this.captureRetry(id);
          return { session, info: session.describe() };
        }));
    // 账号校验期间可能改期、取消、删会话，或已经开完另一轮。retry 同步复核全部空闲条件再写 retrying。
    if (!main || main.session !== session || !current()) return;
    if (!retryActions) return main.retry(true, bound, scheduled, expected);
    // 写 retrying 后 beforeRetrying 必然失效。目录异常先让发送方按未投递回滚，再交给轮询上报。
    let failure: { error: unknown } | undefined;
    const sent = await main.retry(true, () => {
      if (this.closing) return false;
      try { if (!registered()) return false; }
      catch (error) { failure = { error }; return false; }
      return bound();
    }, scheduled, expected);
    if (failure) throw failure.error;
    return sent;
  }

  private readonly switching = new WeakMap<Session, {
    stop: StopInfo; bound: () => boolean; matches: () => boolean; overlap: boolean;
  }>();

  private switchPort(actions: MainRetryActions): MainRetryActions['switchSessionAccount'] {
    const runtime = this;
    const original = actions.switchSessionAccount;
    return function (this: unknown, id, target, config, guard) {
      const run = (check: typeof guard) => original.call(this, id, target, config, check);
      const { registry } = runtime.options;
      const session = registry.peekLocal(id);
      if (!(session instanceof Session)) return run(guard);
      const source = session.record;
      const { account, cwd } = source;
      const previous = session.current.lastTurn;
      const stop = runtime.stops.get(id);
      if (account.machine !== registry.machine || target === account.accountId || stop?.state !== 'waiting'
        || stop.kind !== 'rate_limit' || stop.onReset !== 'switch') return run(guard);

      let rebound: typeof source | undefined;
      let valid = true;
      const matches = () => valid && registry.isCurrent(session) && session.record === (rebound ?? source)
        && session.current.lastTurn === previous && session.record.cwd === cwd;
      const registered = () => engineStatus(actions.directory(), account.type) === 'registered';
      const local = (expected: string) => {
        const saved = runtime.localRecord(id);
        return matches() && !!saved && saved.account.accountId === expected && saved.cwd === cwd
          && saved.account.machine === account.machine && saved.account.type === account.type
          && isDeepStrictEqual(saved.account, session.record.account);
      };
      const current = () => guard.current() && local(rebound ? target : account.accountId);
      if (!registered() || !current() || runtime.stops.retryBlocked(id, stop)
        || !sameScheduledStop(runtime.stops.get(id), stop)) return { ok: false, error: '停止记录已变更' };

      // 只在 waiting 阶段问原守卫。写入 retrying 后由原有投递路径校验新令牌。
      const bound = () => !!rebound && !runtime.paused(id) && registered() && !session.busy && local(target);
      const scheduled = () => bound() && current() && sameScheduledStop(runtime.stops.get(id), stop);
      const active = { stop, bound, matches, overlap: false };
      runtime.switching.set(session, active);
      return (async () => {
        try {
          const result = await run({
            current() {
              valid = valid && current();
              return valid;
            },
            rebound() {
              if (!valid || rebound || !guard.rebound()) return valid = false;
              rebound = session.record;
              valid = rebound !== source && local(target);
              return valid;
            },
          });
          if (!rebound || !scheduled()) return result;
          const proof = result.ok && 'continuation' in result ? result.continuation : undefined;
          if (!proof || typeof proof !== 'object' || !('hasPrompt' in proof) || proof.hasPrompt !== false
            || !('configured' in proof) || proof.configured !== true || !('restored' in proof) || proof.restored !== true) {
            if (active.overlap && !proof) runtime.retryMissed(session, stop, matches);
            return result;
          }
          const main = await runtime.checks.after(runtime.mains.resume(id, rebound.account,
            binding => binding.session === session && scheduled()));
          if (!main || main.session !== session || !scheduled()) return result;
          // bound 的函数身份仅交给本次接手；走新系统消息分支，绝不递归 onReset。
          const sent = await main.retry(false, bound, scheduled, stop);
          if (active.overlap && sent && registry.isCurrent(session) && session.record === rebound) {
            session.stream.publish('notice', { level: 'info', message: '已换号并继续' });
          }
          return result;
        } finally {
          runtime.switching.delete(session);
        }
      })();
    };
  }

  private retryMissed(session: Session, stop: StopInfo, matches: () => boolean) {
    const id = session.sessionId;
    const main = this.mains.peek(id);
    if (main?.session !== session || this.paused(id) || !isSessionIdleForRetry(id, main.retryIdle())
      || !matches() || !this.options.registry.isCurrent(session) || !sameScheduledStop(main.stop, stop)
      || this.stops.retryBlocked(id, stop) || !sameScheduledStop(this.stops.get(id), stop)) return;
    session.stream.publish('notice', { level: 'warn', message: '等待期间换了账号，这次重试没有执行，可重新重试' });
  }

  // 轮询沿用查目录前的快照。用户主动重试则同步固定点击时的绑定，不受原 retryAt 限制。
  private readonly retryDelivery: NonNullable<MainOptions['retryDelivery']> = (main, bound = this.captureRetry(main.id)) => {
    const { session } = main;
    if (!(session instanceof Session) || !bound()) return;
    const sameSession = () => this.options.registry.isCurrent(session);
    if (!sameSession()) return;
    const { account, cwd } = session.record;
    const previous = session.current.lastTurn;
    const owner = this.switching.get(session);
    return {
      sameSession,
      sameBinding: bound,
      defer: stop => {
        const active = this.switching.get(session);
        if (!active || active.bound === bound || !sameScheduledStop(stop, active.stop)) return false;
        // configure 已替换 record、宿主尚未调用 rebound 时也不能抢走同一张卡。
        active.overlap = true;
        return true;
      },
      rolledBack: stop => {
        if (owner?.bound === bound) {
          if (owner.overlap) this.retryMissed(session, stop, owner.matches);
          return;
        }
        const record = session.record;
        if (record.account.accountId === account.accountId || record.cwd !== cwd || session.current.lastTurn !== previous
          || record.account.machine !== account.machine || record.account.type !== account.type || !sameSession()) return;
        this.retryMissed(session, stop, () => {
          const saved = this.localRecord(main.id);
          return session.record === record && session.current.lastTurn === previous && !!saved
            && saved.cwd === cwd && isDeepStrictEqual(saved.account, record.account);
        });
      },
      unconfirmed: stop => {
        try {
          if (!sameSession()) return;
          const id = session.sessionId;
          const record = session.record;
          if (record.cwd !== cwd || !isDeepStrictEqual(record.account, account)) return;
          const saved = this.localRecord(id);
          if (!saved || saved.cwd !== cwd || !isDeepStrictEqual(saved.account, account)
            || !sameScheduledStop(this.stops.get(id), stop)) return;
          this.options.markUnread(id);
        } catch { /* 未读提示失败不能覆盖原始失联错误。 */ }
      },
      send: async (message, ready) => {
        try { return !!await session.send(message, () => bound() && ready() && (owner?.bound !== bound || owner.matches())); }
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
    const { actions } = this;
    const reset = actions?.onReset ?? o.onReset;
    const skip = async () => {};
    this.poller = new RetryPoller({
      scheduler: o.scheduler, retryPollMs: o.retryPollMs, now: o.now,
      onError: o.onError && (async (id, error) => {
        if (!this.checks.expired) await this.checks.after(o.onError!(id, error));
      }),
      track: work => this.track(work),
      stops: {
        list: (now?: number) => {
          // tick 已拦截重入。首次让出前开始记录关闭，尚未 pin 的后续分片也受保护。
          this.pollClosed = new Set<string>();
          function* mapStops<T>(rows: Iterable<{ sessionId: string; info: T }>) {
            for (const { sessionId, info } of rows) yield { sessionId, stop: info };
          }
          const entries = now === undefined ? stops.list() : stops.pollDue(now);
          if (!('batches' in entries)) return mapStops(entries);
          const { batches } = entries;
          return { batches: (function* () {
            for (const batch of batches) yield mapStops(batch);
          })() };
        },
        get: id => this.localRecord(id) ? stops.get(id) : null,
        pin: id => {
          const closed = this.pollClosed;
          const pin = stops.pin(id);
          return { current: () => !closed?.has(id) && pin.current(), release: pin.release };
        },
        set: (id, stop, current) => stops.setIfCurrent(id, stop, () => !this.paused(id) && current?.() !== false),
        setScheduled: (id, stop, current, expected) => stops.setIfCurrent(id, stop,
          () => !this.paused(id) && current?.() !== false, undefined, expected),
      },
      shuttingDown: () => this.closing || o.shuttingDown(),
      draining: id => o.draining(id), holding: id => o.holding(id),
      idle: id => this.idle(id),
      cwdOf: id => o.cwdOf?.(id) ?? mains.peek(id)?.binding.info.cwd,
      findCwd: id => this.findCwd(id),
      captureRetry: id => this.capturePoll(id),
      // d2 同步接手同一行的凭证和监听。未装配时由 d1 持有到写 retrying 前。
      executeRetry: actions?.executeRetry ?? ((id, expected, cwd, bound, scheduled) =>
        this.executeRetry(id, expected, cwd, bound, undefined, scheduled)),
      onReset: reset ?? { compact: skip, handoff: skip, switch: skip },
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
    const stop = [() => this.options.stopDelivery(), () => this.poller?.dispose(), () => this.actions?.dispose(),
      () => this.recovery.dispose(), () => this.checks.drain(this.running, this.options.shutdownGraceMs)];
    const results = await Promise.allSettled(stop.map(async fn => fn()));
    await Promise.allSettled([this.started]);
    try { await this.mains.dispose(); }
    finally {
      this.unwatch();
      await this.options.registry.dispose();
    }
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
}
