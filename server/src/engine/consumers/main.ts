import { randomUUID } from 'node:crypto';
import {
  applyEngineEvent, createEngineSessionState, type AccountRef, type BrowserCard, type ConfigureSession,
  type Decision, type DelegateJobInfo, type EngineError, type EngineEvent, type EngineMessage,
  type EngineSessionInfo, type ServerMsg, type StopInfo, type StopResetAction, type VaultCard,
} from '@cosyee/shared';
import {
  MAX_AUTO_RETRIES, RATE_LIMIT_BUFFER_MS, RATE_LIMIT_FALLBACK_MS, transientRetryDelay,
} from '../../stops.js';
import { EngineFault, fault, type EngineRegistry, type EngineSession } from '../contract.js';
import { SessionCards, type CardOptions } from './cards.js';
import { isSessionIdleForRetry, type RetryIdleInput } from './idle.js';
import { bindRetryMessage, sameScheduledStop, type StopStore } from './stops.js';
import {
  checkBinding, checkResumeAccount, configure, displayText, openSession, resumeSession, type Binding, type NewSession, type Target,
} from './session.js';

export interface HostCards {
  browser?: BrowserCard[];
  vault?: VaultCard[];
  delegates?: DelegateJobInfo[];
}

export interface DecisionsHost {
  snapshot(sessionId: string): { items: Decision[]; archived: number };
  takeCompactRequest(sessionId: string): string | null;
  markCompacted(sessionId: string): void;
  resetCycle?(sessionId: string): void;
}

export interface MainOptions extends CardOptions {
  hostCards?: () => HostCards;
  decisions?: DecisionsHost;
  onEvent?: (event: EngineEvent) => void;
  stops?: StopStore;
  loadStop?: () => StopInfo | null;
  saveStop?: (stop: StopInfo | null) => void;
  now?: () => number;
  canRetry?: (sessionId: string) => boolean;
  /** 本机宿主为手动和轮询重试共用串行投递。已接入但绑定失效时不得退回普通发送。 */
  retryDelivery?(main: MainSession, bound?: () => boolean): RetryDelivery | undefined;
  /** 宿主只补驱动和外部活动，不能覆盖当前会话的队列、请求和卡片。 */
  retryIdle?: (session: EngineSession) => Omit<RetryIdleInput, 'state' | 'pendingCards'>;
  suggestAccount?: (from: AccountRef) => StopInfo['suggest'];
  onInterrupt?: () => void;
  onReset?: (action: Exclude<StopResetAction, 'retry'>, stop: StopInfo) => Promise<void>;
}

/** 本机重试专用，取消或绑定失效时返回 false，真正的发送失败仍抛错。 */
interface RetryDelivery {
  sameSession(): boolean;
  sameBinding?(): boolean;
  defer?(stop: StopInfo): boolean;
  rolledBack?(stop: StopInfo): void;
  unconfirmed?(stop: StopInfo): void;
  send(message: EngineMessage, ready: () => boolean): Promise<boolean>;
}

export function stopInfo(
  error: EngineError, info: EngineSessionInfo, previous: StopInfo | null,
  suggest?: MainOptions['suggestAccount'], now = Date.now(),
): StopInfo {
  const attempts = previous?.state === 'retrying' ? previous.attempts : 0;
  const limited = error.code === 'QUOTA_EXCEEDED' || error.code === 'RATE_LIMITED';
  const reset = limited && error.retryAt && error.retryAt > now ? error.retryAt : undefined;
  const transient = error.retryable && !['EGRESS_BLOCKED', 'TRANSPORT_LOST', 'ACCOUNT_UNAVAILABLE',
    'ACCOUNT_NOT_FOUND', 'AUTH_REQUIRED', 'MODEL_UNAVAILABLE'].includes(error.code);
  const stop: StopInfo = {
    attempts, reason: error.message, at: now, cwd: info.cwd, state: 'stopped',
    kind: limited ? 'rate_limit' : transient ? 'transient' : 'fatal',
  };
  if (limited) {
    stop.account = info.account.accountId;
    stop.suggest = suggest?.(info.account);
  }
  if (stop.kind === 'fatal') return stop;
  if (!reset && attempts >= MAX_AUTO_RETRIES) return { ...stop, state: 'gave_up' };
  stop.state = 'waiting';
  if (reset) {
    stop.resetsAt = Math.floor(reset / 1000);
    stop.retryAt = reset + RATE_LIMIT_BUFFER_MS;
  } else {
    stop.retryAt = limited ? now + RATE_LIMIT_FALLBACK_MS : error.retryAt ?? now + transientRetryDelay(attempts);
  }
  return stop;
}

/** 和 WebSocket 的生命周期分开。没有网页订阅时也要处理停止、提问倒计时和账本。 */
export class MainSession {
  readonly cards: SessionCards;
  private readonly controller = new AbortController();
  private readonly listeners = new Set<(msg: ServerMsg) => void>();
  private tracking?: Promise<void>;
  private mirror = createEngineSessionState();
  private stopped: StopInfo | null;
  private readonly offStop?: () => void;
  private retryId?: string;
  private retryStop?: { mirror: StopInfo | null; written: StopInfo };
  private resetting = false;

  constructor(readonly binding: Binding, private readonly options: MainOptions = {}) {
    this.stopped = options.stops ? options.stops.get(this.id) : options.loadStop?.() ?? null;
    this.offStop = options.stops?.onChange((_, info) => this.updateStop(info), this.id);
    this.cards = new SessionCards(this.session, () => {
      this.publish({ t: 'prompts', sessionId: this.id, items: this.cards.list() });
    }, { ...options, onApproved: (id, auto) => {
      this.publish({ t: 'mode', sessionId: this.id, permissionMode: 'auto' });
      options.onApproved?.(id, auto);
    } });
  }

  get id() { return this.binding.session.sessionId; }
  get session() { return this.binding.session; }
  get state() { return this.mirror; }
  get stop() { return this.stopped; }

  start(onEnd?: () => void) {
    if (!this.tracking) this.tracking = this.track().catch((error) => {
      if (!this.controller.signal.aborted) this.options.onError?.(error);
    }).finally(onEnd);
    return this;
  }

  private async track() {
    const { signal } = this.controller;
    for await (const event of this.session.events(undefined, { signal })) {
      if (signal.aborted) break;
      this.mirror = applyEngineEvent(this.mirror, event);
      if (event.kind === 'snapshot' || event.kind === 'request' || event.kind === 'request.closed') {
        this.cards.sync(this.mirror.requests);
      } else if (event.kind === 'turn.start') {
        if (!this.retryId || !event.data.messageIds.includes(this.retryId)) {
          this.retryStop = undefined;
          this.trackStop(null);
        }
      } else if (event.kind === 'turn.end') {
        // 镜像引用防本地重入，写入快照防另一连接同值重写。两者都属于本轮才消费。
        const retry = this.retryStop;
        this.retryId = this.retryStop = undefined;
        const stop = this.stop;
        const current = () => this.stop === stop && (!retry
          || (stop === retry.mirror && sameScheduledStop(stop, retry.written)));
        if (current()) {
          const expected = retry?.written ?? stop;
          if (event.data.outcome === 'error') {
            const error = event.data.error ?? fault('INTERNAL', '引擎执行失败').error;
            this.trackStop(stopInfo(error, this.binding.info, stop, this.options.suggestAccount, event.ts),
              expected, current);
          } else this.trackStop(null, expected, current);
        }
        const focus = this.options.decisions?.takeCompactRequest(this.id);
        if (event.data.outcome !== 'ok') {
          this.options.decisions?.resetCycle?.(this.id);
        } else if (focus !== null && focus !== undefined) {
          this.startCompaction(focus);
        }
      } else if (event.kind === 'compaction') {
        if (event.data.phase === 'done') this.options.decisions?.markCompacted(this.id);
        else if (event.data.phase === 'failed') this.options.decisions?.resetCycle?.(this.id);
      } else if (event.kind === 'closed') {
        this.cards.cancel();
        // 运行实例退出后，仍可通过新消息续答运行时保留的请求。
        if (this.mirror.requests.length) this.cards.sync(this.mirror.requests);
      }
      this.options.onEvent?.(event);
    }
  }

  watch(listener: (msg: ServerMsg) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish(msg: ServerMsg) {
    for (const listener of this.listeners) listener(msg);
  }

  private startCompaction(focus: string) {
    const fail = (error: unknown) => {
      this.options.decisions?.resetCycle?.(this.id);
      this.publish({
        t: 'error', sessionId: this.id,
        message: error instanceof EngineFault ? error.message : '压缩失败',
      });
    };
    try {
      void this.session.invoke('compact', 'start', { focus }).catch(fail);
    } catch (error) {
      fail(error);
    }
  }

  hostSnapshot(): ServerMsg[] {
    const sessionId = this.id;
    const cards = this.options.hostCards?.();
    const decisions = this.options.decisions?.snapshot(sessionId);
    const frames: ServerMsg[] = [
      { t: 'stop', sessionId, info: this.stop },
      { t: 'prompts', sessionId, items: this.cards.list() },
      { t: 'delegates', sessionId, jobs: cards?.delegates ?? [] },
      { t: 'browser_cards', sessionId, cards: cards?.browser ?? [] },
      { t: 'vault_cards', sessionId, cards: cards?.vault ?? [] },
    ];
    if (decisions) frames.push({ t: 'decisions', sessionId, items: decisions.items, archived: decisions.archived });
    return frames;
  }

  refreshHostCards() {
    for (const msg of this.hostSnapshot()) this.publish(msg);
  }

  refreshDecisions() {
    if (!this.options.decisions) return;
    const { items, archived } = this.options.decisions.snapshot(this.id);
    this.publish({ t: 'decisions', sessionId: this.id, items, archived });
  }

  private updateStop(info: StopInfo | null) {
    this.stopped = info;
    this.publish({ t: 'stop', sessionId: this.id, info });
  }

  private setStop(info: StopInfo | null, expected = this.stop, current?: () => boolean,
    guardRetry: boolean | 'cancel' | 'rollback' | 'unconfirmed' = false) {
    if (this.stopped === info && expected === info) return;
    const { stops, saveStop } = this.options;
    if (stops) {
      if (info) return stops.writeIfCurrent(this.id, info, current, undefined, expected, guardRetry);
      if (current?.() !== false) stops.clear(this.id, expected);
      return; // onChange 在写成功后统一刷新镜像并广播
    }
    saveStop?.(info);
    this.updateStop(info);
    return info;
  }

  // 事件没有等待写入结果的调用方。报告失败并继续观察后续回合。
  private trackStop(info: StopInfo | null, expected = this.stop, current?: () => boolean) {
    try { this.setStop(info, expected, current); }
    catch (error) {
      if (this.options.onError) this.options.onError(error);
      else console.error('保存会话停止状态失败', error);
      this.publish({ t: 'error', sessionId: this.id, message: '保存会话停止状态失败' });
    }
  }

  cancelRetry() {
    const stop = this.stop;
    if (!stop || (stop.state === 'stopped' && stop.retryAt === undefined)) return;
    this.setStop({ ...stop, state: 'stopped', retryAt: undefined }, stop, () => this.stop === stop,
      stop.state === 'retrying' ? 'cancel' : false);
  }

  retryIdle(): RetryIdleInput {
    const state = this.session.state();
    return {
      hasBackground: () => false, hasRunningDelegateJobs: () => false, isCompacting: () => false,
      driver: state.status === 'exited' ? undefined : { alive: true, idle: state.status === 'idle' },
      ...this.options.retryIdle?.(this.session),
      state, pendingCards: this.cards.list().length,
    };
  }

  /** 接到已有调度器的到期轮询。换号或交接只能由用户已选择的 onReset 触发。 */
  async retry(dueOnly = false, bound?: () => boolean, scheduled?: () => boolean, expected?: StopInfo) {
    if (this.resetting || this.retryId || this.controller.signal.aborted) return false;
    const { stops } = this.options;
    const cached = this.stop;
    let stop = cached;
    // 跨连接改期没有本地通知。仅在镜像不符时复核新轮，不能把旧轮改认成当前行。
    if (expected && !sameScheduledStop(cached, expected)) {
      stop = stops?.get(this.id) ?? null;
      if (!sameScheduledStop(stop, expected)) return false;
    }
    if (!stop || this.options.canRetry?.(this.id) === false) return false;
    const now = this.options.now?.() ?? Date.now();
    if (dueOnly && (stop.state !== 'waiting' || typeof stop.retryAt !== 'number'
      || !Number.isFinite(stop.retryAt) || stop.retryAt > now)) return false;
    if (!isSessionIdleForRetry(this.id, this.retryIdle())) return false;
    if (this.stop !== cached) return false; // 宿主判忙回调可能同步取消或改期。
    // 只有恢复动作本身失败才改写 stopped，落盘异常直接交给调用方。
    const execute = async <T>(action: () => Promise<T>, owner: StopInfo, owns?: () => boolean,
      onUnconfirmed?: (next: StopInfo) => void) => {
      try { return await action(); }
      catch (e) {
        // 已有凭证时不回滚。只允许仍未确认的本轮在写锁内转为停卡。
        const sending = owner !== stop;
        if (sending && stops?.retryClaimed(this.id, owner)) {
          try {
            if (onUnconfirmed && owns?.()) {
              const next = this.setStop({ ...stop, state: 'stopped',
                reason: '系统提示的投递结果未确认，请核对后再处理。' }, owner, owns, 'unconfirmed');
              if (next) onUnconfirmed(next);
            }
          } catch { /* 停卡或通知失败不能掩盖原发送错误。 */ }
          throw e;
        }
        this.retryId = this.retryStop = undefined;
        if (!owns || owns()) this.setStop({ ...stop, state: 'stopped',
          reason: e instanceof EngineFault ? e.message : '恢复执行失败' }, owner, owns, sending);
        throw e;
      }
    };
    // 自动换号已持有原 waiting 的守卫。手动点击不能先写 retrying 再回滚，写回也是新排期。
    const manual = !dueOnly && !bound;
    const clicked = manual ? this.options.retryDelivery?.(this, bound) : undefined;
    if (clicked?.defer?.(stop)) return false;
    let afterRollback: (() => void) | undefined;
    this.resetting = true;
    try {
      const reset = stop.kind === 'rate_limit' ? stop.onReset : undefined;
      if (dueOnly && reset && reset !== 'retry') {
        if (stops?.retryBlocked(this.id, stop)) return false;
        await execute(async () => {
          if (!this.options.onReset) throw fault('UNSUPPORTED', '未接入该恢复操作');
          await this.options.onReset(reset, stop);
        }, stop, stops && (() => this.stop === cached));
        if (this.stop === cached) this.setStop(null, stop);
        return true;
      }
      const delivery = manual ? clicked : this.options.retryDelivery?.(this, bound);
      if (this.options.retryDelivery && !delivery) return false;
      const reason = {
        rate_limit: '因额度用尽', transient: '因网络或服务异常', fatal: '出错', interrupted: '因服务重启',
      }[stop.kind];
      const text = (dueOnly ? '【自动重试】' : '【重试】') + '上一次请求' + reason +
        '中断，请从中断处继续，不要重复已完成的步骤。';
      const messageId = randomUUID();
      const message: EngineMessage = { messageId, source: 'system', content: [{ type: 'text', text }] };
      const retrying: StopInfo = { ...stop, attempts: stop.attempts + 1, state: 'retrying', at: now };
      // 写入会同步广播，监听器可能立即取消或写回内容完全相同的另一份记录。
      let changes = 0;
      const off = stops?.onChange(() => { changes++; }, this.id);
      try {
        // 首次落盘只认本轮 waiting。成功后立即交给 changes 和写入快照，不能再问旧凭证。
        const before = (delivery || stops) && (() => this.options.canRetry?.(this.id) !== false
          && !this.controller.signal.aborted && this.stop === cached && scheduled?.() !== false
          && (dueOnly || !delivery?.defer?.(stop)));
        const written = this.setStop(retrying, stop, before, true);
        if (!written) return false;
        const mirror = this.stop;
        const owns = () => (!delivery || delivery.sameSession()) && changes === 1
          && this.stop === mirror && sameScheduledStop(mirror, written)
          && (!delivery || sameScheduledStop(stops?.get(this.id), written));
        const ready = () => !this.controller.signal.aborted && this.options.canRetry?.(this.id) !== false
          && isSessionIdleForRetry(this.id, this.retryIdle()) && owns();
        if (!delivery && stops && !owns()) return false;
        if (stops) bindRetryMessage(this.id, written, message);
        this.retryId = messageId;
        this.retryStop = stops ? { mirror, written } : undefined;
        if (!delivery) await execute(() => this.send(message), written, stops && owns);
        else if (!await execute(() => delivery.send(message, ready), written,
          () => delivery.sameBinding?.() !== false && owns(), next => {
            if (this.retryStop?.written === written && this.retryId === messageId) {
              this.retryId = this.retryStop = undefined;
            }
            if (delivery.sameBinding?.() !== false && delivery.sameSession() && changes === 2
              && sameScheduledStop(this.stop, next) && sameScheduledStop(stops?.get(this.id), next)) {
              delivery.unconfirmed?.(next);
            }
          })) {
          // 启动前忙或换绑也是明确未投。只退回本次写入，不能要求旧绑定仍空闲。
          if (stops?.retryClaimed(this.id, written)) return false;
          this.retryId = this.retryStop = undefined;
          const restored = owns() && this.setStop(stop, written, owns, 'rollback');
          if (!dueOnly && restored && delivery.rolledBack) afterRollback = () => delivery.rolledBack?.(restored);
          return false;
        }
        return true;
      } finally { off?.(); }
    } finally {
      this.resetting = false;
      afterRollback?.();
    }
  }

  send(message: EngineMessage) {
    return this.session.send(message);
  }

  async configure(patch: ConfigureSession) {
    const result = await configure(this.session, patch);
    this.binding.info = await this.session.info();
    return result;
  }

  async cancelQueued(id: string) {
    const item = this.session.state().queue.find((m) => m.messageId === id);
    const ok = !!item && await this.session.unqueue(id);
    return { ok, text: ok ? displayText(item.content) : undefined };
  }

  async rewind(messageId: string) {
    const result = await this.session.invoke('rewind', 'apply', { messageId });
    this.setStop(null);
    return result.prefill && displayText(result.prefill);
  }

  interrupt() {
    this.options.onInterrupt?.();
    this.cards.cancel();
    return this.session.interrupt();
  }

  async detach() {
    this.controller.abort();
    this.offStop?.();
    this.listeners.clear();
    this.cards.cancel();
    await this.tracking;
  }
}

// 本机注册中心已有同步校验，不为观察者加载运行时，也不要求远端包装提供相同的对象身份。
interface MainRegistry extends EngineRegistry {
  isCurrent?(session: EngineSession): boolean;
}

interface MainHandle extends EngineSession {
  readonly recoveryInvalidated?: boolean;
  check?(): void;
  readonly record?: { account: AccountRef };
  readonly stream?: { epoch: string; seq: number };
  describe?(): EngineSessionInfo;
}

// 在首次读取 info 前固定本机绑定或订阅远端变更，结果核验和发布之间不再让出执行权。
type ReadBinding = (begin: (session: MainHandle) => void) => Promise<Binding>;

/** 每个运行会话共享一个观察者；关闭页面只取消页面订阅，运行实例回收时调用 release。 */
export class MainSessions {
  private readonly active = new Map<string, { main: MainSession; accountId: string }>();
  private readonly remoteChecks = new Set<() => void>();
  private disposed?: Promise<void>;

  constructor(
    readonly registry: MainRegistry,
    private readonly options: (info: EngineSessionInfo) => MainOptions = () => ({}),
    private readonly stops?: StopStore,
  ) {}

  private key(id: string, machine = this.registry.machine) {
    return JSON.stringify([machine, id]);
  }

  private local(session: MainHandle) {
    if (session.machine !== this.registry.machine) return;
    // 旧进程可能仍占注册槽，恢复已判失效的句柄不得继续复用。
    if (session.recoveryInvalidated) throw fault('SESSION_CLOSED', '会话绑定已失效，请重新打开会话。');
    if (!this.registry.isCurrent) return;
    if (!this.registry.isCurrent(session)) throw fault('SESSION_CLOSED', '会话已释放');
    session.check?.(); // 注销开始到句柄从注册中心移除之间，isCurrent 仍为 true。
    return session;
  }

  private check(binding?: Binding) {
    if (this.disposed) throw fault('SESSION_CLOSED', '主会话观察已关闭');
    if (!binding) return;
    const local = this.local(binding.session);
    if (local?.record) checkBinding(binding.info, local.record.account);
    if (local?.stream && local.describe) {
      if (local.stream.epoch !== binding.info.epoch) throw fault('SESSION_CLOSED', '会话已释放');
      if (local.stream.seq !== binding.info.lastSeq) binding.info = local.describe();
    }
  }

  /** 轮询只读已有观察者，避免为尚未到期或仍忙的冷会话开订阅。 */
  peek(id: string, machine?: string) {
    const entry = this.active.get(this.key(id, machine));
    if (!entry) return;
    const { main } = entry;
    try {
      const local = this.local(main.session);
      // 仅跟随句柄实际换号。updated 报告的绑定差异须留给冷队列投前复核。
      if (local?.record && local.describe && local.record.account.accountId !== entry.accountId) {
        main.binding.info = local.describe();
        entry.accountId = local.record.account.accountId;
      }
      return main;
    } catch (error) {
      if (!(error instanceof EngineFault) || error.code !== 'SESSION_CLOSED') throw error;
      void this.release(id, machine);
    }
  }

  private refresh(binding: Binding, info: EngineSessionInfo) {
    if (binding.info.epoch !== info.epoch) return false;
    if (binding.info.lastSeq <= info.lastSeq) binding.info = info;
    return true;
  }

  /** 页面 PATCH 可能只成功一部分，以会话的实际绑定为准，不为冷会话创建观察者。 */
  updated(info: EngineSessionInfo) {
    const main = this.peek(info.sessionId, info.account.machine);
    if (main) this.refresh(main.binding, info);
  }

  private attach(binding: Binding) {
    this.check(binding);
    const { sessionId, machine } = binding.session;
    const current = this.peek(sessionId, machine);
    if (current) {
      // registry.session 可能返回同 id 的新句柄（如远端包装）；关闭它反而会停掉同一底层会话，
      // 因此复用当前句柄，只刷新会话元数据。
      if (!this.refresh(current.binding, binding.info)) throw fault('SESSION_CLOSED', '会话已释放');
      return current;
    }
    const options = this.options(binding.info);
    this.check();
    const local = binding.session.machine === this.registry.machine && binding.info.kind === 'chat';
    const main = new MainSession(binding, local && this.stops ? { ...options, stops: this.stops } : options);
    // 宿主的 options、loadStop 等同步回调也可能关停或注销引擎。
    try { this.check(binding); }
    catch (error) {
      void main.detach();
      throw error;
    }
    const key = this.key(sessionId, machine);
    this.active.set(key, { main, accountId: binding.info.account.accountId });
    return main.start(() => {
      // 旧流可能在新观察者挂接后才结束，只清理它自己的订阅。
      if (this.active.get(key)?.main === main) void this.release(sessionId, machine);
    });
  }

  async open(options: NewSession) {
    this.check();
    return this.attachAfter(begin => openSession(this.registry, options, 'chat', begin));
  }

  // 远端每次取得的都是新包装，只在读描述与查账号期间监听同机的删除和绑定变更。
  private watchRemote({ sessionId, machine }: EngineSession) {
    const state: { removed?: boolean; engines?: boolean; switched?: boolean; info?: EngineSessionInfo } = {};
    const off = this.registry.watch(change => {
      if (change.machine !== machine) return;
      if (change.kind === 'engines') state.engines = true;
      if (change.kind === 'session.removed' && change.sessionId === sessionId) state.removed = true;
      if (change.kind === 'session' && change.info.sessionId === sessionId) {
        if (state.info && state.info.account.accountId !== change.info.account.accountId) state.switched = true;
        state.info = change.info;
      }
    });
    this.remoteChecks.add(off);
    return { state, off };
  }

  async resume(id: string, target?: Partial<Target>): Promise<MainSession>;
  async resume(id: string, target: Partial<Target>, current: (binding: Binding) => boolean): Promise<MainSession | undefined>;
  async resume(id: string, target: Partial<Target> = {}, current?: (binding: Binding) => boolean) {
    this.check();
    const session = await this.registry.session(id, target.machine);
    return this.attachAfter(begin => {
      begin(session);
      return resumeSession(this.registry, session, target);
    }, current);
  }

  private async attachAfter(read: ReadBinding): Promise<MainSession>;
  private async attachAfter(read: ReadBinding, current?: (binding: Binding) => boolean): Promise<MainSession | undefined>;
  private async attachAfter(read: ReadBinding, current?: (binding: Binding) => boolean) {
    let remote: ReturnType<MainSessions['watchRemote']> | undefined;
    let record: MainHandle['record'];
    const begin = (session: MainHandle) => {
      this.check();
      if (session.machine !== this.registry.machine) remote = this.watchRemote(session);
      else record = session.record;
    };
    try {
      const binding = await read(begin);
      const session: MainHandle = binding.session;
      // 注销不发 removed。只有远端引擎清单变化时，才请对端复核原包装的代次。
      if (remote?.state.engines && !remote.state.removed) {
        this.check();
        await session.info();
      }
      if (current && !current(binding)) return;
      if (remote?.state.removed) throw fault('SESSION_CLOSED', '会话已释放');
      // 即使换回原账号，之前校验的绑定也已失效。
      if (remote ? remote.state.switched : session.record !== record) throw fault('CONFLICT', '会话绑定已变更');
      const latest = remote?.state.info;
      if (latest) {
        checkBinding(latest, binding.info.account);
        if (!this.refresh(binding, latest)) throw fault('SESSION_CLOSED', '会话已释放');
      }
      return this.attach(binding);
    } finally {
      if (remote && this.remoteChecks.delete(remote.off)) remote.off();
    }
  }

  /** 本机冷重试通过账号校验后，同步复核排期并取得句柄，避免为已取消的请求创建观察者。 */
  async resumeCold(account: AccountRef, acquire: () => Binding | undefined) {
    this.check();
    await checkResumeAccount(this.registry, account);
    this.check();
    const binding = acquire();
    if (!binding) return;
    checkBinding(binding.info, account);
    return this.attach(binding);
  }

  async observe(id: string, machine?: string) {
    this.check();
    const current = this.peek(id, machine);
    if (current) return current;
    const session = await this.registry.session(id, machine);
    return this.attachAfter(async begin => {
      begin(session);
      return { session, info: await session.info() };
    });
  }

  async deliver(id: string, message: EngineMessage, create?: NewSession, machine?: string) {
    let main: MainSession;
    try {
      main = await this.resume(id, { machine: machine ?? create?.machine });
    } catch (error) {
      if (!create || !(error instanceof EngineFault) || error.code !== 'SESSION_NOT_FOUND') throw error;
      main = await this.open({ ...create, sessionId: id, machine: machine ?? create.machine });
    }
    this.check(main.binding);
    if (this.peek(id, main.session.machine) !== main) throw fault('SESSION_CLOSED', '会话观察已释放');
    if (create) checkBinding(main.binding.info, create);
    return main.send(message);
  }

  async release(id: string, machine?: string) {
    const key = this.key(id, machine);
    const main = this.active.get(key)?.main;
    this.active.delete(key);
    await main?.detach();
  }

  dispose() {
    if (this.disposed) return this.disposed;
    // abort 会同步通知远端退订，调用方可能在 close 返回之前重入。
    let finish!: (closed: Promise<void>) => void;
    this.disposed = new Promise<void>(resolve => { finish = resolve; });
    finish(this.close());
    return this.disposed;
  }

  private async close() {
    for (const off of this.remoteChecks) off();
    this.remoteChecks.clear();
    const handles = Array.from(this.active.values(), entry => entry.main);
    this.active.clear();
    await Promise.all(handles.map((main) => main.detach()));
  }
}
